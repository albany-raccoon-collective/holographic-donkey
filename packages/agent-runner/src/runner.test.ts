import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_EVENTS_CLOSED_REASON,
  type AgentRunnerInput,
  type AgentRunnerOutput,
  type AgentRunnerOutputLine,
  AgentRunnerOutputLineSchema,
  AgentRunnerOutputSchema,
  CLAUDE_CODE_CAPABILITIES,
  type ClaudeCodeEvent,
  ClaudeCodeEventSchema,
  ENV_TOTAL_MAX_BYTES,
  ENV_VALUE_MAX_BYTES,
  EnvNameSchema,
  encodeLine,
  formatEnvFile,
  fromClaudeCode,
  isReservedEnvName,
  LineDecoder,
  type ModelChoice,
  RUNNER_RESTARTED_REASON,
  type RunnerTurnEvent,
  RunnerTurnEventSchema,
  SERVER_MASK,
  SecretMask,
  TRANSCRIPT_EVENTS_MAX,
  TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES,
  TranscriptEventSchema,
  type TurnEnded,
  type TurnStart,
  turnTranscript,
} from "@holographic-donkey/protocol";
import { CutMask } from "../../../apps/server/src/cut-mask.ts";
import { AGENT_PATH_MAX_LENGTH } from "./agent-path.ts";
import { claudeCodeHarness } from "./claude-code.ts";
import { AgentRunner, type AgentRunnerOptions, MCP_CONFIG } from "./runner.ts";
import { listenAgentRunner } from "./server.ts";
import { TurnLog } from "./turn-log.ts";

const fakeClaude = join(import.meta.dir, "test", "fake-claude.ts");
chmodSync(fakeClaude, 0o755);

let dir: string;
let runners: AgentRunner[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-runner-"));
  runners = [];
});

