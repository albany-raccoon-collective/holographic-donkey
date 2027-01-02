import { afterEach, describe, expect, jest, test } from "bun:test";
import {
  AGENT_EVENTS_CLOSED_REASON,
  type AgentRunnerOutput,
  type AgentRunnerOutputLine,
  AgentRunnerOutputLineSchema,
  CLAUDE_CODE_CAPABILITIES,
  HUSK_PAUSED_REASON,
  type RunnerHarness,
  type TurnStart,
  withAcceptedFields,
} from "./agent-events.ts";
import { FakeAgentRunner, FakeControlPlane, FakeHostAgent } from "./fakes.ts";
import { servicesReportExamples } from "./fixtures.ts";
import type { Job, RegisterRejected, TokenRequest } from "./host-protocol.ts";
import { STREAM_INITIAL_WINDOW } from "./host-protocol.ts";
import { checkProtocolVersion, PROTOCOL_VERSION } from "./versioning.ts";
import {
  createTransportPair,
  decodeStreamFrame,
  encodeControl,
  encodeLine,
  encodeStreamFrame,
  type Frame,
  LineDecoder,
  StreamChannel,
  type Transport,
} from "./wire.ts";

/** Lets every queued frame arrive. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function connect(host: FakeHostAgent, cp: FakeControlPlane) {
  const [hostEnd, cpEnd] = createTransportPair();
  cp.accept(cpEnd);
  return host.connect(hostEnd);
}

/** A control plane that answers by hand gives each `token.request` a dummy GitHub token. */
function answerToken(rawCp: Transport, frame: Frame): void {
  if (typeof frame !== "string" || !frame.includes('"token.request"')) return;
  rawCp.send(
    encodeControl({
      type: "token.response",
      requestId: JSON.parse(frame).requestId,
      response: {
        ok: true,
        kind: "github",
        token: "test-token-not-real",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        identity: { kind: "creator", login: "fake-creator" },
      },
    }),
  );
}

const project = {
  id: "project-1",
  repo: "ceceradio/holographic-donkey",
  baseBranch: "main",
  huskSize: { cpus: 2, memoryMiB: 2048, diskGiB: 10 },
  githubIdentity: "creator" as const,
  nestedIncus: false,
};
const spawn: Job = {
  kind: "spawn",
  huskId: "husk-1",
  project,
  template: "template-project-1",
  size: project.huskSize,
  gpus: 0,
};

test("a build-template job returns the template it made, or the reason it failed", async () => {
  const baseCommit = "0123456789abcdef0123456789abcdef01234567";
  const build: Job = {
    kind: "build-template",
    project,
    baseCommit,
    secretsVersion: 0,
  };
  const host = new FakeHostAgent({
    hostId: "chocolate",
    buildTemplate: (job) =>
      job.baseCommit === baseCommit
        ? { ok: true, output: { kind: "build-template", template: "t-good" } }
        : {
            ok: false,
            error: {
              code: "internal",
              message: "agent-runner.service differs from husk/",
            },
          },
  });
  const cp = new FakeControlPlane();
  await connect(host, cp);

  expect(await cp.sendJob("chocolate", build, "build-1")).toEqual({
    ok: true,
    output: { kind: "build-template", template: "t-good" },
  });
  expect(
    await cp.sendJob("chocolate", { ...build, baseCommit: "f".repeat(40) }),
  ).toEqual({
    ok: false,
    error: {
      code: "internal",
      message: "agent-runner.service differs from husk/",
    },
  });
  // A retried build runs once, like every job.
  await cp.sendJob("chocolate", build, "build-1");
  expect(host.runs.get("build-1")).toBe(1);
  expect(cp.stateReports).toEqual([]);
});

test("by default a build-template job names its template after the project, commit, and secrets version", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  const result = await cp.sendJob("chocolate", {
    kind: "build-template",
    project,
    baseCommit: "0123456789abcdef0123456789abcdef01234567",
    secretsVersion: 7,
  });
  expect(result).toEqual({
    ok: true,
    output: {
      kind: "build-template",
      template: "template-project-1-0123456789ab-s7",
    },
  });
});

test("the control plane sends a heartbeat every interval until the connection closes", async () => {
  const cp = new FakeControlPlane({ heartbeatIntervalMs: 100 });
  const [hostEnd, cpEnd] = createTransportPair();
  cp.accept(cpEnd);
  const received: string[] = [];
  const heartbeatTimes: number[] = [];
  // Resolves on the second heartbeat, so the test waits on the frames that
  // its assertions need, not on a fixed delay that load can stretch (#1133).
  let secondHeartbeat: () => void = () => {};
  const twoHeartbeats = new Promise<void>((resolve) => {
    secondHeartbeat = resolve;
  });
  hostEnd.onFrame = (frame) => {
    if (typeof frame !== "string") return;
    const type = JSON.parse(frame).type;
    received.push(type);
    if (type === "heartbeat") {
      heartbeatTimes.push(performance.now());
      if (heartbeatTimes.length === 2) secondHeartbeat();
    }
  };
  // The interval starts after this time, and a timer never fires early.
  const start = performance.now();
  hostEnd.send(
    encodeControl({
      type: "register",
      hostId: "chocolate",
      hostAgentVersion: "0.0.0-test",
      protocolVersion: PROTOCOL_VERSION,
      instanceKind: "vm",
      husks: [],
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    twoHeartbeats,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`2 heartbeats not sent in 5 s: ${received}`)),
        5_000,
      );
    }),
  ]).finally(() => clearTimeout(timer));
  expect(received[0]).toBe("register.accepted");
  // Under load a timer fires late, never early, so only lower bounds from
  // the start are safe (10 ms slack each). The gap between two ticks is not:
  // setInterval keeps its schedule, so a late first tick shortens the gap.
  const [first = 0, second = 0] = heartbeatTimes;
  expect(first - start).toBeGreaterThanOrEqual(90);
  expect(second - start).toBeGreaterThanOrEqual(190);

  hostEnd.close();
  await settle();
  const before = received.length;
  await new Promise((r) => setTimeout(r, 250));
  expect(received.length).toBe(before);
});

