import {
  cutToolResult,
  cutUtf8,
  rawEvent,
  type ToolKind,
  type TranscriptEvent,
  type TranscriptUsage,
  type TurnOutcome,
} from "@holographic-donkey/protocol";
import { OPENCODE_TURN_ARG } from "./opencode-plugin.ts";

// The translation of the SSE events of `opencode serve` 1.19.6 (`GET
// /event`) into `TranscriptEvent`s, for one turn (#1066). One translator
// follows the turn's session and the sessions of its subagents. The outcome
// comes from the session state (busy, idle, and errors), not from a process
// exit.

/** One SSE event of opencode: `{ type, properties }`. */
export interface OpencodeEvent {
  type: string;
  properties?: Record<string, unknown>;
}

/** The HD kind of each opencode tool name. An MCP tool is `mcp`; another name is `other`. */
const TOOL_KINDS: Readonly<Record<string, ToolKind>> = {
  bash: "shell",
  read: "read",
  write: "write",
  edit: "edit",
  multiedit: "edit",
  patch: "edit",
  apply_patch: "edit",
  grep: "search",
  glob: "search",
  list: "search",
  codesearch: "search",
  webfetch: "web",
  websearch: "web",
  task: "task",
};

/** The most characters of an error text in a failed reason. */
const REASON_TEXT_MAX_BYTES = 500;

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

/** The usage of an opencode `tokens` object. */
export function opencodeUsage(tokens: unknown): TranscriptUsage | undefined {
  const t = obj(tokens);
  if (!t) return undefined;
  const cache = obj(t.cache);
  const usage: TranscriptUsage = {
    input: count(t.input),
    output: count(t.output),
  };
  if (cache && typeof cache.read === "number")
    usage.cacheRead = count(cache.read);
  if (cache && typeof cache.write === "number")
    usage.cacheWrite = count(cache.write);
  if (typeof t.reasoning === "number") usage.reasoning = count(t.reasoning);
  return usage;
}

function addUsage(a: TranscriptUsage, b: TranscriptUsage): TranscriptUsage {
  const sum: TranscriptUsage = {
    input: a.input + b.input,
    output: a.output + b.output,
  };
  for (const key of ["cacheRead", "cacheWrite", "reasoning"] as const) {
    if (a[key] !== undefined || b[key] !== undefined) {
      sum[key] = (a[key] ?? 0) + (b[key] ?? 0);
    }
  }
  return sum;
}

/** The HD tool kind of an opencode tool. `mcpServers` are the names of the MCP servers. */
export function opencodeToolKind(
  name: string,
  mcpServers: ReadonlySet<string>,
): ToolKind {
  if (Object.hasOwn(TOOL_KINDS, name)) return TOOL_KINDS[name] as ToolKind;
  for (const server of mcpServers) {
    if (name.startsWith(`${server}_`)) return "mcp";
  }
  return "other";
}

/** An opencode error (`{ name, data }`) as a failed `result`'s fields. */
interface TurnError {
  name: string;
  message: string;
  httpStatus?: number;
  errorKind?: string;
}

function turnError(value: unknown): TurnError | undefined {
  const e = obj(value);
  if (!e) return undefined;
  const data = obj(e.data);
  const name = str(e.name) ?? "UnknownError";
  const message = str(data?.message) ?? name;
  const error: TurnError = { name, message };
  const status = data?.statusCode;
  if (
    typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
  ) {
    error.httpStatus = status;
  }
  // The kind of an Anthropic error, such as `authentication_error`. Only the
  // kind is kept; the response headers and the rest of the body are not.
  const body = str(data?.responseBody);
  if (body) {
    try {
      const kind = str(obj(obj(JSON.parse(body))?.error)?.type);
      if (kind) error.errorKind = kind.slice(0, 200);
    } catch {
      // Not JSON: no kind.
    }
  }
  return error;
}

/** The translator of one turn. */
export class OpencodeTurnEvents {
  /** The sessions of the turn: the root, then the subagent sessions, each with its `task` call. */
  private readonly sessions = new Map<string, string | null>();
  private readonly roles = new Map<string, string>();
  private readonly partKinds = new Map<string, string>();
  private readonly done = new Set<string>();
  private readonly called = new Set<string>();
  /** The `task` calls of each session that have no result yet, in order. */
  private readonly openTasks = new Map<string, string[]>();
  private busy = false;
  private error: TurnError | undefined;
  private lastText: string | undefined;
  private usage: TranscriptUsage | undefined;
  private finished = false;
  /** Events of a subagent session whose `task` call is not known. */
  dropped = 0;

  constructor(
    private readonly root: string,
    private readonly mcpServers: ReadonlySet<string>,
  ) {
    this.sessions.set(root, null);
  }

  /** True after the root session went idle. */
  get ended(): boolean {
    return this.finished;
  }

