import {
  type HostRelease,
  HostReleaseSchema,
} from "@holographic-donkey/protocol";
import { type Db, one } from "./db.ts";
import type { HostHub } from "./hub.ts";
import type { Logger } from "./log.ts";

/** The time between two warnings about a bad release file. */
export const RELEASE_WARN_INTERVAL_MS = 60_000;

/**
 * `GET /hosts/release` (#673, decision 1B and 2A of #70): the control
 * plane's published commit and the idle state of the calling host. The
 * caller has a host token already; `hostId` comes from it.
 */
export class HostReleases {
  private lastWarnAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly deps: {
      db: Db;
      hub: HostHub;
      log: Logger;
      now: () => number;
      file?: string;
    },
  ) {}

  async forHost(hostId: string): Promise<HostRelease> {
    const row = await one<{ count: number }>(
      this.deps.db,
      `SELECT count(*)::int AS count
         FROM turns t JOIN husks h ON h.id = t.husk_id
        WHERE t.status = 'running' AND h.host_id = $1`,
      [hostId],
    );
    return HostReleaseSchema.parse({
      commit: await this.commit(),
      runningTurns: row?.count ?? 0,
      registration: this.deps.hub.registration(hostId),
    });
  }

  /** The commit in the release file, read on each call, or null. */
  private async commit(): Promise<string | null> {
    const file = this.deps.file;
    let problem: string;
    if (!file) {
      problem = "no release file is set";
    } else {
      try {
        const parsed = HostReleaseSchema.shape.commit.safeParse(
          ((await Bun.file(file).json()) as { commit?: unknown } | null)
            ?.commit,
        );
        if (parsed.success && parsed.data !== null) return parsed.data;
        problem = "the release file has no valid commit";
      } catch {
        problem = "the release file is missing or is not JSON";
      }
    }
    const now = this.deps.now();
    if (now - this.lastWarnAt >= RELEASE_WARN_INTERVAL_MS) {
      this.lastWarnAt = now;
      this.deps.log.warn("no release to publish", { problem });
    }
    return null;
  }
}

/** The `thread_notices.kind` of an update that a running turn rode through (#880). */
export const HD_UPDATED_KIND = "hd-updated";

/** The text of an `HD_UPDATED_KIND` notice. */
export const hdUpdatedNotice = (at: Date, commit: string): string =>
  `HD updated at ${at.toISOString().replace(/\.\d{3}Z$/, "Z")} (${commit.slice(0, 12)}).`;

/**
 * Reads the commit and the time of the release file. Null if the file is
 * not set, is missing, is not JSON, or has no valid commit. A missing or
 * bad `at` gives a null time.
 */
async function readRelease(
  file: string | undefined,
): Promise<{ commit: string; at: Date | null } | null> {
  if (!file) return null;
  let body: { commit?: unknown; at?: unknown } | null;
  try {
    body = (await Bun.file(file).json()) as typeof body;
  } catch {
    return null;
  }
  const commit = HostReleaseSchema.shape.commit.safeParse(body?.commit);
  if (!commit.success || commit.data === null) return null;
  const at =
    typeof body?.at === "string" && !Number.isNaN(Date.parse(body.at))
      ? new Date(body.at)
      : null;
  return { commit: commit.data, at };
}

/**
 * At the server's start (#880): compares the commit of the release file with
 * the commit that the last start stored. If both are known and differ, an
 * update occurred, and each thread with a running turn gets one
 * `HD_UPDATED_KIND` notice. The server keeps a running turn at its start
 * (#305, #763), so these are the turns that rode through the update. Then
 * the new commit is stored. A missing or bad release file changes nothing.
 * Returns the IDs of the threads that got a notice.
 */
export async function noticeUpdate(deps: {
  db: Db;
  now: () => Date;
  file?: string;
}): Promise<string[]> {
  const release = await readRelease(deps.file);
  if (!release) return [];
  return deps.db.transaction(async (tx) => {
    const row = await one<{ release_commit: string | null }>(
      tx,
      "SELECT release_commit FROM install_settings FOR UPDATE",
    );
    if (!row) return [];
    if (row.release_commit === release.commit) return [];
    await tx.query("UPDATE install_settings SET release_commit = $1", [
      release.commit,
    ]);
    if (row.release_commit === null) return [];
    const at = deps.now();
    const threads = await tx.query<{ thread_id: string }>(
      `SELECT DISTINCT thread_id FROM turns WHERE status = 'running'
        ORDER BY thread_id`,
    );
    const message = hdUpdatedNotice(release.at ?? at, release.commit);
    for (const { thread_id } of threads) {
      await tx.query(
        "INSERT INTO thread_notices (thread_id, message, kind, created_at) VALUES ($1, $2, $3, $4)",
        [thread_id, message, HD_UPDATED_KIND, at],
      );
    }
    return threads.map((t) => t.thread_id);
  });
}
