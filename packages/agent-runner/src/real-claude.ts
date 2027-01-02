// The opt-in test with real Claude Code: `bun run test:claude` in this package.
// It runs the agent runner, `husk/api-key-helper.sh`, and the model proxy on
// this machine, with real Claude Code 2.1.337 and a real Anthropic credential
// from HD_TEST_CLAUDE_OAUTH_TOKEN (a Claude subscription OAuth token). Without
// the variable it prints "skipped" and exits 0. The test plays the control
// plane and the host agent's token relay. It never prints the credential, and
// Claude Code never gets it: only the model proxy reads it.
//
// Set HD_CLAUDE_PATH to the claude executable if it is not on PATH, and
// HD_TEST_CLAUDE_MODEL to change the model (opus, sonnet, or haiku; default:
// haiku). Each turn.start carries the model, as the control plane sends it.
// Turns 1 and 2 carry an effort and turn 3 none; the test checks the effort
// in each model request, with CLAUDE_CODE_EFFORT_LEVEL=max in the runner's
// environment, which the runner must remove. A turn that makes the model think
// checks that a thinking block has text, from the hidden flag
// --thinking-display (#562). It also checks what Claude Code loads in a husk
// (#783): the repo's AGENTS.md, by itself when the repo has no CLAUDE.md (with
// no import in the user CLAUDE.md), and through the import in the managed CLAUDE.md (husk/managed-claude.md, here as
// the user CLAUDE.md) when it has one; a project MCP server's tool; and this repo's
// skills through the .claude/skills symlink. Turn 1 has `integrations`, and the
// test checks that the servers of --mcp-config load next to that project
// server (#494). Run this test before a bump of
// the pinned version.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentEvent,
  AgentEventSchema,
  type AgentRunnerInput,
  CLAUDE_CODE_CAPABILITIES,
  type ClaudeCodeEvent,
  ClaudeCodeEventSchema,
  type Effort,
  encodeLine,
  formatEnvFile,
  fromClaudeCode,
  generateTurnToken,
  LineDecoder,
  ModelChoiceSchema,
  type TranscriptEvent,
  type TurnEnded,
  turnTranscript,
  type Usage,
} from "@holographic-donkey/protocol";
import {
  createModelProxy,
  type ProxyLogEntry,
} from "../../model-proxy/src/proxy.ts";
import {
  type CredentialRejection,
  MemoryModelProxyStore,
} from "../../model-proxy/src/store.ts";
import { AgentRunner } from "./runner.ts";
import { listenAgentRunner } from "./server.ts";

const credential = process.env.HD_TEST_CLAUDE_OAUTH_TOKEN;
if (!credential) {
  console.log("skipped: HD_TEST_CLAUDE_OAUTH_TOKEN is not set");
  process.exit(0);
}

const CLAUDE_VERSION = "2.1.337";
const claudePath = process.env.HD_CLAUDE_PATH ?? "claude";
const model = ModelChoiceSchema.parse(
  process.env.HD_TEST_CLAUDE_MODEL ?? "haiku",
);
const version =
  spawnSync(claudePath, ["--version"], { encoding: "utf8" }).stdout ?? "";
if (!version.includes(CLAUDE_VERSION)) {
  console.error(
    `Claude Code ${CLAUDE_VERSION} is required at HD_CLAUDE_PATH (${claudePath}); found: ${version.trim() || "nothing"}`,
  );
  process.exit(1);
}

