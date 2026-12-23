import { z } from "zod";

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