test("a control plane with heartbeats off stays silent but still resends jobs", async () => {
  const cp = new FakeControlPlane({
    heartbeatIntervalMs: 100,
    heartbeats: false,
  });
  const host = new FakeHostAgent({ hostId: "chocolate", autoComplete: false });
  await connect(host, cp);
  const result = cp.sendJob("chocolate", spawn, "job-quiet");
  await settle();
  host.disconnect();
  await settle();
  const [hostEnd, cpEnd] = createTransportPair();
  cp.accept(cpEnd);
  const types: string[] = [];
  const reply = host.connect(hostEnd);
  const onFrame = hostEnd.onFrame;
  hostEnd.onFrame = (frame) => {
    if (typeof frame === "string") types.push(JSON.parse(frame).type);
    onFrame?.(frame);
  };
  await reply;
  await new Promise((r) => setTimeout(r, 350));
  expect(types).toEqual(["register.accepted", "job"]);
  host.completeJobs();
  expect((await result).ok).toBe(true);
});

test("a held job runs until completeJobs, and the other jobs still complete (#780)", async () => {
  const host = new FakeHostAgent({
    hostId: "chocolate",
    hold: (job) => job.kind === "pause",
  });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
  let paused = false;
  const pause = cp
    .sendJob("chocolate", { kind: "pause", huskId: "husk-1" })
    .then((result) => {
      paused = true;
      return result;
    });
  await settle();
  expect(paused).toBe(false);
  expect(host.husks.get("husk-1")).toBe("running");
  host.completeJobs();
  expect((await pause).ok).toBe(true);
  expect(host.husks.get("husk-1")).toBe("paused");
});

test("a husk goes through spawn, exec, pause, wake, and delete", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  expect((await connect(host, cp)).type).toBe("register.accepted");
  await settle();
  expect(cp.capacity.get("chocolate")?.cpus.total).toBe(16);

  expect(await cp.sendJob("chocolate", spawn)).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  expect(
    await cp.sendJob("chocolate", {
      kind: "exec",
      huskId: "husk-1",
      command: ["echo", "hi"],
    }),
  ).toEqual({
    ok: true,
    output: {
      kind: "exec",
      huskId: "husk-1",
      exitCode: 0,
      stdout: "echo hi\n",
      stderr: "",
    },
  });
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  const execWhilePaused = await cp.sendJob("chocolate", {
    kind: "exec",
    huskId: "husk-1",
    command: ["true"],
  });
  expect(execWhilePaused.ok).toBe(false);
  await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" });
  await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" });
  await settle();

  expect(cp.stateReports.map((r) => r.state)).toEqual([
    "creating",
    "running",
    "paused",
    "running",
    "deleted",
  ]);
  expect(host.husks.get("husk-1")).toBe("deleted");
});

test("a stopped husk's backup comes back in the next husk of its thread", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);

  expect(
    await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" }),
  ).toEqual({
    ok: true,
    output: {
      kind: "stop",
      huskId: "husk-1",
      backup: { bytes: 1024, dropped: [] },
    },
  });
  expect(host.husks.get("husk-1")).toBe("stopped");
  // A lifecycle delete keeps the backup.
  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  const restore = { ...spawn, huskId: "husk-2", restoreFrom: "husk-1" };
  expect(await cp.sendJob("chocolate", restore)).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-2", restored: true },
  });
  // The restore used the backup up.
  expect(
    await cp.sendJob("chocolate", { ...restore, huskId: "husk-3" }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-3", restored: false },
  });
});

test("a failed restore fails the spawn with restore-failed and keeps the backup", async () => {
  let failures = 1;
  const host = new FakeHostAgent({
    hostId: "chocolate",
    failRestore: () =>
      failures-- > 0 ? "git fetch origin failed: exit code 128" : undefined,
  });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });

  const restore = { ...spawn, huskId: "husk-2", restoreFrom: "husk-1" };
  expect(await cp.sendJob("chocolate", restore)).toEqual({
    ok: false,
    error: {
      code: "restore-failed",
      message: "git fetch origin failed: exit code 128",
    },
  });
  expect(host.backups.has("husk-1")).toBe(true);
  expect(host.husks.get("husk-2")).toBe("failed");
  expect(cp.stateReports.at(-1)).toMatchObject({
    huskId: "husk-2",
    state: "failed",
    reason: "spawn failed: git fetch origin failed: exit code 128",
  });

  // A retry with a new husk ID restores the kept backup.
  expect(
    await cp.sendJob("chocolate", { ...restore, huskId: "husk-3" }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-3", restored: true },
  });
  expect(host.backups.has("husk-1")).toBe(false);
});

test("a thread delete removes the backup, and a stopped husk cannot stop again", async () => {
  const host = new FakeHostAgent({
    hostId: "chocolate",
    backup: () => ({ bytes: 100, dropped: ["untracked"] }),
  });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  const stop = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  expect(stop.ok && stop.output.kind === "stop" && stop.output.backup).toEqual({
    bytes: 100,
    dropped: ["untracked"],
  });
  const again = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  expect(again.ok || again.error.code).toBe("invalid-state");

  await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" });
  expect(host.backups.has("husk-1")).toBe(false);
  const restore = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  expect(restore.ok && restore.output).toEqual({
    kind: "spawn",
    huskId: "husk-2",
    restored: false,
  });
});

test("a thread delete after a lifecycle delete removes the kept backup", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  expect(host.backups.has("husk-1")).toBe(true);

  expect(
    await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" }),
  ).toEqual({ ok: true, output: { kind: "delete", huskId: "husk-1" } });
  // A delete of a husk the host never had also succeeds.
  expect(
    (await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-9" })).ok,
  ).toBe(true);
  // With keepBackup, a missing husk is still an error.
  const keep = await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-9",
    keepBackup: true,
  });
  expect(keep.ok || keep.error.code).toBe("husk-not-found");

  const restore = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  expect(restore.ok && restore.output).toEqual({
    kind: "spawn",
    huskId: "husk-2",
    restored: false,
  });
});

test("a wake fails with no-capacity until a stop frees room, and the host reports the new capacity", async () => {
  let freeMiB = 2048;
  const capacity = () => ({
    cpus: { total: 4, free: 2 },
    memoryMiB: { total: 4096, free: freeMiB },
    diskGiB: { total: 50, free: 30 },
    gpus: [],
  });
  const host = new FakeHostAgent({
    hostId: "chocolate",
    capacity,
    fail: (job) =>
      job.kind === "wake" && freeMiB < 4096
        ? { code: "no-capacity", message: "no room to set the size back" }
        : undefined,
  });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await settle();
  expect(cp.capacity.get("chocolate")?.memoryMiB.free).toBe(2048);
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });

  const wake = { kind: "wake", huskId: "husk-1" } as const;
  const refused = await cp.sendJob("chocolate", wake);
  expect(refused.ok || refused.error.code).toBe("no-capacity");
  expect(host.husks.get("husk-1")).toBe("stopped");

  // The control plane evicts another husk; the host then has room.
  await cp.sendJob("chocolate", { ...spawn, huskId: "husk-2" });
  freeMiB = 4096;
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-2" });
  await settle();
  expect(cp.capacity.get("chocolate")?.memoryMiB.free).toBe(4096);
  expect((await cp.sendJob("chocolate", wake)).ok).toBe(true);
});

