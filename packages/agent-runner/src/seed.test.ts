// The runner's seed turn (#1088) with the fake Claude Code: the turn token
// from `apiKeyHelper`, the transcript pages from a fake control plane, the
// seeded file, and `--resume`. The contract test with the real Claude Code
// is `claude-code-seed-contract.test.ts`.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRunnerOutput,
  AgentRunnerOutputSchema,
  encodeLine,
  formatEnvFile,
  LineDecoder,
  type TranscriptPageItem,
  type TurnEnded,
  type TurnStart,
  type TurnStop,
} from "@holographic-donkey/protocol";
import { claudeCodeHarness } from "./claude-code.ts";
import { claudeCodeProjectDir, seedNote } from "./claude-code-seed.ts";
import type { Harness } from "./harness.ts";
import { AgentRunner, type AgentRunnerOptions } from "./runner.ts";
import {
  type FakeControlPlane,
  startFakeControlPlane,
  transcriptTurn,
} from "./test/fake-control-plane.ts";

const fakeClaude = join(import.meta.dir, "test", "fake-claude.ts");
chmodSync(fakeClaude, 0o755);

const TOKEN = "hdt_test-token-not-real-0000000000000000000000000";
const REF = "ref-1";

let dir: string;
let home: string;
let helper: string;
let cleanup: (() => unknown)[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-seed-"));
  home = join(dir, "home");
  mkdirSync(home);
  // Prints the token only for the seed turn, as the relay gives the token
  // of `HD_TURN_ID`. It writes its argv and the names of its environment.
  helper = join(dir, "api-key-helper.sh");
  writeFileSync(
    helper,
    `#!/bin/sh\nenv > "${dir}/helper-env"\n[ "$HD_TURN_ID" = turn-seed ] || exit 1\necho ${TOKEN}\n`,
  );
  chmodSync(helper, 0o755);
  cleanup = [];
});

afterEach(async () => {
  for (const step of cleanup) await step();
  rmSync(dir, { recursive: true, force: true });
});

const items: TranscriptPageItem[] = [
  ...transcriptTurn("turn-1", "first prompt", [
    {
      kind: "thinking",
      parentCallId: null,
      partId: "th",
      text: "OLD-THINKING",
    },
    { kind: "text", parentCallId: null, partId: "t", text: "first answer" },
  ]),
  ...transcriptTurn("turn-2", "second prompt", [
    { kind: "text", parentCallId: null, partId: "t2", text: "second answer" },
  ]),
];

function controlPlane(
  options: Partial<Parameters<typeof startFakeControlPlane>[0]> = {},
): FakeControlPlane {
  const cp = startFakeControlPlane({
    token: TOKEN,
    ref: REF,
    items,
    ...options,
  });
  cleanup.push(() => cp.stop());
  return cp;
}

function makeRunner(
  cp: FakeControlPlane,
  options: Partial<AgentRunnerOptions> = {},
) {
  const diagnostics: string[] = [];
  const runner = new AgentRunner({
    stateDir: join(dir, "state"),
    claudePath: fakeClaude,
    cwd: dir,
    // The transcript endpoint is on the origin of the model proxy URL.
    anthropicBaseUrl: `${cp.url}/model`,
    apiKeyHelper: helper,
    killGraceMs: 500,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      FAKE_CLAUDE_LOG: join(dir, "claude.jsonl"),
      FAKE_CLAUDE_STATE_DIR: join(dir, "state"),
      ANTHROPIC_API_KEY: "must-not-reach-the-helper",
    },
    log: (line) => diagnostics.push(line),
    ...options,
  });
  cleanup.push(() => runner.shutdown().catch(() => {}));
  const messages: AgentRunnerOutput[] = [];
  const lines = new LineDecoder();
  const connection = runner.attach((data) => {
    for (const line of lines.push(data)) {
      messages.push(AgentRunnerOutputSchema.parse(JSON.parse(line)));
    }
  });
  const ended = () =>
    messages.find(
      (m): m is TurnEnded =>
        m.type === "turn.ended" && m.turnId === "turn-seed",
    );
  return {
    runner,
    diagnostics,
    messages,
    send: (message: TurnStart | TurnStop) =>
      connection.receive(encodeLine(message)),
    ended,
    until: async (ms = 10_000) => {
      const deadline = Date.now() + ms;
      while (!ended()) {
        if (Date.now() > deadline) throw new Error("timed out");
        await Bun.sleep(10);
      }
      return ended() as TurnEnded;
    },
  };
}

