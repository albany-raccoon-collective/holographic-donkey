import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  type AgentEvent,
  encodeLine,
  type StreamChannel,
  turnTranscript,
} from "@holographic-donkey/protocol";
import type { SecretBox } from "./crypto.ts";
import type { Db } from "./db.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";
import { TURN_EVENTS_DROPPED_KIND } from "./turns.ts";

// #568: a reader that sees a thread's event also sees each earlier event of
// the thread, and the live stream sends the events in seq order.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

/**
 * The `status` of a test marker line (a Claude Code `system` line with an
 * unknown subtype, stored as `raw`), in either stored shape (#1084).
 */
const markerOf = (event: unknown): string | undefined => {
  const e = event as AgentEvent;
  if (e.type !== "turn.event") return undefined;
  const [first] = turnTranscript(e);
  return first?.kind === "raw"
    ? (first.value as { status?: string }).status
    : undefined;
};

const REPO = "scratch-org/scratch-repo";
type Stored = { seq: number; event: AgentEvent };

/** alice owns a project with GitHub, so each turn gets a gh token. */
async function githubThread() {
  const alice = await activeUser(h, "alice");
  await h.db.query("UPDATE users SET max_concurrent_turns = 5 WHERE id = $1", [
    alice.id,
  ]);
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
  });
  expect(project.status).toBe(201);
  const newThread = async () => {
    const thread = await alice.client.req("POST", "/api/threads", {
      projectId: project.body.project.id,
      title: "Fix the build",
    });
    expect(thread.status).toBe(201);
    return thread.body.thread.id as string;
  };
  return { alice, threadId: await newThread(), newThread };
}

/** Sends a message, and waits until its turn runs and has a gh token. */
async function runningTurn(alice: ActiveUser, threadId: string) {
  const turnId = crypto.randomUUID();
  await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId,
    text: "Run",
  });
  let huskId = "";
  await until(async () => {
    const rows = await h.db.query<{ husk_id: string; ready: boolean }>(
      `SELECT t.husk_id, tt.gh_token_sealed IS NOT NULL AND t.started_at IS NOT NULL AS ready
       FROM turns t JOIN turn_tokens tt ON tt.turn_id = t.id WHERE t.id = $1`,
      [turnId],
    );
    huskId = rows[0]?.husk_id ?? "";
    return rows[0]?.ready === true;
  });
  return { turnId, huskId };
}

async function queuedTurn(alice: ActiveUser, threadId: string) {
  const turnId = crypto.randomUUID();
  const sent = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text: "Later" },
  );
  expect(sent.body.turn.status).toBe("queued");
  return turnId;
}

async function storedEvents(alice: ActiveUser, threadId: string, after = 0) {
  const reply = await alice.client.req(
    "GET",
    `/api/threads/${threadId}/events?afterSeq=${after}`,
  );
  expect(reply.status).toBe(200);
  return reply.body as { events: Stored[]; nextAfterSeq: number };
}