test("a spawn from a template the host does not have fails with no-template until a build makes it", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate", templates: [] });
  const cp = new FakeControlPlane();
  await connect(host, cp);

  expect(await cp.sendJob("chocolate", spawn)).toEqual({
    ok: false,
    error: { code: "no-template", message: "no template template-project-1" },
  });
  const build = await cp.sendJob("chocolate", {
    kind: "build-template",
    project,
    baseCommit: "0123456789abcdef0123456789abcdef01234567",
    secretsVersion: 0,
  });
  const template =
    build.ok && build.output.kind === "build-template"
      ? build.output.template
      : "";
  const result = await cp.sendJob("chocolate", { ...spawn, template });
  expect(result.ok).toBe(true);
});

test("a build gets only a read token for its project's repo, only while it runs, and only on its host", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate", autoComplete: false });
  const other = new FakeHostAgent({ hostId: "vanilla" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await connect(other, cp);
  const build = cp.sendJob(
    "chocolate",
    {
      kind: "build-template",
      project,
      baseCommit: "0123456789abcdef0123456789abcdef01234567",
      secretsVersion: 0,
    },
    "build-1",
  );
  await settle();
  const code = (
    answer: Awaited<ReturnType<FakeHostAgent["requestTurnToken"]>>,
  ) => (answer.ok ? answer.kind : answer.error.code);

  const read = { repo: project.repo, permission: "read" as const };
  expect(code(await host.requestGithubToken("build-1", read))).toBe("github");
  expect(
    code(
      await host.requestGithubToken("build-1", {
        ...read,
        permission: "write",
      }),
    ),
  ).toBe("repo-not-allowed");
  expect(
    code(
      await host.requestGithubToken("build-1", {
        ...read,
        repo: "ceceradio/other",
      }),
    ),
  ).toBe("repo-not-allowed");
  expect(code(await host.requestTurnToken("build-1"))).toBe("no-active-turn");
  expect(code(await other.requestGithubToken("build-1", read))).toBe(
    "no-active-turn",
  );

  host.completeJobs();
  await build;
  expect(code(await host.requestGithubToken("build-1", read))).toBe(
    "no-active-turn",
  );
});

test("a job survives a dropped connection mid-job and runs once", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate", autoComplete: false });
  const cp = new FakeControlPlane();
  await connect(host, cp);

  const result = cp.sendJob("chocolate", spawn, "job-spawn");
  await settle();
  expect(host.runningJobIds).toEqual(["job-spawn"]);

  host.disconnect();
  await settle();
  expect(cp.isConnected("chocolate")).toBe(false);

  // The spawn's clone token request has nowhere to go while the host is offline.
  host.completeJobs();
  await settle();
  expect(cp.results).toHaveLength(0);

  // After reconnecting, the control plane resends the job and the host agent
  // answers with the result it already has instead of spawning again.
  await connect(host, cp);
  expect(await result).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  expect(host.runs.get("job-spawn")).toBe(1);
  expect(cp.stateReports.filter((r) => r.state === "creating")).toHaveLength(0);
});

test("completeJobs again while a spawn waits for its clone token does not run it again", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate", autoComplete: false });
  const cp = new FakeControlPlane();
  await connect(host, cp);

  const result = cp.sendJob("chocolate", spawn, "job-1");
  await settle();
  host.completeJobs();
  host.completeJobs();
  expect(await result).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  await settle();
  expect(cp.results.map((r) => r.result.ok)).toEqual([true]);
  expect(host.husks.get("husk-1")).toBe("running");
});

test("a retried job ID runs once", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate", autoComplete: false });
  const cp = new FakeControlPlane();
  await connect(host, cp);

  const first = cp.sendJob("chocolate", spawn, "job-1");
  const retry = cp.sendJob("chocolate", spawn, "job-1");
  await settle();
  host.completeJobs();
  const late = cp.sendJob("chocolate", spawn, "job-1");

  const results = await Promise.all([first, retry, late]);
  for (const result of results) expect(result.ok).toBe(true);
  expect(host.runs.get("job-1")).toBe(1);
});

test("two stream channels on one connection keep their data apart", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);

  const terminal = cp.openStream("chocolate", {
    kind: "terminal",
    huskId: "husk-1",
    session: "dev",
    cols: 80,
    rows: 24,
  });
  const portal = cp.openStream("chocolate", {
    kind: "portal",
    huskId: "husk-1",
    port: 3000,
  });
  expect(terminal.channelId).not.toBe(portal.channelId);

  const received = { terminal: "", portal: "" };
  const decoder = new TextDecoder();
  terminal.onData = (d) => {
    received.terminal += decoder.decode(d);
  };
  portal.onData = (d) => {
    received.portal += decoder.decode(d);
  };

  const encoder = new TextEncoder();
  for (let i = 0; i < 3; i++) {
    terminal.write(encoder.encode(`t${i};`));
    portal.write(encoder.encode(`GET /${i};`));
  }
  await settle();

  expect(received.terminal).toBe("t0;t1;t2;");
  expect(received.portal).toBe("GET /0;GET /1;GET /2;");
});

test("the host agent keeps the last terminal.resize of a terminal channel, and ignores a resize for another kind", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);

  const terminal = cp.openStream("chocolate", {
    kind: "terminal",
    huskId: "husk-1",
    session: "main",
    cols: 80,
    rows: 24,
  });
  const events = cp.openStream("chocolate", {
    kind: "agent-events",
    huskId: "husk-1",
  });
  await settle();
  expect(host.terminalSizes.get(terminal.channelId)).toEqual({
    cols: 80,
    rows: 24,
  });

  cp.resizeTerminal("chocolate", terminal, 100, 30);
  cp.resizeTerminal("chocolate", terminal, 140, 45);
  cp.resizeTerminal("chocolate", events, 50, 10);
  await settle();

  expect(host.terminalSizes.get(terminal.channelId)).toEqual({
    cols: 140,
    rows: 45,
  });
  expect(host.terminalSizes.has(events.channelId)).toBe(false);
  expect(host.terminalSizes.size).toBe(1);

  // When the channel closes, its entry goes, and a later resize adds nothing.
  terminal.close();
  await settle();
  expect(host.terminalSizes.has(terminal.channelId)).toBe(false);
  cp.resizeTerminal("chocolate", terminal, 60, 20);
  await settle();
  expect(host.terminalSizes.size).toBe(0);
});

