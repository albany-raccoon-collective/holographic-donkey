import { z } from "zod";
import {
  HuskMcpResultSchema,
  HuskMcpSchema,
  HuskWakeResultSchema,
  HuskWakeSchema,
  huskMcpServer,
  McpServerNameSchema,
  RelayGithubTokenBodySchema,
  RelayTurnTokenBodySchema,
  TokenResponseSchema,
} from "./host-protocol.ts";
import {
  type JsonRpcCall,
  JsonRpcNotificationSchema,
  JsonRpcRequestSchema,
} from "./json-rpc.ts";
import { IdSchema } from "./projects.ts";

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
 * The body of `POST /token`: the `request` of `token.request` without
 * `turnId`. The husk never sends `huskId`; the host agent adds it, so a husk
 * cannot ask for another husk's tokens. The husk names its turn only in the
 * header `RELAY_TURN_ID_HEADER`, and the schema refuses `turnId` in the body.
 */
export const RelayTokenRequestSchema = z.discriminatedUnion("kind", [
  RelayTurnTokenBodySchema,
  RelayGithubTokenBodySchema,
]);
export type RelayTokenRequest = z.infer<typeof RelayTokenRequestSchema>;

/**
 * The body of every `POST /token` response: the `response` of
 * `token.response`, unchanged.
 */
export const RelayTokenResponseSchema = TokenResponseSchema.shape.response;
export type RelayTokenResponse = z.infer<typeof RelayTokenResponseSchema>;

/**
 * The request header in which a husk names the turn of a `POST /token` or
 * `POST /mcp` call (#616), such as `x-hd-turn-id: turn-1`. It is optional, and
 * an older husk does not send it. A request may have it at most once, and its
 * value must be an `Id`. The host agent copies the value into `turnId` of
 * `token.request` or `husk.mcp`, and sends `turnIdFrom: "husk"` in
 * `husk.mcp`. The control plane checks that the named turn runs in that husk.
 * Read it with `parseRelayTurnIdHeader`.
 */
export const RELAY_TURN_ID_HEADER = "x-hd-turn-id";

export type RelayTurnIdHeader =
  | { ok: true; turnId: string | null }
  | { ok: false; message: string };

/**
 * Reads `RELAY_TURN_ID_HEADER` from every value of the header that the request
 * had, each one separate, such as Node's `req.headersDistinct["x-hd-turn-id"]`
 * (`undefined` or `[]` when the request had none). Do not pass values that an
 * HTTP library joined with commas, because an `Id` can hold a comma. A request
 * with the header two or more times, or with a value that is not an `Id`, is
 * not valid, and the relay answers it with `RELAY_BAD_REQUEST_STATUS`.
 */
export function parseRelayTurnIdHeader(
  values: readonly string[] | undefined,
): RelayTurnIdHeader {
  if (values === undefined || values.length === 0) {
    return { ok: true, turnId: null };
  }
  if (values.length > 1) {
    return {
      ok: false,
      message: `The request has the ${RELAY_TURN_ID_HEADER} header more than once.`,
    };
  }
  const checked = IdSchema.safeParse(values[0]);
  if (!checked.success) {
    return {
      ok: false,
      message: `The ${RELAY_TURN_ID_HEADER} header is not a valid ID.`,
    };
  }
  return { ok: true, turnId: checked.data };
}

