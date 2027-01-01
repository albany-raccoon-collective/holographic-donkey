import { describe, expect, test } from "bun:test";
import {
  AgentEventSchema,
  AgentRunnerOutputLineSchema,
  type ClaudeCodeEvent,
  ClaudeCodeEventSchema,
  RunnerTurnEventSchema,
  TurnEventSchema,
} from "./agent-events.ts";
import { recordedAgentEvents, streamJsonExamples } from "./fixtures.ts";
import {
  cutToolResult,
  cutUtf8,
  rawEvent,
  rawValueBytes,
  TRANSCRIPT_EVENTS_MAX,
  TRANSCRIPT_RAW_MAX_BYTES,
  TRANSCRIPT_SUMMARY_MAX_BYTES,
  TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES,
  type TranscriptEvent,
  TranscriptEventSchema,
  TranscriptUsageSchema,
  toolOutputBytes,
} from "./transcript.ts";
import {
  claudeCodeToolKind,
  fromClaudeCode,
  turnTranscript,
} from "./transcript-claude-code.ts";

// The neutral transcript (#1060 part 1, #1082).

const cc = (value: unknown): ClaudeCodeEvent =>
  ClaudeCodeEventSchema.parse(value);

const good: Record<TranscriptEvent["kind"], TranscriptEvent> = {
  session: {
    kind: "session",
    parentCallId: null,
    harness: "opencode",
    harnessVersion: "1.19.6",
    sessionId: "ses_1",
    model: null,
  },
  prompt: { kind: "prompt", parentCallId: null, text: "Fix the bug" },
  text: { kind: "text", parentCallId: "toolu_1", partId: "p1", text: "Done." },
  thinking: {
    kind: "thinking",
    parentCallId: null,
    partId: "p2",
    text: "",
    redacted: true,
  },
  "part.delta": {
    kind: "part.delta",
    parentCallId: null,
    partId: "p1",
    part: "text",
    text: "Do",
  },
  "tool.call": {
    kind: "tool.call",
    parentCallId: null,
    callId: "call_1",
    name: "bash",
    toolKind: "shell",
    input: { command: "ls" },
  },
  "tool.progress": {
    kind: "tool.progress",
    parentCallId: null,
    callId: "call_1",
    elapsedSeconds: 3,
    title: "Listing files",
    output: "a.txt\n",
  },
  "tool.result": {
    kind: "tool.result",
    parentCallId: null,
    callId: "call_1",
    output: [
      { type: "text", text: "a.txt" },
      { type: "image", mimeType: "image/png" },
    ],
    isError: false,
  },
  step: {
    kind: "step",
    parentCallId: null,
    model: "claude-opus-5-5",
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 5 },
    stopReason: "tool_use",
  },
  retry: {
    kind: "retry",
    parentCallId: null,
    attempt: 2,
    maxAttempts: 10,
    delayMs: 1500,
    reason: "overloaded",
  },
  compaction: {
    kind: "compaction",
    parentCallId: null,
    phase: "start",
    trigger: "auto",
    tokensBefore: 180000,
  },
  notice: { kind: "notice", parentCallId: null, text: "Permission asked" },
  result: {
    kind: "result",
    parentCallId: null,
    isError: true,
    usage: { input: 0, output: 0 },
    errorKind: "authentication_error",
    httpStatus: 401,
    detail: "api_error",
  },
  raw: {
    kind: "raw",
    parentCallId: null,
    harness: "pi",
    type: "session_info_changed",
    value: { name: "x" },
  },
};

// One bad value for each kind: each breaks one rule of that kind.
const bad: Record<TranscriptEvent["kind"], unknown> = {
  session: { ...good.session, harness: "codex" },
  prompt: { ...good.prompt, text: 1 },
  text: { ...good.text, partId: "" },
  thinking: { ...good.thinking, redacted: "yes" },
  "part.delta": { ...good["part.delta"], part: "tool" },
  "tool.call": { ...good["tool.call"], toolKind: "bash" },
  "tool.progress": { ...good["tool.progress"], elapsedSeconds: -1 },
  "tool.result": {
    ...good["tool.result"],
    output: [{ type: "image", data: "aGk=" }],
  },
  step: { ...good.step, usage: { input: 1 } },
  retry: { ...good.retry, attempt: 0 },
  compaction: { ...good.compaction, phase: "middle" },
  notice: { ...good.notice, text: "x".repeat(2001) },
  result: { ...good.result, httpStatus: 42 },
  raw: { ...good.raw, type: "" },
};

