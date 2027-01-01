import { describe, expect, test } from "bun:test";
import {
  AgentEventSchema,
  type ClaudeCodeEvent,
  MASKED,
  TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES,
  type TranscriptEvent,
} from "@holographic-donkey/protocol";
import { storedTranscript, transcriptOf } from "./transcript.ts";

// A stored tool.result over the #1086 limit is cut on read (#1128).

const MAX = TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES;

const result = (output: unknown, extra: Record<string, unknown> = {}) => ({
  kind: "tool.result",
  parentCallId: null,
  callId: "toolu_1",
  output,
  isError: false,
  ...extra,
});

/** A stored row in the events shape, as #1084 stored it before #1086. */
const row = (...events: unknown[]) => ({
  type: "turn.event",
  turnId: "turn-1128",
  seq: 3,
  events,
});

/** A stored row in the old shape: one Claude Code line. */
const oldRow = (content: string | { type: "text"; text: string }[]) => ({
  type: "turn.event",
  turnId: "turn-1128",
  seq: 3,
  event: {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content }],
    },
    parent_tool_use_id: null,
  } as ClaudeCodeEvent,
});

/** The one event of a stored row, read, after a check that it parses. */
function readOne(stored: unknown): TranscriptEvent {
  const event = storedTranscript(stored);
  expect(AgentEventSchema.safeParse(event).success).toBe(true);
  const events = transcriptOf(stored);
  expect(events).toHaveLength(1);
  return events[0] as TranscriptEvent;
}

describe("a stored tool.result over the limit (#1128)", () => {
  test("a string output over the limit reads as a cut event that parses", () => {
    const stored = row(result(`${"a".repeat(MAX)}tail`));
    expect(AgentEventSchema.safeParse(stored).success).toBe(false);
    const event = readOne(stored);
    expect(event).toEqual(
      result("a".repeat(MAX), { truncated: true }) as never,
    );
  });

  test("a list output over the limit reads as a cut event that parses, with its image part", () => {
    const stored = row(
      result([
        { type: "text", text: "a".repeat(MAX - 10) },
        { type: "image", mimeType: "image/png" },
        { type: "text", text: "b".repeat(100) },
        { type: "text", text: "c" },
      ]),
    );
    expect(readOne(stored)).toEqual(
      result(
        [
          { type: "text", text: "a".repeat(MAX - 10) },
          { type: "image", mimeType: "image/png" },
          { type: "text", text: "b".repeat(10) },
        ],
        { truncated: true },
      ) as never,
    );
  });

  test("an old-shape row over the limit reads as a cut event that parses", () => {
    const event = readOne(oldRow(`${"a".repeat(MAX)}tail`));
    expect(event).toMatchObject({
      kind: "tool.result",
      output: "a".repeat(MAX),
      truncated: true,
    });
  });

  test("a row under the limit, or at it, reads the same as before", () => {
    for (const output of [
      "short",
      "a".repeat(MAX),
      [{ type: "text", text: "a".repeat(MAX) }],
      `short ${MASKED.slice(0, 4)}`,
    ]) {
      const stored = row(result(output), {
        kind: "text",
        parentCallId: null,
        text: "hi",
      });
      expect(storedTranscript(stored)).toEqual(stored as never);
      expect(storedTranscript(JSON.stringify(stored))).toEqual(stored as never);
    }
    const old = oldRow("a.ts\nb.ts");
    expect(transcriptOf(old)).toEqual([result("a.ts\nb.ts") as never]);
  });

  test("other events and rows stay as they are", () => {
    const turnStarted = {
      type: "turn.started",
      turnId: "t",
      threadId: "x",
      senderUserId: "u",
    };
    expect(storedTranscript(turnStarted)).toBe(turnStarted as never);
    const big = { kind: "text", parentCallId: null, text: "a".repeat(MAX + 1) };
    expect(storedTranscript(row(big))).toEqual(row(big) as never);
  });
});

describe("a [secret] mark at the cut point (#1128)", () => {
  // The stored text is masked, so it holds only the mark, never the value.
  const over = "b".repeat(100);

  test("a mark that the cut splits is dropped, in each shape", () => {
    for (let inside = 1; inside < MASKED.length; inside++) {
      const before = "a".repeat(MAX - inside);
      const text = `${before}${MASKED}${over}`;
      for (const stored of [
        row(result(text)),
        row(result([{ type: "text", text }])),
        oldRow(text),
        oldRow([{ type: "text", text }]),
      ]) {
        const event = readOne(stored);
        const output = (event as { output: unknown }).output;
        const cut =
          typeof output === "string"
            ? output
            : (output as { text: string }[]).at(-1)?.text;
        expect(cut).not.toContain("[");
        expect(cut).toBe(before);
        expect(event).toMatchObject({ truncated: true });
      }
    }
  });

  test("a mark that ends at the cut point stays whole", () => {
    const before = "a".repeat(MAX - MASKED.length);
    const event = readOne(row(result(`${before}${MASKED}${over}`)));
    expect(event).toMatchObject({
      output: `${before}${MASKED}`,
      truncated: true,
    });
  });

  test("a cut event stored with a split mark, as a mask before the cut stored it, drops the split part", () => {
    const stored = row(
      result(`x ${MASKED} y ${MASKED.slice(0, 5)}`, { truncated: true }),
    );
    expect(readOne(stored)).toEqual(
      result(`x ${MASKED} y `, { truncated: true }) as never,
    );
  });

  test("an output that is not cut keeps a text like a start of the mark", () => {
    const text = `ends with ${MASKED.slice(0, 3)}`;
    expect(readOne(row(result(text)))).toEqual(result(text) as never);
  });
});
