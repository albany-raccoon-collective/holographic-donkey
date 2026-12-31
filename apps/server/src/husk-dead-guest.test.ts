import { afterEach, expect, test } from "bun:test";
import type {
  ClaudeCodeEvent,
  Job,
  JobError,
} from "@holographic-donkey/protocol";
import type { LifecycleSettings } from "./config.ts";
import { NO_BACKUP_DELETE_REASON } from "./husks.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
} from "./test/harness.ts";

// A husk whose guest does not answer (#1052) against FakeHostAgent: its stop
// succeeds with no backup, its delete with keepBackup fails with
// invalid-state, and the sweeper stops its tries after 3 failures.

const REPO = "scratch-org/scratch-repo";
const SHORT: Partial<LifecycleSettings> = {
  pauseAfterWorkMs: 1_000,
  pauseAfterInteractionMs: 2_000,
  stopAfterMs: 30_000,
  deleteAfterMs: 60_000,
  evictionWindowMs: 5_000,
};

let h: Harness;
afterEach(() => h?.close());

async function setup() {
  h = await startServer({ lifecycle: SHORT });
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
  const newThread = async () => {
    const reply = await alice.client.req("POST", "/api/threads", {
      projectId: project.body.project.id,
    });
    return reply.body.thread.id as string;
  };
  return { alice, newThread };
}

/** A host whose jobs are recorded. `fail` fails a job, as FakeHostAgent's does. */
async function host(fail?: (job: Job) => JobError | undefined) {
  const jobs: Job[] = [];
  const connected = await connectHost(h, "host-1", {
    runner: {
      autoComplete: false,
      events: () => [
        {
          type: "system",
          subtype: "init",
          session_id: "session-abc",
          model: "claude",
        } satisfies ClaudeCodeEvent,
      ],
    },
    host: {
      fail: (job) => {
        jobs.push(job);
        return fail?.(job);
      },
    },
  });
  const finish = () => {
    for (const runner of connected.runners.values()) runner.finishTurns();
  };
  return { ...connected, jobs, finish };
}

type Fake = Awaited<ReturnType<typeof host>>;

const send = (user: ActiveUser, threadId: string) =>
  user.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId: crypto.randomUUID(),
    text: "Go",
  });

const lastTurn = async (user: ActiveUser, threadId: string) =>
  (
    await user.client.req("GET", `/api/threads/${threadId}/turns`)
  ).body.turns.at(-1);

const huskRow = async (huskId: string) =>
  (
    await h.db.query("SELECT id, state, reason FROM husks WHERE id = $1", [
      huskId,
    ])
  )[0] as { id: string; state: string; reason: string | null };

const newestHusk = async (threadId: string) =>
  (
    await h.db.query(
      "SELECT id, state FROM husks WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1",
      [threadId],
    )
  )[0] as { id: string; state: string };

const sweep = () => h.app.services.turns.husks.sweep();

const kinds = (jobs: Job[], huskId: string) =>
  jobs
    .filter((job) => "huskId" in job && job.huskId === huskId)
    .map((job) => job.kind);

/** Runs a turn to completion, then sweeps until the husk is paused. */
async function pausedThread(alice: ActiveUser, threadId: string, fake: Fake) {
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  await h.app.services.turns.idle();
  h.advance(2_500);
  await sweep();
  const husk = await newestHusk(threadId);
  expect(husk.state).toBe("paused");
  return husk.id;
}

/** A husk row for the thread on host-1, made `ageMs` before now, with no turn. */
async function insertHusk(threadId: string, state: string, ageMs: number) {
  const id = crypto.randomUUID();
  const at = new Date(h.clock.t - ageMs);
  // created_at has the database's default clock, as for a spawned husk.
  await h.db.query(
    `INSERT INTO husks (id, thread_id, host_id, state, last_work_at, last_interaction_at, created_at)
     VALUES ($1, $2, 'host-1', $3, $4, $4, now() - make_interval(secs => $5))`,
    [id, threadId, state, at, ageMs / 1000],
  );
  return id;
}

/** The host agent's refusal of a delete with keepBackup of a husk that stopped with no backup. */
const UNBACKED = (job: Job): JobError | undefined =>
  job.kind === "delete" && job.keepBackup
    ? {
        code: "invalid-state",
        message: `husk ${job.huskId} stopped while its guest did not answer, so no backup has its work`,
      }
    : undefined;

const deleteHusk = (user: ActiveUser, threadId: string) =>
  user.client.req("POST", `/api/threads/${threadId}/delete-husk`, {});

const noticesOf = async (threadId: string) =>
  (
    await h.db.query<{ message: string }>(
      "SELECT message FROM thread_notices WHERE thread_id = $1 ORDER BY id",
      [threadId],
    )
  ).map((row) => row.message);

const deletes = (jobs: Job[], huskId: string) =>
  jobs.filter((job) => job.kind === "delete" && job.huskId === huskId);

