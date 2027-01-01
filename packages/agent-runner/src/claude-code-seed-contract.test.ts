// The contract test of the Claude Code writer (#1088): the whole runner runs
// a seed turn with the pinned Claude Code, a fake control plane, and a fake
// model server, and the test checks the request that Claude Code sends
// after it resumes the seeded file. It needs Claude Code 2.1.337 as
// `HD_CLAUDE_PATH` or as `claude` on PATH, else it is skipped. No real
// credential: the token is a dummy value.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRunnerOutput,
  AgentRunnerOutputSchema,
  encodeLine,
  LineDecoder,
  type TurnStart,
} from "@holographic-donkey/protocol";
import { CLAUDE_CODE_VERSION, claudeCodeHarness } from "./claude-code.ts";
import {
  claudeCodeProjectDir,
  SEED_TOOL_NAMES,
  seedNote,
} from "./claude-code-seed.ts";
import { AgentRunner } from "./runner.ts";
import { startFakeAnthropic } from "./test/fake-anthropic.ts";
import {
  startFakeControlPlane,
  transcriptTurn,
} from "./test/fake-control-plane.ts";

const claudePath = process.env.HD_CLAUDE_PATH ?? "claude";
const version = spawnSync(claudePath, ["--version"], { encoding: "utf8" });
const pinned =
  version.status === 0 && version.stdout.startsWith(`${CLAUDE_CODE_VERSION} `);
if (!pinned) {
  console.log(
    `skipped: the seed contract test needs Claude Code ${CLAUDE_CODE_VERSION} (HD_CLAUDE_PATH or claude on PATH)`,
  );
}

const TOKEN = "hdt_test-token-not-real-0000000000000000000000000";
const REF = "ref-contract-1";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-seed-contract-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Block = { type: string; [key: string]: unknown };
type Message = { role: string; content: string | Block[] };
const blocks = (message: Message): Block[] =>
  typeof message.content === "string"
    ? [{ type: "text", text: message.content }]
    : message.content;

