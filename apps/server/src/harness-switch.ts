import {
  cutToolResult,
  type Harness,
  type SwitchCostEstimate,
  TRANSCRIPT_ENDPOINT,
  TRANSCRIPT_PAGE_SOFT_MAX_BYTES,
  type TranscriptPage,
  type TranscriptPageItem,
  TranscriptPageRequestSchema,
  type TurnTokenClaims,
} from "@holographic-donkey/protocol";
import { safeEqual } from "./crypto.ts";
import { type Db, one } from "./db.ts";
import type { Logger } from "./log.ts";
import { transcriptOf } from "./transcript.ts";

// A harness switch in the control plane (#1087, #1061 part 2).
//
// - The harness of a thread changes only between turns (Q4 A). The change
//   clears the session of the thread, and sets `seed_from_harness`, so the
//   next turn is a seed turn. A lost backup does the same (#613). A switch
//   back to a harness used before is also a seed turn (Q5 A).
// - At the first `turn.start` of a seed turn, the turn gets a random
//   `seed_ref`. The runner gets the transcript with the turn token of that
//   turn and that ref (`TRANSCRIPT_ENDPOINT`), and no other token.
// - The first `session` event of a turn ends the seed state: the thread has
//   a session of its harness again, so the next turn resumes it.

/**
 * The cost estimate of a switch (Q4 A): the prompt tokens of the last model
 * call of the thread's last turn with usage (input, cache write, and cache
 * read). The first turn after a switch reads about that many tokens with no
 * cache. Null with no turn usage. The caller sends the next turn, so the
 * caller pays.
 */
export async function switchCostEstimate(
  db: Db,
  threadId: string,
  callerUserId: string,
): Promise<SwitchCostEstimate> {
  const row = await one<{ tokens: string | number }>(
    db,
    `SELECT u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens AS tokens
     FROM usage u JOIN turns t ON t.id = u.turn_id
     WHERE t.thread_id = $1
     ORDER BY t.queued_at DESC, t.id DESC, u.at DESC, u.id DESC LIMIT 1`,
    [threadId],
  );
  return {
    inputTokens: row ? Number(row.tokens) : null,
    billedToUserId: callerUserId,
  };
}

/**
 * Keeps the session of the thread's harness, and ends a seed state of the
 * thread: its harness has a session again. `claude_session_id` stays the
 * session of the thread's current harness. The key is the thread's harness,
 * not the harness that the event names: an old runner's Claude Code line
 * always names `claude-code`.
 */
export async function recordHarnessSession(
  db: Db,
  threadId: string,
  sessionId: string,
  now: Date,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query(
      `UPDATE threads SET claude_session_id = $2, seed_from_harness = NULL,
         fresh_started = false
       WHERE id = $1`,
      [threadId, sessionId],
    );
    await tx.query(
      `INSERT INTO thread_harness_sessions (thread_id, harness, session_id, updated_at)
       SELECT id, harness, $2, $3 FROM threads WHERE id = $1
       ON CONFLICT (thread_id, harness)
       DO UPDATE SET session_id = EXCLUDED.session_id, updated_at = EXCLUDED.updated_at`,
      [threadId, sessionId, now],
    );
  });
}

/**
 * The SQL that a lost backup runs for the threads of a husk (`$1` is the
 * owner thread): each session is gone, so the next turn of each thread that
 * has a transcript is a seed turn of its own harness, unless a switch set
 * the harness to seed from already. After Start fresh, the spawn of the new
 * husk also has no backup, but the person chose a new session: a thread
 * with `fresh_started` keeps its `seed_from_harness` (null, or the harness
 * of a switch after Start fresh).
 */
export const LOST_SESSIONS_SQL = [
  `UPDATE threads SET claude_session_id = NULL,
     seed_from_harness = CASE WHEN fresh_started THEN seed_from_harness
       ELSE COALESCE(seed_from_harness, harness) END
   WHERE id = $1 OR husk_thread_id = $1`,
  `DELETE FROM thread_harness_sessions WHERE thread_id IN
     (SELECT id FROM threads WHERE id = $1 OR husk_thread_id = $1)`,
] as const;

