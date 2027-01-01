import { expect, test } from "bun:test";
import type { TranscriptEvent } from "@holographic-donkey/protocol";
import {
  CUT_OUTPUT_NOTE,
  callAsText,
  claudeCodeSeedFile,
  mapToolCall,
  seedMessages,
  seedNote,
} from "./claude-code-seed.ts";

type Ev = TranscriptEvent;
const prompt = (text: string): Ev => ({
  kind: "prompt",
  parentCallId: null,
  text,
});
const text = (t: string, partId = `p-${t}`): Ev => ({
  kind: "text",
  parentCallId: null,
  partId,
  text: t,
});
const thinking = (t: string, redacted?: true): Ev => ({
  kind: "thinking",
  parentCallId: null,
  partId: `th-${t}`,
  text: t,
  ...(redacted ? { redacted } : {}),
});
const call = (
  callId: string,
  name: string,
  toolKind: Extract<Ev, { kind: "tool.call" }>["toolKind"],
  input: Record<string, unknown>,
  parentCallId: string | null = null,
): Ev => ({ kind: "tool.call", parentCallId, callId, name, toolKind, input });
const result = (
  callId: string,
  output: Extract<Ev, { kind: "tool.result" }>["output"],
  extra: { isError?: boolean; truncated?: true } = {},
): Ev => ({
  kind: "tool.result",
  parentCallId: null,
  callId,
  output,
  isError: extra.isError ?? false,
  ...(extra.truncated ? { truncated: true as const } : {}),
});

test("thinking is left out, also a redacted block", () => {
  const messages = seedMessages(
    [
      prompt("hi"),
      thinking("SECRET-REASONING"),
      thinking("", true),
      text("hello"),
    ],
    "opencode",
  );
  const json = JSON.stringify(messages);
  expect(json).not.toContain("SECRET-REASONING");
  expect(json).not.toContain(`"type":"thinking"`);
  expect(json).not.toContain("redacted");
  expect(messages).toEqual([
    {
      role: "user",
      content: [
        { type: "text", text: seedNote("opencode") },
        { type: "text", text: "hi" },
      ],
    },
    { role: "assistant", content: [{ type: "text", text: "hello" }] },
  ]);
});

test("a call whose kind has no Claude Code tool becomes text with its result", () => {
  const events = [
    prompt("fetch it"),
    call("c1", "webfetch", "web", { url: "https://example.test" }),
    result("c1", "PAGE-BODY"),
    call("c2", "mcp__x__y", "mcp", { a: 1 }),
    result("c2", "MCP-ERR", { isError: true }),
    call("c3", "grep", "search", { pattern: "x" }),
    result("c3", [{ type: "text", text: "GREP-OUT" }]),
    text("done"),
  ];
  const messages = seedMessages(events, "opencode");
  expect(JSON.stringify(messages)).not.toContain("tool_use");
  expect(JSON.stringify(messages)).not.toContain("tool_result");
  const assistant = messages[1];
  expect(assistant?.role).toBe("assistant");
  expect(assistant?.content).toEqual([
    {
      type: "text",
      text: '[Tool webfetch was called with the input {"url":"https://example.test"}. Its result:\nPAGE-BODY\n]',
    },
    {
      type: "text",
      text: '[Tool mcp__x__y was called with the input {"a":1}. Its error:\nMCP-ERR\n]',
    },
    {
      type: "text",
      text: '[Tool grep was called with the input {"pattern":"x"}. Its result:\nGREP-OUT\n]',
    },
    { type: "text", text: "done" },
  ]);
  expect(messages).toHaveLength(2);
});

test("a mapped call stays a tool_use with Claude Code's name and input, and its result follows", () => {
  const messages = seedMessages(
    [
      prompt("read it"),
      text("I read the file."),
      call("call_abc", "read", "read", {
        filePath: "/w/a.ts",
        offset: 2,
        extra: "dropped",
      }),
      result("call_abc", "line 2"),
      text("It has line 2."),
    ],
    "opencode",
  );
  expect(messages.slice(1)).toEqual([
    {
      role: "assistant",
      content: [
        { type: "text", text: "I read the file." },
        {
          type: "tool_use",
          id: "call_abc",
          name: "Read",
          input: { file_path: "/w/a.ts", offset: 2 },
        },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_abc", content: "line 2" },
      ],
    },
    { role: "assistant", content: [{ type: "text", text: "It has line 2." }] },
  ]);
});

