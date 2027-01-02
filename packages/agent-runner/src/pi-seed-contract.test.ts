// The contract test of the pi writer (#1090): the whole runner runs a
// normal pi turn, then a seed turn, with the pinned pi, a fake control
// plane, and a fake model server. The test checks the request that pi
// sends after the seed, that the session of the first turn did not change,
// and that the seeded file is only in pi's session folder. It needs pi
// 0.73.1 as `HD_PI_PATH`, else it is skipped. No real credential: the token
// is a dummy value.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
import { PI_VERSION, piHarness, piModel, piSessionDir } from "./pi.ts";
import { PI_SEED_TOOL_NAMES } from "./pi-seed.ts";
import { AgentRunner } from "./runner.ts";
import { FAKE_ANSWER, startFakeAnthropic } from "./test/fake-anthropic.ts";
import {
  startFakeControlPlane,
  transcriptTurn,
} from "./test/fake-control-plane.ts";

const piPath = process.env.HD_PI_PATH;
// pi 0.73.1 prints its version on stderr.
const version = piPath
  ? spawnSync(piPath, ["--version"], {
      encoding: "utf8",
      env: { ...process.env, PI_OFFLINE: "1" },
    })
  : undefined;
const pinned =
  version !== undefined &&
  version.status === 0 &&
  `${version.stdout ?? ""}${version.stderr ?? ""}`.trim() === PI_VERSION;
if (!pinned) {
  console.log(
    `skipped: the pi seed contract test needs pi ${PI_VERSION} as HD_PI_PATH`,
  );
}

const TOKEN = "hdt_test-token-not-real-0000000000000000000000000";
const REF = "ref-pi-contract-1";

let dir: string;
let home: string;
let work: string;