describe("TranscriptEventSchema", () => {
  for (const [kind, value] of Object.entries(good)) {
    test(`a good ${kind} event parses unchanged`, () => {
      expect(TranscriptEventSchema.parse(value)).toEqual(value);
    });
    test(`a bad ${kind} event is refused`, () => {
      expect(
        TranscriptEventSchema.safeParse(bad[kind as TranscriptEvent["kind"]])
          .success,
      ).toBe(false);
    });
    test(`a ${kind} event without parentCallId is refused`, () => {
      const { parentCallId: _, ...rest } = value;
      expect(TranscriptEventSchema.safeParse(rest).success).toBe(false);
    });
    test(`a ${kind} event with an unknown field is refused`, () => {
      expect(
        TranscriptEventSchema.safeParse({ ...value, extra: 1 }).success,
      ).toBe(false);
    });
  }

  test("an unknown kind is refused", () => {
    expect(
      TranscriptEventSchema.safeParse({ kind: "todo", parentCallId: null })
        .success,
    ).toBe(false);
  });

  test("each toolKind of D-Q4 parses, and no other", () => {
    for (const toolKind of [
      "shell",
      "read",
      "write",
      "edit",
      "search",
      "web",
      "task",
      "mcp",
      "other",
    ]) {
      expect(
        TranscriptEventSchema.safeParse({ ...good["tool.call"], toolKind })
          .success,
      ).toBe(true);
    }
    expect(
      TranscriptEventSchema.safeParse({
        ...good["tool.call"],
        toolKind: "unknown",
      }).success,
    ).toBe(false);
  });

  test("usage counts are whole numbers from 0", () => {
    expect(
      TranscriptUsageSchema.safeParse({ input: 0, output: 0 }).success,
    ).toBe(true);
    expect(
      TranscriptUsageSchema.safeParse({ input: 1.5, output: 0 }).success,
    ).toBe(false);
    expect(
      TranscriptUsageSchema.safeParse({ input: 0, output: 0, cacheRead: -1 })
        .success,
    ).toBe(false);
  });
});

