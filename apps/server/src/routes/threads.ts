import {
  AddMemberRequestSchema,
  type AgentEvent,
  CreateThreadRequestSchema,
  DEFAULT_HARNESS,
  DELETE_HUSK_STATUS,
  DeleteHuskRequestSchema,
  type Harness,
  type HuskViewState,
  harnessNeedsApiKeyMessage,
  type InstanceKind,
  ListThreadsQuerySchema,
  MAX_PINS,
  PIN_THREAD_STATUS,
  RenameThreadRequestSchema,
  RetryRestoreRequestSchema,
  type SendMessageRequest,
  SendMessageRequestSchema,
  SendNowRequestSchema,
  SetThreadHarnessRequestSchema,
  SetThreadVisibilityRequestSchema,
  type Thread,
  ThreadTitleSchema,
  type ThreadVisibility,
  UNDELETE_THREAD_STATUS,
  UndeleteThreadRequestSchema,
} from "@holographic-donkey/protocol";
import { z } from "zod";
import { toUser } from "../auth/sessions.ts";
import type { LifecycleSettings } from "../config.ts";
import { type Db, one, type Row } from "../db.ts";
import { DiscordSubscriptions } from "../discord-events.ts";
import { GithubSubscriptions } from "../github-subscriptions.ts";
import { canBillHarness, threadHarness } from "../harness.ts";
import {
  HARNESS_CHANGED_KIND,
  harnessChangedNotice,
  switchCostEstimate,
} from "../harness-switch.ts";
import {
  type AuthedCtx,
  body,
  HttpError,
  json,
  noContent,
  notFound,
  type Route,
} from "../http.ts";
import {
  huskArchivedAt,
  huskOwnerOf,
  idleDeadlines,
  lastUsed,
  WAKE_HOLD,
} from "../husks.ts";
import type { Services } from "../services.ts";

export { memberThread } from "../thread-access.ts";

import { purgeThreadStore } from "../store.ts";
import {
  newThreadVisibility,
  threadDeleted,
  usableThread,
  visibilityOf,
} from "../thread-access.ts";
import { storedTranscript } from "../transcript.ts";
import {
  type HuskViewStatus,
  type MessageFrom,
  type MessageVia,
  type NotifyTarget,
  turnViews,
} from "../turns.ts";
import { pendingWakeups, threadSubscriptions } from "../wakes.ts";
import { defaultEffort, defaultModel } from "./me.ts";
import { ownedProject } from "./projects.ts";

/**
 * The API's `Thread` shape. `stopsAt` and `deletesAt` say when the sweeper
 * acts if nobody uses the husk before then; they are null while it runs.
 * `member` is for the user `viewerId` (#718). A view for all the subscribers
 * of a thread has `viewerId` null: `ThreadEvents.publish` then sets `member`
 * for each subscriber. With `wakesAt`, the view of a read of one thread
 * has the pending wakeups and the active thread subscriptions at that time
 * (#771).
 */
export async function threadView(
  db: Db,
  threadId: string,
  settings: LifecycleSettings,
  viewerId: string | null,
  /** The deletes that run (#780) and the host status (#761) of husks. */
  status: HuskViewStatus,
  /** The server's `WEB_ORIGIN`, for the view's `url` (#1135). */
  webOrigin: string,
  wakesAt?: Date,
): Promise<Thread | undefined> {
  const row = await one(db, `${VIEW_ROW_SQL} WHERE t.id = $1`, [threadId]);
  if (!row) return undefined;
  const huskThreadId = (row.husk_thread_id as string | null) ?? null;
  const members = await db.query(
    `SELECT u.* FROM thread_members m JOIN users u ON u.id = m.user_id
     WHERE m.thread_id = $1 ORDER BY m.added_at, u.username`,
    [threadId],
  );
  const husk = await one(
    db,
    `SELECT ${VIEW_HUSK_SQL} WHERE h.thread_id = $1
     ORDER BY h.created_at DESC, h.id DESC LIMIT 1`,
    [huskThreadId ?? threadId],
  );
  const active = await one<{ id: string }>(
    db,
    "SELECT id FROM turns WHERE thread_id = $1 AND status = 'running' LIMIT 1",
    [threadId],
  );
  const queued = await one(
    db,
    "SELECT 1 FROM turns WHERE thread_id = $1 AND status = 'queued' LIMIT 1",
    [threadId],
  );
  // The last 50 notices, oldest first.
  const notices = (
    await db.query(
      "SELECT message, kind, created_at FROM thread_notices WHERE thread_id = $1 ORDER BY id DESC LIMIT 50",
      [threadId],
    )
  ).reverse();
  return buildView(
    {
      row,
      members,
      husk,
      activeTurnId: active?.id ?? null,
      turnQueued: queued !== undefined,
      notices,
    },
    settings,
    viewerId,
    status,
    webOrigin,
    wakesAt && {
      pendingWakeups: await pendingWakeups(db, threadId),
      threadSubscriptions: await threadSubscriptions(db, threadId, wakesAt),
    },
  );
}

/**
 * The `Thread` views of the threads `threadIds` for the user `viewerId`, as
 * `threadView` makes them without `wakesAt`, by thread ID (#982). It runs
 * the same number of queries for each number of threads: one for each kind
 * of data. A thread that does not exist has no entry.
 */
export async function threadViews(
  db: Db,
  threadIds: string[],
  settings: LifecycleSettings,
  viewerId: string | null,
  status: HuskViewStatus,
  webOrigin: string,
): Promise<Map<string, Thread>> {
  const views = new Map<string, Thread>();
  if (threadIds.length === 0) return views;
  const ids = JSON.stringify(threadIds);
  const inIds = "IN (SELECT jsonb_array_elements_text($1::text::jsonb))";
  const rows = await db.query(`${VIEW_ROW_SQL} WHERE t.id ${inIds}`, [ids]);
  const members = groupBy(
    await db.query(
      `SELECT m.thread_id AS view_thread_id, u.* FROM thread_members m
       JOIN users u ON u.id = m.user_id
       WHERE m.thread_id ${inIds}
       ORDER BY m.thread_id, m.added_at, u.username`,
      [ids],
    ),
  );
  // The newest husk of each husk owner: the thread, or the owner of a
  // subthread (#613).
  const owners = JSON.stringify([
    ...new Set(rows.map((row) => huskOwnerKey(row))),
  ]);
  const husks = new Map(
    (
      await db.query(
        `SELECT DISTINCT ON (h.thread_id) ${VIEW_HUSK_SQL}
         WHERE h.thread_id ${inIds}
         ORDER BY h.thread_id, h.created_at DESC, h.id DESC`,
        [owners],
      )
    ).map((husk) => [husk.thread_id as string, husk]),
  );
  const active = new Map(
    (
      await db.query<{ thread_id: string; id: string }>(
        `SELECT DISTINCT ON (thread_id) thread_id, id FROM turns
         WHERE thread_id ${inIds} AND status = 'running'`,
        [ids],
      )
    ).map((turn) => [turn.thread_id, turn.id]),
  );
  const queued = new Set(
    (
      await db.query<{ thread_id: string }>(
        `SELECT DISTINCT thread_id FROM turns
         WHERE thread_id ${inIds} AND status = 'queued'`,
        [ids],
      )
    ).map((turn) => turn.thread_id),
  );
  // The last 50 notices of each thread, oldest first.
  const notices = groupBy(
    await db.query(
      `SELECT view_thread_id, message, kind, created_at FROM (
         SELECT thread_id AS view_thread_id, id, message, kind, created_at,
           row_number() OVER (PARTITION BY thread_id ORDER BY id DESC) AS n
         FROM thread_notices WHERE thread_id ${inIds}
       ) last WHERE n <= 50 ORDER BY view_thread_id, id`,
      [ids],
    ),
  );
  for (const row of rows) {
    const id = row.id as string;
    views.set(
      id,
      buildView(
        {
          row,
          members: members.get(id) ?? [],
          husk: husks.get(huskOwnerKey(row)),
          activeTurnId: active.get(id) ?? null,
          turnQueued: queued.has(id),
          notices: notices.get(id) ?? [],
        },
        settings,
        viewerId,
        status,
        webOrigin,
      ),
    );
  }
  return views;
}

