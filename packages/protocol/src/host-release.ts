import { z } from "zod";
import { TimestampSchema } from "./projects.ts";

// The response of `GET /hosts/release` (#672, decision 1B and 2A of #70).
// A host's auto-update reads it to learn the control plane's commit and its
// idle state. It is an HTTP route, not a WebSocket message, so a host that
// the control plane refuses for its protocol version can still read it.

/** The method and path of the route on the husk listener. */
export const HOST_RELEASE_ENDPOINT = {
  method: "GET",
  path: "/hosts/release",
} as const;

/**
 * The body of a 200 answer to `GET /hosts/release` on the husk listener.
 *
 * - Auth: `Authorization: Bearer <host token>`, the token of
 *   `/hosts/connect`. The answer is only about the calling host.
 * - The shape is outside `PROTOCOL_VERSION`: a change to it never changes
 *   the version, and a change to the version never changes it.
 * - The rule for changes: only add optional fields. Never rename, remove, or
 *   narrow a field. The object is not strict, so an older reader ignores a
 *   field that comes later.
 */
export const HostReleaseSchema = z.object({
  /**
   * The control plane's published commit: a full lowercase 40-hex SHA, or
   * null when the control plane publishes no release.
   */
  commit: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable(),
  /** The count of turns with status `running` on husks of the calling host. */
  runningTurns: z.int().min(0),
  /**
   * `accepted`: the host has a registered connection now.
   * `refused-protocol`: the host has no registered connection now, and this
   * server process recorded an `incompatible-protocol` rejection of this
   * host after its last accepted connection.
   * `none`: neither.
   */
  registration: z.enum(["accepted", "refused-protocol", "none"]),
});
export type HostRelease = z.infer<typeof HostReleaseSchema>;

/** The longest `lastResult` and `failed.reason` of a report, in characters. */
export const AUTO_UPDATE_REPORT_TEXT_MAX = 1000;

/**
 * The body of `PUT /hosts/auto-update` on the husk listener (#701, option A
 * of #691): the auto-update status that the timer of a second machine sends
 * after each check. The fields are those of `AutoUpdateInfoSchema`, plus
 * `deployedCommit`.
 *
 * - Auth: `Authorization: Bearer <host token>`, as for `GET /hosts/release`.
 * - The shape is outside `PROTOCOL_VERSION`, as `HostReleaseSchema` is.
 * - The object is strict, so the server refuses a key that it does not know.
 *   A field that comes later needs a change of this schema and of the server
 *   in one pull request.
 */
export const HostAutoUpdateReportSchema = z.strictObject({
  on: z.boolean(),
  lastCheck: TimestampSchema.nullable(),
  lastResult: z.string().max(AUTO_UPDATE_REPORT_TEXT_MAX).nullable(),
  /** The last failed auto-update, until a successful update or `on`. */
  failed: z
    .strictObject({
      at: TimestampSchema.nullable(),
      reason: z.string().max(AUTO_UPDATE_REPORT_TEXT_MAX),
    })
    .nullable(),
  /**
   * The commit that `hd-host` runs on the machine: a full lowercase 40-hex
   * SHA, or null when the timer does not know it.
   */
  deployedCommit: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable(),
});
export type HostAutoUpdateReport = z.infer<typeof HostAutoUpdateReportSchema>;