test("the control plane sends templates.prune, and the host agent records each list, empty ones too", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await settle();
  expect(host.templatePrunes).toEqual([]);

  const deleted = [crypto.randomUUID(), crypto.randomUUID()];
  cp.pruneTemplates("chocolate", deleted);
  cp.pruneTemplates("chocolate", []);
  cp.pruneTemplates("chocolate", deleted);
  await settle();

  expect(host.templatePrunes).toEqual([deleted, [], deleted]);
});

test("the host agent closes a terminal channel with a reason, and the control plane gets it", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);

  const terminal = cp.openStream("chocolate", {
    kind: "terminal",
    huskId: "husk-1",
    session: "main",
    cols: 80,
    rows: 24,
  });
  const reasons: (string | undefined)[] = [];
  terminal.onClose = (reason) => reasons.push(reason);
  await settle();

  host.closeStream(terminal.channelId, HUSK_PAUSED_REASON);
  await settle();

  expect(reasons).toEqual(["The husk paused."]);
  expect(terminal.closed).toBe(true);
  expect(host.terminalSizes.size).toBe(0);
});

test("a stream channel stops sending at its window until the peer grants credit", () => {
  const frames: Uint8Array[] = [];
  const sender = new StreamChannel(
    1,
    (frame) => frames.push(frame as Uint8Array),
    () => {},
  );
  const extra = 1000;
  sender.write(new Uint8Array(STREAM_INITIAL_WINDOW + extra));

  const sent = () => frames.reduce((sum, f) => sum + f.length - 4, 0);
  expect(sent()).toBe(STREAM_INITIAL_WINDOW);
  expect(sender.bufferedBytes).toBe(extra);

  sender.granted(400);
  expect(sent()).toBe(STREAM_INITIAL_WINDOW + 400);
  sender.granted(600);
  expect(sender.bufferedBytes).toBe(0);
});

test("a receiver closes a channel whose peer overruns its credit", () => {
  const controls: string[] = [];
  const receiver = new StreamChannel(
    1,
    () => {},
    (message) => controls.push(encodeControl(message)),
    true,
  );
  receiver.receive(new Uint8Array(STREAM_INITIAL_WINDOW));
  expect(receiver.closed).toBe(false);
  receiver.receive(new Uint8Array(1));
  expect(receiver.closed).toBe(true);
  expect(controls.at(-1)).toContain("stream.close");
});

test("a dropped connection closes every open channel", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);
  const channel = cp.openStream("chocolate", {
    kind: "agent-events",
    huskId: "husk-1",
  });
  let reason: string | undefined;
  channel.onClose = (r) => {
    reason = r;
  };
  host.disconnect();
  await settle();
  expect(channel.closed).toBe(true);
  expect(reason).toBe("connection dropped");
});

test("token requests from a husk reach the control plane and come back", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);

  const turn = await host.requestTurnToken("husk-1");
  expect(turn.ok && turn.kind === "turn" && turn.token.startsWith("hdt_")).toBe(
    true,
  );
  const github = await host.requestGithubToken("husk-1", {
    repo: "ceceradio/holographic-donkey",
    permission: "write",
  });
  expect(github.ok && github.kind === "github" && github.identity.kind).toBe(
    "creator",
  );
});

test("a spawn asks for a read token for its project's repo before it returns, and fails if the control plane refuses (#64)", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const asked: { huskId: string; request: unknown; results: number }[] = [];
  const cp = new FakeControlPlane({
    tokens: ({ huskId, request }) => {
      asked.push({ huskId, request, results: cp.results.length });
      return huskId === "husk-1"
        ? {
            ok: true,
            kind: "github",
            token: "test-token-not-real",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            identity: { kind: "creator", login: "fake-creator" },
          }
        : {
            ok: false,
            error: { code: "no-active-turn", message: "no turn is running" },
          };
    },
  });
  await connect(host, cp);

  expect(await cp.sendJob("chocolate", spawn, "job-1")).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  const read = { kind: "github", repo: project.repo, permission: "read" };
  // The request came while the spawn still ran: no result had come yet.
  expect(asked).toEqual([{ huskId: "husk-1", request: read, results: 0 }]);

  const refused = await cp.sendJob(
    "chocolate",
    { ...spawn, huskId: "husk-2" },
    "job-2",
  );
  expect(refused).toEqual({
    ok: false,
    error: {
      code: "internal",
      message: `no token to clone ${project.repo}: no turn is running`,
    },
  });
  expect(asked.at(-1)).toEqual({ huskId: "husk-2", request: read, results: 1 });
  expect(host.husks.get("husk-2")).toBe("failed");
  expect(cp.stateReports.at(-1)).toMatchObject({
    huskId: "husk-2",
    state: "failed",
    reason: `spawn failed: no token to clone ${project.repo}: no turn is running`,
  });
});

test("a spawn of a project with no repo asks for no clone token, and runs (#1032)", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const asked: string[] = [];
  const cp = new FakeControlPlane({
    tokens: ({ huskId }) => {
      asked.push(huskId);
      return {
        ok: false,
        error: { code: "project-has-no-repo", message: "no repo" },
      };
    },
  });
  await connect(host, cp);
  const noRepo = {
    ...spawn,
    project: { ...project, repo: null, baseBranch: null },
  };
  expect(await cp.sendJob("chocolate", noRepo, "job-1")).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  expect(asked).toEqual([]);
  expect(host.husks.get("husk-1")).toBe("running");
  // A project with a repo still asks, and the refusal fails its spawn.
  const refused = await cp.sendJob(
    "chocolate",
    { ...spawn, huskId: "husk-2" },
    "job-2",
  );
  expect(refused.ok).toBe(false);
  expect(asked).toEqual(["husk-2"]);
});

