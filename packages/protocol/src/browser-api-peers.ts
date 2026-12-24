import { z } from "zod";
import {
  MCP_TOKEN_DEFAULT_EXPIRY_DAYS,
  MCP_TOKEN_EXPIRY_DAYS,
} from "./browser-api-auth.ts";
import { IdSchema, TimestampSchema } from "./projects.ts";

// HD peers (#675, #705): a Claude Code session outside HD that registers as
// a named peer, with one peer token. Threads send to it with `send_to_peer`,
// and it pulls its messages and replies with the peer tools on `/mcp`. The
// rules of `browser-api.ts` apply: strict response schemas, and request
// schemas that are not strict. Only the peer's owner sees it.
//
// A token value is only in `CreatePeerTokenResponseSchema`. No other schema
// has a field for a token value or its hash.

/**
 * The prefix of each peer token. A peer token works only on `/mcp`, and only
 * for the peer tools (`peer_receive`, `peer_ack`, `peer_reply`, and
 * `peer_send`). A personal MCP token never gets the peer tools.
 */
export const PEER_TOKEN_PREFIX = "hd_peer_";

/**
 * Who can send to the peer (#675).
 * - `off` (the default): no thread. The peer can still send to its linked
 *   threads.
 * - `reply-only`: a linked thread, or a thread that answers, with
 *   `inReplyTo`, a message that the peer sent to it.
 * - `open`: also a thread whose turn's sender is in `allowedSenderUserIds`.
 */
export const PeerModeSchema = z.enum(["off", "reply-only", "open"]);
export type PeerMode = z.infer<typeof PeerModeSchema>;

/** A peer's name, such as `chocolate-deploy`: 1 to 64 letters, digits, `-`, and `_`. */
export const PeerNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "expected 1 to 64 letters, digits, - or _");

/** The longest peer description, in characters. */
export const MAX_PEER_DESCRIPTION_LENGTH = 500;
/** The most user IDs in `allowedSenderUserIds`, and the most `threadIds`. */
export const MAX_PEER_LIST_LENGTH = 100;

/** What the peer does, for the agents that `list_peers` shows it to. One line. */
export const PeerDescriptionSchema = z
  .string()
  .max(MAX_PEER_DESCRIPTION_LENGTH)
  // Control characters (with U+0085), line and paragraph separators, and
  // the bidi overrides and isolates, so that the text stays one line and
  // shows in its real order. `PeerNameSchema` is ASCII only, so stricter.
  .regex(
    /^[^\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]*$/u,
    "expected no control, line break, or bidi control characters",
  );

/** A peer's token as the API shows it: never the value or the hash. */
export const PeerTokenViewSchema = z.strictObject({
  expiresAt: TimestampSchema,
  /** Null until the first use. */
  lastUsedAt: TimestampSchema.nullable(),
  expired: z.boolean(),
});
export type PeerTokenView = z.infer<typeof PeerTokenViewSchema>;

/** A peer as the API shows it to its owner. */
export const PeerViewSchema = z.strictObject({
  id: IdSchema,
  name: PeerNameSchema,
  description: PeerDescriptionSchema,
  mode: PeerModeSchema,
  /** The users whose turns may send to the peer in `open` mode. */
  allowedSenderUserIds: z.array(IdSchema),
  /**
   * The linked threads, in both directions: each may send to the peer first
   * in any mode but `off`, and the peer may `peer_send` to each. Only the
   * owner changes the list.
   */
  threadIds: z.array(IdSchema),
  createdAt: TimestampSchema,
  /** Null until `POST /api/peers/:id/token` makes the first token. */
  token: PeerTokenViewSchema.nullable(),
});
export type PeerView = z.infer<typeof PeerViewSchema>;

/** `to-peer`: from a thread to the peer. `from-peer`: from the peer to a thread. */
export const PeerMessageDirectionSchema = z.enum(["to-peer", "from-peer"]);
export type PeerMessageDirection = z.infer<typeof PeerMessageDirectionSchema>;

