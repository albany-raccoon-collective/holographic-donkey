import {
  cutWakeText,
  type EventKind,
  formatEventLines,
  type HdEvent,
  HUSK_WAKE_HEADER,
  HUSK_WAKES_PER_HOUR,
  type HuskWake,
  type HuskWakeResult,
  huskStateWakeHeader,
  MAX_PENDING_WAKEUPS,
  type Notify,
  noticeWakeHeader,
  type PendingWakeup,
  subscriptionEndedWakeHeader,
  subthreadWakeHeader,
  type ThreadSubscription,
  type ThreadWakeEvent,
  timerWakeHeader,
  turnEndedWakeHeader,
  turnStartedWakeHeader,
  turnWaitingWakeHeader,
  WAKE_MAX_LINES,
  WAKEUP_MAX_SECONDS,
  WAKEUP_MIN_SECONDS,
  type WakeTurnOutcome,
  wakeDroppedLine,
  wakeOverflowLine,
} from "@holographic-donkey/protocol";
import type { AgentLimits } from "./config.ts";
import { type Db, one, type Row } from "./db.ts";
import {
  discordWakeStillWanted,
  endExpiredDiscordSubscriptions,
  isDiscordKind,
} from "./discord-events.ts";
import { isRouterEvent, ROUTER_WAKE_LINE } from "./discord-router.ts";
import {
  EventFeed,
  endedThreadSubscriptions,
  eventView,
  lastSeq,
  pruneEvents,
  sequenceAll,
} from "./event-log.ts";
import { HttpError, notFound } from "./http.ts";
import { moveIdleWakeups } from "./idle-wakeups.ts";
import { withKeyLock } from "./key-lock.ts";
import type { Logger } from "./log.ts";
import { defaultEffort, defaultModel } from "./routes/me.ts";
import { threadDeleted, usableThread } from "./thread-access.ts";
import { transcriptOf } from "./transcript.ts";
import {
  insertWakeTurn,
  type MessageWake,
  type NotifyTarget,
  type Turns,
} from "./turns.ts";

// Wakes (#771). A wake queues one turn in its notify thread, sent as that
// thread's creator, so it is billed to the creator and counts against the
// creator's cap (W4). The sources:
// - W1: the end of a turn whose call had `notify`, and of each turn of a
//   thread that a thread subscription watches. The transaction that ends
//   the turn writes one `wake_outbox` row for each notify thread, so a
//   restart does not lose it; `tick` delivers the rows.
// - W2: a wakeup of `schedule_wakeup`. `tick` fires each pending wakeup
//   whose time came, also one from before a restart. An idle wakeup (#942)
//   has `idle_for`: each other wake that is queued in its thread, and each
//   turn start of its thread, moves its `fire_at` (`moveIdleWakeups` in
//   `idle-wakeups.ts`).
// - W6: `hd-wake` in a husk, as `husk.wake` from the host agent.
// While a wake turn is queued in the notify thread, a new wake joins it as
// one more line, so a burst gives one turn (W4). A wake turn has the hop
// count of the turn that caused it plus 1, and a wake over the hop limit is
// dropped. A wake to a deleted thread is dropped; a wake unarchives the
// thread (W5).

/** The kept answers of `hd-wake` calls go after this time. */
/**
 * The thread for a wake call (notify, subscribe, schedule, cancel), which
 * needs a member that can write it (#771). A user who cannot read the thread
 * gets 404, as for a missing one. A user who can read it but is not a member
 * gets 403 `forbidden`, also on a `public-read-write` thread. A deleted
 * thread gets 409 `thread-deleted`.
 */
async function wakeMember(db: Db, userId: string, threadId: string) {
  const { row, member } = await usableThread(db, userId, threadId, "read");
  if (!member) {
    throw new HttpError(
      "forbidden",
      "Only a member of this thread can do this. Ask its creator to add you as a member.",
    );
  }
  if (row.deleted_at) throw threadDeleted();
  return row;
}

export const HUSK_WAKE_KEEP_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;

/** The caller of a wake tool: a user, and the husk call's thread and turn, if any. */
export interface WakeCaller {
  userId: string;
  husk?: { threadId: string; turnId: string };
}

/**
 * One wake: its line, and the hop count that it gives the turn. A line of
 * the event log has `seq`, its lowest seq, and `events`, the count of its
 * events (default 1). When it does not fit in a full wake turn, its events
 * stay in the log, and the overflow line names a cursor before them
 * (#1044). A line with no seq, such as a timer or `hd-wake`, is dropped and
 * counted, as before.
 */
export interface WakeLine {
  text: string;
  hop: number;
  seq?: number;
  events?: number;
}

/**
 * What a wake did: queued a new turn, joined one, or was dropped. `not-now`:
 * no wake turn was queued, and `mayCreate` said not to make one.
 */
export type WakeOutcome =
  | { turnId: string; created: boolean }
  | { dropped: "deleted" | "hop-limit" | "not-now" };

/** The source of a message of GitHub events (#579), which joins wake turns too (#1044). */
export interface GithubWake {
  kind: "github";
}

/** The options of `wakeIn` for a message of GitHub events (#1044). */
export interface WakeInOptions {
  /**
   * The sender of the turn: a queued wake turn joins only with the same
   * sender, so a wake is never billed to another user. Default: the
   * thread's creator.
   */
  senderUserId?: string;
  /** Asked when no wake turn of the sender is queued: false makes no new turn. */
  mayCreate?: () => Promise<boolean>;
}

export interface WakesDeps {
  db: Db;
  turns: Turns;
  log: Logger;
  agentLimits: () => AgentLimits;
  now: () => Date;
  /** How often `tick` runs after `start`. Default 5 s. */
  intervalMs?: number;
}

const iso = (value: unknown) => new Date(value as string).toISOString();