describe("tool.result output limit (#1086)", () => {
  const MAX = TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES;
  const result = (output: unknown, extra: object = {}) => ({
    kind: "tool.result",
    parentCallId: null,
    callId: "call_1",
    output,
    isError: false,
    ...extra,
  });
  const parses = (value: unknown) =>
    TranscriptEventSchema.safeParse(value).success;

  test("the limit is 256 KiB", () => {
    expect(MAX).toBe(256 * 1024);
  });

  test("a tool.result without truncated parses, as before #1086", () => {
    expect(parses(result("a.txt\n"))).toBe(true);
    expect(parses(result([{ type: "text", text: "a" }]))).toBe(true);
  });

  test("an output at the limit parses; one byte over is refused, also with truncated", () => {
    expect(parses(result("a".repeat(MAX)))).toBe(true);
    expect(parses(result("a".repeat(MAX + 1)))).toBe(false);
    expect(parses(result("a".repeat(MAX + 1), { truncated: true }))).toBe(
      false,
    );
    // The limit counts UTF-8 bytes, not characters: "é" is 2 bytes.
    expect(parses(result("é".repeat(MAX / 2)))).toBe(true);
    expect(parses(result(`${"é".repeat(MAX / 2)}a`))).toBe(false);
  });

  test("a list output counts the sum of its text parts, and an image counts 0", () => {
    const half = { type: "text", text: "a".repeat(MAX / 2) } as const;
    const image = { type: "image", mimeType: "image/png" } as const;
    expect(parses(result([half, image, half]))).toBe(true);
    expect(parses(result([half, half, { type: "text", text: "a" }]))).toBe(
      false,
    );
    expect(toolOutputBytes([half, image])).toBe(MAX / 2);
  });

  test("truncated is only true", () => {
    expect(parses(result("a", { truncated: true }))).toBe(true);
    expect(parses(result("a", { truncated: false }))).toBe(false);
    expect(parses(result("a", { truncated: "yes" }))).toBe(false);
  });

  test("cutToolResult keeps an output that fits as it is", () => {
    const fits = result("a".repeat(MAX)) as Parameters<typeof cutToolResult>[0];
    expect(cutToolResult(fits)).toBe(fits);
  });

  test("cutToolResult cuts a long string to the limit and sets truncated", () => {
    const cut = cutToolResult(
      result(`${"a".repeat(MAX)}tail`) as Parameters<typeof cutToolResult>[0],
    );
    expect(cut.truncated).toBe(true);
    expect(cut.output).toBe("a".repeat(MAX));
    expect(parses(cut)).toBe(true);
  });

  test("cutToolResult never cuts a UTF-8 character or a surrogate pair in two", () => {
    // "é" is 2 bytes and "😀" is 4 bytes (2 UTF-16 units).
    const odd = cutToolResult(
      result(`a${"é".repeat(MAX)}`) as Parameters<typeof cutToolResult>[0],
    );
    expect(odd.output).toBe(`a${"é".repeat(MAX / 2 - 1)}`);
    const emoji = cutToolResult(
      result(`ab${"😀".repeat(MAX)}`) as Parameters<typeof cutToolResult>[0],
    );
    expect(emoji.output).toBe(`ab${"😀".repeat(MAX / 4 - 1)}`);
    expect(parses(odd)).toBe(true);
    expect(parses(emoji)).toBe(true);
    // A lone high surrogate is 3 bytes of UTF-8, so 4 bytes could hold "a" and half of "😀".
    expect(cutUtf8("a😀", 4)).toBe("a");
    expect(cutUtf8("a😀", 5)).toBe("a😀");
  });

  test("cutToolResult keeps list parts in order, cuts the part over the limit, and drops the rest", () => {
    const image = { type: "image", mimeType: "image/png" } as const;
    const cut = cutToolResult(
      result([
        { type: "text", text: "a".repeat(MAX - 10) },
        image,
        { type: "text", text: "b".repeat(20) },
        image,
        { type: "text", text: "c" },
      ]) as Parameters<typeof cutToolResult>[0],
    );
    expect(cut).toEqual(
      result(
        [
          { type: "text", text: "a".repeat(MAX - 10) },
          image,
          { type: "text", text: "b".repeat(10) },
        ],
        { truncated: true },
      ) as typeof cut,
    );
    expect(parses(cut)).toBe(true);
  });

  test("fromClaudeCode cuts a tool_result over the limit, so an old row still parses", () => {
    const line = {
      ...streamJsonExamples.userToolResult,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_a",
            content: "x".repeat(MAX + 100),
          },
        ],
      },
    };
    const [event] = fromClaudeCode(cc(line));
    expect(event).toMatchObject({
      kind: "tool.result",
      output: "x".repeat(MAX),
      truncated: true,
    });
    expect(parses(event)).toBe(true);
  });
});

describe("compaction summary (#1086)", () => {
  const end = {
    kind: "compaction",
    parentCallId: null,
    phase: "end",
    trigger: "auto",
  } as const;
  const parses = (value: unknown) =>
    TranscriptEventSchema.safeParse(value).success;

  test("a compaction with a summary parses, and one without it still parses", () => {
    const value = { ...end, summary: "We fixed the login bug." };
    expect(TranscriptEventSchema.parse(value)).toEqual(value);
    expect(parses(end)).toBe(true);
  });

  test("a summary over the limit, or not a string, is refused", () => {
    expect(TRANSCRIPT_SUMMARY_MAX_BYTES).toBe(256 * 1024);
    expect(
      parses({ ...end, summary: "a".repeat(TRANSCRIPT_SUMMARY_MAX_BYTES) }),
    ).toBe(true);
    expect(
      parses({ ...end, summary: "a".repeat(TRANSCRIPT_SUMMARY_MAX_BYTES + 1) }),
    ).toBe(false);
    expect(parses({ ...end, summary: 1 })).toBe(false);
  });
});