/**
 * The SQL of Start fresh for the threads of a husk (`$1` is the owner
 * thread): the person chose a new session with no context, so no seed. The
 * mark `fresh_started` stays until the next session of the thread.
 */
export const FRESH_SESSIONS_SQL = [
  `UPDATE threads SET claude_session_id = NULL, seed_from_harness = NULL,
     fresh_started = true
   WHERE id = $1 OR husk_thread_id = $1`,
  `DELETE FROM thread_harness_sessions WHERE thread_id IN
     (SELECT id FROM threads WHERE id = $1 OR husk_thread_id = $1)`,
] as const;

/**
 * The seed of a turn, as its first `turn.start` decides it, or null. The
 * turn is a seed turn when its thread has `seed_from_harness`, no session,
 * and a transcript from an earlier turn. The decision is stored on the turn,
 * so each resend of `turn.start` has the same seed and ref.
 */
export async function turnSeed(
  db: Db,
  turnId: string,
): Promise<{ fromHarness: Harness; transcriptRef: string } | null> {
  const rows = await db.query<{
    seed_ref: string;
    seed_from_harness: Harness;
  }>(
    `UPDATE turns t SET seed_ref = COALESCE(t.seed_ref, $2),
       seed_from_harness = COALESCE(t.seed_from_harness, th.seed_from_harness)
     FROM threads th
     WHERE t.id = $1 AND th.id = t.thread_id AND (t.seed_ref IS NOT NULL OR (
       th.seed_from_harness IS NOT NULL AND th.claude_session_id IS NULL
       AND EXISTS (SELECT 1 FROM turn_events e
                   WHERE e.thread_id = t.thread_id AND e.turn_id <> t.id)))
     RETURNING t.seed_ref, t.seed_from_harness`,
    [turnId, newTranscriptRef()],
  );
  const row = rows[0];
  return row
    ? { fromHarness: row.seed_from_harness, transcriptRef: row.seed_ref }
    : null;
}

function newTranscriptRef(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return `tr_${Buffer.from(bytes).toString("base64url")}`;
}

/** The text of the notice for a seed turn that the runner cannot seed. */
export function seedNotSupportedNotice(harness: Harness): string {
  return `The runner of this husk cannot rebuild a session from the transcript. This turn starts a new ${harness} session without the earlier context.`;
}

/** The kind of that notice. */
export const SEED_NOT_SUPPORTED_KIND = "seed-not-supported";

/** The kind of the notice of a harness change. */
export const HARNESS_CHANGED_KIND = "harness-changed";

/** The text of the notice of a harness change. */
export function harnessChangedNotice(
  username: string,
  from: Harness,
  to: Harness,
): string {
  return `${username} changed the harness from ${from} to ${to}. The next turn rebuilds the session from the transcript. Earlier thinking is not carried over.`;
}

const CURSOR = /^(\d{1,19})\.(\d{1,4})$/;

/** The rows that one read of a page gets. */
const ROW_BATCH = 200;

/**
 * One page of the transcript of a seed turn: the transcript events of the
 * thread's turns before it, in `turn_events` order. The turns of a thread
 * run one at a time, so that order is oldest turn first, and in each turn by
 * `seq`. `part.delta` is left out, and each `tool.result` is cut. The events
 * are as stored, so a secret in them is masked (`Turns.masked`).
 *
 * The cursor `<row seq>.<index>` names the last event that a page gave: its
 * `turn_events` row and its place among the events of that row.
 */
