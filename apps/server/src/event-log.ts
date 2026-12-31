import {
  EVENT_KEEP_DAYS,
  EVENT_TEXT_MAX_CHARS,
  type EventKind,
  GithubLoginSchema,
  type HdEvent,
  type HdEventKind,
  type HuskViewState,
  type SubscriptionEndReason,
  type ThreadWakeEvent,
  type TurnWaiting,
  type WakeTurnOutcome,
} from "@holographic-donkey/protocol";
import { type Db, one, type Row } from "./db.ts";
import {
  discordEventView,
  isDiscordKind,
  matchDiscordEvent,
} from "./discord-events.ts";
import type { GithubEventKind } from "./github-events.ts";
import { eventRow, eventTrust } from "./github-subscriptions.ts";
import { canReadSql } from "./thread-access.ts";

// The event log (#1036 part 2, #1044). Each change writes one `hd_events`
// row in its own transaction: the triggers of the migration
// `20261231T1900-event-log.sql` for turns, subthreads, husks, notices,
// GitHub subscriptions, and GitHub events, and `endedThreadSubscriptions`
// here for thread subscriptions. A new row has no seq. `sequenceEvents`
// gives the seqs in order under the row lock of `hd_event_state`, and in
// the same transaction queues each event that wakes a thread in
// `event_wakes`, and moves the cursor (`after_seq`) of each thread
// subscription that it matched. So a restart between the change and the
// wake loses no event: the row, or its `event_wakes` row, is still there.

/** The log keeps each event this long. */
export const EVENT_KEEP_MS = EVENT_KEEP_DAYS * 24 * 60 * 60_000;

/** The most events that one `sequenceEvents` transaction gives a seq. */
const SEQUENCE_PAGE = 500;

/** The wake event of a subscription or a notify for each HD kind, except `ended`. */
export const WAKE_EVENT_OF_KIND: Partial<Record<HdEventKind, ThreadWakeEvent>> =
  {
    "turn.started": "started",
    "turn.waiting": "waiting",
    "subthread.created": "subthread",
    "husk.state": "husk",
    "thread.notice": "notice",
  };

/**
 * The reasons of a `subscription.ended` that wake the thread of the
 * subscription. The thread did not end the subscription itself. An
 * unsubscribe, an archive, a delete, and a member that left give no wake.
 */
export const WAKING_END_REASONS: ReadonlySet<SubscriptionEndReason> = new Set([
  "expired",
  "closed",
  "channel-removed",
]);

const data = (row: Row): Record<string, unknown> =>
  (typeof row.data === "string" ? JSON.parse(row.data) : row.data) as Record<
    string,
    unknown
  >;

/**
 * Gives the seqs to the events that have none, oldest first, and queues
 * their wakes. Returns the count. Call it until it returns less than the
 * page; `sequenceAll` does.
 */
export async function sequenceEvents(db: Db, now: Date): Promise<number> {
  return db.transaction(async (tx) => {
    const state = await one<{ last_seq: string | number }>(
      tx,
      "SELECT last_seq FROM hd_event_state WHERE id = 1 FOR UPDATE",
    );
    const last = Number(state?.last_seq ?? 0);
    const rows = await tx.query(
      `UPDATE hd_events e SET seq = $1 + s.n
       FROM (SELECT id, row_number() OVER (ORDER BY id) AS n FROM hd_events
             WHERE seq IS NULL ORDER BY id LIMIT $2) s
       WHERE e.id = s.id RETURNING e.*`,
      [last, SEQUENCE_PAGE],
    );
    if (rows.length === 0) return 0;
    rows.sort((a, b) => Number(a.seq) - Number(b.seq));
    await tx.query("UPDATE hd_event_state SET last_seq = $1 WHERE id = 1", [
      last + rows.length,
    ]);
    for (const row of rows) await matchEvent(tx, row, now);
    return rows.length;
  });
}