const seedStart = (extra: Partial<TurnStart> = {}): TurnStart => ({
  type: "turn.start",
  threadId: "thread-1",
  turnId: "turn-seed",
  senderUserId: "user-a",
  text: "new prompt",
  resumeSessionId: "stale-session-must-be-ignored",
  model: null,
  ghToken: null,
  seed: { fromHarness: "opencode", transcriptRef: REF },
  ...extra,
});

interface ClaudeRun {
  args: string[];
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

test("a seed turn reads every page with the turn token, writes the session file, and resumes it", async () => {
  const cp = controlPlane();
  const r = makeRunner(cp);
  r.send(seedStart());
  expect((await r.until()).outcome).toEqual({ status: "completed" });

  // Every page, with the token of the seed turn, in order.
  expect(cp.requests.map((q) => [q.method, q.path, q.authorization])).toEqual(
    Array.from({ length: 3 }, () => [
      "GET",
      "/runner/transcript",
      `Bearer ${TOKEN}`,
    ]),
  );
  expect(cp.requests.map((q) => q.query.after)).toEqual([undefined, "2", "4"]);
  for (const q of cp.requests) expect(q.query.ref).toBe(REF);

  // The helper ran with the turn's IDs, and without the runner's credentials.
  const helperEnv = readFileSync(join(dir, "helper-env"), "utf8");
  expect(helperEnv).toContain("HD_TURN_ID=turn-seed\n");
  expect(helperEnv).toContain("HD_THREAD_ID=thread-1\n");
  expect(helperEnv).not.toContain("ANTHROPIC_API_KEY");

  // Claude Code resumed the new session, not `resumeSessionId`.
  const [run] = claudeRuns();
  expect(run).toBeDefined();
  const args = run?.args ?? [];
  const sessionId = args[args.indexOf("--resume") + 1] as string;
  expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
  expect(args).not.toContain("stale-session-must-be-ignored");
  // The token is not in argv or in Claude Code's environment.
  expect(JSON.stringify(run)).not.toContain(TOKEN);

  const file = join(claudeCodeProjectDir(home, dir), `${sessionId}.jsonl`);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const text = readFileSync(file, "utf8");
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain("OLD-THINKING");
  const lines = text
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(lines.map((l) => [l.type, l.message.content])).toEqual([
    [
      "user",
      [
        { type: "text", text: seedNote("opencode") },
        { type: "text", text: "first prompt" },
      ],
    ],
    ["assistant", [{ type: "text", text: "first answer" }]],
    ["user", [{ type: "text", text: "second prompt" }]],
    ["assistant", [{ type: "text", text: "second answer" }]],
  ]);
  for (const line of lines) expect(line.sessionId).toBe(sessionId);
  expect(r.diagnostics.join("\n")).not.toContain(TOKEN);
});

test("controlPlaneUrl wins over the origin of the model proxy URL", async () => {
  const cp = controlPlane();
  const r = makeRunner(cp, {
    anthropicBaseUrl: "http://127.0.0.1:1/model",
    controlPlaneUrl: cp.url,
  });
  r.send(seedStart());
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  expect(cp.requests).toHaveLength(3);
});

test("a turn without a seed reads no transcript and runs no helper", async () => {
  const cp = controlPlane();
  const r = makeRunner(cp);
  r.send(seedStart({ seed: undefined, resumeSessionId: "s-1" }));
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  expect(cp.requests).toEqual([]);
  const [run] = claudeRuns();
  expect(run?.args.slice(-2)).toEqual(["--resume", "s-1"]);
});

const failsWith = async (r: ReturnType<typeof makeRunner>, reason: string) => {
  const ended = await r.until();
  expect(ended.outcome).toEqual({
    status: "failed",
    reason: `The agent runner could not rebuild the session from the thread's transcript: ${reason}.`,
  });
  // No harness process starts.
  expect(claudeRuns()).toEqual([]);
  expect(r.diagnostics.join("\n")).not.toContain(TOKEN);
};

test("the turn fails, and Claude Code does not start, when the helper gives no token", async () => {
  writeFileSync(helper, "#!/bin/sh\nexit 1\n");
  const cp = controlPlane();
  const r = makeRunner(cp);
  r.send(seedStart());
  await failsWith(r, "apiKeyHelper failed (exit code 1)");
  expect(cp.requests).toEqual([]);
});

test("the turn fails when the helper prints something that is not a token", async () => {
  writeFileSync(helper, "#!/bin/sh\necho 'a b'\n");
  const cp = controlPlane();
  const r = makeRunner(cp);
  r.send(seedStart());
  await failsWith(r, "apiKeyHelper printed no turn token");
  expect(cp.requests).toEqual([]);
});

test("the turn fails when the control plane refuses a page", async () => {
  const cp = controlPlane({
    answer: (page) =>
      page === 2 ? new Response("gone", { status: 404 }) : undefined,
  });
  const r = makeRunner(cp);
  r.send(seedStart());
  await failsWith(
    r,
    "the control plane answered HTTP 404 for transcript page 2",
  );
});

test("the turn fails when a page does not match the contract", async () => {
  const cp = controlPlane({
    answer: () => Response.json({ items: [{ turnId: "t", seq: -1 }] }),
  });
  const r = makeRunner(cp);
  r.send(seedStart());
  await failsWith(r, "transcript page 1 does not match the contract");
});

test("the turn fails when a page does not move forward", async () => {
  const cp = controlPlane({
    answer: () => Response.json({ items: [], nextCursor: "0" }),
  });
  const r = makeRunner(cp);
  r.send(seedStart());
  await failsWith(r, "transcript page 1 does not move forward");
});

test("the turn fails when a page with items gives back the same cursor", async () => {
  const cp = controlPlane({
    answer: (page) =>
      page === 2
        ? Response.json({ items: items.slice(2, 4), nextCursor: "2" })
        : undefined,
  });
  const r = makeRunner(cp);
  r.send(seedStart());
  await failsWith(r, "transcript page 2 does not move forward");
  expect(cp.requests).toHaveLength(2);
});

test("the turn fails when the pages are over seedTranscriptMaxBytes", async () => {
  const cp = controlPlane();
  // Page 1 fits, and page 2 goes over the limit.
  const first = JSON.stringify({ items: items.slice(0, 2), nextCursor: "2" });
  const r = makeRunner(cp, {
    seedTranscriptMaxBytes: Buffer.byteLength(first) + 10,
  });
  r.send(seedStart());
  await failsWith(
    r,
    `the transcript has more than ${Buffer.byteLength(first) + 10} bytes`,
  );
  expect(cp.requests).toHaveLength(2);
});

test("the turn fails when the seed takes longer than seedTimeoutMs", async () => {
  const cp = controlPlane({
    answer: () => undefined,
  });
  // The control plane never answers.
  const hang = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Promise<Response>(() => {}),
  });
  cleanup.push(() => hang.stop(true));
  const r = makeRunner(cp, {
    controlPlaneUrl: `http://127.0.0.1:${hang.port}`,
    seedTimeoutMs: 300,
  });
  r.send(seedStart());
  await failsWith(r, "the transcript did not arrive in time");
});

