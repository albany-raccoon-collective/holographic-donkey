import {
  type AgentEvent,
  type ClaudeCodeEvent,
  type RunnerTurnEvent,
  type TranscriptEvent,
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
  if (event?.type !== "turn.event" || !("event" in event)) return event;
  const events = turnTranscript(event as { event: ClaudeCodeEvent });
  if (events.length === 0) return undefined;
  const translated: TranscriptTurnEvent = {
    type: "turn.event",
    turnId: event.turnId,
    ...(event.seq !== undefined && { seq: event.seq }),
    events,
  };
  return translated;
}

/** The transcript events of a stored row, or none if it is not a `turn.event`. */
export function transcriptOf(stored: unknown): TranscriptEvent[] {
  const event = storedTranscript(stored);
  return event?.type === "turn.event" && "events" in event ? event.events : [];
}