  /** True while the session of this event belongs to the turn. */
  owns(event: OpencodeEvent): boolean {
    if (event.type === "session.created") {
      // A new session is the turn's when its parent is.
      const parent = obj(event.properties?.info)?.parentID;
      return typeof parent === "string" && this.sessions.has(parent);
    }
    const id = str(event.properties?.sessionID);
    return id !== undefined && this.sessions.has(id);
  }

  /** Marks that the prompt was sent: an idle before the next busy is not the end. */
  prompted(): void {
    this.busy = false;
  }

  /** The transcript events of one opencode event. */
  translate(event: OpencodeEvent): TranscriptEvent[] {
    const p = event.properties ?? {};
    switch (event.type) {
      case "session.created":
        return this.onSessionCreated(obj(p.info));
      case "session.status":
        return this.onStatus(str(p.sessionID), obj(p.status));
      case "session.idle":
        return this.onStatus(str(p.sessionID), { type: "idle" });
      case "session.error":
        if (str(p.sessionID) === this.root) this.setError(p.error);
        return [];
      case "session.compacted":
        return this.inSession(str(p.sessionID), (parentCallId) => [
          { kind: "compaction", parentCallId, phase: "end" },
        ]);
      case "message.updated": {
        const info = obj(p.info);
        const id = str(info?.id);
        const role = str(info?.role);
        if (id && role) this.roles.set(id, role);
        if (info && str(info.sessionID) === this.root && role === "assistant") {
          this.setError(info.error);
        }
        return [];
      }
      case "message.part.delta":
        return this.onDelta(p);
      case "message.part.updated":
        return this.onPart(obj(p.part));
      default:
        return [];
    }
  }

  /** The `result` of the turn, when the root session went idle. */
  result(): TranscriptEvent {
    const error = this.error;
    return {
      kind: "result",
      parentCallId: null,
      isError: error !== undefined,
      ...(this.lastText !== undefined ? { text: this.lastText } : {}),
      ...(this.usage ? { usage: this.usage } : {}),
      ...(error?.errorKind ? { errorKind: error.errorKind } : {}),
      ...(error?.httpStatus ? { httpStatus: error.httpStatus } : {}),
      ...(error
        ? { detail: cutUtf8(`${error.name}: ${error.message}`, 2000) }
        : {}),
    };
  }

  /** The outcome of the turn from the session state. */
  outcome(): TurnOutcome {
    const error = this.error;
    if (!error) return { status: "completed" };
    if (error.name === "MessageAbortedError") {
      return { status: "failed", reason: "opencode aborted the turn." };
    }
    const status = error.httpStatus ? ` (HTTP ${error.httpStatus})` : "";
    const text = cutUtf8(error.message.trim(), REASON_TEXT_MAX_BYTES);
    return {
      status: "failed",
      reason: `opencode ended the turn with an error${status}${text ? `: ${text}` : "."}`,
    };
  }

  private setError(value: unknown): void {
    if (this.error) return;
    const error = turnError(value);
    if (error) this.error = error;
  }

  private onSessionCreated(info: Obj | undefined): TranscriptEvent[] {
    const id = str(info?.id);
    const parent = str(info?.parentID);
    if (!id || !parent || !this.sessions.has(parent) || this.sessions.has(id)) {
      return [];
    }
    // opencode makes the subagent's session while its `task` call runs.
    const open = this.openTasks.get(parent);
    this.sessions.set(id, open?.[open.length - 1] ?? "");
    return [];
  }

  private onStatus(
    sessionID: string | undefined,
    status: Obj | undefined,
  ): TranscriptEvent[] {
    if (!sessionID || !this.sessions.has(sessionID)) return [];
    const type = str(status?.type);
    if (type === "retry") {
      return this.inSession(sessionID, (parentCallId) => {
        const next = status?.next;
        const delay = typeof next === "number" ? next - Date.now() : undefined;
        return [
          {
            kind: "retry",
            parentCallId,
            attempt: Math.max(1, count(status?.attempt)),
            ...(delay !== undefined && delay >= 0 ? { delayMs: delay } : {}),
            reason: cutUtf8(str(status?.message) ?? "", 2000),
          },
        ];
      });
    }
    if (sessionID !== this.root) return [];
    if (type === "busy") this.busy = true;
    else if (type === "idle" && this.busy && !this.finished) {
      this.finished = true;
      return [this.result()];
    }
    return [];
  }

  /** `make` with the `parentCallId` of the session, or nothing for a subagent with no known call. */
  private inSession(
    sessionID: string | undefined,
    make: (parentCallId: string | null) => TranscriptEvent[],
  ): TranscriptEvent[] {
    if (sessionID === undefined || !this.sessions.has(sessionID)) return [];
    const call = this.sessions.get(sessionID);
    if (call === "") {
      this.dropped++;
      return [];
    }
    return make(call ?? null);
  }

