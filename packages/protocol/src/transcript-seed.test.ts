import { describe, expect, test } from "bun:test";
import {
  AgentRunnerInputSchema,
  TURN_START_OPTIONAL_FIELDS,
  type TurnStart,
  TurnStartSchema,
  withAcceptedFields,
} from "./agent-events.ts";
import { TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES } from "./transcript.ts";
import {
  TRANSCRIPT_ENDPOINT,
  TRANSCRIPT_PAGE_DEFAULT_LIMIT,
  TRANSCRIPT_PAGE_MAX_LIMIT,
  type TranscriptPage,
  TranscriptPageRequestSchema,
  TranscriptPageSchema,
  TurnSeedSchema,
} from "./transcript-seed.ts";
import { PROTOCOL_VERSION } from "./versioning.ts";

const start: TurnStart = {
  type: "turn.start",
  threadId: "thread-1",
  turnId: "turn-1",
  senderUserId: "user-alice",
  text: "Go on",
  resumeSessionId: null,
  model: null,
  ghToken: null,
  harness: "opencode",
  seed: { fromHarness: "claude-code", transcriptRef: "seed-ref-1" },
};

describe("turn.start seed", () => {
  test("a turn.start with a seed parses", () => {
    expect(TurnStartSchema.parse(start)).toEqual(start);
    expect(AgentRunnerInputSchema.parse(start)).toEqual(start);
  });

  test("a turn.start without seed parses, as from an older control plane", () => {
    const { seed: _, ...without } = start;
    expect(TurnStartSchema.parse(without)).toEqual(without);
    const old = {
      type: "turn.start",
      threadId: "thread-1",
      turnId: "turn-1",
      senderUserId: "user-alice",
      text: "Hi",
      resumeSessionId: "session-1",
      model: "opus",
      ghToken: null,
    };
    expect(TurnStartSchema.parse(old)).toEqual(old as TurnStart);
  });

  test("a bad seed is refused", () => {
    const bad: unknown[] = [
      null,
      {},
      { fromHarness: "codex", transcriptRef: "ref" },
      { fromHarness: "pi", transcriptRef: "" },
      { fromHarness: "pi", transcriptRef: "x".repeat(201) },
      { fromHarness: "pi", transcriptRef: "ref", extra: 1 },
      { fromHarness: "pi" },
    ];
    for (const seed of bad) {
      expect(TurnSeedSchema.safeParse(seed).success).toBe(false);
      expect(TurnStartSchema.safeParse({ ...start, seed }).success).toBe(false);
    }
  });

  test("seed is an optional turn.start field, and withAcceptedFields drops it for an older runner", () => {
    expect(TURN_START_OPTIONAL_FIELDS).toContain("seed");
    expect(withAcceptedFields(start, ["harness"]).seed).toBeUndefined();
    expect(withAcceptedFields(start, ["harness", "seed"]).seed).toEqual(
      start.seed,
    );
  });

  test("PROTOCOL_VERSION stays 23: no host message changed, and the host agent relays agent-events bytes (#1086)", () => {
    expect(PROTOCOL_VERSION).toBe(23);
  });
});

describe("the transcript endpoint", () => {
  test("the route stays as decided", () => {
    expect(TRANSCRIPT_ENDPOINT).toEqual({
      method: "GET",
      path: "/runner/transcript",
    });
  });

  test("a page request parses from URL query strings, with the default limit", () => {
    expect(TranscriptPageRequestSchema.parse({ ref: "seed-ref-1" })).toEqual({
      ref: "seed-ref-1",
      limit: TRANSCRIPT_PAGE_DEFAULT_LIMIT,
    });
    expect(
      TranscriptPageRequestSchema.parse({
        ref: "seed-ref-1",
        after: "c-10",
        limit: "20",
      }),
    ).toEqual({ ref: "seed-ref-1", after: "c-10", limit: 20 });
  });

  test("a bad page request is refused", () => {
    const bad: unknown[] = [
      {},
      { ref: "" },
      { ref: "r", after: "" },
      { ref: "r", limit: "0" },
      { ref: "r", limit: String(TRANSCRIPT_PAGE_MAX_LIMIT + 1) },
      { ref: "r", limit: "1.5" },
      { ref: "r", limit: "ten" },
      { ref: "r", other: "x" },
    ];
    for (const value of bad) {
      expect(TranscriptPageRequestSchema.safeParse(value).success).toBe(false);
    }
  });

  const page = {
    items: [
      {
        turnId: "turn-0",
        seq: 0,
        event: { kind: "prompt", parentCallId: null, text: "Hi" },
      },
      {
        turnId: "turn-0",
        seq: 1,
        event: {
          kind: "text",
          parentCallId: null,
          partId: "p1",
          text: "Hello",
        },
      },
      {
        turnId: "turn-0",
        seq: 2,
        event: {
          kind: "tool.result",
          parentCallId: null,
          callId: "call_1",
          output: "x".repeat(TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES),
          isError: false,
          truncated: true,
        },
      },
      {
        turnId: "turn-0",
        seq: 3,
        event: {
          kind: "compaction",
          parentCallId: null,
          phase: "end",
          summary: "We fixed the bug.",
        },
      },
    ],
    nextCursor: "c-3",
  };

  test("a turn with no stored events has only its seq 0 prompt item (#1142)", () => {
    const only = {
      items: [
        {
          turnId: "turn-1",
          seq: 0,
          event: { kind: "prompt", parentCallId: null, text: "Go on" },
        },
      ],
      nextCursor: null,
    };
    expect(TranscriptPageSchema.parse(only)).toEqual(only as TranscriptPage);
  });

  test("a page parses, and the last page has nextCursor null", () => {
    expect(TranscriptPageSchema.parse(page)).toEqual(page as TranscriptPage);
    const last = { items: [], nextCursor: null };
    expect(TranscriptPageSchema.parse(last)).toEqual(last);
  });

  test("a bad page is refused", () => {
    const item = page.items[0];
    const bad: unknown[] = [
      { items: [] },
      { items: [], nextCursor: "" },
      { items: [{ ...item, seq: -1 }], nextCursor: null },
      { items: [{ ...item, seq: 0.5 }], nextCursor: null },
      { items: [{ ...item, turnId: "" }], nextCursor: null },
      {
        items: [{ ...item, event: { kind: "prompt", text: "Hi" } }],
        nextCursor: null,
      },
      { items: [{ ...item, extra: 1 }], nextCursor: null },
      {
        items: Array(TRANSCRIPT_PAGE_MAX_LIMIT + 1).fill(item),
        nextCursor: null,
      },
      {
        items: [
          {
            ...page.items[2],
            event: {
              ...page.items[2]?.event,
              output: "x".repeat(TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES + 1),
            },
          },
        ],
        nextCursor: null,
      },
    ];
    for (const value of bad) {
      expect(TranscriptPageSchema.safeParse(value).success).toBe(false);
    }
  });
});
