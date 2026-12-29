import { afterEach, expect, test } from "bun:test";
import type { Job, JobError } from "@holographic-donkey/protocol";
// Only for the text check below: the server does not import the host agent.
import { RESTARTED_RESULT } from "../../host-agent/src/job-store.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
} from "./test/harness.ts";
import { CUT_SPAWN_MESSAGES, Turns } from "./turns.ts";

// #937: the server spawns one more time when a host agent restart cut the
// spawn. The triggers are the host agent's restart result, a result over
// another host connection, and an `incus start` that a signal ended.

const REPO = "scratch-org/scratch-repo";
const RESTARTED =
  "The host agent restarted while the job ran, so the job may be incomplete.";

let h: Harness;
afterEach(() => h?.close());

async function setup() {
  h = await startServer();
  const alice = await activeUser(h, "alice", { admin: true });
  h.github.reach.set("alice-gh", [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await alice.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state") as string;
  await alice.client.req(
    "GET",
    `/api/github/callback?code=alice-gh-oauthcode&state=${state}`,
  );
  await alice.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-test-token-not-real",
  });
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
  });
  expect(project.status).toBe(201);
  const thread = await alice.client.req("POST", "/api/threads", {
    projectId: project.body.project.id,
  });
  return { alice, threadId: thread.body.thread.id as string };
}

type Spawn = Extract<Job, { kind: "spawn" }>;

/**
 * A host that records each job. `failSpawn` gets the number of the spawn,
 * from 1, and can fail it.
 */
async function host(
  options: {
    failSpawn?: (n: number) => JobError | undefined;
    hold?: (job: Job) => boolean;
  } = {},
) {
  const jobs: Job[] = [];
  let spawns = 0;
  const connected = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
    host: {
      fail: (job) => {
        jobs.push(job);
        if (job.kind !== "spawn") return undefined;
        spawns++;
        return options.failSpawn?.(spawns);
      },
      hold: options.hold,
      // Room for many husks: a failed husk keeps its room until the host
      // reports capacity again, and the fake reports none after a spawn.
      capacity: {
        cpus: { total: 64, free: 64 },
        memoryMiB: { total: 262_144, free: 262_144 },
        diskGiB: { total: 1000, free: 1000 },
        gpus: [],
      },
    },
  });
  const spawnJobs = () =>
    jobs.filter((job): job is Spawn => job.kind === "spawn");
  return { ...connected, jobs, spawnJobs };
}

const send = (user: ActiveUser, threadId: string) =>
  user.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId: crypto.randomUUID(),
    text: "Go",
  });

const lastTurn = async (user: ActiveUser, threadId: string) =>
  (
    await user.client.req("GET", `/api/threads/${threadId}/turns`)
  ).body.turns.at(-1);

const retriedAt = async (threadId: string) =>
  (
    await h.db.query("SELECT spawn_retried_at FROM threads WHERE id = $1", [
      threadId,
    ])
  )[0]?.spawn_retried_at ?? null;

const huskStates = async (threadId: string) =>
  Object.fromEntries(
    (
      await h.db.query("SELECT id, state FROM husks WHERE thread_id = $1", [
        threadId,
      ])
    ).map((row) => [row.id as string, row.state as string]),
  );

const internal = (message: string): JobError => ({ code: "internal", message });

test("the cut-spawn texts are the host agent's restart result and the signal exits of incus start", () => {
  expect(RESTARTED_RESULT).toEqual({
    ok: false,
    error: { code: "internal", message: RESTARTED },
  });
  expect([...CUT_SPAWN_MESSAGES]).toEqual([
    RESTARTED,
    "incus start failed: exit code 143",
    "incus start failed: exit code 137",
  ]);
});

for (const message of [
  RESTARTED,
  "incus start failed: exit code 143",
  "incus start failed: exit code 137",
]) {
  test(`a spawn that fails with "${message}" spawns one more time with a new husk ID, and the failed husk is deleted`, async () => {
    const { alice, threadId } = await setup();
    const fake = await host({
      failSpawn: (n) => (n === 1 ? internal(message) : undefined),
    });
    await send(alice, threadId);
    await until(
      async () => (await lastTurn(alice, threadId))?.status === "running",
    );
    const [first, second, ...more] = fake.spawnJobs();
    expect(more).toEqual([]);
    expect(second?.huskId).not.toBe(first?.huskId);
    // The failed husk holds room on the host, so the server deletes it.
    expect(fake.jobs).toContainEqual({
      kind: "delete",
      huskId: first?.huskId as string,
    });
    expect(await huskStates(threadId)).toEqual({
      [first?.huskId as string]: "deleted",
      [second?.huskId as string]: "running",
    });
    // The spawn that works clears the retry, so a later cut gets one again.
    expect(await retriedAt(threadId)).toBeNull();
  });
}

