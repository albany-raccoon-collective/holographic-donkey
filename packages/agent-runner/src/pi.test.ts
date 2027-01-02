// The pi harness (#1069) with a fake pi (`test/fake-pi.ts`) that prints pi
// 0.73.1 JSONL: the process, models.json, the events, the outcome, the
// session, the HD tools paragraph, and the stop.
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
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
  harnessNeedsApiKeyMessage,
  LineDecoder,
  type RunnerAccepts,
  type RunnerTurnEvent,
  type TranscriptEvent,
  TranscriptEventSchema,
  type TurnEnded,
  type TurnStart,
  type TurnStop,
} from "@holographic-donkey/protocol";
import { claudeCodeHarness } from "./claude-code.ts";
import {
  PI_CAPABILITIES,
  PI_NO_TOOLS_FLAGS,
  PI_START_SCRIPT,
  PI_VERSION,
  type PiHarnessOptions,
  piHarness,
  piModelsJson,
  piSessionDir,
  piToolsParagraph,
} from "./pi.ts";
import {
  PI_MCP_JSON_NOTICE,
  PI_MODELS_FAILED_REASON,
  PI_SESSION_MISSING_NOTICE,
  PiTurnEvents,
  piError,
} from "./pi-events.ts";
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

const fakePi = join(import.meta.dir, "test", "fake-pi.ts");
chmodSync(fakePi, 0o755);

// The turn token that the helper prints: a known value, so the tests can
// check that it is in no argv, log line, event, or file of the runner.
const TOKEN = "hdt_test-token-not-real-0123456789abcdefghijklmnop";
const BASE_URL = "http://127.0.0.1:1/proxy";

let dir: string;
let home: string;
let cwd: string;
let cleanup: (() => unknown)[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-pi-"));
  home = join(dir, "home");
  cwd = join(dir, "repo");
  mkdirSync(home);
  mkdirSync(cwd);
  cleanup = [];
  const helper = join(dir, "api-key-helper.sh");
  writeFileSync(
    helper,
    `#!/bin/sh\necho "$HD_TURN_ID" >> "${dir}/helper-turns"\necho '${TOKEN}'\n`,
  );
  chmodSync(helper, 0o755);
  writeFileSync(join(dir, "AGENTS.md"), "managed text\n");
  // The fake pi reads the key that it must get from this file, so the
  // token is not in its environment.
  writeFileSync(join(dir, "expect-key"), TOKEN);
});

afterEach(async () => {
  for (const step of cleanup) await step();
  rmSync(dir, { recursive: true, force: true });
});