export function subscriptionView(row: Row): ThreadSubscription {
  return {
    id: row.id as string,
    threadId: row.thread_id as string,
    watchThreadId: row.watch_thread_id as string,
    includeSubthreads: row.include_subthreads === true,
    on: (typeof row.on_events === "string"
      ? JSON.parse(row.on_events)
      : (row.on_events ?? ["ended"])) as ThreadWakeEvent[],
    subscriberUserId: row.subscriber_user_id as string,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
  };
}

export function wakeupView(row: Row): PendingWakeup {
  return {
    id: row.id as string,
    threadId: row.thread_id as string,
    creatorUserId: row.creator_user_id as string,
    text: row.text as string,
    fireAt: iso(row.fire_at),
    ...(row.idle_for == null ? {} : { idleFor: Number(row.idle_for) }),
    createdAt: iso(row.created_at),
  };
}

/** The pending wakeups of a thread, soonest first. */
export async function pendingWakeups(
  db: Db,
  threadId: string,
): Promise<PendingWakeup[]> {
  const rows = await db.query(
    `SELECT * FROM wakeups WHERE thread_id = $1 AND state = 'pending'
     ORDER BY fire_at, id`,
    [threadId],
  );
  return rows.map(wakeupView);
}

/** The active subscriptions in which `threadId` is the notify thread, oldest first. */
export async function threadSubscriptions(
  db: Db,
  threadId: string,
  now: Date,
): Promise<ThreadSubscription[]> {
  const rows = await db.query(
    `SELECT * FROM thread_subscriptions WHERE thread_id = $1 AND expires_at > $2
     ORDER BY created_at, id`,
    [threadId, now],
  );
  return rows.map(subscriptionView);
}

/**
 * The last assistant text of a turn, from its stored events: the `text`
 * events of its last line with text, or else the `text` of its `result`
 * event. Empty if it has none. An old row is read through
 * `fromClaudeCode()` (#1060 D-Q1 M3).
 */
export async function lastAssistantText(
  db: Db,
  threadId: string,
  turnId: string,
): Promise<string> {
  const rows = await db.query<{ event: unknown }>(
    `SELECT event FROM turn_events
     WHERE thread_id = $1 AND turn_id = $2 AND event->>'type' = 'turn.event'
       AND (event->'event'->>'type' IN ('assistant', 'result')
         OR event->'events' @> '[{"kind": "text"}]'
         OR event->'events' @> '[{"kind": "result"}]')
     ORDER BY seq DESC LIMIT 200`,
    [threadId, turnId],
  );
  let result = "";
  for (const { event } of rows) {
    const events = transcriptOf(event);
    const text = events
      .flatMap((item) => (item.kind === "text" ? [item.text] : []))
      .join("\n\n");
    if (text) return text;
    for (const item of events) {
      if (item.kind === "result" && !result && item.text) result = item.text;
    }
  }
  return result;
}

export class Wakes {
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private again = false;
  /** The `hd-wake` calls of each husk run one at a time, for the rate limit. */
  private readonly huskLocks = new Map<string, Promise<void>>();

  constructor(private readonly deps: WakesDeps) {}

  // W1: notify.

  /**
   * The notify thread of a call with `notify`, with its `on` (#1044), or
   * undefined without it. From a husk call, it defaults to the calling
   * thread. From an MCP token, it is required. The caller must be a member
   * of it and able to write it.
   */
  async notifyThread(
    caller: WakeCaller,
    notify: Notify | undefined,
  ): Promise<NotifyTarget | undefined> {
    if (!notify) return undefined;
    const threadId = notify.threadId ?? caller.husk?.threadId;
    if (!threadId) {
      throw new HttpError(
        "invalid-request",
        "notify.threadId: give the thread to wake. Only a call from a husk has a default.",
      );
    }
    await wakeMember(this.deps.db, caller.userId, threadId);
    return { threadId, on: [...notify.on] };
  }

  // W1: thread subscriptions.

  /**
   * Thread `threadId` wakes at each turn end of each watched thread. The
   * caller must be a member of `threadId` and able to write it, and able
   * to read each watched thread. A pair that exists gets the new expiry
   * and the new `includeSubthreads`. With `includeSubthreads`, a turn end
   * in a subthread of a watched thread also wakes `threadId` (#924), as
   * `recordTurnEnding` says.
   */
  async subscribe(
    caller: WakeCaller,
    input: {
      threadId: string;
      watchThreadIds: string[];
      expiresInDays: number;
      includeSubthreads?: boolean;
      /** The wake events (#1044). Default `["ended"]`. */
      on?: ThreadWakeEvent[];
    },
  ): Promise<ThreadSubscription[]> {
    const db = this.deps.db;
    const notify = await wakeMember(db, caller.userId, input.threadId);
    for (const watchId of input.watchThreadIds) {
      if (watchId === notify.id) {
        throw new HttpError(
          "invalid-request",
          "watchThreadIds: a thread cannot watch itself.",
        );
      }
      const { row } = await usableThread(db, caller.userId, watchId, "read");
      if (row.deleted_at) throw threadDeleted();
    }
    const now = this.deps.now();
    const expiresAt = new Date(
      now.getTime() + input.expiresInDays * 24 * HOUR_MS,
    );
    const rows = await db.transaction(async (tx) => {
      const expired = await tx.query(
        "DELETE FROM thread_subscriptions WHERE thread_id = $1 AND expires_at <= $2 RETURNING *",
        [notify.id, now],
      );
      await endedThreadSubscriptions(tx, expired, "expired", now);
      // The cursor of a new subscription starts at the newest event (#1044).
      const after = await lastSeq(tx);
      const made: Row[] = [];
      for (const watchId of input.watchThreadIds) {
        const row = await one(
          tx,
          `INSERT INTO thread_subscriptions (id, thread_id, watch_thread_id, subscriber_user_id, created_at, expires_at, include_subthreads, after_seq, on_events)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text::jsonb)
           ON CONFLICT (thread_id, watch_thread_id) DO UPDATE SET
             expires_at = EXCLUDED.expires_at,
             include_subthreads = EXCLUDED.include_subthreads,
             on_events = EXCLUDED.on_events
           RETURNING *`,
          [
            crypto.randomUUID(),
            notify.id,
            watchId,
            notify.creator_user_id,
            now,
            expiresAt,
            input.includeSubthreads === true,
            after,
            JSON.stringify(input.on ?? ["ended"]),
          ],
        );
        if (row) made.push(row);
      }
      return made;
    });
    this.deps.turns.onThreadChanged?.(notify.id as string);
    return rows.map(subscriptionView);
  }