test("a spawn result that comes over a new host connection spawns one more time", async () => {
  const { alice, threadId } = await setup();
  let holding = true;
  const fake = await host({
    hold: (job) => job.kind === "spawn" && holding,
    // A failure that is not a cut text, so only the connection triggers.
    failSpawn: (n) => (n === 1 ? internal("test spawn broke") : undefined),
  });
  await send(alice, threadId);
  await until(() =>
    fake.agent.runningJobIds.some((id) => id.startsWith("spawn:")),
  );
  // The host agent restarts while the spawn runs: it registers again on a
  // new connection, and sends the result there.
  fake.agent.disconnect();
  await until(() => !h.app.services.hub.isConnected("host-1"));
  await fake.connect();
  holding = false;
  fake.agent.completeJobs();
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const [first, second, ...more] = fake.spawnJobs();
  expect(more).toEqual([]);
  expect(second?.huskId).not.toBe(first?.huskId);
  expect((await huskStates(threadId))[first?.huskId as string]).toBe("deleted");
});

test("a spawn result over the connection of the job does not spawn again", async () => {
  const { alice, threadId } = await setup();
  let holding = true;
  const fake = await host({
    hold: (job) => job.kind === "spawn" && holding,
    failSpawn: (n) => (n === 1 ? internal("test spawn broke") : undefined),
  });
  await send(alice, threadId);
  await until(() =>
    fake.agent.runningJobIds.some((id) => id.startsWith("spawn:")),
  );
  holding = false;
  fake.agent.completeJobs();
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "failed",
  );
  expect(fake.spawnJobs()).toHaveLength(1);
});

test("a retry that is also cut fails the turn as before, with no third spawn, and clears the retry", async () => {
  const { alice, threadId } = await setup();
  const fake = await host({
    failSpawn: () => internal("incus start failed: exit code 143"),
  });
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "failed",
  );
  await h.app.services.turns.idle();
  expect((await lastTurn(alice, threadId)).reason).toBe(
    "The husk did not start: incus start failed: exit code 143",
  );
  expect(fake.spawnJobs()).toHaveLength(2);
  expect(await retriedAt(threadId)).toBeNull();

  // The next turn gets one retry again.
  await send(alice, threadId);
  await until(async () => {
    const turns = (
      await alice.client.req("GET", `/api/threads/${threadId}/turns`)
    ).body.turns;
    return turns.length === 2 && turns[1].status === "failed";
  });
  await h.app.services.turns.idle();
  expect(fake.spawnJobs()).toHaveLength(4);
});

for (const error of [
  internal("test spawn broke"),
  internal("incus start failed: exit code 1"),
  { code: "invalid-state", message: "incus start failed: exit code 143" },
] satisfies JobError[]) {
  test(`a spawn that fails with ${error.code} "${error.message}" does not spawn again`, async () => {
    const { alice, threadId } = await setup();
    const fake = await host({ failSpawn: () => error });
    await send(alice, threadId);
    await until(
      async () => (await lastTurn(alice, threadId))?.status === "failed",
    );
    await h.app.services.turns.idle();
    expect((await lastTurn(alice, threadId)).reason).toBe(
      `The husk did not start: ${error.message}`,
    );
    expect(fake.spawnJobs()).toHaveLength(1);
    expect(fake.jobs.filter((job) => job.kind === "delete")).toEqual([]);
    expect(await retriedAt(threadId)).toBeNull();
  });
}

test("a no-capacity spawn waits for room and is not the retry", async () => {
  const { alice, threadId } = await setup();
  const fake = await host({
    failSpawn: (n) =>
      n === 1
        ? { code: "no-capacity", message: "test no-capacity" }
        : n === 2
          ? internal("incus start failed: exit code 143")
          : undefined,
  });
  await send(alice, threadId);
  await until(async () => {
    h.app.services.turns.kickWaiting();
    return (await lastTurn(alice, threadId))?.status === "running";
  });
  // no-capacity, then the cut, then its one retry.
  expect(fake.spawnJobs()).toHaveLength(3);
});

test("the retry survives a server restart: a cut after the restart fails the turn with no third spawn", async () => {
  const { alice, threadId } = await setup();
  const state = { noRoom: 1_000 };
  const fake = await host({
    failSpawn: (n) => {
      // The retry waits for room until the restart.
      if (n >= 2 && state.noRoom > 0) {
        state.noRoom--;
        return { code: "no-capacity", message: "test no-capacity" };
      }
      return internal("incus start failed: exit code 143");
    },
  });
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.waiting === "room",
  );
  const old = h.app.services.turns;
  await old.idle();
  expect(await retriedAt(threadId)).not.toBeNull();
  const before = fake.spawnJobs().length;
  // The restart: the old server does no more work, and a new one with no
  // memory of the thread reads the same database.
  old.kick = () => {};
  const s = h.app.services;
  const restarted = new Turns({
    db: s.db,
    box: s.box,
    hub: s.hub,
    events: s.events,
    log: s.log,
    github: s.github,
    githubConnections: undefined as never,
    settings: s.config.lifecycle,
    agentLimits: s.config.agentLimits,
    templates: s.templates,
    secretValues: (threadId) => s.secrets.valuesFor(threadId),
    now: s.now,
  });
  try {
    state.noRoom = 0;
    restarted.kick(threadId);
    await until(
      async () => (await lastTurn(alice, threadId))?.status === "failed",
    );
    await restarted.idle();
    // One more spawn after the restart, and it is cut: no retry for it.
    expect(fake.spawnJobs()).toHaveLength(before + 1);
    expect((await lastTurn(alice, threadId)).reason).toBe(
      "The husk did not start: incus start failed: exit code 143",
    );
  } finally {
    restarted.close();
  }
});