test("a build of a project with no repo gets project-has-no-repo for each GitHub token (#1032)", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate", autoComplete: false });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  const build = cp.sendJob(
    "chocolate",
    {
      kind: "build-template",
      project: { ...project, repo: null, baseBranch: null },
      baseCommit: "0123456789abcdef0123456789abcdef01234567",
      secretsVersion: 0,
    },
    "build-1",
  );
  await settle();
  const answer = await host.requestGithubToken("build-1", {
    repo: project.repo,
    permission: "read",
  });
  expect(answer.ok ? answer.kind : answer.error).toEqual({
    code: "project-has-no-repo",
    message: "build build-1 is for a project with no repo",
  });
  host.completeJobs();
  await build;
});

test("env requests reach the control plane and come back with the test's entries", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const seen: string[] = [];
  const cp = new FakeControlPlane({
    env: (request) => {
      seen.push(request.huskId);
      return request.huskId === "husk-1"
        ? {
            ok: true,
            entries: [{ name: "NPM_TOKEN", value: "test-token-not-real" }],
            portalUrl: "https://t-1-p{port}.local/",
            threadId: "t-1",
          }
        : {
            ok: false,
            error: {
              code: "husk-not-found",
              message: "This host has no such husk.",
            },
          };
    },
  });
  await connect(host, cp);

  expect(await host.requestEnv("husk-1")).toEqual({
    ok: true,
    entries: [{ name: "NPM_TOKEN", value: "test-token-not-real" }],
    portalUrl: "https://t-1-p{port}.local/",
    threadId: "t-1",
  });
  expect(await host.requestEnv("husk-2")).toEqual({
    ok: false,
    error: { code: "husk-not-found", message: "This host has no such husk." },
  });
  expect(seen).toEqual(["husk-1", "husk-2"]);
});

test("by default the control plane answers env requests with no entries", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  expect(await host.requestEnv("husk-1")).toEqual({
    ok: true,
    entries: [],
    portalUrl: null,
    threadId: null,
  });
});

test("the fake host agent sends token requests with the turnId a test names, and none without it (#616)", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const seen: TokenRequest["request"][] = [];
  const cp = new FakeControlPlane({
    tokens: ({ request }) => {
      seen.push(request);
      return { ok: false, error: { code: "no-active-turn", message: "none" } };
    },
  });
  await connect(host, cp);
  const github = {
    repo: "ceceradio/holographic-donkey",
    permission: "read" as const,
  };
  await host.requestTurnToken("husk-1");
  await host.requestTurnToken("husk-1", "turn-1");
  await host.requestGithubToken("husk-1", github);
  await host.requestGithubToken("husk-1", github, "turn-2");
  expect(seen).toEqual([
    { kind: "turn" },
    { kind: "turn", turnId: "turn-1" },
    { kind: "github", ...github },
    { kind: "github", ...github, turnId: "turn-2" },
  ]);
  expect("turnId" in (seen[0] as object)).toBe(false);
  expect("turnId" in (seen[2] as object)).toBe(false);
});

test("the fake host agent sends its instance kind in register, vm by default", async () => {
  for (const [instanceKind, expected] of [
    [undefined, "vm"],
    ["container", "container"],
  ] as const) {
    const host = new FakeHostAgent({ hostId: "chocolate", instanceKind });
    const [hostEnd, cpEnd] = createTransportPair();
    const sent: unknown[] = [];
    cpEnd.onFrame = (frame) => {
      if (typeof frame === "string") sent.push(JSON.parse(frame));
    };
    void host.connect(hostEnd);
    await settle();
    expect(sent[0]).toMatchObject({ type: "register", instanceKind: expected });
    host.disconnect();
  }
});

test("a version 17 host agent's register with no instanceKind gets register.rejected from the fake control plane", async () => {
  expect(PROTOCOL_VERSION).toBe(23);
  const cp = new FakeControlPlane();
  const [hostEnd, cpEnd] = createTransportPair();
  cp.accept(cpEnd);
  const received: unknown[] = [];
  let closed = false;
  hostEnd.onFrame = (frame) => {
    if (typeof frame === "string") received.push(JSON.parse(frame));
  };
  hostEnd.onClose = () => {
    closed = true;
  };
  // What a real version 17 host agent sends: no instanceKind.
  hostEnd.send(
    JSON.stringify({
      type: "register",
      hostId: "chocolate",
      hostAgentVersion: "0.0.0-v17",
      protocolVersion: 17,
      husks: [],
    }),
  );
  await settle();
  const rejection: RegisterRejected = {
    type: "register.rejected",
    reason: "incompatible-protocol",
    requiredProtocolVersion: 23,
    message:
      "This control plane needs host protocol version 23, but the host agent speaks version 17. Upgrade the host agent.",
  };
  expect(received).toEqual([rejection]);
  expect(cp.rejections).toEqual([rejection]);
  expect(closed).toBe(true);
  expect(cp.isConnected("chocolate")).toBe(false);
});

test("a host agent with the protocol version before this one is rejected", async () => {
  const host = new FakeHostAgent({
    hostId: "chocolate",
    protocolVersion: PROTOCOL_VERSION - 1,
  });
  const cp = new FakeControlPlane();
  const reply = await connect(host, cp);
  expect(reply.type).toBe("register.rejected");
  expect(PROTOCOL_VERSION).toBe(23);
});

test("the control plane receives each husk.services report the host agent sends", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  host.reportServices("husk-1", servicesReportExamples.everyState);
  host.reportServices("husk-2", servicesReportExamples.configError);
  await settle();

  expect(cp.servicesReports).toEqual([
    {
      type: "husk.services",
      huskId: "husk-1",
      ...servicesReportExamples.everyState,
      at: expect.any(String),
    },
    {
      type: "husk.services",
      huskId: "husk-2",
      ...servicesReportExamples.configError,
      at: expect.any(String),
    },
  ]);
  expect(cp.stateReports).toEqual([]);
});

test("a host agent with an incompatible protocol version is rejected with a clear message", async () => {
  const host = new FakeHostAgent({
    hostId: "chocolate",
    protocolVersion: PROTOCOL_VERSION + 1,
  });
  const cp = new FakeControlPlane();
  const reply = await connect(host, cp);
  await settle();

  expect(reply).toEqual({
    type: "register.rejected",
    reason: "incompatible-protocol",
    requiredProtocolVersion: PROTOCOL_VERSION,
    message: `This control plane needs host protocol version ${PROTOCOL_VERSION}, but the host agent speaks version ${PROTOCOL_VERSION + 1}. Upgrade the control plane, or run an older host agent.`,
  });
  expect(host.connected).toBe(false);
  expect(cp.isConnected("chocolate")).toBe(false);
});

