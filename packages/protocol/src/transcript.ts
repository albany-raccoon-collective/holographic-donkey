import { z } from "zod";
import { HarnessSchema } from "./harness.ts";

// The neutral transcript of a turn (#1060, #1082): what the turn did, in one
// shape for each harness. A translator turns each harness line into a list
// of `TranscriptEvent`: `fromClaudeCode()` for Claude Code (in
// `transcript-claude-code.ts`), and one in the runner for each harness that
// needs state (opencode #1066, pi #1069).
//
// The transcript is not the event log of `events.ts`: the log says that a
// turn ended, and the transcript says what the turn did.
//
// Each kind is a strict object. The control plane is always as new as or
// newer than the runners of its husks, so a new field comes with a new
// `PROTOCOL_VERSION` in all readers.

/** The maximum length of a part ID, a tool call ID, and a `parentCallId`. */
export const TRANSCRIPT_ID_MAX_CHARS = 200;

/** The maximum size of the JSON text of a `raw` event's `value` (64 KiB, UTF-8). */
export const TRANSCRIPT_RAW_MAX_BYTES = 64 * 1024;

/** The maximum number of transcript events in one `turn.event`. */
export const TRANSCRIPT_EVENTS_MAX = 64;

const IdSchema = z.string().min(1).max(TRANSCRIPT_ID_MAX_CHARS);
const ShortTextSchema = z.string().max(200);
const CountSchema = z.int().min(0);

/** Token counts of one model call (`step`) or of a turn (`result`). */
export const TranscriptUsageSchema = z.strictObject({
  input: CountSchema,
  output: CountSchema,
  cacheRead: CountSchema.optional(),
  cacheWrite: CountSchema.optional(),
  reasoning: CountSchema.optional(),
});
export type TranscriptUsage = z.infer<typeof TranscriptUsageSchema>;

/** One part of a tool result. An image keeps only its type, not its bytes. */
export const ResultPartSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({
    type: z.literal("image"),
    mimeType: z.string().min(1).max(255),
  }),
]);
export type ResultPart = z.infer<typeof ResultPartSchema>;

/**
 * HD's name for the kind of a tool (#1060 D-Q4). The harness's own tool
 * name stays in `name`, so a reader can match a kind for all harnesses,
 * such as `shell` for `Bash` in Claude Code and `bash` in opencode and pi.
 */
export const ToolKindSchema = z.enum([
  "shell",
  "read",
  "write",
  "edit",
  "search",
  "web",
  "task",
  "mcp",
  "other",
]);
export type ToolKind = z.infer<typeof ToolKindSchema>;

const utf8 = new TextEncoder();

/** The size of `value` as UTF-8 JSON text, or Infinity if it is not JSON. */
export function rawValueBytes(value: unknown): number {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
  if (text === undefined) return Number.POSITIVE_INFINITY;
  return utf8.encode(text).length;
}

// Each event has these fields.
const common = {
  /** The tool call of the subagent that made this event, or null for the main agent. */
  parentCallId: IdSchema.nullable(),
};

/** The harness session of the turn. Replaces Claude Code `system/init`. */
export const TranscriptSessionSchema = z.strictObject({
  kind: z.literal("session"),
  ...common,
  harness: HarnessSchema,
  /** The version of the harness, or null if it did not say. */
  harnessVersion: z.string().min(1).max(64).nullable(),
  /** The harness session to resume in the next turn. */
  sessionId: IdSchema,
  /** The model of the session, or null if the harness did not say. */
  model: z.string().min(1).max(200).nullable(),
});

/** The text that the sender sent, as the harness echoes it. */
export const TranscriptPromptSchema = z.strictObject({
  kind: z.literal("prompt"),
  ...common,
  text: z.string(),
});

/** A whole block of assistant text. `partId` is unique in the turn. */
export const TranscriptTextSchema = z.strictObject({
  kind: z.literal("text"),
  ...common,
  partId: IdSchema,
  text: z.string(),
});

/** A whole block of thinking. `redacted` is true if the model hid the text. */
export const TranscriptThinkingSchema = z.strictObject({
  kind: z.literal("thinking"),
  ...common,
  partId: IdSchema,
  text: z.string(),
  redacted: z.boolean().optional(),
});

/**
 * Streaming only: a piece of a text or thinking block that is not whole yet.
 * The whole block follows as `text` or `thinking` with the same `partId`.
 */
export const TranscriptPartDeltaSchema = z.strictObject({
  kind: z.literal("part.delta"),
  ...common,
  partId: IdSchema,
  part: z.enum(["text", "thinking"]),
  text: z.string(),
});

/** A tool call with its whole input. */
export const TranscriptToolCallSchema = z.strictObject({
  kind: z.literal("tool.call"),
  ...common,
  callId: IdSchema,
  /** The harness's own name of the tool, such as `Bash`. */
  name: z.string().min(1).max(200),
  toolKind: ToolKindSchema,
  input: z.record(z.string(), z.unknown()),
});

/** A running tool: the seconds it has run, a title, or partial output. */
export const TranscriptToolProgressSchema = z.strictObject({
  kind: z.literal("tool.progress"),
  ...common,
  callId: IdSchema,
  elapsedSeconds: z.int().min(0).optional(),
  title: ShortTextSchema.optional(),
  output: z.string().optional(),
});

