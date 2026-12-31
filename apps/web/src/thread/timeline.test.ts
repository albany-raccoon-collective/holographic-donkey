import { describe, expect, test } from "bun:test";
import {
  type AgentEvent,
  fromClaudeCode,
  recordedAgentEvents,
  type TranscriptEvent,
} from "@holographic-donkey/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ThreadTimeline } from "./ThreadTimeline.tsx";
import { buildTimeline, type Timeline } from "./timeline.ts";

// The timeline reads both shapes of a stored `turn.event` (#1083): the old
// `event` (one Claude Code line) and the new `events` (`TranscriptEvent`)
// that the server stores after #1084 (PR #1113).

const started = (turnId: string) => ({
  type: "turn.started",
  turnId,
  threadId: "thread-1",
  senderUserId: "user-bob",
});
const ended = (turnId: string) => ({
  type: "turn.ended",
  turnId,
  outcome: { status: "completed" },
});
const line = (turnId: string, ...events: TranscriptEvent[]) => ({
  type: "turn.event",
  turnId,
  events,
});

/**
 * An old stored row in the new shape, as the server of #1084 gives it: the
 * events of `fromClaudeCode()`, and no row for a line that gives no event.
 */
function asNewShape(event: AgentEvent): AgentEvent[] {
  if (event.type !== "turn.event" || !("event" in event)) return [event];
  const events = fromClaudeCode(event.event);
  if (events.length === 0) return [];
  return [{ type: "turn.event", turnId: event.turnId, seq: event.seq, events }];
}

const markup = (timeline: Timeline) =>
  renderToStaticMarkup(
    createElement(ThreadTimeline, { timeline, userName: (id: string) => id }),
  );

/** The items, usage, and status of each turn, without the React keys. */
const view = (timeline: Timeline) =>
  timeline.turns.map((turn) => ({
    status: turn.status,
    usage: turn.usage,
    items: turn.items.map(({ key: _key, ...item }) => item),
  }));

describe("old events", () => {
  // The items that the timeline gave for this thread before #1083, with the
  // field names of the new types (`output` in place of `content`, and the
  // usage as `TranscriptUsage`).
  const usage = { input: 4, output: 124, cacheRead: 18039, cacheWrite: 18208 };
  const before: ReturnType<typeof view> = [
    {
      status: "completed",
      usage,
      items: [
        {
          kind: "prompt",
          text: "My codeword is periwinkle. Create a file notes.txt containing the single word ap…",
        },
        {
          kind: "tool",
          id: "toolu_0194fcL5PnEh9yGSiLwbo2n7",
          name: "Write",
          input: { file_path: "…/notes.txt", content: "apple\n" },
          result: {
            output: "File created successfully at: …/notes.txt",
            isError: false,
          },
        },
        {
          kind: "text",
          text: 'I created `notes.txt` containing the word "apple".',
        },
      ],
    },
    {
      status: "completed",
      usage,
      items: [
        { kind: "prompt", text: "What is my codeword?" },
        { kind: "thinking", text: "" },
        { kind: "text", text: "Your codeword is periwinkle." },
      ],
    },
    {
      status: "failed",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      items: [
        { kind: "prompt", text: "Append the word cherry to notes.txt." },
        { kind: "error", detail: "api_error, HTTP 401, authentication_error" },
      ],
    },
  ];

  test("a thread with only old events renders the same items as before", () => {
    // The thread has `system/init`, `system/status`, and `stream_event`
    // lines, which showed nothing before.
    expect(view(buildTimeline(recordedAgentEvents))).toEqual(before);
  });

  test("the same thread stored in the new shape, or in both, renders the same", () => {
    const old = buildTimeline(recordedAgentEvents);
    const converted = recordedAgentEvents.flatMap(asNewShape);
    // The conversion did change the rows, and dropped the `system/status` ones.
    expect(converted.some((e) => "events" in e)).toBe(true);
    expect(converted.some((e) => "event" in e)).toBe(false);
    expect(converted.length).toBeLessThan(recordedAgentEvents.length);
    const mixed = recordedAgentEvents.flatMap((event, i) =>
      i % 2 === 0 ? asNewShape(event) : [event],
    );
    expect(mixed.some((e) => "event" in e)).toBe(true);
    for (const rows of [converted, mixed]) {
      const timeline = buildTimeline(rows);
      expect(timeline.invalidCount).toBe(0);
      expect(view(timeline)).toEqual(before);
      expect(markup(timeline)).toBe(markup(old));
    }
  });

  test("an unknown system subtype and a bad tool_progress stay hidden, as before", () => {
    const timeline = buildTimeline([
      started("turn-1"),
      {
        type: "turn.event",
        turnId: "turn-1",
        event: { type: "system", subtype: "hook_started", hook_id: "h1" },
      },
      {
        type: "turn.event",
        turnId: "turn-1",
        event: {
          type: "tool_progress",
          tool_use_id: "toolu_1",
          elapsed_time_seconds: "soon",
        },
      },
    ]);
    expect(timeline.turns[0]?.items).toEqual([]);
  });
});