/**
 * Runs `sequenceEvents` until no event is left with no seq. Returns the
 * count of events that got a seq.
 */
export async function sequenceAll(db: Db, now: Date): Promise<number> {
  let total = 0;
  for (;;) {
    const count = await sequenceEvents(db, now);
    total += count;
    if (count < SEQUENCE_PAGE) return total;
  }
}

/**
 * The waits of `wait_events` (#1045), in memory. Each run of
 * `sequenceAll` that gives seqs wakes all of them (`Wakes`).
 */
export class EventFeed {
  private waits = new Set<() => void>();

  /**
   * A promise that resolves at the next `notify`. Call it before the read
   * that it guards, so that no event falls between them.
   */
  next(): { woken: Promise<void>; cancel: () => void } {
    let wake = () => {};
    const woken = new Promise<void>((resolve) => {
      wake = resolve;
    });
    this.waits.add(wake);
    return { woken, cancel: () => this.waits.delete(wake) };
  }

  notify(): void {
    const waits = this.waits;
    this.waits = new Set();
    for (const wake of waits) wake();
  }

  /** How many waits are open, for tests. */
  get size(): number {
    return this.waits.size;
  }
}

/** The seq of the newest event that has one, or 0. */
export async function lastSeq(db: Db): Promise<number> {
  const row = await one<{ last_seq: string | number }>(
    db,
    "SELECT last_seq FROM hd_event_state WHERE id = 1",
  );
  return Number(row?.last_seq ?? 0);
}

/**
 * Queues the wakes of one event, in the transaction that gives its seq.
 * - A `subscription.ended` with a reason in `WAKING_END_REASONS` wakes the
 *   thread of the subscription. It needs no `on`.
 * - Each other HD kind but `turn.ended` wakes each thread whose active
 *   subscription watches the event's thread (or, with
 *   `include_subthreads`, a thread above it), and whose `on_events` has
 *   the kind's wake event. Its cursor moves to the event. A `turn.started`
 *   or `turn.waiting` also wakes the notify thread of the turn, if the
 *   turn's `notify_on` has the wake event. A `subthread.created`,
 *   `husk.state`, or `thread.notice` wakes the notify thread of each queued
 *   or running turn of the event's thread whose `notify_on` has it.
 * - `turn.ended` keeps its `wake_outbox` path (`Wakes.recordTurnEnding`).
 * - A Discord event wakes each thread of its project whose active Discord
 *   subscription has its channel and kind (`matchDiscordEvent`, #1047).
 * The delivery checks read access (`Wakes.deliverEvents`).
 */