describe("raw", () => {
  // A string of n ASCII characters has a JSON text of n + 2 bytes.
  const sized = (bytes: number) => "a".repeat(bytes - 2);

  test("the raw limit is 64 KiB, as D-Q3 decided", () => {
    expect(TRANSCRIPT_RAW_MAX_BYTES).toBe(65536);
    // A literal boundary, not one computed from the constant.
    const fits = "a".repeat(65536 - 2);
    const over = "a".repeat(65536 - 1);
    expect(
      TranscriptEventSchema.safeParse({ ...good.raw, value: fits }).success,
    ).toBe(true);
    expect(
      TranscriptEventSchema.safeParse({ ...good.raw, value: over }).success,
    ).toBe(false);
  });

  test("a raw value of exactly 64 KiB parses", () => {
    const value = sized(TRANSCRIPT_RAW_MAX_BYTES);
    expect(rawValueBytes(value)).toBe(TRANSCRIPT_RAW_MAX_BYTES);
    expect(
      TranscriptEventSchema.safeParse({ ...good.raw, value }).success,
    ).toBe(true);
  });

  test("a raw value over 64 KiB is refused", () => {
    const value = sized(TRANSCRIPT_RAW_MAX_BYTES + 1);
    expect(
      TranscriptEventSchema.safeParse({ ...good.raw, value }).success,
    ).toBe(false);
  });

  test("the raw size counts UTF-8 bytes, not characters", () => {
    // Each "é" is 2 bytes in UTF-8.
    const value = "é".repeat(TRANSCRIPT_RAW_MAX_BYTES / 2);
    expect(value.length).toBeLessThan(TRANSCRIPT_RAW_MAX_BYTES);
    expect(
      TranscriptEventSchema.safeParse({ ...good.raw, value }).success,
    ).toBe(false);
  });

  test("a raw event with no value is refused", () => {
    const { value: _, ...rest } = good.raw as { value: unknown };
    expect(TranscriptEventSchema.safeParse(rest).success).toBe(false);
  });

  test("rawEvent keeps a value that fits", () => {
    expect(rawEvent("pi", "custom", { a: 1 }, "call_1")).toEqual({
      kind: "raw",
      parentCallId: "call_1",
      harness: "pi",
      type: "custom",
      value: { a: 1 },
    });
  });

  test("rawEvent cuts a large value to the longest start that fits", () => {
    const value = { text: `"${"x\n".repeat(TRANSCRIPT_RAW_MAX_BYTES)}` };
    const event = rawEvent("claude-code", "big", value);
    expect(event.truncated).toBe(true);
    expect(typeof event.value).toBe("string");
    const cut = event.value as string;
    expect(JSON.stringify(value).startsWith(cut)).toBe(true);
    expect(rawValueBytes(cut)).toBeLessThanOrEqual(TRANSCRIPT_RAW_MAX_BYTES);
    // One more character would not fit.
    const longer = JSON.stringify(value).slice(0, cut.length + 1);
    expect(rawValueBytes(longer)).toBeGreaterThan(TRANSCRIPT_RAW_MAX_BYTES);
    expect(TranscriptEventSchema.safeParse(event).success).toBe(true);
  });

  test("rawEvent makes an event that parses from a value that is not JSON", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const value of [undefined, cycle, 10n]) {
      const event = rawEvent("claude-code", "x", value);
      expect(event.truncated).toBe(true);
      expect(TranscriptEventSchema.safeParse(event).success).toBe(true);
    }
  });

  test("rawEvent cuts a long type and drops a bad parentCallId", () => {
    const event = rawEvent("claude-code", "t".repeat(300), 1, "");
    expect(event.type).toHaveLength(200);
    expect(event.parentCallId).toBeNull();
    expect(rawEvent("claude-code", "", 1).type).toBe("unknown");
    expect(
      rawEvent("claude-code", "x", 1, "p".repeat(201)).parentCallId,
    ).toBeNull();
  });
});

