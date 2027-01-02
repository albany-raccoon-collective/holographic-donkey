// The opt-in test with real opencode: `bun run test:opencode` in this
// package (#1066). It runs the agent runner with the opencode harness,
// `husk/api-key-helper.sh`, and the model proxy on this machine, with real
// opencode 1.19.6 and the real plugin. The proxy forwards to a fake
// Anthropic server (`test/fake-anthropic.ts`) with a dummy API key of each
// sender, so no real credential is needed. Without HD_TEST_OPENCODE=1 it
// prints "skipped" and exits 0. Run it in a husk, or on a machine with
// opencode, before a bump of the pinned version.
//
// HD_OPENCODE_PATH is the opencode executable (default: `opencode` on
// PATH). HD_TEST_OPENCODE_MODELS is the models.dev catalog (default: the
// husk's `OPENCODE_MODELS_PATH`).
//
// It checks: `runner.accepts` lists opencode; two turns of two senders on one
// server, each with its own turn token at the proxy and its sender's key at
// the fake Anthropic server; the second turn resumes the session of the first;
// text deltas and the `result`; one model request for each turn, so no title
// request; the model and the effort of each request; and a `turn.stop`.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRunnerOutputLine,
  AgentRunnerOutputLineSchema,
  encodeLine,
  generateTurnToken,
  LineDecoder,
  type RunnerAccepts,
  type TranscriptEvent,
  type TurnEnded,
  type TurnStart,
  turnTranscript,
} from "@holographic-donkey/protocol";
import { createModelProxy } from "../../model-proxy/src/proxy.ts";
import { MemoryModelProxyStore } from "../../model-proxy/src/store.ts";
import {
  OPENCODE_CAPABILITIES,
  OPENCODE_MODELS_PATH,
  OPENCODE_VERSION,
  opencodeHarness,
} from "./opencode.ts";
import { AgentRunner } from "./runner.ts";
import { FAKE_ANSWER, startFakeAnthropic } from "./test/fake-anthropic.ts";

if (process.env.HD_TEST_OPENCODE !== "1") {
  console.log("skipped: HD_TEST_OPENCODE is not 1");
  process.exit(0);
}

const opencodePath = process.env.HD_OPENCODE_PATH ?? "opencode";
const version =
  spawnSync(opencodePath, ["--version"], { encoding: "utf8" }).stdout ?? "";
