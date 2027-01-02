import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  AgentEventSchema,
  type ClaudeCodeEvent,
  type ContentBlock,
  CreateProjectResponseSchema,
  encodeLine,
  type FakeAgentRunnerOptions,
  fromClaudeCode,
  MASKED,
  rawEvent,
  type StreamChannel,
  TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES,
  type TranscriptEvent,
} from "@holographic-donkey/protocol";
import { callTool, mcpTools } from "./mcp-tools.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";
import { lastAssistantText } from "./wakes.ts";

// The server stores the neutral transcript, and reads old rows through
// `fromClaudeCode()` (#1060 part 3, #1084, D-Q1 M3).

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

/** A user with an Anthropic credential, a project with no repo, and a thread. */
async function setup() {
  const alice = await activeUser(h, "alice");
  const saved = await alice.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-test-token-not-real-0001",
  });
  expect(saved.status).toBe(200);
  const made = await alice.client.req("POST", "/api/projects", {
    name: "Notes",
  });
  expect(made.status).toBe(201);
  const { project } = CreateProjectResponseSchema.parse(made.body);
  const thread = await alice.client.req("POST", "/api/threads", {
    projectId: project.id,
    title: "Work",
  });
  expect(thread.status).toBe(201);
  return {
    alice,
    projectId: project.id,
    threadId: thread.body.thread.id as string,
  };
}

/** Sends a message and waits until its turn ends. Returns the turn ID. */
async function runTurn(alice: ActiveUser, threadId: string) {
  const turnId = crypto.randomUUID();
  const sent = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text: "Go" },
  );
  expect(sent.status).toBeLessThan(300);
  await until(async () => {
    const rows = await h.db.query(
      "SELECT 1 FROM turns WHERE id = $1 AND ended_at IS NOT NULL",
      [turnId],
    );
    return rows.length === 1;
  });
  return turnId;
}

/** The stored `turn.event` rows of a thread, oldest first. */
async function turnEventRows(threadId: string) {
  const rows = await h.db.query<{ seq: string | number; event: unknown }>(
    `SELECT seq, event FROM turn_events
     WHERE thread_id = $1 AND event->>'type' = 'turn.event' ORDER BY seq`,
    [threadId],
  );
  return rows.map((row) => ({
    seq: Number(row.seq),
    event: (typeof row.event === "string"
      ? JSON.parse(row.event)
      : row.event) as Record<string, unknown>,
  }));
}

const assistant = (id: string, content: ContentBlock[]): ClaudeCodeEvent => ({
  type: "assistant",
  uuid: `uuid-${id}`,
  message: { id: `msg-${id}`, model: "claude-test", content },
  parent_tool_use_id: null,
});

const toolResult = (
  id: string,
  content: string | { type: "text"; text: string }[],
): ClaudeCodeEvent => ({
  type: "user",
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: id, content }],
  },
  parent_tool_use_id: null,
});

/** The lines of an old runner's turn, as Claude Code prints them. */
const LINES: ClaudeCodeEvent[] = [
  {
    type: "system",
    subtype: "init",
    session_id: "session-1084",
    model: "claude-observed-1084",
    claude_code_version: "2.1.337",
  },
  {
    type: "user",
    message: { role: "user", content: "Go" },
    parent_tool_use_id: null,
  },
  assistant("1", [{ type: "thinking", thinking: "plan", signature: "s" }]),
  assistant("2", [{ type: "text", text: "First answer." }]),
  assistant("3", [
    {
      type: "tool_use",
      id: "toolu_1",
      name: "Bash",
      input: { command: "ls" },
    },
  ]),
  toolResult("toolu_1", "a.ts\nb.ts"),
  assistant("4", [{ type: "text", text: "Last answer." }]),
  {
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: "session-1084",
    result: "Result text.",
    usage: { input_tokens: 3, output_tokens: 4 },
  },
];

/** The lines of the turn that give a stored row, in order. */
const STORED_LINES = LINES.filter((line) => fromClaudeCode(line).length > 0);

const oldRow = (turnId: string, seq: number, line: ClaudeCodeEvent) => ({
  type: "turn.event",
  turnId,
  seq,
  event: line,
});

/**
 * Rewrites the stored `turn.event` rows of a thread to the old shape: each
 * row (`old: "all"`), or each second row (`old: "mixed"`). The rows hold
 * `lines`, in order.
 */