afterEach(async () => {
  for (const runner of runners) await runner.shutdown().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

// The only names that the runners in these tests get from the real
// environment. A husk's environment has real tokens, such as GH_TOKEN, so
// the tests never give the runner all of process.env (#555).
const baseEnv = { PATH: process.env.PATH, HOME: process.env.HOME };

function makeRunner(options: Partial<AgentRunnerOptions> = {}): AgentRunner {
  const stateDir = join(dir, "state");
  const runner = new AgentRunner({
    stateDir,
    claudePath: fakeClaude,
    cwd: dir,
    anthropicBaseUrl: "http://127.0.0.1:1",
    apiKeyHelper: "/bin/false",
    killGraceMs: 500,
    env: {
      ...baseEnv,
      FAKE_CLAUDE_LOG: join(dir, "claude.jsonl"),
      FAKE_CLAUDE_STATE_DIR: stateDir,
      // Must not reach Claude Code: each turn's own thread ID replaces it.
      HD_THREAD_ID: "thread-from-runner",
      // Must not reach Claude Code: each turn's own ID replaces it.
      HD_TURN_ID: "turn-from-runner",
      ANTHROPIC_API_KEY: "must-not-reach-claude",
      CLAUDE_CODE_OAUTH_TOKEN: "must-not-reach-claude",
      ANTHROPIC_AUTH_TOKEN: "must-not-reach-claude",
      HD_TEST_CLAUDE_OAUTH_TOKEN: "must-not-reach-claude",
    },
    ...options,
  });
  runners.push(runner);
  return runner;
}

interface ClaudeRun {
  pid: number;
  args: string[];
  turnLog: string;
  envNames: string[];
  vars: Record<string, string | undefined>;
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

/** A connection that parses every message the runner sends with the contract's schema. */
function connectTo(runner: AgentRunner) {
  const messages: AgentRunnerOutput[] = [];
  const lines = new LineDecoder();
  const connection = runner.attach((data) => {
    for (const line of lines.push(data)) {
      messages.push(AgentRunnerOutputSchema.parse(JSON.parse(line)));
    }
  });
  return {
    messages,
    send: (message: AgentRunnerInput) =>
      connection.receive(encodeLine(message)),
    close: () => connection.closed(),
    ended: (turnId: string) =>
      messages.filter(
        (m): m is TurnEnded => m.type === "turn.ended" && m.turnId === turnId,
      ),
  };
}

const start = (
  turnId: string,
  text = "hello",
  resumeSessionId: string | null = null,
  model: ModelChoice | null = null,
  ghToken: string | null = null,
  threadId = "thread-1",
) =>
  ({
    type: "turn.start",
    threadId,
    turnId,
    senderUserId: "user-a",
    text,
    resumeSessionId,
    model,
    ghToken,
  }) as const;

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

/** The PID of the `sleep` child a "hang", "stubborn", or "tough" fake started. */
async function childOf(pid: number): Promise<number> {
  const file = join(dir, `claude.jsonl.child-${pid}`);
  await until(() => existsSync(file) && readFileSync(file, "utf8").length > 0);
  return Number(readFileSync(file, "utf8"));
}

/** The `status` of a `fake-status` line of the fake Claude Code, from its `raw` event. */
const statusOf = (m: AgentRunnerOutput): string | undefined => {
  if (m.type !== "turn.event") return undefined;
  const [event] = turnTranscript(m);
  return event?.kind === "raw"
    ? (event.value as { status?: string }).status
    : undefined;
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a turn sends turn.started, each event unchanged, and turn.ended", async () => {
  const runner = makeRunner();
  const conn = connectTo(runner);
  conn.send(start("turn-1", "first"));
  await until(() => conn.ended("turn-1").length === 1);

  expect(conn.messages.map((m) => m.type)).toEqual([
    "turn.started",
    "turn.event",
    "turn.event",
    "turn.event",
    "turn.event",
    "turn.ended",
  ]);
  expect(conn.messages[0]).toEqual({
    type: "turn.started",
    turnId: "turn-1",
    threadId: "thread-1",
    senderUserId: "user-a",
  });
  const events = conn.messages.flatMap((m) =>
    m.type === "turn.event" ? turnTranscript(m) : [],
  );
  // An unknown event type is a `raw` event; a line that is not an event, or
  // that gives no transcript event, sends nothing.
  expect(events.map((e) => e.kind)).toEqual([
    "session",
    "raw",
    "text",
    "result",
  ]);
  expect(events[1]).toMatchObject({
    kind: "raw",
    value: { type: "not-a-known-type", detail: 1 },
  });
  expect(conn.ended("turn-1")[0]).toMatchObject({
    outcome: { status: "completed" },
  });

  const [run] = claudeRuns();
  expect(run?.args).not.toContain("--resume");
  expect(run?.args.slice(0, 8)).toEqual([
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--thinking-display",
    "summarized",
  ]);
  // One stdio server, hd, runs hd-mcp (#369). Without --strict-mcp-config,
  // the repo's .mcp.json still loads.
  const mcpConfigs = (run?.args ?? []).filter((a) =>
    a.startsWith("--mcp-config"),
  );
  expect(mcpConfigs).toEqual([`--mcp-config=${JSON.stringify(MCP_CONFIG)}`]);
  expect(MCP_CONFIG).toEqual({
    mcpServers: {
      hd: { type: "stdio", command: "/usr/local/bin/hd-mcp", args: [] },
    },
  });
  expect(run?.args).not.toContain("--strict-mcp-config");
  // The settings give the key helper, and load the repo's .mcp.json servers
  // without an approval prompt (#783).
  const settings = run?.args[run.args.indexOf("--settings") + 1];
  expect(JSON.parse(settings ?? "null")).toEqual({
    apiKeyHelper: "/bin/false",
    enableAllProjectMcpServers: true,
  });
  // Claude Code never gets a credential from the runner's environment.
  expect(run?.envNames).not.toContain("ANTHROPIC_API_KEY");
  expect(run?.envNames).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
  expect(run?.envNames).not.toContain("ANTHROPIC_AUTH_TOKEN");
  expect(run?.envNames).not.toContain("HD_TEST_CLAUDE_OAUTH_TOKEN");
  expect(run?.envNames).toContain("ANTHROPIC_BASE_URL");
});

test("a turn with resumeSessionId runs claude with --resume", async () => {
  const conn = connectTo(makeRunner());
  conn.send(start("turn-2", "again", "session-abc"));
  await until(() => conn.ended("turn-2").length === 1);
  const args = claudeRuns()[0]?.args ?? [];
  expect(args[args.indexOf("--resume") + 1]).toBe("session-abc");
  const init = conn.messages.find((m) => m.type === "turn.event");
  expect(init).toMatchObject({
    events: [{ kind: "session", sessionId: "session-abc" }],
  });
});

test("each turn of a thread runs claude with its own model, and a null model adds no --model of its own", async () => {
  // A --model in extraArgs, such as from HD_CLAUDE_EXTRA_ARGS, does not win over the turn's.
  const conn = connectTo(makeRunner({ extraArgs: ["--model", "sonnet"] }));
  conn.send(start("turn-opus", "one", null, "opus"));
  await until(() => conn.ended("turn-opus").length === 1);
  conn.send(start("turn-haiku", "two", "session-abc", "haiku"));
  await until(() => conn.ended("turn-haiku").length === 1);
  // A null model on the same runner gets no model from an earlier turn.
  conn.send(start("turn-default", "three", "session-abc", null));
  await until(() => conn.ended("turn-default").length === 1);

  // Claude Code takes the last --model it gets.
  const models = claudeRuns().map(({ args }) =>
    args.flatMap((arg, i) => (args[i - 1] === "--model" ? [arg] : [])),
  );
  expect(models).toEqual([["sonnet", "opus"], ["sonnet", "haiku"], ["sonnet"]]);
  // Each turn, also a resumed one, asks for thinking summaries (#562).
  const displays = claudeRuns().map(({ args }) =>
    args.flatMap((arg, i) =>
      args[i - 1] === "--thinking-display" ? [arg] : [],
    ),
  );
  expect(displays).toEqual([["summarized"], ["summarized"], ["summarized"]]);
});

test("each turn runs claude with its own effort after extraArgs, also when resumed; no effort adds no --effort, and CLAUDE_CODE_EFFORT_LEVEL never reaches claude", async () => {
  const runner = makeRunner({
    extraArgs: ["--effort", "medium"],
    env: {
      ...baseEnv,
      FAKE_CLAUDE_LOG: join(dir, "claude.jsonl"),
      FAKE_CLAUDE_STATE_DIR: join(dir, "state"),
      CLAUDE_CODE_EFFORT_LEVEL: "low",
    },
  });
  const conn = connectTo(runner);
  conn.send({ ...start("turn-max", "one", null, "opus"), effort: "max" });
  await until(() => conn.ended("turn-max").length === 1);
  conn.send({ ...start("turn-xhigh", "two", "session-abc"), effort: "xhigh" });
  await until(() => conn.ended("turn-xhigh").length === 1);
  // A turn without effort on the same runner gets no effort from an earlier turn.
  conn.send(start("turn-default", "three", "session-abc"));
  await until(() => conn.ended("turn-default").length === 1);

  const runs = claudeRuns();
  // Claude Code takes the last --effort it gets.
  const efforts = runs.map(({ args }) =>
    args.flatMap((arg, i) => (args[i - 1] === "--effort" ? [arg] : [])),
  );
  expect(efforts).toEqual([["medium", "max"], ["medium", "xhigh"], ["medium"]]);
  expect(runs[1]?.args.slice(-4)).toEqual([
    "--effort",
    "xhigh",
    "--resume",
    "session-abc",
  ]);
  for (const run of runs) {
    expect(run.envNames).not.toContain("CLAUDE_CODE_EFFORT_LEVEL");
  }
});

test("each turn's --mcp-config has the hd server and one hd-mcp --server server for each integration; a turn without integrations has today's arguments (#494)", async () => {
  const runner = makeRunner();
  const conn = connectTo(runner);
  conn.send({ ...start("turn-notion", "one"), integrations: ["notion"] });
  await until(() => conn.ended("turn-notion").length === 1);
  conn.send(start("turn-none", "two"));
  await until(() => conn.ended("turn-none").length === 1);
  conn.send({ ...start("turn-empty", "three"), integrations: [] });
  await until(() => conn.ended("turn-empty").length === 1);
  conn.send({
    ...start("turn-two", "four"),
    integrations: ["discord", "amp"],
  });
  await until(() => conn.ended("turn-two").length === 1);

  const runs = claudeRuns();
  expect(runs).toHaveLength(4);
  const configs = runs.map(({ args }) => {
    const found = args.filter((a) => a.startsWith("--mcp-config"));
    expect(found).toHaveLength(1);
    return JSON.parse(found[0]?.slice("--mcp-config=".length) ?? "null");
  });
  const hd = { type: "stdio", command: "/usr/local/bin/hd-mcp", args: [] };
  const bridge = (name: string) => ({
    type: "stdio",
    command: "/usr/local/bin/hd-mcp",
    args: ["--server", name],
  });
  expect(configs[0]).toEqual({
    mcpServers: { hd, notion: bridge("notion") },
  });
  // The hd server stays first, and the integrations keep their order.
  expect(Object.keys(configs[0].mcpServers)).toEqual(["hd", "notion"]);
  expect(Object.keys(configs[3].mcpServers)).toEqual(["hd", "discord", "amp"]);
  expect(configs[3]).toEqual({
    mcpServers: { hd, discord: bridge("discord"), amp: bridge("amp") },
  });
  // A turn without integrations, or with none, gets exactly today's
  // arguments: the same --mcp-config text as before #494.
  const today = `--mcp-config=${JSON.stringify({ mcpServers: { hd } })}`;
  expect(runs[1]?.args).toContain(today);
  expect(runs[2]?.args).toEqual(runs[1]?.args ?? []);
  // Only the --mcp-config argument differs between a turn with integrations
  // and a turn without them.
  const without = (args: string[]) =>
    args.filter((a) => !a.startsWith("--mcp-config"));
  expect(without(runs[0]?.args ?? [])).toEqual(without(runs[1]?.args ?? []));
  expect(runs[0]?.args.indexOf(today) ?? -2).toBe(-1);
  // The config holds no credential, and no turn gets --strict-mcp-config,
  // so the repo's .mcp.json still loads.
  for (const { args } of runs) {
    expect(args).not.toContain("--strict-mcp-config");
  }
  expect(JSON.stringify(configs)).not.toMatch(/token|key|secret|env/i);
});

test("runner.hello gets runner.accepts with effort, turnIdEnv, integrations, harness, seed, and the claude-code harness, once and before the next line is handled", () => {
  const runner = makeRunner();
  const lines = new LineDecoder();
  const sent: AgentRunnerOutputLine[] = [];
  const conn = runner.attach((data) => {
    for (const line of lines.push(data)) {
      sent.push(AgentRunnerOutputLineSchema.parse(JSON.parse(line)));
    }
  });
  // Both lines in one chunk: the answer comes before turn.started.
  conn.receive(
    new Uint8Array([
      ...encodeLine({ type: "runner.hello" } satisfies AgentRunnerInput),
      ...encodeLine({ ...start("turn-hello"), effort: "high" }),
    ]),
  );
  expect(sent.slice(0, 2)).toEqual([
    {
      type: "runner.accepts",
      turnStartFields: [
        "effort",
        "turnIdEnv",
        "integrations",
        "harness",
        "seed",
      ],
      // The runner's one harness (#1064).
      harnesses: [
        { id: "claude-code", capabilities: CLAUDE_CODE_CAPABILITIES },
      ],
    },
    {
      type: "turn.started",
      turnId: "turn-hello",
      threadId: "thread-1",
      senderUserId: "user-a",
    },
  ]);
  expect(sent.filter((m) => m.type === "runner.accepts")).toHaveLength(1);
});

test("each turn loads envFile into Claude Code's environment, and the file cannot change the runner's values", async () => {
  const envFile = join(dir, "husk.env");
  const diagnostics: string[] = [];
  const runner = makeRunner({
    envFile,
    log: (message) => {
      if (message.includes(envFile)) diagnostics.push(message);
    },
  });
  const conn = connectTo(runner);
  const first = "test-secret-not-real é ✓ 'a' \"b\" $HOME `id`\nline 2\\";
  const fromFile = "test-file-value-not-real";
  writeFileSync(
    envFile,
    formatEnvFile([
      { name: "PROBE_SECRET", value: first },
      { name: "NODE_OPTIONS", value: "--max-old-space-size=99" },
      { name: "ANTHROPIC_BASE_URL", value: `http://${fromFile}` },
      { name: "ANTHROPIC_API_KEY", value: fromFile },
      { name: "HOME", value: `/${fromFile}` },
      { name: "HD_X", value: fromFile },
    ]),
    { mode: 0o600 },
  );
  const turn = async (turnId: string) => {
    conn.send(start(turnId));
    await until(() => conn.ended(turnId).length === 1);
    expect(conn.ended(turnId)[0]?.outcome).toEqual({ status: "completed" });
    return claudeRuns().at(-1)?.vars ?? {};
  };

  const vars1 = await turn("turn-env-1");
  expect(vars1.PROBE_SECRET).toBe(first);
  expect(vars1.NODE_OPTIONS).toBe("--max-old-space-size=99");
  expect(vars1.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:1");
  expect(vars1.ANTHROPIC_API_KEY).toBeUndefined();
  expect(vars1.HOME).toBe(baseEnv.HOME);
  expect(vars1.HD_X).toBeUndefined();
  expect(diagnostics).toEqual([
    `turn turn-env-1: skipped reserved names in ${envFile}: ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, HOME, HD_X`,
  ]);

  // The next turn sees a change without a runner restart.
  writeFileSync(
    envFile,
    formatEnvFile([{ name: "PROBE_SECRET", value: "test-second-not-real" }]),
  );
  const vars2 = await turn("turn-env-2");
  expect(vars2.PROBE_SECRET).toBe("test-second-not-real");
  expect(vars2.NODE_OPTIONS).toBeUndefined();

  // A file that does not parse gives no entries, not the lines before the error.
  writeFileSync(
    envFile,
    `PROBE_SECRET="test-third-not-real"\nOTHER="test-$X-not-real"\n`,
  );
  expect((await turn("turn-env-3")).PROBE_SECRET).toBeUndefined();
  rmSync(envFile);
  expect((await turn("turn-env-4")).PROBE_SECRET).toBeUndefined();
  expect(diagnostics.slice(1)).toEqual([
    `turn turn-env-3: the turn starts without ${envFile}: it does not parse at line 2`,
    `turn turn-env-4: the turn starts without ${envFile}: it does not exist`,
  ]);
});

test("a turn's ghToken never reaches Claude Code, the arguments, or the turn log (#1003)", async () => {
  const conn = connectTo(makeRunner());
  const token = "test-gh-token-not-real";
  conn.send(start("turn-gh-1", "hello", null, null, token));
  await until(() => conn.ended("turn-gh-1").length === 1);
  expect(conn.ended("turn-gh-1")[0]?.outcome).toEqual({ status: "completed" });
  const run = claudeRuns().at(-1) as ClaudeRun;
  expect(run.vars.GH_TOKEN).toBeUndefined();
  expect(JSON.stringify(run.vars)).not.toContain(token);
  expect(JSON.stringify(run.args)).not.toContain(token);
  const walk = (root: string): string[] =>
    readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
      const full = join(root, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
  for (const file of walk(join(dir, "state"))) {
    expect(readFileSync(file, "utf8")).not.toContain(token);
  }
});

test("each turn's Claude Code gets its own thread ID as HD_THREAD_ID, not the runner's or an earlier turn's", async () => {
  const conn = connectTo(makeRunner());
  const turn = async (turnId: string, threadId: string) => {
    conn.send(start(turnId, "hello", null, null, null, threadId));
    await until(() => conn.ended(turnId).length === 1);
    return (claudeRuns().at(-1) as ClaudeRun).vars.HD_THREAD_ID;
  };
  expect(await turn("turn-tid-1", "thread-a")).toBe("thread-a");
  expect(await turn("turn-tid-2", "thread-b")).toBe("thread-b");
  expect(await turn("turn-tid-3", "thread-a")).toBe("thread-a");
});

test("each turn's Claude Code gets its own turn ID as HD_TURN_ID, with or without turnIdEnv", async () => {
  const conn = connectTo(makeRunner());
  const turn = async (message: ReturnType<typeof start>) => {
    conn.send(message);
    await until(() => conn.ended(message.turnId).length === 1);
    return (claudeRuns().at(-1) as ClaudeRun).vars.HD_TURN_ID;
  };
  const first = {
    ...start("turn-env-a", "hello", null, null, null, "thread-a"),
    turnIdEnv: true as const,
  };
  const second = start("turn-env-b", "hello", null, null, null, "thread-b");
  expect(await turn(first)).toBe("turn-env-a");
  expect(await turn(second)).toBe("turn-env-b");
});

test("a turn's ghToken does not replace a GH_TOKEN in envFile: the file's value stays (#1003)", async () => {
  const envFile = join(dir, "husk.env");
  writeFileSync(
    envFile,
    formatEnvFile([{ name: "GH_TOKEN", value: "test-file-gh-not-real" }]),
    { mode: 0o600 },
  );
  const conn = connectTo(makeRunner({ envFile }));
  conn.send(start("turn-gh-1", "hello", null, null, "test-gh-token-not-real"));
  await until(() => conn.ended("turn-gh-1").length === 1);
  expect(claudeRuns().at(-1)?.vars.GH_TOKEN).toBe("test-file-gh-not-real");
});

test("each turn gives Claude Code the PATH in pathFile, and the runner does not use it to find its own commands", async () => {
  const pathFile = join(dir, "agent-path");
  // A folder that husk could write, first in the recorded PATH. Its `perl`
  // must not run: the runner starts perl with its capabilities.
  const planted = join(dir, "planted");
  mkdirSync(planted);
  const ran = join(dir, "planted-perl-ran");
  writeFileSync(join(planted, "perl"), `#!/bin/sh\ntouch '${ran}'\n`, {
    mode: 0o755,
  });
  const bunDir = join(process.execPath, "..");
  const recorded = `${planted}:${bunDir}:/usr/bin:/bin`;
  writeFileSync(pathFile, recorded);
  const diagnostics: string[] = [];
  const conn = connectTo(
    makeRunner({
      pathFile,
      log: (m) => {
        if (m.includes(pathFile)) diagnostics.push(m);
      },
    }),
  );
  conn.send(start("turn-path"));
  await until(() => conn.ended("turn-path").length === 1);
  expect(conn.ended("turn-path")[0]?.outcome).toEqual({ status: "completed" });
  expect(claudeRuns().at(-1)?.vars.PATH).toBe(recorded);
  expect(existsSync(ran)).toBe(false);
  expect(diagnostics).toEqual([]);
});

test("a pathFile that is missing or not valid gives Claude Code the runner's PATH and the fallback folders", async () => {
  const pathFile = join(dir, "agent-path");
  const diagnostics: string[] = [];
  const conn = connectTo(
    makeRunner({
      pathFile,
      log: (m) => {
        if (m.includes(pathFile)) diagnostics.push(m);
      },
    }),
  );
  const fallback = `${baseEnv.PATH}:${baseEnv.HOME}/.local/bin:${baseEnv.HOME}/.bun/bin:${baseEnv.HOME}/.cargo/bin:${baseEnv.HOME}/go/bin`;
  const turn = async (turnId: string) => {
    conn.send(start(turnId));
    await until(() => conn.ended(turnId).length === 1);
    expect(conn.ended(turnId)[0]?.outcome).toEqual({ status: "completed" });
    return claudeRuns().at(-1)?.vars.PATH;
  };
  expect(await turn("turn-missing")).toBe(fallback);
  // Text that an rc file printed, and a relative folder.
  writeFileSync(pathFile, "welcome\n/usr/bin");
  expect(await turn("turn-text")).toBe(fallback);
  writeFileSync(pathFile, `bin:${baseEnv.PATH}`);
  expect(await turn("turn-relative")).toBe(fallback);
  // A list of absolute folders, but one byte over the limit.
  writeFileSync(pathFile, `/${"a".repeat(AGENT_PATH_MAX_LENGTH)}`);
  expect(await turn("turn-long")).toBe(fallback);
  rmSync(pathFile);
  mkdirSync(pathFile);
  expect(await turn("turn-dir")).toBe(fallback);
  expect(diagnostics).toEqual([
    `turn turn-missing: Claude Code gets the fallback PATH, not ${pathFile}: it does not exist`,
    `turn turn-text: Claude Code gets the fallback PATH, not ${pathFile}: it is not a list of absolute folders`,
    `turn turn-relative: Claude Code gets the fallback PATH, not ${pathFile}: it is not a list of absolute folders`,
    `turn turn-long: Claude Code gets the fallback PATH, not ${pathFile}: it is too long`,
    `turn turn-dir: Claude Code gets the fallback PATH, not ${pathFile}: it is not a regular file`,
  ]);
});

test("a file that is not UTF-8 or is too large gives no entries, with a diagnostic", async () => {
  const envFile = join(dir, "husk.env");
  const diagnostics: string[] = [];
  const conn = connectTo(
    makeRunner({
      envFile,
      log: (message) => {
        if (message.includes(envFile)) diagnostics.push(message);
      },
    }),
  );
  const cases: [string, Uint8Array][] = [
    ["turn-utf8", Buffer.from('PROBE_SECRET="test-\xff-not-real"\n', "latin1")],
    [
      "turn-large",
      Buffer.from(
        `PROBE_SECRET="${"x".repeat(32 * 1024 * 1024 - 15)}"\n`,
        "utf8",
      ),
    ],
  ];
  for (const [turnId, bytes] of cases) {
    writeFileSync(envFile, bytes);
    conn.send(start(turnId));
    await until(() => conn.ended(turnId).length === 1);
    expect(conn.ended(turnId)[0]?.outcome).toEqual({ status: "completed" });
    expect(claudeRuns().at(-1)?.vars.PROBE_SECRET).toBeUndefined();
  }
  expect(diagnostics).toEqual([
    `turn turn-utf8: the turn starts without ${envFile}: it is not valid UTF-8`,
    `turn turn-large: the turn starts without ${envFile}: it has more than 33554432 bytes`,
  ]);
});

test("entries of exactly ENV_TOTAL_MAX_BYTES load; one byte more gives no entries, with a diagnostic", async () => {
  const envFile = join(dir, "husk.env");
  const diagnostics: string[] = [];
  const conn = connectTo(
    makeRunner({
      envFile,
      log: (message) => {
        if (message.includes(envFile)) diagnostics.push(message);
      },
    }),
  );
  // 16 names of 3 bytes and values of up to 65,536 bytes. Each value has
  // characters that the file escapes, so the file is larger than its entries.
  // The last value has "é", 2 bytes in UTF-8 but 1 UTF-16 code unit, so a
  // count of string lengths in place of bytes fails at the boundary.
  const entries = (extra: number) =>
    Array.from({ length: 16 }, (_, i) => ({
      name: `S${String(i).padStart(2, "0")}`,
      value:
        i === 15
          ? `$"é${"z".repeat(ENV_VALUE_MAX_BYTES - 48 - 4 + extra)}`
          : `$"${"x".repeat(ENV_VALUE_MAX_BYTES - 2)}`,
    }));
  const bytes = (list: { name: string; value: string }[]) =>
    list.reduce(
      (sum, e) => sum + Buffer.byteLength(e.name) + Buffer.byteLength(e.value),
      0,
    );
  expect(bytes(entries(0))).toBe(ENV_TOTAL_MAX_BYTES);
  expect(bytes(entries(1))).toBe(ENV_TOTAL_MAX_BYTES + 1);
  expect(ENV_TOTAL_MAX_BYTES).toBe(1_048_576);

  writeFileSync(envFile, formatEnvFile(entries(0)));
  conn.send(start("turn-at-cap"));
  await until(() => conn.ended("turn-at-cap").length === 1);
  expect(conn.ended("turn-at-cap")[0]?.outcome).toEqual({
    status: "completed",
  });
  const vars = claudeRuns().at(-1)?.vars ?? {};
  expect(vars.S00).toBe(entries(0)[0]?.value);
  expect(vars.S15).toBe(entries(0)[15]?.value);

  writeFileSync(envFile, formatEnvFile(entries(1)));
  conn.send(start("turn-over-cap"));
  await until(() => conn.ended("turn-over-cap").length === 1);
  expect(conn.ended("turn-over-cap")[0]?.outcome).toEqual({
    status: "completed",
  });
  const over = claudeRuns().at(-1)?.vars ?? {};
  expect(over.S00).toBeUndefined();
  expect(over.S15).toBeUndefined();
  expect(diagnostics).toEqual([
    `turn turn-over-cap: the turn starts without ${envFile}: its entries have 1048577 bytes, more than 1048576`,
  ]);
});

/** PIDs of the processes whose command line has each of the given words. */
function pidsWith(...words: string[]): number[] {
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .filter((pid) => {
      try {
        const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
        return words.every((word) => args.includes(word));
      } catch {
        return false;
      }
    })
    .map(Number);
}

test("no value runs as code, and each value reaches Claude Code exactly, also for names that a shell handles specially", async () => {
  const envFile = join(dir, "husk.env");
  const marker = join(dir, "code-ran");
  // Bash's own variables, such as RANDOM, OPTIND, and SHELLOPTS, run
  // arithmetic or fail on a shell assignment. POSIXLY_CORRECT comes first,
  // because it makes a later SHELLOPTS assignment end bash.
  const shellNames = Bun.spawnSync([
    "env",
    "-i",
    "bash",
    "--norc",
    "--noprofile",
    "-c",
    "compgen -v",
  ])
    .stdout.toString()
    .split("\n")
    .filter((name) => EnvNameSchema.safeParse(name).success);
  expect(shellNames).toContain("RANDOM");
  const names = ["POSIXLY_CORRECT", ...shellNames];
  const value = `a[$(touch ${marker})]`;
  writeFileSync(envFile, formatEnvFile(names.map((name) => ({ name, value }))));
  const conn = connectTo(makeRunner({ envFile }));
  conn.send(start("turn-shell-names"));
  await until(() => conn.ended("turn-shell-names").length === 1);
  expect(conn.ended("turn-shell-names")[0]?.outcome).toEqual({
    status: "completed",
  });
  expect(existsSync(marker)).toBe(false);
  const vars = claudeRuns().at(-1)?.vars ?? {};
  const kept = names.filter((name) => !isReservedEnvName(name));
  // Special variables that every bash since 4.0 has and that are not reserved.
  expect(kept).toEqual(
    expect.arrayContaining([
      "SECONDS",
      "LINENO",
      "BASHPID",
      "DIRSTACK",
      "GROUPS",
      "OPTERR",
      "BASH_SUBSHELL",
      "BASH_ARGV",
      "BASH_LINENO",
      "BASH_SOURCE",
    ]),
  );
  expect(
    kept
      .filter((name) => vars[name] !== value)
      .map((name) => [name, vars[name]]),
  ).toEqual([]);
});

/** Starts a turn on a runner whose env file is a FIFO, and gives the read helper's PID. */
async function startBlockedRead(
  conn: ReturnType<typeof connectTo>,
  envFile: string,
  turnId: string,
): Promise<number> {
  conn.send(start(turnId));
  await until(() => pidsWith("head", envFile).length === 1);
  return pidsWith("head", envFile)[0] as number;
}

test("a closed channel during the read fails the turn after detachTimeoutMs, kills the helper, and starts nothing", async () => {
  const envFile = join(dir, "husk.env");
  expect(Bun.spawnSync(["mkfifo", envFile]).exitCode).toBe(0);
  const runner = makeRunner({ envFile, detachTimeoutMs: 120 });
  const conn = connectTo(runner);
  const reader = await startBlockedRead(conn, envFile, "turn-closed");
  conn.close();
  // Before detachTimeoutMs, the read is still alive.
  await Bun.sleep(40);
  expect(alive(reader)).toBe(true);
  // After detachTimeoutMs, the runner stops the turn and kills the helper.
  await until(() => !alive(reader), 2000);
  const next = connectTo(runner);
  next.send({
    type: "turn.resume",
    turns: [{ turnId: "turn-closed", afterSeq: 0 }],
  });
  expect(next.ended("turn-closed")[0]?.outcome).toEqual({
    status: "failed",
    reason: AGENT_EVENTS_CLOSED_REASON,
  });
  await Bun.sleep(300);
  expect(claudeRuns()).toHaveLength(0);
});

test("shutdown() during the read kills the helper, and the next runner fails the turn", async () => {
  const envFile = join(dir, "husk.env");
  expect(Bun.spawnSync(["mkfifo", envFile]).exitCode).toBe(0);
  const runner = makeRunner({ envFile });
  const conn = connectTo(runner);
  const reader = await startBlockedRead(conn, envFile, "turn-shutdown");
  await runner.shutdown();
  runners = [];
  await until(() => !alive(reader), 2000);
  await Bun.sleep(300);
  expect(claudeRuns()).toHaveLength(0);
  expect(conn.ended("turn-shutdown")).toHaveLength(0);

  const next = connectTo(makeRunner({ envFile }));
  next.send({ type: "turn.resume", turns: [] });
  expect(next.ended("turn-shutdown")[0]?.outcome).toEqual({
    status: "failed",
    reason: RUNNER_RESTARTED_REASON,
  });
});

test("a read that blocks or is stopped does not block the runner: the turn starts without the file, and turn.stop works during the read", async () => {
  const envFile = join(dir, "husk.env");
  expect(Bun.spawnSync(["mkfifo", envFile]).exitCode).toBe(0);
  const diagnostics: string[] = [];
  const conn = connectTo(
    makeRunner({
      envFile,
      envFileTimeoutMs: 400,
      log: (message) => {
        if (message.includes(envFile)) diagnostics.push(message);
      },
    }),
  );
  const helper = async () => {
    await until(() => pidsWith("head", envFile).length === 1);
    return pidsWith("head", envFile)[0] as number;
  };

  // A FIFO blocks the read until the deadline.
  conn.send(start("turn-fifo"));
  await until(() => conn.ended("turn-fifo").length === 1, 3000);
  expect(conn.ended("turn-fifo")[0]?.outcome).toEqual({ status: "completed" });

  // A stopped helper also gets SIGKILL at the deadline.
  conn.send(start("turn-stopped"));
  const stopped = await helper();
  process.kill(stopped, "SIGSTOP");
  await until(() => conn.ended("turn-stopped").length === 1, 3000);
  expect(conn.ended("turn-stopped")[0]?.outcome).toEqual({
    status: "completed",
  });
  await until(() => !alive(stopped), 2000);

  // turn.stop during the read ends the turn, kills the helper, and starts nothing.
  const runs = claudeRuns().length;
  conn.send(start("turn-stop-read"));
  const reading = await helper();
  conn.send({
    type: "turn.stop",
    turnId: "turn-stop-read",
    outcome: { status: "cancelled" },
  });
  expect(conn.ended("turn-stop-read")[0]?.outcome).toEqual({
    status: "cancelled",
  });
  await until(() => !alive(reading), 2000);
  await Bun.sleep(600);
  expect(claudeRuns()).toHaveLength(runs);
  expect(conn.ended("turn-stop-read")).toHaveLength(1);
  expect(diagnostics).toEqual([
    `turn turn-fifo: the turn starts without ${envFile}: it could not be read in 400 ms`,
    `turn turn-stopped: the turn starts without ${envFile}: it could not be read in 400 ms`,
  ]);
});

test("a repeated turn.start starts nothing, and an unacked one gets its turn.ended again", async () => {
  const conn = connectTo(makeRunner());
  conn.send(start("turn-1", "hang"));
  conn.send(start("turn-1", "hang"));
  await until(() => claudeRuns().length === 1);
  await Bun.sleep(100);
  expect(claudeRuns()).toHaveLength(1);
  expect(conn.messages.filter((m) => m.type === "turn.started")).toHaveLength(
    1,
  );

  conn.send({
    type: "turn.stop",
    turnId: "turn-1",
    outcome: { status: "cancelled" },
  });
  await until(() => conn.ended("turn-1").length === 1);
  conn.send(start("turn-1", "hang"));
  await until(() => conn.ended("turn-1").length === 2);
  conn.send({ type: "turn.ack", turnId: "turn-1" });
  conn.send(start("turn-1", "hang"));
  await Bun.sleep(100);
  expect(conn.ended("turn-1")).toHaveLength(2);
  expect(claudeRuns()).toHaveLength(1);
  expect(conn.messages.filter((m) => m.type === "turn.started")).toHaveLength(
    1,
  );
});

test("turn.stop kills the process and ends the turn with the given outcome", async () => {
  const runner = makeRunner();
  const conn = connectTo(runner);
  conn.send(start("turn-c", "hang"));
  conn.send(start("turn-f", "hang"));
  await until(() => claudeRuns().length === 2);
  const pids = claudeRuns().map((run) => run.pid);
  const children = await Promise.all(pids.map(childOf));

  conn.send({
    type: "turn.stop",
    turnId: "turn-c",
    outcome: { status: "cancelled" },
  });
  const reason = "Anthropic rejected the sender's credential (HTTP 401).";
  conn.send({
    type: "turn.stop",
    turnId: "turn-f",
    outcome: { status: "failed", reason },
  });
  await until(() => runner.runningTurnIds.length === 0);

  expect(pids.some(alive)).toBe(false);
  // The stop reaches the whole process group, so tool processes end too.
  await until(() => !children.some(alive));
  expect(conn.ended("turn-c")).toEqual([
    { type: "turn.ended", turnId: "turn-c", outcome: { status: "cancelled" } },
  ]);
  expect(conn.ended("turn-f")).toEqual([
    {
      type: "turn.ended",
      turnId: "turn-f",
      outcome: { status: "failed", reason },
    },
  ]);
});

test("a turn fails when Claude Code reports an error or exits without a result", async () => {
  const conn = connectTo(makeRunner());
  conn.send(start("turn-e", "error"));
  conn.send(start("turn-x", "crash"));
  await until(
    () => conn.ended("turn-e").length + conn.ended("turn-x").length === 2,
  );
  expect(conn.ended("turn-e")[0]?.outcome).toEqual({
    status: "failed",
    reason:
      "Claude Code ended the turn with an error (HTTP 401): API Error: 401 authentication_error",
  });
  expect(conn.ended("turn-x")[0]?.outcome).toEqual({
    status: "failed",
    reason: "Claude Code exited before it finished the turn (exit code 3).",
  });
});

test("a closed channel stops the running turn after detachTimeoutMs; a new channel gets unacked outcomes on turn.resume", async () => {
  const runner = makeRunner({ detachTimeoutMs: 120 });
  const first = connectTo(runner);
  first.send(start("turn-1", "first"));
  await until(() => first.ended("turn-1").length === 1);
  first.send(start("turn-2", "hang"));
  await until(() => claudeRuns().length === 2);
  first.close();
  // Still running during the detach window.
  await Bun.sleep(40);
  expect(runner.runningTurnIds).toEqual(["turn-2"]);
  // Stops once detachTimeoutMs expires.
  await until(() => runner.runningTurnIds.length === 0, 2000);
  expect(alive(claudeRuns()[1]?.pid as number)).toBe(false);
  // The channel is gone, so this outcome waits for the next one.
  expect(first.ended("turn-2")).toHaveLength(0);

  const second = connectTo(runner);
  second.send({ type: "turn.resume", turns: [] });
  expect(second.messages).toEqual([
    { type: "turn.ended", turnId: "turn-1", outcome: { status: "completed" } },
    {
      type: "turn.ended",
      turnId: "turn-2",
      outcome: { status: "failed", reason: AGENT_EVENTS_CLOSED_REASON },
    },
  ]);
  second.send({ type: "turn.ack", turnId: "turn-1" });
  second.send({ type: "turn.ack", turnId: "turn-2" });
  const third = connectTo(runner);
  third.send({ type: "turn.resume", turns: [] });
  expect(third.messages).toEqual([]);
});

test("the turn ID reaches the disk before Claude Code starts, and the outcome before turn.ended", async () => {
  // A state directory left open by an older image is closed to other users.
  mkdirSync(join(dir, "state"), { mode: 0o755 });
  chmodSync(join(dir, "state"), 0o755);
  const runner = makeRunner();
  const log = join(dir, "state", "turns.jsonl");
  const onDiskWhenSent: string[] = [];
  runner
    .attach((data) => {
      const message = JSON.parse(new TextDecoder().decode(data));
      if (message.type === "turn.ended")
        onDiskWhenSent.push(readFileSync(log, "utf8"));
    })
    .receive(encodeLine(start("turn-1")));
  await until(() => onDiskWhenSent.length === 1);
  expect(claudeRuns()[0]?.turnLog).toContain(
    '"op":"started","turnId":"turn-1"',
  );
  expect(onDiskWhenSent[0]).toContain('"op":"ended"');
  expect(statSync(log).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "state")).mode & 0o777).toBe(0o700);
});

test("after a restart, a turn that was running fails, and no seen turn ID starts again", async () => {
  const before = makeRunner();
  const conn = connectTo(before);
  conn.send(start("turn-done", "first"));
  await until(() => conn.ended("turn-done").length === 1);
  conn.send({ type: "turn.ack", turnId: "turn-done" });
  conn.send(start("turn-running", "hang"));
  await until(() => claudeRuns().length === 2);
  // A runner process that ends while a turn runs leaves no outcome on disk.
  await before.shutdown();
  runners = [];
  // A torn last line, as a crash in the middle of a write leaves it.
  appendFileSync(join(dir, "state", "turns.jsonl"), '{"op":"sta');

  const after = makeRunner();
  const next = connectTo(after);
  next.send({ type: "turn.resume", turns: [] });
  expect(next.messages).toEqual([
    {
      type: "turn.ended",
      turnId: "turn-running",
      outcome: { status: "failed", reason: RUNNER_RESTARTED_REASON },
    },
  ]);
  next.send(start("turn-done", "first"));
  next.send(start("turn-new", "first"));
  await until(() => next.ended("turn-new").length === 1);
  expect(claudeRuns()).toHaveLength(3);
  expect(
    next.messages.filter((m) => m.type === "turn.started").map((m) => m.turnId),
  ).toEqual(["turn-new"]);
});

test("the Unix socket has mode 0600, carries one channel per connection, and fails after detachTimeoutMs", async () => {
  const runner = makeRunner({ detachTimeoutMs: 120 });
  const socketPath = join(dir, "run", "agent-runner.sock");
  const server = await listenAgentRunner(runner, socketPath);
  try {
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    const socket = connect(socketPath);
    const lines = new LineDecoder();
    const messages: AgentRunnerOutput[] = [];
    socket.on("data", (data: Buffer) => {
      for (const line of lines.push(data))
        messages.push(AgentRunnerOutputSchema.parse(JSON.parse(line)));
    });
    socket.write(encodeLine(start("turn-s", "hang")));
    await until(() => messages.length >= 2);
    expect(messages[0]?.type).toBe("turn.started");
    socket.destroy();
    await until(() => runner.runningTurnIds.length === 0, 2000);

    const again = connect(socketPath);
    const replay = new LineDecoder();
    const resent: AgentRunnerOutput[] = [];
    again.on("data", (data: Buffer) => {
      for (const line of replay.push(data))
        resent.push(AgentRunnerOutputSchema.parse(JSON.parse(line)));
    });
    again.write(encodeLine({ type: "turn.resume", turns: [] }));
    await until(() => resent.length === 1);
    expect(resent[0]).toEqual({
      type: "turn.ended",
      turnId: "turn-s",
      outcome: { status: "failed", reason: AGENT_EVENTS_CLOSED_REASON },
    });
    again.destroy();
  } finally {
    server.close();
  }
});

test("a Claude Code process that ignores SIGTERM gets SIGKILL after killGraceMs", async () => {
  const runner = makeRunner({ killGraceMs: 400 });
  const conn = connectTo(runner);
  conn.send(start("turn-k", "stubborn"));
  await until(() => claudeRuns().length === 1);
  const pid = claudeRuns()[0]?.pid as number;
  await childOf(pid);
  conn.send({
    type: "turn.stop",
    turnId: "turn-k",
    outcome: { status: "cancelled" },
  });
  await until(() => conn.ended("turn-k").length === 1);
  await Bun.sleep(150);
  expect(alive(pid)).toBe(true);
  await until(() => !alive(pid), 3000);
  await until(() => runner.runningTurnIds.length === 0);
});

test("a tool that ignores SIGTERM gets SIGKILL after killGraceMs, though Claude Code exited", async () => {
  // Claude Code exits in about 30 ms. A long grace time makes sure that the
  // check below runs before the SIGKILL, even on a slow CI runner.
  const runner = makeRunner({ killGraceMs: 2000 });
  const conn = connectTo(runner);
  conn.send(start("turn-t", "tough"));
  await until(() => claudeRuns().length === 1);
  const pid = claudeRuns()[0]?.pid as number;
  const child = await childOf(pid);
  conn.send({
    type: "turn.stop",
    turnId: "turn-t",
    outcome: { status: "cancelled" },
  });
  await until(() => runner.runningTurnIds.length === 0);
  expect(alive(pid)).toBe(false);
  expect(alive(child)).toBe(true);
  await until(() => !alive(child), 4000);
});

// A test can switch users if it runs as root, or with passwordless sudo, as
// on GitHub's ubuntu runners.
const asOtherUser = (() => {
  const setpriv = [
    "setpriv",
    "--reuid=nobody",
    "--regid=nogroup",
    "--clear-groups",
  ];
  if (process.getuid?.() === 0) return setpriv;
  const sudo = Bun.spawnSync(["sudo", "-n", "true"], { stderr: "ignore" });
  return sudo.exitCode === 0 ? ["sudo", "-n", ...setpriv] : null;
})();

test.skipIf(asOtherUser === null)(
  "another user, such as husk, cannot connect to the runner socket",
  async () => {
    const runner = makeRunner();
    const runDir = join(dir, "run");
    const socketPath = join(runDir, "agent-runner.sock");
    const server = await listenAgentRunner(runner, socketPath);
    // Let every user reach the socket's directory, so only its mode decides.
    chmodSync(dir, 0o755);
    chmodSync(runDir, 0o755);
    const probe = [
      "python3",
      "-I",
      "-c",
      "import errno, socket, sys\ns = socket.socket(socket.AF_UNIX)\ntry:\n  s.connect(sys.argv[1]); print('ok')\nexcept OSError as e:\n  print(errno.errorcode[e.errno])",
      socketPath,
    ];
    const connectAs = (prefix: string[]) =>
      Bun.spawnSync([...prefix, ...probe])
        .stdout.toString()
        .trim();
    try {
      expect(connectAs([])).toBe("ok");
      expect(connectAs(asOtherUser as string[])).toBe("EACCES");
    } finally {
      server.close();
    }
  },
);

/** True while a process exists and is not a zombie, for any user's process. */
function procAlive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return (
      stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z"
    );
  } catch {
    return false;
  }
}

