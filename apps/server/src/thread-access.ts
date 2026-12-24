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

/**
 * The thread if the user is a member; otherwise 404, as for a missing one.
 * Nobody can add or remove a member of a deleted thread, so its members now
 * are its members at the delete (#717). A `write` to a deleted thread gets
 * 409 `thread-deleted`, after the member check, so a non-member still gets
 * 404.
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
