import {
  type CreatePeerRequestSchema,
  PEER_TOKEN_PREFIX,
  type PeerMessageView,
  type PeerMode,
  type PeerTokenView,
  type PeerView,
  type UpdatePeerRequest,
  type UpdatePeerRequestSchema,
} from "@holographic-donkey/protocol";
import type { z } from "zod";
import { checkAgentSend } from "./agent-limits.ts";
import { randomToken, sha256 } from "./crypto.ts";
import { type Db, one, type Row } from "./db.ts";
import { HttpError, notFound } from "./http.ts";
import type { McpCaller, PeerCaller } from "./mcp-tools.ts";
import { memberThread, messageChoices } from "./routes/threads.ts";
import type { Services } from "./services.ts";

// HD peers (#675, #706): a Claude Code session outside HD that its owner
// registers, with one peer token. Threads send to a peer with `send_to_peer`
// (`to-peer` messages), and the peer pulls them with `peer_receive`. The
// peer sends to threads with `peer_reply` and `peer_send` (`from-peer`
// messages), and each one becomes a turn whose sender is the owner, with the
// source `{ kind: "peer" }`. The peer's mode gates the `to-peer` side. No
// function here logs or audits a token value or a message text.

const DAY_MS = 24 * 60 * 60 * 1000;
/** A peer message expires this long after it is made. */
export const PEER_MESSAGE_TTL_MS = DAY_MS;
/** A `from-peer` message gets at most this many `reply-only` replies. */
export const MAX_REPLIES = 3;
/** The most messages in one `peer_receive`. */
export const RECEIVE_MAX = 20;
/** The longest wait of one `peer_receive`, in seconds. */
export const MAX_WAIT_SECONDS = 25;
/** The most messages that `GET /api/peers/:id/messages` returns. */
export const MESSAGE_LIST_MAX = 200;
/** A peer token's `last_used_at` is written at most this often. */
const TOUCH_MS = 60 * 1000;

const iso = (value: unknown) => new Date(value as string).toISOString();

/** The peer's token view: its live token, or its newest expired one. */
function tokenView(row: Row | undefined, now: Date): PeerTokenView | null {
  if (!row) return null;
  return {
    expiresAt: iso(row.expires_at),
    lastUsedAt: row.last_used_at ? iso(row.last_used_at) : null,
    expired: new Date(row.expires_at as string) <= now,
  };
}

/** The views of the peers that `where` selects (on `p`), oldest first. */
async function peerViews(
  db: Db,
  where: string,
  params: unknown[],
  now: Date,
): Promise<PeerView[]> {
  const peers = await db.query(
    `SELECT p.* FROM peers p WHERE p.deleted_at IS NULL AND ${where}
     ORDER BY p.created_at, p.id`,
    params,
  );
  if (peers.length === 0) return [];
  const ids = JSON.stringify(peers.map((p) => p.id));
  const inIds = "IN (SELECT jsonb_array_elements_text($1::text::jsonb))";
  const senders = await db.query(
    `SELECT peer_id, user_id FROM peer_senders WHERE peer_id ${inIds} ORDER BY position`,
    [ids],
  );
  const threads = await db.query(
    `SELECT peer_id, thread_id FROM peer_threads WHERE peer_id ${inIds} ORDER BY position`,
    [ids],
  );
  const tokens = await db.query(
    `SELECT DISTINCT ON (peer_id) peer_id, expires_at, last_used_at
     FROM peer_tokens WHERE peer_id ${inIds} AND revoked_at IS NULL
     ORDER BY peer_id, created_at DESC, id`,
    [ids],
  );
  return peers.map(
    (p): PeerView => ({
      id: p.id as string,
      name: p.name as string,
      description: p.description as string,
      mode: p.mode as PeerMode,
      allowedSenderUserIds: senders
        .filter((s) => s.peer_id === p.id)
        .map((s) => s.user_id as string),
      threadIds: threads
        .filter((t) => t.peer_id === p.id)
        .map((t) => t.thread_id as string),
      createdAt: iso(p.created_at),
      token: tokenView(
        tokens.find((t) => t.peer_id === p.id),
        now,
      ),
    }),
  );
}

/** A peer message row as the API shows it: never its text. */
function messageView(row: Row, now: Date): PeerMessageView {
  const live = row.state === "queued" || row.state === "delivered";
  return {
    id: row.id as string,
    peerId: row.peer_id as string,
    direction: row.direction as PeerMessageView["direction"],
    threadId: row.thread_id as string,
    turnId: (row.turn_id as string | null) ?? null,
    inReplyTo: (row.in_reply_to as string | null) ?? null,
    hopCount: Number(row.hop_count),
    state:
      live && new Date(row.expires_at as string) <= now
        ? "expired"
        : (row.state as PeerMessageView["state"]),
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
  };
}

