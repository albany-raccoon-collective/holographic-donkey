import {
  type AgentEvent,
  type ClaudeCodeEvent,
  cutToolResult,
  MASKED,
  type RunnerTurnEvent,
  type TranscriptEvent,
  type TranscriptToolResult,
  type TranscriptTurnEvent,
  turnTranscript,
} from "@holographic-donkey/protocol";

// The neutral transcript in the control plane (#1060 part 3, #1084).
//
// - Ingest: the server stores each `turn.event` in the `events` shape. A line
//   of an old runner (`event`, one Claude Code event) goes through
//   `fromClaudeCode()` first.
// - Old rows stay as they are (#1060 D-Q1 M3). Each reader reads a stored
//   row through `storedTranscript()`, so it sees only the `events` shape.
// - A row stored before #1086 can hold a `tool.result` over
//   `TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES`. `storedTranscript()` cuts it on read
//   (#1128), so it parses with `AgentEventSchema`. The stored text is
//   already masked, so the cut removes only text. A cut that splits a
//   `[secret]` mark drops the part of the mark that stays.
// - `part.delta` events are never stored. The server masks them and sends
//   them only to browsers, through `DeltaBuffers` (#1085).

/**
 * The transcript events to store for one runner `turn.event`: its `events`,
 * or `fromClaudeCode()` of its `event`, without `part.delta` events. Empty
 * if the line gives no event to store.
 */
export function ingestTranscript(event: RunnerTurnEvent): TranscriptEvent[] {
  return turnTranscript(event).filter((item) => item.kind !== "part.delta");
}

/**
 * A stored `turn_events` row as the readers see it (#1060 D-Q1 M3): a
 * `turn.event` of the old shape becomes the `events` shape through
 * `fromClaudeCode()`, and other events stay as they are. Undefined for an
 * old `turn.event` that gives no event, such as Claude Code `system/status`.
 */
export function storedTranscript(stored: unknown): AgentEvent | undefined {
  const event = (
    typeof stored === "string" ? JSON.parse(stored) : stored
  ) as AgentEvent;
  if (event?.type !== "turn.event") return event;
  if (!("event" in event)) {
    if (!Array.isArray(event.events)) return event;
    return { ...event, events: event.events.map(cutStored) };
  }
  const events = turnTranscript(event as { event: ClaudeCodeEvent }).map(
    cutStored,
  );
  if (events.length === 0) return undefined;
  const translated: TranscriptTurnEvent = {
    type: "turn.event",
    turnId: event.turnId,
    ...(event.seq !== undefined && { seq: event.seq }),
    events,
  };
  return translated;
}

/**
 * A stored transcript event with its `tool.result` output cut to
 * `TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES` (#1128). Other events stay as they are.
 */
function cutStored(event: TranscriptEvent): TranscriptEvent {
  if (event.kind !== "tool.result") return event;
  const cut = cutToolResult(event);
  return cut.truncated ? withoutCutMark(cut) : cut;
}

/**
 * A cut `tool.result` without a start of `MASKED` at the end of its cut
 * text. The mask ran on the whole text before the cut, so a cut in a mark
 * leaves a part such as `[sec`. The part is dropped, so a reader sees a
 * whole mark or none.
 */
function withoutCutMark(event: TranscriptToolResult): TranscriptToolResult {
  const { output } = event;
  if (typeof output === "string") {
    const text = dropMarkStart(output);
    return text === output ? event : { ...event, output: text };
  }
  const last = output.at(-1);
  if (last?.type !== "text") return event;
  const text = dropMarkStart(last.text);
  if (text === last.text) return event;
  return { ...event, output: [...output.slice(0, -1), { type: "text", text }] };
}

/** `text` without a tail that is a start, shorter than the whole, of `MASKED`. */
function dropMarkStart(text: string): string {
  for (let length = MASKED.length - 1; length > 0; length--) {
    if (text.endsWith(MASKED.slice(0, length))) {
      return text.slice(0, -length);
    }
  }
  return text;
}

/** The transcript events of a stored row, or none if it is not a `turn.event`. */
export function transcriptOf(stored: unknown): TranscriptEvent[] {
  const event = storedTranscript(stored);
  return event?.type === "turn.event" && "events" in event ? event.events : [];
}
