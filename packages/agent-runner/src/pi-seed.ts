import { randomBytes, randomUUID } from "node:crypto";
import type {
  Harness as HarnessId,
  TranscriptEvent,
} from "@holographic-donkey/protocol";
import {
  type Block,
  type Message,
  neutralToolInput,
  type SeedWriter,
  seedMessages,
  type ToolCall,
} from "./claude-code-seed.ts";

// The pi writer of a seed turn (#1061 part 5, #1090): it rebuilds a pi
// session file (JSONL, session version 3 of pi 0.73.1) from the HD
// transcript of a thread. The runner writes the file in the session folder
// of the pi harness (`piSessionDir()`), with the name `<time>_<id>.jsonl`,
// so the start step of the next pi turn finds it by its ID and gives pi
// its path with `--session`.
//
// The rules (#1061 decisions, https://github.com/albany-raccoon-collective/holographic-donkey/issues/1061#issuecomment-8261261777):
// - No thinking (Q2 A): the messages come from `seedMessages()`, which
//   leaves out every `thinking` event. The file has no `thinking` block.
// - Tool calls (Q3 A): a `shell`, `read`, `write`, or `edit` call whose
//   input maps becomes a `toolCall` block of the pi tool, with pi's input
//   names, and a `toolResult` message. Every other call becomes assistant
//   text with its result.
// - New IDs: the session ID is a new random UUID, so no session file of
//   the folder has it. Each entry ID is 8 new random hex digits, as pi
//   makes them, and no two entries of the file have the same ID. pi checks
//   each ID that it adds later against the IDs of the file.
// - Times in the past: the header and each entry get a time before `now`,
//   1 ms apart, in order, so the new prompt comes after all of them.
// - The file holds only transcript content, as the Claude Code file does:
//   no credential, no thinking, no usage (each usage is 0).

/** What the writer needs besides the events. */
export interface PiSeedOptions {
  /** The harness that made the transcript, or its last part. */
  fromHarness: HarnessId;
  /** pi's working directory, such as `/workspace/repo`. */
  cwd: string;
  /** The provider and model of the assistant messages. */
  provider: string;
  modelId: string;
  /** The new session ID. Default: a new UUID. */
  sessionId?: string;
  /** The time of the last entry. Default: now. The others get earlier times. */
  now?: Date;
  /** The source of 8 hex digits for an entry ID. Default: random. Only for tests. */
  randomHex?: () => string;
}

/** The pi session version that the file has. */
export const PI_SESSION_VERSION = 3;

/** The API of the assistant messages: pi's Anthropic Messages API. */
export const PI_SEED_API = "anthropic-messages";

/** The pi tool of each kind that has one, in pi 0.73.1. */
const PI_TOOLS = {
  shell: "bash",
  read: "read",
  write: "write",
  edit: "edit",
} as const;

/** The names of the tools that a seeded session can call. The contract test checks them. */
export const PI_SEED_TOOL_NAMES: string[] = Object.values(PI_TOOLS);

/**
 * The pi name and input of a tool call, or undefined if its kind has no pi
 * tool or its input does not map (then it becomes text). pi's `edit` has
 * no "replace all", so an edit with it becomes text.
 */
