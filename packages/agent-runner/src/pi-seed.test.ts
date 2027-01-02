// The pi writer of a seed turn (#1090): the session file, its IDs and
// times, the map of tool calls, and the seed of the harness. The contract
// test with the real pi is `pi-seed-contract.test.ts`.
import { expect, test } from "bun:test";
import type { TranscriptEvent } from "@holographic-donkey/protocol";
import { callAsText, seedNote } from "./claude-code-seed.ts";
import {
  PI_PROVIDER,
  PI_VERSION,
  piHarness,
  piModel,
  piSessionDir,
} from "./pi.ts";
import {
  mapPiToolCall,
  PI_SEED_API,
  type PiMessage,
  type PiSeedFile,
  piSeedFile,
} from "./pi-seed.ts";

const NOW = new Date("2027-01-02T12:00:00.000Z");

const options = {
  fromHarness: "claude-code" as const,
  cwd: "/workspace/repo",
  provider: "anthropic",
  modelId: "claude-sonnet-5-5",
  now: NOW,
};

const prompt = (text: string): TranscriptEvent => ({
  kind: "prompt",
  parentCallId: null,
  text,
});
const text = (value: string): TranscriptEvent => ({
  kind: "text",
  parentCallId: null,
  partId: `p-${value}`,
  text: value,
});
const call = (
  callId: string,
  name: string,
  toolKind: Extract<TranscriptEvent, { kind: "tool.call" }>["toolKind"],
  input: Record<string, unknown>,
): Extract<TranscriptEvent, { kind: "tool.call" }> => ({
  kind: "tool.call",
  parentCallId: null,
  callId,
  name,
  toolKind,
  input,
});
const result = (
  callId: string,
  output: string,
  isError = false,
): Extract<TranscriptEvent, { kind: "tool.result" }> => ({
  kind: "tool.result",
  parentCallId: null,
  callId,
  output,
  isError,
});

const events: TranscriptEvent[] = [
  {
    kind: "session",
    parentCallId: null,
    harness: "claude-code",
    harnessVersion: "2.1.337",
    sessionId: "0b5c4a3e-0000-4000-8000-000000000001",
    model: null,
  },
  prompt("first prompt"),
  { kind: "thinking", parentCallId: null, partId: "th", text: "OLD-THINKING" },
  {
    kind: "thinking",
    parentCallId: null,
    partId: "th2",
    text: "",
    redacted: true,
  },
  call("toolu_1", "Bash", "shell", { command: "ls", description: "list" }),
  result("toolu_1", "a.ts\n"),
  call("toolu_2", "Edit", "edit", {
    file_path: "/w/a.ts",
    old_string: "1",
    new_string: "2",
  }),
  result("toolu_2", "no match", true),
  call("toolu_3", "WebFetch", "web", { url: "https://example.test" }),
  result("toolu_3", "PAGE-BODY"),
  call("toolu_4", "Read", "read", { offset: 3 }),
  result("toolu_4", "READ-OUTPUT"),
  call("toolu_5", "mcp__hd__get_thread", "mcp", { threadId: "t" }),
  result("toolu_5", "MCP-OUTPUT"),
  text("first answer"),
  prompt("second prompt"),
  text("second answer"),
];

const messagesOf = (file: PiSeedFile): PiMessage[] =>
  file.entries.map((entry) => entry.message);

const shapeOf = (file: PiSeedFile) =>
  messagesOf(file).map((m) => {
    if (m.role === "toolResult") {
      return ["toolResult", m.toolName, m.toolCallId, m.isError];
    }
    return [
      m.role,
      m.content.map((b) =>
        b.type === "text" ? b.text : `toolCall:${b.name}:${b.id}`,
      ),
    ];
  });

