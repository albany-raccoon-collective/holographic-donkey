import { z } from "zod";
import {
  AssistantEventSchema,
  type ClaudeCodeEvent,
  type ContentBlock,
  ResultEventSchema,
  SystemInitEventSchema,
  type Usage,
  UserEventSchema,
} from "./agent-events.ts";
import {
  cutToolResult,
  type ResultPart,
  rawEvent,
  type ToolKind,
  TRANSCRIPT_EVENTS_MAX,
  TRANSCRIPT_ID_MAX_CHARS,
  type TranscriptEvent,
  TranscriptEventSchema,
  type TranscriptUsage,
} from "./transcript.ts";

// `fromClaudeCode()`: one Claude Code 2.1.337 stream-json line to the neutral
// transcript (#1060, #1082), by the Claude Code column of the mapping table
// in https://github.com/albany-raccoon-collective/holographic-donkey/issues/1060#issuecomment-8243925588.
// It is pure and has no state: each `assistant` line holds whole content
// blocks, so no line needs a field of an earlier line. The runner uses it for
// new lines, and the server and the web use it for the stored lines of the
// old `turn.event` shape (#1060 D-Q1 M3).

const HARNESS = "claude-code";

/**
 * The `toolKind` of a Claude Code tool name (#1060 D-Q4). A name that this
 * map does not know is `other`.
 */
export function claudeCodeToolKind(name: string): ToolKind {
  if (name.startsWith("mcp__")) return "mcp";
  return Object.hasOwn(CLAUDE_CODE_TOOL_KINDS, name)
    ? (CLAUDE_CODE_TOOL_KINDS[name] ?? "other")
    : "other";
}

const CLAUDE_CODE_TOOL_KINDS: Partial<Record<string, ToolKind>> = {
  Bash: "shell",
  BashOutput: "shell",
  KillShell: "shell",
  Read: "read",
  NotebookRead: "read",
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Glob: "search",
  Grep: "search",
  LS: "search",
  WebFetch: "web",
  WebSearch: "web",
  Task: "task",
  Agent: "task",
};

/** `system/compact_boundary`: Claude Code compacted the context. */
const CompactBoundarySchema = z.looseObject({
  type: z.literal("system"),
  subtype: z.literal("compact_boundary"),
  compact_metadata: z
    .looseObject({
      trigger: z.string().optional(),
      pre_tokens: z.int().min(0).optional(),
    })
    .optional(),
});

/**
 * `system/api_retry`: Claude Code retries a model call. These fields are not
 * verified on a real 2.1.337 turn (#1060 "Not verified"), so a line that does
 * not match maps to `raw`.
 */
const ApiRetrySchema = z.looseObject({
  type: z.literal("system"),
  subtype: z.literal("api_retry"),
  attempt: z.int().min(1),
  max_retries: z.int().min(1).optional(),
  retry_delay_ms: z.number().min(0).optional(),
  error_status: z.int().nullable().optional(),
  error: z.string().optional(),
});

/** `tool_progress`: a running tool reports how long it has run. */
const ToolProgressSchema = z.looseObject({
  type: z.literal("tool_progress"),
  tool_use_id: z.string().min(1).max(TRANSCRIPT_ID_MAX_CHARS),
  tool_name: z.string().optional(),
  elapsed_time_seconds: z.number().optional(),
});

/**
 * The transcript events of one Claude Code stream-json line.
 *
 * - An unknown `type`, an unknown `system` subtype, a `stream_event`, and an
 *   unknown content block give a `raw` event. A known `type` that does not
 *   match its schema also gives `raw`.
 * - `system/status` gives no event, because a reader needs nothing from it.
 *   A runner sends no `turn.event` for a line that gives no event.
 * - A `user` line gives one event for each content block, so 2 `tool_result`
 *   blocks give 2 `tool.result` events.
 * - The `partId` of a text or thinking block is the line's `uuid` (else the
 *   message ID) and the block's index in the line. Claude Code sends each
 *   block of one message in its own line, so the message ID alone is not
 *   unique in the turn.
 * - A `tool_progress` gives the tool's name as `title`. A heartbeat has
 *   `<tool ID>-heartbeat-<n>` in `tool_use_id` and the tool's ID in
 *   `parent_tool_use_id`, and these stay as `callId` and `parentCallId`.
 *
 * The result always passes `TranscriptEventSchema` and has at most
 * `TRANSCRIPT_EVENTS_MAX` events. If a translated event does not pass, or
 * there are more, the line gives one `raw` event with the whole line.
 */
