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
  type RunnerTurnEvent,
  type TranscriptPageItem,
  type TurnEnded,
  type TurnStart,
  type TurnStop,
} from "@holographic-donkey/protocol";
import { claudeCodeHarness } from "./claude-code.ts";
import { claudeCodeProjectDir, seedNote } from "./claude-code-seed.ts";
import { NEW_TURN_MARGIN_TOKENS } from "./context-limits.ts";
import type { Harness } from "./harness.ts";
import {
  AgentRunner,
  type AgentRunnerOptions,
  HANDOFF_PROMPT,
  handoffNotice,
} from "./runner.ts";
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

test("over seedTranscriptMaxBytes, the turn fails when the runner has no harness of fromHarness for the handoff", async () => {
  const cp = controlPlane();
  // Page 1 fits, and page 2 goes over the limit.
  const first = JSON.stringify({ items: items.slice(0, 2), nextCursor: "2" });
  const r = makeRunner(cp, {
    seedTranscriptMaxBytes: Buffer.byteLength(first) + 10,
  });
  r.send(seedStart());
  await failsWith(
    r,
    `the transcript has more than ${Buffer.byteLength(first) + 10} bytes, and the handoff summary failed: the runner has no opencode harness`,
  );
  // The runner reads every page, for the last session of the old harness.
  expect(cp.requests).toHaveLength(3);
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

/** A harness whose seed writes one file, then runs `script` with `sh -c` (#1089). */
function harnessWithRun(cp: FakeControlPlane, script: string): Harness {
  const base = claudeCodeHarness({
    claudePath: fakeClaude,
    cwd: dir,
    anthropicBaseUrl: cp.url,
    apiKeyHelper: helper,
  });
  return {
    ...base,
    seed: () => ({
      sessionId: "s-run",
      files: [{ path: join(dir, "seed", "export.json"), content: "EXPORT" }],
      run: {
        command: "sh",
        args: ["-c", script, "sh", join(dir, "seed", "export.json")],
        env: { SEED_VALUE: "from-the-plan", HIDE_ME: "must-be-removed" },
        unsetEnv: ["HIDE_ME"],
      },
    }),
  } as Harness;
}

test("a seed with run runs it after the files, without credentials or turn IDs, then resumes the session", async () => {
  const cp = controlPlane();
  const script = `cat "$1" > "${dir}/run-saw"; env > "${dir}/run-env"`;
  const r = makeRunner(cp, {
    harnesses: [harnessWithRun(cp, script)],
    // The runner's own IDs must not reach the command either.
    env: {
      PATH: process.env.PATH,
      HOME: home,
      FAKE_CLAUDE_LOG: join(dir, "claude.jsonl"),
      FAKE_CLAUDE_STATE_DIR: join(dir, "state"),
      ANTHROPIC_API_KEY: "must-not-reach-the-helper",
      HD_TURN_ID: "runner-own-turn-id",
      HD_THREAD_ID: "runner-own-thread-id",
    },
  });
  r.send(seedStart());
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  // It ran after the file was written.
  expect(readFileSync(join(dir, "run-saw"), "utf8")).toBe("EXPORT");
  const env = readFileSync(join(dir, "run-env"), "utf8");
  expect(env).toContain("SEED_VALUE=from-the-plan\n");
  expect(env).not.toContain("HIDE_ME");
  expect(env).not.toContain("ANTHROPIC_API_KEY");
  expect(env).not.toContain("HD_TURN_ID");
  expect(env).not.toContain("HD_THREAD_ID");
  expect(env).not.toContain(TOKEN);
  const args = claudeRuns()[0]?.args ?? [];
  expect(args[args.indexOf("--resume") + 1]).toBe("s-run");
});

test("the turn fails, and Claude Code does not start, when the run of a seed fails", async () => {
  const cp = controlPlane();
  const r = makeRunner(cp, { harnesses: [harnessWithRun(cp, "exit 3")] });
  r.send(seedStart());
  await failsWith(r, "the import failed (exit code 3)");
  expect(claudeRuns()).toEqual([]);
});

test("the turn fails when the run of a seed prints too much", async () => {
  const cp = controlPlane();
  const r = makeRunner(cp, {
    harnesses: [harnessWithRun(cp, "head -c 100000 /dev/zero")],
  });
  r.send(seedStart());
  await failsWith(r, "the import printed too much");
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

// The handoff summary (#1061 Q1 D, #1091): when the rebuild cannot work,
// one turn in the old harness's session writes a summary, and the new
// session starts with it. The old harness here is Claude Code too, as after
// a switch back (Q5 A), because the runner has only that harness.

const OLD_SESSION = "old-session-1";
const handoffItems: TranscriptPageItem[] = [
  ...transcriptTurn("turn-1", "first prompt", [
    {
      kind: "session",
      parentCallId: null,
      harness: "claude-code",
      harnessVersion: "2.1.337",
      sessionId: "older-session-0",
      model: null,
    },
    { kind: "text", parentCallId: null, partId: "t", text: "first answer" },
  ]),
  ...transcriptTurn("turn-2", "second prompt", [
    {
      kind: "session",
      parentCallId: null,
      harness: "claude-code",
      harnessVersion: "2.1.337",
      sessionId: OLD_SESSION,
      model: null,
    },
    { kind: "text", parentCallId: null, partId: "t2", text: "second answer" },
  ]),
];

const handoffStart = (extra: Partial<TurnStart> = {}) =>
  seedStart({
    seed: { fromHarness: "claude-code", transcriptRef: REF },
    ...extra,
  });

const turnEvents = (r: ReturnType<typeof makeRunner>) =>
  r.messages.filter(
    (m): m is RunnerTurnEvent =>
      m.type === "turn.event" && m.turnId === "turn-seed",
  );

const sessionLines = (sessionId: string) =>
  readFileSync(
    join(claudeCodeProjectDir(home, dir), `${sessionId}.jsonl`),
    "utf8",
  )
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));

const resumed = (run: ClaudeRun | undefined) => {
  const args = run?.args ?? [];
  return args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
};

test("a session over seedMaxTokens takes the handoff summary, billed to the seed turn, and the new session starts with the summary", async () => {
  const cp = controlPlane({ items: handoffItems });
  const r = makeRunner(cp, { seedMaxTokens: 10 });
  r.send(handoffStart());
  expect((await r.until()).outcome).toEqual({ status: "completed" });

  const runs = claudeRuns();
  expect(runs).toHaveLength(2);
  const [handoff, real] = runs as [ClaudeRun, ClaudeRun];
  // The handoff turn resumes the last session of the old harness.
  expect(resumed(handoff)).toBe(OLD_SESSION);
  // Billing: the handoff turn is a part of the seed turn. It has the seed
  // turn's IDs, so the relay gives `apiKeyHelper` the seed turn's token, and
  // the proxy bills its sender. It has the same helper, and no credential.
  for (const run of [handoff, real]) {
    expect(run.vars.HD_TURN_ID).toBe("turn-seed");
    expect(run.vars.HD_THREAD_ID).toBe("thread-1");
    expect(run.vars.ANTHROPIC_API_KEY).toBeUndefined();
    expect(run.vars.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(run.vars.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    const settings = run.args[run.args.indexOf("--settings") + 1] as string;
    expect(JSON.parse(settings).apiKeyHelper).toBe(helper);
    expect(JSON.stringify(run)).not.toContain(TOKEN);
  }
  // The handoff turn has no tools and no MCP servers (#1091), and the turn
  // itself keeps its tools.
  expect(handoff.args).toContain("--tools=");
  expect(handoff.args).toContain("--strict-mcp-config");
  expect(handoff.args).toContain('--mcp-config={"mcpServers":{}}');
  expect(handoff.args.join(" ")).not.toContain("hd-mcp");
  expect(
    JSON.parse(handoff.args[handoff.args.indexOf("--settings") + 1] as string),
  ).toEqual({ apiKeyHelper: helper });
  expect(real.args).not.toContain("--tools=");
  expect(real.args.join(" ")).toContain("hd-mcp");
  // The runner ran the helper only for the transcript, with the seed turn.
  expect(readFileSync(join(dir, "helper-env"), "utf8")).toContain(
    "HD_TURN_ID=turn-seed\n",
  );

  // The new session has only the note and the summary: the handoff turn's
  // answer (the fake Claude Code echoes the prompt), not the transcript.
  const sessionId = resumed(real) as string;
  expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
  expect(sessionId).not.toBe(OLD_SESSION);
  const lines = sessionLines(sessionId);
  expect(lines.map((l) => [l.type, l.message.content])).toEqual([
    [
      "user",
      [
        { type: "text", text: seedNote("claude-code") },
        {
          type: "text",
          text: `[The summary of the earlier part of this thread:]\n\necho ${HANDOFF_PROMPT}`,
        },
      ],
    ],
  ]);
  expect(JSON.stringify(lines)).not.toContain("second answer");

  // The control plane gets one notice first, then the turn's own events.
  const events = turnEvents(r);
  expect(events[0]).toEqual({
    type: "turn.event",
    turnId: "turn-seed",
    seq: 1,
    events: [
      {
        kind: "notice",
        parentCallId: null,
        text: handoffNotice("Claude Code", "Claude Code"),
      },
    ],
  });
  expect(events.map((e) => e.seq)).toEqual(events.map((_, index) => index + 1));
  // No event of the handoff turn goes to the control plane.
  expect(JSON.stringify(events)).not.toContain(HANDOFF_PROMPT);
  expect(JSON.stringify(events)).toContain("echo new prompt");
});

test("a session under seedMaxTokens takes no handoff summary", async () => {
  const cp = controlPlane({ items: handoffItems });
  const r = makeRunner(cp);
  r.send(handoffStart());
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  const runs = claudeRuns();
  expect(runs).toHaveLength(1);
  const sessionId = resumed(runs[0]) as string;
  expect(sessionId).not.toBe(OLD_SESSION);
  expect(JSON.stringify(sessionLines(sessionId))).toContain("second answer");
  expect(JSON.stringify(turnEvents(r))).not.toContain('"notice"');
});

// The limit of an alias is its context size minus the margin. The rebuilt
// session is over the limit of `opus` (1 token) and under the limit of
// `sonnet` (a million tokens).
const twoLimits = {
  "claude-code": {
    opus: NEW_TURN_MARGIN_TOKENS + 1,
    sonnet: NEW_TURN_MARGIN_TOKENS + 1_000_000,
    haiku: NEW_TURN_MARGIN_TOKENS + 1_000_000,
  },
  opencode: { opus: 1, sonnet: 1, haiku: 1 },
  pi: { opus: 1, sonnet: 1, haiku: 1 },
};

test("a transcript over the limit of the turn's model takes the handoff summary", async () => {
  const cp = controlPlane({ items: handoffItems });
  const r = makeRunner(cp, { contextSizes: twoLimits });
  r.send(handoffStart({ model: "opus" }));
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  expect(claudeRuns()).toHaveLength(2);
});

test("the same transcript under the limit of another model takes no handoff summary", async () => {
  const cp = controlPlane({ items: handoffItems });
  const r = makeRunner(cp, { contextSizes: twoLimits });
  r.send(handoffStart({ model: "sonnet" }));
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  expect(claudeRuns()).toHaveLength(1);
});

test("a transcript over seedTranscriptMaxBytes takes the handoff summary", async () => {
  const cp = controlPlane({ items: handoffItems });
  const first = JSON.stringify({
    items: handoffItems.slice(0, 2),
    nextCursor: "2",
  });
  const r = makeRunner(cp, {
    seedTranscriptMaxBytes: Buffer.byteLength(first) + 10,
  });
  r.send(handoffStart());
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  // The last session is on the last page, over the limit.
  expect(cp.requests).toHaveLength(3);
  const [handoff, real] = claudeRuns();
  expect(resumed(handoff)).toBe(OLD_SESSION);
  const text = JSON.stringify(sessionLines(resumed(real) as string));
  expect(text).toContain(`echo ${HANDOFF_PROMPT.slice(0, 40)}`);
  expect(text).not.toContain("first answer");
  const [notice] = turnEvents(r);
  expect(notice && "events" in notice && notice.events[0]?.kind).toBe("notice");
});

test("a writer that fails takes the handoff summary", async () => {
  const cp = controlPlane({ items: handoffItems });
  const base = claudeCodeHarness({
    claudePath: fakeClaude,
    cwd: dir,
    anthropicBaseUrl: cp.url,
    apiKeyHelper: helper,
  });
  // The writer fails for the whole transcript, but not for the summary.
  const flaky: Harness = {
    ...base,
    plan: base.plan.bind(base),
    newState: base.newState.bind(base),
    translate: base.translate.bind(base),
    inputDone: base.inputDone.bind(base),
    outcome: base.outcome.bind(base),
    sessionPaths: base.sessionPaths.bind(base),
    seed(input) {
      if (input.events.some((e) => e.kind === "prompt")) {
        throw new Error("check failed");
      }
      return base.seed?.(input) as ReturnType<NonNullable<Harness["seed"]>>;
    },
  };
  const r = makeRunner(cp, { harnesses: [flaky] });
  r.send(handoffStart());
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  expect(claudeRuns()).toHaveLength(2);
  expect(resumed(claudeRuns()[0])).toBe(OLD_SESSION);
});

test("the turn fails when the transcript has no session of the old harness", async () => {
  const cp = controlPlane();
  const r = makeRunner(cp, { seedMaxTokens: 10 });
  r.send(handoffStart());
  await failsWith(
    r,
    "the rebuilt session has about 436 tokens, more than 10, and the handoff summary failed: the transcript has no Claude Code session",
  );
});

test("the turn fails when the handoff turn does not complete", async () => {
  const cp = controlPlane({ items: handoffItems });
  const base = claudeCodeHarness({
    claudePath: fakeClaude,
    cwd: dir,
    anthropicBaseUrl: cp.url,
    apiKeyHelper: helper,
  });
  const failing: Harness = {
    ...base,
    plan: base.plan.bind(base),
    newState: base.newState.bind(base),
    translate: base.translate.bind(base),
    inputDone: base.inputDone.bind(base),
    seed: base.seed?.bind(base),
    sessionPaths: base.sessionPaths.bind(base),
    outcome: () => ({ status: "failed", reason: "test" }),
  };
  const r = makeRunner(cp, { harnesses: [failing], seedMaxTokens: 10 });
  r.send(handoffStart());
  const ended = await r.until();
  expect(ended.outcome).toEqual({
    status: "failed",
    reason:
      "The agent runner could not rebuild the session from the thread's transcript: the rebuilt session has about 436 tokens, more than 10, and the handoff summary failed: the Claude Code turn did not complete.",
  });
  // Only the handoff turn ran, and no notice went out.
  expect(claudeRuns()).toHaveLength(1);
  expect(turnEvents(r)).toEqual([]);
});

test("a turn.stop during the handoff turn stops it, and the turn does not start", async () => {
  const cp = controlPlane({ items: handoffItems });
  const r = makeRunner(cp, {
    seedMaxTokens: 10,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      FAKE_CLAUDE_LOG: join(dir, "claude.jsonl"),
      FAKE_CLAUDE_STATE_DIR: join(dir, "state"),
      FAKE_CLAUDE_HANG_ON: "handoff summary",
    },
  });
  r.send(handoffStart());
  const deadline = Date.now() + 10_000;
  while (claudeRuns().length === 0) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(10);
  }
  const pid = (claudeRuns()[0] as ClaudeRun & { pid: number }).pid;
  r.send({
    type: "turn.stop",
    turnId: "turn-seed",
    outcome: { status: "cancelled" },
  });
  expect((await r.until()).outcome).toEqual({ status: "cancelled" });
  const gone = Date.now() + 5_000;
  while (processExists(pid)) {
    if (Date.now() > gone) throw new Error("the handoff turn still runs");
    await Bun.sleep(20);
  }
  await Bun.sleep(300);
  expect(claudeRuns()).toHaveLength(1);
  expect(r.messages.filter((m) => m.type === "turn.ended")).toHaveLength(1);
});

test("a handoff turn gets the env file, and the turn reads it one time", async () => {
  const envFile = join(dir, "husk.env");
  writeFileSync(envFile, formatEnvFile([{ name: "SEED_PROBE", value: "yes" }]));
  const cp = controlPlane({ items: handoffItems });
  const r = makeRunner(cp, { envFile, seedMaxTokens: 10 });
  r.send(handoffStart());
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  const runs = claudeRuns();
  expect(runs).toHaveLength(2);
  for (const run of runs) expect(run.vars.SEED_PROBE).toBe("yes");
});

test("the handoff turn's usage is in the turn's result usage", async () => {
  const cp = controlPlane({ items: handoffItems });
  const r = makeRunner(cp, { seedMaxTokens: 10 });
  r.send(handoffStart());
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  expect(claudeRuns()).toHaveLength(2);
  const results = turnEvents(r).flatMap((e) =>
    "events" in e ? e.events.filter((x) => x.kind === "result") : [],
  );
  // The fake Claude Code gives 3 input, 5 output, and 7 cache-read tokens
  // for each turn: the handoff turn and the turn itself.
  expect(results).toHaveLength(1);
  expect(results[0]?.kind === "result" && results[0].usage).toEqual({
    input: 6,
    output: 10,
    cacheRead: 14,
  });
});

test("a turn without the handoff keeps its own result usage", async () => {
  const cp = controlPlane({ items: handoffItems });
  const r = makeRunner(cp);
  r.send(handoffStart());
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  const results = turnEvents(r).flatMap((e) =>
    "events" in e ? e.events.filter((x) => x.kind === "result") : [],
  );
  expect(results[0]?.kind === "result" && results[0].usage).toEqual({
    input: 3,
    output: 5,
    cacheRead: 7,
  });
});

test("the handoff turn gets no integrations", async () => {
  const cp = controlPlane({ items: handoffItems });
  const r = makeRunner(cp, { seedMaxTokens: 10 });
  r.send(handoffStart({ integrations: ["notion"] }));
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  const [handoff, real] = claudeRuns() as [ClaudeRun, ClaudeRun];
  expect(handoff.args.join(" ")).not.toContain("notion");
  expect(real.args.join(" ")).toContain("notion");
});

test("with the handoff, the runner reads the env file one time", async () => {
  const envFile = join(dir, "missing.env");
  const cp = controlPlane({ items: handoffItems });
  const r = makeRunner(cp, { envFile, seedMaxTokens: 10 });
  r.send(handoffStart());
  expect((await r.until()).outcome).toEqual({ status: "completed" });
  expect(claudeRuns()).toHaveLength(2);
  expect(
    r.diagnostics.filter((line) => line.includes(`starts without ${envFile}`)),
  ).toHaveLength(1);
});

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
