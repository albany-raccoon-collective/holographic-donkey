import {
  cutToolResult,
  cutUtf8,
  harnessNeedsApiKeyMessage,
  type ResultPart,
  rawEvent,
  type ToolKind,
  TRANSCRIPT_ID_MAX_CHARS,
  type TranscriptEvent,
  type TranscriptUsage,
  type TurnOutcome,
} from "@holographic-donkey/protocol";
import type { HarnessExit } from "./harness.ts";

// The translation of the JSONL of `pi -p --mode json` 0.73.1 into
// `TranscriptEvent`s, for one turn (#1069). The first line of pi is the
// session header, then one line for each `AgentSessionEvent`. The outcome
// comes from the last assistant message (`stopReason`, `errorMessage`), not
// from the exit code: pi exits 0 also when each model call failed.

/** The HD kind of each pi tool name. Another name is `other`. */
const TOOL_KINDS: Readonly<Record<string, ToolKind>> = {
  bash: "shell",
  read: "read",
  write: "write",
  edit: "edit",
  grep: "search",
  find: "search",
  ls: "search",
};

/** The HD tool kind of a pi tool. */
export function piToolKind(name: string): ToolKind {
  return Object.hasOwn(TOOL_KINDS, name)
    ? (TOOL_KINDS[name] as ToolKind)
    : "other";
}

/**
 * The `type` of a line that the start step of the pi harness prints before
 * pi starts (`PI_START_SCRIPT`). Only a line before the session header is a
 * start line.
 */
export const PI_START_LINE_TYPE = "hd_start";

/** The notice of a turn whose session file is not there any more. */
export const PI_SESSION_MISSING_NOTICE =
  "The agent runner did not find the pi session file of this thread, so pi starts a new session.";

/** The notice of the first turn in a repo with a `.mcp.json` (#1069). */
export const PI_MCP_JSON_NOTICE = "This harness does not load .mcp.json.";

/** The `failed` reason when the start step could not write `models.json`. */
export const PI_MODELS_FAILED_REASON =
  "The agent runner could not write the pi models.json.";

/** The `failed` reason when pi did not start. */
export const PI_CANNOT_START_REASON = "The agent runner could not start pi.";

/** The pi events that give no transcript event. */
const QUIET_TYPES = new Set([
  "agent_start",
  "turn_start",
  "turn_end",
  "message_start",
  "tool_execution_start",
  "tool_execution_update",
  "queue_update",
]);

/** The most bytes of an error text in a failed reason. */
const REASON_TEXT_MAX_BYTES = 500;

/** The most bytes of the text of a notice. */
const NOTICE_MAX_BYTES = 2000;

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Obj)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : 0;
}

function id(value: unknown): string | undefined {
  const text = str(value);
  return text && text.length <= TRANSCRIPT_ID_MAX_CHARS ? text : undefined;
}

/** The usage of a pi `Usage` object. */
export function piUsage(value: unknown): TranscriptUsage | undefined {
  const u = obj(value);
  if (!u) return undefined;
  const usage: TranscriptUsage = {
    input: count(u.input),
    output: count(u.output),
  };
  if (typeof u.cacheRead === "number") usage.cacheRead = count(u.cacheRead);
  if (typeof u.cacheWrite === "number") usage.cacheWrite = count(u.cacheWrite);
  return usage;
}

function addUsage(a: TranscriptUsage, b: TranscriptUsage): TranscriptUsage {
  const sum: TranscriptUsage = {
    input: a.input + b.input,
    output: a.output + b.output,
  };
  for (const key of ["cacheRead", "cacheWrite"] as const) {
    if (a[key] !== undefined || b[key] !== undefined) {
      sum[key] = (a[key] ?? 0) + (b[key] ?? 0);
    }
  }
  return sum;
}

/** A pi `errorMessage`, such as `403 {"type":"error","error":{...}}`, as its parts. */
export interface PiError {
  message: string;
  httpStatus?: number;
  errorKind?: string;
}

export function piError(errorMessage: string | undefined): PiError {
  const text = (errorMessage ?? "").trim();
  const error: PiError = { message: text };
  const match = /^(\d{3})\s+([\s\S]*)$/.exec(text);
  if (!match) return error;
  const status = Number(match[1]);
  if (status >= 100 && status <= 599) error.httpStatus = status;
  error.message = (match[2] as string).trim();
  try {
    const body = obj(obj(JSON.parse(match[2] as string))?.error);
    const kind = str(body?.type);
    const message = str(body?.message);
    if (kind) error.errorKind = kind.slice(0, 200);
    if (message) error.message = message.trim();
  } catch {
    // Not JSON: the text after the status.
  }
  return error;
}

/** The last assistant message of the turn. */
interface LastAssistant {
  stopReason: string | undefined;
  errorMessage: string | undefined;
  text: string;
}