test("mapToolCall maps the input names of each harness", () => {
  expect(
    mapToolCall({
      toolKind: "shell",
      input: { command: "ls", description: "list", timeout: 5 },
    }),
  ).toEqual({ name: "Bash", input: { command: "ls", description: "list" } });
  expect(
    mapToolCall({
      toolKind: "write",
      input: { path: "/a", content: "x" },
    }),
  ).toEqual({ name: "Write", input: { file_path: "/a", content: "x" } });
  expect(
    mapToolCall({
      toolKind: "edit",
      input: {
        filePath: "/a",
        oldString: "o",
        newString: "n",
        replaceAll: true,
      },
    }),
  ).toEqual({
    name: "Edit",
    input: {
      file_path: "/a",
      old_string: "o",
      new_string: "n",
      replace_all: true,
    },
  });
  expect(
    mapToolCall({
      toolKind: "edit",
      input: { path: "/a", edits: [{ oldText: "o", newText: "n" }] },
    }),
  ).toEqual({
    name: "Edit",
    input: { file_path: "/a", old_string: "o", new_string: "n" },
  });
  // Claude Code's own input stays the same.
  expect(
    mapToolCall({
      toolKind: "edit",
      input: { file_path: "/a", old_string: "o", new_string: "n" },
    }),
  ).toEqual({
    name: "Edit",
    input: { file_path: "/a", old_string: "o", new_string: "n" },
  });
  // An input that does not map, and kinds with no Claude Code tool.
  expect(
    mapToolCall({
      toolKind: "edit",
      input: { path: "/a", edits: [{}, {}] },
    }),
  ).toBeUndefined();
  expect(mapToolCall({ toolKind: "shell", input: {} })).toBeUndefined();
  expect(mapToolCall({ toolKind: "read", input: {} })).toBeUndefined();
  for (const kind of ["search", "web", "task", "mcp", "other"] as const) {
    expect(
      mapToolCall({ toolKind: kind, input: { command: "x", path: "/a" } }),
    ).toBeUndefined();
  }
});

test("calls with no result between them are one round; a call after a result starts a new one", () => {
  const messages = seedMessages(
    [
      prompt("go"),
      call("a", "Bash", "shell", { command: "a" }),
      call("b", "Bash", "shell", { command: "b" }),
      result("a", "A"),
      result("b", "B"),
      call("c", "Bash", "shell", { command: "c" }),
      result("c", "C"),
      text("end"),
    ],
    "claude-code",
  );
  expect(messages.map((m) => m.content.map((b) => b.type))).toEqual([
    ["text", "text"],
    ["tool_use", "tool_use"],
    ["tool_result", "tool_result"],
    ["tool_use"],
    ["tool_result"],
    ["text"],
  ]);
});

test("a prompt after results goes in the same user message, after them", () => {
  const messages = seedMessages(
    [
      prompt("one"),
      call("a", "Bash", "shell", { command: "a" }),
      result("a", "A"),
      prompt("two"),
    ],
    "claude-code",
  );
  expect(messages.at(-1)).toEqual({
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "a", content: "A" },
      { type: "text", text: "two" },
    ],
  });
});

test("a call with no result becomes text, also when it maps", () => {
  const messages = seedMessages(
    [prompt("go"), call("a", "Bash", "shell", { command: "ls" })],
    "claude-code",
  );
  expect(messages[1]).toEqual({
    role: "assistant",
    content: [
      {
        type: "text",
        text: '[Tool Bash was called with the input {"command":"ls"}. It has no result.]',
      },
    ],
  });
});