/** A thread stream. `ready` resolves after its replay. */
function openStream(alice: ActiveUser, threadId: string) {
  const ws = new WebSocket(
    `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
    {
      headers: {
        origin: WEB_ORIGIN,
        cookie: `__Host-hd_session=${alice.client.session}`,
      },
    } as never,
  );
  const frames: { type: string; seq?: number }[] = [];
  ws.onmessage = (m) => frames.push(JSON.parse(String(m.data)));
  const seqs = () =>
    frames.filter((f) => f.type === "agent-event").map((f) => f.seq as number);
  const ready = until(() => frames.some((f) => f.type === "services"));
  return { seqs, ready, close: () => ws.close() };
}

/**
 * Holds each transaction that inserts a `turn.event` whose event matches
 * `match`, after its INSERT and before its commit, until `release()`.
 */
function holdTurnEventInsert(match: (event: AgentEvent) => boolean) {
  const transaction = h.db.transaction.bind(h.db);
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let isHeld = () => {};
  const held = new Promise<void>((resolve) => {
    isHeld = resolve;
  });
  h.db.transaction = <T>(fn: (tx: Db) => Promise<T>) =>
    transaction((tx) =>
      fn({
        ...tx,
        query: async <R>(text: string, params?: unknown[]) => {
          const rows = await tx.query<R>(text, params);
          if (
            text.startsWith("INSERT INTO turn_events") &&
            match(JSON.parse(String(params?.[2])))
          ) {
            isHeld();
            await gate;
          }
          return rows;
        },
      }),
    );
  return {
    held,
    release: () => {
      h.db.transaction = transaction;
      release();
    },
  };
}

const isLate = (event: AgentEvent) =>
  event.type === "turn.event" && markerOf(event) === "late";

/** The event lock map of the thread's writers, if the server has one. */
const eventLocks = () =>
  (
    h.app.services.turns as unknown as {
      eventLocks?: Map<string, Promise<void>>;
    }
  ).eventLocks;

// PGlite has one connection, so no reader can run while a writer's
// transaction is open. The server-postgres check runs this test.
test.skipIf(!process.env.HD_TEST_DATABASE_URL)(
  "a turn.event that commits after a queued turn's cancel is not lost, on Postgres (#568)",
  async () => {
    const { alice, threadId } = await githubThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const running = await runningTurn(alice, threadId);
    const queued = await queuedTurn(alice, threadId);
    const before = openStream(alice, threadId);
    await before.ready;
    const hold = holdTurnEventInsert(isLate);
    host.runners.get(running.huskId)?.pushEvent(running.turnId, {
      type: "system",
      subtype: "hd_marker",
      status: "late",
    });
    await hold.held;
    const heldLock = eventLocks()?.get(threadId);
    let cancelled = false;
    const cancel = alice.client
      .req("POST", `/api/threads/${threadId}/turns/${queued}/cancel`, {})
      .then((reply) => {
        cancelled = true;
        return reply;
      });
    // The cancel ends, or it waits for the held writer.
    await until(
      () =>
        cancelled ||
        (heldLock !== undefined && eventLocks()?.get(threadId) !== heldLock),
    );
    const during = await storedEvents(alice, threadId);
    const opened = openStream(alice, threadId);
    await opened.ready;
    hold.release();
    expect((await cancel).status).toBe(202);
    const all = (await storedEvents(alice, threadId)).events;
    expect(all.map((e) => e.event.type)).toEqual([
      "turn.started",
      "turn.event",
      "turn.ended",
    ]);
    const seqs = all.map((e) => e.seq);
    const after = await storedEvents(alice, threadId, during.nextAfterSeq);
    expect([...during.events, ...after.events].map((e) => e.seq)).toEqual(seqs);
    await until(
      () =>
        before.seqs().length >= seqs.length &&
        opened.seqs().length >= seqs.length,
    );
    expect(before.seqs()).toEqual(seqs);
    expect(opened.seqs()).toEqual(seqs);
    before.close();
    opened.close();
  },
);

test("end() publishes its turn.ended before a later event of the thread (#568)", async () => {
  const { alice, threadId } = await githubThread();
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
  });
  const running = await runningTurn(alice, threadId);
  const queued = await queuedTurn(alice, threadId);
  // The message's pump runs after its reply. Under load it can run after the
  // commit of end() below, and start the queued turn before the cancel (#824).
  await h.app.services.turns.idle();
  const live = openStream(alice, threadId);
  await live.ready;
  // Hold end() on its gh token open, after its commit.
  const box = (h.app.services.turns as unknown as { deps: { box: SecretBox } })
    .deps.box;
  const open = box.open.bind(box);
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let isHeld = () => {};
  const held = new Promise<void>((resolve) => {
    isHeld = resolve;
  });
  box.open = async (sealed, context) => {
    const value = await open(sealed, context);
    if (context === `gh:${running.turnId}`) {
      isHeld();
      await gate;
    }
    return value;
  };
  host.runners.get(running.huskId)?.finishTurns();
  await held;
  const cancel = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/turns/${queued}/cancel`,
    {},
  );
  expect(cancel.status).toBe(202);
  expect(cancel.body.turn.status).toBe("cancelled");
  release();
  let all: Stored[] = [];
  await until(async () => {
    all = (await storedEvents(alice, threadId)).events;
    return all.length >= 3;
  });
  expect(all.map((e) => [e.event.type, e.event.turnId])).toEqual([
    ["turn.started", running.turnId],
    ["turn.ended", running.turnId],
    ["turn.ended", queued],
  ]);
  const seqs = all.map((e) => e.seq);
  await until(() => live.seqs().length >= seqs.length);
  expect(live.seqs()).toEqual(seqs);
  live.close();
});