/** The translator of one pi turn. Its `log` never gets a value or message text. */
export class PiTurnEvents {
  private sessionSeen = false;
  private assistantCount = 0;
  private readonly called = new Set<string>();
  private readonly done = new Set<string>();
  private last: LastAssistant | undefined;
  private usage: TranscriptUsage | undefined;
  private modelsFailed = false;
  /** True after `agent_end`: pi ended the turn. */
  ended = false;

  constructor(
    private readonly options: {
      version: string;
      /** The model of the session, such as `anthropic/claude-opus-5-5`. */
      model: string;
      log: (message: string) => void;
    },
  ) {}

  /** The transcript events of one output line of pi. */
  translate(line: string): TranscriptEvent[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.options.log("pi printed a line that is not JSON");
      return [];
    }
    const event = obj(parsed);
    const type = str(event?.type);
    if (!event || !type) {
      this.options.log("pi printed a line with no event type");
      return [];
    }
    if (type === PI_START_LINE_TYPE) {
      return this.sessionSeen ? [] : this.onStart(str(event.code));
    }
    if (QUIET_TYPES.has(type)) return [];
    switch (type) {
      case "session":
        return this.onSession(event);
      case "message_update":
        return this.onUpdate(obj(event.assistantMessageEvent));
      case "message_end":
        return this.onMessage(obj(event.message));
      case "tool_execution_end":
        return this.onToolEnd(event);
      case "auto_retry_start":
        return this.notice(
          `pi retries the model call (attempt ${count(event.attempt)} of ${count(event.maxAttempts)}) in ${Math.round(count(event.delayMs) / 1000)} s: ${str(event.errorMessage) ?? "error"}`,
        );
      case "auto_retry_end":
        return this.notice(
          event.success === true
            ? `The retry of pi worked at attempt ${count(event.attempt)}.`
            : `pi stopped the retries at attempt ${count(event.attempt)}: ${str(event.finalError) ?? "error"}`,
        );
      case "compaction_start":
        return this.notice(
          `pi compacts the context (${str(event.reason) ?? "auto"}).`,
        );
      case "compaction_end": {
        const error = str(event.errorMessage);
        if (event.aborted === true)
          return this.notice("pi stopped the compaction.");
        if (error)
          return this.notice(`pi could not compact the context: ${error}`);
        return this.notice("pi compacted the context.");
      }
      case "agent_end":
        this.ended = true;
        return [this.result()];
      default:
        return [rawEvent("pi", type, event)];
    }
  }

  /** The outcome of the turn when the process ended by itself. */
  outcome(exit: HarnessExit): TurnOutcome {
    if (exit.spawnFailed)
      return { status: "failed", reason: PI_CANNOT_START_REASON };
    if (this.modelsFailed)
      return { status: "failed", reason: PI_MODELS_FAILED_REASON };
    if (!this.ended) {
      const how = exit.signal
        ? `signal ${exit.signal}`
        : `exit code ${exit.code}`;
      return {
        status: "failed",
        reason: `pi exited before it finished the turn (${how}).`,
      };
    }
    return this.endOutcome();
  }

  /** The outcome of an ended turn, from its last assistant message. */
  private endOutcome(): TurnOutcome {
    const last = this.last;
    if (!last) {
      return {
        status: "failed",
        reason: "pi ended the turn with no answer from the model.",
      };
    }
    if (last.stopReason === "aborted") {
      return { status: "failed", reason: "pi aborted the turn." };
    }
    if (last.stopReason !== "error") return { status: "completed" };
    const needsKey = harnessNeedsApiKeyMessage("pi");
    if (last.errorMessage?.includes(needsKey)) {
      return { status: "failed", reason: needsKey };
    }
    const error = piError(last.errorMessage);
    const status = error.httpStatus ? ` (HTTP ${error.httpStatus})` : "";
    const text = cutUtf8(error.message, REASON_TEXT_MAX_BYTES);
    return {
      status: "failed",
      reason: `pi ended the turn with an error${status}${text ? `: ${text}` : "."}`,
    };
  }

  private result(): TranscriptEvent {
    const outcome = this.endOutcome();
    const failed = outcome.status !== "completed";
    const error =
      failed && this.last ? piError(this.last.errorMessage) : undefined;
    return {
      kind: "result",
      parentCallId: null,
      isError: failed,
      ...(this.last?.text ? { text: this.last.text } : {}),
      ...(this.usage ? { usage: this.usage } : {}),
      ...(error?.errorKind ? { errorKind: error.errorKind } : {}),
      ...(error?.httpStatus ? { httpStatus: error.httpStatus } : {}),
      ...(failed && outcome.status === "failed"
        ? { detail: cutUtf8(outcome.reason, 2000) }
        : {}),
    };
  }

  private notice(text: string): TranscriptEvent[] {
    return [
      {
        kind: "notice",
        parentCallId: null,
        text: cutUtf8(text, NOTICE_MAX_BYTES),
      },
    ];
  }

  private onStart(code: string | undefined): TranscriptEvent[] {
    switch (code) {
      case "session-missing":
        return this.notice(PI_SESSION_MISSING_NOTICE);
      case "mcp-json":
        return this.notice(PI_MCP_JSON_NOTICE);
      case "models-failed":
        this.modelsFailed = true;
        this.options.log("the pi start step could not write models.json");
        return [];
      default:
        return [];
    }
  }

  private onSession(event: Obj): TranscriptEvent[] {
    const sessionId = id(event.id);
    if (this.sessionSeen || !sessionId) return [];
    this.sessionSeen = true;
    return [
      {
        kind: "session",
        parentCallId: null,
        harness: "pi",
        harnessVersion: this.options.version,
        sessionId,
        model: this.options.model,
      },
    ];
  }

  /** The part ID of a content block of the current assistant message. */
  private partId(index: unknown): string {
    return `m${this.assistantCount}-${count(index)}`;
  }

  private onUpdate(update: Obj | undefined): TranscriptEvent[] {
    const type = str(update?.type);
    if (type !== "text_delta" && type !== "thinking_delta") return [];
    const delta = str(update?.delta);
    if (!delta) return [];
    return [
      {
        kind: "part.delta",
        parentCallId: null,
        partId: this.partId((update as Obj).contentIndex),
        part: type === "text_delta" ? "text" : "thinking",
        text: delta,
      },
    ];
  }

  private onMessage(message: Obj | undefined): TranscriptEvent[] {
    const role = str(message?.role);
    if (!message) return [];
    if (role === "user") {
      const content = message.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .map((part) =>
                  str(obj(part)?.type) === "text"
                    ? (str(obj(part)?.text) ?? "")
                    : "",
                )
                .join("")
            : "";
      return [{ kind: "prompt", parentCallId: null, text }];
    }
    if (role !== "assistant") return [];
    const events: TranscriptEvent[] = [];
    const content = Array.isArray(message.content) ? message.content : [];
    let text = "";
    content.forEach((value, index) => {
      const part = obj(value);
      const partId = this.partId(index);
      switch (str(part?.type)) {
        case "text": {
          const t = str(part?.text) ?? "";
          if (t.trim()) text = t;
          events.push({ kind: "text", parentCallId: null, partId, text: t });
          break;
        }
        case "thinking":
          events.push({
            kind: "thinking",
            parentCallId: null,
            partId,
            text: str(part?.thinking) ?? "",
            ...(part?.redacted === true ? { redacted: true } : {}),
          });
          break;
        case "toolCall": {
          const callId = id(part?.id);
          const name = str(part?.name);
          if (!callId || !name || this.called.has(callId)) break;
          this.called.add(callId);
          events.push({
            kind: "tool.call",
            parentCallId: null,
            callId,
            name: name.slice(0, 200),
            toolKind: piToolKind(name),
            input: { ...(obj(part?.arguments) ?? {}) },
          });
          break;
        }
        default:
          break;
      }
    });
    const stopReason = str(message.stopReason);
    this.last = { stopReason, errorMessage: str(message.errorMessage), text };
    const usage = piUsage(message.usage);
    if (usage) {
      this.usage = this.usage ? addUsage(this.usage, usage) : usage;
      const model = str(message.model);
      events.push({
        kind: "step",
        parentCallId: null,
        ...(model && model.length <= 200 ? { model } : {}),
        usage,
        ...(stopReason ? { stopReason: stopReason.slice(0, 200) } : {}),
      });
    }
    // The next message starts at part m<n+1>-0.
    this.assistantCount++;
    return events;
  }

  private onToolEnd(event: Obj): TranscriptEvent[] {
    const callId = id(event.toolCallId);
    if (!callId || this.done.has(callId)) return [];
    this.done.add(callId);
    const content = obj(event.result)?.content;
    const output: ResultPart[] = [];
    for (const value of Array.isArray(content) ? content : []) {
      const part = obj(value);
      if (str(part?.type) === "text") {
        output.push({ type: "text", text: str(part?.text) ?? "" });
      } else if (str(part?.type) === "image") {
        const mimeType = str(part?.mimeType);
        output.push({
          type: "image",
          mimeType:
            mimeType && mimeType.length <= 255
              ? mimeType
              : "application/octet-stream",
        });
      }
    }
    return [
      cutToolResult({
        kind: "tool.result",
        parentCallId: null,
        callId,
        output,
        isError: event.isError === true,
      }),
    ];
  }
}
