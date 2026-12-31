import { afterEach, expect, test } from "bun:test";
import type {
  ClaudeCodeEvent,
  HuskState,
  Job,
  JobError,
} from "@holographic-donkey/protocol";
import type { LifecycleSettings } from "./config.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
} from "./test/harness.ts";

// The husk reconcile (#1029) against FakeHostAgent: after a register and on
// each sweep, a husk VM that runs while HD records its husk as paused,
// stopped, failed, deleted, or replaced is brought to the state of its row.

const REPO = "scratch-org/scratch-repo";
const SHORT: Partial<LifecycleSettings> = {
  pauseAfterWorkMs: 1_000,
  pauseAfterInteractionMs: 2_000,
  stopAfterMs: 30_000,
  deleteAfterMs: 60_000,
  evictionWindowMs: 5_000,
};
const BOOT_TIMEOUT = "VM husk-x did not answer incus exec within 600000 ms";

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
  /** Plays a host agent restart: it lists `states`, then registers again. */
  const restart = async (states: Record<string, HuskState>) => {
    connected.agent.disconnect();
    for (const [huskId, state] of Object.entries(states)) {
      connected.agent.husks.set(huskId, state);
    }
    await connected.connect();
  };
  return { ...connected, jobs, finish, restart };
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

/** The reconcile log lines, as their message and fields. */
const reconcileLines = () =>
  h.lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => String(line.message).startsWith("reconcile"));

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

test("a spawn that fails at the boot wait, and whose VM boots later, does not run again as a paused husk after a host agent restart: the reconcile deletes its VM (#1029)", async () => {
  const { alice, newThread } = await setup();
  // As the host agent before #1029: the boot wait timed out after Incus
  // made the VM, and the husk stays failed in the host agent's map.
  let fake: Fake | undefined;
  fake = await host((job) => {
    if (job.kind !== "spawn") return undefined;
    fake?.agent.husks.set(job.huskId, "failed");
    return { code: "timeout", message: BOOT_TIMEOUT };
  });
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "failed",
  );
  expect((await lastTurn(alice, threadId)).reason).toContain(BOOT_TIMEOUT);
  const { id: huskId } = await newestHusk(threadId);
  expect((await huskRow(huskId)).state).toBe("failed");

  // The VM boots later. A host agent restart lists it as running.
  await fake.restart({ [huskId]: "running" });
  await until(() => fake.agent.husks.get(huskId) === "deleted");
  // The log line comes after the job result, which comes after the state.
  await until(() => reconcileLines().length > 0);
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn", "delete"]);
  expect(fake.jobs.at(-1)).toMatchObject({ kind: "delete", keepBackup: true });
  expect((await huskRow(huskId)).state).toBe("deleted");
  expect(reconcileLines()).toEqual([
    expect.objectContaining({
      huskId,
      message:
        "reconcile deleted a replaced, failed, or deleted husk that holds no work",
    }),
  ]);
  // Only the husk ID: no thread, host, or project.
  expect(Object.keys(reconcileLines()[0] ?? {}).sort()).toEqual([
    "at",
    "huskId",
    "level",
    "message",
  ]);

  // Later sweeps do nothing more.
  h.advance(10_000);
  await sweep();
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn", "delete"]);
});

test("a host report of a live state does not make a failed husk running (#1029)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  const huskId = await pausedThread(alice, threadId, fake);
  await h.db.query("UPDATE husks SET state = 'failed' WHERE id = $1", [huskId]);
  await h.app.services.turns.huskState("host-1", {
    type: "husk.state",
    huskId,
    state: "running",
    at: new Date(h.clock.t).toISOString(),
  });
  expect((await huskRow(huskId)).state).toBe("failed");
  await h.app.services.turns.huskState("host-1", {
    type: "husk.state",
    huskId,
    state: "deleted",
    at: new Date(h.clock.t).toISOString(),
  });
  expect((await huskRow(huskId)).state).toBe("deleted");
});

test("a current husk whose row is paused and whose VM runs is paused after a register; the row stays paused (#1029)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  const huskId = await pausedThread(alice, threadId, fake);
  const before = kinds(fake.jobs, huskId);

  // Incus started the frozen VM again, and the host agent restarted.
  await fake.restart({ [huskId]: "running" });
  await until(() => fake.agent.husks.get(huskId) === "paused");
  // The log line comes after the job result, which comes after the state.
  await until(() => reconcileLines().length > 0);
  expect(kinds(fake.jobs, huskId)).toEqual([...before, "pause"]);
  expect((await huskRow(huskId)).state).toBe("paused");
  expect(reconcileLines()).toEqual([
    expect.objectContaining({
      huskId,
      message: "reconcile paused a husk whose row is paused",
    }),
  ]);
  // The thread's next message wakes the same husk.
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  expect((await newestHusk(threadId)).id).toBe(huskId);
});

