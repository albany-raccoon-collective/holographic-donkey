import { expect } from "bun:test";
import {
  type ClaudeCodeEvent,
  JSON_ESCAPE_DEPTH,
  TRANSCRIPT_RAW_MAX_BYTES,
  TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES,
} from "@holographic-donkey/protocol";

// Claude Code lines whose translation by `fromClaudeCode()` cuts a secret
// value (#1140), for the tests of the cut mask.

// Test values only.
export const SECRET = "sk-test-not-real-0123456789abcdef";
// A value with a quote and a backslash, so its JSON-escaped forms differ.
export const QUOTED = 'sk-test-"quoted"\\not-real-42';
// A value that holds another value, so the mask of the inner value changes
// the start of the outer value.
export const INNER = "sk-test-not-real-pw123";
export const OUTER = `postgres://app:${INNER}@db.internal:5432/app`;
export const SECRETS = [
  { name: "TOKEN", value: SECRET },
  { name: "QUOTED", value: QUOTED },
  { name: "DB_PASSWORD", value: INNER },
  { name: "DATABASE_URL", value: OUTER },
];
/** The values that the cut tests put across each cut. */
export const VALUES = [SECRET, QUOTED, OUTER];

/** The texts that the server mask finds for a value: it and its JSON escapes. */
export function forms(value: string): string[] {
  const out = [value];
  let text = value;
  for (let depth = 0; depth < JSON_ESCAPE_DEPTH; depth++) {
    text = JSON.stringify(text).slice(1, -1);
    out.push(text);
  }
  return out;
}

/** No start of 4 or more characters of a value, in any form, is in the JSON text of `events`. */
export function expectNoPrefix(events: unknown, value: string, min = 4) {
  const json = JSON.stringify(events);
  for (const form of forms(value)) {
    expect(json).not.toContain(form.slice(0, min));
  }
}

/**
 * The count of pad characters after `head` (the JSON string of the start
 * of the line, without its last quote) so that `rawEvent()` keeps `keep`
 * characters of the value as it is in the JSON text of the line.
 */
function rawPad(head: string, value: string, keep: number): number {
  const inLine = forms(value)[1] ?? "";
  const kept = JSON.stringify(inLine.slice(0, keep)).slice(1, -1);
  // The cut text is in a JSON string: its 2 quotes count too.
  return TRANSCRIPT_RAW_MAX_BYTES - (head.length - 1) - 2 - kept.length;
}

/** The JSON text of `events` has a start of a value, in any form, right after the pad. */
export function cutLeaks(events: unknown, value: string): boolean {
  const json = JSON.stringify(events);
  return forms(value).some((form) => json.includes(`aaa${form.slice(0, 1)}`));
}

/**
 * The Claude Code lines whose translation cuts a field of `fromClaudeCode()`,
 * with `value` crossing the cut after its first `keep` characters. `pad`
 * gives the text before the value for a cut at `limit` characters.
 */
export const CUTS: {
  name: string;
  line: (value: string, keep: number) => ClaudeCodeEvent;
}[] = [
  {
    name: "tool result output (256 KiB, cutToolResult)",
    line: (value, keep) => ({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: `${"a".repeat(TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES - keep)}${value} end`,
          },
        ],
      },
      parent_tool_use_id: null,
    }),
  },
  {
    name: "tool result text part (256 KiB, cutToolResult)",
    line: (value, keep) => ({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [
              { type: "text", text: "first part" },
              { type: "image", source: { media_type: "image/png" } },
              {
                type: "text",
                text: `${"a".repeat(TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES - 10 - keep)}${value} end`,
              },
              { type: "text", text: "dropped part" },
            ],
          },
        ],
      },
      parent_tool_use_id: null,
    }),
  },
  {
    name: "raw line (64 KiB, rawEvent of the whole line)",
    line: (value, keep) => {
      // The JSON text of the line is `{"type":"hd_unknown","data":"<pad><value>…"}`,
      // and the cut text is that JSON text, escaped one more time.
      const head = JSON.stringify(
        JSON.stringify({ type: "hd_unknown", data: "" }).slice(0, -2),
      ).slice(0, -1);
      const pad = rawPad(head, value, keep);
      return {
        type: "hd_unknown",
        data: `${"a".repeat(pad)}${value}${" end".repeat(20)}`,
      } as ClaudeCodeEvent;
    },
  },
  {
    name: "raw block (64 KiB, rawEvent of an unknown block)",
    line: (value, keep) => {
      const head = JSON.stringify(
        JSON.stringify({ type: "hd_block", data: "" }).slice(0, -2),
      ).slice(0, -1);
      const pad = rawPad(head, value, keep);
      return {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "claude",
          content: [
            {
              type: "hd_block",
              data: `${"a".repeat(pad)}${value}${" end".repeat(20)}`,
            },
          ],
        },
        parent_tool_use_id: null,
      } as ClaudeCodeEvent;
    },
  },
  {
    name: "compaction trigger (200)",
    line: (value, keep) =>
      ({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: {
          trigger: `${"a".repeat(200 - keep)}${value}`,
          pre_tokens: 5,
        },
      }) as ClaudeCodeEvent,
  },
  {
    name: "retry reason (2000)",
    line: (value, keep) =>
      ({
        type: "system",
        subtype: "api_retry",
        attempt: 1,
        error: `${"a".repeat(2000 - keep)}${value}`,
      }) as ClaudeCodeEvent,
  },
  {
    name: "result errorKind (200)",
    line: (value, keep) =>
      ({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        session_id: "s1",
        usage: { input_tokens: 1, output_tokens: 1 },
        api_error_type: `${"a".repeat(200 - keep)}${value}`,
      }) as ClaudeCodeEvent,
  },
  {
    name: "result detail (2000)",
    line: (value, keep) =>
      ({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        session_id: "s1",
        usage: { input_tokens: 1, output_tokens: 1 },
        terminal_reason: `${"a".repeat(2000 - keep)}${value}`,
      }) as ClaudeCodeEvent,
  },
  {
    name: "tool progress title (200)",
    line: (value, keep) =>
      ({
        type: "tool_progress",
        tool_use_id: "toolu_1",
        tool_name: `${"a".repeat(200 - keep)}${value}`,
        elapsed_time_seconds: 3,
      }) as unknown as ClaudeCodeEvent,
  },
  {
    name: "raw type (200)",
    line: (value, keep) =>
      ({
        type: "system",
        // `system/` is 7 characters of the 200.
        subtype: `${"a".repeat(193 - keep)}${value}`,
      }) as ClaudeCodeEvent,
  },
];