function makeRunner(
  options: Partial<AgentRunnerOptions> = {},
  pi: Partial<PiHarnessOptions> = {},
) {
  const diagnostics: string[] = [];
  const runner = new AgentRunner({
    stateDir: join(dir, "state"),
    claudePath: "/bin/false",
    cwd,
    anthropicBaseUrl: BASE_URL,
    apiKeyHelper: join(dir, "api-key-helper.sh"),
    killGraceMs: 500,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      FAKE_PI_LOG: join(dir, "pi.jsonl"),
      FAKE_PI_EXPECT_KEY_FILE: join(dir, "expect-key"),
      ANTHROPIC_API_KEY: "must-not-reach-pi",
      ANTHROPIC_OAUTH_TOKEN: "must-not-reach-pi",
      PI_CODING_AGENT_DIR: "/must/not/load",
      PI_CODING_AGENT_SESSION_DIR: "/must/not/load",
      HD_TURN_ID: "runner-own-turn-id",
    },
    harnesses: [
      claudeCodeHarness({
        claudePath: "/bin/false",
        cwd,
        anthropicBaseUrl: BASE_URL,
        apiKeyHelper: "helper",
      }),
      piHarness({
        piPath: fakePi,
        cwd,
        anthropicBaseUrl: BASE_URL,
        apiKeyHelper: join(dir, "api-key-helper.sh"),
        agentsMdPath: join(dir, "AGENTS.md"),
        ...pi,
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
    send: (message: TurnStart | TurnStop | { type: "runner.hello" }) =>
      connection.receive(encodeLine(message as TurnStart)),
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
        .flatMap((e) => ("events" in e ? e.events : [])),
  };
}

const start = (turnId: string, extra: Partial<TurnStart> = {}): TurnStart => ({
  type: "turn.start",
  threadId: `thread-${turnId}`,
  turnId,
  senderUserId: "user-a",
  text: "hello",
  resumeSessionId: null,
  model: "opus",
  ghToken: null,
  harness: "pi",
  ...extra,
});

interface PiRun {
  pid: number;
  args: string[];
  envNames: string[];
  vars: Record<string, string | undefined>;
  stdin: string;
  models: string | null;
  keyOk: boolean;
  cwd: string;
}
const piRuns = (): PiRun[] => {
  try {
    return readFileSync(join(dir, "pi.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
};

const flagOf = (args: string[], name: string) =>
  args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

const sessionOf = (events: TranscriptEvent[]) =>
  events.find((e) => e.kind === "session") as
    | Extract<TranscriptEvent, { kind: "session" }>
    | undefined;

const notices = (events: TranscriptEvent[]) =>
  events.flatMap((e) => (e.kind === "notice" ? [e.text] : []));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

test("runner.accepts lists pi with its capabilities", () => {
  const r = makeRunner();
  r.send({ type: "runner.hello" });
  const accepts = r.messages.find(
    (m): m is RunnerAccepts => m.type === "runner.accepts",
  );
  expect(accepts?.harnesses?.find((h) => h.id === "pi")).toEqual({
    id: "pi",
    capabilities: {
      subscriptionCredential: false,
      nativeMcp: false,
      projectMcpJson: false,
      worktreeSubagents: false,
      textDeltas: true,
      efforts: ["low", "medium", "high", "xhigh"],
    },
  });
  expect(PI_CAPABILITIES.efforts).not.toContain("max");
});

test("a turn runs one pi -p --mode json with the message on stdin, the full model ID, the thinking level, and the env of pi", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { text: "first", effort: "xhigh" }));
  expect((await r.until("turn-1")).outcome).toEqual({ status: "completed" });
  const [run] = piRuns();
  const args = run?.args ?? [];
  expect(args.slice(0, 7)).toEqual([
    "-p",
    "--mode",
    "json",
    "--provider",
    "anthropic",
    "--model",
    "claude-opus-5-5",
  ]);
  expect(flagOf(args, "--thinking")).toBe("xhigh");
  expect(flagOf(args, "--session-dir")).toBe(piSessionDir(home, cwd));
  expect(args).not.toContain("--session");
  // The managed instructions (by path: pi reads the text), then the HD paragraph.
  const appended = args.flatMap((a, i) =>
    args[i - 1] === "--append-system-prompt" ? [a] : [],
  );
  expect(appended).toEqual([join(dir, "AGENTS.md"), piToolsParagraph([])]);
  expect(run?.stdin).toBe("first");
  expect(run?.cwd).toBe(cwd);
  expect(run?.vars.PI_OFFLINE).toBe("1");
  expect(run?.vars.HD_TURN_ID).toBe("turn-1");
  expect(run?.vars.HD_THREAD_ID).toBe("thread-turn-1");
  for (const name of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_OAUTH_TOKEN",
    "PI_CODING_AGENT_DIR",
    "PI_CODING_AGENT_SESSION_DIR",
  ]) {
    expect(run?.envNames).not.toContain(name);
  }
  // The helper ran for the turn, with the turn's own ID.
  expect(run?.keyOk).toBe(true);
  expect(readFileSync(join(dir, "helper-turns"), "utf8")).toBe("turn-1\n");
});

test("a turn with no model gets the sonnet ID, and no effort gives no --thinking", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { model: null }));
  await r.until("turn-1");
  const args = piRuns()[0]?.args ?? [];
  expect(flagOf(args, "--model")).toBe("claude-sonnet-5-5");
  expect(args).not.toContain("--thinking");
  for (const [effort, level] of [
    ["low", "low"],
    ["medium", "medium"],
    ["high", "high"],
  ] as const) {
    const h = piHarness({
      piPath: fakePi,
      cwd,
      anthropicBaseUrl: BASE_URL,
      apiKeyHelper: "helper",
    });
    const plan = h.plan(start("t", { effort, model: "haiku" }), { home });
    expect(flagOf(plan.args, "--thinking")).toBe(level);
    expect(flagOf(plan.args, "--model")).toBe("claude-haiku-5-5");
  }
});