/** A client on the runner's socket that checks every message with the contract. */
async function socketClient(socketPath: string) {
  const socket = connect(socketPath);
  await new Promise((resolve) => socket.once("connect", resolve));
  const lines = new LineDecoder();
  const messages: AgentRunnerOutput[] = [];
  socket.on("data", (data: Buffer) => {
    for (const line of lines.push(data)) {
      messages.push(AgentRunnerOutputSchema.parse(JSON.parse(line)));
    }
  });
  return {
    messages,
    send: (message: AgentRunnerInput) => socket.write(encodeLine(message)),
    ended: (turnId: string) =>
      messages.find(
        (m): m is TurnEnded => m.type === "turn.ended" && m.turnId === turnId,
      ),
    destroy: () => socket.destroy(),
  };
}

/** The /proc status fields the sh fake wrote, by field name. */
function fakeStatus(file: string): Record<string, string> {
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(/:\s*/, 2) as [string, string]),
  );
}

// The runner runs as this (non-root) user with only the capabilities the
// husk unit gives it, as ambient capabilities, and without no_new_privs, so
// only the runner's own setpriv flags decide what Claude Code gets. Claude
// Code runs as nobody, like husk. This needs passwordless sudo, as on
// GitHub's ubuntu runners.
const canDropPrivileges =
  process.getuid?.() !== 0 && asOtherUser?.[0] === "sudo";