async function toOldRows(
  threadId: string,
  turnId: string,
  lines: ClaudeCodeEvent[],
  old: "all" | "mixed",
) {
  const rows = await turnEventRows(threadId);
  expect(rows).toHaveLength(lines.length);
  for (const [index, row] of rows.entries()) {
    if (old === "mixed" && index % 2 === 1) continue;
    await h.db.query(
      "UPDATE turn_events SET event = $2::text::jsonb WHERE seq = $1",
      [
        row.seq,
        JSON.stringify(
          oldRow(turnId, row.event.seq as number, lines[index] as never),
        ),
      ],
    );
  }
}

/** What each reader of the stored rows gives for a thread and its turn. */
async function readers(alice: ActiveUser, threadId: string, turnId: string) {
  const caller = {
    userId: alice.id,
    scope: "read" as const,
    tokenId: "test-token-id",
    tokenName: "test-token",
  };
  const read = async (view: "text" | "full") =>
    (
      await callTool(
        mcpTools(h.app.services),
        caller,
        "read_events",
        { threadId, view },
        (error) => {
          throw error;
        },
      )
    ).structuredContent;
  const route = await alice.client.req(
    "GET",
    `/api/threads/${threadId}/events?afterSeq=0`,
  );
  return {
    text: await read("text"),
    full: await read("full"),
    route: route.body,
    last: await lastAssistantText(h.db, threadId, turnId),
  };
}

describe("ingest", () => {
  test("an old runner's line is stored in the events shape, and its session sets the session and the observed model", async () => {
    const { alice, threadId } = await setup();
    await connectHost(h, "host-1", { runner: { events: () => LINES } });
    const turnId = await runTurn(alice, threadId);
    const rows = await turnEventRows(threadId);
    expect(rows.map((row) => row.event)).toEqual(
      STORED_LINES.map((line, index) => ({
        type: "turn.event",
        turnId,
        seq: index + 1,
        events: fromClaudeCode(line),
      })),
    );
    for (const row of rows) expect(row.event).not.toHaveProperty("event");
    const [thread] = await h.db.query(
      "SELECT claude_session_id FROM threads WHERE id = $1",
      [threadId],
    );
    expect(thread?.claude_session_id).toBe("session-1084");
    const [user] = await h.db.query(
      "SELECT observed_default_model FROM users WHERE id = $1",
      [alice.id],
    );
    expect(user?.observed_default_model).toBe("claude-observed-1084");
  });

  test("a line that gives no event stores no row and still moves the cursor", async () => {
    const { alice, threadId } = await setup();
    const status = { type: "system", subtype: "status", status: "working" };
    const lines = [
      status,
      assistant("1", [{ type: "text", text: "Hi." }]),
    ] as ClaudeCodeEvent[];
    await connectHost(h, "host-1", { runner: { events: () => lines } });
    const turnId = await runTurn(alice, threadId);
    const rows = await turnEventRows(threadId);
    expect(rows.map((row) => row.event.seq)).toEqual([2]);
    const [turn] = await h.db.query(
      "SELECT last_event_seq FROM turns WHERE id = $1",
      [turnId],
    );
    expect(Number(turn?.last_event_seq)).toBe(2);
    // The line was not refused and skipped (#597).
    expect(h.lines.filter((line) => line.includes("refused"))).toEqual([]);
  });

  test("a new runner's line is stored as it is, without its part.delta events (#1085)", async () => {
    const { alice, threadId } = await setup();
    let channel: StreamChannel | undefined;
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
      host: {
        onStream: (open, opened) => {
          if (open.kind !== "agent-events") return opened.close("no");
          channel = opened;
          host.runnerFor(open.huskId).attach(opened);
        },
      },
    });
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Go",
    });
    await until(() =>
      [...host.runners.values()].some((r) => r.running.has(turnId)),
    );
    const text: TranscriptEvent = {
      kind: "text",
      parentCallId: null,
      partId: "p1",
      text: "Whole.",
    };
    const delta: TranscriptEvent = {
      kind: "part.delta",
      parentCallId: null,
      partId: "p1",
      part: "text",
      text: "Who",
    };
    const session: TranscriptEvent = {
      kind: "session",
      parentCallId: null,
      harness: "opencode",
      harnessVersion: null,
      sessionId: "session-new-1084",
      model: "opencode-model-1084",
    };
    for (const [seq, events] of [
      [1, [session]],
      [2, [delta]],
      [3, [delta, text]],
    ] as const) {
      channel?.write(encodeLine({ type: "turn.event", turnId, seq, events }));
    }
    channel?.write(
      encodeLine({
        type: "turn.ended",
        turnId,
        outcome: { status: "completed" },
      }),
    );
    await until(async () => {
      const rows = await h.db.query(
        "SELECT 1 FROM turns WHERE id = $1 AND ended_at IS NOT NULL",
        [turnId],
      );
      return rows.length === 1;
    });
    const rows = await turnEventRows(threadId);
    expect(rows.map((row) => row.event)).toEqual([
      { type: "turn.event", turnId, seq: 1, events: [session] },
      { type: "turn.event", turnId, seq: 3, events: [text] },
    ]);
    const [thread] = await h.db.query(
      "SELECT claude_session_id FROM threads WHERE id = $1",
      [threadId],
    );
    expect(thread?.claude_session_id).toBe("session-new-1084");
    // The session of another harness does not set the observed default
    // model of Claude Code (#386).
    const [user] = await h.db.query(
      "SELECT observed_default_model FROM users WHERE id = $1",
      [alice.id],
    );
    expect(user?.observed_default_model ?? null).toBeNull();
  });
});

