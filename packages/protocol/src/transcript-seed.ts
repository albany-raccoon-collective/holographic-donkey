import { z } from "zod";
import { HarnessSchema } from "./harness.ts";
import { IdSchema } from "./projects.ts";
import { TranscriptEventSchema } from "./transcript.ts";

// A seed turn (#1061 part 1, #1086): the first turn of a thread in a harness
// after a switch of its harness, or after its backup was lost. The runner
// rebuilds a new session of the turn's harness from the HD transcript of the
// thread, then runs the turn in that session.
//
// - `turn.start` has `seed` (`TurnSeedSchema`). Absent means no seed.
// - The runner gets the transcript from the control plane with
//   `TRANSCRIPT_ENDPOINT`, page by page, with the turn token of the turn,
//   because a transcript can be many MB. It does not come in `turn.start`.
// - The runner leaves out every `thinking` block (#1061 Q2 A), maps each tool
//   call by `toolKind` (Q3 A), and, if the old harness compacted, writes the
//   last `compaction` summary and the events after it.

/**
 * The opaque reference of the transcript to seed from. The control plane
 * makes it for one seed turn, and accepts it only with the turn token of that
 * turn. The runner only gives it back in `TRANSCRIPT_ENDPOINT`.
 */
export const TranscriptRefSchema = z.string().min(1).max(200);

/**
 * The `seed` of a `turn.start`: the runner rebuilds the session from the
 * transcript before it runs the turn. `fromHarness` is the harness that made
 * the transcript, or the last part of it. It can be the turn's own harness,
 * as after a lost backup. With a seed, the control plane sends
 * `resumeSessionId: null`, and the runner ignores `resumeSessionId`.
 */
export const TurnSeedSchema = z.strictObject({
  fromHarness: HarnessSchema,
  transcriptRef: TranscriptRefSchema,
});
export type TurnSeed = z.infer<typeof TurnSeedSchema>;

/**
 * The control plane endpoint that gives the runner the transcript of a seed
 * turn: the events of the thread's turns before the seed turn, one page for
 * each request. The request has the header
 * `Authorization: Bearer <turn token>` of the seed turn, and the query of
 * `TranscriptPageRequestSchema`. The answer is `TranscriptPageSchema` as JSON.
 * A token of another turn, or a turn that is not a seed turn with this
 * `ref`, gets 404, so that the answer does not say whether a ref exists.
 */
export const TRANSCRIPT_ENDPOINT = {
  method: "GET",
  path: "/runner/transcript",
} as const;

/** The default number of events in one transcript page. */
export const TRANSCRIPT_PAGE_DEFAULT_LIMIT = 500;

/** The maximum number of events in one transcript page. */
export const TRANSCRIPT_PAGE_MAX_LIMIT = 2000;

/**
 * The size of a page's JSON text (8 MiB) after which the control plane ends
 * the page early. A page always has at least one event, if one is left, so a
 * reader always moves forward. One event is at most about
 * `TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES` plus its other fields.
 */
export const TRANSCRIPT_PAGE_SOFT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * An opaque cursor of a transcript page. The reader gives back the
 * `nextCursor` of the last page, as it is.
 */
export const TranscriptCursorSchema = z.string().min(1).max(200);

/**
 * The query of `TRANSCRIPT_ENDPOINT`. Without `after`, the page starts at
 * the first event of the transcript. The values are strings in the URL;
 * `limit` is coerced to a number.
 */
export const TranscriptPageRequestSchema = z.strictObject({
  ref: TranscriptRefSchema,
  after: TranscriptCursorSchema.optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(TRANSCRIPT_PAGE_MAX_LIMIT)
    .default(TRANSCRIPT_PAGE_DEFAULT_LIMIT),
});
export type TranscriptPageRequest = z.input<typeof TranscriptPageRequestSchema>;

/**
 * One event of a transcript page, with its place: the turn, and the `seq` of
 * the `turn.event` that it came from. One `seq` can give more than one event,
 * in the order of the line.
 *
 * - `seq` 0 is the turn's own text (#1142). The control plane puts one item
 *   `{ turnId, seq: 0, event: { kind: "prompt", parentCallId: null, text } }`
 *   first in each turn of the page. `text` is the `turn.start.text` that the
 *   control plane sent for that turn.
 * - Items with `seq` 1 and higher are the stored `turn.event` rows.
 * - The runner does not turn on `--replay-user-messages`, or another echo of
 *   the prompt by the harness, for the seed. Thus the prompt is not in the
 *   transcript two times.
 */
export const TranscriptPageItemSchema = z.strictObject({
  turnId: IdSchema,
  seq: z.int().min(0),
  event: TranscriptEventSchema,
});
export type TranscriptPageItem = z.infer<typeof TranscriptPageItemSchema>;

/**
 * The answer of `TRANSCRIPT_ENDPOINT`: the events of the transcript in order.
 * The oldest turn is first. In each turn, the `seq` 0 item is first, then the
 * events by `seq`. A turn with no stored events still has its `seq` 0 item.
 * The control plane reads each
 * stored row through `storedTranscript()`, drops `part.delta`, and cuts each
 * `tool.result` with `cutToolResult()`, so every event parses.
 *
 * - `nextCursor`: give it as `after` for the next page, or null if this page
 *   has the last event of the transcript.
 */
export const TranscriptPageSchema = z.strictObject({
  items: z.array(TranscriptPageItemSchema).max(TRANSCRIPT_PAGE_MAX_LIMIT),
  nextCursor: TranscriptCursorSchema.nullable(),
});
export type TranscriptPage = z.infer<typeof TranscriptPageSchema>;
