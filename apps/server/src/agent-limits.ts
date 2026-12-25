import type { AgentLimits } from "./config.ts";
import { type Db, one } from "./db.ts";
import { HttpError } from "./http.ts";
import { currentHuskId } from "./husks.ts";

// The limits on husk calls (#371, #367 D3 Q2). Each is a server setting
// (config.ts). A call over a limit gets a tool error with the limit's code,
// and nothing is started or sent. None of them restricts which threads can
// message each other.

/** The thread and turn of the husk call, and the turn's sender. */
export interface AgentSend {
  threadId: string;
  turnId: string;
  senderUserId: string;
}

/**
 * Checks the limits for one start or send of a husk call, in the
 * transaction that inserts the message, and returns the hop count of the
 * new message. It locks the sender's row first, so two calls of one sender
 * check one at a time, and each sees the other's committed message. Every
 * caller locks a thread row before this, never after: `send` locks the
 * target thread (`FOR UPDATE`), `start` locks the parent thread (`FOR KEY
 * SHARE`), and the GitHub messages lock their thread, so the order is
 * always thread row, then sender row. A message whose turn ID exists already is a retry: it
 * gets no check, and makes nothing. A `peer` send (#706) is a `to-peer`
 * message: its caller locks the sending thread row (`FOR KEY SHARE`), then
 * the peer row (`FOR UPDATE`), and finds its retries itself. A peer message
 * to a thread (`deliver` in peers.ts) locks the thread row, then the peer
 * row. So the order is always thread row, then peer row, then sender row
 * (#724). The `to-peer` messages of a turn count against
 * `messagesPerTurn` with its other messages.
 */
export async function checkAgentSend(
  tx: Db,
  limits: AgentLimits,
  from: AgentSend,
  messageTurnId: string,
  kind: "start" | "send" | "peer",
): Promise<number> {
  await tx.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [
    from.senderUserId,
  ]);
  const source = await one<{ hop_count: number }>(
    tx,
    "SELECT hop_count FROM messages WHERE turn_id = $1",
    [from.turnId],
  );
  const hop = (source?.hop_count ?? 0) + 1;
  if (kind !== "peer") {
    const retry = await tx.query("SELECT 1 FROM messages WHERE turn_id = $1", [
      messageTurnId,
    ]);
    if (retry.length > 0) return hop;
  }
  if (hop > limits.maxHopCount) {
    throw new HttpError(
      "hop-limit",
      `This message would have hop count ${hop}, over the hop count limit of ${limits.maxHopCount}. A message from a person has hop count 0, and a message from an agent has its turn's count plus 1.`,
    );
  }
  const sent = await countOf(
    tx,
    `SELECT (SELECT count(*) FROM messages WHERE source_turn_id = $1)
       + (SELECT count(*) FROM peer_messages
          WHERE turn_id = $1 AND direction = 'to-peer') AS n`,
    [from.turnId],
  );
  if (sent >= limits.messagesPerTurn) {
    throw new HttpError(
      "turn-message-limit",
      `This turn has sent ${sent} messages, the limit of agent messages in one turn (${limits.messagesPerTurn}). Starts count as messages.`,
    );
  }
  if (kind !== "start") return hop;
  const started = await countOf(
    tx,
    "SELECT count(*) AS n FROM threads WHERE parent_turn_id = $1",
    [from.turnId],
  );
  if (started >= limits.startsPerTurn) {
    throw new HttpError(
      "turn-start-limit",
      `This turn has started ${started} threads, the limit of starts in one turn (${limits.startsPerTurn}).`,
    );
  }
  await checkOpenLimit(tx, limits, from.senderUserId);
  return hop;
}

/**
 * Checks only the limit of open agent-started threads, for a start of a
 * subthread from `/mcp`, which has no source turn (#788). It locks the
 * sender's row as `checkAgentSend` does, after the thread rows. A start
 * whose turn ID exists already is a retry, and gets no check.
 */
export async function checkOpenThreads(
  tx: Db,
  limits: AgentLimits,
  senderUserId: string,
  messageTurnId: string,
): Promise<void> {
  await tx.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [
    senderUserId,
  ]);
  const retry = await tx.query("SELECT 1 FROM messages WHERE turn_id = $1", [
    messageTurnId,
  ]);
  if (retry.length > 0) return;
  await checkOpenLimit(tx, limits, senderUserId);
}