test("an older host agent is told to upgrade", () => {
  const check = checkProtocolVersion(1, 2);
  expect(check).toEqual({
    ok: false,
    message:
      "This control plane needs host protocol version 2, but the host agent speaks version 1. Upgrade the host agent.",
  });
});

test("a job still running when the host reconnects runs once", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate", autoComplete: false });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  const result = cp.sendJob("chocolate", spawn, "job-running");
  await settle();
  host.disconnect();
  await settle();

  await connect(host, cp);
  await settle();
  expect(host.runningJobIds).toEqual(["job-running"]);
  host.completeJobs();
  expect((await result).ok).toBe(true);
  expect(host.runs.get("job-running")).toBe(1);
});

test("a lost job.ack leads to one resent result and no rerun", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  // A control plane that answers by hand and never acks.
  const [hostEnd, rawCp] = createTransportPair();
  const fromHost: string[] = [];
  rawCp.onFrame = (frame) => {
    fromHost.push(frame as string);
    answerToken(rawCp, frame);
  };
  const registered = host.connect(hostEnd);
  await settle();
  rawCp.send(
    encodeControl({ type: "register.accepted", heartbeatIntervalMs: 10000 }),
  );
  await registered;
  rawCp.send(encodeControl({ type: "job", jobId: "job-noack", job: spawn }));
  await settle();
  expect(fromHost.filter((f) => f.includes('"job.result"'))).toHaveLength(1);
  host.disconnect();
  await settle();

  const cp = new FakeControlPlane();
  await connect(host, cp);
  await settle();
  expect(cp.results.map((r) => r.jobId)).toEqual(["job-noack"]);
  expect(host.runs.get("job-noack")).toBe(1);

  // Once acked, the result is not sent again on the next reconnect.
  host.disconnect();
  await settle();
  await connect(host, cp);
  await settle();
  expect(cp.results).toHaveLength(1);
});

test("an open for a channel ID already used on the connection is refused", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const [hostEnd, rawCp] = createTransportPair();
  const closes: string[] = [];
  const echoed: number[] = [];
  rawCp.onFrame = (frame) => {
    answerToken(rawCp, frame);
    if (typeof frame === "string") {
      if (frame.includes('"stream.close"')) closes.push(frame);
    } else {
      echoed.push(decodeStreamFrame(frame).channelId);
    }
  };
  const registered = host.connect(hostEnd);
  await settle();
  rawCp.send(
    encodeControl({ type: "register.accepted", heartbeatIntervalMs: 10000 }),
  );
  await registered;
  rawCp.send(encodeControl({ type: "job", jobId: "j", job: spawn }));
  await settle();

  const open = {
    type: "stream.open",
    kind: "portal",
    channelId: 5,
    huskId: "husk-1",
    port: 3000,
  } as const;
  rawCp.send(encodeControl(open));
  rawCp.send(encodeControl({ type: "stream.close", channelId: 5 }));
  rawCp.send(encodeControl(open));
  await settle();
  expect(closes).toHaveLength(1);
  expect(closes[0]).toContain("already used");

  // Data for channel 5 no longer reaches anything on the host.
  rawCp.send(encodeStreamFrame(5, new Uint8Array([1, 2, 3])));
  await settle();
  expect(echoed).toEqual([]);
  expect(host.connected).toBe(true);
});

test("close discards data waiting for credit; onDrain says when it is safe to close", () => {
  const frames: Uint8Array[] = [];
  const sent = () => frames.reduce((sum, f) => sum + f.length - 4, 0);
  const channel = new StreamChannel(
    1,
    (frame) => frames.push(frame as Uint8Array),
    () => {},
  );
  let drained = false;
  channel.onDrain = () => {
    drained = true;
  };
  channel.write(new Uint8Array(STREAM_INITIAL_WINDOW + 100));
  expect(drained).toBe(false);
  channel.granted(100);
  expect(drained).toBe(true);
  expect(sent()).toBe(STREAM_INITIAL_WINDOW + 100);

  const discarding = new StreamChannel(
    1,
    () => {},
    () => {},
  );
  discarding.write(new Uint8Array(STREAM_INITIAL_WINDOW + 100));
  discarding.close();
  expect(discarding.bufferedBytes).toBe(0);
});