export function fromClaudeCode(event: ClaudeCodeEvent): TranscriptEvent[] {
  const events = translate(event);
  if (
    events.length <= TRANSCRIPT_EVENTS_MAX &&
    events.every((item) => TranscriptEventSchema.safeParse(item).success)
  ) {
    return events;
  }
  return [wholeLine(event)];
}

function translate(event: ClaudeCodeEvent): TranscriptEvent[] {
  switch (event.type) {
    case "system":
      return fromSystem(event);
    case "assistant":
      return fromAssistant(event);
    case "user":
      return fromUser(event);
    case "result":
      return fromResult(event);
    case "tool_progress":
      return fromToolProgress(event);
    default:
      // `stream_event` too: no real turn makes it (the runner does not pass
      // `--include-partial-messages`), and its deltas need state.
      return [wholeLine(event)];
  }
}

function parentOf(event: object): string | null {
  const parent = (event as { parent_tool_use_id?: unknown }).parent_tool_use_id;
  return typeof parent === "string" &&
    parent.length > 0 &&
    parent.length <= TRANSCRIPT_ID_MAX_CHARS
    ? parent
    : null;
}

/** One `raw` event that keeps the whole line. */
function wholeLine(event: ClaudeCodeEvent): TranscriptEvent {
  const type =
    event.type === "system" && typeof event.subtype === "string"
      ? `system/${event.subtype}`
      : String(event.type);
  return rawEvent(HARNESS, type, event, parentOf(event));
}

function fromSystem(event: ClaudeCodeEvent): TranscriptEvent[] {
  switch (event.subtype) {
    case "init": {
      const init = SystemInitEventSchema.safeParse(event);
      if (!init.success) return [wholeLine(event)];
      const { claude_code_version: version, model } = init.data;
      return [
        {
          kind: "session",
          parentCallId: null,
          harness: HARNESS,
          harnessVersion: version ? version : null,
          sessionId: init.data.session_id,
          model: model ? model : null,
        },
      ];
    }
    case "status":
      return [];
    case "compact_boundary": {
      const compact = CompactBoundarySchema.safeParse(event);
      if (!compact.success) return [wholeLine(event)];
      const metadata = compact.data.compact_metadata;
      return [
        {
          kind: "compaction",
          parentCallId: null,
          phase: "end",
          ...(metadata?.trigger !== undefined && {
            trigger: metadata.trigger.slice(0, 200),
          }),
          ...(metadata?.pre_tokens !== undefined && {
            tokensBefore: metadata.pre_tokens,
          }),
        },
      ];
    }
    case "api_retry": {
      const retry = ApiRetrySchema.safeParse(event);
      if (!retry.success) return [wholeLine(event)];
      const { attempt, max_retries, retry_delay_ms, error, error_status } =
        retry.data;
      const reason =
        error ??
        (typeof error_status === "number" ? `HTTP ${error_status}` : "");
      return [
        {
          kind: "retry",
          parentCallId: null,
          attempt,
          ...(max_retries !== undefined && { maxAttempts: max_retries }),
          ...(retry_delay_ms !== undefined && { delayMs: retry_delay_ms }),
          reason: reason.slice(0, 2000),
        },
      ];
    }
    default:
      return [wholeLine(event)];
  }
}

function fromAssistant(event: ClaudeCodeEvent): TranscriptEvent[] {
  const assistant = AssistantEventSchema.safeParse(event);
  if (!assistant.success) return [wholeLine(event)];
  const { message } = assistant.data;
  const parentCallId = parentOf(assistant.data);
  const uuid = assistant.data.uuid;
  const partBase =
    typeof uuid === "string" && uuid.length > 0 ? uuid : message.id;
  return message.content.map((block, index): TranscriptEvent => {
    const partId = `${partBase}.${index}`;
    if (block.type === "text" && typeof block.text === "string") {
      return { kind: "text", parentCallId, partId, text: block.text };
    }
    if (block.type === "thinking" && typeof block.thinking === "string") {
      return { kind: "thinking", parentCallId, partId, text: block.thinking };
    }
    if (block.type === "redacted_thinking") {
      return {
        kind: "thinking",
        parentCallId,
        partId,
        text: "",
        redacted: true,
      };
    }
    if (isToolUse(block)) {
      return {
        kind: "tool.call",
        parentCallId,
        callId: block.id,
        name: block.name,
        toolKind: claudeCodeToolKind(block.name),
        input: block.input,
      };
    }
    return rawEvent(HARNESS, `assistant/${block.type}`, block, parentCallId);
  });
}

