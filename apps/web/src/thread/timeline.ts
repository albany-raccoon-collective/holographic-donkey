import {
  type AgentEvent,
  AgentEventSchema,
  type ResultPart,
  type TranscriptEvent,
  type TranscriptUsage,
  type TurnOutcome,
  turnTranscript,
} from "@holographic-donkey/protocol";

// Turns the agent event stream of one thread into the turns the thread view
// shows. Every message is checked with `AgentEventSchema` first. A
// `turn.event` of either shape becomes `TranscriptEvent` with
// `turnTranscript()`: its `events`, or `fromClaudeCode()` of an old `event`
// (#1060, #1083). Nothing here throws on input: a message that fails the
// check becomes a notice, and a `raw` event is kept as a generic item.

export type ToolResult = {
  output: ResultPart[] | string;
  isError: boolean;
};

export type TimelineItem =
  | { kind: "prompt"; key: string; text: string }
  | { kind: "text"; key: string; text: string }
  | { kind: "thinking"; key: string; text: string }
  | {
      kind: "tool";
      key: string;
      id: string;
      name: string;
      input: Record<string, unknown>;
      result: ToolResult | null;
      /** How long the tool has run, from the last `tool.progress` event. */
      elapsedSeconds?: number;
    }
  /** A `raw` event: an event or content block that the translator does not know. */
  | { kind: "unknown"; key: string; label: string; value: unknown }
  /** The harness ended the turn with an error, such as a rejected credential. */
  | { kind: "error"; key: string; detail: string }
  /** A short status line: a `retry`, a `compaction`, or a `notice`. */
  | { kind: "status"; key: string; text: string };

/** Text that streams in from `part.delta` before its whole `text` or `thinking`. */
export type PartialBlock = {
  partId: string;
  kind: "text" | "thinking";
  text: string;
};

export type TurnStatus = "running" | TurnOutcome["status"];

export type Turn = {
  turnId: string;
  /** Null when the stream started after this turn's `turn.started`. */
  senderUserId: string | null;
  status: TurnStatus;
  /** Set when the turn failed. */
  reason: string | null;
  items: TimelineItem[];
  partial: PartialBlock[];
  /**
   * Token counts for this turn: the usage of its `result`, else the sum of
   * the usage of its `step` events so far.
   */
  usage: TranscriptUsage | null;
  /** True when `usage` came from the `result`, so a later `step` does not add to it. */
  usageFromResult: boolean;
  /** The `partId` of each whole text or thinking block, so a late delta does not show again. */
  doneParts: string[];
};

export type Timeline = {
  turns: Turn[];
  /** Messages that failed `AgentEventSchema`. They are not shown in a turn. */
  invalidCount: number;
};

export const emptyTimeline: Timeline = {
  turns: [],
  invalidCount: 0,
};

/** Checks one message from the server and adds it to the timeline. */
export function applyMessage(timeline: Timeline, message: unknown): Timeline {
  const parsed = AgentEventSchema.safeParse(message);
  if (!parsed.success) {
    return { ...timeline, invalidCount: timeline.invalidCount + 1 };
  }
  return applyEvent(timeline, parsed.data);
}

/** Builds a timeline from a list of messages, such as a thread's history. */
export function buildTimeline(messages: readonly unknown[]): Timeline {
  return messages.reduce<Timeline>(applyMessage, emptyTimeline);
}

function applyEvent(timeline: Timeline, event: AgentEvent): Timeline {
  switch (event.type) {
    case "turn.started": {
      const existing = findTurn(timeline, event.turnId);
      if (existing) {
        return updateTurn(timeline, event.turnId, (turn) => ({
          ...turn,
          senderUserId: event.senderUserId,
        }));
      }
      return {
        ...timeline,
        turns: [
          ...timeline.turns,
          newTurn(event.turnId, event.senderUserId, "running"),
        ],
      };
    }
    case "turn.ended":
      return updateTurn(
        ensureTurn(timeline, event.turnId),
        event.turnId,
        (turn) => ({
          ...turn,
          status: event.outcome.status,
          reason:
            event.outcome.status === "failed" ? event.outcome.reason : null,
          partial: [],
        }),
      );
    case "turn.event":
      return turnTranscript(event).reduce(
        (next, item) => applyTranscriptEvent(next, event.turnId, item),
        ensureTurn(timeline, event.turnId),
      );
  }
}

