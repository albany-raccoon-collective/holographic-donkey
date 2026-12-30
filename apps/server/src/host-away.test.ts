import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
} from "./test/harness.ts";
import {
  HOST_AWAY_DEADLINE_MS,
  HOST_AWAY_REASON,
  HOST_NOT_CONNECTED_ERROR,
} from "./turns.ts";

// The host-away deadline (#763). A host that is away for less than the
// deadline keeps its turns. After the deadline, the turns of its husks fail
// with one reason, and no turn becomes `running` on a host that is not
// connected. The tests move the fake clock and call `sweepAwayHosts`, as the
// deadline timer does.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";

async function ownThread(): Promise<{ alice: ActiveUser; threadId: string }> {
  const alice = await activeUser(h, "alice");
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
    value: "sk-ant-api03-alicesecret0001",
  });
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
    githubIdentity: "creator",
  });
  const thread = await alice.client.req("POST", "/api/threads", {
    projectId: project.body.project.id,
    title: "Fix the build",
  });
  expect(thread.status).toBe(201);
  return { alice, threadId: thread.body.thread.id as string };
}

const turn = async (turnId: string) =>
  (
    await h.db.query(
      "SELECT status, reason, started_at, waiting FROM turns WHERE id = $1",
      [turnId],
    )
  )[0];

const endedEvents = (turnId: string) =>
  h.db.query<{ event: { outcome: { status: string; reason?: string } } }>(
    "SELECT event FROM turn_events WHERE turn_id = $1 AND event->>'type' = 'turn.ended'",
    [turnId],
  );

async function send(alice: ActiveUser, threadId: string, text = "Fix it") {
  const turnId = crypto.randomUUID();
  const reply = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text },
  );
  expect(reply.status).toBe(202);
  return turnId;
}

/** A thread with a running turn on host-1, whose runner does not end turns by itself. */
async function runningTurn() {
  const { alice, threadId } = await ownThread();
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
  });
  const turnId = await send(alice, threadId);
  await until(async () => (await turn(turnId))?.started_at != null);
  const [huskId] = [...host.agent.husks.keys()] as string[];
  const runner = host.runnerFor(huskId as string);
  return { alice, threadId, host, turnId, huskId: huskId as string, runner };
}

async function away(host: { agent: { disconnect(): void } }) {
  host.agent.disconnect();
  await until(() => !h.app.services.hub.isConnected("host-1"));
}

/** The wake jobs the server stored. */
const wakeJobs = () =>
  h.kvWrites.filter((value) => value.startsWith("hd:job:wake:"));

const sweep = () => h.app.services.turns.sweepAwayHosts();

test("a host away for less than the deadline comes back, and its running turn completes", async () => {
  const { host, turnId, runner } = await runningTurn();
  await away(host);
  h.advance(HOST_AWAY_DEADLINE_MS - 1);
  expect(await sweep()).toEqual([]);
  expect((await turn(turnId))?.status).toBe("running");

  await host.connect();
  await until(() => runner.resumes.length > 0);
  runner.finishTurns();
  await until(async () => (await turn(turnId))?.status === "completed");
  // The deadline ended with the host back: nothing fails.
  h.advance(HOST_AWAY_DEADLINE_MS);
  expect(await sweep()).toEqual([]);
  expect((await endedEvents(turnId)).length).toBe(1);
});