beforeAll(() => {
  if (!pinned) return;
  dir = mkdtempSync(join(tmpdir(), "hd-pi-seed-contract-"));
  home = join(dir, "home");
  work = join(dir, "work");
  mkdirSync(home);
  mkdirSync(work);
  spawnSync("git", ["init", "-q", work]);
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type Block = { type: string; [key: string]: unknown };
type Message = { role: string; content: string | Block[] };
const blocks = (message: Message): Block[] =>
  typeof message.content === "string"
    ? [{ type: "text", text: message.content }]
    : message.content;

const walk = (path: string): string[] =>
  statSync(path).isDirectory()
    ? readdirSync(path).flatMap((name) => walk(join(path, name)))
    : [path];

test.skipIf(!pinned)(
  "pi resumes a seeded session next to an existing one, and sends the messages with no thinking and the mapped tool calls",
  async () => {
    const helper = join(dir, "api-key-helper.sh");
    writeFileSync(helper, `#!/bin/sh\necho ${TOKEN}\n`);
    chmodSync(helper, 0o755);

    const anthropic = startFakeAnthropic();
    // The items come after the first turn, which gives the session ID.
    const items: TranscriptPageItem[] = [];
    const plane = startFakeControlPlane({ token: TOKEN, ref: REF, items });
    const diagnostics: string[] = [];
    const runner = new AgentRunner({
      stateDir: join(dir, "state"),
      claudePath: "/bin/false",
      cwd: work,
      anthropicBaseUrl: anthropic.url,
      controlPlaneUrl: plane.url,
      apiKeyHelper: helper,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
      harnesses: [
        piHarness({
          piPath: piPath as string,
          cwd: work,
          anthropicBaseUrl: anthropic.url,
          apiKeyHelper: helper,
          agentsMdPath: join(dir, "no-agents-md"),
        }),
      ],
      log: (line) => diagnostics.push(line),
    });
    const sessions = piSessionDir(home, work);
    let oldSession: string | undefined;
    let newSession: string | undefined;
    let oldFile = "";
    let oldText = "";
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
        harness: "pi",
        ...extra,
      });

      // 1. A normal turn: pi has a session file.
      connection.receive(
        encodeLine(start({ turnId: "turn-native", text: "NATIVE-PROMPT" })),
      );
      expect(await until("turn-native")).toMatchObject({
        outcome: { status: "completed" },
      });
      oldSession = events("turn-native").find((e) => e.kind === "session")
        ?.sessionId as string | undefined;
      expect(oldSession).toBeString();
      const before = readdirSync(sessions);
      expect(before.length).toBe(1);
      oldFile = before[0] as string;
      expect(oldFile).toEndWith(`_${oldSession}.jsonl`);
      oldText = readFileSync(join(sessions, oldFile), "utf8");

      // 2. A seed turn from a Claude Code transcript.
      items.push(
        ...transcriptTurn("turn-1", "What is in a.ts?", [
          {
            kind: "session",
            parentCallId: null,
            harness: "pi",
            harnessVersion: PI_VERSION,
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
            kind: "tool.call",
            parentCallId: null,
            callId: "toolu_edit_1",
            name: "Edit",
            toolKind: "edit",
            input: { file_path: "/w/a.ts", old_string: "1", new_string: "2" },
          },
          {
            kind: "tool.result",
            parentCallId: null,
            callId: "toolu_edit_1",
            output: "The file was edited.",
            isError: false,
          },
          {
            kind: "text",
            parentCallId: null,
            partId: "t1",
            text: "a.ts exports a = 2 now.",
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
      const requestsBefore = anthropic.requests.length;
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
      expect(newSession).toBeString();
      expect(newSession).not.toBe(oldSession);
      // pi found the seeded file: no notice of a missing session.
      expect(
        events("turn-seed").filter(
          (e) => e.kind === "notice" && e.text.includes("did not find"),
        ),
      ).toEqual([]);
      // The runner read every page with the turn token.
      const pages = plane.requests.filter(
        (r) => r.path === "/runner/transcript",
      );
      expect(pages.length).toBeGreaterThan(0);
      for (const page of pages) {
        expect(page.authorization).toBe(`Bearer ${TOKEN}`);
      }

      // The request after the seed: one model request for the turn.
      const after = anthropic.requests.slice(requestsBefore) as {
        model: string;
        messages: Message[];
        tools: { name: string }[];
      }[];
      expect(after.length).toBe(1);
      const request = after[0];
      if (!request) return;
      expect(request.model).toBe(piModel("sonnet"));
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
        JSON.stringify(seedNote("claude-code", "pi")).slice(1, -1),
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
      expect(assistantText).toContain("a.ts exports a = 2 now.");
      expect(assistantText).toContain("The page says PAGE-BODY.");
      // The mapped calls are tool_use blocks of pi tools (Q3 A), with pi's
      // input names, and each result comes right after its call.
      const toolNames = request.tools.map((t) => t.name);
      for (const name of PI_SEED_TOOL_NAMES) {
        expect(toolNames).toContain(name);
      }
      expect(all.filter((b) => b.type === "tool_use")).toEqual([
        expect.objectContaining({
          id: "toolu_read_1",
          name: "read",
          input: { path: "/w/a.ts" },
        }),
        expect.objectContaining({
          id: "toolu_edit_1",
          name: "edit",
          input: { path: "/w/a.ts", edits: [{ oldText: "1", newText: "2" }] },
        }),
      ]);
      const results = request.messages.flatMap((m, index) =>
        blocks(m)
          .filter((b) => b.type === "tool_result")
          .map((b) => ({ index, block: b })),
      );
      expect(results.map((r) => r.block)).toEqual([
        expect.objectContaining({
          tool_use_id: "toolu_read_1",
          content: "export const a = 1;",
          is_error: false,
        }),
        expect.objectContaining({
          tool_use_id: "toolu_edit_1",
          content: "The file was edited.",
          is_error: false,
        }),
      ]);
      for (const { index, block } of results) {
        const previous = request.messages[index - 1] as Message;
        expect(previous.role).toBe("assistant");
        expect(
          blocks(previous).some(
            (b) => b.type === "tool_use" && b.id === block.tool_use_id,
          ),
        ).toBe(true);
      }
      // The call with no pi tool map is text.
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

    // The native session file is as it was, and the seeded one is a file
    // of its own in the same folder, which pi appended the new turn to.
    const files = readdirSync(sessions).sort();
    expect(files.length).toBe(2);
    expect(readFileSync(join(sessions, oldFile), "utf8")).toBe(oldText);
    const seededName = files.find((name) => name !== oldFile) as string;
    expect(seededName).toEndWith(`_${newSession}.jsonl`);
    const seeded = readFileSync(join(sessions, seededName), "utf8");
    expect(seeded).toContain("What is in a.ts?");
    expect(seeded).toContain("What did we do so far?");
    expect(seeded).toContain(FAKE_ANSWER);
    expect(seeded).not.toContain("NATIVE-PROMPT");
    expect(seeded).not.toContain('"type":"thinking"');
    expect(statSync(join(sessions, seededName)).mode & 0o777).toBe(0o600);
    // The transcript is only in that folder, and no file under HOME holds
    // the token. Neither do the diagnostics.
    for (const file of walk(home)) {
      const text = readFileSync(file);
      expect(text.includes(TOKEN)).toBe(false);
      if (text.includes("What is in a.ts?")) {
        expect(file).toBe(join(sessions, seededName));
      }
    }
    expect(diagnostics.join("\n")).not.toContain(TOKEN);
  },
  180_000,
);

test.skipIf(!pinned)(
  "a handoff summary from a pi session sends a model request with no tools, then the new pi session starts from the summary",
  async () => {
    const root = join(dir, "handoff");
    const hHome = join(root, "home");
    const hWork = join(root, "work");
    mkdirSync(hHome, { recursive: true });
    mkdirSync(hWork);
    spawnSync("git", ["init", "-q", hWork]);
    const helper = join(root, "api-key-helper.sh");
    writeFileSync(helper, `#!/bin/sh\necho ${TOKEN}\n`);
    chmodSync(helper, 0o755);
    const anthropic = startFakeAnthropic();
    const items: TranscriptPageItem[] = [];
    const plane = startFakeControlPlane({ token: TOKEN, ref: REF, items });
    const diagnostics: string[] = [];
    const runner = new AgentRunner({
      stateDir: join(root, "state"),
      claudePath: "/bin/false",
      cwd: hWork,
      anthropicBaseUrl: anthropic.url,
      controlPlaneUrl: plane.url,
      apiKeyHelper: helper,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: hHome },
      // Each rebuilt session is over the limit, so the handoff runs.
      seedMaxTokens: 1,
      harnesses: [
        piHarness({
          piPath: piPath as string,
          cwd: hWork,
          anthropicBaseUrl: anthropic.url,
          apiKeyHelper: helper,
          agentsMdPath: join(root, "no-agents-md"),
        }),
      ],
      log: (line) => diagnostics.push(line),
    });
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
        threadId: "thread-h",
        turnId: "turn-x",
        senderUserId: "user-1",
        text: "",
        resumeSessionId: null,
        model: "sonnet",
        ghToken: null,
        harness: "pi",
        ...extra,
      });

      // 1. A normal pi turn, with the pi tools in its request.
      connection.receive(
        encodeLine(start({ turnId: "turn-old", text: "OLD-PI-PROMPT" })),
      );
      expect(await until("turn-old")).toMatchObject({
        outcome: { status: "completed" },
      });
      const oldSession = events("turn-old").find((e) => e.kind === "session")
        ?.sessionId as string;
      const first = anthropic.requests[0] as { tools?: { name: string }[] };
      expect(first.tools?.map((t) => t.name)).toContain("bash");

      // 2. A seed turn from that pi session, over the limit: the handoff
      // turn runs in the old pi session.
      items.push(
        ...transcriptTurn("turn-old", "OLD-PI-PROMPT", [
          {
            kind: "session",
            parentCallId: null,
            harness: "pi",
            harnessVersion: PI_VERSION,
            sessionId: oldSession,
            model: null,
          },
          {
            kind: "text",
            parentCallId: null,
            partId: "t",
            text: FAKE_ANSWER,
          },
        ]),
      );
      const before = anthropic.requests.length;
      const keysBefore = anthropic.keys.length;
      connection.receive(
        encodeLine(
          start({
            turnId: "turn-seed",
            text: "Go on.",
            resumeSessionId: oldSession,
            seed: { fromHarness: "pi", transcriptRef: REF },
          }),
        ),
      );
      expect(await until("turn-seed")).toMatchObject({
        outcome: { status: "completed" },
      });
      const after = anthropic.requests.slice(before) as {
        system?: unknown;
        messages: Message[];
        tools?: { name: string }[];
      }[];
      expect(after.length).toBe(2);
      const [handoff, turn] = after as [(typeof after)[0], (typeof after)[0]];
      // The handoff request: the old session, and no tools at all.
      expect(handoff.tools ?? []).toEqual([]);
      expect(JSON.stringify(handoff.messages)).toContain("OLD-PI-PROMPT");
      expect(JSON.stringify(handoff.messages)).toContain(
        "Write a handoff summary",
      );
      expect(JSON.stringify(handoff.system ?? "")).not.toContain("hd-mcp");
      // Both requests have the seed turn's token.
      expect(anthropic.keys.slice(keysBefore)).toEqual([TOKEN, TOKEN]);
      // The turn: a new session from the summary, with the pi tools.
      const names = (turn.tools ?? []).map((t) => t.name);
      for (const name of PI_SEED_TOOL_NAMES) expect(names).toContain(name);
      const json = JSON.stringify(turn.messages);
      expect(json).toContain(
        "[The summary of the earlier part of this thread:]",
      );
      expect(json).not.toContain("OLD-PI-PROMPT");
      const newSession = events("turn-seed").find((e) => e.kind === "session")
        ?.sessionId as string;
      expect(newSession).not.toBe(oldSession);
    } finally {
      await runner.shutdown().catch(() => {});
      anthropic.stop();
      plane.stop();
    }
    expect(diagnostics.join("\n")).not.toContain(TOKEN);
  },
  180_000,
);