test("a call ID that the API does not accept gets a new ID, and so does a repeated one", () => {
  const messages = seedMessages(
    [
      prompt("go"),
      call("bad id/1", "bash", "shell", { command: "a" }),
      result("bad id/1", "A"),
      call("same", "bash", "shell", { command: "b" }),
      result("same", "B"),
      prompt("again"),
      call("same", "bash", "shell", { command: "c" }),
      result("same", "C"),
    ],
    "pi",
  );
  const uses = messages.flatMap((m) =>
    m.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])),
  );
  const results = messages.flatMap((m) =>
    m.content.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : [])),
  );
  expect(uses).toHaveLength(3);
  expect(new Set(uses).size).toBe(3);
  expect(results).toEqual(uses);
  for (const id of uses) expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  expect(uses[1]).toBe("same");
  // Each call has its own result, also when its ID repeats.
  const contents = messages.flatMap((m) =>
    m.content.flatMap((b) => (b.type === "tool_result" ? [b.content] : [])),
  );
  expect(contents).toEqual(["A", "B", "C"]);
});

test("a repeated call ID in each turn gets the result after it, also as text", () => {
  const messages = seedMessages(
    [
      prompt("one"),
      call("call_0", "bash", "shell", { command: "a" }),
      result("call_0", "A-OUT"),
      call("call_1", "webfetch", "web", { url: "u1" }),
      result("call_1", "PAGE-1"),
      prompt("two"),
      call("call_0", "bash", "shell", { command: "b" }),
      result("call_0", "B-OUT"),
      call("call_1", "webfetch", "web", { url: "u2" }),
      result("call_1", "PAGE-2"),
    ],
    "pi",
  );
  const pairs: [string, unknown][] = [];
  const inputs = new Map<string, unknown>();
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === "tool_use") inputs.set(b.id, b.input);
      if (b.type === "tool_result")
        pairs.push([
          String((inputs.get(b.tool_use_id) as { command: string }).command),
          b.content,
        ]);
      if (b.type === "text" && b.text.startsWith("[Tool webfetch")) {
        pairs.push([
          b.text.includes('"u1"') ? "u1" : "u2",
          b.text.includes("PAGE-1")
            ? "PAGE-1"
            : b.text.includes("PAGE-2")
              ? "PAGE-2"
              : "none",
        ]);
      }
    }
  }
  expect(pairs).toEqual([
    ["a", "A-OUT"],
    ["u1", "PAGE-1"],
    ["b", "B-OUT"],
    ["u2", "PAGE-2"],
  ]);
});

test("after a compaction with a summary, only the summary and the events after it", () => {
  const messages = seedMessages(
    [
      prompt("OLD-PROMPT"),
      text("OLD-ANSWER"),
      { kind: "compaction", parentCallId: null, phase: "start" },
      {
        kind: "compaction",
        parentCallId: null,
        phase: "end",
        summary: "THE-SUMMARY",
      },
      prompt("new"),
      text("answer"),
    ],
    "pi",
  );
  const json = JSON.stringify(messages);
  expect(json).not.toContain("OLD-");
  expect(messages[0]?.content).toEqual([
    { type: "text", text: seedNote("pi") },
    {
      type: "text",
      text: "[The summary of the earlier part of this thread:]\n\nTHE-SUMMARY",
    },
    { type: "text", text: "new" },
  ]);
});

test("with two compactions, only the last summary and the events after it", () => {
  const messages = seedMessages(
    [
      prompt("OLD-1"),
      {
        kind: "compaction",
        parentCallId: null,
        phase: "end",
        summary: "FIRST-SUMMARY",
      },
      prompt("OLD-2"),
      {
        kind: "compaction",
        parentCallId: null,
        phase: "end",
        summary: "LAST-SUMMARY",
      },
      prompt("new"),
    ],
    "claude-code",
  );
  const json = JSON.stringify(messages);
  expect(json).not.toContain("OLD-");
  expect(json).not.toContain("FIRST-SUMMARY");
  expect(json).toContain("LAST-SUMMARY");
  expect(json).toContain("new");
});

test("a compaction with no summary keeps the full history", () => {
  const messages = seedMessages(
    [
      prompt("OLD-PROMPT"),
      { kind: "compaction", parentCallId: null, phase: "end" },
      prompt("new"),
    ],
    "claude-code",
  );
  expect(JSON.stringify(messages)).toContain("OLD-PROMPT");
});

