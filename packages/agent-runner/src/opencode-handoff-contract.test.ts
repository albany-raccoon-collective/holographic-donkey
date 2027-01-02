// The contract test of the handoff summary from opencode (#1187): the whole
// runner runs a normal opencode turn with MCP tools, then a seed turn to
// Claude Code (the fake one) whose transcript is over the limit, so the
// handoff turn runs in the opencode session on the same pinned opencode
// server. A fake model server keeps each request. The test checks that the
// model request of the handoff has no tools, also no MCP tools of a server
// that the first turn added, that it has the seed turn's token, and that
// the new session starts with its answer. It needs opencode 1.19.6 as
// `HD_OPENCODE_PATH` or as `opencode` on PATH, and npm to install
// `@opencode-ai/plugin`, else it is skipped. No real credential: the tokens
// are dummy values.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
import { claudeCodeHarness } from "./claude-code.ts";
import { claudeCodeProjectDir } from "./claude-code-seed.ts";
import { OPENCODE_VERSION, opencodeHarness } from "./opencode.ts";
import { AgentRunner, HANDOFF_PROMPT } from "./runner.ts";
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
    `skipped: the opencode handoff contract test needs opencode ${OPENCODE_VERSION} (HD_OPENCODE_PATH or opencode on PATH)`,
  );
}

const REF = "ref-opencode-handoff-contract-1";
const fakeClaude = join(import.meta.dir, "test", "fake-claude.ts");
const mcpProbe = join(import.meta.dir, "test", "mcp-probe.ts");
// The relay gives each turn its own token, as `apiKeyHelper` does.
const tokenOf = (turnId: string) =>
  `hdt_test-token-not-real-${turnId.padEnd(24, "0")}`;

// The part of the models.dev catalog that opencode needs for the model of
// the turns, so no catalog comes from the internet.
const model = (id: string, name: string, context: number) => ({
  id,
  name,
  family: id.replace(/-\d.*$/, ""),
  attachment: true,
  reasoning: true,
  tool_call: true,
  temperature: false,
  release_date: "2026-09-28",
  last_updated: "2026-09-28",
  modalities: { input: ["text", "image"], output: ["text"] },
  open_weights: false,
  limit: { context, output: 64_000 },
  cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
});
const CATALOG = {
  anthropic: {
    id: "anthropic",
    env: ["ANTHROPIC_API_KEY"],
    npm: "@ai-sdk/anthropic",
    name: "Anthropic",
    models: {
      "claude-sonnet-5-5": model("claude-sonnet-5-5", "Claude Sonnet 5.5", 1e6),
      "claude-haiku-5-5": model("claude-haiku-5-5", "Claude Haiku 5.5", 2e5),
    },
  },
};

let dir: string;
let home: string;
let work: string;
let ready = false;