describe("turns over an agent-events channel", () => {
  afterEach(() => jest.useRealTimers());

  async function setup(
    options: {
      detachTimeoutMs?: number;
      turnStartFields?: readonly string[] | null;
      harnesses?: RunnerHarness[];
    } = {},
  ) {
    const runner = new FakeAgentRunner({
      autoComplete: false,
      detachTimeoutMs: options.detachTimeoutMs,
      turnStartFields: options.turnStartFields,
      harnesses: options.harnesses,
    });
    const host = new FakeHostAgent({
      hostId: "chocolate",
      onStream: (open, channel) => {
        if (open.kind === "agent-events") runner.attach(channel);
      },
    });
    const cp = new FakeControlPlane();
    await connect(host, cp);
    await cp.sendJob("chocolate", spawn);
    return { runner, host, cp };
  }

  function openEvents(cp: FakeControlPlane) {
    const channel = cp.openStream("chocolate", {
      kind: "agent-events",
      huskId: "husk-1",
    });
    const received: AgentRunnerOutputLine[] = [];
    const lines = new LineDecoder();
    channel.onData = (data) => {
      for (const line of lines.push(data)) {
        received.push(AgentRunnerOutputLineSchema.parse(JSON.parse(line)));
      }
    };
    return { channel, received };
  }

  const start: TurnStart = {
    type: "turn.start",
    threadId: "thread-1",
    turnId: "turn-1",
    senderUserId: "user-alice",
    text: "Fix the login bug",
    resumeSessionId: null,
    model: null,
    ghToken: null,
  };

  test("a dropped channel keeps the turn running, replays missed events, and fails after detachTimeoutMs", async () => {
    // The detach window runs on a fake clock, so a slow event loop under CPU
    // load cannot end it before a check. Fake timers also stop the setTimeout
    // in settle(), so this test drains the transport with setImmediate.
    jest.useFakeTimers();
    const settle = async () => {
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    };
    const { runner, host, cp } = await setup({ detachTimeoutMs: 60 });
    const first = openEvents(cp);
    first.channel.write(encodeLine(start));
    await settle();
    runner.pushEvent("turn-1", { type: "system", subtype: "status" });
    await settle();
    expect(runner.running.has("turn-1")).toBe(true);
    expect(first.received.map((e) => e.type)).toEqual([
      "turn.started",
      "turn.event",
    ]);

    host.disconnect();
    await settle();
    // The runner keeps the turn alive during the detach window and buffers events.
    jest.advanceTimersByTime(59);
    expect(runner.running.has("turn-1")).toBe(true);
    runner.pushEvent("turn-1", {
      type: "system",
      subtype: "status",
      status: "while-away",
    });

    await connect(host, cp);
    const second = openEvents(cp);
    second.channel.write(
      encodeLine({
        type: "turn.resume",
        turns: [{ turnId: "turn-1", afterSeq: 1 }],
      }),
    );
    await settle();
    expect(second.received).toEqual([
      {
        type: "turn.event",
        turnId: "turn-1",
        seq: 2,
        event: { type: "system", subtype: "status", status: "while-away" },
      },
    ]);

    // Disconnect again and let detachTimeoutMs expire.
    host.disconnect();
    await settle();
    jest.advanceTimersByTime(59);
    expect(runner.running.has("turn-1")).toBe(true);
    jest.advanceTimersByTime(1);
    expect(runner.running.size).toBe(0);

    await connect(host, cp);
    const third = openEvents(cp);
    third.channel.write(
      encodeLine({
        type: "turn.resume",
        turns: [{ turnId: "turn-1", afterSeq: 2 }],
      }),
    );
    await settle();
    const failed: AgentRunnerOutput = {
      type: "turn.ended",
      turnId: "turn-1",
      outcome: { status: "failed", reason: AGENT_EVENTS_CLOSED_REASON },
    };
    expect(third.received).toEqual([failed]);

    // A resent turn.start for an ended turn answers with its outcome again.
    third.channel.write(encodeLine(start));
    await settle();
    expect(third.received).toEqual([failed, failed]);
    expect(runner.starts.get("turn-1")).toBe(1);

    // After turn.ack, a new channel gets nothing resent.
    third.channel.write(encodeLine({ type: "turn.ack", turnId: "turn-1" }));
    await settle();
    third.channel.close();
    const fourth = openEvents(cp);
    fourth.channel.write(encodeLine({ type: "turn.resume", turns: [] }));
    await settle();
    expect(fourth.received).toEqual([]);
  });

  test("a new runner answers runner.hello with the fields it accepts and starts a turn with effort", async () => {
    const { runner, cp } = await setup();
    const events = openEvents(cp);
    events.channel.write(encodeLine({ type: "runner.hello" }));
    events.channel.write(encodeLine({ type: "turn.resume", turns: [] }));
    events.channel.write(encodeLine({ ...start, effort: "high" }));
    await settle();
    expect(runner.hellos).toBe(1);
    expect(events.received.map((m) => m.type)).toEqual([
      "runner.accepts",
      "turn.started",
    ]);
    expect(events.received[0]).toEqual({
      type: "runner.accepts",
      turnStartFields: [
        "effort",
        "turnIdEnv",
        "integrations",
        "harness",
        "seed",
      ],
    });
    expect(runner.efforts.get("turn-1")).toBe("high");
    expect(runner.refusedStarts).toEqual([]);
  });

  test("a runner records the integrations of each turn.start, and a runner that does not accept them refuses the start (#493)", async () => {
    const { runner, cp } = await setup();
    const events = openEvents(cp);
    events.channel.write(encodeLine({ type: "runner.hello" }));
    events.channel.write(encodeLine({ type: "turn.resume", turns: [] }));
    events.channel.write(
      encodeLine({ ...start, integrations: ["notion", "discord"] }),
    );
    events.channel.write(encodeLine({ ...start, turnId: "turn-2" }));
    await settle();
    expect(runner.integrations.get("turn-1")).toEqual(["notion", "discord"]);
    expect(runner.integrations.has("turn-2")).toBe(true);
    expect(runner.integrations.get("turn-2")).toBeUndefined();
    expect(runner.refusedStarts).toEqual([]);

    const older = await setup({ turnStartFields: ["effort", "turnIdEnv"] });
    const olderEvents = openEvents(older.cp);
    olderEvents.channel.write(encodeLine({ type: "runner.hello" }));
    olderEvents.channel.write(encodeLine({ type: "turn.resume", turns: [] }));
    olderEvents.channel.write(encodeLine({ ...start, integrations: ["amp"] }));
    await settle();
    expect(older.runner.refusedStarts).toEqual(["turn-1"]);
    expect(older.runner.integrations.has("turn-1")).toBe(false);
  });

  test("a runner reports its harnesses, starts a turn of each, and refuses a harness it does not list (#1062)", async () => {
    const opencode: RunnerHarness = {
      id: "opencode",
      capabilities: {
        ...CLAUDE_CODE_CAPABILITIES,
        subscriptionCredential: false,
        projectMcpJson: false,
        worktreeSubagents: false,
        efforts: ["high", "max"],
      },
    };
    const { runner, cp } = await setup({
      harnesses: [
        { id: "claude-code", capabilities: CLAUDE_CODE_CAPABILITIES },
        opencode,
      ],
    });
    const events = openEvents(cp);
    events.channel.write(encodeLine({ type: "runner.hello" }));
    events.channel.write(encodeLine({ type: "turn.resume", turns: [] }));
    events.channel.write(encodeLine({ ...start, harness: "opencode" }));
    events.channel.write(encodeLine({ ...start, turnId: "turn-2" }));
    events.channel.write(
      encodeLine({ ...start, turnId: "turn-3", harness: "pi" }),
    );
    await settle();
    expect(events.received[0]).toEqual({
      type: "runner.accepts",
      turnStartFields: [
        "effort",
        "turnIdEnv",
        "integrations",
        "harness",
        "seed",
      ],
      harnesses: [
        { id: "claude-code", capabilities: CLAUDE_CODE_CAPABILITIES },
        opencode,
      ],
    });
    expect(runner.harnesses.get("turn-1")).toBe("opencode");
    expect(runner.harnesses.get("turn-2")).toBe("claude-code");
    expect(runner.refusedStarts).toEqual(["turn-3"]);

    // A runner before #1062 reports no harnesses and runs only claude-code.
    const older = await setup();
    const olderEvents = openEvents(older.cp);
    olderEvents.channel.write(encodeLine({ type: "runner.hello" }));
    olderEvents.channel.write(encodeLine({ type: "turn.resume", turns: [] }));
    olderEvents.channel.write(encodeLine({ ...start, harness: "opencode" }));
    olderEvents.channel.write(
      encodeLine({ ...start, turnId: "turn-2", harness: "claude-code" }),
    );
    await settle();
    expect(olderEvents.received[0]).toEqual({
      type: "runner.accepts",
      turnStartFields: [
        "effort",
        "turnIdEnv",
        "integrations",
        "harness",
        "seed",
      ],
    });
    expect(older.runner.refusedStarts).toEqual(["turn-1"]);
    expect(older.runner.harnesses.get("turn-2")).toBe("claude-code");
  });

  test("an old runner sends no report and ignores a turn.start with effort, but starts one without it", async () => {
    const { runner, cp } = await setup({ turnStartFields: null });
    const events = openEvents(cp);
    events.channel.write(encodeLine({ type: "runner.hello" }));
    events.channel.write(encodeLine({ type: "turn.resume", turns: [] }));
    const withEffort: TurnStart = { ...start, effort: "high" };
    events.channel.write(encodeLine(withEffort));
    await settle();
    expect(runner.hellos).toBe(1);
    expect(events.received).toEqual([]);
    expect(runner.refusedStarts).toEqual(["turn-1"]);
    expect(runner.starts.has("turn-1")).toBe(false);

    // No report counts as no optional fields, so the control plane leaves effort out.
    events.channel.write(encodeLine(withAcceptedFields(withEffort, [])));
    await settle();
    expect(events.received.map((m) => m.type)).toEqual(["turn.started"]);
    expect(runner.starts.get("turn-1")).toBe(1);
    expect(runner.efforts.get("turn-1")).toBeUndefined();
  });

  test("a runner that reports no fields says so and refuses effort", async () => {
    const { runner, cp } = await setup({ turnStartFields: [] });
    const events = openEvents(cp);
    events.channel.write(encodeLine({ type: "runner.hello" }));
    events.channel.write(encodeLine({ ...start, effort: "low" }));
    await settle();
    expect(events.received).toEqual([
      { type: "runner.accepts", turnStartFields: [] },
    ]);
    expect(runner.refusedStarts).toEqual(["turn-1"]);
  });

  test("turn.stop ends a running turn with its outcome and ignores other turns", async () => {
    const { runner, cp } = await setup();
    const events = openEvents(cp);
    events.channel.write(encodeLine(start));
    events.channel.write(
      encodeLine({
        ...start,
        turnId: "turn-2",
        senderUserId: "user-bob",
        model: "haiku",
        effort: "xhigh",
      }),
    );
    await settle();
    expect([...runner.running].sort()).toEqual(["turn-1", "turn-2"]);
    expect(runner.efforts).toEqual(
      new Map([
        ["turn-1", undefined],
        ["turn-2", "xhigh"],
      ]),
    );
    expect(runner.models).toEqual(
      new Map([
        ["turn-1", null],
        ["turn-2", "haiku"],
      ]),
    );

    const failed = { status: "failed", reason: "credential rejected" } as const;
    events.channel.write(
      encodeLine({ type: "turn.stop", turnId: "turn-1", outcome: failed }),
    );
    events.channel.write(
      encodeLine({
        type: "turn.stop",
        turnId: "turn-2",
        outcome: { status: "cancelled" },
      }),
    );
    // A stop for an unknown or already ended turn changes nothing.
    events.channel.write(
      encodeLine({
        type: "turn.stop",
        turnId: "turn-1",
        outcome: { status: "cancelled" },
      }),
    );
    events.channel.write(
      encodeLine({
        type: "turn.stop",
        turnId: "turn-9",
        outcome: { status: "cancelled" },
      }),
    );
    await settle();

    expect(runner.running.size).toBe(0);
    expect(events.received.filter((e) => e.type === "turn.ended")).toEqual([
      { type: "turn.ended", turnId: "turn-1", outcome: failed },
      {
        type: "turn.ended",
        turnId: "turn-2",
        outcome: { status: "cancelled" },
      },
    ]);
  });

  test("a resent turn.start for a running turn starts nothing", async () => {
    const { runner, cp } = await setup();
    const events = openEvents(cp);
    events.channel.write(encodeLine(start));
    events.channel.write(encodeLine(start));
    await settle();
    expect(runner.starts.get("turn-1")).toBe(1);
    runner.finishTurns();
    await settle();
    expect(events.received.map((e) => e.type)).toEqual([
      "turn.started",
      "turn.ended",
    ]);
  });

  test("turn.resume without a running turn stops it and sends turn.ended", async () => {
    const { runner, cp } = await setup();
    const first = openEvents(cp);
    first.channel.write(encodeLine(start));
    await settle();
    expect(runner.running.has("turn-1")).toBe(true);
    first.channel.close();
    await settle();
    expect(runner.running.has("turn-1")).toBe(true);

    const second = openEvents(cp);
    second.channel.write(encodeLine({ type: "turn.resume", turns: [] }));
    await settle();
    expect(runner.running.size).toBe(0);
    expect(second.received).toEqual([
      {
        type: "turn.ended",
        turnId: "turn-1",
        outcome: { status: "failed", reason: AGENT_EVENTS_CLOSED_REASON },
      },
    ]);
  });
});

test("LineDecoder joins a line split across frames, including inside a UTF-8 character", () => {
  const bytes = new TextEncoder().encode('{"text":"café ☕"}\n{"n":2}\n');
  const e = bytes.indexOf(0xc3); // first byte of the 2-byte "é"
  const cup = bytes.indexOf(0xe2); // first byte of the 3-byte "☕"
  const newline = bytes.indexOf(0x0a);
  const cuts = [3, e + 1, cup + 1, cup + 2, newline + 3, bytes.length - 1];
  const decoder = new LineDecoder();
  const lines: string[] = [];
  let from = 0;
  for (const to of [...cuts, bytes.length]) {
    const got = decoder.push(bytes.subarray(from, to));
    if (to <= newline) expect(got).toEqual([]);
    lines.push(...got);
    from = to;
  }
  expect(lines).toEqual(['{"text":"café ☕"}', '{"n":2}']);
});