test("a failed event transaction releases the thread's lock, and the next event is stored (#568)", async () => {
  const { alice, threadId } = await githubThread();
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
  });
  const running = await runningTurn(alice, threadId);
  const live = openStream(alice, threadId);
  await live.ready;
  const transaction = h.db.transaction.bind(h.db);
  // The first transaction that inserts the `late` event fails after the
  // insert, before the commit, so nothing it stored may be published.
  let failed = false;
  h.db.transaction = <T>(fn: (tx: Db) => Promise<T>) =>
    transaction(async (tx) => {
      let late = false;
      const result = await fn({
        ...tx,
        query: <R>(text: string, params?: unknown[]) => {
          if (
            !failed &&
            text.startsWith("INSERT INTO turn_events") &&
            isLate(JSON.parse(String(params?.[2])))
          ) {
            late = true;
          }
          return tx.query<R>(text, params);
        },
      });
      if (late) {
        failed = true;
        throw new Error("commit broke");
      }
      return result;
    });
  const runner = host.runners.get(running.huskId);
  runner?.pushEvent(running.turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "late",
  });
  await until(() => failed);
  runner?.pushEvent(running.turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "next",
  });
  // The failure closes the channel. The runner replays both events on the
  // next channel, and the server stores them.
  let all: Stored[] = [];
  await until(async () => {
    all = (await storedEvents(alice, threadId)).events;
    return all.length === 3;
  });
  expect(
    all.map((e) =>
      e.event.type === "turn.event" ? markerOf(e.event) : e.event.type,
    ),
  ).toEqual(["turn.started", "late", "next"]);
  await until(() => live.seqs().length === 3);
  expect(live.seqs()).toEqual(all.map((e) => e.seq));
  live.close();
});

test("after a refused line, the lines already queued on its channel are not stored, and the replay stores them in order (#586)", async () => {
  const { alice, threadId } = await githubThread();
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
  });
  // Keep the server's end of each agent-events channel, to see when bytes
  // reach the server.
  const hub = h.app.services.hub;
  const openAgentEvents = hub.openAgentEvents.bind(hub);
  const channels: StreamChannel[] = [];
  hub.openAgentEvents = (hostId, huskId) => {
    const channel = openAgentEvents(hostId, huskId);
    channels.push(channel);
    return channel;
  };
  const running = await runningTurn(alice, threadId);
  const live = openStream(alice, threadId);
  await live.ready;
  const [first] = channels;
  if (!first?.onData) throw new Error("no agent-events channel");
  const onData = first.onData;
  let received = "";
  first.onData = (data) => {
    received += new TextDecoder().decode(data);
    onData(data);
  };
  const runner = host.runners.get(running.huskId);
  const transaction = h.db.transaction.bind(h.db);
  // The first transaction that inserts `late` waits until `next` is in the
  // channel's queue, and then fails before the commit.
  let failed = false;
  h.db.transaction = <T>(fn: (tx: Db) => Promise<T>) =>
    transaction(async (tx) => {
      let late = false;
      const result = await fn({
        ...tx,
        query: <R>(text: string, params?: unknown[]) => {
          if (
            !failed &&
            text.startsWith("INSERT INTO turn_events") &&
            isLate(JSON.parse(String(params?.[2])))
          ) {
            late = true;
          }
          return tx.query<R>(text, params);
        },
      });
      if (late) {
        runner?.pushEvent(running.turnId, {
          type: "system",
          subtype: "hd_marker",
          status: "next",
        });
        await until(() => received.includes('"next"'));
        failed = true;
        throw new Error("commit broke");
      }
      return result;
    });
  runner?.pushEvent(running.turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "late",
  });
  await until(() => failed);
  // The runner replays `late` and `next` on the next channel.
  let all: Stored[] = [];
  await until(async () => {
    all = (await storedEvents(alice, threadId)).events;
    return all.length === 3;
  });
  expect(
    all.map((e) =>
      e.event.type === "turn.event" ? markerOf(e.event) : e.event.type,
    ),
  ).toEqual(["turn.started", "late", "next"]);
  const seqs = all.map((e) => e.seq);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  expect(channels.length).toBeGreaterThanOrEqual(2);
  await until(() => live.seqs().length === 3);
  expect(live.seqs()).toEqual(all.map((e) => e.seq));
  live.close();
  const notices = await h.db.query(
    "SELECT 1 FROM thread_notices WHERE thread_id = $1 AND kind = $2",
    [threadId, TURN_EVENTS_DROPPED_KIND],
  );
  expect(notices).toHaveLength(0);
});

/**
 * Makes each transaction that inserts a turn event fail before its commit,
 * when `fail` gives true for the event's status.
 */
function failInserts(fail: (status: string) => boolean) {
  const transaction = h.db.transaction.bind(h.db);
  h.db.transaction = <T>(fn: (tx: Db) => Promise<T>) =>
    transaction(async (tx) => {
      let status: string | undefined;
      const result = await fn({
        ...tx,
        query: <R>(text: string, params?: unknown[]) => {
          if (text.startsWith("INSERT INTO turn_events")) {
            const event = JSON.parse(String(params?.[2])) as AgentEvent;
            if (event.type === "turn.event") {
              const value = markerOf(event);
              if (typeof value === "string") status = value;
            }
          }
          return tx.query<R>(text, params);
        },
      });
      if (status !== undefined && fail(status)) {
        throw new Error("commit broke");
      }
      return result;
    });
}

