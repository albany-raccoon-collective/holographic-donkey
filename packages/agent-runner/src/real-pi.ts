// The opt-in test with real pi: `bun run test:pi` in this package (#1069).
// It runs the agent runner with the pi harness, `husk/api-key-helper.sh`,
// and the model proxy on this machine, with real pi 0.73.1. The proxy
// forwards to a fake Anthropic server (`test/fake-anthropic.ts`) with a
// dummy API key of the sender, so no real credential is needed. Without
// HD_PI_PATH it prints "skipped" and exits 0. Run it in a husk, or on a
// machine with pi, before a bump of the pinned version.
//
// HD_PI_PATH is the pi executable, such as `/usr/bin/pi`.
//
// It checks: `runner.accepts` lists pi; one turn with text and one `bash`
// tool call, with the turn token at the proxy for each model request and
// the sender's key at the fake Anthropic server; the model, the thinking,
// and the appended system prompt; a resume by the session file path; and a
// turn that the proxy refuses with `harness-needs-api-key`, which pi ends
// with exit 0, fails with that reason.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRunnerOutputLine,
  AgentRunnerOutputLineSchema,
  encodeLine,
  generateTurnToken,
  harnessNeedsApiKeyMessage,
  LineDecoder,
  type RunnerAccepts,
  type TranscriptEvent,
  type TurnEnded,
  type TurnStart,
  turnTranscript,
} from "@holographic-donkey/protocol";
import { createModelProxy } from "../../model-proxy/src/proxy.ts";
import { MemoryModelProxyStore } from "../../model-proxy/src/store.ts";
import { PI_CAPABILITIES, PI_VERSION, piHarness, piSessionDir } from "./pi.ts";
import { AgentRunner } from "./runner.ts";
import {
  FAKE_ANSWER,
  FAKE_TOOL_USE_ID,
  startFakeAnthropic,
} from "./test/fake-anthropic.ts";

const piPath = process.env.HD_PI_PATH;
if (!piPath) {
  console.log("skipped: HD_PI_PATH is not set");
  process.exit(0);
}
// pi 0.73.1 prints its version on stderr.
const versionRun = spawnSync(piPath, ["--version"], {
  encoding: "utf8",
  env: { ...process.env, PI_OFFLINE: "1" },
});
const version = `${versionRun.stdout ?? ""}${versionRun.stderr ?? ""}`;
if (version.trim() !== PI_VERSION) {
  console.error(
    `pi ${PI_VERSION} is required at HD_PI_PATH (${piPath}); found: ${version.trim() || "nothing"}`,
  );
  process.exit(1);
}

let failed = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  if (!ok) failed++;
  console.log(
    `${ok ? "PASS" : "FAIL"} ${name}${detail === undefined || ok ? "" : ` ${JSON.stringify(detail)}`}`,
  );
}

const dir = mkdtempSync(join(tmpdir(), "hd-real-pi-"));
const home = join(dir, "home");
const workDir = join(dir, "work");
mkdirSync(home);
mkdirSync(workDir);
spawnSync("git", ["init", "-q", workDir]);
const agentsMd = join(dir, "AGENTS.md");
writeFileSync(agentsMd, "MANAGED-PI-AGENTS-TEXT\n");

const TOOL_OUTPUT = "PI-REAL-TOOL-OK";
// The fake Anthropic server sees each forwarded request and its key.
const upstream = startFakeAnthropic({
  toolCall: { name: "bash", input: { command: `echo ${TOOL_OUTPUT}` } },
});
const upstreamKeys: (string | null)[] = [];
const upstreamProxy = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    upstreamKeys.push(request.headers.get("x-api-key"));
    const url = new URL(request.url);
    return fetch(`${upstream.url}${url.pathname}`, {
      method: request.method,
      headers: request.headers,
      body: request.method === "POST" ? await request.text() : undefined,
    });
  },
});

