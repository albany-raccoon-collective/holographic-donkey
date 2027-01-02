// The opencode harness (#1066) with a fake `opencode serve`
// (`test/fake-opencode.ts`) that loads the runner's real plugin: the
// server process, the turn token path, the events, the outcome, the stop,
// and the config.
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
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRunnerOutputLine,
  AgentRunnerOutputLineSchema,
  encodeLine,
  formatEnvFile,
  LineDecoder,
  type RunnerAccepts,
  type RunnerTurnEvent,
  type TranscriptEvent,
  type TurnEnded,
  type TurnStart,
  type TurnStop,
} from "@holographic-donkey/protocol";
import { claudeCodeHarness } from "./claude-code.ts";
import {
  OPENCODE_CAPABILITIES,
  OPENCODE_HANDOFF_AGENT,
  OPENCODE_PLACEHOLDER_KEY,
  type OpencodeHarnessOptions,
  opencodeHarness,
} from "./opencode.ts";
import {
  MCP_JSON_BAD_FILE_NOTICE,
  mcpJsonSkipNotice,
} from "./opencode-mcp-json.ts";
import { AgentRunner, type AgentRunnerOptions } from "./runner.ts";

setDefaultTimeout(20_000);

const fakeOpencode = join(import.meta.dir, "test", "fake-opencode.ts");
chmodSync(fakeOpencode, 0o755);

// The relay gives each turn its own token, as `apiKeyHelper` does.
const tokenOf = (turnId: string) =>
  `hdt_test-token-not-real-${turnId.padEnd(24, "0")}`;

let dir: string;
let cleanup: (() => unknown)[];
let model: { url: string; keys: { sessionID: string; key: string | null }[] };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-opencode-"));
  mkdirSync(join(dir, "repo"));
  mkdirSync(join(dir, "plugins"));
  cleanup = [];
  const keys: { sessionID: string; key: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { sessionID: string };
      keys.push({
        sessionID: body.sessionID,
        key: req.headers.get("x-api-key"),
      });
      return Response.json({});
    },
  });
  cleanup.push(() => server.stop(true));
  model = { url: `http://127.0.0.1:${server.port}/model`, keys };
  const helper = join(dir, "api-key-helper.sh");
  writeFileSync(
    helper,
    `#!/bin/sh\necho "$HD_TURN_ID" >> "${dir}/helper-turns"\nprintf 'hdt_test-token-not-real-%s' "$HD_TURN_ID"\nn=$((24 - \${#HD_TURN_ID})); while [ $n -gt 0 ]; do printf 0; n=$((n - 1)); done\necho\n`,
  );
  chmodSync(helper, 0o755);
});

afterEach(async () => {
  for (const step of cleanup) await step();
  rmSync(dir, { recursive: true, force: true });
});