/** Marks the peer's messages that are over 24 h old as `expired`. */
async function expireOld(db: Db, peerId: string, now: Date) {
  await db.query(
    `UPDATE peer_messages SET state = 'expired'
     WHERE peer_id = $1 AND state IN ('queued', 'delivered') AND expires_at <= $2`,
    [peerId, now],
  );
}

/** Each ID once, in its first place. */
const unique = (ids: string[]) => [...new Set(ids)];

/**
 * Checks the lists of a peer of `ownerUserId`: each sender must be a user,
 * and the owner must be a member of each linked thread that is not deleted
 * (orchestrator, #706).
 */
async function checkLists(
  db: Db,
  ownerUserId: string,
  senders: string[] | undefined,
  threads: string[] | undefined,
) {
  for (const userId of senders ?? []) {
    const user = await one(db, "SELECT 1 FROM users WHERE id = $1", [userId]);
    if (!user) {
      throw new HttpError(
        "user-not-found",
        `allowedSenderUserIds: no user has the ID ${userId}.`,
      );
    }
  }
  for (const threadId of threads ?? []) {
    const thread = await one(
      db,
      `SELECT 1 FROM threads t JOIN thread_members m ON m.thread_id = t.id
       WHERE t.id = $1 AND m.user_id = $2 AND t.deleted_at IS NULL`,
      [threadId, ownerUserId],
    );
    if (!thread) {
      throw new HttpError(
        "not-found",
        `threadIds: you are not a member of a thread with the ID ${threadId}.`,
      );
    }
  }
}

async function setLists(
  tx: Db,
  peerId: string,
  senders: string[] | undefined,
  threads: string[] | undefined,
) {
  if (senders) {
    await tx.query("DELETE FROM peer_senders WHERE peer_id = $1", [peerId]);
    for (const [position, userId] of senders.entries()) {
      await tx.query(
        "INSERT INTO peer_senders (peer_id, user_id, position) VALUES ($1, $2, $3)",
        [peerId, userId, position],
      );
    }
  }
  if (threads) {
    await tx.query("DELETE FROM peer_threads WHERE peer_id = $1", [peerId]);
    for (const [position, threadId] of threads.entries()) {
      await tx.query(
        "INSERT INTO peer_threads (peer_id, thread_id, position) VALUES ($1, $2, $3)",
        [peerId, threadId, position],
      );
    }
  }
}

const nameTaken = () =>
  new HttpError("conflict", "You have a peer with this name already.");

async function checkName(tx: Db, ownerUserId: string, name: string, id = "") {
  const taken = await one(
    tx,
    "SELECT 1 FROM peers WHERE owner_user_id = $1 AND name = $2 AND deleted_at IS NULL AND id <> $3",
    [ownerUserId, name, id],
  );
  if (taken) throw nameTaken();
}

/** Whether a database error is the unique index on a peer's name. */
const isNameRace = (error: unknown) =>
  error instanceof Error && error.message.includes("peers_owner_name");

/** The owner's peers: `GET /api/peers`. */
export const listPeers = (s: Services, ownerUserId: string) =>
  peerViews(s.db, "p.owner_user_id = $1", [ownerUserId], s.now());

/** The owner's live peer with this ID, or `not-found`. */
async function ownedPeer(s: Services, ownerUserId: string, id: string) {
  const [peer] = await peerViews(
    s.db,
    "p.id = $1 AND p.owner_user_id = $2",
    [id, ownerUserId],
    s.now(),
  );
  if (!peer) throw notFound();
  return peer;
}

