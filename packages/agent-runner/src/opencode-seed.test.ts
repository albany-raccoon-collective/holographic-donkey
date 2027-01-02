// The opencode writer of a seed turn (#1089): the export JSON, its IDs and
// times, the map of tool calls, and the import plan. The contract test with
// the real opencode is `opencode-seed-contract.test.ts`.
import { expect, test } from "bun:test";
import type { TranscriptEvent } from "@holographic-donkey/protocol";
import { callAsText, seedNote } from "./claude-code-seed.ts";
import {
  OPENCODE_UNSET_ENV,
  OPENCODE_VERSION,
  opencodeHarness,
  opencodeImportConfig,
} from "./opencode.ts";
import {
  mapOpencodeToolCall,
  type OpencodeExport,
  opencodeId,
  opencodeSeedDir,
  opencodeSeedExport,
} from "./opencode-seed.ts";

const NOW = new Date("2027-01-02T12:00:00.000Z");

const options = {
  fromHarness: "claude-code" as const,
  cwd: "/workspace/repo",
  version: OPENCODE_VERSION,
  providerId: "anthropic",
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
    harness: "opencode",
    harnessVersion: OPENCODE_VERSION,
    sessionId: "ses_2d4da6766001fSQE0sFFKq6qBT",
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

const allParts = (exported: OpencodeExport) =>
  exported.messages.flatMap((m) => m.parts);

/**
 * The time in an ascending ID (opencode's `Identifier.timestamp`). An ID
 * keeps only the low 48 bits of `time * 0x1000`, as opencode's own IDs do,
 * so it is the time modulo 2^36 ms.
 */
const idTime = (id: string) => Number(BigInt(`0x${id.slice(4, 16)}`) / 0x1000n);
const low = (time: number) => time % 2 ** 36;

test("the export has the messages of the transcript, with no thinking", () => {
  const {
    sessionId,
    json,
    export: exported,
  } = opencodeSeedExport(events, options);
  expect(JSON.parse(json)).toEqual(exported);
  expect(exported.info).toMatchObject({
    id: sessionId,
    directory: "/workspace/repo",
    version: OPENCODE_VERSION,
  });
  expect(json).not.toContain("OLD-THINKING");
  expect(allParts(exported).map((p) => p.type)).not.toContain("reasoning");
  const shape = exported.messages.map((m) => [
    m.info.role,
    m.parts.map((p) =>
      p.type === "text" ? p.text : `${p.type}:${String(p.tool)}`,
    ),
  ]);
  expect(shape).toEqual([
    ["user", [seedNote("claude-code", "opencode"), "first prompt"]],
    // A call after a result is a new round, as in opencode.
    ["assistant", ["tool:bash"]],
    ["assistant", ["tool:edit"]],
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
  // Each assistant message answers the user message before it.
  const [u1, a1, a2, a3, u2, a4] = exported.messages;
  for (const a of [a1, a2, a3]) expect(a?.info.parentID).toBe(u1?.info.id);
  expect(a4?.info.parentID).toBe(u2?.info.id);
  expect(a1?.info.finish).toBe("tool-calls");
  expect(a4?.info.finish).toBe("stop");
  for (const m of exported.messages) expect(m.info.sessionID).toBe(sessionId);
  for (const p of allParts(exported)) expect(p.sessionID).toBe(sessionId);
});

test("a mapped call is a tool part with opencode's names, and its result or error", () => {
  const { export: exported } = opencodeSeedExport(events, options);
  const tools = allParts(exported).filter((p) => p.type === "tool");
  expect(tools.map((p) => [p.tool, p.callID, p.state])).toEqual([
    [
      "bash",
      "toolu_1",
      expect.objectContaining({
        status: "completed",
        input: { command: "ls", description: "list" },
        output: "a.ts\n",
      }),
    ],
    [
      "edit",
      "toolu_2",
      expect.objectContaining({
        status: "error",
        input: { filePath: "/w/a.ts", oldString: "1", newString: "2" },
        error: "no match",
      }),
    ],
  ]);
});

test("each call kind maps to its opencode tool, and every other call becomes text", () => {
  expect(
    mapOpencodeToolCall({ toolKind: "shell", input: { command: "ls" } }),
  ).toEqual({ name: "bash", input: { command: "ls" } });
  expect(
    mapOpencodeToolCall({
      toolKind: "read",
      input: { path: "/a", offset: 2, limit: 5 },
    }),
  ).toEqual({ name: "read", input: { filePath: "/a", offset: 2, limit: 5 } });
  expect(
    mapOpencodeToolCall({
      toolKind: "write",
      input: { file_path: "/a", content: "x" },
    }),
  ).toEqual({ name: "write", input: { filePath: "/a", content: "x" } });
  expect(
    mapOpencodeToolCall({
      toolKind: "edit",
      input: {
        path: "/a",
        edits: [{ oldText: "o", newText: "n" }],
        replace_all: true,
      },
    }),
  ).toEqual({
    name: "edit",
    input: { filePath: "/a", oldString: "o", newString: "n", replaceAll: true },
  });
  for (const toolKind of ["search", "web", "task", "mcp", "other"] as const) {
    expect(
      mapOpencodeToolCall({ toolKind, input: { pattern: "x" } }),
    ).toBeUndefined();
  }
  // A known kind whose input does not map.
  expect(
    mapOpencodeToolCall({ toolKind: "shell", input: { command: "" } }),
  ).toBeUndefined();
  expect(
    mapOpencodeToolCall({ toolKind: "write", input: { filePath: "/a" } }),
  ).toBeUndefined();
});

test("a call with no result becomes text, not a tool part", () => {
  const { export: exported } = opencodeSeedExport(
    [prompt("p"), call("toolu_x", "Bash", "shell", { command: "ls" })],
    options,
  );
  expect(allParts(exported).filter((p) => p.type === "tool")).toEqual([]);
  expect(JSON.stringify(exported)).toContain("It has no result.");
});

test("every ID has opencode's prefix and form, and the IDs of two seeds do not collide", () => {
  const first = opencodeSeedExport(events, options).export;
  const second = opencodeSeedExport(events, options).export;
  const ids = (exported: OpencodeExport) => [
    exported.info.id,
    ...exported.messages.map((m) => m.info.id),
    ...allParts(exported).map((p) => p.id),
  ];
  const a = ids(first);
  const b = ids(second);
  expect(first.info.id).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  for (const m of first.messages) {
    expect(m.info.id).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  }
  for (const p of allParts(first)) {
    expect(p.id).toMatch(/^prt_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  }
  // No ID repeats in one seed, in two seeds of the same transcript at the
  // same time, or from the transcript's own opencode session.
  const all = new Set([...a, ...b]);
  expect(all.size).toBe(a.length + b.length);
  expect(all.has("ses_2d4da6766001fSQE0sFFKq6qBT")).toBe(false);
  // The random part makes IDs of the same time differ.
  const many = new Set(
    Array.from({ length: 10_000 }, () => opencodeId("msg", NOW.getTime())),
  );
  expect(many.size).toBe(10_000);
});

test("the times are in the past and in order, and each ID holds its time", () => {
  const { export: exported } = opencodeSeedExport(events, options);
  const now = NOW.getTime();
  let last = 0;
  for (const message of exported.messages) {
    const created = message.info.time.created;
    expect(created).toBeLessThan(now);
    expect(created).toBeGreaterThan(last);
    expect(idTime(message.info.id)).toBe(low(created));
    last = created;
    // opencode orders the parts of a message by ID.
    const partIds = message.parts.map((p) => p.id);
    expect([...partIds].sort()).toEqual(partIds);
    for (const id of partIds) {
      expect(idTime(id)).toBeLessThan(low(now));
      expect(idTime(id)).toBeGreaterThanOrEqual(low(created));
    }
  }
  const time = exported.info.time as { created: number; updated: number };
  expect(time.created).toBeLessThanOrEqual(
    exported.messages[0]?.info.time.created ?? 0,
  );
  expect(time.updated).toBeLessThan(now);
  // The default is now: the times are before the seed ran.
  const before = Date.now();
  const live = opencodeSeedExport(events, { ...options, now: undefined });
  for (const m of live.export.messages) {
    expect(m.info.time.created).toBeLessThanOrEqual(before + 5);
  }
});

test("a compaction summary starts the export, and the events before it are left out", () => {
  const { export: exported } = opencodeSeedExport(
    [
      prompt("OLD-PROMPT"),
      text("OLD-ANSWER"),
      {
        kind: "compaction",
        parentCallId: null,
        phase: "end",
        trigger: "auto",
        summary: "THE-SUMMARY",
      },
      prompt("after"),
    ],
    options,
  );
  const json = JSON.stringify(exported);
  expect(json).not.toContain("OLD-PROMPT");
  expect(json).not.toContain("OLD-ANSWER");
  expect(json).toContain("THE-SUMMARY");
  expect(exported.messages.map((m) => m.info.role)).toEqual(["user"]);
});

test("the harness's seed writes the export under HOME and imports it with no credential, MCP server, or plugin", () => {
  const harness = opencodeHarness({
    opencodePath: "/usr/bin/opencode",
    cwd: "/workspace/repo",
    anthropicBaseUrl: "http://proxy.test/model",
    modelsPath: "/models.json",
  });
  expect(() =>
    harness.seed?.({ events, fromHarness: "claude-code", home: undefined }),
  ).toThrow("the harness has no HOME");
  const seeded = harness.seed?.({
    events,
    fromHarness: "claude-code",
    home: "/home/husk",
  });
  if (!seeded) throw new Error("no seed");
  const path = `${opencodeSeedDir("/home/husk")}/${seeded.sessionId}.json`;
  expect(path).toStartWith("/home/husk/.cache/hd-opencode-seed/");
  expect(seeded.files).toEqual([{ path, content: expect.any(String) }]);
  const exported = JSON.parse(seeded.files[0]?.content ?? "{}");
  expect(exported.info.id).toBe(seeded.sessionId);
  expect(seeded.run?.command).toBe("sh");
  expect(seeded.run?.args.slice(3)).toEqual([
    "/workspace/repo",
    "/usr/bin/opencode",
    path,
  ]);
  const env = seeded.run?.env ?? {};
  expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}")).toEqual(
    opencodeImportConfig({ anthropicBaseUrl: "http://proxy.test/model" }),
  );
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
  expect(config.mcp).toEqual({});
  expect(config.plugin).toEqual([]);
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined();
  expect(env.OPENCODE_MODELS_PATH).toBe("/models.json");
  expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe("1");
  expect(seeded.run?.unsetEnv).toEqual([
    ...OPENCODE_UNSET_ENV,
    "OPENCODE_SERVER_PASSWORD",
  ]);
});

test("the import script removes the export file, also when the import fails", async () => {
  const { mkdtempSync, writeFileSync, existsSync, chmodSync, rmSync } =
    await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "hd-opencode-seed-"));
  try {
    for (const code of [0, 4]) {
      const fake = join(dir, "opencode");
      writeFileSync(
        fake,
        `#!/bin/sh\n[ "$1" = import ] && [ -f "$2" ] && pwd > "${dir}/cwd"\nexit ${code}\n`,
      );
      chmodSync(fake, 0o755);
      const harness = opencodeHarness({
        opencodePath: fake,
        cwd: dir,
        anthropicBaseUrl: "http://proxy.test/model",
      });
      const seeded = harness.seed?.({
        events,
        fromHarness: "claude-code",
        home: dir,
      });
      if (!seeded?.run) throw new Error("no run");
      const file = seeded.files[0]?.path as string;
      const { mkdirSync } = await import("node:fs");
      mkdirSync(opencodeSeedDir(dir), { recursive: true });
      writeFileSync(file, seeded.files[0]?.content ?? "");
      const ran = spawnSync(seeded.run.command, seeded.run.args, {
        cwd: "/",
      });
      expect(ran.status).toBe(code);
      expect(existsSync(file)).toBe(false);
      expect(existsSync(join(dir, "cwd"))).toBe(true);
      rmSync(join(dir, "cwd"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