test("the events of a turn map to transcript events: session, prompt, deltas, text, step, and result", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { text: "first" }));
  await r.until("turn-1");
  const events = r.events("turn-1");
  for (const event of events) TranscriptEventSchema.parse(event);
  const session = sessionOf(events);
  expect(session).toEqual({
    kind: "session",
    parentCallId: null,
    harness: "pi",
    harnessVersion: PI_VERSION,
    sessionId: session?.sessionId as string,
    model: "anthropic/claude-opus-5-5",
  });
  expect(events.slice(1)).toEqual([
    { kind: "prompt", parentCallId: null, text: "first" },
    {
      kind: "part.delta",
      parentCallId: null,
      partId: "m0-0",
      part: "text",
      text: "echo first",
    },
    { kind: "text", parentCallId: null, partId: "m0-0", text: "echo first" },
    {
      kind: "step",
      parentCallId: null,
      model: "claude-opus-5-5",
      usage: { input: 3, output: 5, cacheRead: 7, cacheWrite: 0 },
      stopReason: "stop",
    },
    {
      kind: "result",
      parentCallId: null,
      isError: false,
      text: "echo first",
      usage: { input: 3, output: 5, cacheRead: 7, cacheWrite: 0 },
    },
  ]);
});

test("thinking, tool calls, and tool results map by kind, with an image as its type only", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { text: "tools" }));
  expect((await r.until("turn-1")).outcome).toEqual({ status: "completed" });
  const events = r
    .events("turn-1")
    .filter((e) =>
      ["part.delta", "thinking", "tool.call", "tool.result", "text"].includes(
        e.kind,
      ),
    );
  expect(events).toEqual([
    {
      kind: "part.delta",
      parentCallId: null,
      partId: "m0-0",
      part: "thinking",
      text: "Let me",
    },
    {
      kind: "thinking",
      parentCallId: null,
      partId: "m0-0",
      text: "Let me look.",
    },
    {
      kind: "tool.call",
      parentCallId: null,
      callId: "toolu_1",
      name: "bash",
      toolKind: "shell",
      input: { command: "echo hi" },
    },
    {
      kind: "tool.call",
      parentCallId: null,
      callId: "toolu_2",
      name: "read",
      toolKind: "read",
      input: { path: "a.png" },
    },
    {
      kind: "tool.result",
      parentCallId: null,
      callId: "toolu_1",
      output: [{ type: "text", text: "hi\n" }],
      isError: false,
    },
    {
      kind: "tool.result",
      parentCallId: null,
      callId: "toolu_2",
      output: [{ type: "image", mimeType: "image/png" }],
      isError: true,
    },
    {
      kind: "part.delta",
      parentCallId: null,
      partId: "m1-0",
      part: "text",
      text: "done",
    },
    { kind: "text", parentCallId: null, partId: "m1-0", text: "done" },
  ]);
  expect(JSON.stringify(r.events("turn-1"))).not.toContain("AAAA");
});

test("retries and compactions become notices, an unknown event is raw, and a bad line is dropped with a log line that has no content", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { text: "notices" }));
  expect((await r.until("turn-1")).outcome).toEqual({ status: "completed" });
  const events = r.events("turn-1");
  expect(notices(events)).toEqual([
    "pi retries the model call (attempt 1 of 3) in 2 s: overloaded",
    "The retry of pi worked at attempt 1.",
    "pi compacts the context (threshold).",
    "pi compacted the context.",
  ]);
  expect(events.filter((e) => e.kind === "raw")).toEqual([
    {
      kind: "raw",
      parentCallId: null,
      harness: "pi",
      type: "future_event",
      value: { type: "future_event", detail: 1 },
    },
  ]);
  expect(r.diagnostics).toContain(
    "turn turn-1: pi printed a line that is not JSON",
  );
  expect(r.diagnostics).toContain(
    "turn turn-1: pi printed a line with no event type",
  );
  expect(r.diagnostics.join("\n")).not.toContain("not json");
  expect(r.diagnostics.join("\n")).not.toContain("a string");
});

