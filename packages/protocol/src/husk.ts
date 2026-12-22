import type { z } from "zod";
import {
  HuskMcpResultSchema,
  HuskMcpSchema,
  TokenRequestSchema,
  TokenResponseSchema,
} from "./host-protocol.ts";

// The interfaces inside a husk between the host track and the agent track,
// as #25 proposed them
// (https://github.com/albany-raccoon-collective/holographic-donkey/issues/25#issuecomment-7574248226).

/**
 * The token relay's Unix socket in each husk. The host agent serves it; the
 * git credential helper and `apiKeyHelper` call it.
 */
export const RELAY_SOCKET_PATH = "/run/holographic-donkey/relay.sock";

/**
 * The agent runner's Unix socket in each husk. A systemd unit in the husk
 * image starts the runner; the host agent only connects. Each connection is
 * one `agent-events` channel, and its bytes go through unchanged in both
 * directions. When either side closes, the channel closes.
 */
export const AGENT_RUNNER_SOCKET_PATH =
  "/run/holographic-donkey/agent-runner.sock";

/**
 * The tmux socket name (`tmux -L`) of the shared terminal in each husk. The
 * `hd-terminal.service` unit owns this tmux server and runs it as `husk`. The
 * host agent attaches a `terminal` channel to it as `husk` (#77).
 */
export const TERMINAL_TMUX_SOCKET = "hd-terminal";

/** The one shared tmux session on `TERMINAL_TMUX_SOCKET` in each husk. */
export const TERMINAL_SESSION = "main";

/**
 * The husk's portal URL pattern (#162), from `portalUrl` in `env.response`.
 * The host agent writes it at each spawn and wake, before `hd-services
 * ensure`, and removes it when `portalUrl` is null. `hd-services` sets
 * `PUBLIC_URL` and the `publicURL` references from it with `portalUrlFor()`.
 */
export const PORTAL_URL_PATH = "/etc/holographic-donkey/portal-url";

/**
 * The husk's thread ID (#162), from `threadId` in `env.response`. The host
 * agent writes it at each spawn and wake, before `hd-services ensure`.
 * `hd-services` sets it as `AMP_THREAD_ID` for every service.
 */
export const THREAD_ID_PATH = "/etc/holographic-donkey/thread-id";

// The portal URL pattern rules live in env.ts, which host-protocol.ts
// imports. This module imports host-protocol.ts, so defining them here
// would make an import cycle.
export {
  PORTAL_URL_PORT,
  type PortalUrlPattern,
  PortalUrlPatternSchema,
  portalUrlFor,
} from "./env.ts";

/** Where the host agent clones the project's repo; Claude Code runs there. */
export const HUSK_REPO_PATH = "/workspace/repo";

/**
 * The relay's token endpoint, served as HTTP over `RELAY_SOCKET_PATH`. For
 * example: `curl -s --unix-socket /run/holographic-donkey/relay.sock -d
 * '{"kind":"turn"}' http://relay/token`.
 */
export const RELAY_TOKEN_ENDPOINT = { method: "POST", path: "/token" } as const;

/**
 * The body of `POST /token`: the `request` of `token.request`. The husk never
 * sends `huskId`; the host agent adds it, so a husk cannot ask for another
 * husk's tokens.
 */
export const RelayTokenRequestSchema = TokenRequestSchema.shape.request;
export type RelayTokenRequest = z.infer<typeof RelayTokenRequestSchema>;

/**
 * The body of every `POST /token` response: the `response` of
 * `token.response`, unchanged.
 */
export const RelayTokenResponseSchema = TokenResponseSchema.shape.response;
export type RelayTokenResponse = z.infer<typeof RelayTokenResponseSchema>;

/** The status of a `POST /token` or `POST /mcp` response whose body is not a valid request. */
export const RELAY_BAD_REQUEST_STATUS = 400;

/**
 * The status of a `POST /token` response for a valid request: 200 for a
 * token, 403 for `no-active-turn` and `repo-not-allowed`, and 503 for
 * `unavailable`. The host agent answers `unavailable` when it has no control
 * plane connection.
 */
export function relayTokenStatus(
  response: RelayTokenResponse,
): 200 | 403 | 503 {
  if (response.ok) return 200;
  return response.error.code === "unavailable" ? 503 : 403;
}

/**
 * The relay's MCP endpoint (#368), served as HTTP over `RELAY_SOCKET_PATH`
 * next to `POST /token`. The body is one JSON-RPC message, which the host
 * agent sends on unchanged in `husk.mcp`.
 */
export const RELAY_MCP_ENDPOINT = { method: "POST", path: "/mcp" } as const;

/**
 * The body of `POST /mcp`: one JSON-RPC request or notification, the
 * `message` of `husk.mcp`. A batch is not accepted. The husk never sends
 * `huskId` or `turnId`, and the schema refuses both; the host agent adds them
 * to `husk.mcp`, so a husk cannot act as another husk or as the sender of
 * another turn (#592).
 */
export const RelayMcpRequestSchema = HuskMcpSchema.shape.message;
export type RelayMcpRequest = z.infer<typeof RelayMcpRequestSchema>;

/**
 * The body of every `POST /mcp` response for a valid request: the `response`
 * of `husk.mcp.result`, unchanged.
 */
export const RelayMcpResponseSchema = HuskMcpResultSchema.shape.response;
export type RelayMcpResponse = z.infer<typeof RelayMcpResponseSchema>;

/**
 * The largest `POST /mcp` body, 1 MiB. The relay answers a larger body with
 * `RELAY_PAYLOAD_TOO_LARGE_STATUS` and does not send it on. A body that is
 * not one valid JSON-RPC message gets `RELAY_BAD_REQUEST_STATUS`.
 */
export const RELAY_MCP_MAX_BODY_BYTES = 1024 * 1024;

/** The status of a `POST /mcp` response whose body is over `RELAY_MCP_MAX_BODY_BYTES`. */
export const RELAY_PAYLOAD_TOO_LARGE_STATUS = 413;

/**
 * The status of a `POST /mcp` response for a valid request: 200 for an
 * answer or an accepted notification, also when the answer holds a tool
 * error or a JSON-RPC error; 403 for `no-active-turn`; and 503 for
 * `unavailable`. The host agent answers `unavailable` when it cannot reach the
 * control plane before its timeout. Until then, it keeps the call and sends it
 * again after a reconnect.
 */
export function relayMcpStatus(response: RelayMcpResponse): 200 | 403 | 503 {
  if (response.ok) return 200;
  return response.error.code === "unavailable" ? 503 : 403;
}
