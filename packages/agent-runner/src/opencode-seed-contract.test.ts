// The contract test of the opencode writer (#1089): the whole runner runs a
// normal opencode turn, then a seed turn, with the pinned opencode, a fake
// control plane, and a fake model server. The test checks the request that
// opencode sends after the import, and that the import did not change the
// session of the first turn. It needs opencode 1.19.6 as `HD_OPENCODE_PATH`
// or as `opencode` on PATH, and npm to install `@opencode-ai/plugin`, else
// it is skipped. No real credential: the token is a dummy value.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRunnerOutputLine,
  AgentRunnerOutputLineSchema,
  encodeLine,
  LineDecoder,
  type TranscriptEvent,
  type TranscriptPageItem,
  type TurnStart,
} from "@holographic-donkey/protocol";
import { seedNote } from "./claude-code-seed.ts";
import { OPENCODE_VERSION, opencodeHarness } from "./opencode.ts";
import { OPENCODE_SEED_TOOL_NAMES, opencodeSeedDir } from "./opencode-seed.ts";
import { AgentRunner } from "./runner.ts";
import { FAKE_ANSWER, startFakeAnthropic } from "./test/fake-anthropic.ts";
import {
  startFakeControlPlane,
  transcriptTurn,
} from "./test/fake-control-plane.ts";

const opencodePath = process.env.HD_OPENCODE_PATH ?? "opencode";
const version = spawnSync(opencodePath, ["--version"], { encoding: "utf8" });
const pinned =
  version.status === 0 && version.stdout.trim() === OPENCODE_VERSION;
if (!pinned) {
  console.log(
    `skipped: the opencode seed contract test needs opencode ${OPENCODE_VERSION} (HD_OPENCODE_PATH or opencode on PATH)`,
  );
}

const TOKEN = "hdt_test-token-not-real-0000000000000000000000000";
const REF = "ref-opencode-contract-1";

// The part of the models.dev catalog that opencode needs for the model of
// the turns, so no catalog comes from the internet.
const CATALOG = {
  anthropic: {
    id: "anthropic",
    env: ["ANTHROPIC_API_KEY"],
    npm: "@ai-sdk/anthropic",
    name: "Anthropic",
    models: {
      "claude-sonnet-5-5": {
        id: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        family: "claude-sonnet",
        attachment: true,
        reasoning: true,
        tool_call: true,
        temperature: false,
        release_date: "2026-09-28",
        last_updated: "2026-09-28",
        modalities: { input: ["text", "image", "pdf"], output: ["text"] },
        open_weights: false,
        limit: { context: 1_000_000, output: 128_000 },
        cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
      },
      "claude-haiku-5-5": {
        id: "claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        family: "claude-haiku",
        attachment: true,
        reasoning: true,
        tool_call: true,
        temperature: false,
        release_date: "2026-09-28",
        last_updated: "2026-09-28",
        modalities: { input: ["text", "image"], output: ["text"] },
        open_weights: false,
        limit: { context: 200_000, output: 64_000 },
        cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
      },
    },
  },
};

let dir: string;
let home: string;
let work: string;
let ready = false;