beforeAll(() => {
  if (!pinned) return;
  dir = mkdtempSync(join(tmpdir(), "hd-opencode-handoff-contract-"));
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
type Request = {
  messages: Message[];
  tools?: { name: string }[];
  tool_choice?: unknown;
};
const blocks = (message: Message): Block[] =>
  typeof message.content === "string"
    ? [{ type: "text", text: message.content }]
    : message.content;
const userText = (request: Request): string[] =>
  request.messages
    .filter((m) => m.role === "user")
    .flatMap(blocks)
    .filter((b) => b.type === "text")
    .map((b) => String(b.text));

test.skipIf(!pinned)(
  "the handoff request in the opencode session has no tools, also no MCP tools, is billed to the seed turn, and its answer starts the new session",
  async () => {
    if (!ready) return;
    const helper = join(dir, "api-key-helper.sh");
    writeFileSync(
      helper,
      `#!/bin/sh\nprintf 'hdt_test-token-not-real-%s' "$HD_TURN_ID"\nn=$((24 - \${#HD_TURN_ID})); while [ $n -gt 0 ]; do printf 0; n=$((n - 1)); done\necho\n`,
    );
    chmodSync(helper, 0o755);
    const modelsPath = join(dir, "models.json");
    writeFileSync(modelsPath, JSON.stringify(CATALOG));
    // The `hd` server of the config, and one server of the repo's
    // `.mcp.json`, which the first turn adds with `POST /mcp`: each lists
    // the tool `ping`.
    const hdMcp = join(dir, "hd-mcp");
    writeFileSync(
      hdMcp,
      `#!/bin/sh\nexec "${process.execPath}" "${mcpProbe}" "${dir}/hd-probe.json"\n`,
    );
    chmodSync(hdMcp, 0o755);
    writeFileSync(
      join(work, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          repoprobe: {
            command: process.execPath,
            args: [mcpProbe, join(dir, "repo-probe.json")],
          },
        },
      }),
    );

    const anthropic = startFakeAnthropic();
    // The items come after the first turn, which gives the session ID.
    const items: TranscriptPageItem[] = [];
    const plane = startFakeControlPlane({
      token: tokenOf("turn-seed"),
      ref: REF,
      items,
    });
    const diagnostics: string[] = [];
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      FAKE_CLAUDE_LOG: join(dir, "claude.jsonl"),
    };
    const runner = new AgentRunner({
      stateDir: join(dir, "state"),
      claudePath: fakeClaude,
      cwd: work,
      anthropicBaseUrl: anthropic.url,
      controlPlaneUrl: plane.url,
      apiKeyHelper: helper,
      seedMaxTokens: 10,
      env,
      harnesses: [
        claudeCodeHarness({
          claudePath: fakeClaude,
          cwd: work,
          anthropicBaseUrl: anthropic.url,
          apiKeyHelper: helper,
        }),
        opencodeHarness({
          opencodePath,
          cwd: work,
          anthropicBaseUrl: anthropic.url,
          modelsPath,
          pluginParentDir: dir,
          hdMcp,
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

      // 1. A normal opencode turn: it has the tools, also the MCP tools.
      connection.receive(
        encodeLine(start({ turnId: "turn-native", text: "NATIVE-PROMPT" })),
      );
      expect(await until("turn-native")).toMatchObject({
        outcome: { status: "completed" },
      });
      const oldSession = events("turn-native").find(
        (e) => e.kind === "session",
      );
      const sessionId =
        oldSession?.kind === "session" ? oldSession.sessionId : "";
      expect(sessionId).toStartWith("ses_");
      const native = anthropic.requests as Request[];
      expect(native).toHaveLength(1);
      const nativeTools = (native[0]?.tools ?? []).map((t) => t.name);
      expect(nativeTools).toContain("bash");
      expect(nativeTools).toContain("hd_ping");
      expect(nativeTools).toContain("repoprobe_ping");
      expect(anthropic.keys[0]).toBe(tokenOf("turn-native"));

      // 2. A seed turn to Claude Code from that session, over the limit.
      items.push(
        ...transcriptTurn("turn-native", "NATIVE-PROMPT", [
          {
            kind: "session",
            parentCallId: null,
            harness: "opencode",
            harnessVersion: OPENCODE_VERSION,
            sessionId,
            model: "anthropic/claude-sonnet-5-5",
          },
          {
            kind: "text",
            parentCallId: null,
            partId: "t1",
            text: FAKE_ANSWER,
          },
        ]),
      );
      connection.receive(
        encodeLine(
          start({
            turnId: "turn-seed",
            harness: "claude-code",
            text: "What did we do so far?",
            seed: { fromHarness: "opencode", transcriptRef: REF },
            integrations: ["notion"],
          }),
        ),
      );
      expect(await until("turn-seed")).toMatchObject({
        outcome: { status: "completed" },
      });

      // One model request for the handoff, in the old session: the old
      // prompt, then the handoff prompt last.
      const after = (anthropic.requests as Request[]).slice(1);
      expect(after).toHaveLength(1);
      const handoff = after[0] as Request;
      const text = userText(handoff);
      expect(text).toContain("NATIVE-PROMPT");
      expect(text.at(-1)).toBe(HANDOFF_PROMPT);
      // The hard check (#1187): no tools, and no tool choice.
      expect(handoff.tools ?? []).toEqual([]);
      expect(handoff.tool_choice).toBeUndefined();
      expect(JSON.stringify(handoff)).not.toContain("_ping");
      // Billing: the seed turn's token, so the proxy bills its sender.
      expect(anthropic.keys[1]).toBe(tokenOf("turn-seed"));

      // The new Claude Code session starts with the handoff's answer.
      const runs = readFileSync(join(dir, "claude.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { args: string[] });
      expect(runs).toHaveLength(1);
      const args = runs[0]?.args ?? [];
      const newSession = args[args.indexOf("--resume") + 1] as string;
      const file = readFileSync(
        join(claudeCodeProjectDir(home, work), `${newSession}.jsonl`),
        "utf8",
      );
      expect(file).toContain(
        JSON.stringify(
          `[The summary of the earlier part of this thread:]\n\n${FAKE_ANSWER}`,
        ).slice(1, -1),
      );
      expect(file).not.toContain("NATIVE-PROMPT");
      for (const token of [tokenOf("turn-seed"), tokenOf("turn-native")]) {
        expect(diagnostics.join("\n")).not.toContain(token);
        expect(file).not.toContain(token);
      }
    } finally {
      await runner.shutdown().catch(() => {});
      anthropic.stop();
      plane.stop();
    }
  },
  180_000,
);