const API_KEY = "sk-ant-api03-test-key-not-real-user-a";
const store = new MemoryModelProxyStore();
store.credentials.set("user-a", { kind: "api-key", apiKey: API_KEY });
// A subscription: the proxy refuses it for pi with harness-needs-api-key.
store.credentials.set("user-sub", {
  kind: "oauth",
  accessToken: "sk-ant-oat01-test-token-not-real",
});
const proxyTokens: (string | null)[] = [];
const handler = createModelProxy({
  store,
  basePath: "/model",
  upstream: `http://127.0.0.1:${upstreamProxy.port}`,
  onCredentialRejected: () => {},
});
const proxy = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    if (request.method === "POST")
      proxyTokens.push(request.headers.get("x-api-key"));
    return handler(request);
  },
});
const proxyUrl = `http://127.0.0.1:${proxy.port}/model`;

// The host agent's token relay: the token of the turn in `x-hd-turn-id`.
const tokens = new Map<string, string>();
const relaySocket = join(dir, "relay.sock");
const relay = Bun.serve({
  unix: relaySocket,
  fetch: (request) => {
    const token = tokens.get(request.headers.get("x-hd-turn-id") ?? "");
    return token
      ? Response.json({
          ok: true,
          kind: "turn",
          token,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        })
      : Response.json(
          { ok: false, error: { code: "no-active-turn", message: "No turn." } },
          { status: 403 },
        );
  },
});

const repoRoot = join(import.meta.dir, "..", "..", "..");
const apiKeyHelper = join(repoRoot, "husk", "api-key-helper.sh");
const diagnostics: string[] = [];
const runner = new AgentRunner({
  stateDir: join(dir, "state"),
  claudePath: "/bin/false",
  cwd: workDir,
  anthropicBaseUrl: proxyUrl,
  apiKeyHelper,
  env: {
    PATH: process.env.PATH,
    HOME: home,
    HD_RELAY_SOCKET: relaySocket,
  },
  harnesses: [
    piHarness({
      piPath,
      cwd: workDir,
      anthropicBaseUrl: proxyUrl,
      apiKeyHelper,
      agentsMdPath: agentsMd,
    }),
  ],
  log: (message) => {
    diagnostics.push(message);
    console.error(`runner: ${message}`);
  },
});

const messages: AgentRunnerOutputLine[] = [];
const lines = new LineDecoder();
const connection = runner.attach((data) => {
  for (const line of lines.push(data)) {
    messages.push(AgentRunnerOutputLineSchema.parse(JSON.parse(line)));
  }
});
const send = (message: unknown) =>
  connection.receive(encodeLine(message as TurnStart));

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
const eventsOf = (turnId: string): TranscriptEvent[] =>
  messages.flatMap((m) =>
    m.type === "turn.event" && m.turnId === turnId ? turnTranscript(m) : [],
  );

function turnStart(
  turnId: string,
  sender: string,
  extra: Partial<TurnStart> = {},
): TurnStart {
  const token = generateTurnToken();
  tokens.set(turnId, token);
  store.addToken(token, {
    turnId,
    threadId: "thread-1",
    senderUserId: sender,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    harness: "pi",
  });
  return {
    type: "turn.start",
    threadId: "thread-1",
    turnId,
    senderUserId: sender,
    text: "Run the command.",
    resumeSessionId: null,
    model: "haiku",
    ghToken: null,
    harness: "pi",
    ...extra,
  };
}

type Body = {
  model?: string;
  thinking?: { type?: string };
  system?: { text?: string }[] | string;
  messages?: unknown[];
};
const systemText = (body: Body | undefined) =>
  typeof body?.system === "string"
    ? body.system
    : (body?.system ?? []).map((part) => part.text ?? "").join("\n");