function applyTranscriptEvent(
  timeline: Timeline,
  turnId: string,
  event: TranscriptEvent,
): Timeline {
  switch (event.kind) {
    case "session":
      // The harness badge is #1068. A reader needs nothing else from it.
      return timeline;
    case "prompt":
      return appendItems(timeline, turnId, (key) => [
        { kind: "prompt", key, text: event.text },
      ]);
    case "text":
    case "thinking": {
      const next = appendItems(timeline, turnId, (key) => [
        { kind: event.kind, key, text: event.text },
      ]);
      // The whole block replaces the partial text streamed for it.
      return updateTurn(next, turnId, (turn) => ({
        ...turn,
        partial: turn.partial.filter((p) => p.partId !== event.partId),
        doneParts: [...turn.doneParts, event.partId],
      }));
    }
    case "part.delta":
      return updateTurn(timeline, turnId, (turn) => {
        if (turn.doneParts.includes(event.partId)) return turn;
        const found = turn.partial.find((p) => p.partId === event.partId);
        const partial = found
          ? turn.partial.map((p) =>
              p === found ? { ...p, text: p.text + event.text } : p,
            )
          : [
              ...turn.partial,
              { partId: event.partId, kind: event.part, text: event.text },
            ];
        return { ...turn, partial };
      });
    case "tool.call":
      return appendItems(timeline, turnId, (key) => [
        {
          kind: "tool",
          key,
          id: event.callId,
          name: event.name,
          input: event.input,
          result: null,
        },
      ]);
    case "tool.progress":
      return applyToolProgress(timeline, turnId, event);
    case "tool.result":
      return updateTurn(timeline, turnId, (turn) =>
        attachToolResult(turn, event.callId, {
          output: event.output,
          isError: event.isError,
        }),
      );
    case "step":
      return updateTurn(timeline, turnId, (turn) =>
        turn.usageFromResult
          ? turn
          : { ...turn, usage: addUsage(turn.usage, event.usage) },
      );
    case "result":
      return applyResult(timeline, turnId, event);
    case "retry":
    case "compaction":
    case "notice": {
      const text = statusText(event);
      return appendItems(timeline, turnId, (key) => [
        { kind: "status", key, text },
      ]);
    }
    case "raw": {
      if (hiddenRaw(event)) return timeline;
      const label = rawLabel(event.type);
      return appendItems(timeline, turnId, (key) => [
        { kind: "unknown", key, label, value: event.value },
      ]);
    }
  }
}

/**
 * True for a `raw` event of a Claude Code line that the web never showed as
 * an item before #1083, so an old thread renders as before: a `system` line
 * (shown as nothing), a `stream_event` (used only for partial text, and no
 * real turn makes it), and a `tool_progress` that does not match its schema
 * (ignored).
 */
function hiddenRaw(event: Extract<TranscriptEvent, { kind: "raw" }>): boolean {
  return (
    event.harness === "claude-code" &&
    (event.type.startsWith("system/") ||
      event.type === "stream_event" ||
      event.type === "tool_progress")
  );
}

/**
 * The label of a `raw` event's generic item. A content block of a Claude
 * Code line, such as `assistant/server_tool_use`, is a "block"; an event is
 * an "event", as before #1083.
 */
function rawLabel(type: string): string {
  const block = /^(?:assistant|user)\/(.+)$/.exec(type);
  return block ? `block ${block[1]}` : `event ${type}`;
}

type StatusEvent = Extract<
  TranscriptEvent,
  { kind: "retry" | "compaction" | "notice" }
>;

/** The text of a status line. */
function statusText(event: StatusEvent): string {
  switch (event.kind) {
    case "retry": {
      const of =
        event.maxAttempts === undefined ? "" : ` of ${event.maxAttempts}`;
      const delay =
        event.delayMs === undefined
          ? ""
          : `, in ${Math.round(event.delayMs / 1000)}s`;
      const reason = event.reason === "" ? "" : `: ${event.reason}`;
      return `Retrying the model call (attempt ${event.attempt}${of}${delay})${reason}`;
    }
    case "compaction": {
      if (event.phase === "start") return "Compacting the context…";
      const parts = [
        event.trigger,
        event.tokensBefore === undefined
          ? undefined
          : `${event.tokensBefore.toLocaleString("en-US")} tokens before`,
      ].filter((part) => part !== undefined && part !== "");
      return parts.length === 0
        ? "Compacted the context"
        : `Compacted the context (${parts.join(", ")})`;
    }
    case "notice":
      return event.text;
  }
}

function addUsage(
  total: TranscriptUsage | null,
  step: TranscriptUsage,
): TranscriptUsage {
  if (total === null) return step;
  const sum = (a?: number, b?: number) =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  const optional = {
    cacheRead: sum(total.cacheRead, step.cacheRead),
    cacheWrite: sum(total.cacheWrite, step.cacheWrite),
    reasoning: sum(total.reasoning, step.reasoning),
  };
  return {
    input: total.input + step.input,
    output: total.output + step.output,
    ...Object.fromEntries(
      Object.entries(optional).filter(([, value]) => value !== undefined),
    ),
  };
}