if (version.trim() !== OPENCODE_VERSION) {
  console.error(
    `opencode ${OPENCODE_VERSION} is required at HD_OPENCODE_PATH (${opencodePath}); found: ${version.trim() || "nothing"}`,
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

const dir = mkdtempSync(join(tmpdir(), "hd-real-opencode-"));
const home = join(dir, "home");
const workDir = join(dir, "work");
mkdirSync(home);
mkdirSync(workDir);
spawnSync("git", ["init", "-q", workDir]);
// As husk/build-base.sh does (#1065): without @opencode-ai/plugin in
// ~/.config/opencode, opencode 1.19.6 installs it at the start, and the
// start of a server waits for that install.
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
if (install.status !== 0) {
  console.error("npm could not install @opencode-ai/plugin");
  process.exit(1);
}

// The fake Anthropic server sees each forwarded request and its key.
const upstream = startFakeAnthropic();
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

const KEYS: Record<string, string> = {
  "user-a": "sk-ant-api03-test-key-not-real-user-a",
  "user-b": "sk-ant-api03-test-key-not-real-user-b",
};
const store = new MemoryModelProxyStore();
for (const [user, apiKey] of Object.entries(KEYS)) {
  store.credentials.set(user, { kind: "api-key", apiKey });
}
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
const runner = new AgentRunner({
  stateDir: join(dir, "state"),
  claudePath: "/bin/false",
  cwd: workDir,
  anthropicBaseUrl: proxyUrl,
  apiKeyHelper: join(repoRoot, "husk", "api-key-helper.sh"),
  env: { ...process.env, HOME: home, HD_RELAY_SOCKET: relaySocket },
  harnesses: [
    opencodeHarness({
      opencodePath,
      cwd: workDir,
      anthropicBaseUrl: proxyUrl,
      modelsPath: process.env.HD_TEST_OPENCODE_MODELS ?? OPENCODE_MODELS_PATH,
      hdMcp: "/bin/true",
    }),
  ],
  log: (message) => console.error(`runner: ${message}`),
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
    harness: "opencode",
  });
  return {
    type: "turn.start",
    threadId: "thread-1",
    turnId,
    senderUserId: sender,
    text: "Say hello.",
    resumeSessionId: null,
    model: "haiku",
    ghToken: null,
    harness: "opencode",
    ...extra,
  };
}

try {
  send({ type: "runner.hello" });
  const accepts = messages.find(
    (m): m is RunnerAccepts => m.type === "runner.accepts",
  );
  check(
    "runner.accepts lists opencode",
    JSON.stringify(accepts?.harnesses) ===
      JSON.stringify([{ id: "opencode", capabilities: OPENCODE_CAPABILITIES }]),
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
    "turn 1 has a session event",
    session?.kind === "session" && session.harness === "opencode",
    session,
  );
  check(
    "turn 1 streams text deltas",
    events1.some((e) => e.kind === "part.delta" && e.part === "text"),
  );
  const result1 = events1.find((e) => e.kind === "result");
  check(
    "turn 1 ends with the answer",
    result1?.kind === "result" &&
      result1.text === FAKE_ANSWER &&
      !result1.isError,
    result1,
  );
  const token1 = tokens.get("turn-1");
  check(
    "turn 1 sent its own turn token to the proxy",
    proxyTokens.length === 1 && proxyTokens[0] === token1,
    proxyTokens.length,
  );
  check(
    "the proxy sent sender a's key",
    upstreamKeys.length === 1 && upstreamKeys[0] === KEYS["user-a"],
  );
  const body1 = upstream.requests[0] as {
    model?: string;
    output_config?: { effort?: string };
  };
  check(
    "turn 1's model and effort",
    body1?.model === "claude-haiku-5-5" &&
      body1.output_config?.effort === "high",
    {
      model: body1?.model,
      effort: body1?.output_config,
    },
  );

  const sessionId = session?.kind === "session" ? session.sessionId : null;
  send(
    turnStart("turn-2", "user-b", {
      resumeSessionId: sessionId,
      model: "sonnet",
    }),
  );
  const second = await until(() => endedOf("turn-2"), 120_000, "turn 2");
  check(
    "turn 2 completed",
    second.outcome.status === "completed",
    second.outcome,
  );
  const session2 = eventsOf("turn-2").find((e) => e.kind === "session");
  check(
    "turn 2 resumed the session",
    session2?.kind === "session" && session2.sessionId === sessionId,
    session2,
  );
  check(
    "turn 2 sent its own turn token",
    proxyTokens.length === 2 && proxyTokens[1] === tokens.get("turn-2"),
  );
  check("the proxy sent sender b's key", upstreamKeys[1] === KEYS["user-b"]);
  check(
    "no title request: one model request for each turn",
    upstream.requests.length === 2,
    upstream.requests.length,
  );
  const body2 = upstream.requests[1] as {
    model?: string;
    messages?: unknown[];
  };
  check(
    "turn 2's model, with the history of turn 1",
    body2?.model === "claude-sonnet-5-5" && (body2.messages?.length ?? 0) >= 3,
    {
      model: body2?.model,
      messages: body2?.messages?.length,
    },
  );

  const stopped = turnStart("turn-3", "user-a", { resumeSessionId: sessionId });
  send(stopped);
  await until(
    () => (eventsOf("turn-3").length > 0 ? true : undefined),
    60_000,
    "turn 3 to start",
  );
  send({
    type: "turn.stop",
    turnId: "turn-3",
    outcome: { status: "cancelled" },
  });
  const third = await until(() => endedOf("turn-3"), 30_000, "turn 3");
  check(
    "turn.stop ends turn 3",
    third.outcome.status === "cancelled",
    third.outcome,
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