async function checkOpenLimit(
  tx: Db,
  limits: AgentLimits,
  senderUserId: string,
) {
  const open = await openAgentThreads(tx, senderUserId);
  if (open >= limits.openThreadsPerSender) {
    throw new HttpError(
      "open-thread-limit",
      `You have ${open} open agent-started threads, the limit for each sender (${limits.openThreadsPerSender}). A thread stops being open when its husk stops or is deleted, or when it is deleted.`,
    );
  }
}

/**
 * The open agent-started threads of a sender: threads that a husk call
 * started, with the sender as their creator, that are not deleted, and
 * whose husk is not stopped or deleted. A thread with no husk yet, such as
 * a new thread, is open while it has a queued or running turn.
 */
export function openAgentThreads(db: Db, senderUserId: string) {
  return countOf(
    db,
    `SELECT count(*) AS n FROM threads th
     LEFT JOIN husks h ON h.id = (${currentHuskId("th.id")})
     WHERE th.creator_user_id = $1 AND th.parent_thread_id IS NOT NULL
       AND th.deleted_at IS NULL
       AND (h.state <> 'stopped' OR (h.id IS NULL AND EXISTS (
         SELECT 1 FROM turns t WHERE t.thread_id = th.id
           AND t.status IN ('queued', 'running'))))`,
    [senderUserId],
  );
}

async function countOf(db: Db, sql: string, params: unknown[]) {
  const row = await one<{ n: number | string | bigint }>(db, sql, params);
  return Number(row?.n ?? 0);
}

/**
 * The husk call rates: at most `huskCallsPerMinute` `tools/call` messages
 * of one husk, and `senderCallsPerMinute` of one sender's husks, in any 60
 * seconds. A refused call does not count. The check and the count are one
 * synchronous step, so two calls at the same time cannot both pass.
 */
export class HuskCallRates {
  private readonly husks = new Map<string, number[]>();
  private readonly senders = new Map<string, number[]>();

  constructor(
    private readonly limits: () => AgentLimits,
    private readonly now: () => number,
  ) {}

  /** Counts one call, or returns the error of the limit that it is over. */
  take(huskId: string, senderUserId: string): HttpError | undefined {
    const limits = this.limits();
    const now = this.now();
    const husk = recent(this.husks, huskId, now);
    const sender = recent(this.senders, senderUserId, now);
    let refused: HttpError | undefined;
    if (husk.length >= limits.huskCallsPerMinute) {
      refused = new HttpError(
        "husk-call-rate",
        `This husk made ${husk.length} tool calls in the last minute, the limit for each husk (${limits.huskCallsPerMinute} a minute). Wait, then call again.`,
      );
    } else if (sender.length >= limits.senderCallsPerMinute) {
      refused = new HttpError(
        "sender-call-rate",
        `The husks of this turn's sender made ${sender.length} tool calls in the last minute, the limit for each sender (${limits.senderCallsPerMinute} a minute). Wait, then call again.`,
      );
    } else {
      husk.push(now);
      sender.push(now);
    }
    keep(this.husks, huskId, husk);
    keep(this.senders, senderUserId, sender);
    return refused;
  }
}

/**
 * The rate limit of each peer token (#706): at most `peerCallsPerMinute`
 * `tools/call` messages in any 60 seconds. A refused call does not count.
 */
export class PeerCallRates {
  private readonly tokens = new Map<string, number[]>();

  constructor(
    private readonly limits: () => AgentLimits,
    private readonly now: () => number,
  ) {}

  /** Counts one call, or returns the `rate-limited` error. */
  take(tokenId: string): HttpError | undefined {
    const limit = this.limits().peerCallsPerMinute;
    const now = this.now();
    const times = recent(this.tokens, tokenId, now);
    let refused: HttpError | undefined;
    if (times.length >= limit) {
      const wait = Math.max(
        1,
        Math.ceil(((times[0] ?? now) + WINDOW_MS - now) / 1000),
      );
      refused = new HttpError(
        "rate-limited",
        `This peer token made ${times.length} tool calls in the last minute, the limit (${limit} a minute). Wait, then call again.`,
        { retryAfterSeconds: wait },
      );
    } else {
      times.push(now);
    }
    keep(this.tokens, tokenId, times);
    return refused;
  }
}

const WINDOW_MS = 60_000;

/** The times of `key` in the last minute. */
const recent = (map: Map<string, number[]>, key: string, now: number) =>
  (map.get(key) ?? []).filter((t) => t > now - WINDOW_MS);

/** Stores the times of `key`, and forgets a key with none. */
function keep(map: Map<string, number[]>, key: string, times: number[]) {
  if (times.length > 0) map.set(key, times);
  else map.delete(key);
}