test("the file is a pi v3 session with the messages of the transcript, and no thinking", () => {
  const file = piSeedFile(events, options);
  const lines = file.jsonl.trimEnd().split("\n");
  expect(file.jsonl.endsWith("\n")).toBe(true);
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    file.header,
    ...file.entries,
  ]);
  expect(file.header).toEqual({
    type: "session",
    version: 3,
    id: file.sessionId,
    timestamp: file.header.timestamp,
    cwd: "/workspace/repo",
  });
  expect(file.jsonl).not.toContain("OLD-THINKING");
  expect(file.jsonl).not.toContain('"thinking"');
  expect(file.jsonl).not.toContain("redacted");
  // No session ID of the old harness.
  expect(file.jsonl).not.toContain("0b5c4a3e-0000-4000-8000-000000000001");
  expect(shapeOf(file)).toEqual([
    ["user", [seedNote("claude-code", "pi"), "first prompt"]],
    // A call after a result is a new round, as in pi.
    ["assistant", ["toolCall:bash:toolu_1"]],
    ["toolResult", "bash", "toolu_1", false],
    ["assistant", ["toolCall:edit:toolu_2"]],
    ["toolResult", "edit", "toolu_2", true],
    [
      "assistant",
      [
        callAsText(
          call("toolu_3", "WebFetch", "web", { url: "https://example.test" }),
          result("toolu_3", "PAGE-BODY"),
        ),
        callAsText(
          call("toolu_4", "Read", "read", { offset: 3 }),
          result("toolu_4", "READ-OUTPUT"),
        ),
        callAsText(
          call("toolu_5", "mcp__hd__get_thread", "mcp", { threadId: "t" }),
          result("toolu_5", "MCP-OUTPUT"),
        ),
        "first answer",
      ],
    ],
    ["user", ["second prompt"]],
    ["assistant", ["second answer"]],
  ]);
  // Each assistant message is a finished Anthropic message of the pi
  // provider, with no usage.
  for (const message of messagesOf(file)) {
    if (message.role !== "assistant") continue;
    expect(message).toMatchObject({
      api: PI_SEED_API,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      usage: { input: 0, output: 0, totalTokens: 0, cost: { total: 0 } },
    });
    expect(message.stopReason).toBe(
      message.content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
    );
  }
});

test("a mapped call is a toolCall with pi's names, and its result or error is a toolResult", () => {
  const file = piSeedFile(events, options);
  const messages = messagesOf(file);
  const calls = messages.flatMap((m) =>
    m.role === "assistant"
      ? m.content.filter((b) => b.type === "toolCall")
      : [],
  );
  expect(calls).toEqual([
    {
      type: "toolCall",
      id: "toolu_1",
      name: "bash",
      arguments: { command: "ls" },
    },
    {
      type: "toolCall",
      id: "toolu_2",
      name: "edit",
      arguments: { path: "/w/a.ts", edits: [{ oldText: "1", newText: "2" }] },
    },
  ]);
  const results = messages.filter((m) => m.role === "toolResult");
  expect(results).toEqual([
    expect.objectContaining({
      toolCallId: "toolu_1",
      toolName: "bash",
      content: [{ type: "text", text: "a.ts\n" }],
      isError: false,
    }),
    expect.objectContaining({
      toolCallId: "toolu_2",
      toolName: "edit",
      content: [{ type: "text", text: "no match" }],
      isError: true,
    }),
  ]);
});