/**
 * Makes each transaction that inserts the `late` event fail before its
 * commit, while `fail()` gives true. Returns how many times it failed.
 */
function failLateInserts(fail: () => boolean) {
  const failures = { count: 0 };
  failInserts((status) => {
    if (status !== "late" || !fail()) return false;
    failures.count++;
    return true;
  });
  return failures;
}

const statuses = (events: Stored[]) =>
  events.map((e) =>
    e.event.type === "turn.event" ? markerOf(e.event) : e.event.type,
  );

async function droppedNotices(threadId: string) {
  return h.db.query<{ message: string }>(
    "SELECT message FROM thread_notices WHERE thread_id = $1 AND kind = $2",
    [threadId, TURN_EVENTS_DROPPED_KIND],
  );
}

test("a line that is refused each time is skipped after 3 refusals, with one notice, and the later events are stored (#597)", async () => {
  const { alice, threadId } = await githubThread();
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
  });
  const running = await runningTurn(alice, threadId);
  const failures = failLateInserts(() => true);
  const runner = host.runners.get(running.huskId);
  runner?.pushEvent(running.turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "late",
  });
  runner?.pushEvent(running.turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "next",
  });
  let all: Stored[] = [];
  await until(async () => {
    all = (await storedEvents(alice, threadId)).events;
    return all.length === 2;
  }, 10_000);
  expect(statuses(all)).toEqual(["turn.started", "next"]);
  expect(failures.count).toBe(3);
  const notices = await droppedNotices(threadId);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.message).toContain("1 turn event was lost");
  const turn = await h.db.query<{ last_event_seq: string | number }>(
    "SELECT last_event_seq FROM turns WHERE id = $1",
    [running.turnId],
  );
  // `late` is seq 1 and `next` is seq 2: the cursor is past both.
  expect(Number(turn[0]?.last_event_seq)).toBe(2);
  // A later event of the turn is stored too, with no new notice.
  runner?.pushEvent(running.turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "last",
  });
  await until(async () => {
    all = (await storedEvents(alice, threadId)).events;
    return all.length === 3;
  });
  expect(statuses(all)).toEqual(["turn.started", "next", "last"]);
  expect(await droppedNotices(threadId)).toHaveLength(1);
  expect(failures.count).toBe(3);
}, 15_000);

test("a line that is refused once is stored on the replay, with no notice (#597)", async () => {
  const { alice, threadId } = await githubThread();
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
  });
  const running = await runningTurn(alice, threadId);
  let failed = 0;
  const failures = failLateInserts(() => failed++ < 1);
  const runner = host.runners.get(running.huskId);
  runner?.pushEvent(running.turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "late",
  });
  runner?.pushEvent(running.turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "next",
  });
  let all: Stored[] = [];
  await until(async () => {
    all = (await storedEvents(alice, threadId)).events;
    return all.length === 3;
  }, 5_000);
  expect(statuses(all)).toEqual(["turn.started", "late", "next"]);
  expect(failures.count).toBe(1);
  expect(await droppedNotices(threadId)).toHaveLength(0);
});

test("a line that is refused twice, then stored, clears its count (#597)", async () => {
  const { alice, threadId } = await githubThread();
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
  });
  const running = await runningTurn(alice, threadId);
  let failed = 0;
  const failures = failLateInserts(() => failed++ < 2);
  const runner = host.runners.get(running.huskId);
  runner?.pushEvent(running.turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "late",
  });
  let all: Stored[] = [];
  await until(async () => {
    all = (await storedEvents(alice, threadId)).events;
    return all.length === 2;
  }, 10_000);
  expect(statuses(all)).toEqual(["turn.started", "late"]);
  expect(failures.count).toBe(2);
  const refusals = (
    h.app.services.turns as unknown as {
      refusals: Map<string, unknown>;
    }
  ).refusals;
  expect(refusals.has(running.turnId)).toBe(false);
  expect(await droppedNotices(threadId)).toHaveLength(0);
}, 15_000);

