import {
  AUTO_UPDATE_STALE_MS,
  type AutoUpdateAlert,
  type AutoUpdateInfo,
  type HostAutoUpdateReport,
  HostAutoUpdateReportSchema,
  type HostInfo,
} from "@holographic-donkey/protocol";
import { z } from "zod";
import type { Db } from "./db.ts";
import type { Logger } from "./log.ts";

/** The path and method of the auto-update report of a host (#702). */
export const HOST_AUTO_UPDATE_ENDPOINT = {
  method: "PUT",
  path: "/hosts/auto-update",
} as const;

/** The largest body of `PUT /hosts/auto-update`, in bytes (#702). */
export const HOST_AUTO_UPDATE_MAX_BODY_BYTES = 8 * 1024;

/**
 * The body of a request as text, or null when it has more than `max` bytes.
 * It refuses a large `Content-Length` before it reads, and stops reading a
 * body without a length at the limit.
 */
export async function limitedText(
  req: Request,
  max: number,
): Promise<string | null> {
  const length = req.headers.get("content-length");
  if (length !== null && !(Number(length) <= max)) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * The last auto-update report of each host (#702, option A and 2a of #691).
 * The host ID comes from the host token, never from the report.
 */
export class HostAutoUpdates {
  constructor(private readonly deps: { db: Db; now: () => Date }) {}

  /** Replaces the report of `hostId` with `report`. */
  async put(hostId: string, report: HostAutoUpdateReport): Promise<void> {
    await this.deps.db.query(
      `INSERT INTO host_auto_updates (host_id, report, received_at)
       VALUES ($1, $2::text::jsonb, $3)
       ON CONFLICT (host_id) DO UPDATE
         SET report = excluded.report, received_at = excluded.received_at`,
      [hostId, JSON.stringify(report), this.deps.now().toISOString()],
    );
  }
}

/**
 * `HostInfo.autoUpdate` from the `report` and `received_at` columns of the
 * `host_auto_updates` row of `hostId`, or null for no row. It never throws: a
 * row that does not parse gives null and one warning with the host ID only.
 */
export function autoUpdateInfo(
  hostId: string,
  report: unknown,
  receivedAt: unknown,
  log: Pick<Logger, "warn">,
): NonNullable<HostInfo["autoUpdate"]> | null {
  if (report == null && receivedAt == null) return null;
  try {
    const parsed = HostAutoUpdateReportSchema.safeParse(
      typeof report === "string" ? JSON.parse(report) : report,
    );
    const at = new Date(receivedAt as string | Date);
    if (parsed.success && !Number.isNaN(at.getTime())) {
      return { report: parsed.data, receivedAt: at.toISOString() };
    }
  } catch {
    // Not JSON: the same as a report that does not parse.
  }
  log.warn("stored auto-update report does not parse", { hostId });
  return null;
}

// The status file that deploy/auto-update.sh writes (#67). It is `z.object`,
// not the strict `AutoUpdateInfoSchema`, so a field that a newer script adds
// does not make the state unknown. The parse drops such a field.
const AUTO_UPDATE_STATUS = z.object({
  on: z.boolean(),
  lastCheck: z.iso.datetime().nullable(),
  lastResult: z.string().nullable(),
  failed: z
    .object({ at: z.iso.datetime().nullable(), reason: z.string() })
    .nullable(),
});

/**
 * The auto-update status that hd-setup on the machine pushes to `path` after
 * each auto-update command (#67). A missing or bad file is an unknown state,
 * null, not an error.
 */
export async function readAutoUpdateStatus(
  path: string | undefined,
): Promise<AutoUpdateInfo | null> {
  if (!path) return null;
  try {
    const parsed = AUTO_UPDATE_STATUS.safeParse(await Bun.file(path).json());
    if (parsed.success) return parsed.data;
  } catch {
    // Missing, unreadable, or not JSON.
  }
  return null;
}

/**
 * The auto-update alert of `GET /api/session` for an admin (#770), from the
 * status of the control plane and the stored reports of the hosts. A stored
 * report that does not parse does not count as a failure: `GET
 * /api/admin/hosts` logs it.
 */
export async function autoUpdateAlert(deps: {
  db: Db;
  now: () => Date;
  statusFile: string | undefined;
}): Promise<AutoUpdateAlert> {
  const status = await readAutoUpdateStatus(deps.statusFile);
  const rows = await deps.db.query<{ host_id: string; report: unknown }>(
    "SELECT host_id, report FROM host_auto_updates ORDER BY host_id",
  );
  const failedHostIds = rows
    .filter((row) => {
      try {
        const parsed = HostAutoUpdateReportSchema.safeParse(
          typeof row.report === "string" ? JSON.parse(row.report) : row.report,
        );
        return parsed.success && parsed.data.failed !== null;
      } catch {
        return false;
      }
    })
    .map((row) => row.host_id);
  const on = status?.on ?? false;
  const lastCheck = status?.lastCheck ? Date.parse(status.lastCheck) : null;
  return {
    on,
    failed: status?.failed != null,
    stale:
      on &&
      (lastCheck === null ||
        deps.now().getTime() - lastCheck > AUTO_UPDATE_STALE_MS),
    failedHostIds,
  };
}
