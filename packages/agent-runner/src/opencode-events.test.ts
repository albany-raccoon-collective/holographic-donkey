// The translation of opencode's SSE events (#1066), without a server.
import { expect, test } from "bun:test";
import {
  TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES,
  TranscriptEventSchema,
} from "@holographic-donkey/protocol";
import { opencodeToolsOff } from "./opencode.ts";
import { OpencodeTurnEvents, opencodeToolKind } from "./opencode-events.ts";

const ROOT = "ses_root";
const part = (p: Record<string, unknown>) => ({
  type: "message.part.updated",
  properties: {
    sessionID: p.sessionID ?? ROOT,
    part: { sessionID: ROOT, messageID: "msg_a", ...p },
  },
});
const assistant = (sessionID = ROOT, id = "msg_a") => ({
  type: "message.updated",
  properties: { sessionID, info: { id, sessionID, role: "assistant" } },
});
const status = (
  type: string,
  extra: Record<string, unknown> = {},
  sessionID = ROOT,
) => ({
  type: "session.status",
  properties: { sessionID, status: { type, ...extra } },
});

test("each event of the translation matches the transcript contract", () => {
  const t = new OpencodeTurnEvents(ROOT, new Set(["hd"]));
  t.prompted();
  const out = [
    status("busy"),
    assistant(),
    part({ id: "p1", type: "reasoning", text: "", time: { start: 1 } }),
    {
      type: "message.part.delta",
      properties: {
        sessionID: ROOT,
        messageID: "msg_a",
        partID: "p1",
        field: "text",
        delta: "hm",
      },
    },
    part({
      id: "p1",
      type: "reasoning",
      text: "hm",
      time: { start: 1, end: 2 },
    }),
    part({
      id: "p2",
      type: "tool",
      tool: "hd_submit_review",
      callID: "c1",
      state: { status: "running", input: { a: 1 } },
    }),
    part({
      id: "p2",
      type: "tool",
      tool: "hd_submit_review",
      callID: "c1",
      state: { status: "error", input: { a: 1 }, error: "no" },
    }),
    part({ id: "p3", type: "compaction", auto: true }),
    { type: "session.compacted", properties: { sessionID: ROOT } },
    status("retry", {
      attempt: 2,
      message: "overloaded",
      next: Date.now() + 1000,
    }),
    part({ id: "p4", type: "patch", hash: "abc", files: ["a.ts"] }),
    status("idle"),
  ].flatMap((e) => t.translate(e));
  for (const event of out)
    expect(TranscriptEventSchema.safeParse(event).success).toBe(true);
  expect(out.map((e) => e.kind)).toEqual([
    "part.delta",
    "thinking",
    "tool.call",
    "tool.result",
    "compaction",
    "compaction",
    "retry",
    "raw",
    "result",
  ]);
  expect(out[2]).toMatchObject({ toolKind: "mcp", name: "hd_submit_review" });
  expect(out[3]).toMatchObject({ isError: true, output: "no" });
  expect(out[4]).toMatchObject({ phase: "start", trigger: "auto" });
  expect(out[5]).toMatchObject({ phase: "end" });
  expect(out[6]).toMatchObject({ attempt: 2, reason: "overloaded" });
  expect(t.ended).toBe(true);
  expect(t.outcome()).toEqual({ status: "completed" });
});

test("an idle before the session was busy is not the end of the turn", () => {
  const t = new OpencodeTurnEvents(ROOT, new Set());
  t.prompted();
  expect(t.translate(status("idle"))).toEqual([]);
  expect(t.ended).toBe(false);
  t.translate(status("busy"));
  expect(t.translate(status("idle")).map((e) => e.kind)).toEqual(["result"]);
  // A second idle gives no second result.
  expect(t.translate(status("idle"))).toEqual([]);
});

