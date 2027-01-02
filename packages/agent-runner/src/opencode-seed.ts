import { getRandomValues } from "node:crypto";
import { join } from "node:path";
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

// The opencode writer of a seed turn (#1061 part 4, #1089): it rebuilds an
// opencode session from the HD transcript of a thread, as an export JSON
// (`opencode export`) that `opencode import <file>` writes into opencode's
// database. The server of the husk then resumes that session.
//
// The rules (#1061 decisions, https://github.com/albany-raccoon-collective/holographic-donkey/issues/1061#issuecomment-8261261777,
// and the investigation's O1 and O2):
// - No thinking (Q2 A): the messages come from `seedMessages()`, which
//   leaves out every `thinking` event. The export has no `reasoning` part.
// - Tool calls (Q3 A): a `shell`, `read`, `write`, or `edit` call whose
//   input maps becomes a `tool` part of the opencode tool, with opencode's
//   input names. Every other call becomes assistant text with its result.
// - New IDs (O2): each ID is new and random, with opencode's prefix
//   (`ses_`, `msg_`, `prt_`). `opencode import` overwrites a session with
//   the same ID, and skips a message or a part with the same ID with no
//   error, so an ID must not be in the database yet.
// - Times in the past (O2): opencode orders messages by `time.created`, and
//   parts by ID. Each message and part gets a time before `now`, in order,
//   and the time is also in its ID, as in opencode's own ascending IDs. A
//   new prompt then comes after all of them.
// - The export holds only transcript content, as the Claude Code file does.

/** What the writer needs besides the events. */
export interface OpencodeSeedOptions {
  /** The harness that made the transcript, or its last part. */
  fromHarness: HarnessId;
  /** The working directory of the session, such as `/workspace/repo`. */
  cwd: string;
  /** The opencode version of the `version` field. */
  version: string;
  /** The provider and model of the assistant messages. */
  providerId: string;
  modelId: string;
  /** The time of the last message. Default: now. The others get earlier times. */
  now?: Date;
}

/** The opencode tool of each kind that has one, in opencode 1.19.6. */
const OPENCODE_TOOLS = {
  shell: "bash",
  read: "read",
  write: "write",
  edit: "edit",
} as const;

/** The names of the tools that a seeded session can call. The contract test checks them. */
export const OPENCODE_SEED_TOOL_NAMES: string[] = Object.values(OPENCODE_TOOLS);

/**
 * The opencode name and input of a tool call, or undefined if its kind has
 * no opencode tool or its input does not map (then it becomes text).
 */
export function mapOpencodeToolCall(
  call: Pick<ToolCall, "toolKind" | "input">,
): { name: string; input: Record<string, unknown> } | undefined {
  const mapped = neutralToolInput(call);
  if (!mapped) return undefined;
  return { name: OPENCODE_TOOLS[mapped.kind], input: mapped.input };
}

const OPENCODE_WRITER: SeedWriter = {
  harness: "opencode",
  mapCall: mapOpencodeToolCall,
};

const ID_CHARS =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/**
 * A new opencode ID, as opencode 1.19.6 makes it: the prefix, `_`, 12 hex
 * digits of the low 48 bits of `time * 0x1000 + 1` (inverted for a
 * descending ID), and 14 random characters of base 62 (about 83 random
 * bits).
 */
export function opencodeId(
  prefix: "ses" | "msg" | "prt",
  time: number,
  descending = false,
): string {
  let value = BigInt(time) * 0x1000n + 1n;
  if (descending) value = ~value;
  const hex = (value & 0xffffffffffffn).toString(16).padStart(12, "0");
  const bytes = getRandomValues(new Uint8Array(14));
  let random = "";
  for (const byte of bytes) random += ID_CHARS[byte % 62];
  return `${prefix}_${hex}${random}`;
}

type ExportPart = Record<string, unknown> & { id: string; type: string };

interface ExportMessage {
  info: Record<string, unknown> & {
    id: string;
    role: "user" | "assistant";
    time: { created: number; completed?: number };
  };
  parts: ExportPart[];
}

/** The export JSON of `opencode export` 1.19.6, as `opencode import` reads it. */
export interface OpencodeExport {
  info: Record<string, unknown> & { id: string };
  messages: ExportMessage[];
}

/** A rebuilt session: its ID, and the export JSON text. */
export interface OpencodeSeedExport {
  sessionId: string;
  json: string;
  export: OpencodeExport;
}