export function mapPiToolCall(
  call: Pick<ToolCall, "toolKind" | "input">,
): { name: string; input: Record<string, unknown> } | undefined {
  const mapped = neutralToolInput(call);
  switch (mapped?.kind) {
    case undefined:
      return undefined;
    case "shell":
      // pi's `bash` has no description.
      return { name: PI_TOOLS.shell, input: { command: mapped.input.command } };
    case "read": {
      const { filePath, offset, limit } = mapped.input;
      return {
        name: PI_TOOLS.read,
        input: {
          path: filePath,
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    }
    case "write":
      return {
        name: PI_TOOLS.write,
        input: { path: mapped.input.filePath, content: mapped.input.content },
      };
    case "edit": {
      const { filePath, oldString, newString, replaceAll } = mapped.input;
      if (replaceAll) return undefined;
      return {
        name: PI_TOOLS.edit,
        input: {
          path: filePath,
          edits: [{ oldText: oldString, newText: newString }],
        },
      };
    }
  }
}

const PI_WRITER: SeedWriter = { harness: "pi", mapCall: mapPiToolCall };

type Text = { type: "text"; text: string };

/** A message of a pi session entry, as pi 0.73.1 keeps it. */
export type PiMessage =
  | { role: "user"; content: Text[]; timestamp: number }
  | {
      role: "assistant";
      content: (
        | Text
        | {
            type: "toolCall";
            id: string;
            name: string;
            arguments: Record<string, unknown>;
          }
      )[];
      api: string;
      provider: string;
      model: string;
      usage: typeof ZERO_USAGE;
      stopReason: "stop" | "toolUse";
      timestamp: number;
    }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      content: Text[];
      isError: boolean;
      timestamp: number;
    };

/** One line of the session file after the header. */
export interface PiMessageEntry {
  type: "message";
  id: string;
  parentId: string | null;
  timestamp: string;
  message: PiMessage;
}

/** The first line of the session file. */
export interface PiSessionHeader {
  type: "session";
  version: number;
  id: string;
  timestamp: string;
  cwd: string;
}

/** A rebuilt session: its ID, its file name, and the JSONL text. */
export interface PiSeedFile {
  sessionId: string;
  /** `<time>_<id>.jsonl`, as pi names a session file. */
  fileName: string;
  jsonl: string;
  header: PiSessionHeader;
  entries: PiMessageEntry[];
}

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const randomHex = () => randomBytes(4).toString("hex");

/** An entry ID as pi 0.73.1 makes it: 8 hex digits, not in `used`. */
function entryId(used: Set<string>, next: () => string): string {
  let id: string;
  do id = next();
  while (used.has(id));
  used.add(id);
  return id;
}

/** The text of a `tool_result` block, as pi's text parts. */
function resultParts(block: Extract<Block, { type: "tool_result" }>): Text[] {
  return typeof block.content === "string"
    ? [{ type: "text", text: block.content }]
    : block.content.map((part) => ({ type: "text", text: part.text }));
}

/** The pi session file of a transcript. The first message is the note of HD. */
export function piSeedFile(
  events: readonly TranscriptEvent[],
  options: PiSeedOptions,
): PiSeedFile {
  const messages: Message[] = seedMessages(
    events,
    options.fromHarness,
    PI_WRITER,
  );
  // pi messages: each tool result is a message of its own.
  const out: PiMessage[] = [];
  // The pi tool name of each call ID, for its result.
  const toolNames = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "user") {
      const texts: Text[] = [];
      for (const block of message.content) {
        if (block.type === "tool_result") {
          out.push({
            role: "toolResult",
            toolCallId: block.tool_use_id,
            toolName: toolNames.get(block.tool_use_id) ?? "",
            content: resultParts(block),
            isError: block.is_error === true,
            timestamp: 0,
          });
        } else if (block.type === "text") {
          texts.push({ type: "text", text: block.text });
        }
      }
      if (texts.length > 0) {
        out.push({ role: "user", content: texts, timestamp: 0 });
      }
      continue;
    }
    let tools = false;
    const content: Extract<PiMessage, { role: "assistant" }>["content"] = [];
    for (const block of message.content) {
      if (block.type === "text") {
        content.push({ type: "text", text: block.text });
      } else if (block.type === "tool_use") {
        tools = true;
        toolNames.set(block.id, block.name);
        content.push({
          type: "toolCall",
          id: block.id,
          name: block.name,
          arguments: block.input,
        });
      }
    }
    out.push({
      role: "assistant",
      content,
      api: PI_SEED_API,
      provider: options.provider,
      model: options.modelId,
      usage: ZERO_USAGE,
      stopReason: tools ? "toolUse" : "stop",
      timestamp: 0,
    });
  }

  // Times in the past: the header, then each entry, 1 ms apart, the last
  // one 1 ms before `now`.
  const end = (options.now ?? new Date()).getTime();
  const start = end - (out.length + 1);
  const header: PiSessionHeader = {
    type: "session",
    version: PI_SESSION_VERSION,
    id: options.sessionId ?? randomUUID(),
    timestamp: new Date(start).toISOString(),
    cwd: options.cwd,
  };
  const used = new Set<string>();
  let parentId: string | null = null;
  const entries = out.map((message, index): PiMessageEntry => {
    const time = start + index + 1;
    const id = entryId(used, options.randomHex ?? randomHex);
    const entry: PiMessageEntry = {
      type: "message",
      id,
      parentId,
      timestamp: new Date(time).toISOString(),
      message: { ...message, timestamp: time },
    };
    parentId = id;
    return entry;
  });
  const jsonl = `${[header, ...entries].map((line) => JSON.stringify(line)).join("\n")}\n`;
  return {
    sessionId: header.id,
    fileName: `${header.timestamp.replace(/[:.]/g, "-")}_${header.id}.jsonl`,
    jsonl,
    header,
    entries,
  };
}