/** The status of a `POST /token` or `POST /mcp` response whose body or `RELAY_TURN_ID_HEADER` is not valid. */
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
 * `message` of `husk.mcp`. A batch is not accepted. The body has no `huskId`
 * or `turnId`, and the schema refuses both. The host agent adds `huskId` to
 * `husk.mcp`, so a husk cannot act as another husk. The husk names its turn
 * only in the header `RELAY_TURN_ID_HEADER` (#616); else the host agent adds
 * the turn it knows (#592).
 */
export const RelayMcpRequestSchema = HuskMcpSchema.shape.message;
export type RelayMcpRequest = z.infer<typeof RelayMcpRequestSchema>;

/**
 * The body of `POST /mcp` with a server name (#493): one JSON-RPC request or
 * notification, with an optional top-level `server`, the `McpServerName` of
 * `husk.mcp`. Absent means `hd`. An unknown `server` fails schema parsing.
 * Read it with `splitRelayMcpBody()`. The body has no `huskId` or `turnId`,
 * as in `RelayMcpRequestSchema`.
 *
 * A host agent that reads the body with this schema must send `server` in
 * `husk.mcp` and only the JSON-RPC message in `message`, because
 * `HuskMcpSchema` refuses a `message` with `server`. A host agent that does
 * not split the body keeps `RelayMcpRequestSchema`, which refuses `server`.
 */
export const RelayMcpBodySchema = z.union([
  JsonRpcRequestSchema.extend({ server: McpServerNameSchema.optional() }),
  JsonRpcNotificationSchema.extend({ server: McpServerNameSchema.optional() }),
]);
export type RelayMcpBody = z.infer<typeof RelayMcpBodySchema>;

/**
 * Splits a `RelayMcpBodySchema` body into the `server` of `husk.mcp` (`hd`
 * when the body has none) and its `message`, the JSON-RPC message without
 * `server`.
 */
export function splitRelayMcpBody(body: RelayMcpBody): {
  server: z.infer<typeof McpServerNameSchema>;
  message: JsonRpcCall;
} {
  const { server, ...message } = body;
  return { server: huskMcpServer({ server }), message };
}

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

/**
 * The relay's wake endpoint (#771, W6), served as HTTP over
 * `RELAY_SOCKET_PATH` next to `POST /mcp`. `hd-wake` calls it. It needs no
 * token and no running turn: the host agent sends the body on in
 * `husk.wake`, with the husk's identity.
 */
export const RELAY_WAKE_ENDPOINT = { method: "POST", path: "/wake" } as const;

/** The path of the `hd-wake` command in each husk, next to `hd-services` and `hd-mcp`. */
export const HD_WAKE_PATH = "/usr/local/bin/hd-wake";

/**
 * The body of `POST /wake`: `hd-wake "<text>"`, and `threadId` for
 * `hd-wake --thread <id>`. The body has no `huskId` or `wakeId`, and the
 * schema refuses both: the host agent adds them. A body that is not valid
 * gets `RELAY_BAD_REQUEST_STATUS`, and a body over
 * `RELAY_WAKE_MAX_BODY_BYTES` gets `RELAY_PAYLOAD_TOO_LARGE_STATUS`.
 */
export const RelayWakeRequestSchema = z.strictObject({
  text: HuskWakeSchema.shape.text,
  threadId: IdSchema.optional(),
});
export type RelayWakeRequest = z.infer<typeof RelayWakeRequestSchema>;

/**
 * The body of every `POST /wake` response for a valid request: the
 * `response` of `husk.wake.result`, unchanged.
 */
export const RelayWakeResponseSchema = HuskWakeResultSchema.shape.response;
export type RelayWakeResponse = z.infer<typeof RelayWakeResponseSchema>;

/** The largest `POST /wake` body, 1 MiB. */
export const RELAY_WAKE_MAX_BODY_BYTES = 1024 * 1024;

/** The status of a `POST /wake` response whose `code` is `rate-limited`. */
export const RELAY_TOO_MANY_REQUESTS_STATUS = 429;

/**
 * The status of a `POST /wake` response for a valid request: 200 for a
 * queued wake, 403 for `not-allowed` and `dropped`, 429 for `rate-limited`,
 * and 503 for `unavailable`.
 */
export function relayWakeStatus(
  response: RelayWakeResponse,
): 200 | 403 | 429 | 503 {
  if (response.ok) return 200;
  switch (response.error.code) {
    case "rate-limited":
      return RELAY_TOO_MANY_REQUESTS_STATUS;
    case "unavailable":
      return 503;
    default:
      return 403;
  }
}