describe("fromClaudeCode on each fixture", () => {
  const ex = streamJsonExamples;
  const expected: Record<keyof typeof ex, TranscriptEvent[]> = {
    systemInit: [
      {
        kind: "session",
        parentCallId: null,
        harness: "claude-code",
        harnessVersion: "2.1.337",
        sessionId: "db1cc7b5-fd1d-411d-b29e-dc7583d76e71",
        model: "claude-sonnet-5-5",
      },
    ],
    systemStatus: [],
    userReplay: [
      {
        kind: "prompt",
        parentCallId: null,
        text: ex.userReplay.message.content,
      },
    ],
    userToolResult: [
      {
        kind: "tool.result",
        parentCallId: null,
        callId: "toolu_0194fcL5PnEh9yGSiLwbo2n7",
        output: "File created successfully at: …/notes.txt",
        isError: false,
      },
    ],
    assistantToolUse: [
      {
        kind: "tool.call",
        parentCallId: null,
        callId: "toolu_0194fcL5PnEh9yGSiLwbo2n7",
        name: "Write",
        toolKind: "write",
        input: { file_path: "…/notes.txt", content: "apple\n" },
      },
    ],
    assistantText: [
      {
        kind: "text",
        parentCallId: null,
        partId: "cdb8fe35-….0",
        text: 'I created `notes.txt` containing the word "apple".',
      },
    ],
    assistantThinking: [
      {
        kind: "thinking",
        parentCallId: null,
        partId: "c2ebc5f6-….0",
        text: "",
      },
    ],
    streamMessageStart: [
      {
        kind: "raw",
        parentCallId: null,
        harness: "claude-code",
        type: "stream_event",
        value: ex.streamMessageStart,
      },
    ],
    streamContentBlockStart: [
      {
        kind: "raw",
        parentCallId: null,
        harness: "claude-code",
        type: "stream_event",
        value: ex.streamContentBlockStart,
      },
    ],
    streamContentBlockDelta: [
      {
        kind: "raw",
        parentCallId: null,
        harness: "claude-code",
        type: "stream_event",
        value: ex.streamContentBlockDelta,
      },
    ],
    streamContentBlockStop: [
      {
        kind: "raw",
        parentCallId: null,
        harness: "claude-code",
        type: "stream_event",
        value: ex.streamContentBlockStop,
      },
    ],
    streamMessageDelta: [
      {
        kind: "raw",
        parentCallId: null,
        harness: "claude-code",
        type: "stream_event",
        value: ex.streamMessageDelta,
      },
    ],
    streamMessageStop: [
      {
        kind: "raw",
        parentCallId: null,
        harness: "claude-code",
        type: "stream_event",
        value: ex.streamMessageStop,
      },
    ],
    resultSuccess: [
      {
        kind: "result",
        parentCallId: null,
        isError: false,
        text: 'I created `notes.txt` containing the word "apple".',
        usage: { input: 4, output: 124, cacheRead: 18039, cacheWrite: 18208 },
        detail: "completed",
      },
    ],
  };

  for (const [name, example] of Object.entries(ex)) {
    test(`the fixture ${name}`, () => {
      const events = fromClaudeCode(cc(example));
      expect(events).toEqual(expected[name as keyof typeof ex]);
      for (const event of events) {
        expect(TranscriptEventSchema.parse(event)).toEqual(event);
      }
    });
  }

  test("the failed result of the recorded turn 3", () => {
    const failed = recordedAgentEvents.find(
      (e) =>
        e.type === "turn.event" &&
        e.turnId === "turn-3" &&
        "event" in e &&
        e.event.type === "result",
    );
    if (failed?.type !== "turn.event" || !("event" in failed)) {
      throw new Error("no result in turn 3");
    }
    expect(fromClaudeCode(failed.event)).toEqual([
      {
        kind: "result",
        parentCallId: null,
        isError: true,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        errorKind: "authentication_error",
        httpStatus: 401,
        detail: "api_error",
      },
    ]);
  });

  test("each line of the recorded stream gives events that parse", () => {
    let lines = 0;
    for (const e of recordedAgentEvents) {
      if (e.type !== "turn.event") continue;
      lines++;
      const events = turnTranscript(e);
      expect(events.length).toBeLessThanOrEqual(TRANSCRIPT_EVENTS_MAX);
      for (const event of events) {
        expect(TranscriptEventSchema.safeParse(event).success).toBe(true);
      }
    }
    expect(lines).toBeGreaterThan(20);
  });
});

