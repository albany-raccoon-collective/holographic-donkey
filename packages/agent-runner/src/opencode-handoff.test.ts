// The handoff summary from an opencode session (#1187) with the fake
// `opencode serve` (`test/fake-opencode.ts`) and the fake Claude Code: a
// seed turn to Claude Code whose transcript is over the limit runs one turn
// with `HANDOFF_PROMPT` in the old opencode session, with the agent that has
// no tools. The contract test with the real opencode is
// `opencode-handoff-contract.test.ts`.
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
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
  type RunnerTurnEvent,
  type TranscriptEvent,
  type TranscriptPageItem,
  type TurnEnded,
  type TurnStart,
  type TurnStop,
} from "@holographic-donkey/protocol";
import { claudeCodeHarness } from "./claude-code.ts";
import { claudeCodeProjectDir } from "./claude-code-seed.ts";
import {
  OPENCODE_HANDOFF_AGENT,
  OPENCODE_VERSION,
  opencodeConfig,
  opencodeHarness,
} from "./opencode.ts";
import {
  AgentRunner,
  type AgentRunnerOptions,
  HANDOFF_PROMPT,
  handoffNotice,
} from "./runner.ts";
import {
  startFakeControlPlane,
  transcriptTurn,
} from "./test/fake-control-plane.ts";

setDefaultTimeout(20_000);

const fakeOpencode = join(import.meta.dir, "test", "fake-opencode.ts");
const fakeClaude = join(import.meta.dir, "test", "fake-claude.ts");
chmodSync(fakeOpencode, 0o755);
chmodSync(fakeClaude, 0o755);

const REF = "ref-handoff-1";
// The relay gives each turn its own token, as `apiKeyHelper` does.
const tokenOf = (turnId: string) =>
  `hdt_test-token-not-real-${turnId.padEnd(24, "0")}`;

interface ModelRequest {
  sessionID: string;
  agent: string | null;
  tools: string[];
  key: string | null;
}

let dir: string;
let home: string;
let cwd: string;
let cleanup: (() => unknown)[];
let model: { url: string; requests: ModelRequest[] };
let items: TranscriptPageItem[];
let planeUrl: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-opencode-handoff-"));
  home = join(dir, "home");
  cwd = join(dir, "repo");
  mkdirSync(home);
  mkdirSync(cwd);
  mkdirSync(join(dir, "plugins"));
  cleanup = [];
  const requests: ModelRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Omit<ModelRequest, "key">;
      requests.push({ ...body, key: req.headers.get("x-api-key") });
      return Response.json({});
    },
  });
  cleanup.push(() => server.stop(true));
  model = { url: `http://127.0.0.1:${server.port}/model`, requests };
  const helper = join(dir, "api-key-helper.sh");
  writeFileSync(
    helper,
    `#!/bin/sh\necho "$HD_TURN_ID" >> "${dir}/helper-turns"\nprintf 'hdt_test-token-not-real-%s' "$HD_TURN_ID"\nn=$((24 - \${#HD_TURN_ID})); while [ $n -gt 0 ]; do printf 0; n=$((n - 1)); done\necho\n`,
  );
  chmodSync(helper, 0o755);
  // The transcript comes after the first turn, which gives the session ID.
  items = [];
  const plane = startFakeControlPlane({
    token: tokenOf("turn-seed"),
    ref: REF,
    items,
  });
  cleanup.push(() => plane.stop());
  planeUrl = plane.url;
});

afterEach(async () => {
  for (const step of cleanup) await step();
  rmSync(dir, { recursive: true, force: true });
});