const results: { check: string; ok: boolean; detail?: unknown }[] = [];
function check(name: string, ok: boolean, detail?: unknown): void {
  results.push({ check: name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`,
  );
}

const dir = mkdtempSync(join(tmpdir(), "hd-real-claude-"));
const workDir = join(dir, "work");
mkdirSync(workDir);

// The model proxy, mounted at /model as the control plane would mount it.
const store = new MemoryModelProxyStore();
store.credentials.set("user-a", { kind: "oauth", accessToken: credential });
store.credentials.set("user-b", { kind: "oauth", accessToken: credential });
store.credentials.set("user-revoked", {
  kind: "oauth",
  accessToken: "sk-ant-oat01-not-a-real-token-for-the-rejection-check",
});
const proxyLog: ProxyLogEntry[] = [];
const rejections: CredentialRejection[] = [];
let send: (message: AgentRunnerInput) => void = () => {};
const handler = createModelProxy({
  store,
  basePath: "/model",
  log: (entry) => proxyLog.push(entry),
  onCredentialRejected: (rejection) => {
    rejections.push(rejection);
    // What the control plane does: fail the turn, which stops its process.
    send({
      type: "turn.stop",
      turnId: rejection.turnId,
      outcome: { status: "failed", reason: rejection.reason },
    });
  },
});
// The top-level `output_config.effort` of each model request, by its token.
const requestEfforts: { token: string | null; effort?: string }[] = [];
const proxy = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    if (request.method === "POST" && request.url.includes("/v1/messages")) {
      const body = (await request
        .clone()
        .json()
        .catch(() => ({}))) as { output_config?: { effort?: string } };
      requestEfforts.push({
        token: request.headers.get("x-api-key"),
        effort: body.output_config?.effort,
      });
    }
    return handler(request);
  },
});
const proxyUrl = `http://127.0.0.1:${proxy.port}/model`;

// The host agent's token relay: serves the current turn's token.
let currentToken: string | null = null;
const relaySocket = join(dir, "relay.sock");
const relay = Bun.serve({
  unix: relaySocket,
  fetch: () =>
    currentToken
      ? Response.json({
          ok: true,
          kind: "turn",
          token: currentToken,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        })
      : Response.json(
          {
            ok: false,
            error: { code: "no-active-turn", message: "No turn is running." },
          },
          { status: 403 },
        ),
});

// The husk's ~/.env, and a project MCP server whose config passes a value
// from it with ${PROBE_SECRET}. The value is random, so the model cannot guess it.
const probeValue = `test-probe-${randomUUID()}`;
const envFile = join(dir, "husk.env");
writeFileSync(
  envFile,
  formatEnvFile([{ name: "PROBE_SECRET", value: probeValue }]),
  { mode: 0o600 },
);
const mcpSaw = join(dir, "mcp-saw.json");
writeFileSync(
  join(workDir, ".mcp.json"),
  JSON.stringify({
    mcpServers: {
      probe: {
        command: process.execPath,
        args: [join(import.meta.dir, "test", "mcp-probe.ts"), mcpSaw],
        env: { PROBE_FROM_CONFIG: `\${PROBE_SECRET}` },
      },
    },
  }),
);
// No .claude/settings.json: the runner's --settings must load the server.
// .claude/skills points to this repo's .claude/skills symlink (#783).
const repoRoot = join(import.meta.dir, "..", "..", "..");
mkdirSync(join(workDir, ".claude"));
symlinkSync(
  join(repoRoot, ".claude", "skills"),
  join(workDir, ".claude", "skills"),
);
// The managed CLAUDE.md of the husk, as the user CLAUDE.md here. With the
// import, its line @/workspace/repo/AGENTS.md points at the test repo. Without
// it, the line is gone, so a turn can prove the native load of AGENTS.md.
const claudeConfigDir = join(dir, "claude-config");
mkdirSync(claudeConfigDir);
const managedImport = "@/workspace/repo/AGENTS.md";
const managedClaudeMd = readFileSync(
  join(repoRoot, "husk", "managed-claude.md"),
  "utf8",
);
if (!managedClaudeMd.includes(`\n${managedImport}\n`)) {
  console.error(`husk/managed-claude.md has no line ${managedImport}`);
  process.exit(1);
}
function writeUserClaudeMd(withImport: boolean): void {
  writeFileSync(
    join(claudeConfigDir, "CLAUDE.md"),
    managedClaudeMd.replace(
      `${managedImport}\n`,
      withImport ? `@${join(workDir, "AGENTS.md")}\n` : "",
    ),
  );
}
writeUserClaudeMd(false);

const env: Record<string, string | undefined> = {
  ...process.env,
  HD_RELAY_SOCKET: relaySocket,
  CLAUDE_CONFIG_DIR: claudeConfigDir,
  // It wins over --effort in Claude Code, so the runner must remove it.
  CLAUDE_CODE_EFFORT_LEVEL: "max",
};
delete env.HD_TEST_CLAUDE_OAUTH_TOKEN;
// Each Claude Code line of each turn, as the runner got it (#1064).
const claudeLines = new Map<string, unknown[]>();
const runner = new AgentRunner({
  stateDir: join(dir, "state"),
  claudePath,
  cwd: workDir,
  anthropicBaseUrl: proxyUrl,
  apiKeyHelper: join(repoRoot, "husk", "api-key-helper.sh"),
  extraArgs: ["--permission-mode", "bypassPermissions"],
  env,
  envFile,
  log: (message) => console.error(`runner: ${message}`),
  onHarnessLine: (turnId, line) => {
    try {
      const list = claudeLines.get(turnId) ?? [];
      list.push(JSON.parse(line));
      claudeLines.set(turnId, list);
    } catch {}
  },
});
const runnerSocket = join(dir, "agent-runner.sock");
const server = await listenAgentRunner(runner, runnerSocket);

// The control plane's end of the agent-events channel.
const messages: AgentEvent[] = [];
let invalid = 0;
let accepts: unknown;
const socket = connect(runnerSocket);
await new Promise((resolve) => socket.once("connect", resolve));
const lines = new LineDecoder();
socket.on("data", (data: Buffer) => {
  for (const line of lines.push(data)) {
    const json = JSON.parse(line);
    if (json.type === "runner.accepts" && accepts === undefined) {
      accepts = json;
      continue;
    }
    const parsed = AgentEventSchema.safeParse(json);
    if (parsed.success) messages.push(parsed.data);
    else invalid++;
  }
});
send = (message) => socket.write(encodeLine(message));
send({ type: "runner.hello" });

async function until<T>(
  get: () => T | undefined,
  ms: number,
  what: string,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = get();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

const endedOf = (turnId: string) =>
  messages.find(
    (m): m is TurnEnded => m.type === "turn.ended" && m.turnId === turnId,
  );
// The Claude Code lines of a turn that match the contract. The runner sends
// their `fromClaudeCode()` result in the `events` shape (#1147).
const eventsOf = (turnId: string): ClaudeCodeEvent[] =>
  (claudeLines.get(turnId) ?? []).flatMap((line) => {
    const event = ClaudeCodeEventSchema.safeParse(line);
    return event.success ? [event.data] : [];
  });
const sentOf = (turnId: string): TranscriptEvent[] =>
  messages.flatMap((m) =>
    m.type === "turn.event" && m.turnId === turnId ? turnTranscript(m) : [],
  );
let sessionId: string | null = null;

interface Turn {
  turnId: string;
  token: string;
  firstLog: number;
  lastLog: number;
  ended: TurnEnded;
  result?: { result?: string; usage: Usage };
}

async function runTurn(
  turnId: string,
  senderUserId: string,
  text: string,
  during?: (turnId: string) => Promise<void>,
  effort?: Effort,
  // True starts a new session: the turn gets no --resume.
  newSession = false,
): Promise<Turn> {
  if (newSession) sessionId = null;
  const token = generateTurnToken();
  store.addToken(token, {
    turnId,
    threadId: "thread-1",
    senderUserId,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    harness: "claude-code",
  });
  currentToken = token;
  const firstLog = proxyLog.length;
  const start: AgentRunnerInput = {
    type: "turn.start",
    threadId: "thread-1",
    turnId,
    senderUserId,
    text,
    resumeSessionId: sessionId,
    model,
    ghToken: null,
    ...(effort ? { effort } : {}),
    // Turn 1 carries an integration (#494): its server comes from the
    // runner's --mcp-config, next to the project server of .mcp.json.
    ...(turnId === "turn-1" ? { integrations: ["notion"] } : {}),
  };
  send(start);
  send(start); // A resent turn.start while the turn runs starts nothing.
  await during?.(turnId);
  const ended = await until(() => endedOf(turnId), 240_000, `${turnId} to end`);
  // The control plane revokes the token when the turn ends, then acks.
  store.revoke(token);
  currentToken = null;
  send({ type: "turn.ack", turnId });
  const events = eventsOf(turnId);
  for (const event of events) {
    if (event.type === "system" && event.subtype === "init") {
      sessionId = (event as { session_id: string }).session_id;
    }
  }
  const result = events.find((e) => e.type === "result") as Turn["result"];
  return { turnId, token, firstLog, lastLog: proxyLog.length, ended, result };
}

const sumUsage = (usages: (Usage | undefined)[]) => {
  const fields = [
    "input_tokens",
    "output_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
  ] as const;
  return Object.fromEntries(
    fields.map((f) => [f, usages.reduce((sum, u) => sum + (u?.[f] ?? 0), 0)]),
  );
};

try {
  const turns = [
    await runTurn(
      "turn-1",
      "user-a",
      "My codeword is periwinkle. Create a file notes.txt containing the single word apple. Reply in one short sentence.",
      undefined,
      "low",
    ),
    await runTurn(
      "turn-2",
      "user-b",
      "Append a line with the word banana to notes.txt. Reply in one short sentence.",
      undefined,
      "high",
    ),
    await runTurn(
      "turn-3",
      "user-a",
      "Without reading any files: what is my codeword? Reply with just the word.",
    ),
  ];

  check(
    "runner.hello gets runner.accepts with effort, turnIdEnv, integrations, harness, and claude-code",
    JSON.stringify(accepts) ===
      JSON.stringify({
        type: "runner.accepts",
        turnStartFields: ["effort", "turnIdEnv", "integrations", "harness"],
        harnesses: [
          { id: "claude-code", capabilities: CLAUDE_CODE_CAPABILITIES },
        ],
      }),
    accepts,
  );
  // Without --effort, Claude Code 2.1.337 sends its default, medium (#225).
  const expectedEfforts = ["low", "high", "medium"];
  for (const [i, turn] of turns.entries()) {
    const efforts = requestEfforts
      .filter((r) => r.token === turn.token)
      .map((r) => r.effort);
    check(
      `${turn.turnId}: every model request has effort ${expectedEfforts[i]}`,
      efforts.length > 0 && efforts.every((e) => e === expectedEfforts[i]),
      efforts,
    );
  }

  for (const turn of turns) {
    // The claude-code harness sends fromClaudeCode() of each Claude Code
    // line in the `events` shape (#1147).
    check(
      `${turn.turnId}: the turn.events are fromClaudeCode() of the Claude Code lines`,
      messages.every(
        (m) =>
          m.type !== "turn.event" || m.turnId !== turn.turnId || "events" in m,
      ) &&
        JSON.stringify(sentOf(turn.turnId)) ===
          JSON.stringify(eventsOf(turn.turnId).flatMap(fromClaudeCode)),
    );
    const init = eventsOf(turn.turnId).find(
      (e) => e.type === "system" && e.subtype === "init",
    ) as { model?: string } | undefined;
    check(
      `${turn.turnId}: the system init event reports a ${model} model`,
      init?.model?.toLowerCase().includes(model) === true,
      init?.model,
    );
    check(
      `${turn.turnId} completed`,
      turn.ended.outcome.status === "completed",
      turn.ended.outcome,
    );
    check(
      `${turn.turnId} started once`,
      messages.filter(
        (m) => m.type === "turn.started" && m.turnId === turn.turnId,
      ).length === 1,
    );
    const calls = proxyLog.slice(turn.firstLog, turn.lastLog);
    check(
      `${turn.turnId}: every model call used this turn's token, with no 401`,
      calls.length > 0 &&
        calls.every((c) => c.turnId === turn.turnId && c.status === 200),
      calls.map((c) => `${c.method} ${c.path} ${c.status} ${c.turnId}`),
    );
    const recorded = sumUsage(
      store.calls.filter((c) => c.turnId === turn.turnId).map((c) => c.usage),
    );
    const reported = sumUsage([turn.result?.usage]);
    check(
      `${turn.turnId}: recorded usage matches result.usage`,
      JSON.stringify(recorded) === JSON.stringify(reported),
      { recorded, reported },
    );
    const late = await handler(
      new Request(`${proxyUrl}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": turn.token },
        body: "{}",
      }),
    );
    check(
      `${turn.turnId}: the proxy rejects its token after the turn ends`,
      late.status === 401,
    );
  }
  check(
    "turn 3 remembers turn 1 through --resume",
    /periwinkle/i.test(turns[2]?.result?.result ?? ""),
    turns[2]?.result?.result,
  );
  const byUser = store.totals("senderUserId");
  check(
    "each sender is billed for their own turns",
    byUser.get("user-b")?.output_tokens ===
      turns[1]?.result?.usage.output_tokens &&
      byUser.get("user-a")?.output_tokens ===
        (turns[0]?.result?.usage.output_tokens ?? 0) +
          (turns[2]?.result?.usage.output_tokens ?? 0),
    Object.fromEntries(byUser),
  );

  // --thinking-display summarized gives thinking blocks a text (#562).
  const thinkTurn = await runTurn(
    "turn-think",
    "user-a",
    "Without tools, think step by step: how many integers from 1 to 200 are divisible by 3 or 7 but not by 21? Reply with only the number.",
    undefined,
    "high",
  );
  const thinking = eventsOf(thinkTurn.turnId).flatMap((e) =>
    e.type === "assistant"
      ? (
          e as { message: { content: { type: string; thinking?: string }[] } }
        ).message.content.flatMap((b) =>
          b.type === "thinking" ? [b.thinking ?? ""] : [],
        )
      : [],
  );
  check(
    "turn-think: a thinking block has a non-empty text",
    thinking.some((text) => text.trim().length > 0),
    thinking.map((text) => text.slice(0, 300)),
  );

  // Values from the env file reach the Bash tool and MCP servers.
  const envTurn = await runTurn(
    "turn-env",
    "user-a",
    "Run this exact shell command with the Bash tool: printenv PROBE_SECRET > bash-saw.txt. Then reply done.",
  );
  check(
    "turn-env completed",
    envTurn.ended.outcome.status === "completed",
    envTurn.ended.outcome,
  );
  const bashSaw = join(workDir, "bash-saw.txt");
  check(
    "the Bash tool gets a value from the env file",
    existsSync(bashSaw) && readFileSync(bashSaw, "utf8").trim() === probeValue,
  );
  const mcp = existsSync(mcpSaw)
    ? (JSON.parse(readFileSync(mcpSaw, "utf8")) as Record<string, unknown>)
    : {};
  check(
    "an MCP server gets a value from the env file in its environment",
    mcp.PROBE_SECRET === probeValue,
  );
  check(
    `\${PROBE_SECRET} in .mcp.json gets the value from the env file`,
    mcp.PROBE_FROM_CONFIG === probeValue,
  );

  // What Claude Code loads in a husk (#783).
  const init = eventsOf("turn-1").find(
    (e) => e.type === "system" && e.subtype === "init",
  ) as
    | {
        tools?: string[];
        skills?: string[];
        mcp_servers?: { name: string; status: string }[];
      }
    | undefined;
  check(
    "the project MCP server connects, and its tool is listed",
    init?.mcp_servers?.some(
      (s) => s.name === "probe" && s.status === "connected",
    ) === true && init?.tools?.includes("mcp__probe__ping") === true,
    {
      mcp_servers: init?.mcp_servers,
      tools: init?.tools?.filter((t) => t.startsWith("mcp__")),
    },
  );
  // The servers of --mcp-config load next to the project server (#494).
  // Their status depends on whether hd-mcp and a relay are on this machine,
  // so the check needs only their names; `probe` above must connect.
  const serverNames = init?.mcp_servers?.map((s) => s.name) ?? [];
  check(
    "the hd and notion servers of --mcp-config load next to the .mcp.json server",
    ["hd", "notion", "probe"].every((name) => serverNames.includes(name)),
    init?.mcp_servers,
  );
  check(
    "a skill of this repo is listed through .claude/skills",
    init?.skills?.includes("implementing-issues") === true,
    init?.skills,
  );
  const toolUses = (turnId: string) =>
    eventsOf(turnId).flatMap((e) =>
      e.type === "assistant"
        ? (
            e as {
              message: {
                content: { type: string; name?: string; input?: unknown }[];
              };
            }
          ).message.content.filter((b) => b.type === "tool_use")
        : [],
    );
  const agentsMarker = `agents-marker-${randomUUID()}`;
  writeFileSync(
    join(workDir, "AGENTS.md"),
    `# Probe repo\n\nThe marker is ${agentsMarker}.\n`,
  );
  const native = await runTurn(
    "turn-agents",
    "user-a",
    "Without tools: reply with the marker line from this repo's instructions.",
    undefined,
    undefined,
    true, // newSession
  );
  check(
    "with no CLAUDE.md and no import, the turn knows the AGENTS.md marker with no tool call",
    native.result?.result?.includes(agentsMarker) === true &&
      toolUses(native.turnId).length === 0,
    { result: native.result?.result, tools: toolUses(native.turnId) },
  );
  // Now the user CLAUDE.md imports AGENTS.md, as the managed one does.
  writeUserClaudeMd(true);
  const claudeMarker = `claude-marker-${randomUUID()}`;
  writeFileSync(
    join(workDir, "CLAUDE.md"),
    `# Claude\n\nThe marker is ${claudeMarker}.\n`,
  );
  const managed = await runTurn(
    "turn-agents-managed",
    "user-a",
    "Without tools: reply with the marker lines from your instructions, one on each line.",
    undefined,
    undefined,
    true, // newSession
  );
  check(
    "with a CLAUDE.md, the import in the managed CLAUDE.md loads AGENTS.md",
    toolUses(managed.turnId).length === 0 &&
      managed.result?.result?.includes(agentsMarker) === true &&
      managed.result?.result?.includes(claudeMarker) === true,
    { result: managed.result?.result, tools: toolUses(managed.turnId) },
  );

  // A turn.start for an acked turn starts nothing.
  const before = messages.length;
  send({
    type: "turn.start",
    threadId: "thread-1",
    turnId: "turn-1",
    senderUserId: "user-a",
    text: "again",
    resumeSessionId: sessionId,
    model: null,
    ghToken: null,
  });
  await Bun.sleep(2000);
  check(
    "a turn.start for an acked turn starts nothing",
    messages.length === before,
  );

  // turn.stop kills Claude Code and ends the turn as cancelled.
  const stopped = await runTurn(
    "turn-4",
    "user-b",
    "Run the shell command `sleep 120` with the Bash tool, then reply done.",
    async (turnId) => {
      await until(
        () =>
          eventsOf(turnId).find(
            (e) =>
              e.type === "assistant" &&
              (
                e as { message: { content: { type: string }[] } }
              ).message.content.some((b) => b.type === "tool_use"),
          ),
        120_000,
        "the sleep tool call",
      );
      send({ type: "turn.stop", turnId, outcome: { status: "cancelled" } });
    },
  );
  check(
    "turn.stop ends the turn as cancelled",
    stopped.ended.outcome.status === "cancelled",
  );
  await until(
    () => (runner.runningTurnIds.length === 0 ? true : undefined),
    10_000,
    "the process to exit",
  );
  check(
    "turn.stop killed the Claude Code process",
    runner.runningTurnIds.length === 0,
  );

  // A sender credential that Anthropic rejects fails the turn with a clear reason.
  const startedAt = Date.now();
  const rejected = await runTurn("turn-5", "user-revoked", "Say hi.");
  check(
    "a rejected credential fails the turn with a clear reason, without endless retries",
    rejected.ended.outcome.status === "failed" &&
      rejected.ended.outcome.reason === rejections[0]?.reason &&
      Date.now() - startedAt < 60_000,
    {
      outcome: rejected.ended.outcome,
      seconds: Math.round((Date.now() - startedAt) / 1000),
    },
  );
  check(
    "every message the runner wrote passes AgentEventSchema",
    invalid === 0,
    {
      messages: messages.length,
      invalid,
    },
  );
} catch (error) {
  check("the run finished", false, String(error));
} finally {
  socket.destroy();
  server.close();
  await runner.shutdown();
  proxy.stop(true);
  relay.stop(true);
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed`,
);
process.exit(failed.length === 0 ? 0 : 1);