test("a current husk whose row is stopped and whose VM runs is stopped on the sweep (#1029)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  const huskId = await pausedThread(alice, threadId, fake);
  // At the register, the row and the VM agree, so nothing happens.
  await h.db.query("UPDATE husks SET state = 'running' WHERE id = $1", [
    huskId,
  ]);
  await fake.restart({ [huskId]: "running" });
  await h.app.services.turns.husks.reconcile("host-1");
  expect(kinds(fake.jobs, huskId).at(-1)).toBe("pause");
  // Then the row says stopped while the host still reports the VM running.
  await h.db.query("UPDATE husks SET state = 'stopped' WHERE id = $1", [
    huskId,
  ]);
  await sweep();
  // The reconcile of the register can still run, and then it does the
  // stop instead of the sweep. Either way, one stop and one log line.
  await until(() => reconcileLines().length > 0);
  expect(fake.agent.husks.get(huskId)).toBe("stopped");
  expect(kinds(fake.jobs, huskId).filter((k) => k === "stop")).toHaveLength(1);
  expect(kinds(fake.jobs, huskId).at(-1)).toBe("stop");
  expect((await huskRow(huskId)).state).toBe("stopped");
  expect(reconcileLines()).toEqual([
    expect.objectContaining({
      huskId,
      message: "reconcile stopped a husk whose row is stopped",
    }),
  ]);
});

test("a husk whose row is deleted, and on which a turn ran, is stopped and never deleted; its row stays deleted (#1029)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  const huskId = await pausedThread(alice, threadId, fake);
  await h.db.query("UPDATE husks SET state = 'deleted' WHERE id = $1", [
    huskId,
  ]);
  await fake.restart({ [huskId]: "running" });
  await until(() => fake.agent.husks.get(huskId) === "stopped");
  // The log line comes after the job result, which comes after the state.
  await until(() => reconcileLines().length > 0);
  expect(kinds(fake.jobs, huskId)).not.toContain("delete");
  expect((await huskRow(huskId)).state).toBe("deleted");
  expect(fake.agent.backups.has(huskId)).toBe(true);
  // The row does not record the backup, so no later spawn restores the
  // work of a husk that HD deleted.
  const [backup] = await h.db.query(
    "SELECT backup_host_id FROM husks WHERE id = $1",
    [huskId],
  );
  expect(backup?.backup_host_id).toBeNull();
  expect(reconcileLines()).toEqual([
    expect.objectContaining({
      huskId,
      message:
        "reconcile stopped a replaced, failed, or deleted husk that holds work",
    }),
  ]);
  // Many sweeps later, it is still not deleted.
  for (let i = 0; i < 5; i++) {
    h.advance(120_000);
    await sweep();
  }
  expect(kinds(fake.jobs, huskId)).not.toContain("delete");
});

test("a replaced husk with a running VM is deleted if no turn ran on it, and stopped if one did (#1029)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  // The husk with a turn, which a newer husk then replaces.
  const ran = await pausedThread(alice, threadId, fake);
  // An older husk with no turn, as the five VMs of #1029.
  const empty = await insertHusk(threadId, "paused", 60_000);
  // An older husk with no turn, but that a person used, such as in the
  // terminal: its interaction time moved, so it can hold work.
  const used = await insertHusk(threadId, "paused", 50_000);
  await h.db.query(
    "UPDATE husks SET last_interaction_at = last_interaction_at + interval '1 second' WHERE id = $1",
    [used],
  );
  const newer = await insertHusk(threadId, "stopped", -1_000);
  expect((await newestHusk(threadId)).id).toBe(newer);
  await fake.restart({
    [ran]: "running",
    [empty]: "running",
    [used]: "running",
    [newer]: "stopped",
  });
  await until(
    () =>
      fake.agent.husks.get(ran) === "stopped" &&
      fake.agent.husks.get(used) === "stopped" &&
      fake.agent.husks.get(empty) === "deleted",
  );
  await until(() => reconcileLines().length === 3);
  expect(kinds(fake.jobs, used)).toEqual(["stop"]);
  expect(kinds(fake.jobs, ran)).not.toContain("delete");
  expect(kinds(fake.jobs, empty)).toEqual(["delete"]);
  expect((await huskRow(ran)).state).toBe("stopped");
  expect((await huskRow(empty)).state).toBe("deleted");
  expect(kinds(fake.jobs, newer)).toEqual([]);
});