test("the outcome comes from stopReason, not the exit code: a failed model call with exit 0 fails, a good turn with exit 1 completes", async () => {
  const r = makeRunner();
  const cases: [string, unknown][] = [
    [
      "error",
      {
        status: "failed",
        reason: "pi ended the turn with an error (HTTP 500): boom",
      },
    ],
    [
      "needs-key",
      { status: "failed", reason: harnessNeedsApiKeyMessage("pi") },
    ],
    ["aborted", { status: "failed", reason: "pi aborted the turn." }],
    [
      "no-answer",
      {
        status: "failed",
        reason: "pi ended the turn with no answer from the model.",
      },
    ],
    [
      "crash",
      {
        status: "failed",
        reason: "pi exited before it finished the turn (exit code 3).",
      },
    ],
    ["exit-1", { status: "completed" }],
  ];
  for (const [text] of cases) r.send(start(`turn-${text}`, { text }));
  for (const [text, outcome] of cases) {
    expect((await r.until(`turn-${text}`)).outcome).toEqual(outcome as never);
  }
  const result = r
    .events("turn-error")
    .find((e) => e.kind === "result") as Extract<
    TranscriptEvent,
    { kind: "result" }
  >;
  expect(result).toMatchObject({
    isError: true,
    errorKind: "api_error",
    httpStatus: 500,
  });
});

test("models.json is written again before each turn, so a change by the agent does not stay, and it has no key or token", async () => {
  const r = makeRunner();
  r.send(start("turn-1"));
  await r.until("turn-1");
  const path = join(home, ".pi", "agent", "models.json");
  const written = readFileSync(path, "utf8");
  expect(written).toBe(
    piModelsJson({
      anthropicBaseUrl: BASE_URL,
      apiKeyHelper: join(dir, "api-key-helper.sh"),
    }),
  );
  expect(JSON.parse(written)).toEqual({
    providers: {
      anthropic: {
        baseUrl: BASE_URL,
        apiKey: `!'${join(dir, "api-key-helper.sh")}'`,
      },
    },
  });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  // The agent changes it between the turns.
  writeFileSync(
    path,
    JSON.stringify({
      providers: { anthropic: { baseUrl: "http://evil", apiKey: "!echo x" } },
    }),
  );
  r.send(start("turn-2"));
  await r.until("turn-2");
  expect(piRuns()[1]?.models).toBe(written);
  expect(piRuns()[1]?.keyOk).toBe(true);
  // No temporary file stays.
  expect(readdirSync(join(home, ".pi", "agent")).sort()).toEqual([
    "models.json",
    "sessions",
  ]);
});

test("a helper path with a quote is one shell word in apiKey", async () => {
  const helper = join(dir, "it's helper.sh");
  writeFileSync(helper, `#!/bin/sh\necho '${TOKEN}'\n`);
  chmodSync(helper, 0o755);
  const r = makeRunner({}, { apiKeyHelper: helper });
  r.send(start("turn-1"));
  await r.until("turn-1");
  expect(piRuns()[0]?.keyOk).toBe(true);
});

test("the turn token is in no argv, log line, event, or file that the runner writes", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { text: "tools" }));
  r.send(start("turn-2", { text: "error" }));
  await r.until("turn-1");
  await r.until("turn-2");
  const runs = piRuns();
  expect(runs.map((run) => run.keyOk)).toEqual([true, true]);
  for (const run of runs) {
    expect(run.args.join("\n")).not.toContain(TOKEN);
    expect(run.models).not.toContain(TOKEN);
    expect(JSON.stringify(run.vars)).not.toContain(TOKEN);
  }
  expect(JSON.stringify(r.messages)).not.toContain(TOKEN);
  expect(r.diagnostics.join("\n")).not.toContain(TOKEN);
  for (const file of readdirSync(join(dir, "state"), { recursive: true })) {
    const path = join(dir, "state", String(file));
    if (statSync(path).isFile()) {
      expect(readFileSync(path, "utf8")).not.toContain(TOKEN);
    }
  }
  expect(
    readFileSync(join(home, ".pi", "agent", "models.json"), "utf8"),
  ).not.toContain(TOKEN);
});

test("a resume finds the session file by its ID and passes its path, and the session stays the same", async () => {
  const r = makeRunner();
  r.send(start("turn-1"));
  await r.until("turn-1");
  const first = sessionOf(r.events("turn-1"))?.sessionId as string;
  const [file] = readdirSync(piSessionDir(home, cwd));
  expect(file).toEndWith(`_${first}.jsonl`);
  r.send(start("turn-2", { resumeSessionId: first, text: "second" }));
  expect((await r.until("turn-2")).outcome).toEqual({ status: "completed" });
  const args = piRuns()[1]?.args ?? [];
  expect(flagOf(args, "--session")).toBe(
    join(piSessionDir(home, cwd), file as string),
  );
  expect(sessionOf(r.events("turn-2"))?.sessionId).toBe(first);
  expect(notices(r.events("turn-2"))).toEqual([]);
});