test("each call kind maps to its pi tool, and every other call becomes text", () => {
  expect(
    mapPiToolCall({
      toolKind: "shell",
      input: { command: "ls", description: "d" },
    }),
  ).toEqual({ name: "bash", input: { command: "ls" } });
  expect(
    mapPiToolCall({
      toolKind: "read",
      input: { file_path: "/a", offset: 2, limit: 5 },
    }),
  ).toEqual({ name: "read", input: { path: "/a", offset: 2, limit: 5 } });
  expect(
    mapPiToolCall({ toolKind: "read", input: { filePath: "/a" } }),
  ).toEqual({ name: "read", input: { path: "/a" } });
  expect(
    mapPiToolCall({
      toolKind: "write",
      input: { path: "/a", content: "x" },
    }),
  ).toEqual({ name: "write", input: { path: "/a", content: "x" } });
  // opencode's and pi's own edit inputs.
  expect(
    mapPiToolCall({
      toolKind: "edit",
      input: { filePath: "/a", oldString: "o", newString: "n" },
    }),
  ).toEqual({
    name: "edit",
    input: { path: "/a", edits: [{ oldText: "o", newText: "n" }] },
  });
  expect(
    mapPiToolCall({
      toolKind: "edit",
      input: { path: "/a", edits: [{ oldText: "o", newText: "n" }] },
    }),
  ).toEqual({
    name: "edit",
    input: { path: "/a", edits: [{ oldText: "o", newText: "n" }] },
  });
  // pi's edit has no "replace all", so that edit is text.
  expect(
    mapPiToolCall({
      toolKind: "edit",
      input: {
        file_path: "/a",
        old_string: "o",
        new_string: "n",
        replace_all: true,
      },
    }),
  ).toBeUndefined();
  for (const toolKind of ["search", "web", "mcp", "task", "other"] as const) {
    expect(mapPiToolCall({ toolKind, input: { path: "/a" } })).toBeUndefined();
  }
  // An input that does not map.
  expect(mapPiToolCall({ toolKind: "shell", input: {} })).toBeUndefined();
  expect(
    mapPiToolCall({ toolKind: "write", input: { path: "/a" } }),
  ).toBeUndefined();

  const file = piSeedFile(
    [
      prompt("p"),
      call("c1", "Edit", "edit", {
        file_path: "/a",
        old_string: "o",
        new_string: "n",
        replace_all: true,
      }),
      result("c1", "done"),
    ],
    options,
  );
  expect(file.jsonl).not.toContain('"toolCall"');
  expect(shapeOf(file).at(-1)).toEqual([
    "assistant",
    [
      callAsText(
        call("c1", "Edit", "edit", {
          file_path: "/a",
          old_string: "o",
          new_string: "n",
          replace_all: true,
        }),
        result("c1", "done"),
      ),
    ],
  ]);
});

test("a call with no result becomes text, not a toolCall", () => {
  const file = piSeedFile(
    [prompt("p"), call("c1", "Bash", "shell", { command: "ls" })],
    options,
  );
  expect(file.jsonl).not.toContain('"toolCall"');
  expect(file.jsonl).not.toContain('"toolResult"');
  expect(shapeOf(file).at(-1)).toEqual([
    "assistant",
    [callAsText(call("c1", "Bash", "shell", { command: "ls" }))],
  ]);
});

test("the IDs are new: a random session UUID, and entry IDs of 8 hex digits that do not repeat", () => {
  const a = piSeedFile(events, options);
  const b = piSeedFile(events, options);
  expect(a.sessionId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(a.sessionId).not.toBe(b.sessionId);
  expect(a.fileName).not.toBe(b.fileName);
  // The start step looks a session up by `*_<id>.jsonl`.
  expect(a.fileName).toEndWith(`_${a.sessionId}.jsonl`);
  expect(a.fileName).toBe(
    `${a.header.timestamp.replace(/[:.]/g, "-")}_${a.sessionId}.jsonl`,
  );
  // A long transcript, so a repeat of an 8-digit ID would show.
  const many: TranscriptEvent[] = [];
  for (let i = 0; i < 3000; i++) many.push(prompt(`p${i}`), text(`a${i}`));
  const big = piSeedFile(many, options);
  const ids = big.entries.map((entry) => entry.id);
  // The note and the first prompt are one user message.
  expect(ids.length).toBe(6000);
  for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}$/);
  expect(new Set(ids).size).toBe(ids.length);
  // One chain: each entry's parent is the entry before it.
  expect(big.entries[0]?.parentId).toBeNull();
  big.entries.forEach((entry, i) => {
    if (i > 0) expect(entry.parentId).toBe(big.entries[i - 1]?.id as string);
  });
  // An ID that repeats is drawn again.
  const draws = ["0000000a", "0000000a", "0000000b", "0000000a", "0000000c"];
  const repeated = piSeedFile([prompt("p"), text("a"), prompt("q")], {
    ...options,
    randomHex: () => draws.shift() as string,
  });
  expect(repeated.entries.map((entry) => entry.id)).toEqual([
    "0000000a",
    "0000000b",
    "0000000c",
  ]);
  // The given session ID is kept.
  expect(
    piSeedFile(events, {
      ...options,
      sessionId: "11111111-2222-4333-8444-555555555555",
    }).sessionId,
  ).toBe("11111111-2222-4333-8444-555555555555");
});