test("Delete husk of a stopped husk with no backup, on which no turn ran, deletes it without keepBackup (#1052)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host(UNBACKED);
  const threadId = await newThread();
  const huskId = await insertHusk(threadId, "stopped", 10_000);
  fake.agent.husks.set(huskId, "stopped");
  expect((await deleteHusk(alice, threadId)).status).toBe(202);
  await h.app.services.turns.idle();
  expect(deletes(fake.jobs, huskId)).toEqual([
    { kind: "delete", huskId, keepBackup: true },
    { kind: "delete", huskId },
  ]);
  expect(fake.agent.husks.get(huskId)).toBe("deleted");
  expect((await huskRow(huskId)).state).toBe("deleted");
  expect(await noticesOf(threadId)).toEqual([]);
});

test("Delete husk of a paused husk whose guest does not answer, on which a turn ran, keeps the stopped VM and gives a clear reason (#1052)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host(UNBACKED);
  const threadId = await newThread();
  const huskId = await pausedThread(alice, threadId, fake);
  expect((await deleteHusk(alice, threadId)).status).toBe(202);
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, huskId).slice(-2)).toEqual(["stop", "delete"]);
  expect(deletes(fake.jobs, huskId)).toEqual([
    { kind: "delete", huskId, keepBackup: true },
  ]);
  expect(fake.agent.husks.get(huskId)).toBe("stopped");
  expect((await huskRow(huskId)).state).toBe("stopped");
  expect(await noticesOf(threadId)).toEqual([
    `The host did not delete the husk. The husk did not delete: ${NO_BACKUP_DELETE_REASON}`,
  ]);
});

test("a stopped husk with no backup that holds restored work is not deleted without keepBackup, also if no turn ran on it (#1052)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host(UNBACKED);
  const threadId = await newThread();
  const huskId = await insertHusk(threadId, "stopped", 10_000);
  await h.db.query("UPDATE husks SET restored = true WHERE id = $1", [huskId]);
  fake.agent.husks.set(huskId, "stopped");
  await deleteHusk(alice, threadId);
  await h.app.services.turns.idle();
  expect(deletes(fake.jobs, huskId)).toEqual([
    { kind: "delete", huskId, keepBackup: true },
  ]);
  expect(fake.agent.husks.get(huskId)).toBe("stopped");
  expect((await huskRow(huskId)).state).toBe("stopped");
});

test("the sweeper deletes a stopped husk with no backup on which no turn ran, at its delete time (#1052)", async () => {
  const { newThread } = await setup();
  const fake = await host(UNBACKED);
  const threadId = await newThread();
  const huskId = await insertHusk(threadId, "stopped", 61_000);
  fake.agent.husks.set(huskId, "stopped");
  await sweep();
  expect(deletes(fake.jobs, huskId)).toEqual([
    { kind: "delete", huskId, keepBackup: true },
    { kind: "delete", huskId },
  ]);
  expect((await huskRow(huskId)).state).toBe("deleted");
});

test("after 3 failed stops of a husk, the sweeper sends no 4th stop and the thread has the notice, until a person deletes the husk (#1052)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host((job) =>
    job.kind === "stop"
      ? { code: "internal", message: "incus stop failed" }
      : undefined,
  );
  const threadId = await newThread();
  const huskId = await pausedThread(alice, threadId, fake);
  const stops = () => kinds(fake.jobs, huskId).filter((k) => k === "stop");
  h.advance(30_000);
  for (let i = 0; i < 5; i++) {
    await sweep();
    h.advance(1_000);
  }
  expect(stops()).toHaveLength(3);
  expect(await noticesOf(threadId)).toEqual([
    "The husk did not stop: incus stop failed",
  ]);
  expect((await huskRow(huskId)).state).toBe("paused");
  // A Delete husk is a person's act: it tries the stop again, and the
  // sweeper then may try again too.
  await deleteHusk(alice, threadId);
  await h.app.services.turns.idle();
  expect(stops()).toHaveLength(4);
  await sweep();
  expect(stops()).toHaveLength(5);
});

test("a change of the husk row lets the sweeper try a stop again after 3 failures (#1052)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host((job) =>
    job.kind === "stop"
      ? { code: "internal", message: "incus stop failed" }
      : undefined,
  );
  const threadId = await newThread();
  const huskId = await pausedThread(alice, threadId, fake);
  const stops = () => kinds(fake.jobs, huskId).filter((k) => k === "stop");
  h.advance(30_000);
  for (let i = 0; i < 4; i++) await sweep();
  expect(stops()).toHaveLength(3);
  await h.db.query("UPDATE husks SET last_interaction_at = $2 WHERE id = $1", [
    huskId,
    new Date(h.clock.t),
  ]);
  h.advance(31_000);
  await sweep();
  expect(stops()).toHaveLength(4);
});

test("after 3 refused deletes of a husk on which a turn ran, the sweeper sends no 4th delete and the thread has the reason (#1052)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host(UNBACKED);
  const threadId = await newThread();
  const huskId = await pausedThread(alice, threadId, fake);
  h.advance(30_000);
  await sweep();
  expect((await huskRow(huskId)).state).toBe("stopped");
  h.advance(60_000);
  for (let i = 0; i < 5; i++) await sweep();
  expect(deletes(fake.jobs, huskId)).toHaveLength(3);
  expect(fake.agent.husks.get(huskId)).toBe("stopped");
  expect(await noticesOf(threadId)).toEqual([
    `The husk did not delete: ${NO_BACKUP_DELETE_REASON}`,
  ]);
});