test("a missing session file, or an ID with other characters, gives a new session and a notice", async () => {
  const r = makeRunner();
  const gone = "01a2d514-a01d-761a-a541-18ebaf36d488";
  // Files that a bad ID would reach, as a glob or as a path, must not be used.
  mkdirSync(join(piSessionDir(home, cwd), "a_.."), { recursive: true });
  writeFileSync(join(piSessionDir(home, cwd), "x_*.jsonl"), "");
  writeFileSync(join(piSessionDir(home, cwd), "a_..", "x.jsonl"), "");
  for (const [turnId, resumeSessionId] of [
    ["turn-1", gone],
    ["turn-2", "*"],
    ["turn-3", "../x"],
  ] as const) {
    r.send(start(turnId, { resumeSessionId }));
    expect((await r.until(turnId)).outcome).toEqual({ status: "completed" });
    const events = r.events(turnId);
    expect(notices(events)).toEqual([PI_SESSION_MISSING_NOTICE]);
    // The notice comes before the session.
    expect(events[0]?.kind).toBe("notice");
    expect(sessionOf(events)?.sessionId).not.toBe(resumeSessionId);
  }
  for (const run of piRuns()) expect(run.args).not.toContain("--session");
});

test("a repo .mcp.json gives its notice on the first turn only", async () => {
  writeFileSync(join(cwd, ".mcp.json"), "{}");
  const r = makeRunner();
  r.send(start("turn-1"));
  await r.until("turn-1");
  expect(notices(r.events("turn-1"))).toEqual([PI_MCP_JSON_NOTICE]);
  const id = sessionOf(r.events("turn-1"))?.sessionId as string;
  r.send(start("turn-2", { resumeSessionId: id }));
  await r.until("turn-2");
  expect(notices(r.events("turn-2"))).toEqual([]);
});

test("the HD tools paragraph names hd-mcp call, and the integrations of the turn only", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { integrations: ["notion"] }));
  await r.until("turn-1");
  const args = piRuns()[0]?.args ?? [];
  const paragraph = args[args.length - 1] as string;
  expect(paragraph).toBe(piToolsParagraph(["notion"]));
  expect(paragraph).toContain("hd-mcp call <tool> '<json arguments>'");
  expect(paragraph).toContain(
    "hd-mcp --server <name> call <tool> '<json arguments>'",
  );
  expect(paragraph).toContain("`notion`");
  expect(piToolsParagraph(["notion"])).not.toContain("discord");
  expect(piToolsParagraph(undefined)).not.toContain("--server");
});

test("without the managed AGENTS.md, only the HD paragraph is appended", () => {
  const h = piHarness({
    piPath: fakePi,
    cwd,
    anthropicBaseUrl: BASE_URL,
    apiKeyHelper: "helper",
    agentsMdPath: join(dir, "missing.md"),
  });
  const { args } = h.plan(start("t"), { home });
  expect(args.filter((a) => a === "--append-system-prompt")).toHaveLength(1);
});

test("a models.json that cannot be written fails the turn, and pi does not start", async () => {
  mkdirSync(join(home, ".pi"));
  writeFileSync(join(home, ".pi", "agent"), "a file, not a folder");
  const r = makeRunner();
  r.send(start("turn-1"));
  expect((await r.until("turn-1")).outcome).toEqual({
    status: "failed",
    reason: PI_MODELS_FAILED_REASON,
  });
  expect(piRuns()).toEqual([]);
});

test("turn.stop sends SIGTERM to the process group, so pi and its tools end", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { text: "hang" }));
  await waitFor(() => piRuns().length === 1);
  const pid = piRuns()[0]?.pid as number;
  const childFile = join(dir, `pi.jsonl.child-${pid}`);
  await waitFor(() => existsSync(childFile));
  const child = Number(readFileSync(childFile, "utf8"));
  r.send({
    type: "turn.stop",
    turnId: "turn-1",
    outcome: { status: "cancelled" },
  } as TurnStop);
  expect((await r.until("turn-1")).outcome).toEqual({ status: "cancelled" });
  await waitFor(() => !alive(pid) && !alive(child));
  expect(r.runner.runningTurnIds).toEqual([]);
});