function applyResult(
  timeline: Timeline,
  turnId: string,
  event: Extract<TranscriptEvent, { kind: "result" }>,
): Timeline {
  const { usage } = event;
  const withUsage =
    usage === undefined
      ? timeline
      : updateTurn(timeline, turnId, (turn) => ({
          ...turn,
          usage,
          usageFromResult: true,
        }));
  if (!event.isError) return withUsage;
  const parts = [event.detail ?? "error"];
  if (event.httpStatus !== undefined) parts.push(`HTTP ${event.httpStatus}`);
  if (event.errorKind !== undefined) parts.push(event.errorKind);
  const detail = parts.join(", ");
  return appendItems(withUsage, turnId, (key) => [
    { kind: "error", key, detail },
  ]);
}

// A `tool.progress` names its tool in one of two fields. Claude Code 2.1.337
// puts the tool's ID in `callId` for a Bash progress event. A heartbeat has
// `<tool ID>-heartbeat-<n>` in `callId` and the tool's ID in `parentCallId`.
// For a match on `parentCallId`, the name check (`title`, from Claude Code's
// `tool_name`) keeps a hook heartbeat (named after its hook) and a
// subagent's tool off the parent's item. Some events, such as an API retry,
// send 0 seconds as a placeholder, so the item keeps the largest value.
function applyToolProgress(
  timeline: Timeline,
  turnId: string,
  event: Extract<TranscriptEvent, { kind: "tool.progress" }>,
): Timeline {
  const seconds = event.elapsedSeconds;
  // A 0-second event, such as `agent_api_retry`, is a placeholder: it would
  // show "running 0s" on a tool that has not reported a time yet.
  if (seconds === undefined || seconds <= 0) return timeline;
  const turn = findTurn(timeline, turnId);
  const index =
    turn?.items.findIndex(
      (item) =>
        item.kind === "tool" &&
        item.result === null &&
        (item.id === event.callId ||
          (item.id === event.parentCallId && item.name === event.title)),
    ) ?? -1;
  if (index === -1) return timeline;
  return updateTurn(timeline, turnId, (current) => ({
    ...current,
    items: current.items.map((item, i) =>
      i === index && item.kind === "tool"
        ? {
            ...item,
            elapsedSeconds: Math.max(item.elapsedSeconds ?? 0, seconds),
          }
        : item,
    ),
  }));
}

function attachToolResult(
  turn: Turn,
  toolUseId: string,
  result: ToolResult,
): Turn {
  const index = turn.items.findIndex(
    (item) => item.kind === "tool" && item.id === toolUseId,
  );
  if (index === -1) {
    // A result for a tool call we did not see: show it on its own.
    return {
      ...turn,
      items: [
        ...turn.items,
        {
          kind: "tool",
          key: `${turn.turnId}.${turn.items.length}`,
          id: toolUseId,
          name: "unknown tool",
          input: {},
          result,
        },
      ],
    };
  }
  const items = turn.items.map((item, i) =>
    i === index && item.kind === "tool" ? { ...item, result } : item,
  );
  return { ...turn, items };
}

function newTurn(
  turnId: string,
  senderUserId: string | null,
  status: TurnStatus,
): Turn {
  return {
    turnId,
    senderUserId,
    status,
    reason: null,
    items: [],
    partial: [],
    usage: null,
    usageFromResult: false,
    doneParts: [],
  };
}

function findTurn(timeline: Timeline, turnId: string): Turn | undefined {
  return timeline.turns.find((turn) => turn.turnId === turnId);
}

function ensureTurn(timeline: Timeline, turnId: string): Timeline {
  if (findTurn(timeline, turnId)) return timeline;
  return {
    ...timeline,
    turns: [...timeline.turns, newTurn(turnId, null, "running")],
  };
}

function updateTurn(
  timeline: Timeline,
  turnId: string,
  change: (turn: Turn) => Turn,
): Timeline {
  return {
    ...timeline,
    turns: timeline.turns.map((turn) =>
      turn.turnId === turnId ? change(turn) : turn,
    ),
  };
}

function appendItems(
  timeline: Timeline,
  turnId: string,
  make: (key: string) => TimelineItem[],
): Timeline {
  return updateTurn(timeline, turnId, (turn) => ({
    ...turn,
    items: [...turn.items, ...make(`${turnId}.${turn.items.length}`)],
  }));
}