test("the end of a turn clears the refusal count of its line (#597)", async () => {
  const { alice, threadId } = await githubThread();
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
  });
  const running = await runningTurn(alice, threadId);
  // The thread's lock stops the pump, so nothing reopens the closed channel
  // and replays the line. A refused line closes its channel, and another
  // pump can reopen it at once: the line would be refused a second and a
  // third time, and then skipped, which clears the count as well.
  const turns = h.app.services.turns as unknown as {
    withThread(threadId: string, fn: () => Promise<unknown>): Promise<unknown>;
    refusals: Map<string, unknown>;
  };
  let release!: () => void;
  let holding!: () => void;
  const locked = new Promise<void>((resolve) => (holding = resolve));
  const held = turns.withThread(
    threadId,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        holding();
      }),
  );
  await locked;
  const failures = failLateInserts(() => true);
  const runner = host.runners.get(running.huskId);
  runner?.pushEvent(running.turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "late",
  });
  const { refusals } = turns;
  // The server records the refusal only after the rollback, so wait for the
  // map, not only for the failed insert.
  await until(() => failures.count === 1 && refusals.has(running.turnId));
  expect(refusals.has(running.turnId)).toBe(true);
  // Deleting the thread ends its running turn on the server.
  await h.app.services.turns.deleteThread(threadId);
  expect(refusals.has(running.turnId)).toBe(false);
  expect(failures.count).toBe(1);
  release();
  await held;
});

test("a turn.dropped past a refused seq resets its count, so the next seq gets its own 3 tries (#597)", async () => {
  const { alice, threadId } = await githubThread();
  // Raw lines on the agent-events channel, as in restart.test.ts. The fake
  // runner does not know them, so it does not replay them.
  const channels: StreamChannel[] = [];
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
    host: {
      onStream: (open, channel) => {
        if (open.kind !== "agent-events") return channel.close("no");
        channels.push(channel);
        host.runnerFor(open.huskId).attach(channel);
      },
    },
  });
  const running = await runningTurn(alice, threadId);
  const failures = { a: 0, b: 0 };
  failInserts((status) => {
    if (status === "a") {
      failures.a++;
      return true;
    }
    if (status === "b") return ++failures.b === 1;
    return false;
  });
  // Writes a line on the newest channel. `count` is the number of
  // channels that the server opened so far.
  const write = (line: unknown) => channels.at(-1)?.write(encodeLine(line));
  const reopened = async (count: number) => {
    await until(() => channels.length > count && !channels.at(-1)?.closed);
  };
  const seqA = {
    type: "turn.event",
    turnId: running.turnId,
    seq: 1,
    event: { type: "system", subtype: "hd_marker", status: "a" },
  };
  const seqB = {
    type: "turn.event",
    turnId: running.turnId,
    seq: 2,
    event: { type: "system", subtype: "hd_marker", status: "b" },
  };
  // Seq A is refused 2 times.
  for (let i = 1; i <= 2; i++) {
    const count = channels.length;
    write(seqA);
    await until(() => failures.a === i);
    await reopened(count);
  }
  // The runner lost seq A, and sends seq B, which is refused 1 time.
  let count = channels.length;
  write({
    type: "turn.dropped",
    turnId: running.turnId,
    dropped: 1,
    afterSeq: 0,
    throughSeq: 1,
  });
  write(seqB);
  await until(() => failures.b === 1);
  await reopened(count);
  count = channels.length;
  // The replay of seq B is stored.
  write(seqB);
  let all: Stored[] = [];
  await until(async () => {
    all = (await storedEvents(alice, threadId)).events;
    return all.length === 2;
  }, 5_000);
  expect(statuses(all)).toEqual(["turn.started", "b"]);
  expect(failures).toEqual({ a: 2, b: 2 });
  // Only the turn.dropped notice, and no notice for a skipped seq.
  const notices = await droppedNotices(threadId);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.message).toContain("event buffer");
}, 15_000);

test.skipIf(!process.env.HD_TEST_DATABASE_URL)(
  "a held event write on one thread does not delay another thread, on Postgres (#568)",
  async () => {
    const { alice, threadId, newThread } = await githubThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const slow = await runningTurn(alice, threadId);
    const otherId = await newThread();
    const other = await runningTurn(alice, otherId);
    const hold = holdTurnEventInsert(isLate);
    host.runners.get(slow.huskId)?.pushEvent(slow.turnId, {
      type: "system",
      subtype: "hd_marker",
      status: "late",
    });
    await hold.held;
    host.runners.get(other.huskId)?.pushEvent(other.turnId, {
      type: "system",
      subtype: "hd_marker",
      status: "other",
    });
    await until(
      async () => (await storedEvents(alice, otherId)).events.length === 2,
    );
    hold.release();
    await until(
      async () => (await storedEvents(alice, threadId)).events.length === 2,
    );
  },
);