describe("new events", () => {
  const p = { parentCallId: null };
  const call = {
    kind: "tool.call",
    ...p,
    callId: "call_1",
    name: "bash",
    toolKind: "shell",
    input: { command: "ls" },
  } as const;

  test("part.delta streams, and its whole text replaces it", () => {
    const delta = (partId: string, part: "text" | "thinking", text: string) =>
      line("turn-1", { kind: "part.delta", ...p, partId, part, text });
    const streaming = buildTimeline([
      started("turn-1"),
      delta("a", "thinking", "Let me "),
      delta("b", "text", "Hello, "),
      delta("a", "thinking", "think."),
      delta("b", "text", "wor"),
    ]);
    expect(streaming.turns[0]?.partial).toEqual([
      { partId: "a", kind: "thinking", text: "Let me think." },
      { partId: "b", kind: "text", text: "Hello, wor" },
    ]);
    expect(markup(streaming)).toContain("Hello, wor");

    const done = buildTimeline([
      started("turn-1"),
      delta("a", "thinking", "Let me "),
      delta("b", "text", "Hello, "),
      line("turn-1", {
        kind: "text",
        ...p,
        partId: "b",
        text: "Hello, world.",
      }),
      // A delta after its whole block does not show again.
      delta("b", "text", "late"),
    ]);
    const turn = done.turns[0];
    expect(turn?.partial).toEqual([
      { partId: "a", kind: "thinking", text: "Let me " },
    ]);
    expect(view(done)[0]?.items).toEqual([
      { kind: "text", text: "Hello, world." },
    ]);
    const html = markup(done);
    expect(html).toContain("Hello, world.");
    expect(html).not.toContain("late");
    // `turn.ended` clears the partial text that has no whole block.
    const closed = buildTimeline([
      started("turn-1"),
      delta("a", "thinking", "Let me "),
      ended("turn-1"),
    ]);
    expect(closed.turns[0]?.partial).toEqual([]);
  });

  test("a tool call, its progress, and its result", () => {
    const progress = (fields: object) =>
      line("turn-1", {
        kind: "tool.progress",
        ...p,
        callId: "call_1",
        ...fields,
      } as TranscriptEvent);
    const base = [started("turn-1"), line("turn-1", call)];
    const tool = (rows: unknown[]) => view(buildTimeline(rows))[0]?.items[0];
    expect(tool([...base, progress({ elapsedSeconds: 7 })])).toMatchObject({
      elapsedSeconds: 7,
    });
    // A heartbeat names the tool in `parentCallId`, and needs its name.
    const heartbeat = (title: string) =>
      progress({
        callId: "call_1-heartbeat-0",
        parentCallId: "call_1",
        elapsedSeconds: 9,
        title,
      });
    expect(tool([...base, heartbeat("bash")])).toMatchObject({
      elapsedSeconds: 9,
    });
    expect(tool([...base, heartbeat("PreToolUse")])).not.toHaveProperty(
      "elapsedSeconds",
    );
    // No time, or 0 seconds, changes nothing.
    expect(tool([...base, progress({ title: "x" })])).not.toHaveProperty(
      "elapsedSeconds",
    );
    expect(tool([...base, progress({ elapsedSeconds: 0 })])).not.toHaveProperty(
      "elapsedSeconds",
    );

    const done = buildTimeline([
      ...base,
      line("turn-1", {
        kind: "tool.result",
        ...p,
        callId: "call_1",
        output: [
          { type: "text", text: "a.txt" },
          { type: "image", mimeType: "image/png" },
        ],
        isError: false,
      }),
    ]);
    expect(view(done)[0]?.items[0]).toMatchObject({
      name: "bash",
      result: { isError: false },
    });
    expect(markup(done)).toContain("a.txt\n[image image/png]");
  });

  test("step and result give the usage", () => {
    const step = (input: number, output: number, cacheRead?: number) =>
      line("turn-1", {
        kind: "step",
        ...p,
        usage: { input, output, ...(cacheRead !== undefined && { cacheRead }) },
      });
    const steps = buildTimeline([
      started("turn-1"),
      step(10, 1),
      step(20, 2, 5),
    ]);
    expect(steps.turns[0]?.usage).toEqual({
      input: 30,
      output: 3,
      cacheRead: 5,
    });
    expect(markup(steps)).toContain("35 in · 3 out");

    const result = buildTimeline([
      started("turn-1"),
      step(10, 1),
      line("turn-1", {
        kind: "result",
        ...p,
        isError: false,
        usage: { input: 100, output: 9 },
      }),
      // A step after the result does not add to the result's usage.
      step(1000, 1000),
    ]);
    expect(result.turns[0]?.usage).toEqual({ input: 100, output: 9 });
    // A result without usage keeps the sum of the steps.
    const noUsage = buildTimeline([
      started("turn-1"),
      step(10, 1),
      line("turn-1", { kind: "result", ...p, isError: false }),
    ]);
    expect(noUsage.turns[0]?.usage).toEqual({ input: 10, output: 1 });
  });

  test("a failed result shows its error", () => {
    const timeline = buildTimeline([
      started("turn-1"),
      line("turn-1", {
        kind: "result",
        ...p,
        isError: true,
        httpStatus: 429,
        errorKind: "rate_limit_error",
      }),
    ]);
    expect(view(timeline)[0]?.items).toEqual([
      { kind: "error", detail: "error, HTTP 429, rate_limit_error" },
    ]);
  });

  test("retry, compaction, and notice show as status lines", () => {
    const timeline = buildTimeline([
      started("turn-1"),
      line(
        "turn-1",
        {
          kind: "retry",
          ...p,
          attempt: 2,
          maxAttempts: 10,
          delayMs: 4000,
          reason: "HTTP 529",
        },
        { kind: "retry", ...p, attempt: 3, reason: "" },
        { kind: "compaction", ...p, phase: "start" },
        {
          kind: "compaction",
          ...p,
          phase: "end",
          trigger: "auto",
          tokensBefore: 150000,
        },
        { kind: "compaction", ...p, phase: "end" },
        { kind: "notice", ...p, text: "Permission asked for bash" },
      ),
    ]);
    const lines = [
      "Retrying the model call (attempt 2 of 10, in 4s): HTTP 529",
      "Retrying the model call (attempt 3)",
      "Compacting the context…",
      "Compacted the context (auto, 150,000 tokens before)",
      "Compacted the context",
      "Permission asked for bash",
    ];
    expect(view(timeline)[0]?.items).toEqual(
      lines.map((text) => ({ kind: "status", text })),
    );
    const html = markup(timeline);
    for (const text of lines) {
      expect(html).toContain(`<p class="item-status muted small">${text}</p>`);
    }
  });

  test("a raw event renders as the generic item", () => {
    const timeline = buildTimeline([
      started("turn-1"),
      line(
        "turn-1",
        {
          kind: "raw",
          ...p,
          harness: "opencode",
          type: "todo.updated",
          value: { todos: [] },
        },
        {
          kind: "raw",
          ...p,
          harness: "claude-code",
          type: "assistant/server_tool_use",
          value: { type: "server_tool_use" },
        },
        // Only a Claude Code `system` line is hidden.
        {
          kind: "raw",
          ...p,
          harness: "pi",
          type: "system/x",
          value: 1,
        },
      ),
    ]);
    expect(view(timeline)[0]?.items).toEqual([
      { kind: "unknown", label: "event todo.updated", value: { todos: [] } },
      {
        kind: "unknown",
        label: "block server_tool_use",
        value: { type: "server_tool_use" },
      },
      { kind: "unknown", label: "event system/x", value: 1 },
    ]);
    expect(markup(timeline)).toContain("Unsupported event todo.updated");
  });

  test("session shows nothing, and prompt shows the sender's words", () => {
    const timeline = buildTimeline([
      started("turn-1"),
      line(
        "turn-1",
        {
          kind: "session",
          ...p,
          harness: "pi",
          harnessVersion: null,
          sessionId: "s1",
          model: null,
        },
        { kind: "prompt", ...p, text: "Hi." },
      ),
    ]);
    expect(view(timeline)[0]?.items).toEqual([{ kind: "prompt", text: "Hi." }]);
  });
});