/** `POST /api/peers`. Writes `peer.created`. */
export async function createPeer(
  s: Services,
  ownerUserId: string,
  input: z.output<typeof CreatePeerRequestSchema>,
  ip: string,
): Promise<PeerView> {
  const senders = unique(input.allowedSenderUserIds ?? [ownerUserId]);
  const threads = unique(input.threadIds);
  await checkLists(s.db, ownerUserId, senders, threads);
  const id = crypto.randomUUID();
  try {
    await s.db.transaction(async (tx) => {
      await checkName(tx, ownerUserId, input.name);
      await tx.query(
        `INSERT INTO peers (id, owner_user_id, name, description, mode, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, ownerUserId, input.name, input.description, input.mode, s.now()],
      );
      await setLists(tx, id, senders, threads);
    });
  } catch (error) {
    throw isNameRace(error) ? nameTaken() : error;
  }
  await s.audit.record({
    action: "peer.created",
    actorUserId: ownerUserId,
    subjectUserId: ownerUserId,
    ip,
    details: { peerId: id, name: input.name, mode: input.mode },
  });
  return ownedPeer(s, ownerUserId, id);
}

/**
 * `PATCH /api/peers/:id`: only the owner, and only the fields that it gives.
 * Writes `peer.mode-changed` for a new mode, and `peer.updated` with the
 * names of the other fields that it changed.
 */
export async function updatePeer(
  s: Services,
  ownerUserId: string,
  id: string,
  input: z.output<typeof UpdatePeerRequestSchema>,
  ip: string,
): Promise<PeerView> {
  const senders =
    input.allowedSenderUserIds && unique(input.allowedSenderUserIds);
  const threads = input.threadIds && unique(input.threadIds);
  await checkLists(s.db, ownerUserId, senders, threads);
  let before: Row | undefined;
  try {
    before = await s.db.transaction(async (tx) => {
      const row = await one(
        tx,
        "SELECT * FROM peers WHERE id = $1 AND owner_user_id = $2 AND deleted_at IS NULL FOR UPDATE",
        [id, ownerUserId],
      );
      if (!row) throw notFound();
      if (input.name !== undefined) {
        await checkName(tx, ownerUserId, input.name, id);
      }
      await tx.query(
        `UPDATE peers SET name = coalesce($2, name),
           description = coalesce($3, description), mode = coalesce($4, mode)
         WHERE id = $1`,
        [id, input.name ?? null, input.description ?? null, input.mode ?? null],
      );
      await setLists(tx, id, senders, threads);
      return row;
    });
  } catch (error) {
    throw isNameRace(error) ? nameTaken() : error;
  }
  if (input.mode !== undefined && input.mode !== before.mode) {
    await s.audit.record({
      action: "peer.mode-changed",
      actorUserId: ownerUserId,
      subjectUserId: ownerUserId,
      ip,
      details: { peerId: id, from: before.mode as string, to: input.mode },
    });
  }
  const fields = (
    [
      "name",
      "description",
      "allowedSenderUserIds",
      "threadIds",
    ] as (keyof UpdatePeerRequest)[]
  ).filter((field) => input[field] !== undefined);
  if (fields.length > 0) {
    await s.audit.record({
      action: "peer.updated",
      actorUserId: ownerUserId,
      subjectUserId: ownerUserId,
      ip,
      details: { peerId: id, fields: fields.join(",") },
    });
  }
  return ownedPeer(s, ownerUserId, id);
}

/**
 * `DELETE /api/peers/:id`. In one transaction: the peer is marked deleted,
 * its token is revoked, and its queued and delivered messages expire. A
 * `peer_receive` that waits returns. Writes `peer.deleted`.
 */
export async function deletePeer(
  s: Services,
  ownerUserId: string,
  id: string,
  ip: string,
) {
  const now = s.now();
  const name = await s.db.transaction(async (tx) => {
    const row = await one(
      tx,
      `UPDATE peers SET deleted_at = $3
       WHERE id = $1 AND owner_user_id = $2 AND deleted_at IS NULL RETURNING name`,
      [id, ownerUserId, now],
    );
    if (!row) throw notFound();
    await tx.query(
      "UPDATE peer_tokens SET revoked_at = $2 WHERE peer_id = $1 AND revoked_at IS NULL",
      [id, now],
    );
    await tx.query(
      "UPDATE peer_messages SET state = 'expired' WHERE peer_id = $1 AND state IN ('queued', 'delivered')",
      [id],
    );
    return row.name as string;
  });
  s.peerInbox.notify(id);
  await s.audit.record({
    action: "peer.deleted",
    actorUserId: ownerUserId,
    subjectUserId: ownerUserId,
    ip,
    details: { peerId: id, name },
  });
}

/**
 * `POST /api/peers/:id/token`: makes the peer's token, and revokes the one
 * before it, in one transaction. The value is in the return only; the
 * database keeps its SHA-256 hash. Writes `peer.token-created`.
 */
export async function createPeerToken(
  s: Services,
  ownerUserId: string,
  id: string,
  expiresInDays: number,
  ip: string,
): Promise<{ value: string; token: PeerTokenView }> {
  const value = `${PEER_TOKEN_PREFIX}${randomToken(32)}`;
  const now = s.now();
  const tokenId = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + expiresInDays * DAY_MS);
  await s.db.transaction(async (tx) => {
    const peer = await one(
      tx,
      "SELECT 1 FROM peers WHERE id = $1 AND owner_user_id = $2 AND deleted_at IS NULL FOR UPDATE",
      [id, ownerUserId],
    );
    if (!peer) throw notFound();
    await tx.query(
      "UPDATE peer_tokens SET revoked_at = $2 WHERE peer_id = $1 AND revoked_at IS NULL",
      [id, now],
    );
    await tx.query(
      `INSERT INTO peer_tokens (id, peer_id, token_hash, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [tokenId, id, sha256(value), now, expiresAt],
    );
  });
  await s.audit.record({
    action: "peer.token-created",
    actorUserId: ownerUserId,
    subjectUserId: ownerUserId,
    ip,
    details: { peerId: id, tokenId, expiresInDays },
  });
  return {
    value,
    token: {
      expiresAt: expiresAt.toISOString(),
      lastUsedAt: null,
      expired: false,
    },
  };
}

/**
 * The peer caller for a Bearer value with the peer token prefix, and marks
 * the token used. Undefined for a value that is unknown, revoked, or
 * expired, or whose peer is deleted.
 */
export async function resolvePeerToken(
  db: Db,
  value: string | undefined,
  now: Date,
): Promise<PeerCaller | undefined> {
  if (!value?.startsWith(PEER_TOKEN_PREFIX)) return undefined;
  const row = await one(
    db,
    `SELECT t.id, t.peer_id, t.last_used_at, p.owner_user_id
     FROM peer_tokens t JOIN peers p ON p.id = t.peer_id
     WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND t.expires_at > $2
       AND p.deleted_at IS NULL`,
    [sha256(value), now],
  );
  if (!row) return undefined;
  const last = row.last_used_at ? new Date(row.last_used_at as string) : null;
  if (last === null || now.getTime() - last.getTime() > TOUCH_MS) {
    await db.query("UPDATE peer_tokens SET last_used_at = $2 WHERE id = $1", [
      row.id,
      now,
    ]);
  }
  return {
    scope: "peer",
    peerId: row.peer_id as string,
    ownerUserId: row.owner_user_id as string,
    tokenId: row.id as string,
  };
}

/** `GET /api/peers/:id/messages`: the newest messages first, with no text. */
export async function peerMessages(
  s: Services,
  ownerUserId: string,
  id: string,
): Promise<PeerMessageView[]> {
  await ownedPeer(s, ownerUserId, id);
  const now = s.now();
  await expireOld(s.db, id, now);
  const rows = await s.db.query(
    `SELECT * FROM peer_messages WHERE peer_id = $1
     ORDER BY created_at DESC, id DESC LIMIT ${MESSAGE_LIST_MAX}`,
    [id],
  );
  return rows.map((row) => messageView(row, now));
}

/**
 * The waits of `peer_receive`, in memory, by peer ID. A new `to-peer`
 * message, and a peer delete, wake the waits of its peer.
 */
export class PeerInbox {
  private readonly waits = new Map<string, Set<() => void>>();

  /**
   * A promise that resolves at the next `notify` of the peer. Call it
   * before the read that it guards, so that no message falls between them.
   */
  next(peerId: string): { woken: Promise<void>; cancel: () => void } {
    let wake = () => {};
    const woken = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const set = this.waits.get(peerId) ?? new Set();
    this.waits.set(peerId, set);
    set.add(wake);
    const cancel = () => {
      set.delete(wake);
      if (set.size === 0 && this.waits.get(peerId) === set) {
        this.waits.delete(peerId);
      }
    };
    return { woken, cancel };
  }

  notify(peerId: string) {
    const set = this.waits.get(peerId);
    if (!set) return;
    this.waits.delete(peerId);
    for (const wake of set) wake();
  }

  /** How many waits are open, for tests. */
  get size() {
    let n = 0;
    for (const set of this.waits.values()) n += set.size;
    return n;
  }
}

/** The thread that a thread tool call speaks for, and its sender. */
interface Speaker {
  userId: string;
  /** The calling thread of a husk call, or undefined for an MCP token. */
  threadId?: string;
}

const speakerOf = (caller: McpCaller): Speaker => ({
  userId: caller.userId,
  threadId: caller.husk?.threadId,
});

/**
 * SQL for "thread `t` is linked to peer `p`": it is on the peer's list, and
 * the owner is still a member of it.
 */
const LINKED = (thread: string) => `EXISTS (
  SELECT 1 FROM peer_threads pt
  JOIN thread_members om ON om.thread_id = pt.thread_id AND om.user_id = p.owner_user_id
  JOIN threads lt ON lt.id = pt.thread_id AND lt.deleted_at IS NULL
  WHERE pt.peer_id = p.id AND pt.thread_id = ${thread})`;

/**
 * `list_peers`: the peers that the caller may send to now. For a husk call
 * that is a peer that is not `off` and that has the calling thread as a
 * linked thread while the turn's sender is the owner, or that sent to the calling thread in the last 24 h, or
 * that is `open` to the turn's sender. For an MCP token, the threads are
 * those that the user is a member of.
 */
export async function peersFor(s: Services, caller: McpCaller) {
  const speaker = speakerOf(caller);
  const now = s.now();
  const threads = speaker.threadId
    ? "SELECT $3::text"
    : "SELECT thread_id FROM thread_members WHERE user_id = $2";
  const rows = await s.db.query(
    `SELECT p.id, p.name, p.description, p.mode, o.username AS owner,
       coalesce((SELECT jsonb_agg(pt.thread_id ORDER BY pt.position) FROM peer_threads pt
         JOIN thread_members om ON om.thread_id = pt.thread_id AND om.user_id = p.owner_user_id
         JOIN threads lt ON lt.id = pt.thread_id AND lt.deleted_at IS NULL
         WHERE pt.peer_id = p.id AND pt.thread_id IN (${threads})), '[]'::jsonb) AS linked
     FROM peers p JOIN users o ON o.id = p.owner_user_id
     WHERE p.deleted_at IS NULL AND p.mode <> 'off' AND (
       (p.mode = 'open' AND EXISTS (
         SELECT 1 FROM peer_senders ps WHERE ps.peer_id = p.id AND ps.user_id = $2))
       OR (p.owner_user_id = $2 AND EXISTS (
         SELECT 1 FROM peer_threads pt
         JOIN thread_members om ON om.thread_id = pt.thread_id AND om.user_id = p.owner_user_id
         JOIN threads lt ON lt.id = pt.thread_id AND lt.deleted_at IS NULL
         WHERE pt.peer_id = p.id AND pt.thread_id IN (${threads})))
       OR EXISTS (
         SELECT 1 FROM peer_messages pm WHERE pm.peer_id = p.id
           AND pm.direction = 'from-peer' AND pm.expires_at > $1
           AND pm.thread_id IN (${threads})))
     ORDER BY p.name, p.id`,
    speaker.threadId
      ? [now, speaker.userId, speaker.threadId]
      : [now, speaker.userId],
  );
  return rows.map((row) => ({
    id: row.id as string,
    name: row.name as string,
    description: row.description as string,
    mode: row.mode as PeerMode,
    owner: row.owner as string,
    linkedThreadIds: (typeof row.linked === "string"
      ? JSON.parse(row.linked)
      : row.linked) as string[],
  }));
}

/** The arguments of `send_to_peer`. */
export interface SendToPeerInput {
  peerId: string;
  text: string;
  messageId: string;
  inReplyTo?: string;
  threadId?: string;
}

const notAllowed = (why: string) =>
  new HttpError(
    "peer-not-allowed",
    `This peer does not take this message: ${why}`,
  );

/**
 * `send_to_peer`: a `to-peer` message from the calling thread, queued for
 * the peer's `peer_receive`. The checks (#706):
 * - `off`: `peer-not-allowed`, always.
 * - On a linked thread, the owner (a turn that the owner sent, or the
 *   owner's own token) may send, with or without `inReplyTo` (#724).
 * - Else a valid reply may send: `inReplyTo` names a `from-peer` message of
 *   this peer to this thread, at most 24 h old, with fewer than 3 replies.
 * - Else, in `open` mode, the turn's sender (or the token's user) may send
 *   if it is in `allowedSenderUserIds`.
 * - An `inReplyTo` that is not a message of this peer to this thread gets
 *   `peer-not-allowed` in every mode.
 * A husk call also gets the #371 limits: its hop count is its turn's count
 * plus 1, and its messages count against the turn's message limit. The same
 * `messageId` again returns the first message and makes nothing.
 */
export async function sendToPeer(
  s: Services,
  caller: McpCaller,
  input: SendToPeerInput,
): Promise<{ message: PeerMessageView; created: boolean }> {
  const speaker = speakerOf(caller);
  if (
    speaker.threadId &&
    input.threadId &&
    input.threadId !== speaker.threadId
  ) {
    throw new HttpError(
      "invalid-request",
      "threadId: a husk call sends from its own thread. Leave threadId out.",
    );
  }
  let threadId = speaker.threadId ?? input.threadId;
  if (!threadId && input.inReplyTo) {
    const target = await one(
      s.db,
      "SELECT thread_id FROM peer_messages WHERE id = $1 AND peer_id = $2 AND direction = 'from-peer'",
      [input.inReplyTo, input.peerId],
    );
    threadId = target?.thread_id as string | undefined;
    if (!threadId) {
      throw notAllowed(
        "inReplyTo does not name a message that this peer sent.",
      );
    }
  }
  if (!threadId) {
    throw new HttpError(
      "invalid-request",
      "threadId: give the thread that the message is from, or inReplyTo.",
    );
  }
  // The sender must be a member of the thread that the message is from.
  await memberThread(s.db, speaker.userId, threadId);
  const now = s.now();
  const fromThread = threadId;
  const made = await s.db.transaction(async (tx) => {
    // The lock order is thread row, then peer row, then sender row (in
    // checkAgentSend), as in `deliver` (#724). The insert below takes
    // FOR KEY SHARE on the thread row through its foreign key, so the
    // thread row comes first here too. A delete, a mode change, and the
    // reply count wait for the peer lock.
    await tx.query("SELECT 1 FROM threads WHERE id = $1 FOR KEY SHARE", [
      fromThread,
    ]);
    const peer = await one(
      tx,
      `SELECT p.*, ${LINKED("$2")} AS linked FROM peers p
       WHERE p.id = $1 AND p.deleted_at IS NULL FOR UPDATE OF p`,
      [input.peerId, fromThread],
    );
    if (!peer) throw notFound();
    const first = await one(tx, "SELECT * FROM peer_messages WHERE id = $1", [
      input.messageId,
    ]);
    if (first) {
      if (
        first.peer_id !== input.peerId ||
        first.direction !== "to-peer" ||
        first.thread_id !== fromThread ||
        first.sender_user_id !== speaker.userId
      ) {
        throw new HttpError(
          "conflict",
          "This message ID is already used. Make a new one for each message.",
        );
      }
      return { row: first, created: false };
    }
    if (peer.mode === "off") throw notAllowed("its mode is off.");
    let target: Row | undefined;
    if (input.inReplyTo) {
      target = await one(
        tx,
        `SELECT m.expires_at,
           (SELECT count(*) FROM peer_messages r
            WHERE r.in_reply_to = m.id AND r.direction = 'to-peer') AS replies
         FROM peer_messages m
         WHERE m.id = $1 AND m.peer_id = $2 AND m.direction = 'from-peer' AND m.thread_id = $3`,
        [input.inReplyTo, input.peerId, fromThread],
      );
      if (!target) {
        throw notAllowed(
          "inReplyTo does not name a message that this peer sent to this thread.",
        );
      }
    }
    // On a link, only the owner (a turn that the owner sent, or the owner's
    // own token) may send first. Other members follow the reply-only rules
    // (#724 decision).
    const linked =
      peer.linked === true && speaker.userId === peer.owner_user_id;
    const reply =
      target !== undefined &&
      new Date(target.expires_at as string) > now &&
      Number(target.replies) < MAX_REPLIES;
    let allowed = linked || reply;
    if (!allowed && peer.mode === "open") {
      allowed =
        (await one(
          tx,
          "SELECT 1 FROM peer_senders WHERE peer_id = $1 AND user_id = $2",
          [input.peerId, speaker.userId],
        )) !== undefined;
    }
    if (!allowed) {
      throw notAllowed(
        !target
          ? peer.mode === "open"
            ? "you are not one of its allowed senders, and only its owner may send first from a linked thread. To answer a message from it, give inReplyTo."
            : "it is reply-only, and only its owner may send first from a linked thread. Give inReplyTo: a message that it sent to this thread."
          : new Date(target.expires_at as string) <= now
            ? "the message of inReplyTo is more than 24 hours old."
            : `the message of inReplyTo has ${MAX_REPLIES} replies already.`,
      );
    }
    const hopCount = caller.husk
      ? await checkAgentSend(
          tx,
          s.config.agentLimits,
          {
            threadId: caller.husk.threadId,
            turnId: caller.husk.turnId,
            senderUserId: speaker.userId,
          },
          input.messageId,
          "peer",
        )
      : 0;
    const row = await one(
      tx,
      `INSERT INTO peer_messages (id, peer_id, direction, thread_id, turn_id, sender_user_id,
         in_reply_to, hop_count, state, text, created_at, expires_at)
       VALUES ($1, $2, 'to-peer', $3, $4, $5, $6, $7, 'queued', $8, $9, $10) RETURNING *`,
      [
        input.messageId,
        input.peerId,
        fromThread,
        caller.husk?.turnId ?? null,
        speaker.userId,
        input.inReplyTo ?? null,
        hopCount,
        input.text,
        now,
        new Date(now.getTime() + PEER_MESSAGE_TTL_MS),
      ],
    );
    return { row: row as Row, created: true };
  });
  if (made.created) {
    s.peerInbox.notify(input.peerId);
    await s.audit.record({
      action: "mcp.peer-message-sent",
      actorUserId: speaker.userId,
      details: {
        ...(caller.husk
          ? {
              huskId: caller.husk.huskId,
              sourceThreadId: caller.husk.threadId,
              sourceTurnId: caller.husk.turnId,
            }
          : { tokenId: caller.tokenId as string }),
        peerId: input.peerId,
        messageId: input.messageId,
        threadId: fromThread,
        inReplyTo: input.inReplyTo ?? null,
      },
    });
  }
  return { message: messageView(made.row, now), created: made.created };
}

/** One message of `peer_receive`: the text, and the facts that HD gives. */
export interface ReceivedMessage {
  id: string;
  text: string;
  createdAt: string;
  expiresAt: string;
  meta: {
    threadId: string;
    threadTitle: string;
    turnId: string | null;
    senderUserId: string;
    senderUsername: string;
    projectId: string;
    repo: string;
    hopCount: number;
    inReplyTo: string | null;
  };
}

/**
 * The peer's `to-peer` messages that are queued or delivered, oldest first:
 * at most one more than `RECEIVE_MAX`, so that the page knows `more`.
 */
async function inbox(s: Services, peerId: string): Promise<ReceivedMessage[]> {
  const now = s.now();
  await expireOld(s.db, peerId, now);
  const rows = await s.db.query(
    `SELECT m.id, m.text, m.created_at, m.expires_at, m.thread_id, m.turn_id,
       m.sender_user_id, m.hop_count, m.in_reply_to, t.title, t.project_id,
       u.username, pr.repo
     FROM peer_messages m
     JOIN threads t ON t.id = m.thread_id
     JOIN projects pr ON pr.id = t.project_id
     JOIN users u ON u.id = m.sender_user_id
     WHERE m.peer_id = $1 AND m.direction = 'to-peer'
       AND m.state IN ('queued', 'delivered') AND m.expires_at > $2
     ORDER BY m.created_at, m.id LIMIT ${RECEIVE_MAX + 1}`,
    [peerId, now],
  );
  return rows.map((row) => ({
    id: row.id as string,
    text: row.text as string,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    meta: {
      threadId: row.thread_id as string,
      threadTitle: row.title as string,
      turnId: (row.turn_id as string | null) ?? null,
      senderUserId: row.sender_user_id as string,
      senderUsername: row.username as string,
      projectId: row.project_id as string,
      // "" for a project with no repo (#1032): a peer with an older
      // peer-channel needs a string.
      repo: (row.repo as string | null) ?? "",
      hopCount: Number(row.hop_count),
      inReplyTo: (row.in_reply_to as string | null) ?? null,
    },
  }));
}

/**
 * `peer_receive`: the peer's messages, at once if it has some. Else it
 * waits until one comes, or `waitSeconds` pass, and then returns what it
 * has. `fit` makes the page that fits the result cap; the messages of the
 * page become `delivered`. The wait uses the real clock.
 */
export async function receive(
  s: Services,
  caller: PeerCaller,
  waitSeconds: number,
  fit: (messages: ReceivedMessage[]) => {
    page: Record<string, unknown>;
    kept: ReceivedMessage[];
  },
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + waitSeconds * 1000;
  let messages: ReceivedMessage[] = [];
  for (;;) {
    const wait = s.peerInbox.next(caller.peerId);
    try {
      messages = await inbox(s, caller.peerId);
      const left = deadline - Date.now();
      if (messages.length > 0 || left <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        wait.woken,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, left);
        }),
      ]);
      clearTimeout(timer);
    } finally {
      wait.cancel();
    }
  }
  const { page, kept } = fit(messages);
  if (kept.length > 0) {
    await s.db.query(
      `UPDATE peer_messages SET state = 'delivered'
       WHERE peer_id = $1 AND state = 'queued'
         AND id IN (SELECT jsonb_array_elements_text($2::text::jsonb))`,
      [caller.peerId, JSON.stringify(kept.map((m) => m.id))],
    );
  }
  return page;
}

