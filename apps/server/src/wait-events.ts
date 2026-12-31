import {
  eventQuote,
  formatEventLines,
  type HdEvent,
  type WaitEventsResult,
  WaitEventsResultSchema,
  type WaitEventsToolInputSchema,
} from "@holographic-donkey/protocol";
import type { z } from "zod";
import { one } from "./db.ts";
import { lastSeq, oldestSeq, readVisibleEvents } from "./event-log.ts";
import { notFound } from "./http.ts";
import type { Services } from "./services.ts";
import { usableThread } from "./thread-access.ts";

// `wait_events` (#1036 Q3, #1045): the long-poll read of the event log for
// a client outside HD, such as an orchestrator with an MCP token. It is the
// `peer_receive` pattern: a wait on the in-memory `EventFeed` of `Wakes`,
// which each sequence run wakes, then one more read. The server moves no
// cursor: the client gives `after`, and keeps the `cursor` of the answer.

type Input = z.output<typeof WaitEventsToolInputSchema>;

/** The end of a text that the answer made shorter to fit the cap. */
const CUT_MARK = "…[cut]";

/**
 * Room in the cap for the numbers of the answer, such as `cursor`, and the
 * fields that `callTool` adds.
 */
const MARGIN = 200;

/**
 * The events after `input.after` that `userId` can read now, or after a
 * wait of up to `input.timeoutSeconds` for one. The access check is the
 * check of `read_events`, for each event at the time of the answer
 * (`readVisibleEvents`). A thread in `threadIds` or the project
 * `projectId` that the user cannot read gives `not-found`. The answer fits
 * `maxChars` both as JSON and as text (`waitEventsText`): it then has
 * fewer events, and `cursor` is the seq of its last event.
 */
export async function waitEvents(
  s: Services,
  userId: string,
  input: Input,
  maxChars: number,
): Promise<WaitEventsResult> {
  for (const threadId of input.threadIds ?? []) {
    await usableThread(s.db, userId, threadId, "read");
  }
  if (input.projectId !== undefined) {
    const project = await one(
      s.db,
      "SELECT 1 FROM projects WHERE id = $1 AND owner_user_id = $2 AND deleted_at IS NULL",
      [input.projectId, userId],
    );
    if (!project) throw notFound();
  }
  const botLogin = s.github?.botLogin;
  const deadline = Date.now() + input.timeoutSeconds * 1000;
  let after = input.after === "now" ? await lastSeq(s.db) : input.after;
  let expired: boolean | undefined;
  for (;;) {
    // Before the read, so that no event falls between the read and the wait.
    const wait = s.wakes.feed.next();
    try {
      // Each seq up to `upTo` is visible now: one transaction gives seqs,
      // under a row lock, and commits them before the next one.
      const upTo = await lastSeq(s.db);
      if (expired === undefined) {
        const oldest = await oldestSeq(s.db);
        expired = after < upTo && (oldest === null || oldest > after + 1);
      }
      const read = await readVisibleEvents(s.db, {
        userId,
        after,
        upTo,
        limit: input.limit,
        threadIds: input.threadIds,
        projectId: input.projectId,
        kinds: input.kinds,
        botLogin,
      });
      if (read.rows === input.limit) {
        // The read stopped at the limit: more events can be after it.
        return fit(read.events, read.lastSeq, true, expired, maxChars);
      }
      const cursor = Math.max(after, upTo);
      if (read.events.length > 0 || expired || Date.now() >= deadline) {
        const more = (await lastSeq(s.db)) > cursor;
        return fit(read.events, cursor, more, expired, maxChars);
      }
      // No event that the user can read: skip the read ones, and wait.
      after = cursor;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        wait.woken,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, deadline - Date.now());
        }),
      ]);
      clearTimeout(timer);
    } finally {
      wait.cancel();
    }
  }
}

/**
 * The answer with the longest first part of `events` whose JSON and text
 * both fit `maxChars`. If only a part fits, `cursor` is the seq of its
 * last event and `more` is true. If the first event alone does not fit,
 * its text is cut, so that an answer always moves forward.
 */
function fit(
  events: HdEvent[],
  cursor: number,
  more: boolean,
  expired: boolean,
  maxChars: number,
): WaitEventsResult {
  const budget = maxChars - MARGIN;
  const page = (kept: HdEvent[]): WaitEventsResult =>
    kept.length === events.length
      ? { events: kept, cursor, more, expired }
      : {
          events: kept,
          cursor: (kept.at(-1) as HdEvent).seq,
          more: true,
          expired,
        };
  const fits = (result: WaitEventsResult) =>
    JSON.stringify(result).length <= budget &&
    waitEventsText(result).length <= budget;
  if (fits(page(events))) return WaitEventsResultSchema.parse(page(events));
  // The most events that fit: `low` fit, `high` do not.
  let low = 0;
  let high = events.length;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (fits(page(events.slice(0, mid)))) low = mid;
    else high = mid;
  }
  if (low > 0) return WaitEventsResultSchema.parse(page(events.slice(0, low)));
  const first = events[0] as HdEvent;
  let keep = 0;
  let over = textOf(first)?.length ?? 0;
  while (over - keep > 1) {
    const mid = Math.floor((keep + over) / 2);
    if (fits(page([cutText(first, mid)]))) keep = mid;
    else over = mid;
  }
  return WaitEventsResultSchema.parse(page([cutText(first, keep)]));
}

/** The free text of an event: a quote, or a notice message. */
function textOf(event: HdEvent): string | null {
  if (event.kind === "thread.notice") return event.message;
  if ("author" in event && event.author.trust !== "outside") {
    return event.author.text;
  }
  return null;
}

/** The event with its free text cut to `max` UTF-16 units and `CUT_MARK`. */
function cutText(event: HdEvent, max: number): HdEvent {
  const text = textOf(event);
  if (text === null || text.length <= max) return event;
  const code = text.charCodeAt(max - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? max - 1 : max;
  const cut = text.slice(0, Math.max(0, end)) + CUT_MARK;
  if (event.kind === "thread.notice") return { ...event, message: cut };
  if ("author" in event && event.author.trust !== "outside") {
    return { ...event, author: { ...event.author, text: cut } } as HdEvent;
  }
  return event;
}

/**
 * The text block of a `wait_events` answer. The server writes each line.
 * Text from GitHub and Discord is only between the boundary lines of
 * `formatEventLines`, with a new random boundary for each answer; an
 * outside or unlinked author gives only the kind, the link, and the mark.
 */
export function waitEventsText(result: WaitEventsResult): string {
  const head = [
    `cursor: ${result.cursor}`,
    `more: ${result.more}`,
    `expired: ${result.expired}`,
    `events: ${result.events.length}`,
    "Give cursor as after in the next call. Drop an event whose seq you already have.",
  ];
  if (result.events.length === 0) return head.join("\n");
  const quotes = result.events.map(eventQuote);
  let boundary = newBoundary();
  // A boundary in a quote would end the quote early: take a new one.
  while (quotes.some((quote) => quote?.includes(boundary))) {
    boundary = newBoundary();
  }
  return [...head, "", ...formatEventLines(result.events, boundary)].join("\n");
}

const newBoundary = () => crypto.randomUUID().replaceAll("-", "");