async function matchEvent(tx: Db, row: Row, now: Date): Promise<void> {
  const seq = Number(row.seq);
  const kind = row.kind as EventKind;
  const threadId = row.thread_id as string | null;
  if (threadId === null) {
    // A Discord event of a project wakes the threads that subscribe to its
    // channel (#1047). A GitHub event keeps its `github_deliveries` path.
    if (isDiscordKind(kind)) {
      await matchDiscordEvent(tx, row, now, (thread) =>
        queueWake(tx, thread, seq, now),
      );
    }
    return;
  }
  const fields = data(row);
  if (kind === "subscription.ended") {
    if (WAKING_END_REASONS.has(fields.reason as SubscriptionEndReason)) {
      await queueWake(tx, threadId, seq, now);
    }
    return;
  }
  const wake = WAKE_EVENT_OF_KIND[kind as HdEventKind];
  if (!wake) return;
  const subscribers = await tx.query<{ id: string; thread_id: string }>(
    `WITH RECURSIVE up(id, parent_id, sub) AS (
       SELECT th.id, th.parent_thread_id, th.husk_thread_id IS NOT NULL
       FROM threads th WHERE th.id = $1
       UNION
       SELECT p.id, p.parent_thread_id, p.husk_thread_id IS NOT NULL
       FROM up JOIN threads p ON p.id = up.parent_id WHERE up.sub
     )
     SELECT s.id, s.thread_id FROM thread_subscriptions s
     WHERE s.expires_at > $2 AND s.after_seq < $3 AND s.thread_id <> $1
       AND s.on_events @> jsonb_build_array($4::text)
       AND (s.watch_thread_id = $1
            OR (s.include_subthreads AND s.watch_thread_id IN (SELECT id FROM up WHERE id <> $1)))`,
    [threadId, now, seq, wake],
  );
  for (const sub of subscribers) {
    await queueWake(tx, sub.thread_id, seq, now);
  }
  if (subscribers.length > 0) {
    await tx.query(
      `UPDATE thread_subscriptions SET after_seq = $2
       WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb))`,
      [JSON.stringify(subscribers.map((sub) => sub.id)), seq],
    );
  }
  if (typeof fields.turnId === "string") {
    const notify = await one<{ notify_thread_id: string }>(
      tx,
      `SELECT notify_thread_id FROM turns
       WHERE id = $1 AND notify_thread_id IS NOT NULL
         AND notify_on @> jsonb_build_array($2::text)`,
      [fields.turnId, wake],
    );
    if (notify && notify.notify_thread_id !== threadId) {
      await queueWake(tx, notify.notify_thread_id, seq, now);
    }
    return;
  }
  // A `subthread`, `husk`, or `notice` event of the called thread wakes the
  // notify thread of each turn of it that had not ended when the event was
  // written (decided on #1044: a notify ends with its turn). The seq comes
  // later, also after a short turn ended, so the check compares the row
  // ids: the turn is still queued or running, or its `turn.ended` row came
  // after this event. A husk event is an event of the husk's owner thread,
  // so it also counts for the turns of its subthreads.
  const notified = await tx.query<{ notify_thread_id: string }>(
    `SELECT DISTINCT t.notify_thread_id FROM turns t JOIN threads th ON th.id = t.thread_id
     WHERE (t.status IN ('queued', 'running')
            OR EXISTS (SELECT 1 FROM hd_events ended
                       WHERE ended.key = 'turn:' || t.id || ':ended' AND ended.id > $4))
       AND t.notify_thread_id IS NOT NULL
       AND t.notify_on @> jsonb_build_array($2::text)
       AND t.notify_thread_id <> $1
       AND (t.thread_id = $1 OR ($3 AND th.husk_thread_id = $1))`,
    [threadId, wake, kind === "husk.state", Number(row.id)],
  );
  for (const row of notified) {
    await queueWake(tx, row.notify_thread_id, seq, now);
  }
}

async function queueWake(tx: Db, threadId: string, seq: number, now: Date) {
  await tx.query(
    `INSERT INTO event_wakes (thread_id, event_seq, created_at) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING`,
    [threadId, seq, now],
  );
}

/**
 * Writes one `subscription.ended` event for each thread subscription in
 * `ended`, the rows that a delete returned, in the transaction of the
 * delete.
 */
export async function endedThreadSubscriptions(
  tx: Db,
  ended: Row[],
  reason: SubscriptionEndReason,
  at: Date,
): Promise<void> {
  for (const sub of ended) {
    await tx.query(
      `INSERT INTO hd_events (kind, project_id, thread_id, key, data, created_at)
       SELECT 'subscription.ended', t.project_id, t.id, $2, $3::text::jsonb, $4
       FROM threads t WHERE t.id = $1
       ON CONFLICT (key) DO NOTHING`,
      [
        sub.thread_id,
        `subscription:${sub.id}:ended`,
        JSON.stringify({
          source: "threads",
          subscriptionId: sub.id,
          reason,
        }),
        at,
      ],
    );
  }
}

/** The seq of the oldest event in the log that has one, or null. */
export async function oldestSeq(db: Db): Promise<number | null> {
  const row = await one<{ seq: string | number | null }>(
    db,
    "SELECT min(seq) AS seq FROM hd_events",
  );
  return row?.seq === null || row?.seq === undefined ? null : Number(row.seq);
}