test("a subagent's idle does not end the turn, and an unknown session is not the turn's", () => {
  const t = new OpencodeTurnEvents(ROOT, new Set());
  t.prompted();
  t.translate(status("busy"));
  t.translate(assistant());
  t.translate(
    part({
      id: "t",
      type: "tool",
      tool: "task",
      callID: "task1",
      state: { status: "running", input: {} },
    }),
  );
  const created = {
    type: "session.created",
    properties: {
      sessionID: "ses_child",
      info: { id: "ses_child", parentID: ROOT },
    },
  };
  expect(t.owns(created)).toBe(true);
  t.translate(created);
  expect(t.owns(status("busy", {}, "ses_child"))).toBe(true);
  expect(t.owns(status("busy", {}, "ses_other"))).toBe(false);
  expect(t.translate(status("idle", {}, "ses_child"))).toEqual([]);
  expect(t.ended).toBe(false);
  t.translate(assistant("ses_child", "msg_c"));
  const text = t.translate(
    part({
      id: "ct",
      sessionID: "ses_child",
      messageID: "msg_c",
      type: "text",
      text: "sub",
      time: { start: 1, end: 2 },
    }),
  );
  expect(text).toEqual([
    { kind: "text", parentCallId: "task1", partId: "ct", text: "sub" },
  ]);
});

test("a large tool output is cut, and an abort or an error gives a failed outcome", () => {
  const t = new OpencodeTurnEvents(ROOT, new Set());
  const big = "x".repeat(TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES + 10);
  const [, result] = t.translate(
    part({
      id: "b",
      type: "tool",
      tool: "bash",
      callID: "c",
      state: { status: "completed", input: {}, output: big },
    }),
  );
  expect(result).toMatchObject({ kind: "tool.result", truncated: true });
  expect(TranscriptEventSchema.safeParse(result).success).toBe(true);

  const aborted = new OpencodeTurnEvents(ROOT, new Set());
  aborted.translate({
    type: "session.error",
    properties: {
      sessionID: ROOT,
      error: { name: "MessageAbortedError", data: { message: "Aborted" } },
    },
  });
  expect(aborted.outcome()).toEqual({
    status: "failed",
    reason: "opencode aborted the turn.",
  });

  const other = new OpencodeTurnEvents(ROOT, new Set());
  other.translate({
    type: "session.error",
    properties: { sessionID: "ses_x", error: { name: "APIError" } },
  });
  expect(other.outcome()).toEqual({ status: "completed" });
});

test("tool kinds and the tools that a turn may not use", () => {
  const mcp = new Set(["hd", "notion"]);
  expect(opencodeToolKind("bash", mcp)).toBe("shell");
  expect(opencodeToolKind("glob", mcp)).toBe("search");
  expect(opencodeToolKind("notion_search", mcp)).toBe("mcp");
  expect(opencodeToolKind("todowrite", mcp)).toBe("other");
  expect(opencodeToolsOff(["amp", "discord"])).toEqual({
    question: false,
    "notion_*": false,
  });
});

test("the plugin's _hdTurnId is not in the input of an MCP tool call, and stays in another tool's input", () => {
  const t = new OpencodeTurnEvents(ROOT, new Set(["hd"]));
  t.prompted();
  const input = { q: 1, _hdTurnId: "turn-a" };
  const out = [
    status("busy"),
    assistant(),
    part({
      id: "p1",
      type: "tool",
      tool: "hd_list_threads",
      callID: "c1",
      state: { status: "running", input },
    }),
    part({
      id: "p2",
      type: "tool",
      tool: "bash",
      callID: "c2",
      state: { status: "running", input },
    }),
  ].flatMap((e) => t.translate(e));
  const calls = out.filter((e) => e.kind === "tool.call");
  expect(calls.map((e) => (e as { input: unknown }).input)).toEqual([
    { q: 1 },
    { q: 1, _hdTurnId: "turn-a" },
  ]);
  // The event's input is a copy.
  expect(input).toEqual({ q: 1, _hdTurnId: "turn-a" });
});