function makeRunner(
  handoffMode?: string,
  options: Partial<AgentRunnerOptions> = {},
) {
  const diagnostics: string[] = [];
  const runner = new AgentRunner({
    stateDir: join(dir, "state"),
    claudePath: fakeClaude,
    cwd,
    anthropicBaseUrl: model.url,
    controlPlaneUrl: planeUrl,
    apiKeyHelper: join(dir, "api-key-helper.sh"),
    killGraceMs: 500,
    seedMaxTokens: 10,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      FAKE_OPENCODE_LOG: join(dir, "opencode.jsonl"),
      FAKE_CLAUDE_LOG: join(dir, "claude.jsonl"),
      FAKE_CLAUDE_STATE_DIR: join(dir, "state"),
    },
    harnesses: [
      claudeCodeHarness({
        claudePath: fakeClaude,
        cwd,
        anthropicBaseUrl: model.url,
        apiKeyHelper: join(dir, "api-key-helper.sh"),
      }),
      opencodeHarness({
        opencodePath: fakeOpencode,
        cwd,
        anthropicBaseUrl: model.url,
        pluginParentDir: join(dir, "plugins"),
        modelsPath: "/dev/null",
        ...(handoffMode ? { env: { FAKE_OPENCODE_HANDOFF: handoffMode } } : {}),
      }),
    ],
    log: (line) => diagnostics.push(line),
    ...options,
  });
  cleanup.push(() => runner.shutdown().catch(() => {}));
  const messages: AgentRunnerOutputLine[] = [];
  const lines = new LineDecoder();
  const connection = runner.attach((data) => {
    for (const line of lines.push(data)) {
      messages.push(AgentRunnerOutputLineSchema.parse(JSON.parse(line)));
    }
  });
  const endedOf = (turnId: string) =>
    messages.find(
      (m): m is TurnEnded => m.type === "turn.ended" && m.turnId === turnId,
    );
  return {
    runner,
    diagnostics,
    messages,
    send: (message: TurnStart | TurnStop) =>
      connection.receive(encodeLine(message)),
    until: async (turnId: string, ms = 10_000) => {
      const deadline = Date.now() + ms;
      while (!endedOf(turnId)) {
        if (Date.now() > deadline) throw new Error(`${turnId} timed out`);
        await Bun.sleep(10);
      }
      return endedOf(turnId) as TurnEnded;
    },
    events: (turnId: string): TranscriptEvent[] =>
      messages
        .filter(
          (m): m is RunnerTurnEvent =>
            m.type === "turn.event" && m.turnId === turnId,
        )
        .flatMap((m) => ("events" in m ? m.events : [])),
  };
}

const start = (turnId: string, extra: Partial<TurnStart> = {}): TurnStart => ({
  type: "turn.start",
  threadId: "thread-1",
  turnId,
  senderUserId: "user-a",
  text: "hello",
  resumeSessionId: null,
  model: "opus",
  ghToken: null,
  harness: "opencode",
  ...extra,
});