// A preload library that appends its process's /proc status, then "---", to
// LOG_PATH, so a test can see each process that loaded it.
const PRELOAD_SOURCE = `#include <fcntl.h>
#include <string.h>
#include <unistd.h>
__attribute__((constructor)) static void probe(void) {
  char buf[16384];
  int in = open("/proc/self/status", O_RDONLY);
  int out = open(LOG_PATH, O_WRONLY | O_APPEND | O_CREAT, 0666);
  if (in < 0 || out < 0) return;
  ssize_t n = read(in, buf, sizeof buf - 4);
  if (n < 0) n = 0;
  memcpy(buf + n, "---\\n", 4);
  write(out, buf, n + 4);
  close(in);
  close(out);
}
`;

test.skipIf(!canDropPrivileges)(
  "Claude Code runs as its own user with no capabilities, and a stop kills its whole group",
  async () => {
    const shared = join(dir, "shared");
    mkdirSync(shared);
    chmodSync(dir, 0o755);
    chmodSync(shared, 0o777);
    const fake = join(dir, "fake-claude.sh");
    writeFileSync(
      fake,
      readFileSync(join(import.meta.dir, "test", "fake-claude.sh")),
    );
    chmodSync(fake, 0o755);
    // The env file belongs to Claude Code's user, mode 0600, as
    // /home/husk/.env does, so the runner itself cannot read it.
    const envFile = join(shared, "husk.env");
    const envSource = join(dir, "env-source");
    writeFileSync(
      envSource,
      formatEnvFile([{ name: "PROBE_SECRET", value: "test-husk-not-real" }]),
    );
    const owner = ["-o", "65534", "-g", "65534", "-m", "0600"];
    expect(
      Bun.spawnSync(["sudo", "-n", "install", ...owner, envSource, envFile])
        .exitCode,
    ).toBe(0);
    expect(() => readFileSync(envFile)).toThrow("EACCES");
    const socketPath = join(dir, "runner.sock");
    const config = {
      envFile,
      socketPath,
      stateDir: join(dir, "state"),
      claudePath: fake,
      cwd: shared,
      anthropicBaseUrl: "http://127.0.0.1:1",
      apiKeyHelper: "/bin/false",
      killGraceMs: 500,
      envFileTimeoutMs: 1000,
      claudeUser: { uid: 65534, gid: 65534, home: "/nonexistent" },
      env: { PATH: "/usr/bin:/bin", FAKE_CLAUDE_DIR: shared },
    };
    const caps = "+setuid,+setgid,+setpcap";
    const harness = Bun.spawn(
      [
        "sudo",
        "-n",
        "setpriv",
        `--reuid=${process.getuid?.()}`,
        `--regid=${process.getgid?.()}`,
        "--clear-groups",
        `--inh-caps=${caps}`,
        `--ambient-caps=${caps}`,
        "--",
        process.execPath,
        join(import.meta.dir, "test", "run-runner.ts"),
        JSON.stringify(config),
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const stdout = harness.stdout.getReader();
    let first = "";
    while (!first.includes("\n")) {
      const chunk = await stdout.read();
      if (chunk.done) throw new Error("the runner did not start");
      first += new TextDecoder().decode(chunk.value);
    }
    const ready = JSON.parse(first.split("\n")[0] as string) as {
      status: string[];
    };
    const runnerPid = Number(
      readFileSync(`/proc/${harness.pid}/task/${harness.pid}/children`, "utf8")
        .trim()
        .split(" ")[0],
    );
    let child: number | undefined;
    try {
      // A control: the runner itself does have the capabilities.
      expect(ready.status.join("\n")).toMatch(/CapAmb:\s*0+1c0\b/);
      const client = await socketClient(socketPath);

      client.send(start("turn-caps", "first"));
      await until(() => client.ended("turn-caps") !== undefined);
      expect(client.ended("turn-caps")?.outcome).toEqual({
        status: "completed",
      });
      const statusFiles = () =>
        readdirSync(shared).filter((f) => f.startsWith("status-"));
      const [firstStatus] = statusFiles();
      expect(fakeStatus(join(shared, firstStatus as string))).toEqual({
        Uid: "65534\t65534\t65534\t65534",
        Gid: "65534\t65534\t65534\t65534",
        Groups: "",
        CapInh: "0000000000000000",
        CapPrm: "0000000000000000",
        CapEff: "0000000000000000",
        CapBnd: "0000000000000000",
        CapAmb: "0000000000000000",
        NoNewPrivs: "1",
      });

      const secretOf = (status: string) =>
        readFileSync(
          join(shared, status.replace("status-", "secret-")),
          "utf8",
        );
      expect(secretOf(firstStatus as string)).toBe("test-husk-not-real");

      // A symbolic link in the env file's place cannot read a file that
      // only the runner's user can read.
      const runnerOnly = join(dir, "runner-only.env");
      writeFileSync(
        runnerOnly,
        formatEnvFile([{ name: "PROBE_SECRET", value: "test-leak-not-real" }]),
        { mode: 0o600 },
      );
      rmSync(envFile);
      symlinkSync(runnerOnly, envFile);
      client.send(start("turn-link", "second"));
      await until(() => client.ended("turn-link") !== undefined);
      const linkStatus = statusFiles().find((f) => f !== firstStatus);
      expect(secretOf(linkStatus as string)).toBe("");

      // A loader variable from the file reaches only processes that run as
      // Claude Code's user with no capabilities: never setpriv, the cgroup
      // wrapper, or the runner. The library logs each process that loads it.
      const preloadLog = join(shared, "preload.log");
      const library = join(dir, "preload.so");
      writeFileSync(join(dir, "preload.c"), PRELOAD_SOURCE);
      expect(
        Bun.spawnSync([
          "cc",
          "-shared",
          "-fPIC",
          `-DLOG_PATH="${preloadLog}"`,
          "-o",
          library,
          join(dir, "preload.c"),
        ]).exitCode,
      ).toBe(0);
      chmodSync(library, 0o644);
      writeFileSync(
        envSource,
        formatEnvFile([{ name: "LD_PRELOAD", value: library }]),
      );
      rmSync(envFile);
      expect(
        Bun.spawnSync(["sudo", "-n", "install", ...owner, envSource, envFile])
          .exitCode,
      ).toBe(0);
      client.send(start("turn-preload", "third"));
      await until(() => client.ended("turn-preload") !== undefined);
      rmSync(envFile);
      const loaded = readFileSync(preloadLog, "utf8")
        .split("---\n")
        .filter(Boolean);
      expect(loaded.length).toBeGreaterThan(0);
      for (const status of loaded) {
        expect(status).toMatch(/^Uid:\t65534\t65534\t65534\t65534$/m);
        for (const set of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
          expect(status).toMatch(new RegExp(`^${set}:\\t0{16}$`, "m"));
        }
      }

      // A helper that Claude Code's user stopped, on a FIFO of that user,
      // gets SIGKILL at the deadline, through a helper that runs as that user.
      expect(
        Bun.spawnSync([...(asOtherUser as string[]), "mkfifo", envFile])
          .exitCode,
      ).toBe(0);
      client.send(start("turn-fifo", "fourth"));
      await until(() => pidsWith("head", envFile).length === 1);
      const reader = pidsWith("head", envFile)[0] as number;
      Bun.spawnSync(["sudo", "-n", "kill", "-STOP", String(reader)]);
      await until(() => client.ended("turn-fifo") !== undefined, 4000);
      expect(client.ended("turn-fifo")?.outcome).toEqual({
        status: "completed",
      });
      await until(() => !procAlive(reader), 2000);
      rmSync(envFile);

      // The stop goes through a helper that runs as Claude Code's user, to
      // the whole group: the leader exits on SIGTERM, and the child that
      // ignores it gets SIGKILL after the grace time.
      client.send(start("turn-stop", "hang"));
      const childFile = () =>
        readdirSync(shared).find((f) => f.startsWith("child-"));
      await until(() => {
        const f = childFile();
        return f !== undefined && readFileSync(join(shared, f), "utf8") !== "";
      });
      const leader = Number(childFile()?.slice("child-".length));
      child = Number(readFileSync(join(shared, childFile() as string), "utf8"));
      expect(procAlive(leader) && procAlive(child)).toBe(true);
      client.send({
        type: "turn.stop",
        turnId: "turn-stop",
        outcome: { status: "cancelled" },
      });
      await until(() => client.ended("turn-stop") !== undefined);
      await until(() => !procAlive(leader), 2000);
      expect(procAlive(child)).toBe(true);
      await until(() => !procAlive(child as number), 3000);
      client.destroy();
    } finally {
      if (child !== undefined && procAlive(child)) {
        Bun.spawnSync(["sudo", "-n", "kill", "-KILL", String(child)]);
      }
      process.kill(runnerPid, "SIGTERM");
      await harness.exited;
    }
  },
  20_000,
);

// The runner runs as this user in a transient systemd service with
// Delegate=yes, like agent-runner.service, so it can make turn cgroups. This
// needs passwordless sudo, systemd, and cgroup v2, as on GitHub's ubuntu runners.
const canDelegate =
  canDropPrivileges &&
  existsSync("/sys/fs/cgroup/cgroup.controllers") &&
  Bun.spawnSync(["sudo", "-n", "systemd-run", "--version"], {
    stdout: "ignore",
    stderr: "ignore",
  }).exitCode === 0;

/** The session ID of a process, from /proc/<pid>/stat. */
function sessionOf(pid: number): string | undefined {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3];
}

test.skipIf(!canDelegate)(
  "a stop kills a tool in a new session that ignores SIGTERM, under a Claude Code that does not exit",
  async () => {
    const shared = join(dir, "shared");
    mkdirSync(shared);
    chmodSync(dir, 0o755);
    chmodSync(shared, 0o777);
    const fake = join(dir, "fake-claude.sh");
    writeFileSync(
      fake,
      readFileSync(join(import.meta.dir, "test", "fake-claude.sh")),
    );
    chmodSync(fake, 0o755);
    const socketPath = join(dir, "runner.sock");
    const unit = `hd-runner-test-${process.pid}-${Date.now()}.service`;
    const config = {
      socketPath,
      ownCgroup: true,
      stateDir: join(dir, "state"),
      claudePath: fake,
      cwd: shared,
      anthropicBaseUrl: "http://127.0.0.1:1",
      apiKeyHelper: "/bin/false",
      // Long, so a slow runner still checks inside the grace time (see #53).
      killGraceMs: 3000,
      claudeUser: { uid: 65534, gid: 65534, home: "/nonexistent" },
      env: { PATH: "/usr/bin:/bin", FAKE_CLAUDE_DIR: shared },
    };
    const harness = Bun.spawn(
      [
        "sudo",
        "-n",
        "systemd-run",
        "--wait",
        "--pipe",
        "--quiet",
        "--collect",
        "--expand-environment=no",
        `--unit=${unit}`,
        "-p",
        "TimeoutStopSec=5",
        "-p",
        "Delegate=yes",
        "-p",
        `User=${process.getuid?.()}`,
        "-p",
        `Group=${process.getgid?.()}`,
        "-p",
        "AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_SETPCAP",
        `--setenv=HOME=${dir}`,
        "--",
        process.execPath,
        join(import.meta.dir, "test", "run-runner.ts"),
        JSON.stringify(config),
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const stdout = harness.stdout.getReader();
    let first = "";
    while (!first.includes("\n")) {
      const chunk = await stdout.read();
      if (chunk.done) throw new Error("the runner did not start");
      first += new TextDecoder().decode(chunk.value);
    }
    const { pid: runnerPid } = JSON.parse(first.split("\n")[0] as string) as {
      pid: number;
    };
    try {
      const runnerCgroup = readFileSync(`/proc/${runnerPid}/cgroup`, "utf8")
        .trim()
        .slice(3);
      const client = await socketClient(socketPath);
      client.send(start("turn-escape", "escape"));
      const escapedFile = () =>
        readdirSync(shared).find((f) => f.startsWith("escaped-"));
      await until(() => {
        const f = escapedFile();
        return f !== undefined && readFileSync(join(shared, f), "utf8") !== "";
      });
      const leader = Number(escapedFile()?.slice("escaped-".length));
      const escaped = Number(
        readFileSync(join(shared, escapedFile() as string), "utf8"),
      );
      // The tool left Claude Code's session and process group, but not the
      // turn's cgroup.
      expect(sessionOf(escaped)).not.toBe(sessionOf(leader));
      const turnCgroup = readFileSync(`/proc/${escaped}/cgroup`, "utf8")
        .trim()
        .slice(3);
      expect(turnCgroup).toStartWith(`${runnerCgroup}/turn-`);
      expect(readFileSync(`/proc/${leader}/cgroup`, "utf8").trim()).toBe(
        `0::${turnCgroup}`,
      );

      client.send({
        type: "turn.stop",
        turnId: "turn-escape",
        outcome: { status: "cancelled" },
      });
      await until(() => client.ended("turn-escape") !== undefined);
      // Both ignore SIGTERM, so both live until the grace time ends. A kill
      // at once would end them well inside these 300 ms.
      await Bun.sleep(300);
      expect(procAlive(leader) && procAlive(escaped)).toBe(true);
      await until(() => !procAlive(leader) && !procAlive(escaped), 6000);
      await until(() => !existsSync(`/sys/fs/cgroup${turnCgroup}`), 3000);
      client.destroy();
    } finally {
      // systemd sends the runner SIGTERM, and after 5 s kills what is left.
      Bun.spawnSync(["sudo", "-n", "systemctl", "stop", unit]);
      await harness.exited;
    }
  },
  20_000,
);

test("a Claude Code that cannot start fails the turn", async () => {
  // Bun 1.4.4 reports a missing executable after spawn, through `error` and
  // `close`. It throws from spawn itself for an argument with a NUL byte.
  const cases: [Partial<AgentRunnerOptions>, string | null][] = [
    [{ claudePath: join(dir, "missing") }, null],
    [{}, "session\0with-nul"],
  ];
  for (const [options, resumeSessionId] of cases) {
    const runner = makeRunner(options);
    const conn = connectTo(runner);
    conn.send(start("turn-m", "hello", resumeSessionId));
    await until(() => conn.ended("turn-m").length === 1);
    await runner.shutdown();
    runners = [];
    rmSync(join(dir, "state"), { recursive: true, force: true });
    expect(conn.messages).toEqual([
      {
        type: "turn.started",
        turnId: "turn-m",
        threadId: "thread-1",
        senderUserId: "user-a",
      },
      {
        type: "turn.ended",
        turnId: "turn-m",
        outcome: {
          status: "failed",
          reason: "The agent runner could not start Claude Code.",
        },
      },
    ]);
  }
});

test("Claude Code does not start when the turn ID cannot be saved", async () => {
  const conn = connectTo(makeRunner());
  const save = TurnLog.prototype.saveStarted;
  TurnLog.prototype.saveStarted = () => {
    throw new Error("disk full");
  };
  try {
    expect(() => conn.send(start("turn-d"))).toThrow("disk full");
  } finally {
    TurnLog.prototype.saveStarted = save;
  }
  await Bun.sleep(300);
  expect(claudeRuns()).toHaveLength(0);
  expect(conn.messages).toEqual([]);
});

test("a running turn survives a closed channel, replays missed events in order, and cleans up after turn.ack", async () => {
  const gate = join(dir, "gate-live");
  const runner = makeRunner({ detachTimeoutMs: 5000 });
  const first = connectTo(runner);
  first.send(start("turn-live", `gate:${gate}`));
  // Wait for turn.started + 3 initial events (init, unknown, assistant).
  await until(
    () => first.messages.filter((m) => m.type === "turn.event").length === 3,
  );
  const beforeEvents = first.messages.filter(
    (m): m is RunnerTurnEvent => m.type === "turn.event",
  );
  expect(beforeEvents.map((e) => e.seq)).toEqual([1, 2, 3]);

  // Close the channel while the turn runs, and emit two more events while detached.
  first.close();
  writeFileSync(`${gate}.step1`, "go");
  const eventsDir = join(dir, "state", "events");
  await until(() => {
    const files = readdirSync(eventsDir).filter((f) => f.endsWith(".jsonl"));
    const lines = files.flatMap((f) =>
      readFileSync(join(eventsDir, f), "utf8").split("\n").filter(Boolean),
    );
    return lines.length === 5;
  });

  // Reconnect and resume from seq 3: missed events 4 and 5 replay, with no duplicates.
  const second = connectTo(runner);
  second.send({
    type: "turn.resume",
    turns: [{ turnId: "turn-live", afterSeq: 3 }],
  });
  await until(() => second.messages.length === 2);
  expect(
    second.messages.map((m) =>
      m.type === "turn.event" ? [m.seq, statusOf(m)] : [m.type],
    ),
  ).toEqual([
    [4, "step1-a"],
    [5, "step1-b"],
  ]);

  // Finish the turn live: event 6 (result) and turn.ended arrive on the new channel.
  writeFileSync(`${gate}.done`, "done");
  await until(() => second.ended("turn-live").length === 1);
  const afterEvents = second.messages.filter(
    (m): m is RunnerTurnEvent => m.type === "turn.event",
  );
  expect(afterEvents.map((e) => e.seq)).toEqual([4, 5, 6]);
  expect(second.ended("turn-live")[0]?.outcome).toEqual({
    status: "completed",
  });

  // Stored event files stay on disk until turn.ack, then are removed.
  expect(readdirSync(eventsDir).length).toBeGreaterThan(0);
  second.send({ type: "turn.ack", turnId: "turn-live" });
  expect(readdirSync(eventsDir)).toEqual([]);
});

test("a turn that completes while detached replays missed events before turn.ended", async () => {
  const gate = join(dir, "gate-complete");
  const runner = makeRunner({ detachTimeoutMs: 5000 });
  const first = connectTo(runner);
  first.send(start("turn-away", `gate:${gate}`));
  await until(
    () => first.messages.filter((m) => m.type === "turn.event").length === 3,
  );
  first.close();

  // Let the turn emit step1-a, step1-b, result, and exit while no channel is open.
  writeFileSync(`${gate}.step1`, "go");
  writeFileSync(`${gate}.done`, "done");
  await until(() => runner.runningTurnIds.length === 0);

  const second = connectTo(runner);
  second.send({
    type: "turn.resume",
    turns: [{ turnId: "turn-away", afterSeq: 2 }],
  });
  // Event 3 (assistant), 4 (step1-a), 5 (step1-b), 6 (result), then turn.ended.
  expect(
    second.messages.map((m) =>
      m.type === "turn.event" ? `${m.type}:${m.seq}` : m.type,
    ),
  ).toEqual([
    "turn.event:3",
    "turn.event:4",
    "turn.event:5",
    "turn.event:6",
    "turn.ended",
  ]);
  expect(second.ended("turn-away")[0]?.outcome).toEqual({
    status: "completed",
  });
  second.send({ type: "turn.ack", turnId: "turn-away" });
  expect(readdirSync(join(dir, "state", "events"))).toEqual([]);
});

test("reconnecting before detachTimeoutMs cancels the timeout and keeps the turn alive", async () => {
  const runner = makeRunner({ detachTimeoutMs: 150 });
  const first = connectTo(runner);
  first.send(start("turn-keep", "hang"));
  await until(() => claudeRuns().length === 1);
  first.close();
  await Bun.sleep(50);

  const second = connectTo(runner);
  second.send({
    type: "turn.resume",
    turns: [{ turnId: "turn-keep", afterSeq: 0 }],
  });
  // Wait well past detachTimeoutMs: the turn must still be running.
  await Bun.sleep(250);
  expect(runner.runningTurnIds).toEqual(["turn-keep"]);
  expect(second.ended("turn-keep")).toEqual([]);
});

test("buffered events on disk survive a runner restart and replay before RUNNER_RESTARTED_REASON", async () => {
  const gate = join(dir, "gate-restart");
  const before = makeRunner({ detachTimeoutMs: 5000 });
  const first = connectTo(before);
  first.send(start("turn-acked", "first"));
  await until(() => first.ended("turn-acked").length === 1);
  first.send({ type: "turn.ack", turnId: "turn-acked" });

  first.send(start("turn-crash", `gate:${gate}`));
  await until(
    () =>
      first.messages.filter(
        (m) => m.type === "turn.event" && m.turnId === "turn-crash",
      ).length === 3,
  );
  first.close();
  writeFileSync(`${gate}.step1`, "go");
  const eventsDir = join(dir, "state", "events");
  await until(() => {
    const files = readdirSync(eventsDir).filter((f) => f.endsWith(".jsonl"));
    const lines = files.flatMap((f) =>
      readFileSync(join(eventsDir, f), "utf8").split("\n").filter(Boolean),
    );
    return lines.length === 5;
  });

  // Leave a stray file for an already-acked turn to verify startup pruning.
  writeFileSync(join(eventsDir, "stale-file.00000001.jsonl"), "{}\n");

  await before.shutdown();
  runners = [];

  const after = makeRunner();
  expect(readdirSync(eventsDir).includes("stale-file.00000001.jsonl")).toBe(
    false,
  );
  const next = connectTo(after);
  next.send({
    type: "turn.resume",
    turns: [{ turnId: "turn-crash", afterSeq: 3 }],
  });
  expect(
    next.messages.map((m) =>
      m.type === "turn.event" ? `${m.type}:${m.seq}` : m.type,
    ),
  ).toEqual(["turn.event:4", "turn.event:5", "turn.ended"]);
  expect(next.ended("turn-crash")[0]?.outcome).toEqual({
    status: "failed",
    reason: RUNNER_RESTARTED_REASON,
  });
  next.send({ type: "turn.ack", turnId: "turn-crash" });
  expect(readdirSync(eventsDir)).toEqual([]);
});

test("disk size cap keeps newest events and outcome, emits turn.dropped on gap, and ignores already-stored evictions", async () => {
  const gate = join(dir, "burst-gate");
  // Small cap: holds only a few ~300-byte events, so 10 burst events overflow it.
  const cap = 1500;
  const runner = makeRunner({
    detachTimeoutMs: 5000,
    eventBufferMaxBytes: cap,
  });
  const first = connectTo(runner);
  first.send(start("turn-cap", `burst:10:250:${gate}`));
  await until(
    () => first.messages.filter((m) => m.type === "turn.event").length === 3,
  );
  first.close();

  // Release the burst while detached and let the turn complete.
  writeFileSync(gate, "go");
  await until(() => runner.runningTurnIds.length === 0);

  // Verify on-disk size stayed at or below the cap.
  const eventsDir = join(dir, "state", "events");
  const totalBytes = readdirSync(eventsDir)
    .filter((f) => f.endsWith(".jsonl"))
    .reduce((sum, f) => sum + statSync(join(eventsDir, f)).size, 0);
  expect(totalBytes).toBeLessThanOrEqual(cap);

  // Reconnect from seq 3 (before the burst): must report turn.dropped, then newest events, then turn.ended.
  const second = connectTo(runner);
  second.send({
    type: "turn.resume",
    turns: [{ turnId: "turn-cap", afterSeq: 3 }],
  });
  const dropped = second.messages.filter((m) => m.type === "turn.dropped");
  const kept = second.messages.filter(
    (m): m is RunnerTurnEvent => m.type === "turn.event",
  );
  expect(dropped).toHaveLength(1);
  expect(kept.length).toBeGreaterThan(0);
  // Total events = 3 initial + 10 burst + 1 result = 14.
  expect(kept.at(-1)?.seq).toBe(14);
  expect(dropped[0]).toEqual({
    type: "turn.dropped",
    turnId: "turn-cap",
    dropped: (kept[0]?.seq as number) - 4,
    afterSeq: 3,
    throughSeq: (kept[0]?.seq as number) - 1,
  });
  expect(second.messages.at(-1)).toEqual({
    type: "turn.ended",
    turnId: "turn-cap",
    outcome: { status: "completed" },
  });

  // Reconnecting with afterSeq already at 14 reports NO dropped events.
  const third = connectTo(runner);
  third.send({
    type: "turn.resume",
    turns: [{ turnId: "turn-cap", afterSeq: 14 }],
  });
  expect(third.messages).toEqual([
    {
      type: "turn.ended",
      turnId: "turn-cap",
      outcome: { status: "completed" },
    },
  ]);

  third.send({ type: "turn.ack", turnId: "turn-cap" });
  expect(readdirSync(eventsDir)).toEqual([]);
});

test("a single event larger than eventBufferMaxBytes is reported as dropped on reconnect", async () => {
  const gate = join(dir, "huge-gate");
  // Cap smaller than the 1000-byte burst event, larger than normal init/result events.
  const runner = makeRunner({
    detachTimeoutMs: 5000,
    eventBufferMaxBytes: 600,
  });
  const first = connectTo(runner);
  first.send(start("turn-huge", `burst:1:1000:${gate}`));
  await until(
    () => first.messages.filter((m) => m.type === "turn.event").length === 3,
  );
  first.close();

  writeFileSync(gate, "go");
  await until(() => runner.runningTurnIds.length === 0);

  const second = connectTo(runner);
  second.send({
    type: "turn.resume",
    turns: [{ turnId: "turn-huge", afterSeq: 3 }],
  });
  // Event 4 (1000 bytes > 600 cap) was dropped; event 5 (result) was kept.
  expect(second.messages.map((m) => m.type)).toEqual([
    "turn.dropped",
    "turn.event",
    "turn.ended",
  ]);
  expect(second.messages[0]).toEqual({
    type: "turn.dropped",
    turnId: "turn-huge",
    dropped: 1,
    afterSeq: 3,
    throughSeq: 4,
  });
  expect(
    second.messages[1]?.type === "turn.event" && second.messages[1].seq,
  ).toBe(5);
  second.send({ type: "turn.ack", turnId: "turn-huge" });
});

test("a final event larger than eventBufferMaxBytes emits a trailing turn.dropped on reconnect", async () => {
  const gate = join(dir, "huge-last-gate");
  const runner = makeRunner({
    detachTimeoutMs: 5000,
    eventBufferMaxBytes: 600,
  });
  const first = connectTo(runner);
  // "crash" exits after emitting the oversized burst event, so no event 5 follows.
  first.send(start("turn-huge-last", `burst:1:1000:${gate}:crash`));
  await until(
    () => first.messages.filter((m) => m.type === "turn.event").length === 3,
  );
  first.close();

  writeFileSync(gate, "go");
  await until(() => runner.runningTurnIds.length === 0);

  const second = connectTo(runner);
  second.send({
    type: "turn.resume",
    turns: [{ turnId: "turn-huge-last", afterSeq: 3 }],
  });
  expect(second.messages.map((m) => m.type)).toEqual([
    "turn.dropped",
    "turn.ended",
  ]);
  expect(second.messages[0]).toEqual({
    type: "turn.dropped",
    turnId: "turn-huge-last",
    dropped: 1,
    afterSeq: 3,
    throughSeq: 4,
  });
  expect(second.ended("turn-huge-last")[0]?.outcome.status).toBe("failed");
  second.send({ type: "turn.ack", turnId: "turn-huge-last" });
});

test("turn.resume without a running turn stops it and sends turn.ended", async () => {
  const runner = makeRunner({ detachTimeoutMs: 5000 });
  const first = connectTo(runner);
  first.send(start("turn-omit", "hang"));
  await until(() => first.messages.some((m) => m.type === "turn.event"));
  first.close();
  expect(runner.runningTurnIds).toEqual(["turn-omit"]);

  const second = connectTo(runner);
  second.send({ type: "turn.resume", turns: [] });
  await until(
    () =>
      second.ended("turn-omit").length === 1 &&
      runner.runningTurnIds.length === 0,
  );
  expect(second.ended("turn-omit")).toEqual([
    {
      type: "turn.ended",
      turnId: "turn-omit",
      outcome: { status: "failed", reason: AGENT_EVENTS_CLOSED_REASON },
    },
  ]);
  second.send({ type: "turn.ack", turnId: "turn-omit" });
});

test("turn.resume with afterSeq: 0 replays turn.started before buffered events for a live turn and after a restart", async () => {
  const gate = join(dir, "started-replay-gate");
  const before = makeRunner({ detachTimeoutMs: 5000 });
  const first = connectTo(before);
  first.send(start("turn-replay-started", `gate:${gate}`));
  await until(
    () => first.messages.filter((m) => m.type === "turn.event").length === 3,
  );
  first.close();

  // Live turn with afterSeq: 0 must replay turn.started first, then buffered events.
  const second = connectTo(before);
  second.send({
    type: "turn.resume",
    turns: [{ turnId: "turn-replay-started", afterSeq: 0 }],
  });
  expect(second.messages[0]).toEqual({
    type: "turn.started",
    turnId: "turn-replay-started",
    threadId: "thread-1",
    senderUserId: "user-a",
  });
  expect(
    second.messages.map((m) =>
      m.type === "turn.event" ? `${m.type}:${m.seq}` : m.type,
    ),
  ).toEqual(["turn.started", "turn.event:1", "turn.event:2", "turn.event:3"]);
  second.close();

  // Live turn with afterSeq > 0 must NOT replay turn.started.
  const third = connectTo(before);
  third.send({
    type: "turn.resume",
    turns: [{ turnId: "turn-replay-started", afterSeq: 2 }],
  });
  expect(
    third.messages.map((m) =>
      m.type === "turn.event" ? `${m.type}:${m.seq}` : m.type,
    ),
  ).toEqual(["turn.event:3"]);
  third.close();

  // After a runner restart, afterSeq: 0 still replays turn.started from disk before events and turn.ended.
  await before.shutdown();
  runners = [];
  const after = makeRunner({ detachTimeoutMs: 5000 });
  const fourth = connectTo(after);
  fourth.send({
    type: "turn.resume",
    turns: [{ turnId: "turn-replay-started", afterSeq: 0 }],
  });
  expect(fourth.messages[0]).toEqual({
    type: "turn.started",
    turnId: "turn-replay-started",
    threadId: "thread-1",
    senderUserId: "user-a",
  });
  expect(
    fourth.messages.map((m) =>
      m.type === "turn.event" ? `${m.type}:${m.seq}` : m.type,
    ),
  ).toEqual([
    "turn.started",
    "turn.event:1",
    "turn.event:2",
    "turn.event:3",
    "turn.ended",
  ]);
  expect(fourth.ended("turn-replay-started")[0]?.outcome).toEqual({
    status: "failed",
    reason: RUNNER_RESTARTED_REASON,
  });
  fourth.send({ type: "turn.ack", turnId: "turn-replay-started" });
});

// The Claude Code argv of main before #1064, for a turn with each optional
// field that changes it. The harness must give the same argv.
const MAIN_ARGV = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--thinking-display",
  "summarized",
  "--settings",
  '{"apiKeyHelper":"/bin/false","enableAllProjectMcpServers":true}',
  '--mcp-config={"mcpServers":{"hd":{"type":"stdio","command":"/usr/local/bin/hd-mcp","args":[]},"notion":{"type":"stdio","command":"/usr/local/bin/hd-mcp","args":["--server","notion"]}}}',
  "--permission-mode",
  "bypassPermissions",
  "--model",
  "opus",
  "--effort",
  "high",
  "--resume",
  "session-abc",
];

test("a turn.start with no harness and one with harness claude-code run the Claude Code argv of main", async () => {
  const conn = connectTo(
    makeRunner({ extraArgs: ["--permission-mode", "bypassPermissions"] }),
  );
  const full: TurnStart = {
    ...start("turn-absent", "hello", "session-abc", "opus"),
    effort: "high",
    integrations: ["notion"],
  };
  conn.send(full);
  await until(() => conn.ended("turn-absent").length === 1);
  conn.send({ ...full, turnId: "turn-claude-code", harness: "claude-code" });
  await until(() => conn.ended("turn-claude-code").length === 1);
  const runs = claudeRuns();
  expect(runs.map((run) => run.args)).toEqual([MAIN_ARGV, MAIN_ARGV]);
  for (const run of runs) {
    expect(run.vars.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:1");
    expect(run.vars.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
  }
  expect(runs.map((run) => run.vars.HD_TURN_ID)).toEqual([
    "turn-absent",
    "turn-claude-code",
  ]);
  expect(conn.ended("turn-claude-code")[0]?.outcome).toEqual({
    status: "completed",
  });
});

test("a turn.start with a harness that the runner does not have fails at once and starts no process", async () => {
  const conn = connectTo(makeRunner());
  conn.send({ ...start("turn-opencode"), harness: "opencode" });
  await until(() => conn.ended("turn-opencode").length === 1);
  expect(conn.messages.map((m) => m.type)).toEqual([
    "turn.started",
    "turn.ended",
  ]);
  expect(conn.ended("turn-opencode")[0]?.outcome).toEqual({
    status: "failed",
    reason: "The agent runner cannot run the opencode harness.",
  });
  expect(claudeRuns()).toEqual([]);
  // A resent turn.start gets the same outcome and starts nothing.
  conn.send({ ...start("turn-opencode"), harness: "opencode" });
  expect(conn.ended("turn-opencode")).toHaveLength(2);
  expect(claudeRuns()).toEqual([]);
});

/** The lines that the fake Claude Code prints for `lines:<path>`. */
function linesTurn(name: string, lines: unknown[]): string {
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(
    path,
    lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
  );
  return `lines:${path}`;
}

/** The Claude Code events of the harness lines that match the contract. */
const contractEvents = (lines: string[]) =>
  lines.flatMap((line) => {
    try {
      const event = ClaudeCodeEventSchema.safeParse(JSON.parse(line));
      return event.success ? [event.data] : [];
    } catch {
      return [];
    }
  });

test("each turn.event has the events shape: fromClaudeCode() of one line, and a line with no event takes no seq (#1147)", async () => {
  const lines: string[] = [];
  const conn = connectTo(
    makeRunner({ onHarnessLine: (_turnId, line) => lines.push(line) }),
  );
  conn.send(start("turn-shape"));
  await until(() => conn.ended("turn-shape").length === 1);
  const turnEvents = conn.messages.filter(
    (m): m is RunnerTurnEvent => m.type === "turn.event",
  );
  for (const m of turnEvents) {
    const parsed = RunnerTurnEventSchema.safeParse(m);
    expect(parsed.success).toBe(true);
    expect("events" in m).toBe(true);
    expect("event" in m).toBe(false);
  }
  // The `system/status` line gives no event, so it sends no turn.event.
  const events = contractEvents(lines);
  expect(events.map((e) => e.type)).toEqual([
    "system",
    "system",
    "not-a-known-type",
    "assistant",
    "result",
  ]);
  expect(fromClaudeCode(events[1] as ClaudeCodeEvent)).toEqual([]);
  expect(turnEvents.map((m) => turnTranscript(m))).toEqual(
    events.map(fromClaudeCode).filter((list) => list.length > 0),
  );
  expect(turnEvents.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
});

test("a line with 2 events gives one turn.event with both (#1147)", async () => {
  const conn = connectTo(makeRunner());
  const user = {
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "one" },
        { type: "tool_result", tool_use_id: "toolu_2", content: "two" },
      ],
    },
    parent_tool_use_id: null,
    session_id: "s-1",
  };
  conn.send(start("turn-two", linesTurn("two", [user])));
  await until(() => conn.ended("turn-two").length === 1);
  const turnEvents = conn.messages.filter(
    (m): m is RunnerTurnEvent => m.type === "turn.event",
  );
  // init, unknown, assistant, the user line, result.
  expect(turnEvents.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
  const both = turnEvents[3] as RunnerTurnEvent;
  expect(turnTranscript(both)).toEqual(fromClaudeCode(user as ClaudeCodeEvent));
  expect(turnTranscript(both).map((e) => e.kind)).toEqual([
    "tool.result",
    "tool.result",
  ]);
  expect(conn.ended("turn-two")[0]).toMatchObject({
    outcome: { status: "completed" },
  });
});

test("a line with more than TRANSCRIPT_EVENTS_MAX events sends the first ones, and the log has the count and no text (#1147)", async () => {
  const claudeCode = claudeCodeHarness({
    claudePath: fakeClaude,
    cwd: dir,
    anthropicBaseUrl: "http://127.0.0.1:1",
    apiKeyHelper: "/bin/false",
  });
  const many = TRANSCRIPT_EVENTS_MAX + 6;
  const wide: typeof claudeCode = {
    ...claudeCode,
    translate(line, state) {
      const events = claudeCode.translate(line, state);
      const [first] = events;
      if (first?.kind !== "text") return events;
      return Array.from({ length: many }, (_, i) => ({
        ...first,
        partId: `${first.partId}.${i}`,
      }));
    },
  };
  const logs: string[] = [];
  const conn = connectTo(
    makeRunner({ harnesses: [wide], log: (m) => logs.push(m) }),
  );
  conn.send(start("turn-wide", "wide-text-not-in-log"));
  await until(() => conn.ended("turn-wide").length === 1);
  const text = conn.messages.find(
    (m): m is RunnerTurnEvent =>
      m.type === "turn.event" && turnTranscript(m)[0]?.kind === "text",
  ) as RunnerTurnEvent;
  expect(RunnerTurnEventSchema.safeParse(text).success).toBe(true);
  expect(
    turnTranscript(text).map((e) => (e as { partId: string }).partId),
  ).toEqual(
    Array.from({ length: TRANSCRIPT_EVENTS_MAX }, (_, i) => `msg_1.0.${i}`),
  );
  const overflow = logs.filter((m) => m.includes("events"));
  expect(overflow).toEqual([
    `turn turn-wide: a harness line gave ${many} events; the runner sends the first ${TRANSCRIPT_EVENTS_MAX}`,
  ]);
  expect(logs.join("\n")).not.toContain("wide-text-not-in-log");
  expect(conn.ended("turn-wide")[0]).toMatchObject({
    outcome: { status: "completed" },
  });
});

test("a secret across the 256 KiB tool-result cut is not in the event that the server stores (#1147)", async () => {
  // A test value only.
  const secret = "sk-test-not-real-0123456789abcdef";
  const secrets = [{ name: "TOKEN", value: secret }];
  const keep = 10;
  const user = {
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: `${"a".repeat(TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES - keep)}${secret} end`,
        },
      ],
    },
    parent_tool_use_id: null,
    session_id: "s-1",
  };
  const conn = connectTo(makeRunner());
  conn.send(start("turn-cut", linesTurn("cut", [user])));
  await until(() => conn.ended("turn-cut").length === 1);
  const sent = conn.messages.find(
    (m): m is RunnerTurnEvent =>
      m.type === "turn.event" && turnTranscript(m)[0]?.kind === "tool.result",
  ) as RunnerTurnEvent;
  expect("events" in sent).toBe(true);
  const events = turnTranscript(sent);
  // The runner cut the secret: its start is at the end of the output.
  const json = JSON.stringify(events);
  expect(json).toContain(`a${secret.slice(0, keep)}`);
  expect(json).not.toContain(secret);
  // The server path of the events shape (`masked()` in apps/server/src/turns.ts).
  const mask = new SecretMask(secrets, SERVER_MASK);
  const stored = new CutMask(secrets).events(events, mask);
  expect(stored.every((e) => TranscriptEventSchema.safeParse(e).success)).toBe(
    true,
  );
  expect(JSON.stringify(stored)).not.toContain(secret.slice(0, 4));
});