test("a host away past the deadline fails its running and queued turns, and a late turn.ended changes nothing", async () => {
  const { alice, threadId, host, turnId, runner } = await runningTurn();
  const queued = await send(alice, threadId, "Next");
  await h.app.services.turns.idle();
  expect((await turn(queued))?.status).toBe("queued");
  await away(host);

  h.advance(HOST_AWAY_DEADLINE_MS);
  expect(await sweep()).toEqual(["host-1"]);
  for (const id of [turnId, queued]) {
    expect(await turn(id)).toMatchObject({
      status: "failed",
      reason: HOST_AWAY_REASON,
    });
    const ended = await endedEvents(id);
    expect(ended.map((row) => row.event.outcome)).toEqual([
      { status: "failed", reason: HOST_AWAY_REASON },
    ]);
  }
  // A second sweep fails nothing again.
  expect(await sweep()).toEqual([]);

  // The host comes back. The next turn's channel tells the runner that the
  // old turn ended, so the runner ends it and sends its own turn.ended.
  await host.connect();
  const next = await send(alice, threadId, "Again");
  await until(() => runner.acks.includes(turnId));
  await until(async () => (await turn(next))?.started_at != null);
  expect(await turn(turnId)).toMatchObject({
    status: "failed",
    reason: HOST_AWAY_REASON,
  });
  expect((await endedEvents(turnId)).length).toBe(1);
  runner.finishTurns();
  await until(async () => (await turn(next))?.status === "completed");
});