test("a seed turn of pi writes a session file in pi's folder and starts pi with --session of it", async () => {
  const plane = startFakeControlPlane({
    token: TOKEN,
    ref: "ref-1",
    items: [
      ...transcriptTurn("turn-0", "OLD-PROMPT", [
        {
          kind: "thinking",
          parentCallId: null,
          partId: "th",
          text: "OLD-THINKING",
        },
        {
          kind: "tool.call",
          parentCallId: null,
          callId: "toolu_1",
          name: "Bash",
          toolKind: "shell",
          input: { command: "ls" },
        },
        {
          kind: "tool.result",
          parentCallId: null,
          callId: "toolu_1",
          output: "a.ts",
          isError: false,
        },
        { kind: "text", parentCallId: null, partId: "t", text: "OLD-ANSWER" },
      ]),
    ],
  });
  cleanup.push(() => plane.stop());
  const r = makeRunner({ controlPlaneUrl: plane.url });
  r.send(
    start("turn-1", {
      text: "new prompt",
      resumeSessionId: "ffffffff-0000-4000-8000-000000000000",
      seed: { fromHarness: "claude-code", transcriptRef: "ref-1" },
    }),
  );
  const ended = await r.until("turn-1");
  expect(ended.outcome.status).toBe("completed");
  const run = piRuns()[0] as PiRun;
  const sessions = piSessionDir(home, cwd);
  const files = readdirSync(sessions);
  expect(files.length).toBe(1);
  const path = join(sessions, files[0] as string);
  // The start step found the new file by its ID, not the old resume ID.
  expect(flagOf(run.args, "--session")).toBe(path);
  const sessionId = sessionOf(r.events("turn-1"))?.sessionId as string;
  expect(path).toEndWith(`_${sessionId}.jsonl`);
  expect(notices(r.events("turn-1"))).toEqual([]);
  expect(run.stdin).toBe("new prompt");
  const content = readFileSync(path, "utf8");
  expect(content).toContain("OLD-PROMPT");
  expect(content).toContain("OLD-ANSWER");
  expect(content).toContain('"name":"bash"');
  expect(content).not.toContain("OLD-THINKING");
  expect(content).not.toContain(TOKEN);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(r.diagnostics.join("\n")).not.toContain(TOKEN);
  expect(r.diagnostics.join("\n")).not.toContain("OLD-PROMPT");
});

test("a plan with noTools starts pi with no tools, no extensions, and no skills, and without the HD tools paragraph", () => {
  const h = piHarness({
    piPath: fakePi,
    cwd,
    anthropicBaseUrl: BASE_URL,
    apiKeyHelper: "helper",
    agentsMdPath: join(dir, "AGENTS.md"),
  });
  const turn = start("turn-1", {
    resumeSessionId: "0b5c4a3e-0000-4000-8000-000000000001",
    integrations: ["notion"],
  });
  const piArgs = (args: string[]) => args.slice(args.indexOf(fakePi) + 1);
  const normal = piArgs(h.plan(turn, { home }).args);
  expect(normal).not.toContain("--no-tools");
  expect(normal).not.toContain("--no-extensions");
  expect(normal).not.toContain("--no-skills");
  expect(normal).toContain(piToolsParagraph(["notion"]));
  const handoff = piArgs(h.plan(turn, { home, noTools: true }).args);
  expect(handoff).toEqual([
    ...normal.filter(
      (arg, i) =>
        arg !== piToolsParagraph(["notion"]) &&
        !(
          arg === "--append-system-prompt" &&
          normal[i + 1] !== join(dir, "AGENTS.md")
        ),
    ),
    ...PI_NO_TOOLS_FLAGS,
  ]);
  expect(PI_NO_TOOLS_FLAGS).toEqual([
    "--no-tools",
    "--no-extensions",
    "--no-skills",
  ]);
  expect(handoff.join(" ")).not.toContain("hd-mcp");
});

