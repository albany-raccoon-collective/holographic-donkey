import type { LifecycleSettings } from "./config.ts";
import { type Db, one, type Row } from "./db.ts";
import { withKeyLock } from "./key-lock.ts";

// The sender cap (#115): how many turns a user can have running at one time,
// as the sender. A turn takes a slot before its spawn or wake, so a turn over
// the cap holds no room. A sender's turns take slots in the order they were
// queued. A turn holds its slot while it starts, and then as a running turn.

export interface SenderCapsDeps {
  db: Db;
  settings: LifecycleSettings;
  /** Records that a queued turn waits for `cap`. */
  waitForCap(turnId: string): Promise<void>;
  /** Runs the thread's pump. */
  kick(threadId: string): void;
}

export class SenderCaps {
  /** The cap check of each sender runs one at a time. */
  private readonly locks = new Map<string, Promise<void>>();
  /** Turns and starts of each sender that passed the cap and are not running yet. */
  private readonly starting = new Map<string, number>();

  constructor(private readonly deps: SenderCapsDeps) {}

  /**
   * Takes a slot for the sender's queued turn, or records that the turn
   * waits for `cap`. Call release() when the turn runs or does not start.
   */
  take(turn: Row): Promise<boolean> {
    const sender = turn.sender_user_id as string;
    return withKeyLock(this.locks, sender, async () => {
      const { cap, used } = await this.use(sender);
      // An older turn of this sender that waits for the cap goes first.
      const older = await this.oldestWaiting(sender, turn);
      if (used >= cap || older) {
        await this.deps.waitForCap(turn.id as string);
        if (older && used < cap) this.deps.kick(older.thread_id as string);
        return false;
      }
      this.add(sender);
      return true;
    });
  }

  /**
   * Takes a slot for a husk start with no turn, as a portal page load does.
   * It does not go before a turn of `userId` that waits for the cap.
   */
  takeForStart(userId: string): Promise<boolean> {
    return withKeyLock(this.locks, userId, async () => {
      const { cap, used } = await this.use(userId);
      if (used >= cap || (await this.oldestWaiting(userId))) return false;
      this.add(userId);
      return true;
    });
  }

  /** True if the sender has no free slot, after `freed` of their slots come free. */
  full(sender: string, freed: number): Promise<boolean> {
    return withKeyLock(this.locks, sender, async () => {
      const { cap, used } = await this.use(sender);
      return used - freed >= cap;
    });
  }

  /**
   * Runs `commit`, which marks the sender's turn as running. If it returns
   * true, the turn's slot from take() is given back in the same step, under
   * the lock that each count runs in. So no count sees the turn as both
   * running and starting (#525).
   */
  commitRunning(
    sender: string,
    commit: () => Promise<boolean>,
  ): Promise<boolean> {
    return withKeyLock(this.locks, sender, async () => {
      const committed = await commit();
      if (committed) this.release(sender);
      return committed;
    });
  }

  /** Gives back a slot from take() or takeForStart(). */
  release(sender: string): void {
    const left = (this.starting.get(sender) ?? 1) - 1;
    if (left > 0) this.starting.set(sender, left);
    else this.starting.delete(sender);
  }

  /** A slot of the sender came free: start the sender's oldest turn that waits for the cap. */
  async kickSender(sender: string): Promise<void> {
    const next = await this.oldestWaiting(sender);
    if (next) this.deps.kick(next.thread_id as string);
  }

  private add(sender: string): void {
    this.starting.set(sender, (this.starting.get(sender) ?? 0) + 1);
  }

  /** The sender's cap, and the slots that running and starting turns use. */
  private async use(sender: string): Promise<{ cap: number; used: number }> {
    const row = await one(
      this.deps.db,
      `SELECT u.max_concurrent_turns,
         (SELECT count(*) FROM turns WHERE sender_user_id = u.id AND status = 'running')::int AS running
       FROM users u WHERE u.id = $1`,
      [sender],
    );
    const cap = Number(
      row?.max_concurrent_turns ?? this.deps.settings.maxConcurrentTurns,
    );
    const used = Number(row?.running ?? 0) + (this.starting.get(sender) ?? 0);
    return { cap, used };
  }

  /**
   * The sender's oldest queued turn that waits for the cap. With `before`,
   * only a turn on another thread that was queued before it.
   */
  private oldestWaiting(
    sender: string,
    before?: Row,
  ): Promise<Row | undefined> {
    return one(
      this.deps.db,
      `SELECT thread_id FROM turns
       WHERE sender_user_id = $1 AND status = 'queued' AND waiting = 'cap'
         ${before ? "AND thread_id <> $2 AND (queued_at, id) < ($3, $4)" : ""}
       ORDER BY queued_at, id LIMIT 1`,
      before
        ? [sender, before.thread_id, before.queued_at, before.id]
        : [sender],
    );
  }
}