/** The text of a `tool_result` block. */
function resultText(block: Extract<Block, { type: "tool_result" }>): string {
  return typeof block.content === "string"
    ? block.content
    : block.content.map((part) => part.text).join("\n");
}

/** The opencode export of a transcript. The first message is the note of HD. */
export function opencodeSeedExport(
  events: readonly TranscriptEvent[],
  options: OpencodeSeedOptions,
): OpencodeSeedExport {
  const messages: Message[] = seedMessages(
    events,
    options.fromHarness,
    OPENCODE_WRITER,
  );
  // One tick of 1 ms for each message and each part, in order, all before
  // `now`.
  let ticks = 1;
  for (const message of messages) ticks += 1 + message.content.length;
  const end = (options.now ?? new Date()).getTime();
  let clock = end - ticks;
  const tick = () => ++clock;

  const created = clock;
  const sessionId = opencodeId("ses", created, true);
  const out: ExportMessage[] = [];
  // The tool parts that wait for their result, by call ID.
  const open = new Map<string, ExportPart>();
  let lastUser: string | undefined;
  const partBase = (messageID: string, time: number) => ({
    id: opencodeId("prt", time),
    sessionID: sessionId,
    messageID,
  });

  for (const message of messages) {
    if (message.role === "user") {
      // A result goes into the `tool` part of its call, as opencode keeps it.
      for (const block of message.content) {
        if (block.type !== "tool_result") continue;
        const part = open.get(block.tool_use_id);
        if (!part) continue;
        open.delete(block.tool_use_id);
        const state = part.state as { input: Record<string, unknown> };
        const time = { start: tick(), end: clock };
        part.state = block.is_error
          ? {
              status: "error",
              input: state.input,
              error: resultText(block),
              time,
            }
          : {
              status: "completed",
              input: state.input,
              output: resultText(block),
              title: "",
              metadata: {},
              time,
            };
      }
      const texts = message.content.filter(
        (block): block is Extract<Block, { type: "text" }> =>
          block.type === "text",
      );
      if (texts.length === 0) continue;
      const time = tick();
      const id = opencodeId("msg", time);
      lastUser = id;
      out.push({
        info: {
          id,
          sessionID: sessionId,
          role: "user",
          time: { created: time },
          agent: "build",
          model: { providerID: options.providerId, modelID: options.modelId },
        },
        parts: texts.map((block) => ({
          ...partBase(id, tick()),
          type: "text",
          text: block.text,
        })),
      });
      continue;
    }
    const time = tick();
    const id = opencodeId("msg", time);
    const parts: ExportPart[] = [];
    let tools = false;
    for (const block of message.content) {
      if (block.type === "text") {
        const at = tick();
        parts.push({
          ...partBase(id, at),
          type: "text",
          text: block.text,
          time: { start: at, end: at },
        });
      } else if (block.type === "tool_use") {
        tools = true;
        const part: ExportPart = {
          ...partBase(id, tick()),
          type: "tool",
          callID: block.id,
          tool: block.name,
          // The result comes with the next user message.
          state: {
            status: "error",
            input: block.input,
            error: "The transcript has no result of this call.",
            time: { start: clock, end: clock },
          },
        };
        open.set(block.id, part);
        parts.push(part);
      }
    }
    out.push({
      info: {
        id,
        sessionID: sessionId,
        role: "assistant",
        // `seedMessages()` starts with a user message, so this is set.
        parentID: lastUser as string,
        time: { created: time, completed: time },
        modelID: options.modelId,
        providerID: options.providerId,
        mode: "build",
        agent: "build",
        path: { cwd: options.cwd, root: options.cwd },
        cost: 0,
        tokens: {
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        finish: tools ? "tool-calls" : "stop",
      },
      parts,
    });
  }

  const exported: OpencodeExport = {
    info: {
      id: sessionId,
      slug: `hd-seed-${sessionId.slice(-8).toLowerCase()}`,
      projectID: "global",
      directory: options.cwd,
      title: "HD session rebuilt from the thread's transcript",
      version: options.version,
      time: { created, updated: clock },
    },
    messages: out,
  };
  return { sessionId, json: JSON.stringify(exported), export: exported };
}

/**
 * The folder of the export files under `home`. It is outside opencode's data
 * folder, so a backup does not keep a file that an import left.
 */
export function opencodeSeedDir(home: string): string {
  return join(home, ".cache", "hd-opencode-seed");
}