/** `peer_ack`: marks the peer's queued and delivered messages `acked`. */
export async function ack(
  s: Services,
  caller: PeerCaller,
  messageIds: string[],
): Promise<string[]> {
  const rows = await s.db.query<{ id: string }>(
    `UPDATE peer_messages SET state = 'acked'
     WHERE peer_id = $1 AND direction = 'to-peer' AND state IN ('queued', 'delivered')
       AND id IN (SELECT jsonb_array_elements_text($2::text::jsonb))
     RETURNING id`,
    [caller.peerId, JSON.stringify(unique(messageIds))],
  );
  return rows.map((row) => row.id).sort();
}

/**
 * A `from-peer` message to a thread, and its turn (#706). The turn's sender
 * is the owner, who must be a member of the thread, else `not-found`. Its
 * source is the peer. Its hop count is `hopCount`, or for `peer_send` the
 * count of the thread's newest `to-peer` message plus 1; over the limit, the call
 * gets `hop-limit` and nothing is stored. With `linkedOnly`, the thread must
 * be one of the peer's linked threads. The same `messageId` again returns
 * the first message and its turn. Writes `mcp.peer-message-received`.
 */
async function deliver(
  s: Services,
  caller: PeerCaller,
  m: {
    threadId: string;
    text: string;
    messageId: string;
    inReplyTo: string | null;
    /** Undefined: the thread's newest `to-peer` message plus 1, or 1. */
    hopCount?: number;
    linkedOnly: boolean;
  },
) {
  const now = s.now();
  const { model, effort } = await messageChoices(s, caller.ownerUserId, {});
  let row: Row | undefined;
  const { turn, created } = await s.turns.sendFromPeer(
    m.threadId,
    async (tx) => {
      // After the thread row: a delete of the peer waits for this lock.
      const peer = await one(
        tx,
        `SELECT p.id, ${LINKED("$2")} AS linked FROM peers p
       WHERE p.id = $1 AND p.deleted_at IS NULL FOR SHARE OF p`,
        [caller.peerId, m.threadId],
      );
      if (!peer) throw notFound();
      const first = await one(tx, "SELECT * FROM peer_messages WHERE id = $1", [
        m.messageId,
      ]);
      if (first) {
        if (
          first.peer_id !== caller.peerId ||
          first.direction !== "from-peer" ||
          first.thread_id !== m.threadId
        ) {
          throw new HttpError(
            "conflict",
            "This message ID is already used. Make a new one for each message.",
          );
        }
        row = first;
        return {
          retry: {
            turnId: first.turn_id as string,
            senderUserId: first.sender_user_id as string,
          },
        };
      }
      await memberThread(tx, caller.ownerUserId, m.threadId);
      if (m.linkedOnly && peer.linked !== true) {
        throw notAllowed(
          "peer_send goes only to the linked threads of the peer, which its owner sets.",
        );
      }
      // peer_send (#724 decision): the newest `to-peer` message of this
      // peer from the thread, plus 1, or 1 with none, so that maxHopCount
      // also stops a loop on a linked thread. Equal times: the higher count.
      const newest =
        m.hopCount === undefined
          ? await one(
              tx,
              `SELECT hop_count FROM peer_messages
               WHERE peer_id = $1 AND thread_id = $2 AND direction = 'to-peer'
               ORDER BY created_at DESC, hop_count DESC LIMIT 1`,
              [caller.peerId, m.threadId],
            )
          : undefined;
      const hopCount = m.hopCount ?? Number(newest?.hop_count ?? 0) + 1;
      const max = s.config.agentLimits.maxHopCount;
      if (hopCount > max) {
        throw new HttpError(
          "hop-limit",
          `This message would have hop count ${hopCount}, over the hop count limit of ${max}. A peer message has the count of the message that it answers, or of the thread's newest message to the peer, plus 1.`,
        );
      }
      const turnId = crypto.randomUUID();
      row = await one(
        tx,
        `INSERT INTO peer_messages (id, peer_id, direction, thread_id, turn_id, sender_user_id,
         in_reply_to, hop_count, state, text, created_at, expires_at)
       VALUES ($1, $2, 'from-peer', $3, $4, $5, $6, $7, 'acked', $8, $9, $10) RETURNING *`,
        [
          m.messageId,
          caller.peerId,
          m.threadId,
          turnId,
          caller.ownerUserId,
          m.inReplyTo,
          hopCount,
          m.text,
          now,
          new Date(now.getTime() + PEER_MESSAGE_TTL_MS),
        ],
      );
      return {
        turnId,
        senderUserId: caller.ownerUserId,
        text: m.text,
        model,
        effort,
        peer: {
          peerId: caller.peerId,
          messageId: m.messageId,
          inReplyTo: m.inReplyTo,
        },
        hopCount,
      };
    },
  );
  if (created) {
    await s.audit.record({
      action: "mcp.peer-message-received",
      actorUserId: caller.ownerUserId,
      details: {
        peerId: caller.peerId,
        tokenId: caller.tokenId,
        messageId: m.messageId,
        threadId: m.threadId,
        turnId: turn.id,
        inReplyTo: m.inReplyTo,
      },
    });
  }
  return { message: messageView(row as Row, now), turnId: turn.id };
}