  /** Ends the subscriptions of `threadId` to the watched threads. Returns the ones that ended. */
  async unsubscribe(
    caller: WakeCaller,
    input: { threadId: string; watchThreadIds: string[] },
  ): Promise<string[]> {
    const notify = await wakeMember(
      this.deps.db,
      caller.userId,
      input.threadId,
    );
    const now = this.deps.now();
    const rows = await this.deps.db.transaction(async (tx) => {
      const ended = await tx.query(
        `DELETE FROM thread_subscriptions WHERE thread_id = $1
           AND watch_thread_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))
           AND expires_at > $3
         RETURNING *`,
        [notify.id, JSON.stringify(input.watchThreadIds), now],
      );
      await endedThreadSubscriptions(tx, ended, "unsubscribed", now);
      return ended as { watch_thread_id: string }[];
    });
    if (rows.length > 0) this.deps.turns.onThreadChanged?.(notify.id as string);
    const ended = new Set(rows.map((row) => row.watch_thread_id));
    return input.watchThreadIds.filter((id) => ended.has(id));
  }

  // W2: timers.

  /** The thread of a wakeup tool: the given one, or the husk call's own. */
  private wakeupThread(caller: WakeCaller, threadId: string | undefined) {
    const id = threadId ?? caller.husk?.threadId;
    if (!id) {
      throw new HttpError(
        "invalid-request",
        "threadId: give the thread. Only a call from a husk has a default.",
      );
    }
    return id;
  }

  /**
   * Schedules one wake turn in the thread. The caller must be a member of
   * the thread and able to write it. The same `wakeupId` again returns the
   * first wakeup and changes nothing.
   */
  async schedule(
    caller: WakeCaller,
    input: {
      threadId?: string;
      wakeupId: string;
      inSeconds?: number;
      at?: string;
      idleFor?: number;
      text: string;
    },
  ): Promise<PendingWakeup> {
    const db = this.deps.db;
    const threadId = this.wakeupThread(caller, input.threadId);
    await wakeMember(db, caller.userId, threadId);
    const now = this.deps.now();
    // An idle wakeup (#942) starts as a wakeup at now plus idleFor.
    const fireAt =
      input.at !== undefined
        ? new Date(input.at)
        : new Date(
            now.getTime() +
              (input.idleFor ?? (input.inSeconds as number)) * 1000,
          );
    const offset = (fireAt.getTime() - now.getTime()) / 1000;
    if (
      input.at !== undefined &&
      (offset < WAKEUP_MIN_SECONDS || offset > WAKEUP_MAX_SECONDS)
    ) {
      throw new HttpError(
        "invalid-request",
        `at: give a time from ${WAKEUP_MIN_SECONDS} seconds to ${WAKEUP_MAX_SECONDS / 86_400} days after the server's time, ${now.toISOString()}.`,
      );
    }
    const hop = await this.causeHop(db, caller);
    const max = this.deps.agentLimits().maxHopCount;
    const row = await db.transaction(async (tx) => {
      const locked = await one(
        tx,
        "SELECT deleted_at FROM threads WHERE id = $1 FOR UPDATE",
        [threadId],
      );
      if (!locked) throw notFound();
      if (locked.deleted_at) throw threadDeleted();
      const known = await one(tx, "SELECT * FROM wakeups WHERE id = $1", [
        input.wakeupId,
      ]);
      if (known) {
        if (
          known.thread_id !== threadId ||
          known.creator_user_id !== caller.userId
        ) {
          throw new HttpError(
            "conflict",
            "This wakeupId is already used. Make a new one for each wakeup.",
          );
        }
        return known;
      }
      if (hop > max) {
        throw new HttpError(
          "hop-limit",
          `This wakeup would have hop count ${hop}, over the hop count limit of ${max}.`,
        );
      }
      const pending = await one<{ n: string | number }>(
        tx,
        "SELECT count(*) AS n FROM wakeups WHERE thread_id = $1 AND state = 'pending'",
        [threadId],
      );
      if (Number(pending?.n) >= MAX_PENDING_WAKEUPS) {
        throw new HttpError(
          "subscription-limit",
          `This thread has ${MAX_PENDING_WAKEUPS} pending wakeups, the most it can have. Cancel one first.`,
        );
      }
      return one(
        tx,
        `INSERT INTO wakeups (id, thread_id, creator_user_id, text, fire_at, created_at, hop_count, state, idle_for)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8) RETURNING *`,
        [
          input.wakeupId,
          threadId,
          caller.userId,
          input.text,
          fireAt,
          now,
          hop,
          input.idleFor ?? null,
        ],
      );
    });
    this.deps.turns.onThreadChanged?.(threadId);
    return wakeupView(row as Row);
  }

  /** Cancels a pending wakeup of a thread that the caller can write. */
  async cancel(caller: WakeCaller, wakeupId: string): Promise<PendingWakeup> {
    const db = this.deps.db;
    const row = await one(db, "SELECT * FROM wakeups WHERE id = $1", [
      wakeupId,
    ]);
    if (!row) throw notFound();
    await wakeMember(db, caller.userId, row.thread_id as string);
    const done = await one(
      db,
      `UPDATE wakeups SET state = 'cancelled', ended_at = $2
       WHERE id = $1 AND state = 'pending' RETURNING *`,
      [wakeupId, this.deps.now()],
    );
    if (!done) {
      throw new HttpError(
        "conflict",
        `This wakeup is ${row.state}, so it cannot be cancelled.`,
      );
    }
    this.deps.turns.onThreadChanged?.(row.thread_id as string);
    return wakeupView(done);
  }