test("a turn after a cancel while the host is away stays queued, and starts when the host comes back", async () => {
  const { alice, threadId, host, turnId, runner } = await runningTurn();
  const queued = await send(alice, threadId, "Next");
  await h.app.services.turns.idle();
  await away(host);
  // As if the turn waited for room before: the away branch clears it.
  await h.db.query("UPDATE turns SET waiting = 'room' WHERE id = $1", [queued]);
  const cancel = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/turns/${turnId}/cancel`,
    {},
  );
  expect(cancel.status).toBe(202);
  expect((await turn(turnId))?.status).toBe("cancelled");
  await h.app.services.turns.idle();
  expect(await turn(queued)).toMatchObject({
    status: "queued",
    started_at: null,
    waiting: null,
  });
  expect(h.lines.some((line) => line.includes("thread pump failed"))).toBe(
    false,
  );

  await host.connect();
  await until(async () => (await turn(queued))?.started_at != null);
  runner.finishTurns();
  await until(async () => (await turn(queued))?.status === "completed");
});

test("a turn after a cancel while the host is away never runs, and fails at the deadline and at once after it", async () => {
  const { alice, threadId, host, turnId } = await runningTurn();
  const queued = await send(alice, threadId, "Next");
  await h.app.services.turns.idle();
  await away(host);
  await alice.client.req(
    "POST",
    `/api/threads/${threadId}/turns/${turnId}/cancel`,
    {},
  );
  await h.app.services.turns.idle();
  expect((await turn(queued))?.status).toBe("queued");
  // A portal start gives one text before the deadline, the turn reason after.
  expect(await h.app.services.turns.startHusk(threadId, alice.id)).toEqual({
    error: HOST_NOT_CONNECTED_ERROR,
  });

  h.advance(HOST_AWAY_DEADLINE_MS);
  expect(await sweep()).toEqual(["host-1"]);
  expect(await turn(queued)).toMatchObject({
    status: "failed",
    reason: HOST_AWAY_REASON,
    started_at: null,
  });
  expect(await h.app.services.turns.startHusk(threadId, alice.id)).toEqual({
    error: HOST_AWAY_REASON,
  });

  // After the deadline, a new turn on the running husk fails at once.
  const late = await send(alice, threadId, "Later");
  await h.app.services.turns.idle();
  expect(await turn(late)).toMatchObject({
    status: "failed",
    reason: HOST_AWAY_REASON,
    started_at: null,
  });
  const running = await h.db.query(
    "SELECT id FROM turns WHERE thread_id = $1 AND status = 'running'",
    [threadId],
  );
  expect(running).toEqual([]);
});

test.each(["stopped", "paused"])(
  "a turn on a %s husk whose host is past the deadline fails at once, with no wake",
  async (state) => {
    const { alice, threadId, host, turnId, huskId, runner } =
      await runningTurn();
    runner.finishTurns();
    await until(async () => (await turn(turnId))?.status === "completed");
    await h.db.query("UPDATE husks SET state = $2 WHERE id = $1", [
      huskId,
      state,
    ]);
    await away(host);

    // Before the deadline, the turn waits for the host and no wake goes out.
    const early = await send(alice, threadId, "Early");
    await h.app.services.turns.idle();
    expect(await turn(early)).toMatchObject({
      status: "queued",
      waiting: null,
    });
    expect(wakeJobs()).toEqual([]);

    // Past the deadline, before the timer's sweep: a new message fails at
    // once, and the waiting turn before it too.
    h.advance(HOST_AWAY_DEADLINE_MS);
    const late = await send(alice, threadId, "Late");
    await h.app.services.turns.idle();
    for (const id of [early, late]) {
      expect(await turn(id)).toMatchObject({
        status: "failed",
        reason: HOST_AWAY_REASON,
      });
    }
    expect(await sweep()).toEqual(["host-1"]);
    expect(wakeJobs()).toEqual([]);
    // The host comes back with no wake job to send again.
    await host.connect();
    await h.app.services.turns.idle();
    expect(
      [...host.agent.runs.keys()].filter((id) => id.startsWith("wake:")),
    ).toEqual([]);
  },
);

test("after a server restart, a host that does not register again within the deadline has its turns failed", async () => {
  const { host, turnId } = await runningTurn();
  h = await h.restart();
  await until(() => !host.agent.connected);
  // The start of the deadlines is idempotent: this waits for it.
  await h.app.services.turns.startAwayDeadlines();
  h.advance(HOST_AWAY_DEADLINE_MS - 1);
  expect(await sweep()).toEqual([]);
  expect((await turn(turnId))?.status).toBe("running");
  // A second start keeps the time the host went away.
  await h.app.services.turns.startAwayDeadlines();
  h.advance(1);
  expect(await sweep()).toEqual(["host-1"]);
  expect(await turn(turnId)).toMatchObject({
    status: "failed",
    reason: HOST_AWAY_REASON,
  });
});

test("the deadline timer fails the running and queued turns by itself", async () => {
  await h.close();
  h = await startServer({ hostAwayTimerMs: 20 });
  const { alice, threadId, host, turnId } = await runningTurn();
  const queued = await send(alice, threadId, "Next");
  await h.app.services.turns.idle();
  await away(host);
  // The timer runs every 20 ms and does nothing before the deadline.
  expect((await turn(turnId))?.status).toBe("running");
  h.advance(HOST_AWAY_DEADLINE_MS);
  for (const id of [turnId, queued]) {
    await until(async () => (await turn(id))?.status === "failed");
    expect((await turn(id))?.reason).toBe(HOST_AWAY_REASON);
  }
});

test("a reconnect while the deadline fails the turns stops the fails", async () => {
  const { alice, threadId, host, turnId, runner } = await runningTurn();
  const queued = await send(alice, threadId, "Next");
  const turns = h.app.services.turns;
  await turns.idle();
  const changed = turns.onThreadChanged;
  // The disconnect sends a new view of the thread (#761) after a query.
  // Wait for it, so that the hook below runs only at the end of the
  // running turn (#991).
  let viewed = false;
  turns.onThreadChanged = (id) => {
    changed?.(id);
    if (id === threadId) viewed = true;
  };
  await away(host);
  await until(() => viewed);
  // The host registers again just after the running turn fails, before the
  // loop reaches the queued turn.
  let registered = false;
  turns.onThreadChanged = (id) => {
    changed?.(id);
    if (!registered) {
      registered = true;
      // As if the host is connected again: only a connected host is back.
      const hub = h.app.services.hub;
      const isConnected = hub.isConnected;
      hub.isConnected = () => true;
      void turns.hostRegistered("host-1");
      hub.isConnected = isConnected;
    }
  };
  h.advance(HOST_AWAY_DEADLINE_MS);
  expect(await sweep()).toEqual(["host-1"]);
  expect(await turn(turnId)).toMatchObject({
    status: "failed",
    reason: HOST_AWAY_REASON,
  });
  expect((await turn(queued))?.status).toBe("queued");
  turns.onThreadChanged = changed;

  await host.connect();
  await until(async () => (await turn(queued))?.started_at != null);
  runner.finishTurns();
  await until(async () => (await turn(queued))?.status === "completed");
});

test("a queued turn that starts while the deadline fails the turns is not failed", async () => {
  const { alice, threadId, host, turnId } = await runningTurn();
  const queued = await send(alice, threadId, "Next");
  await h.app.services.turns.idle();
  await away(host);
  // The queued turn leaves `queued` after the list is read, as a start does:
  // the next transaction waits for the change.
  const turns = h.app.services.turns;
  const changed = turns.onThreadChanged;
  const transaction = h.db.transaction;
  let moved: Promise<unknown> | undefined;
  turns.onThreadChanged = (id) => {
    changed?.(id);
    moved ??= transaction.call(h.db, (tx) =>
      tx.query("UPDATE turns SET status = 'running' WHERE id = $1", [queued]),
    );
  };
  h.db.transaction = (async (fn: Parameters<typeof transaction>[0]) => {
    await moved;
    return transaction.call(h.db, fn);
  }) as typeof transaction;
  h.advance(HOST_AWAY_DEADLINE_MS);
  try {
    expect(await turns.sweepAwayHosts()).toEqual(["host-1"]);
  } finally {
    turns.onThreadChanged = changed;
    h.db.transaction = transaction;
  }
  expect(moved).toBeDefined();
  expect((await turn(turnId))?.status).toBe("failed");
  expect((await turn(queued))?.status).toBe("running");
  expect((await endedEvents(queued)).length).toBe(0);
});

test("a host that drops while its register runs gets a new away time and its deadline (#984)", async () => {
  const { alice, threadId } = await ownThread();
  // The fake host drops its connection when it reports its capacity after
  // `register.accepted`, while the server's `register` still runs.
  let drop = false;
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
    host: {
      capacity: () => {
        if (drop) queueMicrotask(() => host.agent.disconnect());
        return {
          cpus: { total: 16, free: 16 },
          memoryMiB: { total: 63488, free: 63488 },
          diskGiB: { total: 50, free: 50 },
          gpus: [],
        };
      },
    },
  });
  const turnId = await send(alice, threadId);
  await until(async () => (await turn(turnId))?.started_at != null);
  await away(host);

  // The host connects again and drops during its `register`. The server's
  // `registered` handler waits until the hub has seen the drop.
  h.advance(HOST_AWAY_DEADLINE_MS / 2);
  const dropped = new Date(h.clock.t).toISOString();
  const hub = h.app.services.hub;
  const handlers = hub.handlers;
  if (!handlers) throw new Error("no hub handlers");
  const registered = handlers.registered;
  let ran = false;
  hub.handlers = {
    ...handlers,
    registered: async (hostId) => {
      await until(() => !hub.isConnected(hostId));
      await registered(hostId);
      ran = true;
    },
  };
  drop = true;
  void host.connect();
  await until(() => ran);
  hub.handlers = handlers;
  expect(hub.isConnected("host-1")).toBe(false);

  // The view shows the time of the new drop, not null and not the first one.
  const view = await alice.client.req("GET", `/api/threads/${threadId}`);
  expect(view.body.thread.husk).toMatchObject({
    hostOnline: false,
    hostOfflineSince: dropped,
  });
  // The deadline counts from the new drop.
  h.advance(HOST_AWAY_DEADLINE_MS - 1);
  expect(await sweep()).toEqual([]);
  expect((await turn(turnId))?.status).toBe("running");
  h.advance(1);
  expect(await sweep()).toEqual(["host-1"]);
  expect(await turn(turnId)).toMatchObject({
    status: "failed",
    reason: HOST_AWAY_REASON,
  });
});