/**
 * `peer_reply`: answers a `to-peer` message of this peer, in its thread.
 * The message must be at most 24 h old. The hop count is its count plus 1.
 */
export async function reply(
  s: Services,
  caller: PeerCaller,
  input: { inReplyTo: string; text: string; messageId: string },
) {
  const target = await one(
    s.db,
    `SELECT thread_id, hop_count, expires_at FROM peer_messages
     WHERE id = $1 AND peer_id = $2 AND direction = 'to-peer'`,
    [input.inReplyTo, caller.peerId],
  );
  if (!target) throw notFound();
  if (new Date(target.expires_at as string) <= s.now()) {
    const retry = await one(
      s.db,
      "SELECT 1 FROM peer_messages WHERE id = $1 AND peer_id = $2",
      [input.messageId, caller.peerId],
    );
    if (!retry) {
      throw notAllowed("the message of inReplyTo is more than 24 hours old.");
    }
  }
  return deliver(s, caller, {
    threadId: target.thread_id as string,
    text: input.text,
    messageId: input.messageId,
    inReplyTo: input.inReplyTo,
    hopCount: Number(target.hop_count) + 1,
    linkedOnly: false,
  });
}

/**
 * `peer_send`: a message to a linked thread of the peer. Its hop count is
 * the thread's newest `to-peer` message of this peer plus 1, or 1.
 */
export const send = (
  s: Services,
  caller: PeerCaller,
  input: { threadId: string; text: string; messageId: string },
) =>
  deliver(s, caller, {
    threadId: input.threadId,
    text: input.text,
    messageId: input.messageId,
    inReplyTo: null,
    linkedOnly: true,
  });