test("the token does not follow a redirect", async () => {
  const other = startFakeControlPlane({ token: TOKEN, ref: REF, items });
  cleanup.push(() => other.stop());
  const cp = controlPlane({
    answer: () =>
      new Response(null, {
        status: 302,
        headers: { location: `${other.url}/runner/transcript?ref=${REF}` },
      }),
  });
  const r = makeRunner(cp);
  r.send(seedStart());
  const ended = await r.until();
  expect(ended.outcome.status).toBe("failed");
  expect(other.requests).toEqual([]);
  expect(claudeRuns()).toEqual([]);
});

test("the turn fails when the harness cannot seed", async () => {
  const cp = controlPlane();
  const base = claudeCodeHarness({
    claudePath: fakeClaude,
    cwd: dir,
    anthropicBaseUrl: cp.url,
    apiKeyHelper: helper,
  });
  const { seed: _seed, ...noSeed } = base;
  const r = makeRunner(cp, { harnesses: [noSeed as Harness] });
  r.send(seedStart());
  await failsWith(r, "the Claude Code harness cannot rebuild a session");
  expect(cp.requests).toEqual([]);
});

test("the runner does not overwrite a file that exists", async () => {
  const cp = controlPlane();
  const existing = join(dir, "existing.jsonl");
  writeFileSync(existing, "KEEP");
  const base = claudeCodeHarness({
    claudePath: fakeClaude,
    cwd: dir,
    anthropicBaseUrl: cp.url,
    apiKeyHelper: helper,
  });
  const harness: Harness = {
    ...base,
    seed: () => ({
      sessionId: "s-new",
      files: [{ path: existing, content: "NEW" }],
    }),
  } as Harness;
  const r = makeRunner(cp, { harnesses: [harness] });
  r.send(seedStart());
  await failsWith(r, "the session file could not be written (exit code 2)");
  expect(readFileSync(existing, "utf8")).toBe("KEEP");
});