describe("fromClaudeCode", () => {
  test("an unknown type gives raw with the whole line", () => {
    const line = { type: "rate_limit_notice", retry_after_ms: 1200 };
    expect(fromClaudeCode(cc(line))).toEqual([
      {
        kind: "raw",
        parentCallId: null,
        harness: "claude-code",
        type: "rate_limit_notice",
        value: line,
      },
    ]);
  });

  test("an unknown system subtype gives raw with the whole line", () => {
    const line = { type: "system", subtype: "hook_started", hook: "x" };
    expect(fromClaudeCode(cc(line))).toEqual([
      {
        kind: "raw",
        parentCallId: null,
        harness: "claude-code",
        type: "system/hook_started",
        value: line,
      },
    ]);
  });

  test("a user line with 2 tool_result blocks gives 2 tool.result events", () => {
    const line = {
      ...streamJsonExamples.userToolResult,
      parent_tool_use_id: "toolu_task",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_a", content: "one" },
          {
            type: "tool_result",
            tool_use_id: "toolu_b",
            is_error: true,
            content: [
              { type: "text", text: "two" },
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "x" },
              },
              { type: "document", title: "d" },
            ],
          },
        ],
      },
    };
    expect(fromClaudeCode(cc(line))).toEqual([
      {
        kind: "tool.result",
        parentCallId: "toolu_task",
        callId: "toolu_a",
        output: "one",
        isError: false,
      },
      {
        kind: "tool.result",
        parentCallId: "toolu_task",
        callId: "toolu_b",
        output: [
          { type: "text", text: "two" },
          { type: "image", mimeType: "image/png" },
          { type: "text", text: "[document]" },
        ],
        isError: true,
      },
    ]);
  });

  test("a user line with text and an unknown block gives prompt and raw", () => {
    const image = { type: "image", source: { media_type: "image/png" } };
    const line = {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "Hi" }, image] },
      parent_tool_use_id: null,
    };
    expect(fromClaudeCode(cc(line))).toEqual([
      { kind: "prompt", parentCallId: null, text: "Hi" },
      {
        kind: "raw",
        parentCallId: null,
        harness: "claude-code",
        type: "user/image",
        value: image,
      },
    ]);
  });

  test("an assistant line of a subagent keeps its parentCallId and each block", () => {
    const block = { type: "server_tool_use", id: "s1" };
    const line = {
      type: "assistant",
      message: {
        id: "msg_1",
        model: "m",
        content: [
          { type: "thinking", thinking: "Hmm" },
          { type: "redacted_thinking", data: "x" },
          { type: "text", text: "Hello" },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "mcp__hd__get_thread",
            input: {},
          },
          block,
        ],
      },
      parent_tool_use_id: "toolu_task",
    };
    expect(fromClaudeCode(cc(line))).toEqual([
      {
        kind: "thinking",
        parentCallId: "toolu_task",
        partId: "msg_1.0",
        text: "Hmm",
      },
      {
        kind: "thinking",
        parentCallId: "toolu_task",
        partId: "msg_1.1",
        text: "",
        redacted: true,
      },
      {
        kind: "text",
        parentCallId: "toolu_task",
        partId: "msg_1.2",
        text: "Hello",
      },
      {
        kind: "tool.call",
        parentCallId: "toolu_task",
        callId: "toolu_1",
        name: "mcp__hd__get_thread",
        toolKind: "mcp",
        input: {},
      },
      {
        kind: "raw",
        parentCallId: "toolu_task",
        harness: "claude-code",
        type: "assistant/server_tool_use",
        value: block,
      },
    ]);
  });

  test("two assistant lines of one message get different partIds", () => {
    const a = fromClaudeCode(cc(streamJsonExamples.assistantText));
    const b = fromClaudeCode(
      cc({
        ...streamJsonExamples.assistantText,
        uuid: "another-uuid",
      }),
    );
    expect(a[0]).toMatchObject({ kind: "text" });
    expect(b[0]).toMatchObject({ kind: "text" });
    expect((a[0] as { partId: string }).partId).not.toBe(
      (b[0] as { partId: string }).partId,
    );
  });

  test("tool_progress gives tool.progress", () => {
    const line = {
      type: "tool_progress",
      tool_use_id: "toolu_1",
      tool_name: "Bash",
      parent_tool_use_id: null,
      elapsed_time_seconds: 12.7,
    };
    expect(fromClaudeCode(cc(line))).toEqual([
      {
        kind: "tool.progress",
        parentCallId: null,
        callId: "toolu_1",
        elapsedSeconds: 12,
        title: "Bash",
      },
    ]);
    const { elapsed_time_seconds: _, ...noSeconds } = line;
    expect(fromClaudeCode(cc(noSeconds))).toEqual([
      {
        kind: "tool.progress",
        parentCallId: null,
        callId: "toolu_1",
        title: "Bash",
      },
    ]);
  });

  test("tool_progress with no tool_use_id gives raw", () => {
    const line = { type: "tool_progress", elapsed_time_seconds: 1 };
    expect(fromClaudeCode(cc(line))).toMatchObject([
      { kind: "raw", type: "tool_progress", value: line },
    ]);
  });

  test("compact_boundary gives compaction end", () => {
    const line = {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", pre_tokens: 150000 },
    };
    expect(fromClaudeCode(cc(line))).toEqual([
      {
        kind: "compaction",
        parentCallId: null,
        phase: "end",
        trigger: "auto",
        tokensBefore: 150000,
      },
    ]);
  });

  test("api_retry gives retry, and a line of another shape gives raw", () => {
    const line = {
      type: "system",
      subtype: "api_retry",
      attempt: 2,
      max_retries: 10,
      retry_delay_ms: 1200,
      error_status: 529,
    };
    expect(fromClaudeCode(cc(line))).toEqual([
      {
        kind: "retry",
        parentCallId: null,
        attempt: 2,
        maxAttempts: 10,
        delayMs: 1200,
        reason: "HTTP 529",
      },
    ]);
    const other = { type: "system", subtype: "api_retry", attempt: "two" };
    expect(fromClaudeCode(cc(other))).toMatchObject([
      { kind: "raw", type: "system/api_retry", value: other },
    ]);
  });

  test("system/init with no version and an empty model gives nulls", () => {
    const { claude_code_version: _, ...init }: Record<string, unknown> = {
      ...streamJsonExamples.systemInit,
      model: "",
    };
    expect(fromClaudeCode(cc(init))).toMatchObject([
      { kind: "session", harnessVersion: null, model: null },
    ]);
  });

  test("a line whose events do not parse gives one raw with the whole line", () => {
    const line = {
      ...streamJsonExamples.assistantToolUse,
      message: {
        ...streamJsonExamples.assistantToolUse.message,
        content: [
          { type: "text", text: "ok" },
          { type: "tool_use", id: "t".repeat(201), name: "Bash", input: {} },
        ],
      },
    };
    expect(fromClaudeCode(cc(line))).toEqual([
      {
        kind: "raw",
        parentCallId: null,
        harness: "claude-code",
        type: "assistant",
        value: line,
      },
    ]);
  });

  test("a line with more than 64 events gives one raw", () => {
    const content = Array.from({ length: TRANSCRIPT_EVENTS_MAX + 1 }, () => ({
      type: "text",
      text: "x",
    }));
    const line = { type: "user", message: { role: "user", content } };
    // A user line needs parent_tool_use_id, so this one is also a raw line.
    const full = { ...line, parent_tool_use_id: null };
    expect(fromClaudeCode(cc(full))).toMatchObject([
      { kind: "raw", type: "user" },
    ]);
    const exact = {
      ...full,
      message: { role: "user", content: content.slice(1) },
    };
    expect(fromClaudeCode(cc(exact))).toHaveLength(TRANSCRIPT_EVENTS_MAX);
  });

  test("a known type that does not match its schema gives raw", () => {
    // ClaudeCodeEventSchema refuses these lines, but a stored row is jsonb
    // and the type of the parameter does not prove its shape.
    const lines = [
      { type: "assistant", message: { id: 1 } },
      { type: "user", message: "hi" },
      { type: "result", is_error: "no" },
      { type: "system", subtype: "init" },
    ];
    for (const line of lines) {
      const events = fromClaudeCode(line as unknown as ClaudeCodeEvent);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: "raw", value: line });
    }
  });

  test("the function is pure: the same line gives the same events, and the line does not change", () => {
    for (const example of Object.values(streamJsonExamples)) {
      const before = structuredClone(example);
      expect(fromClaudeCode(cc(example))).toEqual(fromClaudeCode(cc(example)));
      expect(example as unknown).toEqual(before);
    }
  });
});