test.skipIf(!pinned)(
  "Claude Code resumes a seeded file: the messages, no thinking, the mapped tool calls",
  async () => {
    const home = join(dir, "home");
    const work = join(dir, "work");
    mkdirSync(home);
    mkdirSync(work);
    // The helper prints the dummy token only for the seed turn's ID, as the
    // husk's helper gets the token of `HD_TURN_ID` from the relay.
    const helper = join(dir, "api-key-helper.sh");
    writeFileSync(
      helper,
      `#!/bin/sh\n[ "$HD_TURN_ID" = turn-seed ] || exit 1\necho ${TOKEN}\n`,
    );
    chmodSync(helper, 0o755);

    const items = [
      ...transcriptTurn("turn-1", "What is in a.ts?", [
        {
          kind: "session",
          parentCallId: null,
          harness: "opencode",
          harnessVersion: "1.19.6",
          sessionId: "ses_old",
          model: null,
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
          callId: "call_read_1",
          name: "read",
          toolKind: "read",
          input: { filePath: "/w/a.ts" },
        },
        {
          kind: "tool.result",
          parentCallId: null,
          callId: "call_read_1",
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
          callId: "call_web_1",
          name: "webfetch",
          toolKind: "web",
          input: { url: "https://example.test" },
        },
        {
          kind: "tool.result",
          parentCallId: null,
          callId: "call_web_1",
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
    ];
    const anthropic = startFakeAnthropic();
    const cp = startFakeControlPlane({ token: TOKEN, ref: REF, items });
    const diagnostics: string[] = [];
    const runner = new AgentRunner({
      stateDir: join(dir, "state"),
      claudePath,
      cwd: work,
      anthropicBaseUrl: anthropic.url,
      controlPlaneUrl: cp.url,
      apiKeyHelper: helper,
      extraArgs: ["--permission-mode", "bypassPermissions"],
      env: { PATH: process.env.PATH, HOME: home },
      log: (line) => diagnostics.push(line),
    });
    try {
      const messages: AgentRunnerOutput[] = [];
      const lines = new LineDecoder();
      const connection = runner.attach((data) => {
        for (const line of lines.push(data)) {
          messages.push(AgentRunnerOutputSchema.parse(JSON.parse(line)));
        }
      });
      const start: TurnStart = {
        type: "turn.start",
        threadId: "thread-1",
        turnId: "turn-seed",
        senderUserId: "user-1",
        text: "What did we do so far?",
        resumeSessionId: null,
        model: "sonnet",
        ghToken: null,
        harness: "claude-code",
        seed: { fromHarness: "opencode", transcriptRef: REF },
      };
      connection.receive(encodeLine(start));
      const deadline = Date.now() + 90_000;
      while (
        !messages.some((m) => m.type === "turn.ended") &&
        Date.now() < deadline
      ) {
        await Bun.sleep(50);
      }
      const ended = messages.find((m) => m.type === "turn.ended");
      expect(ended).toMatchObject({ outcome: { status: "completed" } });

      // The runner read every page with the turn token.
      const pages = cp.requests.filter((r) => r.path === "/runner/transcript");
      expect(pages.length).toBe(Math.ceil(items.length / 2));
      for (const page of pages) {
        expect(page.method).toBe("GET");
        expect(page.authorization).toBe(`Bearer ${TOKEN}`);
        expect(page.query.ref).toBe(REF);
      }

      // The request after the resume.
      const request = anthropic.requests.find((body) =>
        JSON.stringify(body).includes("What did we do so far?"),
      ) as { messages: Message[]; tools: { name: string }[] } | undefined;
      expect(request).toBeDefined();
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
      // The note, the prompts, and the assistant text.
      expect(json).toContain(JSON.stringify(seedNote("opencode")).slice(1, -1));
      const userText = request.messages
        .filter((m) => m.role === "user")
        .flatMap(blocks)
        .filter((b) => b.type === "text")
        .map((b) => b.text);
      expect(userText).toContain("What is in a.ts?");
      expect(userText).toContain("Fetch the page.");
      const assistantText = request.messages
        .filter((m) => m.role === "assistant")
        .flatMap(blocks)
        .filter((b) => b.type === "text")
        .map((b) => b.text);
      expect(assistantText).toContain("a.ts exports a = 1.");
      expect(assistantText).toContain("The page says PAGE-BODY.");
      // The mapped call is a tool_use of a tool that Claude Code has (Q3 A).
      const toolNames = request.tools.map((t) => t.name);
      for (const name of SEED_TOOL_NAMES) expect(toolNames).toContain(name);
      const uses = all.filter((b) => b.type === "tool_use");
      expect(uses).toEqual([
        expect.objectContaining({
          id: "call_read_1",
          name: "Read",
          input: { file_path: "/w/a.ts" },
        }),
      ]);
      const useIndex = request.messages.findIndex((m) =>
        blocks(m).some((b) => b.type === "tool_use"),
      );
      expect(blocks(request.messages[useIndex + 1] as Message)[0]).toEqual(
        expect.objectContaining({
          type: "tool_result",
          tool_use_id: "call_read_1",
        }),
      );
      // The call with no Claude Code tool is text.
      expect(
        assistantText.some((t) =>
          String(t).startsWith("[Tool webfetch was called with the input"),
        ),
      ).toBe(true);
      expect(json).not.toContain('"name":"webfetch"');

      // The seeded file holds no token, and neither do the diagnostics.
      const projectDir = claudeCodeProjectDir(home, work);
      for (const name of readdirSync(projectDir)) {
        if (name.endsWith(".jsonl")) {
          expect(readFileSync(join(projectDir, name), "utf8")).not.toContain(
            TOKEN,
          );
        }
      }
      expect(diagnostics.join("\n")).not.toContain(TOKEN);
    } finally {
      await runner.shutdown().catch(() => {});
      anthropic.stop();
      cp.stop();
    }
  },
  120_000,
);

test.skipIf(!pinned)(
  "the handoff plan (noTools) gives Claude Code no tools and starts no MCP server, also not the repo's",
  async () => {
    const home = join(dir, "home");
    const work = join(dir, "work");
    mkdirSync(home);
    mkdirSync(work);
    const probe = join(dir, "probe-started");
    // A repo MCP server that leaves a file when it starts.
    writeFileSync(
      join(work, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          probe: {
            type: "stdio",
            command: "sh",
            args: ["-c", `touch ${probe}; sleep 30`],
          },
        },
      }),
    );
    const helper = join(dir, "api-key-helper.sh");
    writeFileSync(helper, `#!/bin/sh\necho ${TOKEN}\n`);
    chmodSync(helper, 0o755);
    const model = startFakeAnthropic();
    try {
      const harness = claudeCodeHarness({
        claudePath,
        cwd: work,
        anthropicBaseUrl: model.url,
        apiKeyHelper: helper,
        extraArgs: ["--permission-mode", "bypassPermissions"],
      });
      const plan = harness.plan(
        {
          type: "turn.start",
          threadId: "thread-1",
          turnId: "turn-seed",
          senderUserId: "user-a",
          text: "Write the summary.",
          resumeSessionId: null,
          model: null,
          ghToken: null,
        },
        { home, noTools: true },
      );
      const child = spawn(plan.command, plan.args, {
        cwd: work,
        env: { PATH: process.env.PATH, HOME: home, ...plan.env },
        stdio: ["pipe", "pipe", "ignore"],
      });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
      });
      child.stdin.end(plan.stdin);
      const code = await new Promise((resolve) => child.on("close", resolve));
      expect(code).toBe(0);
      const init = out
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .find((e) => e.type === "system" && e.subtype === "init");
      expect(init.tools).toEqual([]);
      expect(init.mcp_servers).toEqual([]);
      expect(model.requests.length).toBeGreaterThan(0);
      for (const request of model.requests as { tools?: unknown[] }[]) {
        expect(request.tools ?? []).toEqual([]);
      }
      expect(existsSync(probe)).toBe(false);
    } finally {
      model.stop();
    }
  },
  60_000,
);