describe("old rows (M3)", () => {
  test("only new rows, mixed rows, and only old rows give the same read_events, route events, and last assistant text", async () => {
    const { alice, threadId } = await setup();
    await connectHost(h, "host-1", { runner: { events: () => LINES } });
    const turnId = await runTurn(alice, threadId);
    const fresh = await readers(alice, threadId, turnId);
    expect(fresh.last).toBe("Last answer.");
    expect(
      (fresh.text as { events: { type: string }[] }).events.filter(
        (item) => item.type === "assistant",
      ),
    ).toEqual([
      // The row seq: the turn.started row is first.
      { seq: 5, type: "assistant", text: "First answer.", tools: [] },
      { seq: 6, type: "assistant", text: "", tools: ["Bash"] },
      { seq: 8, type: "assistant", text: "Last answer.", tools: [] },
    ] as never);
    await toOldRows(threadId, turnId, STORED_LINES, "mixed");
    const rows = await turnEventRows(threadId);
    expect(rows.filter((row) => "event" in row.event)).toHaveLength(4);
    expect(await readers(alice, threadId, turnId)).toEqual(fresh);
    await toOldRows(threadId, turnId, STORED_LINES, "all");
    expect(
      (await turnEventRows(threadId)).every((row) => "event" in row.event),
    ).toBe(true);
    expect(await readers(alice, threadId, turnId)).toEqual(fresh);
  });

  test("the last assistant text is the result text when no line has text, in each shape", async () => {
    const { alice, threadId } = await setup();
    const lines = [LINES[4], LINES[5], LINES[7]] as ClaudeCodeEvent[];
    await connectHost(h, "host-1", { runner: { events: () => lines } });
    const turnId = await runTurn(alice, threadId);
    expect(await lastAssistantText(h.db, threadId, turnId)).toBe(
      "Result text.",
    );
    await toOldRows(threadId, turnId, lines, "all");
    expect(await lastAssistantText(h.db, threadId, turnId)).toBe(
      "Result text.",
    );
  });

  test("an old row that gives no event is left out, and a page still has its limit of events", async () => {
    const { alice, threadId } = await setup();
    await connectHost(h, "host-1", { runner: { events: () => LINES } });
    const turnId = await runTurn(alice, threadId);
    // An old runner's system/status row, stored before #1084.
    await h.db.query(
      `INSERT INTO turn_events (thread_id, turn_id, event)
       VALUES ($1, $2, $3::text::jsonb), ($1, $2, $3::text::jsonb)`,
      [
        threadId,
        turnId,
        JSON.stringify(
          oldRow(turnId, 99, {
            type: "system",
            subtype: "status",
          } as ClaudeCodeEvent),
        ),
      ],
    );
    const all = await alice.client.req(
      "GET",
      `/api/threads/${threadId}/events?afterSeq=0`,
    );
    const seqs = (all.body.events as { seq: number }[]).map((e) => e.seq);
    const rows = await h.db.query<{ seq: string }>(
      "SELECT seq FROM turn_events WHERE thread_id = $1 ORDER BY seq",
      [threadId],
    );
    expect(seqs).toEqual(rows.slice(0, -2).map((row) => Number(row.seq)));
    // A page of 1 after the last real row has nothing.
    const after = await alice.client.req(
      "GET",
      `/api/threads/${threadId}/events?afterSeq=${seqs.at(-1)}&limit=1`,
    );
    expect(after.body.events).toEqual([]);
    // A page that starts before the 2 rows that give no event still fills.
    await h.db.query(
      `INSERT INTO turn_events (thread_id, turn_id, event)
       VALUES ($1, $2, '{"type": "turn.started", "turnId": "x", "threadId": "y", "senderUserId": "z"}')`,
      [threadId, turnId],
    );
    const page = await alice.client.req(
      "GET",
      `/api/threads/${threadId}/events?afterSeq=${seqs.at(-1)}&limit=1`,
    );
    expect(
      (page.body.events as { event: { type: string } }[]).map(
        (e) => e.event.type,
      ),
    ).toEqual(["turn.started"]);
  });
});

