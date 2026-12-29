import type { Db } from "./db.ts";

// Idle wakeups (#942). In their own module, so that `turns.ts` and
// `wakes.ts` both use it without an import cycle.

/**
 * Moves the `fire_at` of each pending idle wakeup of the thread to `now`
 * plus its `idle_for` (#942), in the transaction `tx`. The caller holds the
 * thread's row lock (FOR NO KEY UPDATE or FOR UPDATE): `fire` takes it too
 * before it reads the wakeup again, so a fire and a move do not race, and
 * two moves do not lock the wakeup rows in a different order. `exceptId` is
 * the wakeup that fires in this transaction: its own fire does not move it,
 * so its row keeps the time it fired.
 */
export async function moveIdleWakeups(
  tx: Db,
  threadId: string,
  now: Date,
  exceptId?: string,
): Promise<number> {
  const rows = await tx.query(
    `UPDATE wakeups SET fire_at = $2::timestamptz + make_interval(secs => idle_for)
     WHERE thread_id = $1 AND state = 'pending' AND idle_for IS NOT NULL
       AND id IS DISTINCT FROM $3
     RETURNING id`,
    [threadId, now, exceptId ?? null],
  );
  return rows.length;
}