function makeRunner(
  options: Partial<AgentRunnerOptions> = {},
  opencode: Partial<OpencodeHarnessOptions> = {},
) {
  const diagnostics: string[] = [];
  const anthropicBaseUrl = model.url;
  const cwd = join(dir, "repo");
  const runner = new AgentRunner({
    stateDir: join(dir, "state"),
    claudePath: "/bin/false",
    cwd,
    anthropicBaseUrl,
    apiKeyHelper: join(dir, "api-key-helper.sh"),
    killGraceMs: 500,
    env: {
      PATH: process.env.PATH,
      HOME: join(dir, "repo"),
      FAKE_OPENCODE_LOG: join(dir, "opencode.jsonl"),
      ANTHROPIC_API_KEY: "must-not-reach-opencode",
      HD_TURN_ID: "runner-own-turn-id",
      OPENCODE_CONFIG: "/must/not/load",
    },
    harnesses: [
      claudeCodeHarness({
        claudePath: "/bin/false",
        cwd,
        anthropicBaseUrl,
        apiKeyHelper: "helper",
      }),
      opencodeHarness({
        opencodePath: fakeOpencode,
        cwd,
        anthropicBaseUrl,
        pluginParentDir: join(dir, "plugins"),
        modelsPath: "/dev/null",
        ...opencode,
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
    events: (turnId: string) =>
      messages.filter(
        (m): m is RunnerTurnEvent =>
          m.type === "turn.event" && m.turnId === turnId,
      ),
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
  harness: "opencode",
  ...extra,
});

interface LogEntry {
  type: string;
  pid?: number;
  args?: string[];
  envNames?: string[];
  vars?: Record<string, string>;
  config?: Record<string, unknown>;
  method?: string;
  path?: string;
  body?: Record<string, unknown>;
  sessionID?: string;
  env?: Record<string, string>;
  stdout?: string;
  stderr?: string;
  toolArgs?: unknown;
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
const starts = () => opencodeLog().filter((e) => e.type === "start");
const requests = (path: string) =>
  opencodeLog().filter((e) => e.type === "request" && e.path?.endsWith(path));

const flat = (events: RunnerTurnEvent[]): TranscriptEvent[] =>
  events.flatMap((e) => ("events" in e ? e.events : []));

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("runner.accepts lists opencode with its capabilities", () => {
  const r = makeRunner();
  r.send({ type: "runner.hello" });
  const accepts = r.messages.find(
    (m): m is RunnerAccepts => m.type === "runner.accepts",
  );
  expect(accepts?.harnesses?.find((h) => h.id === "opencode")).toEqual({
    id: "opencode",
    capabilities: {
      subscriptionCredential: false,
      nativeMcp: true,
      projectMcpJson: true,
      worktreeSubagents: false,
      textDeltas: true,
      efforts: ["high", "xhigh", "max"],
    },
  });
  expect(OPENCODE_CAPABILITIES.efforts).toEqual(["high", "xhigh", "max"]);
  // No turn came yet, so no server runs.
  expect(starts()).toEqual([]);
});

test("a turn streams its events, one turn.event for each server event, and ends completed on idle", async () => {
  const r = makeRunner();
  r.send(start("turn-1"));
  expect((await r.until("turn-1")).outcome).toEqual({ status: "completed" });
  const events = r.events("turn-1");
  expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
  const all = flat(events);
  const session = all[0];
  expect(session).toMatchObject({
    kind: "session",
    harness: "opencode",
    harnessVersion: "1.19.6",
    model: "anthropic/claude-opus-5-5",
  });
  const sessionId = (session as { sessionId: string }).sessionId;
  expect(sessionId).toMatch(/^ses_fake/);
  expect(all.map((e) => e.kind)).toEqual([
    "session",
    "prompt",
    "part.delta",
    "thinking",
    "part.delta",
    "part.delta",
    "text",
    "step",
    "part.delta",
    "thinking",
    "part.delta",
    "part.delta",
    "text",
    "step",
    "result",
  ]);
  expect(all.find((e) => e.kind === "prompt")).toMatchObject({ text: "hello" });
  expect(all.filter((e) => e.kind === "part.delta").slice(1, 3)).toEqual([
    expect.objectContaining({ part: "text", text: "fir" }),
    expect.objectContaining({ part: "text", text: "st" }),
  ]);
  expect(all.at(-1)).toEqual({
    kind: "result",
    parentCallId: null,
    isError: false,
    text: "FAKE-OK",
    usage: { input: 6, output: 10, cacheRead: 14, cacheWrite: 0, reasoning: 0 },
  });
  // No .mcp.json in this repo, so no notice.
  expect(all.some((e) => e.kind === "notice")).toBe(false);

  // The next turn of the thread resumes the session on the same server.
  r.send(start("turn-2", { resumeSessionId: sessionId }));
  expect((await r.until("turn-2")).outcome).toEqual({ status: "completed" });
  expect(flat(r.events("turn-2"))[0]).toMatchObject({
    kind: "session",
    sessionId,
  });
  expect(requests("/session").filter((q) => q.method === "POST")).toHaveLength(
    1,
  );
  expect(starts()).toHaveLength(1);
});

test("the server runs as one process with no credential, no turn IDs, and a config for the model proxy", async () => {
  const r = makeRunner();
  r.send(start("turn-1"));
  await r.until("turn-1");
  const [run] = starts();
  expect(run?.args).toEqual([
    "serve",
    "--hostname",
    "127.0.0.1",
    "--port",
    expect.stringMatching(/^\d+$/),
  ]);
  expect(run?.envNames).not.toContain("ANTHROPIC_API_KEY");
  expect(run?.envNames).not.toContain("HD_TURN_ID");
  expect(run?.envNames).not.toContain("HD_THREAD_ID");
  expect(run?.envNames).not.toContain("OPENCODE_CONFIG");
  expect(run?.vars?.OPENCODE_DISABLE_AUTOUPDATE).toBe("1");
  expect(run?.vars?.OPENCODE_DISABLE_MODELS_FETCH).toBe("1");
  expect(run?.vars?.OPENCODE_MODELS_PATH).toBe("/dev/null");
  expect(run?.vars?.OPENCODE_SERVER_PASSWORD).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const config = run?.config as Record<string, unknown>;
  expect(config.permission).toBe("allow");
  expect(config.agent).toEqual({
    title: { disable: true },
    [OPENCODE_HANDOFF_AGENT]: {
      description: "The HD handoff summary. It has no tools.",
      mode: "primary",
      hidden: true,
      permission: { "*": "deny" },
    },
  });
  expect(config.enabled_providers).toEqual(["anthropic"]);
  expect(config.provider).toEqual({
    anthropic: {
      options: { baseURL: `${model.url}/v1`, apiKey: OPENCODE_PLACEHOLDER_KEY },
    },
  });
  expect(config.mcp).toEqual({
    hd: { type: "local", command: ["/usr/local/bin/hd-mcp"], enabled: true },
  });
  // The plugin is in a folder of the runner's user, which husk can read but not change.
  const plugin = (config.plugin as string[])[0] as string;
  expect(plugin).toStartWith(`file://${join(dir, "plugins")}/hd-opencode-`);
  const pluginPath = plugin.slice("file://".length);
  expect(statSync(pluginPath).mode & 0o777).toBe(0o644);
  expect(statSync(join(pluginPath, "..")).mode & 0o777).toBe(0o755);
  // Each request to the server has its Basic auth.
  expect(requests("/prompt_async")).toHaveLength(1);
});

test("two turns of two senders send their own turn tokens to the model proxy, and the token is in no argv, file, log, or event", async () => {
  const r = makeRunner();
  r.send(start("turn-a", { senderUserId: "user-a", text: "hang" }));
  r.send(
    start("turn-b", {
      senderUserId: "user-b",
      threadId: "thread-b",
      text: "tool",
    }),
  );
  await r.until("turn-b");
  await waitFor(() => model.keys.length >= 2);
  r.send({
    type: "turn.stop",
    turnId: "turn-a",
    outcome: { status: "cancelled" },
  } as TurnStop);
  await r.until("turn-a");
  const sessionOf = (turnId: string) =>
    (flat(r.events(turnId))[0] as { sessionId: string }).sessionId;
  expect(model.keys).toEqual(
    expect.arrayContaining([
      { sessionID: sessionOf("turn-a"), key: tokenOf("turn-a") },
      { sessionID: sessionOf("turn-b"), key: tokenOf("turn-b") },
    ]),
  );
  expect(model.keys).toHaveLength(2);
  // One server for both turns.
  expect(starts()).toHaveLength(1);
  // The relay was asked for each turn's own token.
  expect(
    readFileSync(join(dir, "helper-turns"), "utf8")
      .split("\n")
      .filter(Boolean)
      .sort(),
  ).toEqual(["turn-a", "turn-b"]);
  // Each shell command of a turn gets that turn's IDs, and no server password.
  const shells = opencodeLog().filter((e) => e.type === "shell.env");
  expect(shells.find((e) => e.sessionID === sessionOf("turn-b"))?.env).toEqual({
    OPENCODE_SERVER_PASSWORD: "",
    HD_TURN_ID: "turn-b",
    HD_THREAD_ID: "thread-b",
  });
  for (const turnId of ["turn-a", "turn-b"]) {
    const token = tokenOf(turnId);
    expect(JSON.stringify(starts())).not.toContain(token);
    expect(r.diagnostics.join("\n")).not.toContain(token);
    expect(JSON.stringify(r.messages)).not.toContain(token);
    for (const name of readdirSync(dir, { recursive: true }) as string[]) {
      const path = join(dir, name);
      if (!statSync(path).isFile()) continue;
      expect(readFileSync(path, "utf8")).not.toContain(token);
    }
  }
});

test("a subagent gets the token of its parent's turn, and a session with no running turn keeps the placeholder key", async () => {
  const r = makeRunner();
  r.send(start("turn-1"));
  await r.until("turn-1");
  const sessionId = (flat(r.events("turn-1"))[0] as { sessionId: string })
    .sessionId;
  // The turn ended, so the plugin forgot its token.
  const run = starts()[0];
  const port = run?.args?.[(run.args?.indexOf("--port") ?? 0) + 1];
  const password = run?.vars?.OPENCODE_SERVER_PASSWORD;
  await waitFor(() => r.runner.runningTurnIds.length === 0);
  const headers = await fetch(
    `http://127.0.0.1:${port}/test/chat-headers?session=${sessionId}`,
    { headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` } },
  ).then((res) => res.json());
  expect(headers).toEqual({ "x-api-key": OPENCODE_PLACEHOLDER_KEY });
  // A task subagent of a later turn finds the token of its parent session.
  r.send(start("turn-2", { resumeSessionId: sessionId, text: "task" }));
  expect((await r.until("turn-2")).outcome).toEqual({ status: "completed" });
  const childKeys = model.keys.filter((k) => k.sessionID !== sessionId);
  expect(childKeys).toEqual([
    { sessionID: expect.any(String), key: tokenOf("turn-2") },
  ]);
  expect(
    model.keys.filter((k) => k.sessionID === sessionId).map((k) => k.key),
  ).toEqual([tokenOf("turn-1"), tokenOf("turn-2")]);
  expect(model.keys.map((k) => k.key)).not.toContain(OPENCODE_PLACEHOLDER_KEY);
});

test("tool calls, results, and a subagent's events map to transcript events", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { text: "tool task" }));
  expect((await r.until("turn-1")).outcome).toEqual({ status: "completed" });
  const all = flat(r.events("turn-1"));
  const calls = all.filter((e) => e.kind === "tool.call");
  expect(calls).toEqual([
    expect.objectContaining({
      name: "bash",
      toolKind: "shell",
      input: { command: "echo hi" },
      parentCallId: null,
    }),
    expect.objectContaining({
      name: "task",
      toolKind: "task",
      parentCallId: null,
    }),
  ]);
  const [bash, task] = calls as { callId: string }[];
  expect(all).toContainEqual({
    kind: "tool.result",
    parentCallId: null,
    callId: bash?.callId as string,
    output: "hi\n",
    isError: false,
  });
  // The subagent's text has the task call as its parent.
  expect(all).toContainEqual(
    expect.objectContaining({
      kind: "text",
      text: "child text",
      parentCallId: task?.callId,
    }),
  );
  expect(all.filter((e) => e.kind === "result")).toHaveLength(1);
});

test("the model alias, the effort, and the integrations go into the prompt", async () => {
  const r = makeRunner();
  r.send(
    start("turn-1", {
      model: "haiku",
      effort: "xhigh",
      integrations: ["notion"],
    }),
  );
  await r.until("turn-1");
  r.send(start("turn-2", { model: null, effort: "medium" }));
  await r.until("turn-2");
  r.send(start("turn-3", { model: "sonnet", effort: "high" }));
  await r.until("turn-3");
  const prompts = requests("/prompt_async").map((q) => q.body);
  expect(prompts[0]).toEqual({
    model: { providerID: "anthropic", modelID: "claude-haiku-5-5" },
    variant: "max",
    tools: { question: false, "amp_*": false, "discord_*": false },
    parts: [{ type: "text", text: "hello" }],
  });
  expect(prompts[1]).toEqual({
    model: { providerID: "anthropic", modelID: "claude-sonnet-5-5" },
    tools: {
      question: false,
      "amp_*": false,
      "notion_*": false,
      "discord_*": false,
    },
    parts: [{ type: "text", text: "hello" }],
  });
  expect(prompts[2]).toMatchObject({
    model: { modelID: "claude-sonnet-5-5" },
    variant: "high",
  });
  // The integration's MCP server is added once, as a local hd-mcp server.
  expect(requests("/mcp").map((q) => q.body)).toEqual([
    {
      name: "notion",
      config: {
        type: "local",
        command: ["/usr/local/bin/hd-mcp", "--server", "notion"],
        enabled: true,
      },
    },
  ]);
});

test("an API error fails the turn from the session state, with no response headers in the events", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { text: "error" }));
  expect((await r.until("turn-1")).outcome).toEqual({
    status: "failed",
    reason: "opencode ended the turn with an error (HTTP 401): boom",
  });
  expect(flat(r.events("turn-1")).at(-1)).toEqual({
    kind: "result",
    parentCallId: null,
    isError: true,
    errorKind: "authentication_error",
    httpStatus: 401,
    detail: "APIError: boom",
  });
  expect(JSON.stringify(r.messages)).not.toContain("header-not-in-events");
});

test("turn.stop aborts the session, and the server keeps running", async () => {
  // A long grace keeps the kill path out of this test, also under load.
  const r = makeRunner({ killGraceMs: 30_000 });
  r.send(start("turn-1", { text: "hang" }));
  await waitFor(() => model.keys.length === 1);
  r.send({
    type: "turn.stop",
    turnId: "turn-1",
    outcome: { status: "cancelled" },
  } as TurnStop);
  expect((await r.until("turn-1")).outcome).toEqual({ status: "cancelled" });
  await waitFor(() => requests("/abort").length === 1);
  const pid = r.runner.serverPid("opencode") as number;
  await Bun.sleep(800);
  expect(alive(pid)).toBe(true);
  expect(r.runner.runningTurnIds).toEqual([]);
});

test("turn.stop kills the server when the session does not stop in the grace time, and the next turn starts a new server", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { text: "stubborn" }));
  r.send(start("turn-2", { text: "hang", threadId: "thread-2" }));
  await waitFor(() => model.keys.length === 2);
  const pid = r.runner.serverPid("opencode") as number;
  r.send({
    type: "turn.stop",
    turnId: "turn-1",
    outcome: { status: "cancelled" },
  } as TurnStop);
  expect((await r.until("turn-1")).outcome).toEqual({ status: "cancelled" });
  // The other turn on the server fails when the server is killed.
  expect((await r.until("turn-2", 5000)).outcome).toEqual({
    status: "failed",
    reason: "opencode exited while the turn ran (signal SIGTERM).",
  });
  await waitFor(() => !alive(pid));
  r.send(start("turn-3"));
  expect((await r.until("turn-3")).outcome).toEqual({ status: "completed" });
  expect(starts()).toHaveLength(2);
});

test("a turn fails with a reason when the server dies, and the next turn starts it again", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { text: "crash" }));
  expect((await r.until("turn-1")).outcome).toEqual({
    status: "failed",
    reason: "opencode exited while the turn ran (exit code 3).",
  });
  r.send(start("turn-2"));
  expect((await r.until("turn-2")).outcome).toEqual({ status: "completed" });
  expect(starts()).toHaveLength(2);
});

test("a lost event stream stops the server and fails its turns", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { text: "dropstream" }));
  expect((await r.until("turn-1")).outcome).toMatchObject({ status: "failed" });
  expect(r.diagnostics.join("\n")).toContain("the opencode event stream ended");
});

test("a resume of a session that opencode does not have fails the turn", async () => {
  const r = makeRunner();
  r.send(start("turn-1", { resumeSessionId: "ses_gone" }));
  expect((await r.until("turn-1")).outcome).toEqual({
    status: "failed",
    reason: "opencode has no session to resume for this thread.",
  });
});

const writeMcpJson = (servers: unknown) =>
  writeFileSync(
    join(dir, "repo", ".mcp.json"),
    JSON.stringify({ mcpServers: servers }),
  );
const notices = (events: RunnerTurnEvent[]) =>
  flat(events).filter((e) => e.kind === "notice");
const sessionOfTurn = (r: ReturnType<typeof makeRunner>, turnId: string) =>
  (flat(r.events(turnId))[0] as { sessionId: string }).sessionId;

test("the stdio, http, and sse servers of .mcp.json each get one POST /mcp with the mapped config, and the next turn adds none again", async () => {
  writeMcpJson({
    local: { command: "node", args: ["server.js", "--x"], env: { A: "1" } },
    plain: { type: "stdio", command: "probe" },
    web: { type: "http", url: "https://mcp.example/http", headers: { H: "v" } },
    old: { type: "sse", url: "https://mcp.example/sse" },
  });
  const r = makeRunner();
  r.send(start("turn-1", { integrations: ["notion"] }));
  expect((await r.until("turn-1")).outcome.status).toBe("completed");
  expect(requests("/mcp").map((q) => q.body)).toEqual([
    {
      name: "notion",
      config: {
        type: "local",
        command: ["/usr/local/bin/hd-mcp", "--server", "notion"],
        enabled: true,
      },
    },
    {
      name: "local",
      config: {
        type: "local",
        command: ["node", "server.js", "--x"],
        environment: { A: "1", OPENCODE_SERVER_PASSWORD: "" },
        enabled: true,
      },
    },
    {
      name: "plain",
      config: {
        type: "local",
        command: ["probe"],
        environment: { OPENCODE_SERVER_PASSWORD: "" },
        enabled: true,
      },
    },
    {
      name: "web",
      config: {
        type: "remote",
        url: "https://mcp.example/http",
        headers: { H: "v" },
        oauth: false,
        enabled: true,
      },
    },
    {
      name: "old",
      config: {
        type: "remote",
        url: "https://mcp.example/sse",
        headers: {},
        oauth: false,
        enabled: true,
      },
    },
  ]);
  expect(notices(r.events("turn-1"))).toEqual([]);
  // A changed entry with the same name waits for a new server.
  writeMcpJson({
    local: { command: "other" },
    web: { type: "http", url: "https://mcp.example/changed" },
    later: { command: "later" },
  });
  r.send(start("turn-2", { resumeSessionId: sessionOfTurn(r, "turn-1") }));
  expect((await r.until("turn-2")).outcome.status).toBe("completed");
  expect(requests("/mcp").map((q) => q.body?.name)).toEqual([
    "notion",
    "local",
    "plain",
    "web",
    "old",
    "later",
  ]);
  // A new thread on the same server adds none again either.
  r.send(start("turn-3"));
  expect((await r.until("turn-3")).outcome.status).toBe("completed");
  expect(requests("/mcp")).toHaveLength(6);
});

test("${VAR} and ${VAR:-default} expand from the server's environment and the env file, and no value reaches a log, an event, or a file of the runner", async () => {
  const envFile = join(dir, "husk.env");
  writeFileSync(
    envFile,
    formatEnvFile([{ name: "PROJECT_SECRET", value: "s3cret-not-real-file" }]),
  );
  writeMcpJson({
    tools: {
      command: "${TOOL_BIN:-/opt/tool}",
      args: ["--token=${PROJECT_SECRET}", "${NOT_SET}|${RUNNER_VALUE}"],
      env: { KEY: "${PROJECT_SECRET}", PW: "${OPENCODE_SERVER_PASSWORD}" },
    },
    api: {
      type: "http",
      url: "https://mcp.example/x?key=${PROJECT_SECRET}",
      headers: { Authorization: "Bearer ${RUNNER_VALUE}" },
    },
  });
  const r = makeRunner({
    envFile,
    env: {
      PATH: process.env.PATH,
      HOME: join(dir, "repo"),
      FAKE_OPENCODE_LOG: join(dir, "opencode.jsonl"),
      RUNNER_VALUE: "runner-value-not-real",
      ANTHROPIC_API_KEY: "must-not-expand",
    },
  });
  r.send(start("turn-1"));
  expect((await r.until("turn-1")).outcome.status).toBe("completed");
  const bodies = requests("/mcp").map((q) => q.body);
  expect(bodies).toEqual([
    {
      name: "tools",
      config: {
        type: "local",
        command: [
          "/opt/tool",
          "--token=s3cret-not-real-file",
          "|runner-value-not-real",
        ],
        environment: {
          KEY: "s3cret-not-real-file",
          PW: "",
          OPENCODE_SERVER_PASSWORD: "",
        },
        enabled: true,
      },
    },
    {
      name: "api",
      config: {
        type: "remote",
        url: "https://mcp.example/x?key=s3cret-not-real-file",
        headers: { Authorization: "Bearer runner-value-not-real" },
        oauth: false,
        enabled: true,
      },
    },
  ]);
  expect(JSON.stringify(bodies)).not.toContain("must-not-expand");
  const runnerFiles = (
    readdirSync(join(dir, "state"), { recursive: true }) as string[]
  )
    .map((name) => join(dir, "state", name))
    .filter((path) => statSync(path).isFile())
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  for (const value of ["s3cret-not-real-file", "runner-value-not-real"]) {
    expect(r.diagnostics.join("\n")).not.toContain(value);
    expect(JSON.stringify(r.messages)).not.toContain(value);
    expect(runnerFiles).not.toContain(value);
  }
});

test("the names hd, notion, hd_x, and amp_y are skipped with a notice, and hdx is added", async () => {
  writeMcpJson({
    hd: { command: "a" },
    notion: { command: "b" },
    hd_x: { command: "c" },
    amp_y: { command: "d" },
    "HD x": { command: "e" },
    hdx: { command: "f" },
  });
  const r = makeRunner();
  r.send(start("turn-1"));
  expect((await r.until("turn-1")).outcome.status).toBe("completed");
  expect(requests("/mcp").map((q) => q.body?.name)).toEqual(["hdx"]);
  const reason = "the name is kept for the HD servers";
  expect(notices(r.events("turn-1"))).toEqual(
    ["hd", "notion", "hd_x", "amp_y", "HD x"].map((name) => ({
      kind: "notice",
      parentCallId: null,
      text: mcpJsonSkipNotice(name, reason),
    })),
  );
});

test("a bad kind and a failing POST /mcp each give a notice on the first turn only, and the turns complete", async () => {
  writeMcpJson({
    ws: { type: "ws", url: "wss://mcp.example" },
    nothing: { env: { A: "${RUNNER_VALUE}" } },
    failsHere: { command: "x", env: { K: "value-not-in-notice" } },
    good: { command: "y" },
  });
  const r = makeRunner();
  r.send(start("turn-1"));
  expect((await r.until("turn-1")).outcome.status).toBe("completed");
  expect(requests("/mcp").map((q) => q.body?.name)).toEqual([
    "failsHere",
    "good",
  ]);
  expect(notices(r.events("turn-1")).map((e) => e.text)).toEqual([
    mcpJsonSkipNotice("ws", "its type is not stdio, http, or sse"),
    mcpJsonSkipNotice("nothing", "a stdio server needs a command"),
    mcpJsonSkipNotice("failsHere", "opencode did not add it (HTTP 500)"),
  ]);
  expect(JSON.stringify(r.messages)).not.toContain("value-not-in-notice");
  expect(r.diagnostics.join("\n")).not.toContain("value-not-in-notice");
  // A later turn of the session tries the failed server again, with no notice.
  r.send(start("turn-2", { resumeSessionId: sessionOfTurn(r, "turn-1") }));
  expect((await r.until("turn-2")).outcome.status).toBe("completed");
  expect(requests("/mcp").map((q) => q.body?.name)).toEqual([
    "failsHere",
    "good",
    "failsHere",
  ]);
  expect(notices(r.events("turn-2"))).toEqual([]);
});

test("a .mcp.json that is not valid JSON, or has no mcpServers object, gives one notice and adds no server", async () => {
  for (const [i, text] of ["{not json", "{}", '{"mcpServers":[]}'].entries()) {
    writeFileSync(join(dir, "repo", ".mcp.json"), text);
    const r = makeRunner();
    const turnId = `turn-${i}`;
    r.send(start(turnId));
    expect((await r.until(turnId)).outcome.status).toBe("completed");
    expect(notices(r.events(turnId))).toEqual([
      { kind: "notice", parentCallId: null, text: MCP_JSON_BAD_FILE_NOTICE },
    ]);
    await r.runner.shutdown();
  }
  expect(requests("/mcp")).toEqual([]);
});

test("a .mcp.json that is a symbolic link gives the bad-file notice, and the runner does not read it", async () => {
  const target = join(dir, "private.json");
  writeFileSync(
    target,
    JSON.stringify({ mcpServers: { x: { command: "x" } } }),
  );
  symlinkSync(target, join(dir, "repo", ".mcp.json"));
  const r = makeRunner();
  r.send(start("turn-1"));
  expect((await r.until("turn-1")).outcome.status).toBe("completed");
  expect(requests("/mcp")).toEqual([]);
  expect(notices(r.events("turn-1"))).toEqual([
    { kind: "notice", parentCallId: null, text: MCP_JSON_BAD_FILE_NOTICE },
  ]);
});

test("the env file entries reach the shell commands of the turn, not the server", async () => {
  const envFile = join(dir, "husk.env");
  writeFileSync(
    envFile,
    formatEnvFile([{ name: "PROJECT_SECRET", value: "s3cret-not-real" }]),
  );
  const r = makeRunner({ envFile });
  r.send(start("turn-1"));
  await r.until("turn-1");
  expect(starts()[0]?.envNames).not.toContain("PROJECT_SECRET");
  expect(opencodeLog().find((e) => e.type === "shell.env")?.env).toMatchObject({
    PROJECT_SECRET: "s3cret-not-real",
    HD_TURN_ID: "turn-1",
  });
});

test("a turn whose token the relay does not give fails, and no prompt goes to opencode", async () => {
  writeFileSync(join(dir, "api-key-helper.sh"), "#!/bin/sh\nexit 1\n");
  const r = makeRunner();
  r.send(start("turn-1"));
  expect((await r.until("turn-1")).outcome).toEqual({
    status: "failed",
    reason:
      "The agent runner could not get the turn token: apiKeyHelper failed (exit code 1).",
  });
  expect(requests("/prompt_async")).toEqual([]);
});

test("a seed turn of opencode reads the transcript before the server starts, and fails if it cannot (#1089)", async () => {
  // No control plane listens on port 1.
  const r = makeRunner({ controlPlaneUrl: "http://127.0.0.1:1" });
  r.send(
    start("turn-1", {
      seed: { fromHarness: "claude-code", transcriptRef: "ref" },
    }),
  );
  const { outcome } = await r.until("turn-1");
  expect(outcome.status).toBe("failed");
  // opencode can rebuild a session now: the seed got to the transcript.
  expect(JSON.stringify(outcome)).not.toContain("cannot rebuild a session");
  expect(JSON.stringify(outcome)).toContain(
    "could not rebuild the session from the thread's transcript",
  );
  expect(starts()).toEqual([]);
});

test("shutdown stops the server", async () => {
  const r = makeRunner();
  r.send(start("turn-1"));
  await r.until("turn-1");
  const pid = r.runner.serverPid("opencode") as number;
  expect(alive(pid)).toBe(true);
  await r.runner.shutdown();
  await waitFor(() => !alive(pid));
});

test("two turns at the same time each name their own turn in each MCP call, also from a subagent, and _hdTurnId never reaches the relay", async () => {
  // A fake relay on a Unix socket records each body with its turn header.
  const socket = join(dir, "relay.sock");
  const relayed: { turn: string | null; body: string }[] = [];
  const relay = Bun.serve({
    unix: socket,
    async fetch(req) {
      const body = await req.text();
      relayed.push({ turn: req.headers.get("x-hd-turn-id"), body });
      const message = JSON.parse(body) as { id: number };
      return Response.json({
        ok: true,
        answer: { jsonrpc: "2.0", id: message.id, result: { content: [] } },
      });
    },
  });
  cleanup.push(() => relay.stop(true));
  // The real hd-mcp of the husk, with no HD_TURN_ID, as opencode runs it.
  const hdMcp = join(dir, "hd-mcp");
  writeFileSync(
    hdMcp,
    `#!/bin/sh\nexec node ${JSON.stringify(join(import.meta.dir, "..", "..", "..", "husk", "hd-mcp.mjs"))} "$@"\n`,
  );
  chmodSync(hdMcp, 0o755);
  const r = makeRunner({}, { hdMcp, env: { HD_RELAY_SOCKET: socket } });
  r.send(start("turn-a", { text: "mcp hang", integrations: ["notion"] }));
  r.send(start("turn-b", { text: "mcp hang" }));
  const calls = () => opencodeLog().filter((e) => e.type === "mcp.call");
  // turn-a calls hd and notion, turn-b calls hd and, on the same server, notion.
  // Each turn logs its bash args after its MCP calls.
  const bashArgs = () => opencodeLog().filter((e) => e.type === "tool.args");
  await waitFor(() => calls().length >= 4 && bashArgs().length >= 2, 10_000);
  const sessionOf = (turnId: string) =>
    (flat(r.events(turnId))[0] as { sessionId: string }).sessionId;
  for (const call of calls()) {
    expect(call.stderr).toBe("");
    expect(JSON.parse(call.stdout ?? "")).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [] },
    });
  }
  const sent = relayed.map(({ turn, body }) => {
    const message = JSON.parse(body) as {
      server?: string;
      params: { arguments: { session: string } };
    };
    return {
      turn,
      server: message.server ?? "hd",
      arguments: message.params.arguments,
    };
  });
  const expected = (turnId: string) =>
    ["hd", "notion"].map((server) => ({
      turn: turnId,
      server,
      arguments: { session: sessionOf(turnId) },
    }));
  expect(sent).toHaveLength(4);
  expect(sent).toEqual(
    expect.arrayContaining([...expected("turn-a"), ...expected("turn-b")]),
  );
  for (const { body } of relayed) expect(body).not.toContain("_hdTurnId");
  // A tool that is not of an MCP server of HD gets no turn argument.
  expect(bashArgs().map((e) => e.toolArgs)).toEqual([
    { command: "true" },
    { command: "true" },
  ]);
  for (const turnId of ["turn-a", "turn-b"]) {
    r.send({
      type: "turn.stop",
      turnId,
      outcome: { status: "cancelled" },
    } as TurnStop);
    await r.until(turnId);
  }
  // With no running turn, the model's _hdTurnId is removed from an MCP tool
  // call, and the call names no turn. Another tool keeps its args.
  await waitFor(() => r.runner.runningTurnIds.length === 0);
  const run = starts()[0];
  const port = run?.args?.[(run.args?.indexOf("--port") ?? 0) + 1];
  const password = run?.vars?.OPENCODE_SERVER_PASSWORD;
  const toolArgs = (tool: string) =>
    fetch(
      `http://127.0.0.1:${port}/test/tool-args?session=${sessionOf("turn-a")}&tool=${tool}`,
      { headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` } },
    ).then((res) => res.json() as Promise<Record<string, unknown>>);
  // The plugin reads the runner's end line some time after the turn ended.
  const deadline = Date.now() + 5000;
  let args = await toolArgs("hd_probe");
  while ("_hdTurnId" in args && Date.now() < deadline) {
    await Bun.sleep(10);
    args = await toolArgs("hd_probe");
  }
  expect(args).toEqual({ q: 1 });
  expect(await toolArgs("bash")).toEqual({ q: 1, _hdTurnId: "from-model" });
  // A subagent of a later turn names the turn of its parent session.
  relayed.length = 0;
  r.send(
    start("turn-c", { resumeSessionId: sessionOf("turn-b"), text: "mcp task" }),
  );
  expect((await r.until("turn-c")).outcome).toEqual({ status: "completed" });
  expect(relayed.map((e) => e.turn)).toEqual([
    "turn-c",
    "turn-c",
    "turn-c",
    "turn-c",
  ]);
  // Two calls of the parent session, and two of the subagent's session.
  const sessions = relayed.map(
    (e) =>
      (JSON.parse(e.body) as { params: { arguments: { session: string } } })
        .params.arguments.session,
  );
  expect(sessions.filter((id) => id === sessionOf("turn-b"))).toHaveLength(2);
  expect(new Set(sessions).size).toBe(2);
  for (const { body } of relayed) expect(body).not.toContain("_hdTurnId");
});