describe("secret mask", () => {
  // Test values only.
  const SECRET = "probe-transcript-value-not-real";

  /** A thread whose project has the secret, and a runner. */
  async function maskedSetup(runner: FakeAgentRunnerOptions) {
    const { alice, projectId, threadId } = await setup();
    const put = await alice.client.req(
      "PUT",
      `/api/projects/${projectId}/secrets/PROBE_TOKEN`,
      { value: SECRET },
    );
    expect(put.status).toBe(200);
    let channel: StreamChannel | undefined;
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false, ...runner },
      host: {
        onStream: (open, opened) => {
          if (open.kind !== "agent-events") return opened.close("no");
          channel = opened;
          host.runnerFor(open.huskId).attach(opened);
        },
      },
    });
    const ws = new WebSocket(
      `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
      {
        headers: {
          origin: WEB_ORIGIN,
          cookie: `__Host-hd_session=${alice.client.session}`,
        },
      } as never,
    );
    const frames: string[] = [];
    ws.onmessage = (m) => frames.push(String(m.data));
    await new Promise((resolve) => {
      ws.onopen = resolve;
    });
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Go",
    });
    await until(() =>
      [...host.runners.values()].some((r) => r.running.has(turnId)),
    );
    const end = async () => {
      channel?.write(
        encodeLine({
          type: "turn.ended",
          turnId,
          outcome: { status: "completed" },
        }),
      );
      await until(() => frames.some((f) => f.includes('"turn.ended"')));
      ws.close();
    };
    return {
      alice,
      threadId,
      turnId,
      frames,
      end,
      write: (line: unknown) => channel?.write(encodeLine(line as never)),
    };
  }

  /** Each stored and sent text, with no part of the secret. */
  function expectNoSecret(texts: string[]) {
    for (const text of texts) {
      expect(text).not.toContain(SECRET);
      // A cut part of the value too.
      expect(text).not.toContain(SECRET.slice(0, 12));
      expect(text).not.toContain(SECRET.slice(-12));
    }
  }

  test("the mask hides a secret in each text field of an old runner's lines, in the events shape", async () => {
    const s = `start ${SECRET} end`;
    const lines = [
      assistant("1", [{ type: "text", text: s }]),
      assistant("2", [{ type: "thinking", thinking: s, signature: "x" }]),
      assistant("3", [
        { type: "tool_use", id: "toolu_1", name: "Bash", input: { cmd: s } },
      ]),
      toolResult("toolu_1", s),
      toolResult("toolu_1", [{ type: "text", text: s }]),
      { type: "hd_unknown_line", note: s },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "session-1084",
        result: s,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ] as ClaudeCodeEvent[];
    const t = await maskedSetup({ events: () => lines });
    await until(async () => (await turnEventRows(t.threadId)).length === 7);
    await t.end();
    const rows = await turnEventRows(t.threadId);
    expectNoSecret([
      ...rows.map((row) => JSON.stringify(row.event)),
      ...t.frames,
    ]);
    const masked = "start [secret] end";
    const events = rows.map(
      (row) => (row.event.events as TranscriptEvent[])[0],
    );
    expect(events.map((item) => item?.kind)).toEqual([
      "text",
      "thinking",
      "tool.call",
      "tool.result",
      "tool.result",
      "raw",
      "result",
    ]);
    expect(events[0]).toMatchObject({ text: masked });
    expect(events[1]).toMatchObject({ text: masked });
    expect(events[2]).toMatchObject({ input: { cmd: masked } });
    expect(events[3]).toMatchObject({ output: masked });
    expect(events[4]).toMatchObject({
      output: [{ type: "text", text: masked }],
    });
    expect(events[5]).toMatchObject({ value: { note: masked } });
    expect(events[6]).toMatchObject({ text: masked });
  });

  test("the mask hides a secret in a raw value that the translator cuts", async () => {
    // Find a pad length that makes the 64 KiB cut fall inside the secret.
    // The tail keeps the masked line over 64 KiB too.
    let line: ClaudeCodeEvent | undefined;
    for (let pad = 65_400; pad < 65_600 && !line; pad++) {
      const candidate = {
        type: "hd_unknown_line",
        pad: "a".repeat(pad),
        note: SECRET,
        tail: "b".repeat(200),
      } as ClaudeCodeEvent;
      const cut = String(rawEvent("claude-code", "x", candidate).value);
      if (
        !cut.includes(SECRET) &&
        cut.endsWith(SECRET.slice(0, Math.floor(SECRET.length / 2)))
      ) {
        line = candidate;
      }
    }
    expect(line).toBeDefined();
    const t = await maskedSetup({ events: () => [line as ClaudeCodeEvent] });
    await until(async () => (await turnEventRows(t.threadId)).length === 1);
    await t.end();
    const rows = await turnEventRows(t.threadId);
    expectNoSecret([
      ...rows.map((row) => JSON.stringify(row.event)),
      ...t.frames,
    ]);
    expect(
      (rows[0]?.event.events as TranscriptEvent[] | undefined)?.[0],
    ).toMatchObject({
      kind: "raw",
      truncated: true,
    });
  });

  test("a secret across the cut of a tool.result reads as no part of the value and no split mark (#1128)", async () => {
    const MAX = TRANSCRIPT_TOOL_OUTPUT_MAX_BYTES;
    // After the mask, the cut falls in the mark: `[sec`.
    const before = "a".repeat(MAX - 4);
    const line = toolResult("toolu_1", `${before}${SECRET}${"b".repeat(100)}`);
    const t = await maskedSetup({ events: () => [line] });
    await until(async () => (await turnEventRows(t.threadId)).length === 1);
    await t.end();
    // A row stored before #1086: the events shape, with the whole output.
    await h.db.query(
      `INSERT INTO turn_events (thread_id, turn_id, event)
       VALUES ($1, $2, $3::text::jsonb)`,
      [
        t.threadId,
        t.turnId,
        JSON.stringify({
          type: "turn.event",
          turnId: t.turnId,
          seq: 99,
          events: [
            {
              kind: "tool.result",
              parentCallId: null,
              callId: "toolu_2",
              output: `${before}${MASKED}${"b".repeat(100)}`,
              isError: false,
            },
          ],
        }),
      ],
    );
    const rows = await turnEventRows(t.threadId);
    expect(rows).toHaveLength(2);
    expectNoSecret([
      ...rows.map((row) => JSON.stringify(row.event)),
      ...t.frames,
    ]);
    const read = await readers(t.alice, t.threadId, t.turnId);
    expectNoSecret([JSON.stringify(read)]);
    const events = (read.route as { events: { event: unknown }[] }).events
      .map((e) => e.event)
      .filter((e) => (e as { type: string }).type === "turn.event");
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(AgentEventSchema.safeParse(event).success).toBe(true);
      expect((event as { events: unknown[] }).events).toEqual([
        expect.objectContaining({ output: before, truncated: true }),
      ]);
    }
  });

  test("the mask hides a secret in each text field of a new runner's events", async () => {
    const t = await maskedSetup({});
    const s = `start ${SECRET} end`;
    const base = { parentCallId: null };
    const events: TranscriptEvent[] = [
      { kind: "prompt", ...base, text: s },
      { kind: "text", ...base, partId: "p1", text: s },
      { kind: "thinking", ...base, partId: "p2", text: s },
      {
        kind: "tool.call",
        ...base,
        callId: "c1",
        name: "Bash",
        toolKind: "shell",
        input: { command: s, [SECRET]: 1 },
      },
      { kind: "tool.progress", ...base, callId: "c1", output: s },
      { kind: "tool.result", ...base, callId: "c1", output: s, isError: false },
      {
        kind: "tool.result",
        ...base,
        callId: "c1",
        output: [{ type: "text", text: s }],
        isError: false,
      },
      { kind: "retry", ...base, attempt: 1, reason: s },
      { kind: "notice", ...base, text: s },
      { kind: "result", ...base, isError: true, text: s, detail: s },
      {
        kind: "raw",
        ...base,
        harness: "opencode",
        type: "x",
        value: { note: s },
      },
    ];
    t.write({ type: "turn.event", turnId: t.turnId, seq: 1, events });
    await until(async () => (await turnEventRows(t.threadId)).length === 1);
    await t.end();
    const rows = await turnEventRows(t.threadId);
    expectNoSecret([
      ...rows.map((row) => JSON.stringify(row.event)),
      ...t.frames,
    ]);
    const stored = rows[0]?.event.events as TranscriptEvent[];
    expect(stored.map((item) => item.kind)).toEqual(
      events.map((item) => item.kind),
    );
    expect(JSON.stringify(stored).split("start [secret] end")).toHaveLength(13);
  });
});
