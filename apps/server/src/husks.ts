import {
  HUSK_DELETE_FAILED_KIND,
  type HuskStateReport,
  type Job,
  type JobResult,
} from "@holographic-donkey/protocol";
import type { LifecycleSettings } from "./config.ts";
import { type Db, one, type Row } from "./db.ts";
import type { ThreadEvents } from "./events.ts";
import { type HostHub, moreAwake } from "./hub.ts";
import type { Logger } from "./log.ts";
import type { Need } from "./scheduler.ts";

// The husk lifecycle. Each husk has two use times: the last agent work (a
// turn on its thread ended) and the last interaction (a message, an open
// thread stream, the terminal, or a portal). The sweeper pauses, stops, and
// deletes idle husks on timers, and eviction stops or deletes idle husks
// when a spawn or a wake needs room, or pauses one when the host has its
// planned number of awake husks (#408). Neither touches a husk with a queued
// or running turn on any of its threads: the owner and its subthreads (#613).
// Each action runs under the owner's lock, so it never runs at the same time
// as the husk's turn pump.

export const JOB_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * How long to wait for a spawn or a wake job result (#883, #1167). It must
 * be longer than the host agent's budget for a spawn, so the server does
 * not give up while the host still works:
 *
 * - two boot waits (`BOOT_TIMEOUT_MS`, 600 s each), because a spawn whose
 *   first boot times out starts a new VM one time more (#1163): 1200 s
 * - the DNS wait (`DNS_TIMEOUT_MS`): 120 s
 * - `hd-services ensure` (`SERVICES_ENSURE_TIMEOUT_MS`): 120 s
 *
 * That is 1440 s (24 min). The 3 min margin is for the second copy of the
 * template, the console log reads, the clone, and the restore of the
 * backup. A clone or a restore that uses all of its own 10 min limit can
 * still go past this wait. So the wait is 27 min.
 */
export const SPAWN_JOB_TIMEOUT_MS = 27 * 60 * 1000;

/** The default wait for a job result of this kind. */
export const defaultJobTimeoutMs = (job: Job): number =>
  job.kind === "spawn" || job.kind === "wake"
    ? SPAWN_JOB_TIMEOUT_MS
    : JOB_TIMEOUT_MS;
/** An eviction that got no `capacity` report in this time stops blocking the next one. */
const EVICTION_SETTLE_MS = 60 * 1000;
/**
 * A disk eviction's stop and delete (`chain`, #668) that runs longer than
 * this stops blocking the next eviction on its host, so a host that does
 * not answer does not block evictions for two job timeouts.
 */
export const EVICTION_CHAIN_LIMIT_MS = 5 * 60 * 1000;

export type LifecycleAction = "pause" | "stop" | "delete";

export interface HusksDeps {
  db: Db;
  hub: HostHub;
  events: ThreadEvents;
  log: Logger;
  settings: LifecycleSettings;
  /**
   * How long to wait for a job result, for all job kinds. Default:
   * `SPAWN_JOB_TIMEOUT_MS` for a spawn or a wake, else `JOB_TIMEOUT_MS`.
   */
  jobTimeoutMs?: number;
  now: () => Date;
  /** Runs `fn` after every pump and action already queued for the thread. */
  lock<T>(threadId: string, fn: () => Promise<T>): Promise<T>;
  /** Records a husk state, as a host's `husk.state` report does. */
  huskState(hostId: string, report: HuskStateReport): Promise<void>;
  /** Room may have come back: start the turns that wait for it. */
  onRoom(): void;
  onThreadChanged(threadId: string): void;
}

/**
 * What `deleteHusk` did (#780): `started` (the jobs run in the background),
 * `running` (a delete that an earlier request started still runs),
 * `no-husk` (nothing to delete, a success), a refusal, or a check that
 * failed before any job.
 */
export type DeleteHuskOutcome =
  | "started"
  | "running"
  | "no-husk"
  | "turn-active"
  | "husk-is-shared"
  | { error: string };

/** What a wake did: the husk runs, it waits for room, or it failed. */
export type WakeOutcome = "running" | "no-room" | "timeout" | { error: string };

/**
 * Runs a job, or gives up waiting after `timeoutMs`. The job stays queued.
 * Without `timeoutMs`, the wait is `defaultJobTimeoutMs(job)`.
 */
export async function runJob(
  hub: HostHub,
  timeoutMs: number | undefined,
  hostId: string,
  jobId: string,
  job: Job,
): Promise<JobResult | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(
      () => resolve("timeout"),
      timeoutMs ?? defaultJobTimeoutMs(job),
    );
  });
  try {
    return await Promise.race([hub.jobs.run(hostId, jobId, job), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const ms = (value: unknown) => new Date(value as string).getTime();

/** The later of a husk's two use times. */
export const lastUsed = (husk: Row) =>
  Math.max(ms(husk.last_work_at), ms(husk.last_interaction_at));

/**
 * The SQL expression for the husk owner of a `threads` row (#613): the
 * row's own ID, or the `husk_thread_id` of a subthread. `alias` is the
 * alias of the `threads` table in the query, if it has one. This is the
 * one place that writes the rule.
 */
export const huskOwnerOf = (alias?: string) => {
  const p = alias ? `${alias}.` : "";
  return `coalesce(${p}husk_thread_id, ${p}id)`;
};

/**
 * SQL that selects the thread that owns the husk of a thread (#613): the
 * thread itself, or the `husk_thread_id` of a subthread. `threadParam` is the
 * query parameter or column that holds the thread ID, such as `$1`.
 */
export const huskOwnerId = (threadParam: string) =>
  `SELECT ${huskOwnerOf("o")} FROM threads o WHERE o.id = ${threadParam}`;

/** The IDs of the subthreads of a husk owner that are not deleted (#613). */
export async function subthreadIds(db: Db, ownerId: string): Promise<string[]> {
  const rows = await db.query<{ id: string }>(
    "SELECT id FROM threads WHERE husk_thread_id = $1 AND deleted_at IS NULL",
    [ownerId],
  );
  return rows.map((row) => row.id);
}

/**
 * A husk with no queued or running turn on any of its threads: the owner,
 * `h.thread_id`, and its subthreads (#613).
 */
const IDLE = `NOT EXISTS (SELECT 1 FROM turns q JOIN threads qt ON qt.id = q.thread_id
  WHERE ${huskOwnerOf("qt")} = h.thread_id AND q.status IN ('queued', 'running'))`;

/**
 * The guards of both eviction queries for the husk `h`: no interaction
 * after the eviction window's cutoff (`$2`), not a husk of the thread that
 * needs the room (`$3`), and no queued or running turn.
 */
const EVICTABLE = `h.last_interaction_at <= $2 AND h.thread_id <> $3 AND ${IDLE}`;

/**
 * SQL that selects the ID of the thread's current husk: the newest husk of
 * the husk's owner (#613) that is not deleted or failed. `threadParam` is the
 * query parameter or column that holds the thread ID, such as `$1`.
 */
export const currentHuskId = (threadParam: string) =>
  `SELECT id FROM husks WHERE thread_id = (${huskOwnerId(threadParam)}) AND state NOT IN ('deleted', 'failed') ORDER BY created_at DESC LIMIT 1`;

/**
 * What the reconcile does with a husk VM that the host reports in `vm`
 * (running or paused), for its row (#1029), or undefined.
 */
export function reconcileAction(
  row: Row,
  vm: string,
): LifecycleAction | undefined {
  const state = row.state as string;
  if (row.spawn_timed_out_at != null) return undefined;
  if (!["paused", "stopped", "failed", "deleted"].includes(state)) {
    return undefined;
  }
  // A deleted row with a VM is more awake than its row, as a failed one.
  if (!moreAwake(vm, state === "deleted" ? "failed" : state)) return undefined;
  if (state === "failed" || state === "deleted" || row.replaced) {
    return row.has_work ? "stop" : "delete";
  }
  return state === "paused" ? "pause" : "stop";
}

/**
 * SQL that is true if the husk `h` holds work (#1029, #1056): a turn started
 * in it, its work time moved after its create, or a spawn restored the work
 * of an earlier husk into it. A restore consumes the earlier backup, so the
 * VM can have the only copy of that work. Each rule that removes a VM
 * without a backup uses this test.
 */
const HUSK_HOLDS_WORK = `(EXISTS (SELECT 1 FROM turns t WHERE t.husk_id = h.id AND t.started_at IS NOT NULL)
  OR h.last_work_at <> h.last_interaction_at OR h.restored IS TRUE)`;

/**
 * The reason of a delete that the host refused because no backup has the
 * husk's work (#1052), and a turn ran in the husk or it holds restored work.
 */
export const NO_BACKUP_DELETE_REASON =
  "The guest of the husk did not answer when it stopped, so no backup has its work. The host keeps the stopped VM with the work on its disk. Send a message to start the husk again. Its next stop writes a backup.";

/** How many failed stops or deletes in a row stop the sweeper's tries of a husk (#1052). */
export const LIFECYCLE_FAILURE_LIMIT = 3;

/** The lifecycle action for a husk in each state, if the husk is idle. */
const NEXT_ACTION: Record<string, LifecycleAction> = {
  running: "pause",
  paused: "stop",
  stopped: "delete",
};

/** The husk's state after each lifecycle action. */
const STATE_AFTER = {
  pause: "paused",
  stop: "stopped",
  delete: "deleted",
} as const;

/**
 * SQL for the time a husk was archived (#667): the latest `archived_at` of
 * the husk's owner and of its subthreads that are not deleted, or null if
 * one of them is not archived. `ownerParam` is the column or query parameter
 * that holds the owner's thread ID, such as `h.thread_id`. A query that
 * reads a husk for `idleDeadlines` selects it as `husk_archived_at`.
 */
export const huskArchivedAt = (ownerParam: string) =>
  `(SELECT CASE WHEN bool_and(a.archived_at IS NOT NULL) THEN max(a.archived_at) END
    FROM threads a WHERE (a.id = ${ownerParam} OR a.husk_thread_id = ${ownerParam})
      AND a.deleted_at IS NULL)`;

/**
 * SQL for the wake hold of the husk `h` (#771, W5): true while one of its
 * threads that is not deleted, the owner `h.thread_id` or a subthread, has
 * a pending wakeup or an active thread subscription in which it is the
 * notify thread. The sweeper does not delete a held husk, so the wake finds
 * the thread's work in place. The wake delivery deletes each expired thread
 * subscription, so this does not read the clock.
 */
export const WAKE_HOLD = `EXISTS (SELECT 1 FROM threads wt
  WHERE (wt.id = h.thread_id OR wt.husk_thread_id = h.thread_id) AND wt.deleted_at IS NULL
    AND (EXISTS (SELECT 1 FROM wakeups wu WHERE wu.thread_id = wt.id AND wu.state = 'pending')
      OR EXISTS (SELECT 1 FROM thread_subscriptions ws WHERE ws.thread_id = wt.id)))`;

/**
 * True if a stop job of the server wrote the husk's backup after its last
 * use (#667). A husk that a host reported as stopped, as after a restart,
 * has no such backup, so a delete would lose its work since the last one.
 */
export const hasCurrentBackup = (husk: Row) =>
  husk.backup_host_id != null &&
  husk.backup_at != null &&
  ms(husk.backup_at) >= lastUsed(husk);

/** The SQL form of `hasCurrentBackup` for the husk `h`. */
const CURRENT_BACKUP = `(h.backup_host_id IS NOT NULL
  AND h.backup_at >= greatest(h.last_work_at, h.last_interaction_at))`;

/**
 * When the sweeper stops and deletes an idle husk, in epoch milliseconds, if
 * nobody uses it first. Each is null while the husk is in another state.
 * `husk.husk_archived_at` is the `huskArchivedAt` of the husk. A husk with
 * a backup newer than its last use is deleted `stoppedDeleteAfterMs` after
 * its last use (#778). An archived one is deleted `archivedDeleteAfterMs`
 * after its last use and its archive, if that is earlier (#667). Neither is
 * later than the normal deadline. A paused husk stops no later than its
 * delete time, so the stop writes the backup first. A husk with the
 * wake hold (`WAKE_HOLD` as `wake_hold`, #771) has no delete time.
 */
export function idleDeadlines(
  husk: Row,
  settings: LifecycleSettings,
): { stopsAt: number | null; deletesAt: number | null } {
  const used = lastUsed(husk);
  if (husk.state !== "paused" && husk.state !== "stopped") {
    return { stopsAt: null, deletesAt: null };
  }
  if (husk.wake_hold === true) {
    return {
      stopsAt: husk.state === "paused" ? used + settings.stopAfterMs : null,
      deletesAt: null,
    };
  }
  let deletesAt = used + settings.deleteAfterMs;
  // A stopped husk goes early only with a backup newer than its last use,
  // so a husk that stopped with no stop job, such as after a host restart,
  // keeps its work for `deleteAfterMs`. A paused husk shows the early time:
  // its stop comes first and writes the backup.
  const backedUp = husk.state === "paused" || hasCurrentBackup(husk);
  if (backedUp) {
    deletesAt = Math.min(deletesAt, used + settings.stoppedDeleteAfterMs);
    if (husk.husk_archived_at != null) {
      const archived = Math.max(used, ms(husk.husk_archived_at));
      deletesAt = Math.min(
        deletesAt,
        archived + settings.archivedDeleteAfterMs,
      );
    }
  }
  return {
    stopsAt:
      husk.state === "paused"
        ? Math.min(used + settings.stopAfterMs, deletesAt)
        : null,
    deletesAt,
  };
}

export class Husks {
  /**
   * Hosts with an eviction in flight, or done but not yet shown in a
   * `capacity` report. A turn waits for it, and does not start a second one.
   * `chain` is true while a disk eviction runs its stop and its delete
   * (#668): the report after the stop does not end it, because the delete
   * still comes, and a second eviction would see the husk as stopped with
   * no current backup yet.
   */
  private readonly evicting = new Map<
    string,
    { since: number; chain: boolean }
  >();
  /**
   * How many wakes of each husk and key the host refused with `no-capacity`.
   * The job queue and the host keep a job's result by its ID, so the next
   * try with the same key needs a new job ID to wake the husk.
   */
  private readonly refusedWakes = new Map<string, number>();
  /** How many `capacity` reports each host sent. */
  private readonly reports = new Map<string, number>();
  private timer?: ReturnType<typeof setInterval>;
  /** True while a sweep of the sweeper runs. */
  private sweeping = false;
  /**
   * The husks whose Delete husk runs (#780), each with the token of its run.
   * In memory: a restart ends it.
   */
  private readonly deleting = new Map<string, symbol>();
  /**
   * The failed stops and deletes in a row of the sweeper and eviction, for
   * each husk (#1052), with the row's `failureKey` at the last failure. At
   * `LIFECYCLE_FAILURE_LIMIT`, the thread gets a notice, and the husk gets
   * no more tries of the action until its row changes or a person deletes
   * the husk. In memory: a restart starts the count again.
   */
  private readonly failures = new Map<
    string,
    { action: LifecycleAction; key: string; count: number }
  >();

  /** The job timeout of the next jobs: `deps.jobTimeoutMs` until a test sets it. */
  private jobTimeoutMs: number | undefined;

  constructor(private readonly deps: HusksDeps) {
    this.jobTimeoutMs = deps.jobTimeoutMs;
  }

  /**
   * A test seam (#1103): sets the job timeout of the jobs that start after
   * the call, for all job kinds. `undefined` gives the default of each job.
   * Only tests call it.
   */
  setJobTimeoutMs(ms: number | undefined): void {
    this.jobTimeoutMs = ms;
  }

  /**
   * Records an interaction with the thread's husk, such as a message, a
   * terminal keystroke, or a portal request. It wakes nothing.
   */
  async touch(threadId: string, portal = false): Promise<void> {
    await this.deps.db.query(
      `UPDATE husks SET last_interaction_at = $2${portal ? ", last_portal_at = $2" : ""}
       WHERE id = (${currentHuskId("$1")})`,
      [threadId, this.deps.now()],
    );
  }

  /**
   * Records agent work on the thread's husk, as when a turn starts or ends.
   * Pass a transaction as `db` to commit it with the turn's change.
   */
  async worked(threadId: string, db: Db = this.deps.db): Promise<void> {
    await db.query(
      `UPDATE husks SET last_work_at = $2 WHERE id = (${currentHuskId("$1")})`,
      [threadId, this.deps.now()],
    );
  }

  /**
   * Touches the thread's husk and wakes it if it is paused or stopped, as
   * the terminal and portals need. Returns the running husk, or undefined if
   * the thread has no husk that can run now: none, a deleted or failed one,
   * or one that waits for room on its host.
   */
  async ensureAwake(
    threadId: string,
  ): Promise<{ huskId: string; hostId: string } | undefined> {
    const awake = await this.whenAwake(threadId, (target) => target);
    return awake && "value" in awake ? awake.value : undefined;
  }

  /**
   * Touches the thread's husk, wakes it if it is paused or stopped, and
   * then calls `use` with the running husk, all under the thread's lock.
   * A pause, stop, or delete of the husk takes the same lock, so `use` never
   * runs while one of them runs. Returns `use`'s value, the outcome of a
   * wake that did not end with a running husk, or undefined if the thread
   * has no husk that can wake.
   */
  async whenAwake<T>(
    threadId: string,
    use: (target: { huskId: string; hostId: string }) => T,
  ): Promise<{ value: T } | { wake: WakeOutcome } | undefined> {
    await this.touch(threadId);
    return this.deps.lock(threadId, async () => {
      const husk = await one(
        this.deps.db,
        `SELECT h.* FROM husks h JOIN threads t ON t.id = $1
         WHERE h.id = (${currentHuskId("$1")}) AND t.deleted_at IS NULL`,
        [threadId],
      );
      if (!husk?.host_id) return undefined;
      const target = {
        huskId: husk.id as string,
        hostId: husk.host_id as string,
      };
      if (husk.state === "paused" || husk.state === "stopped") {
        const outcome = await this.wake(
          target.huskId,
          target.hostId,
          husk.thread_id as string,
        );
        if (outcome !== "running") return { wake: outcome };
      } else if (husk.state !== "running") {
        return undefined;
      }
      return { value: use(target) };
    });
  }

  /**
   * Wakes a paused or stopped husk. Call it under the thread's lock. A wake
   * that fails with `no-capacity` starts an eviction on the husk's host.
   */
  async wake(
    huskId: string,
    hostId: string,
    threadId: string,
    /**
     * Names the job, so a retry joins the same wake. After a `no-capacity`
     * refusal, the next try of the key sends a new job. Default: a new one.
     */
    key?: string,
  ): Promise<WakeOutcome> {
    const name = `${huskId}:${key ?? crypto.randomUUID()}`;
    const refused = this.refusedWakes.get(name) ?? 0;
    const result = await runJob(
      this.deps.hub,
      this.jobTimeoutMs,
      hostId,
      `wake:${name}${refused > 0 ? `:${refused}` : ""}`,
      { kind: "wake", huskId },
    );
    if (result === "timeout") return "timeout";
    this.refusedWakes.delete(name);
    // A husk that already runs needs no wake, as when another wake for it
    // finished first. The host agent names the state in the message.
    const running =
      !result.ok &&
      result.error.code === "invalid-state" &&
      result.error.message === `husk ${huskId} is running`;
    if (!result.ok && !running) {
      if (result.error.code === "no-capacity") {
        if (key) this.refusedWakes.set(name, refused + 1);
        await this.evict(
          [hostId],
          threadId,
          result.error.reason === "awake-limit",
        );
        return "no-room";
      }
      return { error: result.error.message };
    }
    const row = await one(
      this.deps.db,
      `UPDATE husks SET state = 'running', updated_at = $2
       WHERE id = $1 AND state NOT IN ('deleted', 'running') RETURNING thread_id`,
      [huskId, this.deps.now()],
    );
    if (row) this.deps.onThreadChanged(row.thread_id as string);
    return "running";
  }

  /** A host's `capacity` report shows the room an eviction made. */
  capacityReported(hostId: string): void {
    this.reports.set(hostId, (this.reports.get(hostId) ?? 0) + 1);
    if (!this.evicting.get(hostId)?.chain) this.evicting.delete(hostId);
  }

  /**
   * Frees room on one of `hostIds`: stops the paused husk with the oldest
   * last use, or else deletes the stopped husk with the oldest last use.
   * With `awake`, when the host has its planned number of awake husks
   * (#408), it pauses the running husk with the oldest last use instead,
   * and skips a husk whose thread has an open stream. It skips a husk with
   * a queued or running turn, or with an interaction in the eviction
   * window, and the husks of `forThreadId`. If nothing can go, it does
   * nothing. The eviction runs in the background; the host's next
   * `capacity` report shows the room and starts the waiting turns.
   *
   * With `need`, a host whose last capacity report has less free disk than
   * `need` is short of disk (#668). A stop frees no disk quota, so there it
   * deletes a paused or stopped husk, with the backup kept: an archived
   * husk first, then the oldest last use. A paused husk stops first, so the
   * stop writes the backup. A stopped husk with no current backup is
   * skipped. The other hosts keep the order above.
   */
  async evict(
    hostIds: string[],
    forThreadId: string,
    awake = false,
    need?: Need,
  ): Promise<void> {
    const hosts = hostIds.filter((id) => this.deps.hub.isConnected(id));
    const now = this.deps.now().getTime();
    for (const id of hosts) {
      const entry = this.evicting.get(id);
      if (entry?.chain && now - entry.since >= EVICTION_CHAIN_LIMIT_MS) {
        this.deps.log.warn("a disk eviction ran past its time limit", {
          hostId: id,
          sinceMs: now - entry.since,
        });
        this.evicting.delete(id);
        continue;
      }
      if (entry && (entry.chain || now - entry.since < EVICTION_SETTLE_MS)) {
        return;
      }
      if (entry) this.evicting.delete(id);
    }
    if (hosts.length === 0) return;
    const diskHosts =
      awake || !need
        ? []
        : hosts.filter((id) => {
            const capacity = this.deps.hub.capacityOf(id);
            return capacity && capacity.diskGiB.free < need.size.diskGiB;
          });
    const otherHosts = hosts.filter((id) => !diskHosts.includes(id));
    let husk: Row | undefined;
    let disk = false;
    if (diskHosts.length > 0) {
      husk = await one(
        this.deps.db,
        `SELECT h.* FROM husks h
         WHERE h.host_id = ANY($1::text[]) AND h.state IN ('paused', 'stopped')
           AND ${EVICTABLE}
           AND (h.state = 'paused' OR ${CURRENT_BACKUP})
         ORDER BY ${huskArchivedAt("h.thread_id")} IS NULL,
           greatest(h.last_work_at, h.last_interaction_at), h.id
         LIMIT 1`,
        [diskHosts, this.evictionCutoff(), forThreadId],
      );
      disk = husk !== undefined;
    }
    if (!husk && otherHosts.length > 0) {
      // An open thread stream keeps a running husk awake, as in the sweep.
      const watched = awake ? await this.watchedHusks() : [];
      husk = await one(
        this.deps.db,
        `SELECT h.* FROM husks h
         WHERE h.host_id = ANY($1::text[]) AND h.state = ANY($4::text[])
           AND ${EVICTABLE} AND h.thread_id <> ALL($5::text[])
         ORDER BY h.state = 'paused' DESC,
           greatest(h.last_work_at, h.last_interaction_at), h.id
         LIMIT 1`,
        [
          otherHosts,
          this.evictionCutoff(),
          forThreadId,
          awake ? ["running"] : ["paused", "stopped"],
          watched,
        ],
      );
    }
    if (!husk) return;
    const picked = husk;
    const hostId = picked.host_id as string;
    const entry = { since: now, chain: disk };
    let reportsBefore = this.reports.get(hostId) ?? 0;
    this.evicting.set(hostId, entry);
    this.deps.log.info("evicting an idle husk to make room", {
      huskId: picked.id,
      hostId,
      state: picked.state,
      disk,
    });
    const inWindow = (current: Row) =>
      ms(current.last_interaction_at) > this.evictionCutoff().getTime();
    const run = (
      choose: (current: Row, watched: string[]) => LifecycleAction | undefined,
    ) => this.act(picked.id as string, picked.thread_id as string, choose);
    void (async () => {
      let done = false;
      try {
        if (disk) {
          // Stop a paused husk first, so its backup is current, then delete.
          if (picked.state === "paused") {
            done = await run((current) =>
              current.state === "paused" && !inWindow(current)
                ? "stop"
                : undefined,
            );
          }
          if (done || picked.state === "stopped") {
            // The room shows in the report after the delete.
            reportsBefore = this.reports.get(hostId) ?? 0;
            done = await run((current) =>
              current.state === "stopped" &&
              !inWindow(current) &&
              hasCurrentBackup(current)
                ? "delete"
                : undefined,
            );
          }
        } else {
          done = await run((current, watchedNow) =>
            (awake
              ? current.state === "running" &&
                !watchedNow.includes(current.thread_id as string)
              : current.state !== "running") && !inWindow(current)
              ? NEXT_ACTION[current.state as string]
              : undefined,
          );
        }
      } catch (error) {
        this.deps.log.error("eviction failed", { huskId: picked.id, error });
      }
      entry.chain = false;
      // After a done eviction, wait for the capacity report, unless it came.
      // A failed one blocks nothing; the next sweep starts the turns again.
      const reported = (this.reports.get(hostId) ?? 0) !== reportsBefore;
      if ((!done || reported) && this.evicting.get(hostId) === entry) {
        this.evicting.delete(hostId);
      }
    })();
  }

  /**
   * Pauses, stops, and deletes idle husks whose timers ran out. A thread
   * with an open stream counts as an interaction with a running husk, so an
   * open thread page keeps it running, also under the thread's lock just
   * before the pause. It does not wake a paused one.
   */
  async sweep(): Promise<void> {
    const watched = await this.watchedHusks();
    if (watched.length > 0) {
      await this.deps.db.query(
        `UPDATE husks SET last_interaction_at = $2
         WHERE thread_id = ANY($1::text[]) AND state = 'running'`,
        [watched, this.deps.now()],
      );
    }
    const husks = await this.deps.db.query(
      `SELECT h.*, ${huskArchivedAt("h.thread_id")} AS husk_archived_at,
         ${WAKE_HOLD} AS wake_hold
       FROM husks h JOIN threads t ON t.id = h.thread_id
       WHERE t.deleted_at IS NULL AND h.host_id IS NOT NULL
         AND h.state IN ('running', 'paused', 'stopped') AND ${IDLE}`,
    );
    const due = husks.filter(
      (husk) =>
        this.due(husk, watched) &&
        this.deps.hub.isConnected(husk.host_id as string),
    );
    await Promise.all(
      due.map((husk) =>
        this.act(husk.id as string, husk.thread_id as string, (current, w) =>
          this.due(current, w),
        ).catch((error) =>
          this.deps.log.error("husk sweep failed", { huskId: husk.id, error }),
        ),
      ),
    );
    for (const hostId of this.deps.hub.connectedHostIds()) {
      await this.reconcile(hostId).catch((error) =>
        this.deps.log.error("husk reconcile failed", { hostId, error }),
      );
    }
    // Retries the turns that wait for room, such as after a failed eviction.
    this.deps.onRoom();
  }

  /**
   * Brings each husk VM that the host reports as running or paused to the
   * state of its row (#1029), after the host registers and on each sweep:
   *
   * - A current husk whose row is paused, and whose VM runs, is paused. A
   *   current husk whose row is stopped is stopped.
   * - A husk whose row is failed or deleted, or that is replaced (not the
   *   current husk of its thread), and whose VM is more awake than its
   *   row, is deleted if it holds no work (`HUSK_HOLDS_WORK`), else
   *   stopped. A delete keeps the husk's backup. A stop of a failed or deleted husk does not change
   *   its row, so a person can restore it from the host or delete it.
   *
   * A husk with no row on this host, a creating, pending, or running row,
   * or a spawn that timed out (#902) is not touched. Each action runs
   * under the thread's lock, with no queued or running turn of the
   * thread (current husk) or of the husk (other husks), and writes one log
   * line with the husk ID only.
   */
  async reconcile(hostId: string): Promise<void> {
    for (const { huskId, state } of this.deps.hub.reportedHusks(hostId)) {
      if (state !== "running" && state !== "paused") continue;
      const row = await this.reconcileRow(huskId, hostId);
      if (!row || !reconcileAction(row, state)) continue;
      await this.deps.lock(row.thread_id as string, async () => {
        // Read the row and the host's report again under the lock: a wake,
        // a sweep, or a delete can have run first.
        const now = this.deps.hub
          .reportedHusks(hostId)
          .find((husk) => husk.huskId === huskId)?.state;
        const current = await this.reconcileRow(huskId, hostId);
        if (!current || !now || current.busy) return;
        const action = reconcileAction(current, now);
        if (action) await this.reconcileJob(huskId, hostId, current, action);
      });
    }
  }

  /** The row of a husk on the host, with what `reconcileAction` needs. */
  private reconcileRow(huskId: string, hostId: string) {
    return one(
      this.deps.db,
      `SELECT h.id, h.thread_id, h.state, h.spawn_timed_out_at,
         h.id IS DISTINCT FROM (${currentHuskId("h.thread_id")}) AS replaced,
         ${HUSK_HOLDS_WORK} AS has_work,
         CASE WHEN h.id IS DISTINCT FROM (${currentHuskId("h.thread_id")})
           THEN EXISTS (SELECT 1 FROM turns q WHERE q.husk_id = h.id
             AND q.status IN ('queued', 'running'))
           ELSE NOT ${IDLE} END AS busy
       FROM husks h WHERE h.id = $1 AND h.host_id = $2`,
      [huskId, hostId],
    );
  }

  /** Runs the reconcile action for a husk. Call it under the thread's lock. */
  private async reconcileJob(
    huskId: string,
    hostId: string,
    row: Row,
    action: LifecycleAction,
  ): Promise<void> {
    const dead = row.state === "failed" || row.state === "deleted";
    if (action === "stop" && dead) {
      // The row stays failed or deleted. The stop writes a backup on the
      // host, so the work stays there.
      const result = await runJob(
        this.deps.hub,
        this.jobTimeoutMs,
        hostId,
        `stop:${huskId}:${crypto.randomUUID()}`,
        { kind: "stop", huskId },
      );
      if (result === "timeout" || !result.ok) {
        this.deps.log.warn("reconcile did not stop a husk", { huskId });
        return;
      }
    } else if ((await this.run(huskId, hostId, action)) !== true) {
      return;
    }
    const what =
      action === "pause"
        ? "paused a husk whose row is paused"
        : action === "delete"
          ? "deleted a replaced, failed, or deleted husk that holds no work"
          : dead || row.replaced
            ? "stopped a replaced, failed, or deleted husk that holds work"
            : "stopped a husk whose row is stopped";
    this.deps.log.info(`reconcile ${what}`, { huskId });
    this.deps.onThreadChanged(row.thread_id as string);
  }

  /**
   * Runs sweep every `sweepIntervalMs` until close(). It skips a sweep while
   * the previous sweep runs, so a slow host does not get the same
   * lifecycle job again from each skipped sweep.
   */
  startSweeper(): void {
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (this.sweeping) return;
      this.sweeping = true;
      void this.sweep()
        .catch((error) => this.deps.log.error("husk sweep failed", { error }))
        .finally(() => {
          this.sweeping = false;
        });
    }, this.deps.settings.sweepIntervalMs);
  }

  /**
   * Pauses the thread's running husk now, as an archive does (#460), with
   * the sweeper's checks: never while a turn of any of the husk's threads is
   * queued or running. Returns true if the host paused it.
   */
  async pause(threadId: string): Promise<boolean> {
    const husk = await one(
      this.deps.db,
      `SELECT id, host_id FROM husks WHERE id = (${currentHuskId("$1")})
       AND state = 'running' AND host_id IS NOT NULL`,
      [threadId],
    );
    if (!husk || !this.deps.hub.isConnected(husk.host_id as string)) {
      return false;
    }
    return this.act(husk.id as string, threadId, (current) =>
      current.state === "running" ? "pause" : undefined,
    );
  }

  /**
   * True while a Delete husk of `deleteHusk` runs for the husk (#780). The
   * thread view then shows the husk as `deleting`.
   */
  isDeleting(huskId: string): boolean {
    return this.deleting.has(huskId);
  }

  /**
   * Deletes the thread's husk and keeps its backup, so the next message
   * restores the work in a new husk (#671): `POST
   * /api/threads/:id/delete-husk` and the MCP tool `delete_husk`. It checks
   * the request, starts the jobs in the background, and returns `started`
   * at once (#780). A second request while a delete runs gets `running` and
   * starts nothing more. A subthread shares its owner's husk (#613), so it
   * gets `husk-is-shared`. A thread with no husk, or with a deleted or
   * failed one, gets `no-husk` and nothing changes. A queued or running turn
   * of any of the husk's threads gives `turn-active`.
   *
   * The jobs run under the thread's lock, so a message sent during the
   * delete waits (queued) for it, and then starts a new husk that restores
   * the backup. A running or paused husk gets `stop`, which writes the
   * backup. A stopped husk wrote its backup at its stop, and its disk does
   * not change while it is stopped, so it gets no `wake` and `stop` (#780).
   * Then the husk gets `delete` with `keepBackup`. If a job fails, the husk
   * stays and the thread gets a `HUSK_DELETE_FAILED_KIND` notice.
   */
  async deleteHusk(threadId: string): Promise<DeleteHuskOutcome> {
    const thread = await one(
      this.deps.db,
      "SELECT husk_thread_id FROM threads WHERE id = $1",
      [threadId],
    );
    if (thread?.husk_thread_id) return "husk-is-shared";
    const husk = await one(
      this.deps.db,
      `SELECT h.*, ${IDLE} AS idle FROM husks h WHERE h.id = (${currentHuskId("$1")})`,
      [threadId],
    );
    // No await from here to the lock call, so two requests cannot both
    // start a delete. A pump that gets the lock first is checked again in
    // `deleteJobs`.
    if (!husk) return "no-husk";
    const huskId = husk.id as string;
    if (this.deleting.has(huskId)) return "running";
    if (!husk.idle) return "turn-active";
    const hostId = husk.host_id as string | null;
    const state = husk.state as string;
    if (!hostId || !["running", "paused", "stopped"].includes(state)) {
      return { error: `The husk is ${state}. Try again later.` };
    }
    if (!this.deps.hub.isConnected(hostId)) {
      return { error: "The husk's host is not connected. Try again later." };
    }
    const run = Symbol(huskId);
    this.deleting.set(huskId, run);
    // A person acts: the sweeper may try the husk again (#1052).
    this.failures.delete(huskId);
    void this.deps
      .lock(threadId, () => this.deleteJobs(threadId, huskId, hostId, run))
      .catch((error) =>
        this.deps.log.error("husk delete failed", { huskId, error }),
      )
      .finally(() => {
        this.endDelete(huskId, run);
        this.deps.onThreadChanged(threadId);
      });
    this.deps.onThreadChanged(threadId);
    return "started";
  }

  /**
   * The jobs of a Delete husk (#780). Call it under the thread's lock. A job
   * that fails adds a notice with the reason, and the husk stays.
   */
  private async deleteJobs(
    threadId: string,
    huskId: string,
    hostId: string,
    run: symbol,
  ): Promise<void> {
    // Read the husk again: an action that went before this one, such as a
    // sweep, may have changed it.
    const husk = await one(
      this.deps.db,
      `SELECT h.state, h.host_id, EXISTS (SELECT 1 FROM turns q
         JOIN threads qt ON qt.id = q.thread_id
         WHERE ${huskOwnerOf("qt")} = h.thread_id AND q.status = 'running') AS busy
       FROM husks h WHERE h.id = $1`,
      [huskId],
    );
    const state = husk?.state as string | undefined;
    // Gone already, as after a thread delete or a sweep: nothing to do.
    if (!husk || state === "deleted" || state === "failed") return;
    let error: string | undefined;
    if (husk.busy) {
      error =
        "A turn started in this husk before the delete. Wait for it to end, or cancel it, then delete the husk.";
    } else if (husk.host_id !== hostId) {
      error = "The husk moved to another host. Try again.";
    } else if (!["running", "paused", "stopped"].includes(state as string)) {
      error = `The husk is ${state}. Try again later.`;
    } else if (state !== "stopped") {
      const stopped = await this.run(huskId, hostId, "stop");
      if (stopped !== true) error = `The husk did not stop: ${stopped.error}`;
    }
    if (error === undefined) {
      const deleted = await this.run(huskId, hostId, "delete");
      if (deleted !== true) {
        error = `The husk did not delete: ${deleted.error}`;
      }
    }
    if (error === undefined) return;
    // End the delete before the notice is written (#932). A view reads the
    // notices, then the deleting state, so a view that has the notice then
    // shows the husk's own state, not "deleting". A publish that started
    // before this point can otherwise send the notice with "deleting".
    this.endDelete(huskId, run);
    await this.deps.db.query(
      "INSERT INTO thread_notices (thread_id, message, kind, created_at) VALUES ($1, $2, $3, $4)",
      [
        threadId,
        `The host did not delete the husk. ${error}`,
        HUSK_DELETE_FAILED_KIND,
        this.deps.now(),
      ],
    );
  }

  /**
   * Ends the Delete husk `run` of the husk. A new Delete husk that started
   * after an earlier end of `run` keeps its own entry.
   */
  private endDelete(huskId: string, run: symbol): void {
    if (this.deleting.get(huskId) === run) this.deleting.delete(huskId);
  }

  close(): void {
    clearInterval(this.timer);
  }

  /**
   * The owner threads of the husks that an open thread stream keeps awake:
   * a stream of the owner or of one of its subthreads (#613).
   */
  private async watchedHusks(): Promise<string[]> {
    const watched = this.deps.events.watched();
    if (watched.length === 0) return [];
    const rows = await this.deps.db.query<{ owner: string }>(
      `SELECT DISTINCT ${huskOwnerOf()} AS owner FROM threads
       WHERE id = ANY($1::text[])`,
      [watched],
    );
    return rows.map((row) => row.owner);
  }

  /**
   * The sweeper's action for a husk whose timer ran out, if any. `watched`
   * is the owners of the husks that an open stream keeps awake.
   */
  private due(husk: Row, watched: string[]): LifecycleAction | undefined {
    const s = this.deps.settings;
    const now = this.deps.now().getTime();
    const action = NEXT_ACTION[husk.state as string];
    if (!action) return undefined;
    if (action === "pause") {
      // An open stream keeps the husk running, whatever its interaction
      // time says. A stream-open touch can commit after the sweep's
      // refresh and move that time back (#326).
      if (watched.includes(husk.thread_id as string)) return undefined;
      return now - ms(husk.last_work_at) >= s.pauseAfterWorkMs &&
        now - ms(husk.last_interaction_at) >= s.pauseAfterInteractionMs
        ? action
        : undefined;
    }
    const { stopsAt, deletesAt } = idleDeadlines(husk, s);
    const at = action === "stop" ? stopsAt : deletesAt;
    return at !== null && now >= at ? action : undefined;
  }

  private evictionCutoff(): Date {
    return new Date(
      this.deps.now().getTime() - this.deps.settings.evictionWindowMs,
    );
  }

  /**
   * Under the thread's lock, reads the husk again and runs the action that
   * `choose` picks, if the thread still has no queued or running turn.
   * Returns true if the host did it.
   */
  private act(
    huskId: string,
    threadId: string,
    choose: (husk: Row, watched: string[]) => LifecycleAction | undefined,
  ): Promise<boolean> {
    return this.deps.lock(threadId, async () => {
      const husk = await one(
        this.deps.db,
        `SELECT h.*, ${huskArchivedAt("h.thread_id")} AS husk_archived_at,
           ${WAKE_HOLD} AS wake_hold
         FROM husks h WHERE h.id = $1 AND h.host_id IS NOT NULL AND ${IDLE}`,
        [huskId],
      );
      const action = husk && choose(husk, await this.watchedHusks());
      if (!husk || !action || this.givenUp(husk, action)) return false;
      const result = await this.run(huskId, husk.host_id as string, action);
      if (result === true) {
        this.failures.delete(huskId);
        return true;
      }
      if (action !== "pause") await this.failed(husk, action, result.error);
      return false;
    });
  }

  /** What in a husk row makes the sweeper try a failed action again (#1052). */
  private failureKey(husk: Row): string {
    return [
      husk.state,
      husk.host_id,
      ms(husk.last_work_at),
      ms(husk.last_interaction_at),
    ].join("|");
  }

  /**
   * True if the husk's `action` failed `LIFECYCLE_FAILURE_LIMIT` times in a
   * row, and its row did not change since then (#1052).
   */
  private givenUp(husk: Row, action: LifecycleAction): boolean {
    const entry = this.failures.get(husk.id as string);
    if (!entry) return false;
    if (entry.action !== action || entry.key !== this.failureKey(husk)) {
      this.failures.delete(husk.id as string);
      return false;
    }
    return entry.count >= LIFECYCLE_FAILURE_LIMIT;
  }

  /**
   * Counts a failed stop or delete of the sweeper or eviction (#1052). The
   * failure that reaches `LIFECYCLE_FAILURE_LIMIT` puts a notice on the
   * husk's thread.
   */
  private async failed(
    husk: Row,
    action: LifecycleAction,
    error: string,
  ): Promise<void> {
    const huskId = husk.id as string;
    const key = this.failureKey(husk);
    const entry = this.failures.get(huskId);
    const count =
      entry && entry.action === action && entry.key === key
        ? entry.count + 1
        : 1;
    this.failures.set(huskId, { action, key, count });
    if (count !== LIFECYCLE_FAILURE_LIMIT) return;
    this.deps.log.warn("the sweeper stops its tries of a husk", {
      huskId,
      action,
    });
    const what = action === "stop" ? "stop" : "delete";
    await this.deps.db.query(
      "INSERT INTO thread_notices (thread_id, message, created_at) VALUES ($1, $2, $3)",
      [husk.thread_id, `The husk did not ${what}: ${error}`, this.deps.now()],
    );
    this.deps.onThreadChanged(husk.thread_id as string);
  }

  /**
   * Sends one lifecycle job and records its result. Call it under the
   * thread's lock. Returns true if the host did it, or the error.
   */
  private async run(
    huskId: string,
    hostId: string,
    action: LifecycleAction,
  ): Promise<true | { error: string }> {
    // A lifecycle delete keeps the backup for the thread's next husk.
    const job: Job =
      action === "delete"
        ? { kind: "delete", huskId, keepBackup: true }
        : { kind: action, huskId };
    const result = await runJob(
      this.deps.hub,
      this.jobTimeoutMs,
      hostId,
      `${action}:${huskId}:${crypto.randomUUID()}`,
      job,
    );
    if (
      action === "delete" &&
      result !== "timeout" &&
      !result.ok &&
      result.error.code === "invalid-state"
    ) {
      return this.deleteUnbacked(huskId, hostId);
    }
    if (result === "timeout" || !result.ok) {
      const error = result === "timeout" ? "timeout" : result.error.message;
      this.deps.log.warn("husk lifecycle job failed", {
        huskId,
        action,
        error,
      });
      return { error };
    }
    if (result.output.kind === "stop" && result.output.backup) {
      await this.deps.db.query(
        "UPDATE husks SET backup_host_id = $2, backup_at = $3 WHERE id = $1",
        [huskId, hostId, this.deps.now()],
      );
    }
    await this.deps.huskState(hostId, {
      type: "husk.state",
      huskId,
      state: STATE_AFTER[action],
      at: this.deps.now().toISOString(),
    });
    return true;
  }

  /**
   * After the host refused a delete with `keepBackup` with `invalid-state`
   * (#1052): the husk stopped while its guest did not answer, so no backup
   * has its work. A husk that holds no work (`HUSK_HOLDS_WORK`) has nothing
   * to keep: it gets a delete without `keepBackup`. Any other husk stays,
   * stopped, with `NO_BACKUP_DELETE_REASON`, so a VM that holds work is
   * never removed without a backup.
   */
  private async deleteUnbacked(
    huskId: string,
    hostId: string,
  ): Promise<true | { error: string }> {
    const husk = await one(
      this.deps.db,
      `SELECT ${HUSK_HOLDS_WORK} AS has_work
       FROM husks h WHERE h.id = $1`,
      [huskId],
    );
    if (!husk || husk.has_work) {
      this.deps.log.warn("husk lifecycle job failed", {
        huskId,
        action: "delete",
        error: "no backup has the work of the husk",
      });
      return { error: NO_BACKUP_DELETE_REASON };
    }
    const result = await runJob(
      this.deps.hub,
      this.jobTimeoutMs,
      hostId,
      `delete:${huskId}:${crypto.randomUUID()}`,
      { kind: "delete", huskId },
    );
    if (result === "timeout" || !result.ok) {
      const error = result === "timeout" ? "timeout" : result.error.message;
      this.deps.log.warn("husk lifecycle job failed", {
        huskId,
        action: "delete",
        error,
      });
      return { error };
    }
    // The delete removed the husk's backup file, if it had one.
    await this.deps.db.query(
      "UPDATE husks SET backup_host_id = NULL WHERE id = $1",
      [huskId],
    );
    this.deps.log.info("deleted a husk with no backup that holds no work", {
      huskId,
    });
    await this.deps.huskState(hostId, {
      type: "husk.state",
      huskId,
      state: "deleted",
      at: this.deps.now().toISOString(),
    });
    return true;
  }
}
