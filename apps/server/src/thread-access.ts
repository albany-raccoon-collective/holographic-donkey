import type { ThreadVisibility } from "@holographic-donkey/protocol";
import { type Db, one, type Row } from "./db.ts";
import { HttpError, notFound } from "./http.ts";

/**
 * What a caller does with a thread (#717). A `read` answers for a deleted
 * thread too, and a `write` to a deleted thread gets 409 `thread-deleted`.
 */
export type ThreadAccess = "read" | "write";

/** The error of a write to a deleted thread (#717). */
export function threadDeleted(): HttpError {
  return new HttpError(
    "thread-deleted",
    "This thread is deleted, so it is read-only. Its creator can undelete it.",
  );
}

/** The error of a write by a non-member to a `public-read` thread (#718). */
export function readOnlyThread(): HttpError {
  return new HttpError(
    "forbidden",
    "This thread is public to read only. Ask its creator to add you as a member.",
  );
}

/**
 * The SQL expression for the visibility of a `threads` row (#718): the
 * visibility of the thread that owns its husk, so a subthread always has its
 * owner's. `alias` is the alias of the `threads` table in the query.
 */
export const visibilityOf = (alias: string) =>
  `(SELECT v.visibility FROM threads v WHERE v.id = coalesce(${alias}.husk_thread_id, ${alias}.id))`;

/**
 * The SQL condition that the user `userParam` can write to the `threads` row
 * `alias` (#718): a member, or any user when the thread is not deleted and
 * is `public-read-write`. It does not refuse a deleted thread to a member.
 */
export const canWriteSql = (alias: string, userParam: string) =>
  `(EXISTS (SELECT 1 FROM thread_members wm
            WHERE wm.thread_id = ${alias}.id AND wm.user_id = ${userParam})
    OR (${alias}.deleted_at IS NULL
        AND ${visibilityOf(alias)} = 'public-read-write'))`;

/**
 * The SQL condition that the user `userParam` can read the `threads` row
 * `alias`, as `usableThread` with `read`: a member, also of a deleted
 * thread, or any user when the thread is not deleted and is not private.
 */
export const canReadSql = (alias: string, userParam: string) =>
  `(EXISTS (SELECT 1 FROM thread_members rm
            WHERE rm.thread_id = ${alias}.id AND rm.user_id = ${userParam})
    OR (${alias}.deleted_at IS NULL
        AND ${visibilityOf(alias)} <> 'private'))`;

/**
 * The thread if the user is a member; otherwise 404, as for a missing one.
 * Nobody can add or remove a member of a deleted thread, so its members now
 * are its members at the delete (#717). A `write` to a deleted thread gets
 * 409 `thread-deleted`, after the member check, so a non-member still gets
 * 404. A public thread does not change this check: use `usableThread` for
 * the routes that public threads open (#718).
 */
export async function memberThread(
  db: Db,
  userId: string,
  threadId: string,
  access: ThreadAccess = "write",
): Promise<Row> {
  const row = await one(
    db,
    `SELECT t.* FROM threads t JOIN thread_members m ON m.thread_id = t.id
     WHERE t.id = $1 AND m.user_id = $2`,
    [threadId, userId],
  );
  if (!row) throw notFound();
  if (access === "write" && row.deleted_at) throw threadDeleted();
  return row;
}

/** A thread row with what the user can do with it (#718). */
export interface UsableThread {
  row: Row;
  /** True if the user is a member of the thread. */
  member: boolean;
  /** The thread's visibility: its owner's, for a subthread. */
  visibility: ThreadVisibility;
}

/**
 * The thread, if the user can use it for `access` (#718):
 * - A member reads it, and writes it if it is not deleted (else 409
 *   `thread-deleted`), as `memberThread`.
 * - A non-member gets 404 for a private thread and for a deleted thread,
 *   also when it was public, as for a missing one.
 * - A non-member reads a `public-read` or `public-read-write` thread.
 * - A non-member writes only a `public-read-write` thread; a write to a
 *   `public-read` thread gets 403 `forbidden`.
 * A caller that makes the user send a message or start a turn calls
 * `joinThread` in its transaction.
 */
export async function usableThread(
  db: Db,
  userId: string,
  threadId: string,
  access: ThreadAccess = "write",
): Promise<UsableThread> {
  const row = await one(
    db,
    `SELECT t.*, ${visibilityOf("t")} AS effective_visibility,
       EXISTS (SELECT 1 FROM thread_members m
               WHERE m.thread_id = t.id AND m.user_id = $2) AS is_member
     FROM threads t WHERE t.id = $1`,
    [threadId, userId],
  );
  if (!row) throw notFound();
  const visibility = row.effective_visibility as ThreadVisibility;
  const member = row.is_member === true;
  delete row.effective_visibility;
  delete row.is_member;
  if (member) {
    if (access === "write" && row.deleted_at) throw threadDeleted();
    return { row, member, visibility };
  }
  if (row.deleted_at || visibility === "private") throw notFound();
  if (access === "write" && visibility !== "public-read-write") {
    throw readOnlyThread();
  }
  return { row, member, visibility };
}

/**
 * Makes the user a member of the thread if the user is not one yet, as for
 * a message to a `public-read-write` thread (#718). Call it in the
 * transaction that holds the thread's row lock (`FOR UPDATE`), which a
 * visibility change takes too, so it sees the visibility at its commit.
 * Throws as `usableThread` if the user can no longer write the thread.
 * Returns true if the user became a member.
 */
export async function joinThread(
  tx: Db,
  userId: string,
  threadId: string,
): Promise<boolean> {
  const { member } = await usableThread(tx, userId, threadId, "write");
  if (member) return false;
  const rows = await tx.query(
    `INSERT INTO thread_members (thread_id, user_id) VALUES ($1, $2)
     ON CONFLICT DO NOTHING RETURNING user_id`,
    [threadId, userId],
  );
  return rows.length > 0;
}

/**
 * The SQL expression for the visibility of a new thread (#718): its owner's
 * for a subthread, whose owner ID is in `huskParam` (null for a thread), and
 * else the install default at this time.
 */
export const newThreadVisibility = (huskParam: string) =>
  `coalesce((SELECT o.visibility FROM threads o WHERE o.id = ${huskParam}),
     (SELECT default_thread_visibility FROM install_settings), 'private')`;
