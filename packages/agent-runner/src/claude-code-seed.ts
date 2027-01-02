import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  Harness as HarnessId,
  ResultPart,
  ToolKind,
  TranscriptEvent,
} from "@holographic-donkey/protocol";

// The Claude Code writer of a seed turn (#1061 part 3, #1088): it rebuilds a
// Claude Code session file from the HD transcript of a thread, so that
// `--resume <id>` continues the thread in Claude Code. The file is the
// minimal JSONL that the #1061 investigation found to work (H2): one `user`
// or `assistant` line for each message, each with `uuid`, `parentUuid`,
// `sessionId`, `cwd`, `version`, and `message`.
//
// The rules (#1061 decisions, https://github.com/albany-raccoon-collective/holographic-donkey/issues/1061#issuecomment-8261261777):
// - No thinking (Q2 A): every `thinking` event, also a redacted one, is left out.
// - Tool calls (Q3 A): a call whose `toolKind` has a Claude Code tool, and
//   whose input maps to that tool's input names, stays a `tool_use` with
//   the Claude Code name and input. Every other call becomes assistant text
//   that holds the call and its result.
// - After a compaction with a summary, the file has the summary and the
//   events after it, not the full history.
// - The file holds only transcript content: the note of HD, the prompts,
//   the assistant text, and the tool calls and results. No credential, no
//   thinking, no usage.

type Kind<K extends TranscriptEvent["kind"]> = Extract<
  TranscriptEvent,
  { kind: K }
>;
export type ToolCall = Kind<"tool.call">;
export type ToolResult = Kind<"tool.result">;

/** What the writer needs besides the events. */
export interface ClaudeCodeSeedOptions {
  /** The harness that made the transcript, or its last part. */
  fromHarness: HarnessId;
  /** Claude Code's working directory, such as `/workspace/repo`. */
  cwd: string;
  /** The Claude Code version that writes the `version` field. */
  version: string;
  /** The new session ID. Default: a new UUID. */
  sessionId?: string;
  /** The time of the last line. Default: now. The lines get earlier times. */
  now?: Date;
}

/** A content block of a message in the file. */
export type Block =
  | { type: "text"; text: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string | { type: "text"; text: string }[];
      is_error?: true;
    };

export interface Message {
  role: "user" | "assistant";
  content: Block[];
}

/** The session file of a seed, or null if the transcript has no message. */
export interface ClaudeCodeSeedFile {
  sessionId: string;
  /** The JSONL text, one line for each message. */
  jsonl: string;
  /** The messages, in order, for tests. */
  messages: Message[];
}

/** The human name of each harness, for the note of HD. */
const HARNESS_NAMES: Record<HarnessId, string> = {
  "claude-code": "Claude Code",
  opencode: "opencode",
  pi: "pi",
};

/**
 * The first user text of a rebuilt session (#1061, writer rule 3). It stays
 * in the file, so it is the same on each later turn.
 */
export function seedNote(
  fromHarness: HarnessId,
  toHarness: HarnessId = "claude-code",
): string {
  const from = HARNESS_NAMES[fromHarness];
  const to = HARNESS_NAMES[toHarness];
  const first =
    fromHarness === toHarness
      ? `HD rebuilt this ${to} session from the transcript of this thread.`
      : `This thread moved from ${from} to ${to}. Earlier tool names are from ${from}.`;
  return [
    `[${first}`,
    "Earlier thinking is not carried over.",
    `Tool calls that have no ${to} tool are shown as text.]`,
  ].join(" ");
}

/** The text that says where HD cut a tool output (`truncated`). */
export const CUT_OUTPUT_NOTE =
  "[HD cut this output: the transcript keeps only its start.]";

/** The Claude Code tool of each kind that has one, in Claude Code 2.1.337. */
const CLAUDE_CODE_TOOLS: Partial<Record<ToolKind, string>> = {
  shell: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
};

/** The names of the tools that a seeded file can call. The contract test checks them. */
export const SEED_TOOL_NAMES = Object.values(CLAUDE_CODE_TOOLS) as string[];