test("translate() of the claude-code harness gives fromClaudeCode() of each line", () => {
  const harness = claudeCodeHarness({
    claudePath: "claude",
    cwd: "/workspace/repo",
    anthropicBaseUrl: "http://127.0.0.1:1",
    apiKeyHelper: "/bin/false",
  });
  const logs: string[] = [];
  const state = harness.newState((line) => logs.push(line));
  const events = [
    { type: "system", subtype: "init", session_id: "s-1", model: "fake" },
    { type: "system", subtype: "status", status: "requesting" },
    { type: "not-a-known-type", detail: 1 },
    {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "one" },
          { type: "tool_result", tool_use_id: "toolu_2", content: "two" },
        ],
      },
      parent_tool_use_id: null,
      session_id: "s-1",
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: "s-1",
      result: "done",
      usage: { input_tokens: 3, output_tokens: 5 },
    },
  ].map((event) => ClaudeCodeEventSchema.parse(event));
  for (const event of events) {
    expect(harness.translate(JSON.stringify(event), state)).toEqual(
      fromClaudeCode(event),
    );
  }
  // 2 tool_result blocks give 2 events; system/status gives none.
  expect(harness.translate(JSON.stringify(events[3]), state)).toHaveLength(2);
  expect(harness.translate(JSON.stringify(events[1]), state)).toEqual([]);
  expect(harness.inputDone(state)).toBe(true);
  expect(harness.translate("not json", state)).toEqual([]);
  expect(harness.translate('"not an event"', state)).toEqual([]);
  expect(logs).toEqual([
    "Claude Code printed a line that is not JSON",
    "Claude Code printed an event that does not match the contract",
  ]);
});