  /** The pending wakeups of a thread that the caller can read, soonest first. */
  async list(
    caller: WakeCaller,
    threadId: string | undefined,
  ): Promise<PendingWakeup[]> {
    const id = this.wakeupThread(caller, threadId);
    const { row } = await usableThread(this.deps.db, caller.userId, id, "read");
    return pendingWakeups(this.deps.db, row.id as string);
  }

  /**
   * The hop count of a wake that the caller's call makes: the hop count of
   * the husk call's turn plus 1, or 0 for a call with no turn.
   */
  private async causeHop(db: Db, caller: WakeCaller): Promise<number> {
    if (!caller.husk) return 0;
    const row = await one<{ hop_count: number }>(
      db,
      "SELECT hop_count FROM messages WHERE turn_id = $1",
      [caller.husk.turnId],
    );
    return Number(row?.hop_count ?? 0) + 1;
  }

  // The wake itself.

  /**
   * Queues the wakes in the thread, in the transaction `tx`. It locks the
   * thread's row first, as a message does, then the queued wake turn's row.
   * A wake turn of the same sender that is queued in the thread gets the
   * lines, until it has `WAKE_MAX_LINES`. Else a new wake turn has the
   * lines, with the sender (default: the thread's creator), and the thread
   * is unarchived. The turn's source is the source of its first wake; a
   * `github` source gives a message of GitHub events (#579, #1044). Lines
   * over the hop limit are dropped. A line that does not fit is dropped and
   * counted, if it has no seq; the events of a line with a seq stay in the
   * event log, and the last line of the turn names a cursor before them
   * (`wakeOverflowLine`, #1044). A wake that is queued, also one that joins
   * a queued turn, moves the idle wakeups of the thread (#942), but not the
   * wakeup that fires it. Call `turns.wakeQueued` after the commit.
   */
  async wakeIn(
    tx: Db,
    threadId: string,
    lines: WakeLine[],
    wake: MessageWake | GithubWake,
    options: WakeInOptions = {},
  ): Promise<WakeOutcome> {
    // FOR NO KEY UPDATE, not FOR UPDATE: it waits for a message, an
    // archive, and a delete, which take FOR UPDATE, and for other wakes. A
    // turn end inserts turn_events with a foreign key to this row, which
    // takes FOR KEY SHARE after its turn row lock; FOR UPDATE here, with the
    // turn row lock below, could deadlock with it.
    const thread = await one(
      tx,
      "SELECT deleted_at, creator_user_id FROM threads WHERE id = $1 FOR NO KEY UPDATE",
      [threadId],
    );
    if (!thread || thread.deleted_at) return { dropped: "deleted" };
    const max = this.deps.agentLimits().maxHopCount;
    const kept = lines.filter((line) => line.hop <= max);
    if (kept.length === 0) return { dropped: "hop-limit" };
    const hop = Math.max(...kept.map((line) => line.hop));
    const sender = options.senderUserId ?? (thread.creator_user_id as string);
    // FOR UPDATE of the turn row: the pump's update to running waits for
    // this commit, and then `sendStart` reads the new text. A turn that is
    // running already gets no more lines.
    const queued = await one(
      tx,
      `SELECT w.*, t.id FROM wake_turns w JOIN turns t ON t.id = w.turn_id
       WHERE w.thread_id = $1 AND t.status = 'queued' AND t.sender_user_id = $2
       ORDER BY t.queued_at, t.id LIMIT 1 FOR UPDATE OF t, w`,
      [threadId, sender],
    );
    if (!queued && options.mayCreate && !(await options.mayCreate())) {
      return { dropped: "not-now" };
    }
    // From here the wake is queued, so it moves the idle wakeups (#942),
    // under the thread's row lock, as a turn start does.
    await moveIdleWakeups(
      tx,
      threadId,
      this.deps.now(),
      wake.kind === "timer" ? wake.wakeupId : undefined,
    );
    const room = queued
      ? Math.max(0, WAKE_MAX_LINES - Number(queued.lines))
      : WAKE_MAX_LINES;
    const fits = kept.slice(0, room);
    const rest = kept.slice(room);
    const full: Full = {
      dropped: Number(queued?.dropped ?? 0),
      overflow: Number(queued?.overflow ?? 0),
      overflowAfter:
        queued?.overflow_after == null ? null : Number(queued.overflow_after),
    };
    for (const line of rest) {
      if (line.seq === undefined) {
        full.dropped += 1;
        continue;
      }
      full.overflow += line.events ?? 1;
      const before = line.seq - 1;
      full.overflowAfter =
        full.overflowAfter === null
          ? before
          : Math.min(full.overflowAfter, before);
    }
    const joined = fits.map((line) => line.text);
    if (queued) {
      const turnId = queued.turn_id as string;
      const body = [queued.body as string, ...joined].join("\n\n");
      await tx.query(
        `UPDATE wake_turns SET lines = $2, dropped = $3, body = $4, overflow = $5, overflow_after = $6
         WHERE turn_id = $1`,
        [
          turnId,
          Number(queued.lines) + joined.length,
          full.dropped,
          body,
          full.overflow,
          full.overflowAfter,
        ],
      );
      await tx.query(
        "UPDATE messages SET text = $2, hop_count = greatest(hop_count, $3) WHERE turn_id = $1",
        [turnId, withDropped(body, full), hop],
      );
      return { turnId, created: false };
    }
    const turnId = crypto.randomUUID();
    const body = joined.join("\n\n");
    await insertWakeTurn(tx, {
      threadId,
      senderUserId: sender,
      turnId,
      text: withDropped(body, full),
      model: await defaultModel(tx, sender),
      effort: await defaultEffort(tx, sender),
      hopCount: hop,
      ...(wake.kind === "github" ? { source: "github" as const } : { wake }),
    });
    await tx.query(
      `INSERT INTO wake_turns (turn_id, thread_id, lines, dropped, body, overflow, overflow_after)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        turnId,
        threadId,
        joined.length,
        full.dropped,
        body,
        full.overflow,
        full.overflowAfter,
      ],
    );
    // A wake unarchives the thread, as a message does (W5). A message of
    // GitHub events does not: its delivery skips an archived thread.
    if (wake.kind !== "github") {
      await tx.query(
        "UPDATE threads SET archived_at = NULL WHERE id = $1 AND archived_at IS NOT NULL",
        [threadId],
      );
    }
    return { turnId, created: true };
  }

  /** Runs `wakeIn` in its own transaction, and starts or publishes the turn. */
  private async wake(
    threadId: string,
    write: (tx: Db) => Promise<WakeOutcome | undefined>,
  ): Promise<WakeOutcome | undefined> {
    const outcome = await this.deps.db.transaction(write);
    if (outcome && "turnId" in outcome) {
      await this.deps.turns.wakeQueued(
        threadId,
        outcome.turnId,
        outcome.created,
      );
    }
    return outcome;
  }

  /**
   * Records the turn-end wakes of a turn, in the transaction that ends it:
   * one outbox row for its `notify` thread and for each thread whose active
   * subscription watches its thread. A subscription with
   * `include_subthreads` also watches each subthread of its watched thread,
   * at each depth (#924): the query walks up from the turn's thread through
   * `parent_thread_id` while the thread is a subthread (it has a
   * `husk_thread_id`). A thread that `start_thread` made has its own husk,
   * so the walk stops there. A subthread does not wake itself. The outbox
   * row names the thread of the turn, so the delivery checks that the
   * subscriber can read that thread, and the header names it. It only
   * inserts rows, and takes no lock on a notify thread.
   */
  async recordTurnEnding(
    tx: Db,
    turnId: string,
    status: WakeTurnOutcome,
  ): Promise<void> {
    await tx.query(
      `WITH RECURSIVE up(id, parent_id, sub) AS (
         SELECT th.id, th.parent_thread_id, th.husk_thread_id IS NOT NULL
         FROM turns t JOIN threads th ON th.id = t.thread_id WHERE t.id = $1
         UNION
         SELECT p.id, p.parent_thread_id, p.husk_thread_id IS NOT NULL
         FROM up JOIN threads p ON p.id = up.parent_id WHERE up.sub
       )
       INSERT INTO wake_outbox (thread_id, watch_thread_id, turn_id, outcome, created_at)
       SELECT n.thread_id, t.thread_id, t.id, $2, $3 FROM turns t
       CROSS JOIN LATERAL (
         SELECT t.notify_thread_id AS thread_id WHERE t.notify_thread_id IS NOT NULL
           AND t.notify_on @> '["ended"]'
         UNION
         SELECT s.thread_id FROM thread_subscriptions s
         WHERE s.watch_thread_id = t.thread_id AND s.expires_at > $3
           AND s.on_events @> '["ended"]'
         UNION
         SELECT s.thread_id FROM thread_subscriptions s
         JOIN up ON up.id = s.watch_thread_id
         WHERE up.id <> t.thread_id AND s.include_subthreads
           AND s.thread_id <> t.thread_id AND s.expires_at > $3
           AND s.on_events @> '["ended"]'
       ) n
       WHERE t.id = $1
       ON CONFLICT (thread_id, turn_id) DO NOTHING`,
      [turnId, status, this.deps.now()],
    );
  }

  // W6: hd-wake.

  /**
   * Answers one `husk.wake` from `hostId`. The hub checked that the husk
   * is on this host. The wake goes to the husk's own thread, or to a
   * subthread of the same husk. A repeat of a `wakeId` gets the first
   * answer. At most `HUSK_WAKES_PER_HOUR` queued wakes of one husk in an
   * hour.
   */
  huskWake(
    hostId: string,
    message: HuskWake,
  ): Promise<HuskWakeResult["response"]> {
    return withKeyLock(this.huskLocks, message.huskId, () =>
      this.huskWakeNow(hostId, message),
    );
  }

  private async huskWakeNow(
    hostId: string,
    message: HuskWake,
  ): Promise<HuskWakeResult["response"]> {
    const db = this.deps.db;
    const kept = await one<{ response: unknown }>(
      db,
      "SELECT response FROM husk_wakes WHERE husk_id = $1 AND wake_id = $2",
      [message.huskId, message.wakeId],
    );
    if (kept) {
      return (
        typeof kept.response === "string"
          ? JSON.parse(kept.response)
          : kept.response
      ) as HuskWakeResult["response"];
    }
    const refuse = (
      code: "not-allowed" | "rate-limited" | "dropped",
      text: string,
    ): HuskWakeResult["response"] => ({
      ok: false,
      error: { code, message: text },
    });
    const husk = await one(
      db,
      `SELECT thread_id FROM husks WHERE id = $1 AND host_id = $2
         AND state NOT IN ('deleted', 'failed')`,
      [message.huskId, hostId],
    );
    let response: HuskWakeResult["response"];
    let queued: { threadId: string; turnId: string; created: boolean } | null =
      null;
    const now = this.deps.now();
    if (!husk) {
      response = refuse("not-allowed", "This host has no such husk.");
    } else {
      const ownerId = husk.thread_id as string;
      const threadId = message.threadId ?? ownerId;
      const target =
        threadId === ownerId
          ? { id: ownerId }
          : await one(
              db,
              "SELECT id FROM threads WHERE id = $1 AND husk_thread_id = $2",
              [threadId, ownerId],
            );
      const recent = await one<{ n: string | number }>(
        db,
        `SELECT count(*) AS n FROM husk_wakes
         WHERE husk_id = $1 AND queued AND created_at > $2`,
        [message.huskId, new Date(now.getTime() - HOUR_MS)],
      );
      if (!target) {
        response = refuse(
          "not-allowed",
          "hd-wake --thread takes only a subthread of this husk.",
        );
      } else if (Number(recent?.n) >= HUSK_WAKES_PER_HOUR) {
        response = refuse(
          "rate-limited",
          `This husk sent ${HUSK_WAKES_PER_HOUR} wakes in the last hour, the most it can send. Try again later.`,
        );
      } else {
        const outcome = await db.transaction(async (tx) => {
          const hop = await one<{ hop_count: number }>(
            tx,
            `SELECT m.hop_count FROM turns t JOIN messages m ON m.turn_id = t.id
             WHERE t.thread_id = $1 AND t.started_at IS NOT NULL
             ORDER BY t.started_at DESC, t.id DESC LIMIT 1`,
            [threadId],
          );
          const result = await this.wakeIn(
            tx,
            threadId,
            [
              {
                text: `${HUSK_WAKE_HEADER}\n${cutWakeText(message.text)}`,
                hop: hop ? Number(hop.hop_count) + 1 : 0,
              },
            ],
            { kind: "husk" },
          );
          const answer: HuskWakeResult["response"] =
            "turnId" in result
              ? { ok: true, turnId: result.turnId }
              : refuse(
                  "dropped",
                  result.dropped === "deleted"
                    ? "The thread is deleted."
                    : "The hop count limit stops this wake.",
                );
          await keep(tx, message, answer, now);
          return { result, answer };
        });
        response = outcome.answer;
        if ("turnId" in outcome.result) {
          queued = { threadId, ...outcome.result };
        }
      }
    }
    if (!queued) {
      // A refusal is kept too, so a repeat gets the same answer.
      await keep(db, message, response, now);
    } else {
      await this.deps.turns.wakeQueued(
        queued.threadId,
        queued.turnId,
        queued.created,
      );
    }
    return response;
  }

  // The delivery.

  /**
   * The waits of `wait_events` (#1045). Each sequence run that gives seqs
   * wakes them.
   */
  readonly feed = new EventFeed();

  /** Gives the seqs to the events of the log that have none (#1044). */
  async sequence(): Promise<void> {
    if ((await sequenceAll(this.deps.db, this.deps.now())) > 0) {
      this.feed.notify();
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.kick(), this.deps.intervalMs ?? 5000);
    // A wakeup whose time passed while the server was down fires now.
    this.kick();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Runs `tick` soon. Ticks run one at a time. */
  kick(): void {
    void this.tick().catch((error) =>
      this.deps.log.error("wake delivery failed", { error }),
    );
  }

  /**
   * Fires the wakeups whose time came, delivers the turn-end wakes, and
   * deletes the expired subscriptions and old `hd-wake` answers. One tick
   * runs at a time; a call during a tick runs one more tick after it.
   */
  async tick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.sequence();
          await this.fireDue();
          await this.deliverOutbox();
          await this.deliverEvents();
          await this.prune();
        } while (this.again);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  private async prune(): Promise<void> {
    const now = this.deps.now();
    await this.deps.db.transaction(async (tx) => {
      const expired = await tx.query(
        "DELETE FROM thread_subscriptions WHERE expires_at <= $1 RETURNING *",
        [now],
      );
      await endedThreadSubscriptions(tx, expired, "expired", now);
      // Their events get a seq in the next round of this tick.
      if (expired.length > 0) this.again = true;
    });
    // The trigger writes the `subscription.ended` event of each (#1047).
    if ((await endExpiredDiscordSubscriptions(this.deps.db, now)) > 0) {
      this.again = true;
    }
    await pruneEvents(this.deps.db, now);
    await this.deps.db.query("DELETE FROM husk_wakes WHERE created_at < $1", [
      new Date(now.getTime() - HUSK_WAKE_KEEP_MS),
    ]);
  }

  /** Fires each pending wakeup whose time came, oldest first. */
  private async fireDue(): Promise<void> {
    for (;;) {
      const due = await this.deps.db.query(
        `SELECT * FROM wakeups WHERE state = 'pending' AND fire_at <= $1
         ORDER BY fire_at, id LIMIT 100`,
        [this.deps.now()],
      );
      for (const wakeup of due) {
        try {
          await this.fire(wakeup);
        } catch (error) {
          // One wakeup must not stop the ones after it.
          this.deps.log.error("wakeup failed", { wakeupId: wakeup.id, error });
        }
      }
      if (due.length < 100) return;
    }
  }

  private async fire(wakeup: Row): Promise<void> {
    const threadId = wakeup.thread_id as string;
    const wakeupId = wakeup.id as string;
    await this.wake(threadId, async (tx) => {
      // The thread's row lock first, as every wake takes it. A move of an
      // idle wakeup (#942) holds it too, so this read sees the moved
      // fire_at, and a wakeup that moved after the due query does not fire.
      await tx.query("SELECT 1 FROM threads WHERE id = $1 FOR NO KEY UPDATE", [
        threadId,
      ]);
      const still = await one(
        tx,
        `SELECT 1 FROM wakeups WHERE id = $1 AND state = 'pending' AND fire_at <= $2
         FOR UPDATE`,
        [wakeupId, this.deps.now()],
      );
      if (!still) return undefined;
      const outcome = await this.wakeIn(
        tx,
        threadId,
        [
          {
            text: `${timerWakeHeader(wakeupId)}\n${cutWakeText(wakeup.text as string)}`,
            hop: Number(wakeup.hop_count),
          },
        ],
        { kind: "timer", wakeupId },
      );
      await tx.query(
        "UPDATE wakeups SET state = $2, ended_at = $3, turn_id = $4 WHERE id = $1",
        [
          wakeupId,
          "turnId" in outcome ? "fired" : "dropped",
          this.deps.now(),
          "turnId" in outcome ? outcome.turnId : null,
        ],
      );
      return outcome;
    });
    this.deps.turns.onThreadChanged?.(threadId);
  }

  /** Delivers the turn-end wakes of each notify thread, oldest first. */
  private async deliverOutbox(): Promise<void> {
    const threads = await this.deps.db.query<{ thread_id: string }>(
      `SELECT thread_id FROM wake_outbox GROUP BY thread_id ORDER BY min(id) LIMIT 500`,
    );
    for (const { thread_id } of threads) {
      try {
        await this.deliver(thread_id);
      } catch (error) {
        this.deps.log.error("turn end wake failed", {
          threadId: thread_id,
          error,
        });
      }
    }
  }

  /**
   * Queues the waiting turn-end wakes of one notify thread, in one
   * transaction with the thread's row lock, and deletes their outbox rows.
   * A wake from a thread that the notify thread's creator cannot read now
   * is dropped.
   */
  private async deliver(threadId: string): Promise<void> {
    await this.wake(threadId, async (tx) => {
      const thread = await one(
        tx,
        "SELECT creator_user_id FROM threads WHERE id = $1 FOR NO KEY UPDATE",
        [threadId],
      );
      // A row whose turn.ended event has no seq yet waits for the next
      // tick, so that its line can name the seq (#1044). A row from before
      // the event log has no event.
      const rows = await tx.query(
        `WITH gone AS (
           DELETE FROM wake_outbox WHERE id IN (
             SELECT o.id FROM wake_outbox o
             LEFT JOIN hd_events e ON e.key = 'turn:' || o.turn_id || ':ended'
             WHERE o.thread_id = $1 AND (e.id IS NULL OR e.seq IS NOT NULL)
             ORDER BY o.id LIMIT 200)
           RETURNING *)
         SELECT gone.*, e.seq AS event_seq FROM gone
         LEFT JOIN hd_events e ON e.key = 'turn:' || gone.turn_id || ':ended'`,
        [threadId],
      );
      rows.sort((a, b) => Number(a.id) - Number(b.id));
      if (!thread || rows.length === 0) return undefined;
      const lines: WakeLine[] = [];
      let source: MessageWake | undefined;
      for (const row of rows) {
        const watchId = row.watch_thread_id as string;
        const turnId = row.turn_id as string;
        try {
          await usableThread(
            tx,
            thread.creator_user_id as string,
            watchId,
            "read",
          );
        } catch (error) {
          if (error instanceof HttpError) continue;
          throw error;
        }
        const watched = await one(
          tx,
          `SELECT th.title, m.hop_count FROM threads th
           JOIN messages m ON m.turn_id = $2 AND m.thread_id = th.id
           WHERE th.id = $1`,
          [watchId, turnId],
        );
        if (!watched) continue;
        const header = turnEndedWakeHeader({
          turnId,
          title: watched.title as string,
          threadId: watchId,
          outcome: row.outcome as WakeTurnOutcome,
        });
        const text = cutWakeText(await lastAssistantText(tx, watchId, turnId));
        lines.push({
          text: text ? `${header}\n${text}` : header,
          hop: Number(watched.hop_count ?? 0) + 1,
          ...(row.event_seq == null ? {} : { seq: Number(row.event_seq) }),
        });
        source ??= { kind: "turn-ended", threadId: watchId, turnId };
      }
      if (!source) return undefined;
      return this.wakeIn(tx, threadId, lines, source);
    });
  }

  /** Delivers the event wakes (#1044) of each thread, oldest first. */
  private async deliverEvents(): Promise<void> {
    const threads = await this.deps.db.query<{ thread_id: string }>(
      `SELECT thread_id FROM event_wakes GROUP BY thread_id ORDER BY min(event_seq) LIMIT 500`,
    );
    for (const { thread_id } of threads) {
      try {
        await this.deliverEventsTo(thread_id);
      } catch (error) {
        this.deps.log.error("event wake failed", {
          threadId: thread_id,
          error,
        });
      }
    }
  }

  /**
   * Queues the event wakes of one thread, in one transaction with the
   * thread's row lock, and deletes their `event_wakes` rows. An event of a
   * thread that the woken thread's creator cannot read now is dropped. A
   * `subscription.ended` does not wake an archived thread, so that it does
   * not unarchive it.
   */
  private async deliverEventsTo(threadId: string): Promise<void> {
    await this.wake(threadId, async (tx) => {
      const thread = await one(
        tx,
        "SELECT creator_user_id, archived_at FROM threads WHERE id = $1 FOR NO KEY UPDATE",
        [threadId],
      );
      const rows = await tx.query(
        `WITH gone AS (
           DELETE FROM event_wakes WHERE (thread_id, event_seq) IN (
             SELECT thread_id, event_seq FROM event_wakes WHERE thread_id = $1
             ORDER BY event_seq LIMIT 200)
           RETURNING event_seq)
         SELECT e.* FROM gone JOIN hd_events e ON e.seq = gone.event_seq
         ORDER BY e.seq`,
        [threadId],
      );
      if (!thread || rows.length === 0) return undefined;
      const lines: WakeLine[] = [];
      let source: MessageWake | undefined;
      // The Discord events go in one line, at the place of the first one.
      const discord: HdEvent[] = [];
      let discordAt = -1;
      let router = false;
      const now = this.deps.now();
      for (const row of rows) {
        const event = eventView(row, undefined);
        if (!event) continue;
        if (event.threadId === null) {
          if (!isDiscordKind(event.kind)) continue;
          if (!(await discordWakeStillWanted(tx, threadId, row, now))) {
            continue;
          }
          if (discordAt < 0) discordAt = lines.length;
          discord.push(event);
          if (isRouterEvent(row)) router = true;
          source ??= { kind: "event", eventKind: event.kind, seq: event.seq };
          continue;
        }
        if (event.kind === "subscription.ended" && thread.archived_at) continue;
        if (event.threadId !== threadId) {
          try {
            await usableThread(
              tx,
              thread.creator_user_id as string,
              event.threadId,
              "read",
            );
          } catch (error) {
            if (error instanceof HttpError) continue;
            throw error;
          }
        }
        const line = await eventLine(tx, event);
        if (!line) continue;
        lines.push({ ...line, seq: event.seq });
        source ??= {
          kind: "event",
          eventKind: event.kind as EventKind,
          seq: event.seq,
        };
      }
      if (discord.length > 0) {
        lines.splice(discordAt, 0, discordLine(discord, router));
      }
      if (!source) return undefined;
      return this.wakeIn(tx, threadId, lines, source);
    });
  }
}

/**
 * The wake line of the Discord events of one delivery (#1047): the lines of
 * `formatEventLines`, with a new random boundary, so that Discord text is
 * only between boundary lines. Its seq is the lowest seq, and it counts
 * each event, so an overflow keeps them all in the log. A Discord message
 * is not caused by a turn, so its hop count is 0; the server skips the
 * messages of bots, so a reply of the HD bot never wakes a thread again.
 * A wake of the router thread (#1048) starts with `ROUTER_WAKE_LINE`.
 */
function discordLine(events: HdEvent[], router: boolean): WakeLine {
  for (let attempt = 0; ; attempt++) {
    const boundary = Buffer.from(
      crypto.getRandomValues(new Uint8Array(16)),
    ).toString("hex");
    try {
      return {
        text: [
          ...(router ? [ROUTER_WAKE_LINE] : []),
          ...formatEventLines(events, boundary),
        ].join("\n"),
        hop: 0,
        seq: Math.min(...events.map((event) => event.seq)),
        events: events.length,
      };
    } catch (error) {
      // The boundary was in a quote: make a new one.
      if (attempt >= 4) throw error;
    }
  }
}

/**
 * The wake line of one HD event (#1044): its fixed header, and for a
 * notice the notice text. Its hop count is the hop count of the turn plus
 * 1, for a turn event, or else of the newest turn of the event's thread
 * that started, plus 1, as for `hd-wake`.
 */
async function eventLine(
  tx: Db,
  event: HdEvent,
): Promise<{ text: string; hop: number } | undefined> {
  if (event.threadId === null) return undefined;
  const thread = await one(tx, "SELECT title FROM threads WHERE id = $1", [
    event.threadId,
  ]);
  if (!thread) return undefined;
  const title = thread.title as string;
  const threadId = event.threadId;
  const hopOf = async (turnId?: string) => {
    const row = turnId
      ? await one<{ hop_count: number }>(
          tx,
          "SELECT hop_count FROM messages WHERE turn_id = $1",
          [turnId],
        )
      : await one<{ hop_count: number }>(
          tx,
          `SELECT m.hop_count FROM turns t JOIN messages m ON m.turn_id = t.id
           WHERE t.thread_id = $1 AND t.started_at IS NOT NULL
           ORDER BY t.started_at DESC, t.id DESC LIMIT 1`,
          [threadId],
        );
    return row ? Number(row.hop_count) + 1 : 0;
  };
  switch (event.kind) {
    case "turn.started":
      return {
        text: turnStartedWakeHeader({ turnId: event.turnId, title, threadId }),
        hop: await hopOf(event.turnId),
      };
    case "turn.waiting":
      return {
        text: turnWaitingWakeHeader({
          turnId: event.turnId,
          title,
          threadId,
          waiting: event.waiting,
        }),
        hop: await hopOf(event.turnId),
      };
    case "subthread.created": {
      const sub = await one(tx, "SELECT title FROM threads WHERE id = $1", [
        event.subthreadId,
      ]);
      return {
        text: subthreadWakeHeader({
          title,
          threadId,
          subthreadTitle: (sub?.title as string | undefined) ?? "",
          subthreadId: event.subthreadId,
        }),
        hop: await hopOf(),
      };
    }
    case "husk.state":
      return {
        text: huskStateWakeHeader({
          title,
          threadId,
          huskId: event.huskId,
          state: event.state,
        }),
        hop: await hopOf(),
      };
    case "thread.notice":
      return {
        text: `${noticeWakeHeader({ title, threadId, kind: event.noticeKind })}\n${cutWakeText(event.message)}`,
        hop: await hopOf(),
      };
    case "subscription.ended":
      return {
        text: subscriptionEndedWakeHeader({
          subscriptionId: event.subscriptionId,
          source: event.source,
          reason: event.reason,
        }),
        hop: await hopOf(),
      };
    default:
      return undefined;
  }
}

/** What did not fit in a full wake turn. */
interface Full {
  /** The lines with no seq that were dropped. */
  dropped: number;
  /** The events that stay in the event log. */
  overflow: number;
  /** The cursor before the lowest seq of those events. */
  overflowAfter: number | null;
}

/**
 * The text of a wake turn: its kept lines, the dropped line if it dropped
 * some, and the overflow line if events did not fit (#1044).
 */
function withDropped(body: string, full: Full): string {
  const parts = [body];
  if (full.dropped > 0) parts.push(wakeDroppedLine(full.dropped));
  if (full.overflow > 0 && full.overflowAfter !== null) {
    parts.push(wakeOverflowLine(full.overflow, full.overflowAfter));
  }
  return parts.join("\n\n");
}

/** Keeps the answer of one `hd-wake` call, for a repeat and the rate limit. */
async function keep(
  db: Db,
  message: HuskWake,
  response: HuskWakeResult["response"],
  now: Date,
): Promise<void> {
  await db.query(
    `INSERT INTO husk_wakes (husk_id, wake_id, queued, response, created_at)
     VALUES ($1, $2, $3, $4::text::jsonb, $5) ON CONFLICT DO NOTHING`,
    [
      message.huskId,
      message.wakeId,
      response.ok,
      JSON.stringify(response),
      now,
    ],
  );
}