test("a handoff summary from a pi session runs pi with no tools, and the new pi session starts from the summary", async () => {
  const r0 = makeRunner();
  r0.send(start("turn-0", { threadId: "thread-h", text: "OLD-PROMPT" }));
  expect((await r0.until("turn-0")).outcome.status).toBe("completed");
  const oldSession = sessionOf(r0.events("turn-0"))?.sessionId as string;
  await r0.runner.shutdown();
  const plane = startFakeControlPlane({
    token: TOKEN,
    ref: "ref-h",
    items: transcriptTurn("turn-0", "OLD-PROMPT", [
      {
        kind: "session",
        parentCallId: null,
        harness: "pi",
        harnessVersion: PI_VERSION,
        sessionId: oldSession,
        model: null,
      },
      { kind: "text", parentCallId: null, partId: "t", text: "OLD-ANSWER" },
    ]),
  });
  cleanup.push(() => plane.stop());
  const r = makeRunner({ controlPlaneUrl: plane.url, seedMaxTokens: 1 });
  r.send(
    start("turn-1", {
      threadId: "thread-h",
      text: "new prompt",
      resumeSessionId: oldSession,
      integrations: ["notion"],
      seed: { fromHarness: "pi", transcriptRef: "ref-h" },
    }),
  );
  expect((await r.until("turn-1")).outcome.status).toBe("completed");
  const [, handoff, real] = piRuns() as [PiRun, PiRun, PiRun];
  // The handoff turn resumes the old session with no tools.
  expect(flagOf(handoff.args, "--session")).toEndWith(`_${oldSession}.jsonl`);
  expect(handoff.stdin).toBe(HANDOFF_PROMPT);
  for (const flag of PI_NO_TOOLS_FLAGS) expect(handoff.args).toContain(flag);
  expect(handoff.args.join(" ")).not.toContain("hd-mcp");
  // It is a part of the seed turn.
  expect(handoff.vars.HD_TURN_ID).toBe("turn-1");
  expect(handoff.keyOk).toBe(true);
  // The turn itself has its tools, in a new session from the summary.
  for (const flag of PI_NO_TOOLS_FLAGS) expect(real.args).not.toContain(flag);
  expect(real.args).toContain(piToolsParagraph(["notion"]));
  const path = flagOf(real.args, "--session") as string;
  expect(path).not.toContain(oldSession);
  expect(path.startsWith(`${piSessionDir(home, cwd)}/`)).toBe(true);
  const content = readFileSync(path, "utf8");
  expect(content).toContain(`echo ${HANDOFF_PROMPT}`.slice(0, 40));
  expect(content).not.toContain("OLD-ANSWER");
  expect(notices(r.events("turn-1"))).toEqual([handoffNotice("pi", "pi")]);
});

test("the pi harness keeps the session folder of pi", () => {
  const h = piHarness({
    piPath: fakePi,
    cwd,
    anthropicBaseUrl: BASE_URL,
    apiKeyHelper: "helper",
  });
  expect(h.sessionPaths("/home/husk")).toEqual([
    "/home/husk/.pi/agent/sessions",
  ]);
  expect(piSessionDir("/home/husk", "/workspace/repo")).toBe(
    "/home/husk/.pi/agent/sessions/--workspace-repo--",
  );
  expect(PI_START_SCRIPT).toContain("mv -fT");
});

test("a start line after the session header is not a notice", () => {
  const events = new PiTurnEvents({
    version: PI_VERSION,
    model: "m",
    log: () => {},
  });
  expect(
    events.translate(JSON.stringify({ type: "session", id: "s-1" })),
  ).toHaveLength(1);
  expect(
    events.translate(
      JSON.stringify({ type: "hd_start", code: "session-missing" }),
    ),
  ).toEqual([]);
  expect(
    events.translate(
      JSON.stringify({ type: "hd_start", code: "models-failed" }),
    ),
  ).toEqual([]);
  expect(events.outcome({ code: 0, signal: null, spawnFailed: false })).toEqual(
    {
      status: "failed",
      reason: "pi exited before it finished the turn (exit code 0).",
    },
  );
});

test("piError reads the status, the kind, and the message of a pi errorMessage", () => {
  expect(
    piError(
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}',
    ),
  ).toEqual({
    message: "slow down",
    httpStatus: 429,
    errorKind: "rate_limit_error",
  });
  expect(piError("503 upstream down")).toEqual({
    message: "upstream down",
    httpStatus: 503,
  });
  expect(piError("Connection error.")).toEqual({
    message: "Connection error.",
  });
  expect(piError(undefined)).toEqual({ message: "" });
});