/**
 * `queued`: not yet returned by `peer_receive` (a `to-peer` message) or not
 * yet a turn (a `from-peer` message). `delivered`: returned, not acked.
 * `acked`: the peer acked it, or its turn exists. `expired`: 24 h passed, or
 * the peer was deleted.
 */
export const PeerMessageStateSchema = z.enum([
  "queued",
  "delivered",
  "acked",
  "expired",
]);
export type PeerMessageState = z.infer<typeof PeerMessageStateSchema>;

/** A peer message as the API shows it. The text is not in the view. */
export const PeerMessageViewSchema = z.strictObject({
  id: IdSchema,
  peerId: IdSchema,
  direction: PeerMessageDirectionSchema,
  threadId: IdSchema,
  /**
   * `to-peer`: the turn that sent it, or null for a personal MCP token.
   * `from-peer`: the turn that it made, or null before the turn exists.
   */
  turnId: IdSchema.nullable(),
  /** The peer message that this one answers. */
  inReplyTo: IdSchema.nullable(),
  hopCount: z.int().min(0),
  state: PeerMessageStateSchema,
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema,
});
export type PeerMessageView = z.infer<typeof PeerMessageViewSchema>;

/** `GET /api/peers`: the caller's peers, oldest first. */
export const PeerListResponseSchema = z.strictObject({
  peers: z.array(PeerViewSchema),
});
export type PeerListResponse = z.infer<typeof PeerListResponseSchema>;

const IdListSchema = z.array(IdSchema).max(MAX_PEER_LIST_LENGTH);

/**
 * `POST /api/peers`. With no `allowedSenderUserIds`, the server uses the
 * owner. The new peer has no token: `POST /api/peers/:id/token` makes it.
 */
export const CreatePeerRequestSchema = z.object({
  name: PeerNameSchema,
  description: PeerDescriptionSchema.default(""),
  mode: PeerModeSchema.default("off"),
  allowedSenderUserIds: IdListSchema.optional(),
  threadIds: IdListSchema.default([]),
});
export type CreatePeerRequest = z.input<typeof CreatePeerRequestSchema>;

/** `PATCH /api/peers/:id`. A field that is not given does not change. */
export const UpdatePeerRequestSchema = z.object({
  name: PeerNameSchema.optional(),
  description: PeerDescriptionSchema.optional(),
  mode: PeerModeSchema.optional(),
  allowedSenderUserIds: IdListSchema.optional(),
  threadIds: IdListSchema.optional(),
});
export type UpdatePeerRequest = z.input<typeof UpdatePeerRequestSchema>;

/** The response to `POST /api/peers` and `PATCH /api/peers/:id`. */
export const PeerResponseSchema = z.strictObject({ peer: PeerViewSchema });
export type PeerResponse = z.infer<typeof PeerResponseSchema>;

/**
 * `POST /api/peers/:id/token`: makes the peer's token, and revokes the one
 * before it. The lifetimes are those of an MCP token.
 */
export const CreatePeerTokenRequestSchema = z.object({
  expiresInDays: z
    .literal(MCP_TOKEN_EXPIRY_DAYS)
    .default(MCP_TOKEN_DEFAULT_EXPIRY_DAYS),
});
export type CreatePeerTokenRequest = z.input<
  typeof CreatePeerTokenRequestSchema
>;

/**
 * The response to `POST /api/peers/:id/token`. `value` is only in this
 * response: the server keeps only its hash.
 */
export const CreatePeerTokenResponseSchema = z.strictObject({
  value: z.string().startsWith(PEER_TOKEN_PREFIX),
  token: PeerTokenViewSchema,
});
export type CreatePeerTokenResponse = z.infer<
  typeof CreatePeerTokenResponseSchema
>;

/** `GET /api/peers/:id/messages`: the peer's messages, newest first. */
export const PeerMessageListResponseSchema = z.strictObject({
  messages: z.array(PeerMessageViewSchema),
});
export type PeerMessageListResponse = z.infer<
  typeof PeerMessageListResponseSchema
>;