/**
 * The Claude Code name and input of a tool call, or undefined if its kind
 * has no Claude Code tool or its input does not map. The input gets only
 * the Claude Code input names. The other harnesses' names are accepted:
 * `filePath`, `oldString` (opencode), and `path`, `oldText`, a one-item
 * `edits` (pi).
 */
export function mapToolCall(
  call: Pick<ToolCall, "toolKind" | "input">,
): { name: string; input: Record<string, unknown> } | undefined {
  const name = CLAUDE_CODE_TOOLS[call.toolKind];
  if (!name) return undefined;
  const mapped = neutralToolInput(call);
  switch (mapped?.kind) {
    case undefined:
      return undefined;
    case "shell":
      return { name, input: mapped.input };
    case "read": {
      const { filePath, offset, limit } = mapped.input;
      return {
        name,
        input: {
          file_path: filePath,
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    }
    case "write":
      return {
        name,
        input: {
          file_path: mapped.input.filePath,
          content: mapped.input.content,
        },
      };
    case "edit": {
      const { filePath, oldString, newString, replaceAll } = mapped.input;
      return {
        name,
        input: {
          file_path: filePath,
          old_string: oldString,
          new_string: newString,
          ...(replaceAll ? { replace_all: true } : {}),
        },
      };
    }
  }
}

/** The input of a mapped call, with neutral names (`neutralToolInput`). */
export type NeutralToolInput =
  | {
      kind: "shell";
      input: { command: string; description?: string };
    }
  | {
      kind: "read";
      input: { filePath: string; offset?: number; limit?: number };
    }
  | { kind: "write"; input: { filePath: string; content: string } }
  | {
      kind: "edit";
      input: {
        filePath: string;
        oldString: string;
        newString: string;
        replaceAll?: true;
      };
    };

/**
 * The input of a `shell`, `read`, `write`, or `edit` call with neutral
 * names, or undefined if the kind is another one or the input does not map.
 * It accepts the input names of each harness: `file_path`, `old_string`
 * (Claude Code), `filePath`, `oldString` (opencode), and `path`,
 * `oldText`, a one-item `edits` (pi). Each writer gives these to its own
 * tool names.
 */
export function neutralToolInput(
  call: Pick<ToolCall, "toolKind" | "input">,
): NeutralToolInput | undefined {
  const input = call.input;
  const str = (...keys: string[]) => {
    for (const key of keys) {
      const value = input[key];
      if (typeof value === "string") return value;
    }
    return undefined;
  };
  const num = (key: string) => {
    const value = input[key];
    return typeof value === "number" && Number.isInteger(value) && value >= 0
      ? value
      : undefined;
  };
  const filePath = str("file_path", "filePath", "path");
  switch (call.toolKind) {
    case "shell": {
      const command = str("command");
      if (command === undefined || command.length === 0) return undefined;
      const description = str("description");
      return {
        kind: "shell",
        input: { command, ...(description ? { description } : {}) },
      };
    }
    case "read": {
      if (!filePath) return undefined;
      const offset = num("offset");
      const limit = num("limit");
      return {
        kind: "read",
        input: {
          filePath,
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    }
    case "write": {
      const content = str("content");
      if (!filePath || content === undefined) return undefined;
      return { kind: "write", input: { filePath, content } };
    }
    case "edit": {
      let oldString = str("old_string", "oldString", "oldText");
      let newString = str("new_string", "newString", "newText");
      const edits = input.edits;
      if (
        oldString === undefined &&
        newString === undefined &&
        Array.isArray(edits) &&
        edits.length === 1 &&
        typeof edits[0] === "object" &&
        edits[0] !== null
      ) {
        const edit = edits[0] as Record<string, unknown>;
        if (typeof edit.oldText === "string") oldString = edit.oldText;
        if (typeof edit.newText === "string") newString = edit.newText;
      }
      if (!filePath || oldString === undefined || newString === undefined) {
        return undefined;
      }
      const replaceAll = input.replace_all ?? input.replaceAll;
      return {
        kind: "edit",
        input: {
          filePath,
          oldString,
          newString,
          ...(replaceAll === true ? { replaceAll: true as const } : {}),
        },
      };
    }
    default:
      return undefined;
  }
}

/** The text of a tool output. An image part becomes `[image: <type>]`. */
export function outputText(result: ToolResult): string {
  const text =
    typeof result.output === "string"
      ? result.output
      : result.output.map(partText).join("\n");
  return result.truncated ? `${text}\n${CUT_OUTPUT_NOTE}` : text;
}

function partText(part: ResultPart): string {
  return part.type === "text" ? part.text : `[image: ${part.mimeType}]`;
}

/** The `tool_result` content of a result. An image becomes a text part. */
function resultContent(
  result: ToolResult,
): string | { type: "text"; text: string }[] {
  const parts: { type: "text"; text: string }[] =
    typeof result.output === "string"
      ? [{ type: "text", text: result.output }]
      : result.output.map((part) => ({ type: "text", text: partText(part) }));
  if (result.truncated) parts.push({ type: "text", text: CUT_OUTPUT_NOTE });
  if (parts.length === 1 && typeof result.output === "string") {
    return parts[0]?.text ?? "";
  }
  return parts.filter((part) => part.text.length > 0);
}

/** A tool call as assistant text, with its result (Q3 A). */
export function callAsText(call: ToolCall, result?: ToolResult): string {
  const head = `[Tool ${call.name} was called with the input ${JSON.stringify(call.input)}.`;
  if (!result) return `${head} It has no result.]`;
  const label = result.isError ? "Its error" : "Its result";
  return `${head} ${label}:\n${outputText(result)}\n]`;
}

/** A Claude Code `tool_use` ID: the old ID if it fits the API's rule, else a new one. */
function toolUseId(callId: string, used: Set<string>): string {
  let id = /^[A-Za-z0-9_-]{1,64}$/.test(callId) ? callId : "";
  if (!id || used.has(id)) {
    do id = `toolu_hd_${randomUUID().replaceAll("-", "")}`;
    while (used.has(id));
  }
  used.add(id);
  return id;
}

/** The harness that a session is rebuilt for, and its map of tool calls. */
export interface SeedWriter {
  harness: HarnessId;
  /** The tool name and input of a call in this harness, or undefined: then the call becomes text (Q3 A). */
  mapCall(
    call: Pick<ToolCall, "toolKind" | "input">,
  ): { name: string; input: Record<string, unknown> } | undefined;
}

const CLAUDE_CODE_WRITER: SeedWriter = {
  harness: "claude-code",
  mapCall: mapToolCall,
};

/**
 * The messages of a rebuilt session, in the order of the transcript. Only
 * the main agent's events count: a subagent's events are in its parent's
 * tool call and result.
 */
export function seedMessages(
  events: readonly TranscriptEvent[],
  fromHarness: HarnessId,
  writer: SeedWriter = CLAUDE_CODE_WRITER,
): Message[] {
  let main = events.filter((event) => event.parentCallId === null);
  // After the last compaction with a summary, only the summary and the
  // events after it (writer rule 4).
  let summary: string | undefined;
  for (let i = main.length - 1; i >= 0; i--) {
    const event = main[i];
    if (
      event?.kind === "compaction" &&
      event.phase === "end" &&
      event.summary !== undefined &&
      event.summary.length > 0
    ) {
      summary = event.summary;
      main = main.slice(i + 1);
      break;
    }
  }
  // Each call gets the first result with its ID that comes after it. An ID
  // can repeat in a transcript, such as `call_0` in each turn of a harness,
  // so a result goes to the oldest open call with its ID, and only once.
  const results = new Map<ToolCall, ToolResult>();
  const callOf = new Map<ToolResult, ToolCall>();
  const open = new Map<string, ToolCall[]>();
  for (const event of main) {
    if (event.kind === "tool.call") {
      const calls = open.get(event.callId) ?? [];
      calls.push(event);
      open.set(event.callId, calls);
    } else if (event.kind === "tool.result") {
      const call = open.get(event.callId)?.shift();
      if (call) {
        results.set(call, event);
        callOf.set(event, call);
      }
    }
  }

  const messages: Message[] = [];
  // The `tool_result` blocks of the calls in the current assistant message.
  // They go in the next user message, before its text, so that each
  // `tool_use` has its result right after it, as the API requires.
  let pending: Block[] = [];
  // True once the transcript has a result of a pending call: a call after
  // it is a new round. Calls with no result between them are one round.
  let roundDone = false;
  const pendingCalls = new Set<ToolCall>();
  const usedIds = new Set<string>();
  const add = (role: Message["role"], block: Block) => {
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(block);
    else messages.push({ role, content: [block] });
  };
  const flush = () => {
    if (pending.length === 0) return;
    const blocks = pending;
    pending = [];
    pendingCalls.clear();
    roundDone = false;
    // A new user message: the results come first in it.
    messages.push({ role: "user", content: blocks });
  };

  add("user", { type: "text", text: seedNote(fromHarness, writer.harness) });
  if (summary !== undefined) {
    add("user", {
      type: "text",
      text: `[The summary of the earlier part of this thread:]\n\n${summary}`,
    });
  }
  for (const event of main) {
    switch (event.kind) {
      case "prompt":
        if (event.text.length === 0) break;
        flush();
        add("user", { type: "text", text: event.text });
        break;
      case "text":
        if (event.text.trim().length === 0) break;
        flush();
        add("assistant", { type: "text", text: event.text });
        break;
      case "tool.call": {
        const result = results.get(event);
        const mapped = result ? writer.mapCall(event) : undefined;
        if (!result || !mapped) {
          flush();
          add("assistant", { type: "text", text: callAsText(event, result) });
          break;
        }
        // A call after a result of the pending calls starts a new round.
        if (roundDone) flush();
        pendingCalls.add(event);
        const id = toolUseId(event.callId, usedIds);
        add("assistant", {
          type: "tool_use",
          id,
          name: mapped.name,
          input: mapped.input,
        });
        pending.push({
          type: "tool_result",
          tool_use_id: id,
          content: resultContent(result),
          ...(result.isError ? { is_error: true as const } : {}),
        });
        break;
      }
      case "tool.result": {
        // Its block goes in with its call, above.
        const call = callOf.get(event);
        if (call && pendingCalls.has(call)) roundDone = true;
        break;
      }
      // Thinking is left out
      // (Q2 A). The other kinds are not content of the conversation.
      default:
        break;
    }
  }
  flush();
  return messages;
}

/**
 * The Claude Code session file of a transcript. The first line is the note
 * of HD, so the file always has a message.
 */
export function claudeCodeSeedFile(
  events: readonly TranscriptEvent[],
  options: ClaudeCodeSeedOptions,
): ClaudeCodeSeedFile {
  const sessionId = options.sessionId ?? randomUUID();
  const messages = seedMessages(events, options.fromHarness);
  const end = (options.now ?? new Date()).getTime();
  let parentUuid: string | null = null;
  const lines = messages.map((message, index) => {
    const uuid = randomUUID();
    const line = {
      parentUuid,
      isSidechain: false,
      type: message.role,
      message:
        message.role === "assistant"
          ? {
              id: `msg_hd_seed_${index}`,
              type: "message",
              role: "assistant",
              content: message.content,
            }
          : { role: "user", content: message.content },
      uuid,
      // Times in the past, 1 ms apart, in order.
      timestamp: new Date(end - (messages.length - index) * 1).toISOString(),
      userType: "external",
      cwd: options.cwd,
      sessionId,
      version: options.version,
    };
    parentUuid = uuid;
    return JSON.stringify(line);
  });
  return { sessionId, jsonl: `${lines.join("\n")}\n`, messages };
}

/**
 * The folder of Claude Code's sessions for `cwd` under `home`: each
 * character other than a letter or a digit becomes `-`.
 */
export function claudeCodeProjectDir(home: string, cwd: string): string {
  return join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
}