test("claudeCodeToolKind", () => {
  const cases: [string, string][] = [
    ["Bash", "shell"],
    ["Read", "read"],
    ["Write", "write"],
    ["Edit", "edit"],
    ["MultiEdit", "edit"],
    ["Glob", "search"],
    ["Grep", "search"],
    ["WebFetch", "web"],
    ["WebSearch", "web"],
    ["Task", "task"],
    ["Agent", "task"],
    ["mcp__hd__get_thread", "mcp"],
    ["TodoWrite", "other"],
    ["bash", "other"],
    ["constructor", "other"],
  ];
  for (const [name, kind] of cases) {
    expect([name, claudeCodeToolKind(name)]).toEqual([name, kind]);
  }
});

describe("turn.event", () => {
  const old = {
    type: "turn.event",
    turnId: "turn-1",
    seq: 1,
    event: streamJsonExamples.assistantText,
  };
  const neu = {
    type: "turn.event",
    turnId: "turn-1",
    seq: 2,
    events: [good.text, good["tool.call"]],
  };

  test("an old line (with event) and a new line (with events) both parse", () => {
    const schemas: { parse(value: unknown): unknown }[] = [
      TurnEventSchema,
      RunnerTurnEventSchema,
      AgentEventSchema,
      AgentRunnerOutputLineSchema,
    ];
    for (const schema of schemas) {
      expect(schema.parse(old)).toEqual(old);
      expect(schema.parse(neu)).toEqual(neu);
    }
  });

  test("a line with both event and events, or neither, is refused", () => {
    const { events: _, ...neither } = neu;
    for (const value of [{ ...neu, event: old.event }, neither]) {
      expect(TurnEventSchema.safeParse(value).success).toBe(false);
      expect(AgentEventSchema.safeParse(value).success).toBe(false);
    }
  });

  test("events holds 1 to 64 valid events", () => {
    const many = (n: number) => ({
      ...neu,
      events: Array.from({ length: n }, () => good.prompt),
    });
    expect(TurnEventSchema.safeParse(many(0)).success).toBe(false);
    expect(TurnEventSchema.safeParse(many(1)).success).toBe(true);
    expect(TurnEventSchema.safeParse(many(64)).success).toBe(true);
    expect(TurnEventSchema.safeParse(many(65)).success).toBe(false);
    expect(
      TurnEventSchema.safeParse({ ...neu, events: [bad.prompt] }).success,
    ).toBe(false);
  });

  test("the runner must send seq in both shapes", () => {
    const { seq: _a, ...oldNoSeq } = old;
    const { seq: _b, ...newNoSeq } = neu;
    expect(TurnEventSchema.safeParse(oldNoSeq).success).toBe(true);
    expect(TurnEventSchema.safeParse(newNoSeq).success).toBe(true);
    expect(RunnerTurnEventSchema.safeParse(oldNoSeq).success).toBe(false);
    expect(RunnerTurnEventSchema.safeParse(newNoSeq).success).toBe(false);
    expect(AgentRunnerOutputLineSchema.safeParse(newNoSeq).success).toBe(false);
  });

  test("turnTranscript reads both shapes", () => {
    expect(turnTranscript(TurnEventSchema.parse(old))).toEqual(
      fromClaudeCode(cc(old.event)),
    );
    expect(turnTranscript(TurnEventSchema.parse(neu))).toEqual(neu.events);
  });
});