beforeAll(() => {
  if (!pinned) return;
  dir = mkdtempSync(join(tmpdir(), "hd-opencode-seed-contract-"));
  home = join(dir, "home");
  work = join(dir, "work");
  mkdirSync(home);
  mkdirSync(work);
  spawnSync("git", ["init", "-q", work]);
  // As husk/build-base.sh does (#1065): without @opencode-ai/plugin in
  // ~/.config/opencode, the start of a server waits for its install.
  const configDir = join(home, ".config", "opencode");
  mkdirSync(configDir, { recursive: true });
  const install = spawnSync(
    "npm",
    [
      "install",
      "--prefix",
      configDir,
      "--save-exact",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `@opencode-ai/plugin@${OPENCODE_VERSION}`,
    ],
    { stdio: "ignore" },
  );
  ready = install.status === 0;
  if (!ready) console.log("skipped: npm could not install @opencode-ai/plugin");
}, 120_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type Block = { type: string; [key: string]: unknown };
type Message = { role: string; content: string | Block[] };
const blocks = (message: Message): Block[] =>
  typeof message.content === "string"
    ? [{ type: "text", text: message.content }]
    : message.content;

/** `opencode export <id>`, as the test's user, in the work folder. */
function exportSession(
  sessionId: string,
  env: Record<string, string>,
): {
  info: { id: string };
  messages: { info: { role: string }; parts: { type: string }[] }[];
} {
  const run = spawnSync(opencodePath, ["export", sessionId], {
    cwd: work,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  expect(run.status).toBe(0);
  // opencode 1.19.6 prints a line before the JSON.
  return JSON.parse(run.stdout.slice(run.stdout.indexOf("{")));
}

test.skipIf(!pinned)(
  "opencode imports a seeded session next to an existing one, and sends the messages with no thinking and the mapped tool calls",
  async () => {
    if (!ready) return;
    const helper = join(dir, "api-key-helper.sh");
    writeFileSync(helper, `#!/bin/sh\necho ${TOKEN}\n`);
    chmodSync(helper, 0o755);
    const modelsPath = join(dir, "models.json");
    writeFileSync(modelsPath, JSON.stringify(CATALOG));

    const anthropic = startFakeAnthropic();
    // The items come after the first turn, which gives the session ID.
    const items: TranscriptPageItem[] = [];
    const plane = startFakeControlPlane({ token: TOKEN, ref: REF, items });
    const diagnostics: string[] = [];
    const baseEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
    };
    const runner = new AgentRunner({
      stateDir: join(dir, "state"),
      claudePath: "/bin/false",
      cwd: work,
      anthropicBaseUrl: anthropic.url,
      controlPlaneUrl: plane.url,
      apiKeyHelper: helper,
      env: baseEnv,
      harnesses: [
        opencodeHarness({
          opencodePath,
          cwd: work,
          anthropicBaseUrl: anthropic.url,
          modelsPath,
          pluginParentDir: dir,
          hdMcp: "/bin/true",
        }),
      ],
      log: (line) => diagnostics.push(line),
    });
    let oldSession: string | undefined;
    let newSession: string | undefined;
    try {
      const messages: AgentRunnerOutputLine[] = [];
      const lines = new LineDecoder();
      const connection = runner.attach((data) => {
        for (const line of lines.push(data)) {
          messages.push(AgentRunnerOutputLineSchema.parse(JSON.parse(line)));
        }
      });
      const events = (turnId: string): TranscriptEvent[] =>
        messages.flatMap((m) =>
          m.type === "turn.event" && m.turnId === turnId && "events" in m
            ? (m.events as TranscriptEvent[])
            : [],
        );
      const until = async (turnId: string) => {
        const deadline = Date.now() + 90_000;
        for (;;) {
          const ended = messages.find(
            (m) => m.type === "turn.ended" && m.turnId === turnId,
          );
          if (ended) return ended;
          if (Date.now() > deadline) throw new Error(`${turnId} timed out`);
          await Bun.sleep(50);
        }
      };
      const start = (extra: Partial<TurnStart>): TurnStart => ({
        type: "turn.start",
        threadId: "thread-1",
        turnId: "turn-x",
        senderUserId: "user-1",
        text: "",
        resumeSessionId: null,
        model: "sonnet",
        ghToken: null,
        harness: "opencode",
        ...extra,
      });

      // 1. A normal turn: the server starts, and opencode has a session.
      connection.receive(
        encodeLine(start({ turnId: "turn-native", text: "NATIVE-PROMPT" })),
      );
      expect(await until("turn-native")).toMatchObject({
        outcome: { status: "completed" },
      });
      oldSession = events("turn-native").find((e) => e.kind === "session")
        ?.sessionId as string | undefined;
      expect(oldSession).toStartWith("ses_");

      // 2. A seed turn from a Claude Code transcript, whose first part was
      // that opencode session, while the same server runs.
      items.push(
        ...transcriptTurn("turn-1", "What is in a.ts?", [
          {
            kind: "session",
            parentCallId: null,
            harness: "opencode",
            harnessVersion: OPENCODE_VERSION,
            sessionId: oldSession as string,
            model: null,
          },
          {
            kind: "session",
            parentCallId: null,
            harness: "claude-code",
            harnessVersion: "2.1.337",
            sessionId: "0b5c4a3e-0000-4000-8000-000000000001",
            model: "claude-sonnet-5-5",
          },
          {
            kind: "thinking",
            parentCallId: null,
            partId: "th1",
            text: "OLD-THINKING",
          },
          {
            kind: "tool.call",
            parentCallId: null,
            callId: "toolu_read_1",
            name: "Read",
            toolKind: "read",
            input: { file_path: "/w/a.ts" },
          },
          {
            kind: "tool.result",
            parentCallId: null,
            callId: "toolu_read_1",
            output: "export const a = 1;",
            isError: false,
          },
          {
            kind: "text",
            parentCallId: null,
            partId: "t1",
            text: "a.ts exports a = 1.",
          },
        ]),
        ...transcriptTurn("turn-2", "Fetch the page.", [
          {
            kind: "thinking",
            parentCallId: null,
            partId: "th2",
            text: "",
            redacted: true,
          },
          {
            kind: "tool.call",
            parentCallId: null,
            callId: "toolu_web_1",
            name: "WebFetch",
            toolKind: "web",
            input: { url: "https://example.test" },
          },
          {
            kind: "tool.result",
            parentCallId: null,
            callId: "toolu_web_1",
            output: "PAGE-BODY",
            isError: false,
          },
          {
            kind: "text",
            parentCallId: null,
            partId: "t2",
            text: "The page says PAGE-BODY.",
          },
        ]),
      );
      const before = anthropic.requests.length;
      connection.receive(
        encodeLine(
          start({
            turnId: "turn-seed",
            text: "What did we do so far?",
            seed: { fromHarness: "claude-code", transcriptRef: REF },
          }),
        ),
      );
      expect(await until("turn-seed")).toMatchObject({
        outcome: { status: "completed" },
      });
      newSession = events("turn-seed").find((e) => e.kind === "session")
        ?.sessionId as string | undefined;
      expect(newSession).toStartWith("ses_");
      expect(newSession).not.toBe(oldSession);
      // The runner read every page with the turn token.
      const pages = plane.requests.filter(
        (r) => r.path === "/runner/transcript",
      );
      expect(pages.length).toBeGreaterThan(0);
      for (const page of pages) {
        expect(page.authorization).toBe(`Bearer ${TOKEN}`);
      }

      // The request after the import: one model request for the turn.
      const after = anthropic.requests.slice(before) as {
        messages: Message[];
        tools: { name: string }[];
      }[];
      expect(after.length).toBe(1);
      const request = after[0];
      if (!request) return;
      const all = request.messages.flatMap(blocks);
      const json = JSON.stringify(request.messages);
      // No thinking (Q2 A).
      expect(
        all.filter(
          (b) => b.type === "thinking" || b.type === "redacted_thinking",
        ),
      ).toEqual([]);
      expect(json).not.toContain("OLD-THINKING");
      // Nothing of the native session: it is another session.
      expect(json).not.toContain("NATIVE-PROMPT");
      // The note, the prompts, the assistant text, and the new prompt last.
      expect(json).toContain(
        JSON.stringify(seedNote("claude-code", "opencode")).slice(1, -1),
      );
      const textOf = (role: string) =>
        request.messages
          .filter((m) => m.role === role)
          .flatMap(blocks)
          .filter((b) => b.type === "text")
          .map((b) => String(b.text));
      const userText = textOf("user");
      expect(userText).toContain("What is in a.ts?");
      expect(userText).toContain("Fetch the page.");
      expect(userText.at(-1)).toBe("What did we do so far?");
      expect(userText.indexOf("What is in a.ts?")).toBeLessThan(
        userText.indexOf("Fetch the page."),
      );
      const assistantText = textOf("assistant");
      expect(assistantText).toContain("a.ts exports a = 1.");
      expect(assistantText).toContain("The page says PAGE-BODY.");
      // The mapped call is a tool_use of an opencode tool (Q3 A), with
      // opencode's input names, and its result comes right after it.
      const toolNames = request.tools.map((t) => t.name);
      for (const name of OPENCODE_SEED_TOOL_NAMES) {
        expect(toolNames).toContain(name);
      }
      expect(all.filter((b) => b.type === "tool_use")).toEqual([
        expect.objectContaining({
          id: "toolu_read_1",
          name: "read",
          input: { filePath: "/w/a.ts" },
        }),
      ]);
      const useIndex = request.messages.findIndex((m) =>
        blocks(m).some((b) => b.type === "tool_use"),
      );
      expect(blocks(request.messages[useIndex + 1] as Message)[0]).toEqual(
        expect.objectContaining({
          type: "tool_result",
          tool_use_id: "toolu_read_1",
          content: "export const a = 1;",
        }),
      );
      // The call with no opencode tool map is text.
      expect(
        assistantText.some((t) =>
          t.startsWith("[Tool WebFetch was called with the input"),
        ),
      ).toBe(true);
      expect(json).not.toContain('"name":"WebFetch"');
      // The turn got the answer of the model.
      expect(
        events("turn-seed").some(
          (e) => e.kind === "text" && e.text === FAKE_ANSWER,
        ),
      ).toBe(true);
    } finally {
      await runner.shutdown().catch(() => {});
      anthropic.stop();
      plane.stop();
    }

    // After the server stopped: the native session is as it was, and the
    // seeded one is a session of its own.
    const env = {
      ...baseEnv,
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_MODELS_PATH: modelsPath,
    };
    const old = exportSession(oldSession as string, env);
    expect(old.info.id).toBe(oldSession as string);
    const oldJson = JSON.stringify(old);
    expect(oldJson).toContain("NATIVE-PROMPT");
    expect(oldJson).not.toContain("What is in a.ts?");
    const seeded = exportSession(newSession as string, env);
    expect(JSON.stringify(seeded)).toContain("What is in a.ts?");
    expect(JSON.stringify(seeded)).not.toContain("NATIVE-PROMPT");
    // No reasoning part.
    expect(
      seeded.messages
        .flatMap((m) => m.parts)
        .filter((p) => p.type === "reasoning"),
    ).toEqual([]);

    // The import removed its file, and no file under HOME, also not
    // opencode's database, holds the token. Neither do the diagnostics.
    const seedDir = opencodeSeedDir(home);
    expect(existsSync(seedDir) ? readdirSync(seedDir) : []).toEqual([]);
    const walk = (path: string): string[] =>
      statSync(path).isDirectory()
        ? readdirSync(path).flatMap((name) => walk(join(path, name)))
        : [path];
    for (const file of walk(join(home, ".local", "share", "opencode"))) {
      expect(readFileSync(file).includes(TOKEN)).toBe(false);
    }
    expect(diagnostics.join("\n")).not.toContain(TOKEN);
  },
  180_000,
);
