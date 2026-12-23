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