try {
  send({ type: "runner.hello" });
  const accepts = messages.find(
    (m): m is RunnerAccepts => m.type === "runner.accepts",
  );
  check(
    "runner.accepts lists pi",
    JSON.stringify(accepts?.harnesses) ===
      JSON.stringify([{ id: "pi", capabilities: PI_CAPABILITIES }]),
    accepts,
  );

  send(turnStart("turn-1", "user-a", { effort: "high" }));
  const first = await until(() => endedOf("turn-1"), 120_000, "turn 1");
  check(
    "turn 1 completed",
    first.outcome.status === "completed",
    first.outcome,
  );
  const events1 = eventsOf("turn-1");
  const session = events1.find((e) => e.kind === "session");
  check(
    "turn 1 has a pi session event",
    session?.kind === "session" &&
      session.harness === "pi" &&
      session.harnessVersion === PI_VERSION &&
      session.model === "anthropic/claude-haiku-5-5",
    session,
  );
  const call = events1.find((e) => e.kind === "tool.call");
  check(
    "turn 1 has the bash call as a shell tool",
    call?.kind === "tool.call" &&
      call.callId === FAKE_TOOL_USE_ID &&
      call.name === "bash" &&
      call.toolKind === "shell",
    call,
  );
  const result = events1.find((e) => e.kind === "tool.result");
  check(
    "turn 1 has the output of the bash call",
    result?.kind === "tool.result" &&
      !result.isError &&
      JSON.stringify(result.output).includes(TOOL_OUTPUT),
    result,
  );
  check(
    "turn 1 streams text deltas",
    events1.some((e) => e.kind === "part.delta" && e.part === "text"),
  );
  const end1 = events1.find((e) => e.kind === "result");
  check(
    "turn 1 ends with the answer",
    end1?.kind === "result" && end1.text === FAKE_ANSWER && !end1.isError,
    end1,
  );
  const token1 = tokens.get("turn-1");
  check(
    "each model request of turn 1 had its turn token at the proxy",
    proxyTokens.length === 2 && proxyTokens.every((t) => t === token1),
    proxyTokens.length,
  );
  check(
    "the proxy sent the sender's key",
    upstreamKeys.length === 2 && upstreamKeys.every((k) => k === API_KEY),
  );
  const body1 = upstream.requests[0] as Body;
  check(
    "turn 1's model and thinking",
    body1?.model === "claude-haiku-5-5" && body1.thinking?.type === "enabled",
    { model: body1?.model, thinking: body1?.thinking },
  );
  const system = systemText(body1);
  check(
    "the system prompt has the managed text and the hd-mcp paragraph",
    system.includes("MANAGED-PI-AGENTS-TEXT") &&
      system.includes("hd-mcp call <tool> '<json arguments>'"),
  );
  const files = readdirSync(piSessionDir(home, workDir));
  const sessionId = session?.kind === "session" ? session.sessionId : null;
  check(
    "the session file has the session ID",
    files.length === 1 && files[0]?.endsWith(`_${sessionId}.jsonl`) === true,
    files,
  );

  send(turnStart("turn-2", "user-a", { resumeSessionId: sessionId }));
  const second = await until(() => endedOf("turn-2"), 120_000, "turn 2");
  check(
    "turn 2 completed",
    second.outcome.status === "completed",
    second.outcome,
  );
  const events2 = eventsOf("turn-2");
  const session2 = events2.find((e) => e.kind === "session");
  check(
    "turn 2 resumed the session by its path",
    session2?.kind === "session" && session2.sessionId === sessionId,
    session2,
  );
  check(
    "turn 2 has no notice",
    !events2.some((e) => e.kind === "notice"),
    events2.filter((e) => e.kind === "notice"),
  );
  const body3 = upstream.requests[2] as Body;
  check(
    "turn 2's request has the history of turn 1",
    (body3?.messages?.length ?? 0) >= 5,
    body3?.messages?.length,
  );

  const before = upstream.requests.length;
  send(turnStart("turn-3", "user-sub", { resumeSessionId: sessionId }));
  const third = await until(() => endedOf("turn-3"), 120_000, "turn 3");
  check(
    "a refused turn fails with the harness-needs-api-key reason, though pi exits 0",
    third.outcome.status === "failed" &&
      third.outcome.reason === harnessNeedsApiKeyMessage("pi"),
    third.outcome,
  );
  check(
    "nothing of the refused turn went to Anthropic",
    upstream.requests.length === before,
  );

  const all = JSON.stringify(messages) + diagnostics.join("\n");
  check(
    "no turn token and no key is in an event or a log line",
    [...tokens.values(), API_KEY].every((secret) => !all.includes(secret)),
  );
} catch (error) {
  failed++;
  console.log(`FAIL ${(error as Error).message}`);
} finally {
  await runner.shutdown();
  proxy.stop(true);
  relay.stop(true);
  upstreamProxy.stop(true);
  upstream.stop();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed === 0 ? "all checks passed" : `${failed} checks failed`);
process.exit(failed === 0 ? 0 : 1);