/**
 * Deletes the events older than `EVENT_KEEP_MS`, and each event with a
 * lower seq than one of them. So the log always holds all events after
 * its oldest seq, and a reader whose cursor is below the oldest seq knows
 * that it missed events (`wait_events` `expired`, #1045). An event with no
 * seq stays until it gets one.
 */
export async function pruneEvents(db: Db, now: Date): Promise<void> {
  await db.query(
    `DELETE FROM hd_events
     WHERE seq <= (SELECT max(seq) FROM hd_events WHERE created_at < $1)`,
    [new Date(now.getTime() - EVENT_KEEP_MS)],
  );
}

/**
 * The events after `after`, oldest first, with seqs, as the API's
 * `HdEvent`. It does no access check: the caller does. `botLogin` is the
 * app's bot, an inside author of GitHub events. A GitHub event whose
 * `github_events` row is gone is not in the answer.
 */
export async function readEvents(
  db: Db,
  options: {
    after: number;
    limit: number;
    threadId?: string;
    botLogin: string | undefined;
  },
): Promise<HdEvent[]> {
  const rows = await db.query(
    `${EVENT_SELECT}
     WHERE e.seq > $1 AND ($3::text IS NULL OR e.thread_id = $3)
     ORDER BY e.seq LIMIT $2`,
    [options.after, options.limit, options.threadId ?? null],
  );
  return views(rows, options.botLogin);
}

/**
 * The events with a seq in `(after, upTo]` that the user `userId` can read
 * now and that the filters keep, oldest first, at most `limit`
 * (`wait_events`, #1045). The access check is the one of `read_events`
 * for each event of a thread (`canReadSql`): a member, or any user for a
 * thread that is not deleted and not private. An event of a project with
 * no thread, such as a GitHub event, is only for the project's owner, as
 * `list_projects`. `threadIds` keeps only the events of these threads;
 * `projectId` only the events of this project; `kinds` only these kinds.
 * `rows` counts the rows that the read got, also a GitHub event whose
 * `github_events` row is gone and that is not in `events`; `lastSeq` is
 * the seq of the last one, or `after`.
 */
export async function readVisibleEvents(
  db: Db,
  options: {
    userId: string;
    after: number;
    upTo: number;
    limit: number;
    threadIds?: readonly string[];
    projectId?: string;
    kinds?: readonly string[];
    botLogin: string | undefined;
  },
): Promise<{ events: HdEvent[]; rows: number; lastSeq: number }> {
  const rows = await db.query(
    `${EVENT_SELECT}
     WHERE e.seq > $1 AND e.seq <= $2
       AND ($4::text IS NULL OR e.thread_id IN (SELECT jsonb_array_elements_text($4::text::jsonb)))
       AND ($5::text IS NULL OR e.project_id = $5)
       AND ($6::text IS NULL OR e.kind IN (SELECT jsonb_array_elements_text($6::text::jsonb)))
       AND CASE WHEN e.thread_id IS NULL
         THEN EXISTS (SELECT 1 FROM projects p
                      WHERE p.id = e.project_id AND p.owner_user_id = $7
                        AND p.deleted_at IS NULL)
         ELSE EXISTS (SELECT 1 FROM threads t
                      WHERE t.id = e.thread_id AND ${canReadSql("t", "$7")})
       END
     ORDER BY e.seq LIMIT $3`,
    [
      options.after,
      options.upTo,
      options.limit,
      options.threadIds ? JSON.stringify(options.threadIds) : null,
      options.projectId ?? null,
      options.kinds ? JSON.stringify(options.kinds) : null,
      options.userId,
    ],
  );
  return {
    events: views(rows, options.botLogin),
    rows: rows.length,
    lastSeq: Number(rows.at(-1)?.seq ?? options.after),
  };
}