export async function transcriptPage(
  db: Db,
  seedTurnId: string,
  threadId: string,
  limit: number,
  after?: string,
): Promise<TranscriptPage | "bad-cursor"> {
  let fromRow = 0;
  let skipThrough = -1;
  if (after !== undefined) {
    const match = CURSOR.exec(after);
    if (!match) return "bad-cursor";
    fromRow = Number(match[1]);
    skipThrough = Number(match[2]);
    if (!Number.isSafeInteger(fromRow)) return "bad-cursor";
  }
  const items: TranscriptPageItem[] = [];
  let bytes = 0;
  let last: string | null = null;
  let rowFrom = fromRow;
  let inclusive = after !== undefined;
  for (;;) {
    const rows = await db.query<{
      seq: string | number;
      turn_id: string;
      event: unknown;
    }>(
      `SELECT e.seq, e.turn_id, e.event FROM turn_events e
       WHERE e.thread_id = $1 AND ${inclusive ? "e.seq >= $2" : "e.seq > $2"}
         AND e.turn_id IN (
           SELECT p.id FROM turns p, turns s
           WHERE s.id = $3 AND p.thread_id = $1
             AND (p.queued_at, p.id) < (s.queued_at, s.id))
       ORDER BY e.seq LIMIT ${ROW_BATCH}`,
      [threadId, rowFrom, seedTurnId],
    );
    for (const row of rows) {
      const rowSeq = Number(row.seq);
      const stored = (
        typeof row.event === "string" ? JSON.parse(row.event) : row.event
      ) as { seq?: unknown };
      const lineSeq =
        typeof stored?.seq === "number" &&
        Number.isInteger(stored.seq) &&
        stored.seq >= 1
          ? stored.seq
          : rowSeq;
      const events = transcriptOf(row.event).filter(
        (event) => event.kind !== "part.delta",
      );
      for (const [index, event] of events.entries()) {
        if (rowSeq === fromRow && index <= skipThrough) continue;
        const item: TranscriptPageItem = {
          turnId: row.turn_id,
          seq: lineSeq,
          event: event.kind === "tool.result" ? cutToolResult(event) : event,
        };
        const size = Buffer.byteLength(JSON.stringify(item));
        // A full page names the last event it gave. One more event is
        // left, so the cursor is not null.
        if (
          items.length >= limit ||
          (items.length > 0 && bytes + size > TRANSCRIPT_PAGE_SOFT_MAX_BYTES)
        ) {
          return { items, nextCursor: last };
        }
        items.push(item);
        bytes += size;
        last = `${rowSeq}.${index}`;
      }
    }
    if (rows.length < ROW_BATCH) return { items, nextCursor: null };
    rowFrom = Number(rows.at(-1)?.seq);
    inclusive = false;
  }
}

/**
 * `GET /runner/transcript` on the husk listener (#1086, #1087). Only the
 * turn token of a running seed turn, with the `ref` of that turn, reads the
 * transcript of that turn's thread. An unknown or ended token gets 401. A
 * token of another turn or thread, a wrong ref, or a turn that is not a seed
 * turn gets 404, so that the answer does not say whether a ref exists.
 */
export async function serveTranscript(
  req: Request,
  deps: {
    db: Db;
    log: Logger;
    lookupToken: (token: string) => Promise<TurnTokenClaims | undefined>;
  },
): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  if (req.method !== TRANSCRIPT_ENDPOINT.method) {
    return new Response("Method not allowed.", {
      status: 405,
      headers: { ...headers, allow: TRANSCRIPT_ENDPOINT.method },
    });
  }
  // A browser never reads a transcript here.
  if (req.headers.has("origin")) {
    return new Response("Browsers may not connect here.", {
      status: 403,
      headers,
    });
  }
  const token = /^Bearer (\S+)$/.exec(
    req.headers.get("authorization") ?? "",
  )?.[1];
  const claims = token ? await deps.lookupToken(token) : undefined;
  if (!claims) {
    return new Response("Unknown turn token.", { status: 401, headers });
  }
  const query = TranscriptPageRequestSchema.safeParse(
    Object.fromEntries(new URL(req.url).searchParams),
  );
  if (!query.success) {
    return new Response("Bad query.", { status: 400, headers });
  }
  const turn = await one<{ thread_id: string; seed_ref: string | null }>(
    deps.db,
    "SELECT thread_id, seed_ref FROM turns WHERE id = $1",
    [claims.turnId],
  );
  if (
    !turn?.seed_ref ||
    turn.thread_id !== claims.threadId ||
    !safeEqual(turn.seed_ref, query.data.ref)
  ) {
    return new Response("Not found.", { status: 404, headers });
  }
  const page = await transcriptPage(
    deps.db,
    claims.turnId,
    claims.threadId,
    query.data.limit,
    query.data.after,
  );
  if (page === "bad-cursor") {
    return new Response("Bad cursor.", { status: 400, headers });
  }
  deps.log.info("transcript page", {
    turnId: claims.turnId,
    items: page.items.length,
    more: page.nextCursor !== null,
  });
  return Response.json(page, { headers });
}