/**
 * The thread row of a view. A subthread shows the husk, the restore block,
 * and the visibility of its owner (#613, #718).
 */
const VIEW_ROW_SQL = `SELECT t.*, p.repo, p.name AS project_name, o.visibility AS owner_visibility,
       o.restore_failed_at AS husk_restore_failed_at,
       o.restore_failed_message AS husk_restore_failed_message
     FROM threads t JOIN projects p ON p.id = t.project_id
     JOIN threads o ON o.id = ${huskOwnerOf("t")}`;

/**
 * The columns and the tables of the husk row of a view, with the husk's
 * archive time and wake hold. The newest husk of the husk owner counts.
 */
const VIEW_HUSK_SQL = `h.*, ${huskArchivedAt("h.thread_id")} AS husk_archived_at,
       ${WAKE_HOLD} AS wake_hold,
       ho.instance_kind AS host_instance_kind
     FROM husks h LEFT JOIN hosts ho ON ho.id = h.host_id`;

/** The thread that owns the husk of the view row `row`. */
const huskOwnerKey = (row: Row) =>
  ((row.husk_thread_id as string | null) ?? row.id) as string;

/** Rows by their `view_thread_id`, in their order, without that column. */
function groupBy(rows: Row[]): Map<string, Row[]> {
  const groups = new Map<string, Row[]>();
  for (const { view_thread_id, ...row } of rows) {
    const id = view_thread_id as string;
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

/** The data of one thread view, from `threadView` or `threadViews`. */
/**
 * The page of the thread `threadId` in the web UI (#1135):
 * `<webOrigin>/threads/<id>`, with one `/` between the origin and the path.
 * Each thread view gets its `url` from here.
 */
export function threadUrl(webOrigin: string, threadId: string): string {
  return `${webOrigin.replace(/\/+$/, "")}/threads/${encodeURIComponent(threadId)}`;
}

interface ViewData {
  row: Row;
  members: Row[];
  /** The newest husk of the husk owner. */
  husk: Row | undefined;
  activeTurnId: string | null;
  turnQueued: boolean;
  /** The last 50 notices, oldest first. */
  notices: Row[];
}

function buildView(
  data: ViewData,
  settings: LifecycleSettings,
  viewerId: string | null,
  status: HuskViewStatus,
  webOrigin: string,
  wakes?: Pick<Thread, "pendingWakeups" | "threadSubscriptions">,
): Thread {
  const { row, members, husk, notices } = data;
  const huskThreadId = (row.husk_thread_id as string | null) ?? null;
  const deadlines = husk ? idleDeadlines(husk, settings) : undefined;
  const iso = (ms: number | null | undefined) =>
    ms == null ? null : new Date(ms).toISOString();
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    repo: (row.repo as string | null) ?? null,
    projectName: (row.project_name as string | null) ?? null,
    title: row.title as string,
    url: threadUrl(webOrigin, row.id as string),
    harness: threadHarness(row),
    creatorUserId: row.creator_user_id as string,
    /** The thread whose agent started this thread in a husk call, or null (#370). */
    parentThreadId: (row.parent_thread_id as string | null) ?? null,
    /** The distance to the farthest ancestor (#371): 0 for a thread that a person started. No cap. */
    depth: Number(row.depth ?? 0),
    /** A subthread runs in the husk of `huskThreadId` (#613). */
    kind: huskThreadId ? "subthread" : "thread",
    huskThreadId,
    members: members.map(toUser),
    husk: husk
      ? {
          // A running Delete husk shows as `deleting` (#780) until the husk
          // is deleted, also while its stop runs.
          state:
            husk.state !== "deleted" && status.isDeleting(husk.id as string)
              ? "deleting"
              : (husk.state as HuskViewState),
          lastUsedAt: new Date(lastUsed(husk)).toISOString(),
          stopsAt: iso(deadlines?.stopsAt),
          deletesAt: iso(deadlines?.deletesAt),
          restored: (husk.restored as boolean | null) ?? null,
          // The kind of the husk's host, from its last register (#56 D8).
          // A husk always has a host; "vm" only covers a missing one.
          kind: (husk.host_instance_kind as InstanceKind | null) ?? "vm",
          // If the husk's host is connected now, and since when it is not
          // (#761). The view never names the host.
          ...status.hostStatus((husk.host_id as string | null) ?? null),
        }
      : null,
    activeTurnId: data.activeTurnId,
    turnQueued: data.turnQueued,
    archivedAt: row.archived_at
      ? new Date(row.archived_at as string).toISOString()
      : null,
    deletedAt: row.deleted_at
      ? new Date(row.deleted_at as string).toISOString()
      : null,
    visibility: row.owner_visibility as ThreadVisibility,
    member: members.some((member) => member.id === viewerId),
    restoreFailed: row.husk_restore_failed_at
      ? {
          message: row.husk_restore_failed_message as string,
          at: new Date(row.husk_restore_failed_at as string).toISOString(),
        }
      : null,
    notices: notices.map((notice) => ({
      message: notice.message as string,
      kind: (notice.kind as string | null) ?? null,
      at: new Date(notice.created_at as string).toISOString(),
    })),
    ...wakes,
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

/**
 * Stored agent events after `afterSeq`, oldest first, at most `limit`. Each
 * old `turn.event` is read through `fromClaudeCode()` (#1060 D-Q1 M3), and
 * an old row that gives no event is left out. The page has `limit` events
 * unless no more rows follow.
 */
export async function storedEvents(
  db: Db,
  threadId: string,
  afterSeq: number,
  limit: number,
): Promise<{ seq: number; event: AgentEvent }[]> {
  const events: { seq: number; event: AgentEvent }[] = [];
  let after = afterSeq;
  for (;;) {
    const want = limit - events.length;
    const rows = await db.query<{ seq: string | number; event: unknown }>(
      `SELECT seq, event FROM turn_events WHERE thread_id = $1 AND seq > $2
       ORDER BY seq LIMIT $3`,
      [threadId, after, want],
    );
    for (const row of rows) {
      const event = storedTranscript(row.event);
      if (event) events.push({ seq: Number(row.seq), event });
    }
    if (rows.length < want || events.length >= limit) return events;
    after = Number(rows.at(-1)?.seq);
  }
}

/**
 * The `Thread` view for the user `viewerId`, or 404. A read of one thread
 * has `wakes` (#771).
 */
async function foundView(
  s: Services,
  threadId: string,
  viewerId: string,
  wakes = false,
) {
  const thread = await threadView(
    s.db,
    threadId,
    s.config.lifecycle,
    viewerId,
    s.turns.viewStatus,
    s.config.webOrigin,
    wakes ? s.now() : undefined,
  );
  if (!thread) throw notFound();
  return thread;
}

/** Which threads `listThreads` lists (#717, #718). */
export interface ListThreadsFilter {
  /** Only the deleted threads of which the user was a member at the delete. */
  deleted?: boolean;
  /** Only the public threads that the user is not a member of. */
  public?: boolean;
  /**
   * Also the public threads that the user pinned and is not a member of,
   * when neither `deleted` nor `public` is set (#784). `GET /api/threads`
   * sets it, so the sidebar shows them in Pinned. `list_threads` does not.
   */
  withPins?: boolean;
}

/** The error of `deleted` and `public` together (#718). */
export function deletedAndPublic(): HttpError {
  return new HttpError(
    "invalid-request",
    "deleted and public cannot both be true: a deleted thread is never in the public list.",
  );
}

/**
 * The SQL condition that the user `userParam` can read the thread `alias`
 * now and that it is not deleted (#784): the pins that the list shows and
 * that count to `MAX_PINS`.
 */
const listedPinSql = (alias: string, userParam: string) =>
  `(${alias}.deleted_at IS NULL
    AND (EXISTS (SELECT 1 FROM thread_members pm
                 WHERE pm.thread_id = ${alias}.id AND pm.user_id = ${userParam})
         OR ${visibilityOf(alias)} <> 'private'))`;

/**
 * The user's threads, newest first, with "your turn" for this user (#460):
 * `GET /api/threads` and the MCP tool `list_threads`. "Your turn" is true if
 * no turn is queued or running and the newest turn ended after the user last
 * opened the thread page. With `deleted`, only the deleted threads of which
 * the user was a member at the delete; else no deleted thread (#717). With
 * `public`, only the public threads that are not deleted and that the user
 * is not a member of, with `yourTurn` false (#718). `deleted` and `public`
 * together give 400 `invalid-request`. Each thread has `pinned` and
 * `pinnedAt` for this user (#784), and `withPins` adds the pinned public
 * threads that the user is not a member of to the default list.
 */
export async function listThreads(
  s: Services,
  userId: string,
  filter: ListThreadsFilter = {},
) {
  return listedViews(s, userId, await listedThreads(s, userId, filter));
}

/** A thread of a list, before its view (#982). */
export interface ListedThread {
  id: string;
  your_turn: boolean;
  pinned_at: string | Date | null;
  archived_at: string | Date | null;
}

/**
 * The threads that `listThreads` lists, in its order, without their views
 * (#982). `list_threads` makes the views of its page only.
 */
export async function listedThreads(
  s: Services,
  userId: string,
  filter: ListThreadsFilter = {},
): Promise<ListedThread[]> {
  const deleted = filter.deleted ?? false;
  if (deleted && filter.public) throw deletedAndPublic();
  return filter.public
    ? await s.db.query<ListedThread>(
        `SELECT t.id, false AS your_turn, p.pinned_at, t.archived_at FROM threads t
         LEFT JOIN thread_pins p ON p.thread_id = t.id AND p.user_id = $1
         WHERE t.deleted_at IS NULL AND ${visibilityOf("t")} <> 'private'
           AND NOT EXISTS (SELECT 1 FROM thread_members m
                           WHERE m.thread_id = t.id AND m.user_id = $1)
         ORDER BY t.created_at DESC, t.id`,
        [userId],
      )
    : await s.db.query<ListedThread>(
        `SELECT id, your_turn, pinned_at, archived_at FROM (
           SELECT t.id, t.created_at, t.archived_at, coalesce(
             NOT EXISTS (SELECT 1 FROM turns q WHERE q.thread_id = t.id
                         AND q.status IN ('queued', 'running'))
             AND (SELECT max(e.ended_at) FROM turns e WHERE e.thread_id = t.id)
                 > coalesce(m.last_seen_at, '-infinity'),
             false) AS your_turn, p.pinned_at
           FROM threads t JOIN thread_members m ON m.thread_id = t.id
           LEFT JOIN thread_pins p ON p.thread_id = t.id AND p.user_id = $1
           WHERE m.user_id = $1 AND (t.deleted_at IS NOT NULL) = $2
           UNION ALL
           SELECT t.id, t.created_at, t.archived_at, false, p.pinned_at
           FROM thread_pins p JOIN threads t ON t.id = p.thread_id
           WHERE $3 AND NOT $2 AND p.user_id = $1 AND t.deleted_at IS NULL
             AND ${visibilityOf("t")} <> 'private'
             AND NOT EXISTS (SELECT 1 FROM thread_members m
                             WHERE m.thread_id = t.id AND m.user_id = $1)
         ) listed
         ORDER BY created_at DESC, id`,
        [userId, deleted, filter.withPins ?? false],
      );
}

/**
 * The views of the listed threads `rows`, in their order, with "your turn"
 * and the pin of the user (#982). It makes all views with a fixed number of
 * queries. A thread that is gone since the list gets 404, as its view does.
 */
export async function listedViews(
  s: Services,
  userId: string,
  rows: ListedThread[],
) {
  const views = await threadViews(
    s.db,
    rows.map((row) => row.id),
    s.config.lifecycle,
    userId,
    s.turns.viewStatus,
    s.config.webOrigin,
  );
  return rows.map((row) => {
    const view = views.get(row.id);
    if (!view) throw notFound();
    return {
      ...view,
      yourTurn: row.your_turn,
      pinned: row.pinned_at !== null,
      pinnedAt:
        row.pinned_at === null ? null : new Date(row.pinned_at).toISOString(),
    };
  });
}

/**
 * Pins a thread for the user only (#784): `PUT /api/threads/:id/pin`. Any
 * user who can read the thread can pin it, else 404. A deleted thread gets
 * 409 `thread-deleted`. A thread that is pinned already keeps its first pin
 * time. A new pin past `MAX_PINS` gets 409 `pin-limit`. The user's row lock
 * orders two pins of the same user, so they cannot both pass the limit. It
 * comes after the thread's row lock (see the lock order below).
 */
export async function pinThread(s: Services, userId: string, threadId: string) {
  const { row } = await usableThread(s.db, userId, threadId, "read");
  if (row.deleted_at) throw threadDeleted();
  await s.db.transaction(async (tx) => {
    // The lock order is always the thread row, then the user row, as in
    // `checkAgentSend` (agent-limits.ts) and the GitHub subscribe. The
    // insert's foreign key takes FOR KEY SHARE on the thread row, so a
    // user lock first could deadlock with a writer that holds the thread.
    // The thread lock also orders the pin with a delete that commits now.
    const locked = await one(
      tx,
      "SELECT deleted_at FROM threads WHERE id = $1 FOR UPDATE",
      [row.id],
    );
    if (!locked) throw notFound();
    if (locked.deleted_at) throw threadDeleted();
    await tx.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
    const pinned = await one(
      tx,
      "SELECT 1 FROM thread_pins WHERE user_id = $1 AND thread_id = $2",
      [userId, row.id],
    );
    if (pinned) return;
    const counted = await one<{ n: string | number }>(
      tx,
      `SELECT count(*) AS n FROM thread_pins p JOIN threads t ON t.id = p.thread_id
       WHERE p.user_id = $1 AND ${listedPinSql("t", "$1")}`,
      [userId],
    );
    if (Number(counted?.n ?? 0) >= MAX_PINS) {
      throw new HttpError(
        "pin-limit",
        `You have ${MAX_PINS} pinned threads, the maximum. Unpin one first.`,
      );
    }
    await tx.query(
      "INSERT INTO thread_pins (user_id, thread_id, pinned_at) VALUES ($1, $2, $3)",
      [userId, row.id, s.now()],
    );
  });
}

/**
 * Removes the user's own pin of a thread (#784): `DELETE
 * /api/threads/:id/pin`. Any user who can read the thread, also a deleted
 * one, else 404. A thread that is not pinned gets the same answer.
 */
export async function unpinThread(
  s: Services,
  userId: string,
  threadId: string,
) {
  const { row } = await usableThread(s.db, userId, threadId, "read");
  await s.db.query(
    "DELETE FROM thread_pins WHERE user_id = $1 AND thread_id = $2",
    [userId, row.id],
  );
}

/**
 * A thread that the user can read (#718): `GET /api/threads/:id` and the MCP
 * tool `get_thread`.
 */
export async function getThread(s: Services, userId: string, threadId: string) {
  const { row } = await usableThread(s.db, userId, threadId, "read");
  return foundView(s, row.id as string, userId, true);
}

/**
 * The turns of a thread that the user can read, oldest first: `GET
 * /api/threads/:id/turns` and `get_thread`.
 */
export async function threadTurns(
  s: Services,
  userId: string,
  threadId: string,
) {
  const { row } = await usableThread(s.db, userId, threadId, "read");
  return turnViews(s.db, "t.thread_id = $1", [row.id]);
}

/**
 * The stored events after `afterSeq` of a thread that the user can read,
 * oldest first: `GET /api/threads/:id/events` and the MCP tool `read_events`.
 */
export async function readEvents(
  s: Services,
  userId: string,
  threadId: string,
  afterSeq: number,
  limit: number,
) {
  const { row: thread } = await usableThread(s.db, userId, threadId, "read");
  const events = await storedEvents(s.db, thread.id as string, afterSeq, limit);
  return { events, nextAfterSeq: events.at(-1)?.seq ?? afterSeq };
}

/** A thread title, for `POST /api/threads` and `start_thread`. */
export const TITLE = ThreadTitleSchema;

/** The fields of a message, for `POST /api/threads/:id/messages` and the MCP send tools. */
export const MESSAGE_FIELDS = SendMessageRequestSchema.shape;

type MessageInput = SendMessageRequest;

/**
 * The model and the effort of a message from the user. Without them, the
 * turn uses the sender's defaults. Fails if the user has no Anthropic
 * credential.
 */
export async function messageChoices(
  s: Services,
  userId: string,
  input: Pick<MessageInput, "model" | "effort">,
) {
  const model =
    input.model === undefined ? await defaultModel(s.db, userId) : input.model;
  const effort =
    input.effort === undefined
      ? await defaultEffort(s.db, userId)
      : input.effort;
  const credential = await s.db.query(
    "SELECT 1 FROM anthropic_credentials WHERE user_id = $1",
    [userId],
  );
  if (credential.length === 0) {
    throw new HttpError(
      "anthropic-credential-missing",
      "Save your Anthropic credential before you send a message.",
    );
  }
  return { model, effort };
}

/**
 * Refuses a thread or a message of `harness` from a user who cannot bill
 * it (#1067): an `opencode` or `pi` thread needs the user's Anthropic API
 * key, so a user with a subscription or with no credential gets 409
 * `harness-needs-api-key`. The log names only the user and the harness.
 */
export async function checkHarnessCredential(
  s: Services,
  userId: string,
  harness: Harness,
): Promise<void> {
  if (await canBillHarness(s.db, userId, harness)) return;
  s.log.info("harness refused: no Anthropic API key", { userId, harness });
  throw new HttpError(
    "harness-needs-api-key",
    harnessNeedsApiKeyMessage(harness),
  );
}

/** A new thread in the user's own project: `POST /api/threads`. */
export async function createThread(
  s: Services,
  userId: string,
  input: { projectId: string; title?: string; harness?: Harness },
) {
  const project = await ownedProject(s, userId, input.projectId);
  const harness = input.harness ?? DEFAULT_HARNESS;
  await checkHarnessCredential(s, userId, harness);
  const id = crypto.randomUUID();
  await s.db.transaction(async (tx) => {
    // FOR SHARE waits for a project delete that runs, and then sees its
    // deleted_at (#735).
    const locked = await one(
      tx,
      "SELECT deleted_at FROM projects WHERE id = $1 FOR SHARE",
      [project.id],
    );
    if (!locked || locked.deleted_at) throw notFound();
    await tx.query(
      `INSERT INTO threads (id, project_id, creator_user_id, title, created_at, updated_at, visibility, harness)
       VALUES ($1, $2, $3, $4, $5, $5, ${newThreadVisibility("NULL::text")}, $6)`,
      [id, project.id, userId, input.title ?? "New thread", s.now(), harness],
    );
    await tx.query(
      "INSERT INTO thread_members (thread_id, user_id) VALUES ($1, $2)",
      [id, userId],
    );
  });
  return foundView(s, id, userId);
}

/**
 * A new thread in the user's own project with its first message: the MCP
 * tool `start_thread` (#513). The same turn ID again gives the same thread
 * and turn, and `created` is false. `from` is the thread and turn of a husk
 * call (#370): the message's source, and the new thread's parent. `via` is
 * the path of the message from the auth of the request (#939).
 */
export async function startThread(
  s: Services,
  userId: string,
  input: {
    projectId: string;
    title?: string;
    harness?: Harness;
  } & MessageInput,
  from?: MessageFrom,
  notifyThreadId?: NotifyTarget,
  via?: MessageVia,
) {
  const project = await ownedProject(s, userId, input.projectId);
  const harness = input.harness ?? DEFAULT_HARNESS;
  await checkHarnessCredential(s, userId, harness);
  const { model, effort } = await messageChoices(s, userId, input);
  const { threadId, turn, created } = await s.turns.start(
    project.id as string,
    userId,
    input.title ?? "New thread",
    input.turnId,
    input.text,
    model,
    effort,
    from && { threadId: from.threadId, turnId: from.turnId },
    undefined,
    notifyThreadId,
    via,
    harness,
  );
  return { thread: await foundView(s, threadId, userId), turn, created };
}

/**
 * A subthread with its first message: the MCP tool `start_subthread` (#613,
 * #788). Its parent is `input.parentThreadId`, or else the calling thread
 * of the husk call `from`. A call to /mcp has no `from`, and must name the
 * parent. The user must be able to send to the parent (a member, or any
 * user of a `public-read-write` thread), else 404 or 403 as for a message,
 * and must be the creator of the thread that owns the parent's husk (#608
 * decision 2A), else 403. The subthread runs in that husk, uses the
 * owner's project, and gets the parent's members. The husk need not run:
 * the pump wakes, restores, or spawns it for the first turn, as for a turn
 * of the owner. The same turn ID again gives the same thread and turn, and
 * `created` is false. `via` is as in `startThread` (#939).
 */
export async function startSubthread(
  s: Services,
  userId: string,
  input: {
    title?: string;
    parentThreadId?: string;
    harness?: Harness;
  } & MessageInput,
  from?: MessageFrom,
  notifyThreadId?: NotifyTarget,
  via?: MessageVia,
) {
  const parentThreadId = input.parentThreadId ?? from?.threadId;
  if (!parentThreadId) {
    throw new HttpError(
      "invalid-request",
      "parentThreadId is required: name the thread whose husk the subthread runs in.",
    );
  }
  // A husk call's own thread is a thread it can send to; another parent
  // gets the checks of a message (#788).
  if (parentThreadId !== from?.threadId) {
    await usableThread(s.db, userId, parentThreadId);
  }
  const parent = await one(
    s.db,
    `SELECT o.id AS owner_id, o.project_id, o.creator_user_id
     FROM threads t JOIN threads o ON o.id = ${huskOwnerOf("t")}
     WHERE t.id = $1 AND t.deleted_at IS NULL AND o.deleted_at IS NULL`,
    [parentThreadId],
  );
  if (!parent) throw notFound();
  if (parent.creator_user_id !== userId) {
    throw new HttpError(
      "forbidden",
      "Only the creator of the thread that owns this husk can start a subthread in it. Use start_thread to start a thread with its own husk.",
    );
  }
  // Absent is claude-code: a subthread does not take its parent's harness.
  const harness = input.harness ?? DEFAULT_HARNESS;
  await checkHarnessCredential(s, userId, harness);
  const { model, effort } = await messageChoices(s, userId, input);
  const { threadId, turn, created } = await s.turns.start(
    parent.project_id as string,
    userId,
    input.title ?? "New subthread",
    input.turnId,
    input.text,
    model,
    effort,
    from && { threadId: from.threadId, turnId: from.turnId },
    { huskThreadId: parent.owner_id as string, parentThreadId },
    notifyThreadId,
    via,
    harness,
  );
  return { thread: await foundView(s, threadId, userId), turn, created };
}

/**
 * A message of a member, or of any user to a `public-read-write` thread, who
 * then becomes a member (#718): `POST /api/threads/:id/messages` and the MCP
 * tool `send_message`. `created` is false for the same turn ID again. `from`
 * is the thread and turn of a husk call (#370), the message's source.
 * `via` is as in `startThread` (#939).
 */
export async function sendMessage(
  s: Services,
  userId: string,
  threadId: string,
  input: MessageInput,
  from?: MessageFrom,
  notifyThreadId?: NotifyTarget,
  via?: MessageVia,
) {
  const { row: thread } = await usableThread(s.db, userId, threadId);
  await checkHarnessCredential(s, userId, threadHarness(thread));
  const { model, effort } = await messageChoices(s, userId, input);
  // A sender who joins is in the thread view that `turns.send` publishes
  // for the new turn.
  return s.turns.send(
    thread.id as string,
    userId,
    input.turnId,
    input.text,
    model,
    effort,
    from && { threadId: from.threadId, turnId: from.turnId },
    notifyThreadId,
    via,
  );
}

/**
 * A user who can write the thread cancels a turn: `POST
 * /api/threads/:id/turns/:turnId/cancel` and the MCP tool `cancel_turn`.
 */
export async function cancelTurn(
  s: Services,
  userId: string,
  threadId: string,
  turnId: string,
) {
  const { row: thread } = await usableThread(s.db, userId, threadId);
  return s.turns.cancel(thread.id as string, turnId);
}

/**
 * Sends the thread's new view to its open pages, with `member` for each
 * subscriber, and returns the view for the user `viewerId`.
 */
async function publishThread(
  s: Services,
  threadId: string,
  viewerId: string | null = null,
) {
  const thread = await s.events.publishThread(threadId, () =>
    threadView(
      s.db,
      threadId,
      s.config.lifecycle,
      null,
      s.turns.viewStatus,
      s.config.webOrigin,
      s.now(),
    ),
  );
  if (!thread) return undefined;
  // The wakes are only in a read of one thread and in the stream (#771).
  const { pendingWakeups: _w, threadSubscriptions: _s, ...view } = thread;
  return {
    ...view,
    member: thread.members.some((member) => member.id === viewerId),
  };
}

/**
 * A member archives a thread for all members (#460): `POST
 * /api/threads/:id/archive` and the MCP tool `archive_thread`. The thread's
 * row lock orders this with a new message, which unarchives it, so an
 * archive never lands on a thread with a queued turn. `changed` is false if
 * the thread was archived already.
 */
export async function archiveThread(
  s: Services,
  userId: string,
  threadId: string,
) {
  const id = (await usableThread(s.db, userId, threadId)).row.id as string;
  const changed = await s.db.transaction(async (tx) => {
    const locked = await one(
      tx,
      "SELECT deleted_at FROM threads WHERE id = $1 FOR UPDATE",
      [id],
    );
    // A delete takes the same row lock (#717).
    if (locked?.deleted_at) throw threadDeleted();
    const busy = await tx.query(
      "SELECT 1 FROM turns WHERE thread_id = $1 AND status IN ('queued', 'running') LIMIT 1",
      [id],
    );
    if (busy.length > 0) return undefined;
    const set = await tx.query(
      "UPDATE threads SET archived_at = $2 WHERE id = $1 AND archived_at IS NULL RETURNING id",
      [id, s.now()],
    );
    // An event message would unarchive the thread, so the archive ends its
    // GitHub subscriptions, in the commit that archives it (#579).
    await GithubSubscriptions.endForThread(tx, id, "archived", s.now());
    await DiscordSubscriptions.endForThread(tx, id, "archived", s.now());
    return set.length > 0;
  });
  if (changed === undefined) {
    throw new HttpError(
      "turn-active",
      "A turn is queued or running. Wait for it to end, or cancel it, then archive the thread.",
    );
  }
  // An archive of a subthread only hides it: the husk is its owner's (#613).
  // The pause of the owner's husk waits until all its threads are idle.
  const view = await publishThread(s, id, userId);
  if (view?.kind === "subthread") return { thread: view, changed };
  // The pause runs in the background: a slow host does not hold the reply.
  void s.turns.husks
    .pause(id)
    .catch((error) =>
      s.log.error("archive pause failed", { threadId: id, error }),
    );
  return { thread: view, changed };
}

/**
 * The thread's creator deletes its husk and keeps the thread and the
 * husk's backup (#671): `POST /api/threads/:id/delete-husk` and the MCP tool
 * `delete_husk`. The same callers as a thread delete: a non-member gets 404,
 * and a member who is not the creator gets 403. The jobs run in the
 * background (#780): this returns when the delete starts. The next message
 * restores the backup in a new husk. Returns `started` if this call started
 * the delete, `running` if an earlier call's delete still runs, and
 * `no-husk` if the thread had no husk to delete, which is a success too.
 */
export async function deleteHusk(
  s: Services,
  userId: string,
  threadId: string,
): Promise<"started" | "running" | "no-husk"> {
  const { row: thread } = await usableThread(s.db, userId, threadId);
  if (thread.creator_user_id !== userId) {
    throw new HttpError("forbidden", "Only the thread's creator can do this.");
  }
  const id = thread.id as string;
  const outcome = await s.turns.husks.deleteHusk(id);
  if (outcome === "turn-active") {
    throw new HttpError(
      "turn-active",
      "A turn is queued or running in this husk. Wait for it to end, or cancel it, then delete the husk.",
    );
  }
  if (outcome === "husk-is-shared") {
    throw new HttpError(
      "husk-is-shared",
      "A subthread runs in the husk of the thread that started it. Delete the husk from that thread.",
    );
  }
  if (typeof outcome === "object") {
    throw new HttpError(
      "husk-job-failed",
      `The host did not delete the husk. ${outcome.error}`,
    );
  }
  return outcome;
}

/**
 * Any member retries a failed restore (#739): `POST
 * /api/threads/:id/retry-restore` and the MCP tool `retry_restore`. The
 * callers and errors of Start fresh: a non-member gets 404, a deleted thread
 * 409 `thread-deleted`, and a thread with no failed restore 409
 * `not-blocked`. It keeps the backup and the Claude Code session.
 */
export async function retryRestore(
  s: Services,
  userId: string,
  threadId: string,
): Promise<void> {
  const { row: thread } = await usableThread(s.db, userId, threadId);
  const user = await one(s.db, "SELECT username FROM users WHERE id = $1", [
    userId,
  ]);
  const outcome = await s.turns.retryRestore(
    thread.id as string,
    user?.username as string,
  );
  if (outcome === "deleted") throw threadDeleted();
  if (outcome === "not-blocked") {
    throw new HttpError(
      "not-blocked",
      "This thread has no failed restore to retry.",
    );
  }
}

/**
 * The creator undeletes a deleted thread (#717): `POST
 * /api/threads/:id/undelete`. A non-member gets 404, and a member who is not
 * the creator gets 403. The thread comes back with no husk; its next message
 * starts a fresh husk from the default branch. A thread that is not deleted
 * is a success too, with no change.
 */
export async function undeleteThread(
  s: Services,
  userId: string,
  username: string,
  threadId: string,
): Promise<void> {
  const { row: thread } = await usableThread(s.db, userId, threadId, "read");
  if (thread.creator_user_id !== userId) {
    throw new HttpError("forbidden", "Only the thread's creator can do this.");
  }
  const id = thread.id as string;
  const outcome = await s.turns.undeleteThread(id, username);
  if (outcome === "subthread-owner-deleted") {
    throw new HttpError(
      "thread-deleted",
      "Undelete the subthread's owner thread first",
    );
  }
  if (outcome === "subthread") {
    throw new HttpError("thread-deleted", "A subthread cannot be undeleted.");
  }
  if (outcome === "project-deleted") {
    throw new HttpError("thread-deleted", "The project is deleted.");
  }
  if (outcome === "done") await publishThread(s, id);
}

/**
 * The creator changes a thread's visibility (#718): `PATCH
 * /api/threads/:id/visibility` and the MCP tool `set_thread_visibility`. A
 * user who cannot read the thread gets 404, a user who is not the creator
 * 403 `forbidden` (or the 403 of a read-only thread first), a deleted
 * thread 409 `thread-deleted`, and a subthread 409 `conflict`: it takes its
 * owner's visibility. The change applies to the owner's subthreads. Records
 * `thread.visibility-changed` with `details`, also with no change. Then
 * closes the sockets of non-members that the new visibility does not allow.
 */
export async function setThreadVisibility(
  s: Services,
  userId: string,
  threadId: string,
  visibility: ThreadVisibility,
  audit: { ip?: string; details?: Record<string, string> },
) {
  const { row: thread } = await usableThread(s.db, userId, threadId);
  if (thread.creator_user_id !== userId) {
    throw new HttpError("forbidden", "Only the thread's creator can do this.");
  }
  if (thread.husk_thread_id) {
    throw new HttpError(
      "conflict",
      "A subthread takes the visibility of the thread that owns its husk. Change it on that thread.",
    );
  }
  const id = thread.id as string;
  const { previous, subthreads } = await s.db.transaction(async (tx) => {
    // A message takes the row lock of its thread, so a sender who joins a
    // public-read-write thread sees this change at its commit. The owner
    // first, then its subthreads, in ID order.
    const locked = await one(
      tx,
      "SELECT deleted_at, visibility FROM threads WHERE id = $1 FOR UPDATE",
      [id],
    );
    if (!locked) throw notFound();
    if (locked.deleted_at) throw threadDeleted();
    const subthreads = (
      await tx.query<{ id: string }>(
        "SELECT id FROM threads WHERE husk_thread_id = $1 ORDER BY id FOR UPDATE",
        [id],
      )
    ).map((row) => row.id);
    await tx.query(
      "UPDATE threads SET visibility = $2 WHERE id = $1 OR husk_thread_id = $1",
      [id, visibility],
    );
    return { previous: locked.visibility as ThreadVisibility, subthreads };
  });
  await s.audit.record({
    action: "thread.visibility-changed",
    actorUserId: userId,
    ip: audit.ip,
    details: { ...audit.details, threadId: id, from: previous, to: visibility },
  });
  for (const subthreadId of subthreads) {
    s.events.closeNonMembers(subthreadId, visibility);
    await publishThread(s, subthreadId);
  }
  s.events.closeNonMembers(id, visibility);
  return publishThread(s, id, userId);
}

/**
 * A sender of the thread changes its harness between turns (#1087, #1061
 * Q4 A): `PATCH /api/threads/:id/harness` and the MCP tool
 * `set_thread_harness`. Each user who can send to the thread can do it; a
 * read-only thread gives 403, a deleted thread 409 `thread-deleted`. A
 * harness that the caller cannot bill gives 409 `harness-needs-api-key`,
 * also for a dry run, because the caller sends and pays for the next turn.
 * A queued or running turn gives 409 `turn-active`: a message and a turn
 * start take the thread's row lock, as this does, so no turn starts with the
 * old harness after the change. A real change clears the session, so the
 * next turn is a seed turn from the old harness (Q5 A: also a switch back),
 * posts a notice, and records `thread.harness-changed`. A dry run or the
 * same harness changes nothing.
 */
export async function setThreadHarness(
  s: Services,
  userId: string,
  threadId: string,
  input: { harness: Harness; dryRun: boolean },
  audit: { ip?: string; details?: Record<string, string> },
) {
  const { row } = await usableThread(s.db, userId, threadId);
  const id = row.id as string;
  await checkHarnessCredential(s, userId, input.harness);
  const outcome = await s.db.transaction(async (tx) => {
    const locked = await one(
      tx,
      "SELECT deleted_at, harness FROM threads WHERE id = $1 FOR UPDATE",
      [id],
    );
    if (!locked) throw notFound();
    if (locked.deleted_at) throw threadDeleted();
    // The access check again under the lock, as `send` does (#718).
    await usableThread(tx, userId, id);
    const active = await one(
      tx,
      "SELECT 1 FROM turns WHERE thread_id = $1 AND status IN ('queued', 'running') LIMIT 1",
      [id],
    );
    if (active) {
      throw new HttpError(
        "turn-active",
        "A turn of this thread is queued or running. Change the harness after it ends.",
      );
    }
    const from = threadHarness(locked);
    if (input.dryRun || from === input.harness) return undefined;
    // The old session cannot move to the new harness: the next turn
    // rebuilds it from the transcript. A second change before a turn keeps
    // the harness of the transcript.
    await tx.query(
      `UPDATE threads SET harness = $2, claude_session_id = NULL,
         seed_from_harness = COALESCE(seed_from_harness, $3), updated_at = $4
       WHERE id = $1`,
      [id, input.harness, from, s.now()],
    );
    const user = await one<{ username: string }>(
      tx,
      "SELECT username FROM users WHERE id = $1",
      [userId],
    );
    await tx.query(
      "INSERT INTO thread_notices (thread_id, message, kind, created_at) VALUES ($1, $2, $3, $4)",
      [
        id,
        harnessChangedNotice(user?.username ?? "A user", from, input.harness),
        HARNESS_CHANGED_KIND,
        s.now(),
      ],
    );
    return { from };
  });
  const estimate = await switchCostEstimate(s.db, id, userId);
  if (!outcome) {
    return {
      thread: await foundView(s, id, userId),
      estimate,
      changed: false,
    };
  }
  await s.audit.record({
    action: "thread.harness-changed",
    actorUserId: userId,
    ip: audit.ip,
    details: {
      ...audit.details,
      threadId: id,
      from: outcome.from,
      to: input.harness,
    },
  });
  const thread = await publishThread(s, id, userId);
  if (!thread) throw notFound();
  return { thread, estimate, changed: true };
}

export function threadRoutes(s: Services): Route[] {
  const user = (ctx: unknown) => (ctx as AuthedCtx).auth.user;
  const changed = (threadId: string, viewerId: string) =>
    publishThread(s, threadId, viewerId);
  const creatorOnly = (thread: Row, userId: string) => {
    if (thread.creator_user_id !== userId) {
      throw new HttpError(
        "forbidden",
        "Only the thread's creator can do this.",
      );
    }
  };

  return [
    {
      method: "GET",
      pattern: "/api/threads",
      access: ["active"],
      handler: async (ctx) => {
        const query = ListThreadsQuerySchema.safeParse(
          Object.fromEntries(ctx.url.searchParams),
        );
        if (!query.success) {
          throw new HttpError(
            "invalid-request",
            "deleted and public must each be true or false.",
          );
        }
        return json({
          threads: await listThreads(s, user(ctx).id, {
            ...query.data,
            withPins: true,
          }),
        });
      },
    },
    {
      method: "POST",
      pattern: "/api/threads",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(ctx, CreateThreadRequestSchema);
        return json(
          { thread: await createThread(s, user(ctx).id, input) },
          201,
        );
      },
    },
    {
      method: "GET",
      pattern: "/api/threads/:id",
      access: ["active"],
      handler: async (ctx) =>
        json({
          thread: await getThread(s, user(ctx).id, ctx.params.id as string),
        }),
    },
    {
      method: "PATCH",
      pattern: "/api/threads/:id",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(ctx, RenameThreadRequestSchema);
        const thread = (
          await usableThread(s.db, user(ctx).id, ctx.params.id as string)
        ).row;
        creatorOnly(thread, user(ctx).id);
        await s.db.query(
          "UPDATE threads SET title = $2, updated_at = $3 WHERE id = $1",
          [thread.id, input.title, s.now()],
        );
        return json({
          thread: await changed(thread.id as string, user(ctx).id),
        });
      },
    },
    {
      method: "PATCH",
      pattern: "/api/threads/:id/visibility",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const input = await body(ctx, SetThreadVisibilityRequestSchema);
        return json({
          thread: await setThreadVisibility(
            s,
            user(ctx).id,
            ctx.params.id as string,
            input.visibility,
            { ip: ctx.ip },
          ),
        });
      },
    },
    {
      method: "PATCH",
      pattern: "/api/threads/:id/harness",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(ctx, SetThreadHarnessRequestSchema);
        return json(
          await setThreadHarness(
            s,
            user(ctx).id,
            ctx.params.id as string,
            input,
            { ip: ctx.ip },
          ),
        );
      },
    },
    {
      method: "DELETE",
      pattern: "/api/threads/:id",
      access: ["active"],
      handler: async (ctx) => {
        const thread = (
          await usableThread(s.db, user(ctx).id, ctx.params.id as string)
        ).row;
        creatorOnly(thread, user(ctx).id);
        const commit = () =>
          s.db.transaction(async (tx) => {
            // A start of a subthread takes this row with FOR KEY SHARE, so
            // this sees each subthread that commits first (#613).
            await tx.query("SELECT 1 FROM threads WHERE id = $1 FOR UPDATE", [
              thread.id,
            ]);
            const subthreads = await tx.query(
              "SELECT 1 FROM threads WHERE husk_thread_id = $1 AND deleted_at IS NULL LIMIT 1",
              [thread.id],
            );
            if (subthreads.length > 0) {
              throw new HttpError(
                "thread-has-subthreads",
                "Subthreads run in this thread's husk. Delete them first.",
              );
            }
            await tx.query("UPDATE threads SET deleted_at = $2 WHERE id = $1", [
              thread.id,
              s.now(),
            ]);
            // The purge of the thread's store scope (#773). An undelete
            // does not bring the keys back.
            await purgeThreadStore(tx, thread.id as string);
            await GithubSubscriptions.endForThread(
              tx,
              thread.id as string,
              "deleted",
              s.now(),
            );
            await DiscordSubscriptions.endForThread(
              tx,
              thread.id as string,
              "deleted",
              s.now(),
            );
          });
        await s.turns.deleteThread(thread.id as string, commit);
        s.events.closeThread(thread.id as string, 4404);
        return noContent();
      },
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/undelete",
      access: ["active"],
      handler: async (ctx) => {
        await body(ctx, UndeleteThreadRequestSchema);
        const me = user(ctx);
        await undeleteThread(s, me.id, me.username, ctx.params.id as string);
        return new Response(null, { status: UNDELETE_THREAD_STATUS });
      },
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/delete-husk",
      access: ["active"],
      handler: async (ctx) => {
        await body(ctx, DeleteHuskRequestSchema);
        const me = user(ctx);
        const id = ctx.params.id as string;
        await deleteHusk(s, me.id, id);
        return json(
          { thread: await foundView(s, id, me.id) },
          DELETE_HUSK_STATUS,
        );
      },
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/archive",
      access: ["active"],
      handler: async (ctx) => {
        await body(ctx, z.object({}));
        const { thread } = await archiveThread(
          s,
          user(ctx).id,
          ctx.params.id as string,
        );
        return json({ thread });
      },
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/unarchive",
      access: ["active"],
      handler: async (ctx) => {
        await body(ctx, z.object({}));
        const thread = (
          await usableThread(s.db, user(ctx).id, ctx.params.id as string)
        ).row;
        await s.db.query(
          "UPDATE threads SET archived_at = NULL WHERE id = $1",
          [thread.id],
        );
        return json({
          thread: await changed(thread.id as string, user(ctx).id),
        });
      },
    },
    {
      // A pin is for this user only (#784).
      method: "PUT",
      pattern: "/api/threads/:id/pin",
      access: ["active"],
      handler: async (ctx) => {
        await pinThread(s, user(ctx).id, ctx.params.id as string);
        return new Response(null, { status: PIN_THREAD_STATUS });
      },
    },
    {
      method: "DELETE",
      pattern: "/api/threads/:id/pin",
      access: ["active"],
      handler: async (ctx) => {
        await unpinThread(s, user(ctx).id, ctx.params.id as string);
        return new Response(null, { status: PIN_THREAD_STATUS });
      },
    },
    {
      // The thread page calls this when it opens. It changes "Your turn"
      // for this user only (#460).
      method: "POST",
      pattern: "/api/threads/:id/seen",
      access: ["active"],
      handler: async (ctx) => {
        await body(ctx, z.object({}));
        const me = user(ctx);
        // Only this user's own mark, so a deleted thread takes it too (#717).
        const thread = (
          await usableThread(s.db, me.id, ctx.params.id as string, "read")
        ).row;
        await s.db.query(
          "UPDATE thread_members SET last_seen_at = $3 WHERE thread_id = $1 AND user_id = $2",
          [thread.id, me.id, s.now()],
        );
        return noContent();
      },
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/members",
      access: ["active"],
      handler: async (ctx) => {
        const { username } = await body(ctx, AddMemberRequestSchema);
        const me = user(ctx);
        const thread = (
          await usableThread(s.db, me.id, ctx.params.id as string)
        ).row;
        creatorOnly(thread, me.id);
        const added = await one<{ id: string }>(
          s.db,
          "SELECT id FROM users WHERE username = $1",
          [username],
        );
        if (!added)
          throw new HttpError("user-not-found", "No user has this username.");
        await s.db.transaction(async (tx) => {
          // A delete takes the same row lock, so nobody becomes a member, and
          // a reader, of a deleted thread (#717).
          const locked = await one(
            tx,
            "SELECT deleted_at FROM threads WHERE id = $1 FOR UPDATE",
            [thread.id],
          );
          if (locked?.deleted_at) throw threadDeleted();
          await tx.query(
            "INSERT INTO thread_members (thread_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
            [thread.id, added.id],
          );
        });
        await s.audit.record({
          action: "thread.member-added",
          actorUserId: me.id,
          subjectUserId: added.id,
          ip: ctx.ip,
          details: { threadId: thread.id as string },
        });
        return json(
          { thread: await changed(thread.id as string, user(ctx).id) },
          201,
        );
      },
    },
    {
      method: "DELETE",
      pattern: "/api/threads/:id/members/:userId",
      access: ["active"],
      handler: async (ctx) => {
        const me = user(ctx);
        const thread = (
          await usableThread(s.db, me.id, ctx.params.id as string)
        ).row;
        const target = ctx.params.userId as string;
        if (target !== me.id) creatorOnly(thread, me.id);
        if (target === thread.creator_user_id) {
          throw new HttpError("forbidden", "The creator cannot be removed.");
        }
        const removed = await s.db.transaction(async (tx) => {
          const rows = await tx.query(
            "DELETE FROM thread_members WHERE thread_id = $1 AND user_id = $2 RETURNING user_id",
            [thread.id, target],
          );
          // The user is no longer a member, so no message goes as that user.
          if (rows.length > 0) {
            await GithubSubscriptions.endForMember(
              tx,
              thread.id as string,
              target,
              s.now(),
            );
          }
          return rows;
        });
        if (removed.length === 0) throw notFound();
        await s.audit.record({
          action: "thread.member-removed",
          actorUserId: me.id,
          subjectUserId: target,
          ip: ctx.ip,
          details: { threadId: thread.id as string },
        });
        s.events.closeMember(thread.id as string, target, 4403);
        await changed(thread.id as string, user(ctx).id);
        return noContent();
      },
    },
    {
      method: "GET",
      pattern: "/api/threads/:id/turns",
      access: ["active"],
      handler: async (ctx) =>
        json({
          turns: await threadTurns(s, user(ctx).id, ctx.params.id as string),
        }),
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/messages",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(ctx, SendMessageRequestSchema);
        // A browser session: the path is the web UI (#939).
        const { turn } = await sendMessage(
          s,
          user(ctx).id,
          ctx.params.id as string,
          input,
          undefined,
          undefined,
          { via: "web" },
        );
        return json({ turn }, 202);
      },
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/turns/:turnId/cancel",
      access: ["active"],
      handler: async (ctx) => {
        await body(ctx, z.object({}));
        const { turn } = await cancelTurn(
          s,
          user(ctx).id,
          ctx.params.id as string,
          ctx.params.turnId as string,
        );
        return json({ turn }, 202);
      },
    },
    {
      // Send now (#474): cancels the running turn and starts this one next.
      method: "POST",
      pattern: "/api/threads/:id/turns/:turnId/send-now",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(ctx, SendNowRequestSchema);
        const thread = (
          await usableThread(s.db, user(ctx).id, ctx.params.id as string)
        ).row;
        const turn = await s.turns.sendNow(
          thread.id as string,
          ctx.params.turnId as string,
          input.runningTurnId,
        );
        return json({ turn }, 202);
      },
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/start-fresh",
      access: ["active"],
      handler: async (ctx) => {
        await body(ctx, z.object({}));
        const me = user(ctx);
        const thread = (
          await usableThread(s.db, me.id, ctx.params.id as string)
        ).row;
        const outcome = await s.turns.startFresh(
          thread.id as string,
          me.username,
        );
        if (outcome === "not-blocked") {
          throw new HttpError(
            "not-blocked",
            "This thread has no failed restore to start fresh from.",
          );
        }
        if (outcome === "delete-failed") {
          throw new HttpError(
            "backup-delete-failed",
            "The host did not delete the saved work. Nothing changed. Try again later.",
          );
        }
        return noContent();
      },
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/retry-restore",
      access: ["active"],
      handler: async (ctx) => {
        await body(ctx, RetryRestoreRequestSchema);
        await retryRestore(s, user(ctx).id, ctx.params.id as string);
        return noContent();
      },
    },
    {
      method: "GET",
      pattern: "/api/threads/:id/events",
      access: ["active"],
      handler: async (ctx) => {
        const query = z
          .object({
            afterSeq: z.coerce.number().int().min(0).default(0),
            limit: z.coerce.number().int().min(1).max(1000).default(500),
          })
          .safeParse(Object.fromEntries(ctx.url.searchParams));
        if (!query.success) {
          // A non-member gets 404 first, as for a missing thread.
          (
            await usableThread(
              s.db,
              user(ctx).id,
              ctx.params.id as string,
              "read",
            )
          ).row;
          throw new HttpError(
            "invalid-request",
            "afterSeq or limit is not valid.",
          );
        }
        return json(
          await readEvents(
            s,
            user(ctx).id,
            ctx.params.id as string,
            query.data.afterSeq,
            query.data.limit,
          ),
        );
      },
    },
    {
      // The services health of the thread's husk (#152). Read only: the web
      // UI starts no service.
      method: "GET",
      pattern: "/api/threads/:id/services",
      access: ["active"],
      handler: async (ctx) => {
        const thread = (
          await usableThread(
            s.db,
            user(ctx).id,
            ctx.params.id as string,
            "read",
          )
        ).row;
        return json({
          services: await s.huskServices.forThread(thread.id as string),
        });
      },
    },
  ];
}