test("a failed or replaced husk that holds restored work, on which no turn ran, is stopped by the reconcile, not deleted (#1056)", async () => {
  const { newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  // A spawn restored an earlier husk's backup into each of these husks,
  // and consumed that backup, so the VM has the only copy of the work.
  const failed = await insertHusk(threadId, "failed", 70_000);
  const replaced = await insertHusk(threadId, "paused", 60_000);
  await h.db.query(
    "UPDATE husks SET restored = true WHERE id = ANY($1::text[])",
    [[failed, replaced]],
  );
  // The same husk with no restored work is deleted.
  const empty = await insertHusk(threadId, "paused", 50_000);
  const newer = await insertHusk(threadId, "stopped", -1_000);
  expect((await newestHusk(threadId)).id).toBe(newer);
  await fake.restart({
    [failed]: "running",
    [replaced]: "running",
    [empty]: "running",
    [newer]: "stopped",
  });
  await until(
    () =>
      fake.agent.husks.get(failed) === "stopped" &&
      fake.agent.husks.get(replaced) === "stopped" &&
      fake.agent.husks.get(empty) === "deleted",
  );
  await until(() => reconcileLines().length === 3);
  expect(kinds(fake.jobs, failed)).toEqual(["stop"]);
  expect(kinds(fake.jobs, replaced)).toEqual(["stop"]);
  expect(kinds(fake.jobs, empty)).toEqual(["delete"]);
  expect((await huskRow(failed)).state).toBe("failed");
  expect((await huskRow(replaced)).state).toBe("stopped");
  for (const huskId of [failed, replaced]) {
    expect(reconcileLines()).toContainEqual(
      expect.objectContaining({
        huskId,
        message:
          "reconcile stopped a replaced, failed, or deleted husk that holds work",
      }),
    );
  }
  // Many sweeps later, the failed husk is not deleted. The sweeper can
  // delete the stopped, replaced husk, but only with its backup.
  for (let i = 0; i < 5; i++) {
    h.advance(120_000);
    await sweep();
  }
  expect(kinds(fake.jobs, failed)).not.toContain("delete");
  for (const job of fake.jobs) {
    if (job.kind === "delete" && job.huskId === replaced) {
      expect(job).toMatchObject({ keepBackup: true });
    }
  }
  expect(fake.agent.backups.has(replaced)).toBe(true);
});

test("the reconcile never stops a husk while a turn of its thread runs (#1029)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const { id: huskId } = await newestHusk(threadId);
  // A row that says paused while the turn runs, as a wrong write would.
  await h.db.query("UPDATE husks SET state = 'paused' WHERE id = $1", [huskId]);
  await fake.restart({ [huskId]: "running" });
  await h.app.services.turns.husks.reconcile("host-1");
  await sweep();
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);
  expect(fake.agent.husks.get(huskId)).toBe("running");
  expect(reconcileLines()).toEqual([]);
});

test("the reconcile never stops a replaced husk while a turn runs on it (#1029)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const { id: huskId } = await newestHusk(threadId);
  // A newer husk replaces the one with the running turn, and its row says
  // paused, as a wrong write would.
  const newer = await insertHusk(threadId, "stopped", -1_000);
  await h.db.query("UPDATE husks SET state = 'paused' WHERE id = $1", [huskId]);
  await fake.restart({ [huskId]: "running", [newer]: "stopped" });
  await h.app.services.turns.husks.reconcile("host-1");
  await sweep();
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);
  expect(fake.agent.husks.get(huskId)).toBe("running");
  expect(reconcileLines()).toEqual([]);
});

test("the reconcile touches no husk without a row on the host, and no husk that is running, creating, or still has a late spawn (#1029)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  const running = await insertHusk(threadId, "running", 0);
  const late = await insertHusk(threadId, "failed", 10_000);
  // Incus reports a VM that starts as creating.
  const starting = await insertHusk(threadId, "failed", 20_000);
  await h.db.query("UPDATE husks SET spawn_timed_out_at = $2 WHERE id = $1", [
    late,
    new Date(h.clock.t),
  ]);
  void alice;
  await fake.restart({
    "tpl-project-1": "running",
    "husk-base": "running",
    unknown: "running",
    [running]: "running",
    [late]: "running",
    [starting]: "creating",
  });
  await h.app.services.turns.husks.reconcile("host-1");
  await sweep();
  expect(fake.jobs).toEqual([]);
  expect(reconcileLines()).toEqual([]);
});