test("the turn outcome is the one of main for a result success, a result error, and an exit with no result", async () => {
  const conn = connectTo(makeRunner());
  for (const [turnId, text] of [
    ["turn-ok", "fine"],
    ["turn-error", "error"],
    ["turn-crash", "crash"],
  ] as const) {
    conn.send(start(turnId, text));
    await until(() => conn.ended(turnId).length === 1);
  }
  expect(conn.ended("turn-ok")[0]?.outcome).toEqual({ status: "completed" });
  expect(conn.ended("turn-error")[0]?.outcome).toEqual({
    status: "failed",
    reason:
      "Claude Code ended the turn with an error (HTTP 401): API Error: 401 authentication_error",
  });
  expect(conn.ended("turn-crash")[0]?.outcome).toEqual({
    status: "failed",
    reason: "Claude Code exited before it finished the turn (exit code 3).",
  });
});

test("the claude-code harness keeps the session folder of its working directory", () => {
  const harness = claudeCodeHarness({
    claudePath: "claude",
    cwd: "/workspace/repo",
    anthropicBaseUrl: "http://127.0.0.1:1",
    apiKeyHelper: "/bin/false",
  });
  expect(harness.id).toBe("claude-code");
  expect(harness.capabilities).toEqual(CLAUDE_CODE_CAPABILITIES);
  expect(harness.sessionPaths("/home/husk")).toEqual([
    "/home/husk/.claude/projects/-workspace-repo",
  ]);
});