test("a subagent's events are left out; its parent call and result stay", () => {
  const messages = seedMessages(
    [
      prompt("go"),
      call("t1", "Agent", "task", { prompt: "look" }),
      call("s1", "Bash", "shell", { command: "SUB-CMD" }, "t1"),
      { ...result("s1", "SUB-OUT"), parentCallId: "t1" },
      { ...text("SUB-TEXT"), parentCallId: "t1" },
      result("t1", "agent said ok"),
    ],
    "claude-code",
  );
  const json = JSON.stringify(messages);
  expect(json).not.toContain("SUB-");
  expect(json).toContain("agent said ok");
});

test("a cut output and an image part are text", () => {
  const messages = seedMessages(
    [
      prompt("go"),
      call("a", "Read", "read", { file_path: "/a" }),
      result(
        "a",
        [
          { type: "text", text: "start" },
          { type: "image", mimeType: "image/png" },
        ],
        { truncated: true },
      ),
    ],
    "claude-code",
  );
  expect(messages.at(-1)?.content).toEqual([
    {
      type: "tool_result",
      tool_use_id: "a",
      content: [
        { type: "text", text: "start" },
        { type: "text", text: "[image: image/png]" },
        { type: "text", text: CUT_OUTPUT_NOTE },
      ],
    },
  ]);
  expect(
    callAsText(
      {
        kind: "tool.call",
        parentCallId: null,
        callId: "x",
        name: "x",
        toolKind: "other",
        input: {},
      },
      {
        kind: "tool.result",
        parentCallId: null,
        callId: "x",
        output: "o",
        isError: false,
        truncated: true,
      },
    ),
  ).toContain(CUT_OUTPUT_NOTE);
});

test("the note names the old harness, or says that HD rebuilt the session", () => {
  expect(seedNote("opencode")).toContain(
    "This thread moved from opencode to Claude Code. Earlier tool names are from opencode.",
  );
  expect(seedNote("claude-code")).toContain(
    "HD rebuilt this Claude Code session from the transcript of this thread.",
  );
});

test("the file is one line for each message, in a parentUuid chain, with only transcript content", () => {
  const file = claudeCodeSeedFile(
    [
      {
        kind: "session",
        parentCallId: null,
        harness: "opencode",
        harnessVersion: null,
        sessionId: "ses_OLD-SESSION",
        model: null,
      },
      prompt("hi"),
      thinking("HIDDEN"),
      text("hello"),
      {
        kind: "step",
        parentCallId: null,
        usage: { input: 1, output: 2 },
      },
      {
        kind: "result",
        parentCallId: null,
        isError: false,
        text: "hello",
      },
      {
        kind: "raw",
        parentCallId: null,
        harness: "opencode",
        type: "x",
        value: { RAW: "RAW-VALUE" },
      },
      { kind: "notice", parentCallId: null, text: "NOTICE-TEXT" },
    ],
    {
      fromHarness: "opencode",
      cwd: "/workspace/repo",
      version: "2.1.337",
      sessionId: "11111111-2222-3333-4444-555555555555",
      now: new Date("2027-01-01T00:00:00.000Z"),
    },
  );
  expect(file.sessionId).toBe("11111111-2222-3333-4444-555555555555");
  for (const hidden of [
    "HIDDEN",
    "ses_OLD-SESSION",
    "RAW-VALUE",
    "NOTICE-TEXT",
    "usage",
  ]) {
    expect(file.jsonl).not.toContain(hidden);
  }
  const lines = file.jsonl
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(lines).toHaveLength(2);
  expect(lines[0].parentUuid).toBeNull();
  expect(lines[1].parentUuid).toBe(lines[0].uuid);
  expect(lines.map((l) => l.type)).toEqual(["user", "assistant"]);
  expect(Object.keys(lines[0]).sort()).toEqual(
    [
      "cwd",
      "isSidechain",
      "message",
      "parentUuid",
      "sessionId",
      "timestamp",
      "type",
      "userType",
      "uuid",
      "version",
    ].sort(),
  );
  expect(lines[0].sessionId).toBe(file.sessionId);
  expect(lines[0].cwd).toBe("/workspace/repo");
  expect(lines[0].version).toBe("2.1.337");
  expect(lines[0].timestamp < lines[1].timestamp).toBe(true);
  expect(lines[1].timestamp < "2027-01-01T00:00:00.000Z").toBe(true);
});