  private onDelta(p: Obj): TranscriptEvent[] {
    const partId = str(p.partID);
    const delta = str(p.delta);
    if (!partId || !delta || str(p.field) !== "text") return [];
    if (this.roles.get(str(p.messageID) ?? "") !== "assistant") return [];
    const kind = this.partKinds.get(partId);
    const part =
      kind === "reasoning" ? "thinking" : kind === "text" ? "text" : undefined;
    if (!part) return [];
    return this.inSession(str(p.sessionID), (parentCallId) => [
      { kind: "part.delta", parentCallId, partId, part, text: delta },
    ]);
  }

  private onPart(part: Obj | undefined): TranscriptEvent[] {
    const id = str(part?.id);
    const type = str(part?.type);
    const sessionID = str(part?.sessionID);
    if (!part || !id || !type || !sessionID || !this.sessions.has(sessionID)) {
      return [];
    }
    this.partKinds.set(id, type);
    const role = this.roles.get(str(part.messageID) ?? "");
    const root = sessionID === this.root;
    switch (type) {
      case "text": {
        if (role === "user") {
          // The prompt of the turn; a subagent's prompt is in its `task` call.
          if (!root || part.synthetic === true || this.done.has(id)) return [];
          this.done.add(id);
          return [
            { kind: "prompt", parentCallId: null, text: str(part.text) ?? "" },
          ];
        }
        if (!obj(part.time)?.end || this.done.has(id)) return [];
        this.done.add(id);
        const text = str(part.text) ?? "";
        if (root && text.trim()) this.lastText = text;
        return this.inSession(sessionID, (parentCallId) => [
          { kind: "text", parentCallId, partId: id, text },
        ]);
      }
      case "reasoning": {
        if (!obj(part.time)?.end || this.done.has(id)) return [];
        this.done.add(id);
        return this.inSession(sessionID, (parentCallId) => [
          {
            kind: "thinking",
            parentCallId,
            partId: id,
            text: str(part.text) ?? "",
          },
        ]);
      }
      case "tool":
        return this.onTool(sessionID, part);
      case "step-finish": {
        const usage = opencodeUsage(part.tokens);
        if (!usage || this.done.has(id)) return [];
        this.done.add(id);
        this.usage = this.usage ? addUsage(this.usage, usage) : usage;
        const reason = str(part.reason);
        return this.inSession(sessionID, (parentCallId) => [
          {
            kind: "step",
            parentCallId,
            usage,
            ...(reason ? { stopReason: reason.slice(0, 200) } : {}),
          },
        ]);
      }
      case "compaction":
        if (this.done.has(id)) return [];
        this.done.add(id);
        return this.inSession(sessionID, (parentCallId) => [
          {
            kind: "compaction",
            parentCallId,
            phase: "start",
            trigger: part.auto === true ? "auto" : "manual",
          },
        ]);
      case "step-start":
      case "snapshot":
        return [];
      default:
        // Such as `patch`, `file`, `agent`, or `subtask`: a generic item.
        return this.inSession(sessionID, (parentCallId) => [
          rawEvent("opencode", `part/${type}`, part, parentCallId),
        ]);
    }
  }

  private onTool(sessionID: string, part: Obj): TranscriptEvent[] {
    const callId = str(part.callID);
    const name = str(part.tool);
    const state = obj(part.state);
    const status = str(state?.status);
    if (!callId || !name || !state || !status || status === "pending")
      return [];
    const events: TranscriptEvent[] = [];
    if (!this.called.has(callId)) {
      this.called.add(callId);
      const toolKind = opencodeToolKind(name, this.mcpServers);
      const input = { ...(obj(state.input) ?? {}) };
      // The plugin's turn argument is for hd-mcp, not for the transcript.
      if (toolKind === "mcp") delete input[OPENCODE_TURN_ARG];
      events.push({
        kind: "tool.call",
        parentCallId: null,
        callId,
        name: name.slice(0, 200),
        toolKind,
        input,
      });
      if (name === "task") {
        const open = this.openTasks.get(sessionID) ?? [];
        open.push(callId);
        this.openTasks.set(sessionID, open);
      }
    }
    if (name === "task") {
      // opencode 1.19.6 names the subagent's session in the call's metadata.
      const child = str(obj(state.metadata)?.sessionId);
      if (child && (this.sessions.get(child) ?? "") === "") {
        this.sessions.set(child, callId);
      }
    }
    if (
      (status === "completed" || status === "error") &&
      !this.done.has(callId)
    ) {
      this.done.add(callId);
      const open = this.openTasks.get(sessionID);
      if (open?.includes(callId)) open.splice(open.indexOf(callId), 1);
      events.push(
        cutToolResult({
          kind: "tool.result",
          parentCallId: null,
          callId,
          output:
            status === "completed"
              ? (str(state.output) ?? "")
              : (str(state.error) ?? "error"),
          isError: status === "error",
        }),
      );
    }
    if (events.length === 0) return [];
    return this.inSession(sessionID, (parentCallId) =>
      events.map((event) => ({ ...event, parentCallId })),
    );
  }
}