const EVENT_SELECT = `SELECT e.*, g.seq AS g_seq, g.key AS g_key, g.kind AS g_kind, g.repo AS g_repo,
       g.number AS g_number, g.sha AS g_sha, g.branch AS g_branch,
       g.pr_numbers AS g_pr_numbers, g.actor AS g_actor,
       g.author_association AS g_author_association, g.url AS g_url,
       g.excerpt AS g_excerpt
     FROM hd_events e
     LEFT JOIN github_events g ON e.thread_id IS NULL AND g.seq = (e.data->>'githubSeq')::bigint`;

function views(rows: Row[], botLogin: string | undefined): HdEvent[] {
  const events: HdEvent[] = [];
  for (const row of rows) {
    const event = eventView(row, botLogin);
    if (event) events.push(event);
  }
  return events;
}

/**
 * Cuts a text to `EVENT_TEXT_MAX_CHARS` UTF-16 units, the length that the
 * schema counts, so that a cut never splits a surrogate pair.
 */
function cutUnits(text: string): string {
  if (text.length <= EVENT_TEXT_MAX_CHARS) return text;
  let cut = "";
  for (const char of text) {
    if (cut.length + char.length > EVENT_TEXT_MAX_CHARS) break;
    cut += char;
  }
  return cut;
}

/** One `hd_events` row as the API's `HdEvent`, or undefined if it cannot be one. */
export function eventView(
  row: Row,
  botLogin: string | undefined,
): HdEvent | undefined {
  const fields = data(row);
  const common = {
    seq: Number(row.seq),
    projectId: row.project_id as string,
    key: row.key as string,
    createdAt: new Date(row.created_at as string).toISOString(),
  };
  const threadId = row.thread_id as string | null;
  const kind = row.kind as EventKind;
  if (threadId === null) {
    if (isDiscordKind(kind)) return discordEventView(row, common);
    if (row.g_seq === null || row.g_seq === undefined) return undefined;
    const github = eventRow({
      seq: row.g_seq,
      key: row.g_key,
      kind: row.g_kind,
      repo: row.g_repo,
      number: row.g_number,
      sha: row.g_sha,
      branch: row.g_branch,
      pr_numbers: row.g_pr_numbers,
      actor: row.g_actor,
      author_association: row.g_author_association,
      url: row.g_url,
      excerpt: row.g_excerpt,
    });
    const trust = eventTrust(github, botLogin);
    const login = GithubLoginSchema.safeParse(github.actor);
    return {
      ...common,
      threadId: null,
      kind: github.kind as GithubEventKind,
      repo: github.repo,
      number: github.number,
      url: github.url,
      author:
        trust.event === "inside" && login.success
          ? {
              trust: "inside",
              login: login.data,
              text: trust.quote
                ? github.excerpt.slice(0, EVENT_TEXT_MAX_CHARS)
                : null,
            }
          : { trust: "outside" },
    };
  }
  const base = { ...common, threadId };
  switch (kind) {
    case "turn.started":
      return { ...base, kind, turnId: fields.turnId as string };
    case "turn.ended":
      return {
        ...base,
        kind,
        turnId: fields.turnId as string,
        outcome: fields.outcome as WakeTurnOutcome,
      };
    case "turn.waiting":
      return {
        ...base,
        kind,
        turnId: fields.turnId as string,
        waiting: fields.waiting as TurnWaiting,
      };
    case "subthread.created":
      return { ...base, kind, subthreadId: fields.subthreadId as string };
    case "husk.state":
      return {
        ...base,
        kind,
        huskId: fields.huskId as string,
        state: fields.state as HuskViewState,
      };
    case "thread.notice":
      return {
        ...base,
        kind,
        noticeKind: (fields.noticeKind as string | null) ?? null,
        message: cutUnits(fields.message as string),
      };
    case "subscription.ended":
      return {
        ...base,
        kind,
        source: fields.source as "threads" | "github" | "discord",
        subscriptionId: fields.subscriptionId as string,
        reason: fields.reason as SubscriptionEndReason,
      };
    default:
      return undefined;
  }
}
