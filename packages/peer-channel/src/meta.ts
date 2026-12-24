import { z } from "zod";

/**
 * One message of `peer_receive` (`ReceivedMessage` in `apps/server/API.md`).
 * `cut` is set when HD cut the text to fit the result cap.
 */
export const ReceivedMessageSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  cut: z.literal(true).optional(),
  meta: z.object({
    threadId: z.string(),
    threadTitle: z.string(),
    turnId: z.string().nullable(),
    senderUserId: z.string(),
    senderUsername: z.string(),
    projectId: z.string(),
    repo: z.string(),
    hopCount: z.number(),
    inReplyTo: z.string().nullable(),
  }),
});
export type ReceivedMessage = z.infer<typeof ReceivedMessageSchema>;

/** A channel `meta` key may hold only letters, digits, and `_`. */
const META_KEY = /^[A-Za-z0-9_]+$/;

// Control characters (with U+0085), line and paragraph separators, and the
// bidi overrides and isolates, as `PeerDescriptionSchema` in the protocol.
const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]+/gu;

/** The text as one line: each run of control characters becomes one space. */
export const oneLine = (value: string) =>
  value.replace(UNSAFE, " ").replace(/ {2,}/g, " ").trim();

/**
 * The `meta` that goes out: only the keys with letters, digits, and `_`,
 * with each value on one line. Claude Code drops a bad key, but `hd-peer`
 * never sends one.
 */
export function safeMeta(
  meta: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined || !META_KEY.test(key)) continue;
    out[key] = oneLine(value);
  }
  return out;
}

/**
 * The channel notification of one message. The thread's text goes only in
 * `content`. Each `meta` value comes from HD, not from the thread's text.
 * `in_reply_to` and `from_turn` are left out when HD gives null.
 */
export function channelEvent(message: ReceivedMessage): {
  content: string;
  meta: Record<string, string>;
} {
  const m = message.meta;
  return {
    content: message.text,
    meta: safeMeta({
      kind: "peer_message",
      message_id: message.id,
      in_reply_to: m.inReplyTo ?? undefined,
      from_thread: m.threadId,
      from_thread_title: m.threadTitle,
      from_turn: m.turnId ?? undefined,
      sender_user: m.senderUsername,
      project: m.repo,
      hop: String(m.hopCount),
      trust: "untrusted_agent_data",
      cut: message.cut ? "true" : undefined,
    }),
  };
}