test("a turn.stop during the seed ends the turn, and Claude Code does not start", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const cp = controlPlane();
  // A slow control plane: the server waits on the gate for page 1.
  const slow = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      await gate;
      return fetch(
        new URL(new URL(req.url).pathname + new URL(req.url).search, cp.url),
        {
          headers: req.headers,
        },
      );
    },
  });
  cleanup.push(() => {
    release();
    slow.stop(true);
  });
  const r = makeRunner(cp, {
    controlPlaneUrl: `http://127.0.0.1:${slow.port}`,
  });
  r.send(seedStart());
  await Bun.sleep(300);
  r.send({
    type: "turn.stop",
    turnId: "turn-seed",
    outcome: { status: "cancelled" },
  });
  const ended = await r.until();
  expect(ended.outcome).toEqual({ status: "cancelled" });
  release();
  await Bun.sleep(300);
  expect(claudeRuns()).toEqual([]);
  expect(r.messages.filter((m) => m.type === "turn.ended")).toHaveLength(1);
});

test("a seed turn with envFile reads the file after the seed", async () => {
  const envFile = join(dir, "husk.env");
  writeFileSync(envFile, formatEnvFile([{ name: "SEED_PROBE", value: "yes" }]));
  const cp = controlPlane();
  const r = makeRunner(cp, { envFile });
  r.send(seedStart());
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  const [run] = claudeRuns();
  expect(run?.vars.SEED_PROBE).toBe("yes");
  expect(run?.args).toContain("--resume");
});

// The runner runs as this user with the husk unit's capabilities, and Claude
// Code's user is nobody, as in `runner.test.ts`. This needs passwordless
// sudo, as on GitHub's ubuntu runners.
const canDropPrivileges =
  process.getuid?.() !== 0 &&
  Bun.spawnSync(["sudo", "-n", "true"], { stderr: "ignore" }).exitCode === 0;