/** The result of a tool call. */
export const TranscriptToolResultSchema = z.strictObject({
  kind: z.literal("tool.result"),
  ...common,
  callId: IdSchema,
  output: z.union([z.string(), z.array(ResultPartSchema)]),
  isError: z.boolean(),
});

/** One model call ended: its usage and why it stopped. */
export const TranscriptStepSchema = z.strictObject({
  kind: z.literal("step"),
  ...common,
  model: z.string().min(1).max(200).optional(),
  usage: TranscriptUsageSchema,
  stopReason: ShortTextSchema.optional(),
});

/** The harness retries a model call. */
export const TranscriptRetrySchema = z.strictObject({
  kind: z.literal("retry"),
  ...common,
  /** The attempt that comes next, from 1. */
  attempt: z.int().min(1),
  maxAttempts: z.int().min(1).optional(),
  delayMs: z.number().min(0).optional(),
  reason: z.string().max(2000),
});

/** The harness compacts the context of the session. */
export const TranscriptCompactionSchema = z.strictObject({
  kind: z.literal("compaction"),
  ...common,
  phase: z.enum(["start", "end"]),
  /** What started the compaction, such as `auto` or `manual`. */
  trigger: ShortTextSchema.optional(),
  /** The tokens of the context before the compaction. */
  tokensBefore: CountSchema.optional(),
});

/** A short status line from the harness that a reader can need. */
export const TranscriptNoticeSchema = z.strictObject({
  kind: z.literal("notice"),
  ...common,
  text: z.string().max(2000),
});

/** The end of the turn as the harness sees it. Replaces Claude Code `result`. */
export const TranscriptResultSchema = z.strictObject({
  kind: z.literal("result"),
  ...common,
  isError: z.boolean(),
  /** The last answer of the turn. */
  text: z.string().optional(),
  usage: TranscriptUsageSchema.optional(),
  /** The kind of the error, such as `authentication_error`. */
  errorKind: ShortTextSchema.optional(),
  /** The HTTP status of a failed model call. */
  httpStatus: z.int().min(100).max(599).optional(),
  /** Why the turn ended, such as `api_error`, as the harness says it. */
  detail: z.string().max(2000).optional(),
});

/**
 * An event that the translator does not know (#1060 D-Q3), kept for a
 * generic item. `type` is the harness's event type, with the subtype or the
 * block type after a `/`, such as `system/hook_started`. The JSON text of
 * `value` is at most `TRANSCRIPT_RAW_MAX_BYTES`. A translator cuts a larger
 * value with `rawEvent()`, which sets `truncated`.
 */
export const TranscriptRawSchema = z
  .strictObject({
    kind: z.literal("raw"),
    ...common,
    harness: HarnessSchema,
    type: z.string().min(1).max(200),
    value: z.unknown(),
    /** True if `value` is the cut start of the JSON text of the original value. */
    truncated: z.literal(true).optional(),
  })
  .refine((event) => rawValueBytes(event.value) <= TRANSCRIPT_RAW_MAX_BYTES, {
    message: `The JSON text of value must be at most ${TRANSCRIPT_RAW_MAX_BYTES} bytes.`,
    path: ["value"],
  });

/** One event of a turn's transcript. */
export const TranscriptEventSchema = z.discriminatedUnion("kind", [
  TranscriptSessionSchema,
  TranscriptPromptSchema,
  TranscriptTextSchema,
  TranscriptThinkingSchema,
  TranscriptPartDeltaSchema,
  TranscriptToolCallSchema,
  TranscriptToolProgressSchema,
  TranscriptToolResultSchema,
  TranscriptStepSchema,
  TranscriptRetrySchema,
  TranscriptCompactionSchema,
  TranscriptNoticeSchema,
  TranscriptResultSchema,
  TranscriptRawSchema,
]);
export type TranscriptEvent = z.infer<typeof TranscriptEventSchema>;
export type TranscriptEventKind = TranscriptEvent["kind"];

/**
 * A `raw` event that always parses. If the JSON text of `value` is over
 * `TRANSCRIPT_RAW_MAX_BYTES`, or `value` is not JSON, the event keeps the
 * longest start of that JSON text that fits, as a string, with
 * `truncated: true`. A `type` over 200 characters is cut, and a
 * `parentCallId` that is not a valid ID becomes null.
 */
export function rawEvent(
  harness: z.infer<typeof HarnessSchema>,
  type: string,
  value: unknown,
  parentCallId: string | null = null,
): z.infer<typeof TranscriptRawSchema> {
  const base = {
    kind: "raw" as const,
    parentCallId: IdSchema.safeParse(parentCallId).success
      ? parentCallId
      : null,
    harness,
    type: type.length === 0 ? "unknown" : type.slice(0, 200),
  };
  if (rawValueBytes(value) <= TRANSCRIPT_RAW_MAX_BYTES) {
    return { ...base, value };
  }
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  // The longest start of `text` whose JSON text fits. JSON escapes make the
  // size grow faster than the length, so search for it.
  let low = 0;
  let high = Math.min(text.length, TRANSCRIPT_RAW_MAX_BYTES);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (rawValueBytes(text.slice(0, middle)) <= TRANSCRIPT_RAW_MAX_BYTES) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return { ...base, value: text.slice(0, low), truncated: true };
}