interface LogEntry {
  type: string;
  path?: string;
  body?: Record<string, unknown>;
  pid?: number;
}
const opencodeLog = (): LogEntry[] => {
  try {
    return readFileSync(join(dir, "opencode.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
};
const requests = (path: string) =>
  opencodeLog().filter((e) => e.type === "request" && e.path?.endsWith(path));

interface ClaudeRun {
  args: string[];
  vars: Record<string, string | undefined>;
  pid: number;
}
const claudeRuns = (): ClaudeRun[] => {
  try {
    return readFileSync(join(dir, "claude.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
};

/**
 * Runs one opencode turn, so the fake server has a session, then gives the
 * control plane a transcript with that session. Returns the session ID.
 */
async function nativeTurn(r: ReturnType<typeof makeRunner>): Promise<string> {
  r.send(start("turn-native", { integrations: ["notion"] }));
  expect((await r.until("turn-native")).outcome).toEqual({
    status: "completed",
  });
  const session = r.events("turn-native").find((e) => e.kind === "session");
  const sessionId = session?.kind === "session" ? session.sessionId : "";
  expect(sessionId).toStartWith("ses_");
  items.push(
    ...transcriptTurn("turn-native", "hello", [
      {
        kind: "session",
        parentCallId: null,
        harness: "opencode",
        harnessVersion: OPENCODE_VERSION,
        sessionId,
        model: "anthropic/claude-opus-5-5",
      },
      {
        kind: "text",
        parentCallId: null,
        partId: "t1",
        text: "OLD-ANSWER of the opencode session",
      },
    ]),
  );
  return sessionId;
}

/** The seed turn to Claude Code, from the opencode session. */
const seedTurn = (extra: Partial<TurnStart> = {}) =>
  start("turn-seed", {
    harness: "claude-code",
    text: "new prompt",
    resumeSessionId: "stale-session-must-be-ignored",
    seed: { fromHarness: "opencode", transcriptRef: REF },
    integrations: ["notion"],
    ...extra,
  });

const resumed = (run: ClaudeRun | undefined) => {
  const args = run?.args ?? [];
  return args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
};

test("the config has the handoff agent, hidden, not a subagent, with every tool denied", () => {
  const config = opencodeConfig({
    anthropicBaseUrl: "http://proxy",
    hdMcp: "/usr/local/bin/hd-mcp",
    pluginUrl: "file:///p.js",
  }) as { agent: Record<string, unknown>; permission: unknown };
  expect(config.agent[OPENCODE_HANDOFF_AGENT]).toEqual({
    description: "The HD handoff summary. It has no tools.",
    mode: "primary",
    hidden: true,
    permission: { "*": "deny" },
  });
  // The other agents keep every tool.
  expect(config.permission).toBe("allow");
});

test("a seed turn from opencode over the limit runs the handoff in the old session with no tools, billed to the seed turn, and the new session starts with its last text", async () => {
  writeFileSync(
    join(cwd, ".mcp.json"),
    JSON.stringify({
      mcpServers: { repoprobe: { command: "/bin/true", args: [] } },
    }),
  );
  const r = makeRunner();
  const oldSession = await nativeTurn(r);
  const mcpBefore = requests("/mcp").length;
  // The first turn added notion and the repo's server.
  expect(mcpBefore).toBe(2);
  const modelBefore = model.requests.length;
  const promptsBefore = requests("/prompt_async").length;

  r.send(seedTurn());
  expect((await r.until("turn-seed")).outcome).toEqual({
    status: "completed",
  });

  // One prompt on the old session: the handoff prompt, with the handoff
  // agent, and no `tools` map that opencode would keep for the session.
  const prompts = requests("/prompt_async").slice(promptsBefore);
  expect(prompts).toHaveLength(1);
  const prompt = prompts[0] as LogEntry;
  expect(prompt.path).toBe(`/session/${oldSession}/prompt_async`);
  expect(prompt.body).toEqual({
    model: { providerID: "anthropic", modelID: "claude-opus-5-5" },
    agent: OPENCODE_HANDOFF_AGENT,
    parts: [{ type: "text", text: HANDOFF_PROMPT }],
  });
  // The handoff adds no MCP server, also not for the seed turn's
  // integrations.
  expect(requests("/mcp")).toHaveLength(mcpBefore);

  // One model request for the handoff: no tools, and the seed turn's token.
  const handoff = model.requests.slice(modelBefore);
  expect(handoff).toEqual([
    {
      sessionID: oldSession,
      agent: OPENCODE_HANDOFF_AGENT,
      tools: [],
      key: tokenOf("turn-seed"),
    },
  ]);
  // The first turn had its tools, also the MCP tools.
  expect(model.requests[0]?.tools).toContain("notion_probe");
  expect(model.requests[0]?.tools).toContain("repoprobe_probe");
  // After the handoff, the plugin forgets the token of the old session.
  const headers = await fetch(
    `${opencodeUrl(r)}/test/chat-headers?session=${oldSession}`,
    { headers: { authorization: opencodeAuthorization(r) } },
  ).then((res) => res.json());
  expect(headers).toEqual({ "x-api-key": "hd-no-turn-token" });

  // The new Claude Code session has only the note and the last text of the
  // handoff turn, and the turn resumes it.
  const runs = claudeRuns();
  expect(runs).toHaveLength(1);
  const sessionId = resumed(runs[0]) as string;
  expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
  const file = readFileSync(
    join(claudeCodeProjectDir(home, cwd), `${sessionId}.jsonl`),
    "utf8",
  );
  expect(file).toContain(
    JSON.stringify(
      "[The summary of the earlier part of this thread:]\n\nFAKE-OK",
    ).slice(1, -1),
  );
  expect(file).not.toContain("OLD-ANSWER");
  expect(file).not.toContain('"first"');
  expect(file).not.toContain(tokenOf("turn-seed"));

  // The control plane gets the notice first, and no event of the handoff.
  const events = r.events("turn-seed");
  expect(events[0]).toEqual({
    kind: "notice",
    parentCallId: null,
    text: handoffNotice("Claude Code", "opencode"),
  });
  expect(JSON.stringify(events)).not.toContain(HANDOFF_PROMPT);
  expect(JSON.stringify(events)).not.toContain(oldSession);
  expect(r.diagnostics.join("\n")).not.toContain(tokenOf("turn-seed"));
});

test("the handoff turn's usage is in the seed turn's result usage", async () => {
  const r = makeRunner();
  await nativeTurn(r);
  r.send(seedTurn());
  expect((await r.until("turn-seed")).outcome).toEqual({
    status: "completed",
  });
  const results = r.events("turn-seed").filter((e) => e.kind === "result");
  expect(results).toHaveLength(1);
  // The fake opencode gives 3 input, 5 output, and 7 cache-read tokens for
  // each of its two steps (6, 10, 14); the fake Claude Code 3, 5, and 7.
  expect(results[0]?.kind === "result" && results[0].usage).toMatchObject({
    input: 9,
    output: 15,
    cacheRead: 21,
  });
});

test("a handoff on a new server, as after a restart, starts the server and fails when opencode has no such session", async () => {
  const r = makeRunner();
  await nativeTurn(r);
  // The fake server keeps its sessions only in memory.
  await r.runner.shutdown();
  const again = makeRunner();
  again.send(seedTurn());
  const { outcome } = await again.until("turn-seed");
  expect(outcome.status === "failed" && outcome.reason).toEndWith(
    "and the handoff summary failed: the opencode turn did not complete.",
  );
  expect(again.runner.serverPid("opencode")).toBeNumber();
  expect(claudeRuns()).toEqual([]);
});

test("a handoff turn that ends with an error fails the seed turn, and Claude Code does not start", async () => {
  const r = makeRunner("error");
  await nativeTurn(r);
  r.send(seedTurn());
  const { outcome } = await r.until("turn-seed");
  expect(outcome.status).toBe("failed");
  expect(outcome.status === "failed" && outcome.reason).toEndWith(
    "and the handoff summary failed: the opencode turn did not complete.",
  );
  expect(claudeRuns()).toEqual([]);
  expect(r.events("turn-seed")).toEqual([]);
  // The error text of opencode goes into no diagnostic.
  expect(r.diagnostics.join("\n")).not.toContain("boom");
});

test("a handoff turn with no text fails the seed turn", async () => {
  const r = makeRunner("silent");
  await nativeTurn(r);
  r.send(seedTurn());
  const { outcome } = await r.until("turn-seed");
  expect(outcome.status === "failed" && outcome.reason).toEndWith(
    "and the handoff summary failed: the opencode turn gave no summary.",
  );
  expect(claudeRuns()).toEqual([]);
});

test("a server that exits during the handoff fails the seed turn", async () => {
  const r = makeRunner("crash");
  await nativeTurn(r);
  r.send(seedTurn());
  const { outcome } = await r.until("turn-seed");
  expect(outcome.status === "failed" && outcome.reason).toEndWith(
    "and the handoff summary failed: opencode exited (exit code 3).",
  );
  expect(claudeRuns()).toEqual([]);
});

test("a turn.stop during the handoff aborts the session, the server keeps running, and the turn does not start", async () => {
  const r = makeRunner("hang");
  const oldSession = await nativeTurn(r);
  const pid = r.runner.serverPid("opencode");
  r.send(seedTurn());
  await waitFor(() =>
    requests("/prompt_async").some((e) => e.path?.includes(oldSession)),
  );
  // Wait until the prompt runs.
  await waitFor(() => model.requests.length === 2);
  r.send({
    type: "turn.stop",
    turnId: "turn-seed",
    outcome: { status: "cancelled" },
  });
  expect((await r.until("turn-seed")).outcome).toEqual({
    status: "cancelled",
  });
  await waitFor(() => requests(`/session/${oldSession}/abort`).length === 1);
  await Bun.sleep(700);
  expect(r.runner.serverPid("opencode")).toBe(pid as number);
  expect(claudeRuns()).toEqual([]);
  expect(r.messages.filter((m) => m.type === "turn.ended")).toHaveLength(2);
});

test("a turn.stop during the handoff kills the server if the session does not stop in the grace time", async () => {
  const r = makeRunner("stubborn");
  await nativeTurn(r);
  const pid = r.runner.serverPid("opencode") as number;
  r.send(seedTurn());
  await waitFor(() => model.requests.length === 2);
  r.send({
    type: "turn.stop",
    turnId: "turn-seed",
    outcome: { status: "cancelled" },
  });
  expect((await r.until("turn-seed")).outcome).toEqual({
    status: "cancelled",
  });
  await waitFor(() => !alive(pid));
  expect(claudeRuns()).toEqual([]);
});

test("a transcript with no opencode session fails the seed turn, and no prompt goes to opencode", async () => {
  items.push(
    ...transcriptTurn("turn-1", "hello", [
      { kind: "text", parentCallId: null, partId: "t", text: "answer" },
    ]),
  );
  const r = makeRunner();
  r.send(seedTurn());
  const { outcome } = await r.until("turn-seed");
  expect(outcome.status === "failed" && outcome.reason).toEndWith(
    "and the handoff summary failed: the transcript has no opencode session.",
  );
  expect(requests("/prompt_async")).toEqual([]);
});

function opencodeUrl(r: ReturnType<typeof makeRunner>): string {
  const servers = (
    r.runner as unknown as {
      servers: Map<string, { plan: { url: string; authorization: string } }>;
    }
  ).servers;
  return servers.get("opencode")?.plan.url as string;
}

function opencodeAuthorization(r: ReturnType<typeof makeRunner>): string {
  const servers = (
    r.runner as unknown as {
      servers: Map<string, { plan: { authorization: string } }>;
    }
  ).servers;
  return servers.get("opencode")?.plan.authorization as string;
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