function fromUser(event: ClaudeCodeEvent): TranscriptEvent[] {
  const user = UserEventSchema.safeParse(event);
  if (!user.success) return [wholeLine(event)];
  const parentCallId = parentOf(user.data);
  const { content } = user.data.message;
  if (typeof content === "string") {
    return [{ kind: "prompt", parentCallId, text: content }];
  }
  return content.map((block): TranscriptEvent => {
    if (block.type === "text" && typeof block.text === "string") {
      return { kind: "prompt", parentCallId, text: block.text };
    }
    if (isToolResult(block)) {
      return cutToolResult({
        kind: "tool.result",
        parentCallId,
        callId: block.tool_use_id,
        output:
          typeof block.content === "string"
            ? block.content
            : block.content.map(resultPart),
        isError: block.is_error === true,
      });
    }
    return rawEvent(HARNESS, `user/${block.type}`, block, parentCallId);
  });
}

/**
 * One block of a `tool_result` as a `ResultPart`. An image keeps only its
 * media type. A block of another type becomes a text part with its type in
 * brackets, such as `[document]`, so the reader sees that a part was there.
 */
function resultPart(block: { type: string } & Record<string, unknown>) {
  if (block.type === "text" && typeof block.text === "string") {
    return { type: "text", text: block.text } satisfies ResultPart;
  }
  if (block.type === "image") {
    const source = block.source as { media_type?: unknown } | undefined;
    const mimeType =
      typeof source?.media_type === "string" &&
      source.media_type.length > 0 &&
      source.media_type.length <= 255
        ? source.media_type
        : "application/octet-stream";
    return { type: "image", mimeType } satisfies ResultPart;
  }
  return { type: "text", text: `[${block.type}]` } satisfies ResultPart;
}

function fromResult(event: ClaudeCodeEvent): TranscriptEvent[] {
  const result = ResultEventSchema.safeParse(event);
  if (!result.success) return [wholeLine(event)];
  const { data } = result;
  const status = data.api_error_status;
  const errorKind = data.api_error_type;
  return [
    {
      kind: "result",
      parentCallId: null,
      isError: data.is_error,
      ...(data.result !== undefined && { text: data.result }),
      usage: usageOf(data.usage),
      ...(typeof errorKind === "string" &&
        errorKind.length > 0 && { errorKind: errorKind.slice(0, 200) }),
      ...(typeof status === "number" &&
        status >= 100 &&
        status <= 599 && { httpStatus: status }),
      ...(data.terminal_reason !== undefined && {
        detail: data.terminal_reason.slice(0, 2000),
      }),
    },
  ];
}

function usageOf(usage: Usage): TranscriptUsage {
  return {
    input: usage.input_tokens,
    output: usage.output_tokens,
    ...(usage.cache_read_input_tokens !== undefined && {
      cacheRead: usage.cache_read_input_tokens,
    }),
    ...(usage.cache_creation_input_tokens !== undefined && {
      cacheWrite: usage.cache_creation_input_tokens,
    }),
  };
}

function fromToolProgress(event: ClaudeCodeEvent): TranscriptEvent[] {
  const progress = ToolProgressSchema.safeParse(event);
  if (!progress.success) return [wholeLine(event)];
  const {
    tool_use_id,
    tool_name,
    elapsed_time_seconds: seconds,
  } = progress.data;
  return [
    {
      kind: "tool.progress",
      parentCallId: parentOf(progress.data),
      callId: tool_use_id,
      ...(seconds !== undefined &&
        Number.isFinite(seconds) &&
        seconds >= 0 &&
        seconds <= Number.MAX_SAFE_INTEGER && {
          elapsedSeconds: Math.floor(seconds),
        }),
      ...(tool_name !== undefined && { title: tool_name.slice(0, 200) }),
    },
  ];
}

function isToolUse(block: ContentBlock): block is ContentBlock & {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
} {
  return (
    block.type === "tool_use" &&
    typeof block.id === "string" &&
    typeof block.name === "string" &&
    typeof block.input === "object" &&
    block.input !== null
  );
}

function isToolResult(block: ContentBlock): block is ContentBlock & {
  type: "tool_result";
  tool_use_id: string;
  content: string | ({ type: string } & Record<string, unknown>)[];
  is_error?: boolean;
} {
  return block.type === "tool_result" && typeof block.tool_use_id === "string";
}

/**
 * The transcript events of one `turn.event` (`TurnEvent`) of either shape: its `events`,
 * or `fromClaudeCode()` of its `event`. Use it at each read point of a
 * stored or forwarded `turn.event` (#1060 D-Q1 M3).
 */
export function turnTranscript(
  event: { event: ClaudeCodeEvent } | { events: TranscriptEvent[] },
): TranscriptEvent[] {
  return "events" in event ? event.events : fromClaudeCode(event.event);
}