test.skipIf(!canDropPrivileges)(
  "as Claude Code's user, the helper gives the token and the runner writes the session file",
  async () => {
    const shared = join(dir, "shared");
    mkdirSync(shared);
    chmodSync(dir, 0o755);
    chmodSync(shared, 0o777);
    // Claude Code's home belongs to nobody, as /home/husk belongs to husk,
    // so the runner itself cannot write in it.
    const nobodyHome = join(dir, "nobody-home");
    expect(
      Bun.spawnSync([
        "sudo",
        "-n",
        "install",
        "-d",
        "-o",
        "65534",
        "-g",
        "65534",
        "-m",
        "0700",
        nobodyHome,
      ]).exitCode,
    ).toBe(0);
    const sharedHelper = join(shared, "api-key-helper.sh");
    writeFileSync(
      sharedHelper,
      `#!/bin/sh\n[ "$(id -u)" = 65534 ] || exit 7\n[ "$HD_TURN_ID" = turn-seed ] || exit 1\necho ${TOKEN}\n`,
    );
    chmodSync(sharedHelper, 0o755);
    const fake = join(shared, "fake-claude.sh");
    writeFileSync(
      fake,
      readFileSync(join(import.meta.dir, "test", "fake-claude.sh")),
    );
    chmodSync(fake, 0o755);
    const cp = controlPlane();
    const socketPath = join(dir, "runner.sock");
    const config = {
      socketPath,
      stateDir: join(dir, "state"),
      claudePath: fake,
      cwd: shared,
      anthropicBaseUrl: `${cp.url}/model`,
      apiKeyHelper: sharedHelper,
      killGraceMs: 500,
      claudeUser: { uid: 65534, gid: 65534, home: nobodyHome },
      env: { PATH: "/usr/bin:/bin", FAKE_CLAUDE_DIR: shared },
    };
    const caps = "+setuid,+setgid,+setpcap";
    const child = Bun.spawn(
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
      { stdout: "pipe", stderr: "pipe" },
    );
    cleanup.push(async () => {
      Bun.spawnSync(["sudo", "-n", "kill", "-TERM", String(child.pid)]);
      await child.exited;
      Bun.spawnSync(["sudo", "-n", "rm", "-rf", nobodyHome]);
    });
    const stdout = child.stdout.getReader();
    let first = "";
    while (!first.includes("\n")) {
      const chunk = await stdout.read();
      if (chunk.done) throw new Error("the runner did not start");
      first += new TextDecoder().decode(chunk.value);
    }
    const { connect } = await import("node:net");
    const socket = connect(socketPath);
    await new Promise((resolve) => socket.once("connect", resolve));
    const lines = new LineDecoder();
    const messages: AgentRunnerOutput[] = [];
    socket.on("data", (data: Buffer) => {
      for (const line of lines.push(data)) {
        messages.push(AgentRunnerOutputSchema.parse(JSON.parse(line)));
      }
    });
    cleanup.push(() => socket.destroy());
    socket.write(encodeLine(seedStart()));
    const deadline = Date.now() + 15_000;
    while (!messages.some((m) => m.type === "turn.ended")) {
      if (Date.now() > deadline) throw new Error("timed out");
      await Bun.sleep(20);
    }
    expect(messages.find((m) => m.type === "turn.ended")).toMatchObject({
      outcome: { status: "completed" },
    });
    expect(cp.requests.map((q) => q.authorization)).toEqual(
      Array.from({ length: 3 }, () => `Bearer ${TOKEN}`),
    );
    // The runner's user cannot read Claude Code's home.
    const projectDir = claudeCodeProjectDir(nobodyHome, shared);
    const listing = Bun.spawnSync([
      "sudo",
      "-n",
      "find",
      projectDir,
      "-name",
      "*.jsonl",
      "-printf",
      "%u %m %p\\n",
    ])
      .stdout.toString()
      .trim()
      .split("\n");
    expect(listing).toHaveLength(1);
    const [owner, mode, path] = (listing[0] as string).split(" ");
    expect([owner, mode]).toEqual(["nobody", "600"]);
    const content = Bun.spawnSync([
      "sudo",
      "-n",
      "cat",
      path as string,
    ]).stdout.toString();
    expect(content).toContain("first prompt");
    expect(content).not.toContain(TOKEN);
  },
  30_000,
);