test("the times are in the past and in order", () => {
  const file = piSeedFile(events, options);
  const header = Date.parse(file.header.timestamp);
  let last = header;
  for (const entry of file.entries) {
    const time = Date.parse(entry.timestamp);
    expect(entry.message.timestamp).toBe(time);
    expect(time).toBeGreaterThan(last);
    last = time;
  }
  expect(last).toBeLessThan(NOW.getTime());
  expect(last).toBe(NOW.getTime() - 1);
  // With no `now`, the times are before the seed.
  const before = Date.now();
  const live = piSeedFile(events, { ...options, now: undefined });
  const lastLive = live.entries.at(-1)?.message.timestamp as number;
  expect(lastLive).toBeLessThan(Date.now());
  expect(lastLive).toBeGreaterThanOrEqual(before - 1);
});

test("a compaction summary starts the file, and the events before it are left out", () => {
  const file = piSeedFile(
    [
      prompt("OLD-PROMPT"),
      text("OLD-ANSWER"),
      {
        kind: "compaction",
        parentCallId: null,
        phase: "end",
        trigger: "handoff",
        summary: "THE-SUMMARY",
      },
      prompt("new prompt"),
    ],
    options,
  );
  expect(file.jsonl).not.toContain("OLD-PROMPT");
  expect(file.jsonl).not.toContain("OLD-ANSWER");
  expect(shapeOf(file)).toEqual([
    [
      "user",
      [
        seedNote("claude-code", "pi"),
        "[The summary of the earlier part of this thread:]\n\nTHE-SUMMARY",
        "new prompt",
      ],
    ],
  ]);
});

test("the harness's seed writes one file in pi's session folder, and no run step", () => {
  const h = piHarness({
    piPath: "/usr/bin/pi",
    cwd: "/workspace/repo",
    anthropicBaseUrl: "http://127.0.0.1:1/proxy",
    apiKeyHelper: "/usr/local/bin/hd-api-key-helper",
  });
  const seeded = h.seed?.({
    events,
    fromHarness: "opencode",
    home: "/home/husk",
  });
  if (!seeded) throw new Error("pi has no seed");
  expect(seeded.run).toBeUndefined();
  expect(seeded.files.length).toBe(1);
  const file = seeded.files[0] as { path: string; content: string };
  const folder = piSessionDir("/home/husk", "/workspace/repo");
  expect(file.path.startsWith(`${folder}/`)).toBe(true);
  expect(file.path).toEndWith(`_${seeded.sessionId}.jsonl`);
  expect(file.path.slice(folder.length + 1)).not.toContain("/");
  const lines = file.content.trimEnd().split("\n");
  expect(JSON.parse(lines[0] as string)).toMatchObject({
    type: "session",
    version: 3,
    id: seeded.sessionId,
    cwd: "/workspace/repo",
  });
  expect(file.content).toContain(JSON.stringify(seedNote("opencode", "pi")));
  expect(file.content).toContain(`"provider":"${PI_PROVIDER}"`);
  expect(file.content).toContain(`"model":"${piModel(null)}"`);
  expect(PI_VERSION).toBe("0.73.1");
  // With no HOME, the seed fails, and the runner uses the handoff summary.
  expect(() =>
    h.seed?.({ events, fromHarness: "claude-code", home: undefined }),
  ).toThrow("the harness has no HOME");
});
