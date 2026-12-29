import { afterEach, expect, test } from "bun:test";
import {
  type ClaudeCodeEvent,
  encodeControl,
  type HuskMcp,
  type HuskMcpResult,
  type JsonRpcCall,
  type Transport,
  type TurnStart,
} from "@holographic-donkey/protocol";
import { HuskCallRates } from "./agent-limits.ts";
import { DEFAULT_AGENT_LIMITS } from "./config.ts";
import { HuskMcpCalls, KEEP_ANSWER_MS } from "./husk-mcp.ts";
import { createLogger } from "./log.ts";
import type { RpcOutcome } from "./mcp.ts";
import { MAX_RESULT_CHARS, type McpTool, mcpTools } from "./mcp-tools.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
} from "./test/harness.ts";

// Husk calls (#370): the control plane answers `husk.mcp` with the tools of
// `/mcp`, as the sender of the husk's running turn, with scope `send`.

let h: Harness;
afterEach(() => h?.close());

/**
 * The turn that `runningTurn` last ran in each husk: the `turnId` that the
 * host agent puts in each `husk.mcp` (#592). It stays after the turn ends.
 */
const huskTurns = new Map<string, string>();
const turnOf = (huskId: string) => huskTurns.get(huskId) ?? "no-turn";

const REPO = "scratch-org/scratch-repo";
const BOB_REPO = "scratch-org/bobs-repo";
const SHARED_TITLE = 'Shared "one"\nline two';

/** A test tool that waits until the test releases it. */
let entered = false;
/** How many times the test tool started. */
let blockRuns = 0;
let release = () => {};
const withBlockTool = (s: Parameters<typeof mcpTools>[0]): McpTool[] => [
  ...mcpTools(s),
  {
    name: "test_block",
    description: "Waits until the test releases it.",
    input: (mcpTools(s)[0] as McpTool).input,
    scope: "read",
    handler: async () => {
      entered = true;
      blockRuns++;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { done: true };
    },
  },
];

const assistant = (text: string): ClaudeCodeEvent =>
  ({
    type: "assistant",
    message: {
      id: "msg_1",
      model: "claude",
      role: "assistant",
      content: [{ type: "text", text }],
    },
    parent_tool_use_id: null,
    session_id: "session-1",
  }) as unknown as ClaudeCodeEvent;

async function connectGithub(user: ActiveUser, login: string, repo: string) {
  h.github.reach.set(login, [
    {
      id: repo.length,
      repo,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const connect = await user.client.req("POST", "/api/github/connect", {});
  const state = new URL(connect.body.url).searchParams.get("state") as string;
  await user.client.req(
    "GET",
    `/api/github/callback?code=${login}-oauthcode&state=${state}`,
  );
  const project = await user.client.req("POST", "/api/projects", { repo });
  expect(project.status).toBe(201);
  return project.body.project.id as string;
}

async function newThread(user: ActiveUser, projectId: string, title: string) {
  const made = await user.client.req("POST", "/api/threads", {
    projectId,
    title,
  });
  expect(made.status).toBe(201);
  return made.body.thread.id as string;
}

/**
 * alice owns project P with thread S, shared with bob, thread T, shared with
 * bob, and thread A, only hers. bob owns project Q with thread B. Turns keep
 * running until a test ends them. `starts` holds each `turn.start`.
 */
async function fixture(options: Parameters<typeof startServer>[0] = {}) {
  entered = false;
  blockRuns = 0;
  huskTurns.clear();
  h = await startServer({ mcpTools: withBlockTool, ...options });
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  for (const user of [alice, bob]) {
    await user.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: `sk-ant-api03-test-token-not-real-${user.id.slice(0, 4)}`,
    });
  }
  const p = await connectGithub(alice, "alice-gh", REPO);
  const q = await connectGithub(bob, "bob-gh", BOB_REPO);
  const s = await newThread(alice, p, SHARED_TITLE);
  const t = await newThread(alice, p, "Also shared");
  const a = await newThread(alice, p, "Only alice");
  const b = await newThread(bob, q, "Bob's own");
  for (const id of [s, t]) {
    const added = await alice.client.req("POST", `/api/threads/${id}/members`, {
      username: "bob",
    });
    expect(added.status).toBeLessThan(300);
  }
  const starts: TurnStart[] = [];
  const host = await connectHost(h, "host-1", {
    runner: {
      autoComplete: false,
      events: (start) => {
        starts.push(start);
        return start.text.includes("BIG")
          ? [assistant("x".repeat(30_000))]
          : [];
      },
    },
  });

  let nextId = 1;
  /** One JSON-RPC request from a husk. */
  const rpc = (
    huskId: string,
    method: string,
    params?: Record<string, unknown>,
  ) =>
    host.agent.callMcp(huskId, turnOf(huskId), {
      jsonrpc: "2.0",
      id: nextId++,
      method,
      ...(params && { params }),
    });
  /** One tool call from a husk: its structured result, or its tool error. */
  const tool = async (
    huskId: string,
    name: string,
    args: Record<string, unknown> = {},
    // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
  ): Promise<any> => {
    const response = await rpc(huskId, "tools/call", {
      name,
      arguments: args,
    });
    if (!response.ok) return response;
    const result = answerOf(response).result as {
      isError?: boolean;
      structuredContent: { error?: unknown };
    };
    return result.isError
      ? { error: result.structuredContent.error }
      : result.structuredContent;
  };
  return { alice, bob, p, q, s, t, a, b, starts, host, rpc, tool };
}

// biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC answer
const answerOf = (response: HuskMcpResult["response"]): any => {
  if (!response.ok || !("answer" in response)) {
    throw new Error(`no answer: ${JSON.stringify(response)}`);
  }
  return response.answer;
};

const turnRow = (turnId: string) =>
  h.db
    .query<{ status: string; husk_id: string | null }>(
      "SELECT status, husk_id FROM turns WHERE id = $1",
      [turnId],
    )
    .then((rows) => rows[0]);

/** Sends a message as `user` and waits until its turn runs in a husk. */
async function runningTurn(user: ActiveUser, threadId: string, text = "Go") {
  const turnId = crypto.randomUUID();
  const sent = await user.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text },
  );
  expect(sent.status).toBeLessThan(300);
  await until(
    async () => (await turnRow(turnId))?.status === "running",
    10_000,
  );
  const huskId = (await turnRow(turnId))?.husk_id as string;
  huskTurns.set(huskId, turnId);
  return { turnId, huskId };
}

/** Ends a running turn in its runner, and waits until the server ends it. */
async function finish(
  host: Awaited<ReturnType<typeof connectHost>>,
  huskId: string,
  turnId: string,
) {
  await until(() => host.runners.get(huskId)?.running.has(turnId) === true);
  host.runners.get(huskId)?.finishTurns();
  await ended(turnId);
}

const ended = (turnId: string) =>
  until(async () => {
    const status = (await turnRow(turnId))?.status;
    return status !== "running" && status !== "queued";
  }, 10_000);

const NO_TURN: HuskMcpResult["response"] = {
  ok: false,
  error: {
    code: "no-active-turn",
    message: "No turn is running in this husk.",
  },
};

/** The `_meta` envelope of a 2026-07-28 request. */
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

const auditRows = async () =>
  (
    await h.db.query<{
      action: string;
      actor_user_id: string;
      details: Record<string, unknown>;
    }>(
      "SELECT action, actor_user_id, details FROM audit_log WHERE action LIKE 'mcp.%' ORDER BY id",
    )
  ).map((row) => ({
    action: row.action,
    actor: row.actor_user_id,
    details: row.details,
  }));

test("a husk with no running turn gets no-active-turn for every message, also initialize, tools/list, and a notification", async () => {
  const { bob, b, host, rpc, tool } = await fixture();
  const { turnId, huskId } = await runningTurn(bob, b);
  await finish(host, huskId, turnId);

  expect(
    await rpc(huskId, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "hd-mcp", version: "1" },
    }),
  ).toEqual(NO_TURN);
  expect(await rpc(huskId, "tools/list")).toEqual(NO_TURN);
  expect(await tool(huskId, "list_projects")).toEqual(NO_TURN);
  const notification: JsonRpcCall = {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  };
  expect(
    await host.agent.callMcp(huskId, turnOf(huskId), notification),
  ).toEqual(NO_TURN);
  expect(await auditRows()).toEqual([]);
});

test("a husk marked deleted gets no-active-turn, also while its turn still runs", async () => {
  const { bob, b, tool } = await fixture();
  const { turnId, huskId } = await runningTurn(bob, b);
  expect((await tool(huskId, "list_projects")).projects).toBeDefined();
  await h.db.query("UPDATE husks SET state = 'deleted' WHERE id = $1", [
    huskId,
  ]);
  expect((await turnRow(turnId))?.status).toBe("running");
  expect(await tool(huskId, "list_projects")).toEqual(NO_TURN);
});

test("a message that the SDK refuses before dispatch gets a JSON-RPC error with the request's id", async () => {
  const { bob, b, host } = await fixture();
  const { huskId } = await runningTurn(bob, b);
  // A 2026-07-28 envelope with no client capabilities.
  const response = await host.agent.callMcp(huskId, turnOf(huskId), {
    jsonrpc: "2.0",
    id: "bad-envelope",
    method: "tools/list",
    params: {
      _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
    },
  });
  const answer = answerOf(response);
  expect(answer.id).toBe("bad-envelope");
  expect(answer.error.code).toBe(-32602);
  expect(answer.error.message).toContain("clientCapabilities");
});

test("during a turn, initialize, tools/list, and calls work in the 2025 and 2026-07-28 eras, and a notification is accepted", async () => {
  const { bob, b, host, rpc } = await fixture();
  const { huskId } = await runningTurn(bob, b);

  const init = answerOf(
    await rpc(huskId, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "hd-mcp", version: "1" },
    }),
  );
  expect(init.result.protocolVersion).toBe("2025-06-18");
  expect(init.result.serverInfo.name).toBe("holographic-donkey");
  expect(
    await host.agent.callMcp(huskId, turnOf(huskId), {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }),
  ).toEqual({ ok: true, accepted: true });

  // Scope send: the send tools are listed, in both eras.
  const names = mcpTools({} as never)
    .map((t) => t.name)
    .concat("test_block")
    .sort();
  const legacy = answerOf(await rpc(huskId, "tools/list"));
  expect(
    legacy.result.tools.map((t: { name: string }) => t.name).sort(),
  ).toEqual(names);
  const modern = answerOf(await rpc(huskId, "tools/list", { _meta: ENVELOPE }));
  expect(
    modern.result.tools.map((t: { name: string }) => t.name).sort(),
  ).toEqual(names);

  // A 2026-07-28 tools/call, whose Mcp-Name header the server makes.
  const called = answerOf(
    await rpc(huskId, "tools/call", {
      _meta: ENVELOPE,
      name: "list_projects",
      arguments: {},
    }),
  );
  expect(called.result.isError).toBeFalsy();
  const api = await bob.client.req("GET", "/api/projects");
  expect(called.result.structuredContent).toEqual({
    projects: api.body.projects,
  });
  // Text only (#367 U6).
  expect(called.result.content.map((c: { type: string }) => c.type)).toEqual([
    "text",
  ]);
});

test("#367 D2 D: a husk call reads, sends to, cancels, and archives a thread the sender reaches in another owner's project, and is refused where the web UI refuses", async () => {
  const { bob, p, t, a, b, rpc, tool } = await fixture();
  // bob's turn runs in bob's own thread B, in bob's project.
  const { huskId } = await runningTurn(bob, b);

  // Read: alice's thread T, in alice's project, shared with bob.
  const read = await tool(huskId, "get_thread", { threadId: t });
  expect(read.thread.id).toBe(t);
  expect((await tool(huskId, "read_events", { threadId: t })).events).toEqual(
    [],
  );
  const listed = await tool(huskId, "list_threads");
  expect(listed.threads.map((x: { id: string }) => x.id).sort()).toEqual(
    (await bob.client.req("GET", "/api/threads")).body.threads
      .map((x: { id: string }) => x.id)
      .sort(),
  );

  // Send to T, then cancel that turn, then archive T.
  const sendId = crypto.randomUUID();
  const sent = await tool(huskId, "send_message", {
    threadId: t,
    turnId: sendId,
    text: "From bob's agent",
  });
  expect(sent.turn).toMatchObject({ id: sendId, threadId: t });
  expect(sent.turn.senderUserId).toBe(bob.id);
  const cancelled = await tool(huskId, "cancel_turn", {
    threadId: t,
    turnId: sendId,
  });
  expect(cancelled.turn.id).toBe(sendId);
  await ended(sendId);
  const archived = await tool(huskId, "archive_thread", { threadId: t });
  expect(archived.thread.archivedAt).not.toBeNull();

  // Refused: alice's thread A, which bob is not a member of, as in the web UI.
  expect((await bob.client.req("GET", `/api/threads/${a}`)).status).toBe(404);
  for (const [name, args] of [
    ["get_thread", { threadId: a }],
    ["read_events", { threadId: a }],
    ["send_message", { threadId: a, turnId: crypto.randomUUID(), text: "no" }],
    ["archive_thread", { threadId: a }],
  ] as const) {
    // A tool error is inside the JSON-RPC answer, not a relay error.
    const response = await rpc(huskId, "tools/call", {
      name,
      arguments: args,
    });
    expect(response.ok).toBe(true);
    const result = answerOf(response).result;
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.code).toBe("not-found");
  }

  // A start needs the project owner, as POST /api/threads does.
  const web = await bob.client.req("POST", "/api/threads", { projectId: p });
  expect(web.status).toBe(404);
  const start = await tool(huskId, "start_thread", {
    projectId: p,
    turnId: crypto.randomUUID(),
    text: "no",
  });
  expect(start.error.code).toBe(web.body.error.code);
});

test("#367 D5 A and #367 U3: a start and a send from a husk mark their source and parent, the harness text has one header line, and a retry makes nothing new", async () => {
  const { alice, p, s, a, starts, rpc, tool } = await fixture();
  // alice's turn runs in S, so a husk call can start threads in P.
  const caller = await runningTurn(alice, s);
  const callerHusk = caller.huskId;

  const startId = crypto.randomUUID();
  const startArgs = {
    projectId: p,
    title: "Child",
    turnId: startId,
    text: "Do the child work.\nSecond line.",
  };
  const first = await tool(callerHusk, "start_thread", startArgs);
  const again = await tool(callerHusk, "start_thread", startArgs);
  expect(again.thread.id).toBe(first.thread.id);
  expect(again.turn.id).toBe(startId);
  const child = first.thread.id as string;
  const children = await h.db.query(
    "SELECT id FROM threads WHERE parent_thread_id = $1",
    [s],
  );
  expect(children.map((r) => r.id)).toEqual([child]);
  expect(
    await h.db.query("SELECT id FROM turns WHERE id = $1", [startId]),
  ).toHaveLength(1);

  // The thread view has the parent; the turn view has the source.
  const childView = await alice.client.req("GET", `/api/threads/${child}`);
  expect(childView.body.thread.parentThreadId).toBe(s);
  const source = { kind: "agent", threadId: s, turnId: caller.turnId };
  const childTurns = (
    await alice.client.req("GET", `/api/threads/${child}/turns`)
  ).body.turns;
  expect(childTurns).toHaveLength(1);
  expect(childTurns[0].source).toEqual(source);
  // The stored text has no header line.
  expect(childTurns[0].text).toBe(startArgs.text);

  // The harness gets one header line, with S's ID and title, then the text.
  await until(() => starts.some((x) => x.turnId === startId), 10_000);
  const text = starts.find((x) => x.turnId === startId)?.text as string;
  const [header, ...rest] = text.split("\n");
  expect(rest.join("\n")).toBe(startArgs.text);
  expect(header).toBe(
    `[Message from the agent of thread ${s} (title "Shared \\"one\\" line two"). To reply, call the send_message tool with threadId ${s}.]`,
  );

  // A send to A, retried once: one turn, with the source.
  const sendId = crypto.randomUUID();
  const sendArgs = { threadId: a, turnId: sendId, text: "Report" };
  const sent = await tool(callerHusk, "send_message", sendArgs);
  const resent = await tool(callerHusk, "send_message", sendArgs);
  expect(resent.turn.id).toBe(sent.turn.id);
  expect(sent.turn.source).toEqual(source);
  const aTurns = (await alice.client.req("GET", `/api/threads/${a}/turns`)).body
    .turns;
  expect(aTurns.map((x: { id: string }) => x.id)).toEqual([sendId]);
  // A send makes no parent.
  expect(
    (await alice.client.req("GET", `/api/threads/${a}`)).body.thread
      .parentThreadId,
  ).toBeNull();

  // A message from a person in the web UI: source person via web, the
  // header of the web UI, no parent (#939).
  expect(
    (await alice.client.req("GET", `/api/threads/${s}/turns`)).body.turns[0]
      .source,
  ).toEqual({ kind: "person", via: "web" });
  expect(starts.find((x) => x.turnId === caller.turnId)?.text).toBe(
    "[Message from alice via the web UI.]\nGo",
  );
  expect(
    (await alice.client.req("GET", `/api/threads/${s}`)).body.thread
      .parentThreadId,
  ).toBeNull();

  // One audit row for each change, with the husk and its turn, no token ID.
  const husk = {
    huskId: callerHusk,
    sourceThreadId: s,
    sourceTurnId: caller.turnId,
  };
  expect(await auditRows()).toEqual([
    {
      action: "mcp.thread-started",
      actor: alice.id,
      details: { ...husk, threadId: child, turnId: startId },
    },
    {
      action: "mcp.message-sent",
      actor: alice.id,
      details: { ...husk, threadId: a, turnId: sendId },
    },
  ]);

  // A cancel and an archive also name the husk and its turn.
  await tool(callerHusk, "cancel_turn", { threadId: a, turnId: sendId });
  await ended(sendId);
  await tool(callerHusk, "archive_thread", { threadId: a });
  expect((await auditRows()).slice(2)).toEqual([
    {
      action: "mcp.turn-cancelled",
      actor: alice.id,
      details: { ...husk, threadId: a, turnId: sendId },
    },
    {
      action: "mcp.thread-archived",
      actor: alice.id,
      details: { ...husk, threadId: a },
    },
  ]);
  // The JSON-RPC path is the one of /mcp: an unknown tool is a tool error.
  const unknown = answerOf(
    await rpc(callerHusk, "tools/call", { name: "nope", arguments: {} }),
  );
  expect(unknown.result.structuredContent.error.code).toBe("not-found");
});

test("#367 U4: a send with no model or effort uses the sender's defaults", async () => {
  const { bob, s, b, tool } = await fixture();
  await bob.client.req("PUT", "/api/me/default-model", {
    defaultModel: "haiku",
  });
  await bob.client.req("PUT", "/api/me/default-effort", {
    defaultEffort: "low",
  });
  const { huskId } = await runningTurn(bob, b);
  const plain = await tool(huskId, "send_message", {
    threadId: s,
    turnId: crypto.randomUUID(),
    text: "defaults",
  });
  expect(plain.turn).toMatchObject({ model: "haiku", effort: "low" });
  const chosen = await tool(huskId, "send_message", {
    threadId: s,
    turnId: crypto.randomUUID(),
    text: "chosen",
    model: "opus",
    effort: "high",
  });
  expect(chosen.turn).toMatchObject({ model: "opus", effort: "high" });
});

test("a call finishes when its turn ends during the call, and the next call gets no-active-turn", async () => {
  const { bob, b, host, tool } = await fixture();
  const { turnId, huskId } = await runningTurn(bob, b);
  const call = tool(huskId, "test_block");
  await until(() => entered);
  await finish(host, huskId, turnId);
  release();
  expect(await call).toEqual({ done: true });
  expect(await tool(huskId, "list_projects")).toEqual(NO_TURN);
});

test("a result stays under the cap of callTool", async () => {
  const { bob, b, tool, rpc } = await fixture();
  const { huskId } = await runningTurn(bob, b, "BIG");
  await until(
    async () =>
      (await h.db.query("SELECT 1 FROM turn_events WHERE thread_id = $1", [b]))
        .length >= 2,
    10_000,
  );
  // The first page has turn.started; the 30,000-character event does not fit.
  const first = await tool(huskId, "read_events", { threadId: b });
  expect(
    first.events.map((e: { event: { type: string } }) => e.event.type),
  ).toEqual(["turn.started"]);
  expect(first.more).toBe(true);
  // The next page has the event, cut to fit the cap.
  const response = await rpc(huskId, "tools/call", {
    name: "read_events",
    arguments: { threadId: b, afterSeq: first.nextAfterSeq },
  });
  const result = answerOf(response).result;
  expect(result.isError).toBeFalsy();
  const text = result.content[0].text as string;
  expect(text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
  expect(text.length).toBeGreaterThan(MAX_RESULT_CHARS - 1000);
  expect(result.structuredContent.events).toHaveLength(1);
  expect(result.structuredContent.events[0].cut).toBe(true);
});

test("HuskMcpCalls refuses a husk of another host by itself, and keeps only the text blocks of a result (#367 U6)", async () => {
  const { bob, b } = await fixture();
  const { turnId, huskId } = await runningTurn(bob, b);
  const callers: unknown[] = [];
  const calls = new HuskMcpCalls({
    db: h.db,
    log: createLogger(() => {}),
    rates: new HuskCallRates(
      () => DEFAULT_AGENT_LIMITS,
      () => 0,
    ),
    now: () => 0,
    call: async (caller, message) => {
      callers.push(caller);
      return {
        ok: true,
        answer: {
          jsonrpc: "2.0",
          id: "id" in message ? message.id : 0,
          result: {
            content: [
              { type: "text", text: "kept" },
              { type: "image", data: "AAAA", mimeType: "image/png" },
            ],
          },
        },
      };
    },
  });
  const request = {
    type: "husk.mcp" as const,
    requestId: "r1",
    huskId,
    turnId,
    turnIdFrom: "host" as const,
    message: { jsonrpc: "2.0" as const, id: 7, method: "tools/call" },
  };
  expect(await calls.answer("host-2", request)).toEqual(NO_TURN);
  expect(callers).toEqual([]);
  expect(await calls.answer("host-1", request)).toEqual({
    ok: true,
    answer: {
      jsonrpc: "2.0",
      id: 7,
      result: { content: [{ type: "text", text: "kept" }] },
    },
  });
  expect(callers).toEqual([
    {
      userId: bob.id,
      scope: "send",
      husk: { huskId, threadId: b, turnId },
    },
  ]);
});

// #629: a resent husk.mcp gets the first answer, and runs and counts once.

test("#629: HuskMcpCalls keeps each answer by host ID and requestId, a resend waits for the running call, and an answer goes after 5 minutes", async () => {
  const { bob, b } = await fixture();
  const { turnId, huskId } = await runningTurn(bob, b);
  let t = 1_000;
  let runs = 0;
  let unblock = () => {};
  const calls = new HuskMcpCalls({
    db: h.db,
    log: createLogger(() => {}),
    rates: new HuskCallRates(
      () => DEFAULT_AGENT_LIMITS,
      () => t,
    ),
    now: () => t,
    call: async (_caller, message) => {
      const run = ++runs;
      if (run === 1) {
        await new Promise<void>((resolve) => {
          unblock = resolve;
        });
      }
      return {
        ok: true,
        answer: {
          jsonrpc: "2.0",
          id: "id" in message ? message.id : 0,
          result: { content: [{ type: "text", text: `run ${run}` }] },
        },
      };
    },
  });
  const frame = (requestId: string, id = 7): HuskMcp => ({
    type: "husk.mcp",
    requestId,
    huskId,
    turnId,
    turnIdFrom: "host",
    message: { jsonrpc: "2.0", id, method: "tools/call" },
  });
  const textOf = async (answer: Promise<HuskMcpResult["response"]>) =>
    answerOf(await answer).result.content[0].text as string;

  // A resend while the first copy runs waits for it, also past 5 minutes.
  const first = calls.answer("host-1", frame("r1"));
  const resent = calls.answer("host-1", frame("r1"));
  await until(() => runs === 1);
  t += KEEP_ANSWER_MS + 1;
  const late = calls.answer("host-1", frame("r1"));
  unblock();
  expect(await textOf(first)).toBe("run 1");
  expect(await textOf(resent)).toBe("run 1");
  expect(await textOf(late)).toBe("run 1");
  expect(runs).toBe(1);

  // An answered frame sent again gets the same answer, until 5 minutes pass.
  t += KEEP_ANSWER_MS - 1;
  expect(await textOf(calls.answer("host-1", frame("r1")))).toBe("run 1");
  expect(runs).toBe(1);

  // The same requestId from another host runs on its own.
  expect(await calls.answer("host-2", frame("r1"))).toEqual(NO_TURN);
  // A different frame with the same key runs on its own.
  expect(await textOf(calls.answer("host-1", frame("r1", 8)))).toBe("run 2");
  expect(await textOf(calls.answer("host-1", frame("r2")))).toBe("run 3");
  expect(calls.keptCount).toBe(3);

  // 5 minutes after they ended, the old keys are gone.
  t += KEEP_ANSWER_MS;
  expect(await textOf(calls.answer("host-1", frame("r3")))).toBe("run 4");
  expect(calls.keptCount).toBe(1);
  expect(await textOf(calls.answer("host-1", frame("r2")))).toBe("run 5");
});

/** A HuskMcpCalls on a test clock, with a `call` that the test gives. */
function testCalls(
  call: ConstructorParameters<typeof HuskMcpCalls>[0]["call"],
  maxKeptPerHost?: number,
) {
  const clock = { t: 1_000 };
  const calls = new HuskMcpCalls({
    db: h.db,
    log: createLogger(() => {}),
    rates: new HuskCallRates(
      () => DEFAULT_AGENT_LIMITS,
      () => clock.t,
    ),
    now: () => clock.t,
    call,
    maxKeptPerHost,
  });
  return { calls, clock };
}

const okAnswer = (message: HuskMcp["message"], text: string): RpcOutcome => ({
  ok: true,
  answer: {
    jsonrpc: "2.0",
    id: "id" in message ? message.id : 0,
    result: { content: [{ type: "text", text }] },
  },
});

test("#629: a thrown run is kept: its resend does not run again and gets unavailable, and it goes after 5 minutes", async () => {
  const { bob, b, host } = await fixture();
  const { turnId, huskId } = await runningTurn(bob, b);
  let runs = 0;
  const { calls, clock } = testCalls(async () => {
    runs++;
    throw new Error("the database went away");
  });
  const frame: HuskMcp = {
    type: "husk.mcp",
    requestId: "r1",
    huskId,
    turnId,
    turnIdFrom: "host",
    message: { jsonrpc: "2.0", id: 7, method: "tools/call" },
  };
  await expect(calls.answer("host-1", frame)).rejects.toThrow("went away");
  await expect(calls.answer("host-1", frame)).rejects.toThrow("went away");
  expect(runs).toBe(1);
  expect(calls.keptCount).toBe(1);

  // The hub answers each copy of a thrown run with unavailable.
  const hub = h.app.services.hub;
  const handlers = hub.handlers as NonNullable<typeof hub.handlers>;
  handlers.mcp = (hostId, request) => calls.answer(hostId, request);
  const resent = await host.agent.callMcp(huskId, turnId, frame.message);
  expect(resent).toEqual({
    ok: false,
    error: {
      code: "unavailable",
      message: "The control plane could not run the call.",
    },
  });
  expect(runs).toBe(2);
  expect(calls.keptCount).toBe(2);

  clock.t += KEEP_ANSWER_MS;
  await expect(
    calls.answer("host-1", { ...frame, requestId: "r2" }),
  ).rejects.toThrow("went away");
  expect(runs).toBe(3);
  expect(calls.keptCount).toBe(1);
  clock.t += KEEP_ANSWER_MS;
  // Any call sweeps; this one is from another host, which gets no-active-turn.
  expect(await calls.answer("host-2", frame)).toEqual(NO_TURN);
  expect(calls.keptCount).toBe(1);
  clock.t += KEEP_ANSWER_MS;
  expect(await calls.answer("host-2", { ...frame, requestId: "r9" })).toEqual(
    NO_TURN,
  );
  // Only the entry of the last call stays.
  expect(calls.keptCount).toBe(1);
});

test("#629: at the limit of a host, its oldest ended entry goes first, and other hosts keep theirs", async () => {
  const { bob, b } = await fixture();
  const { turnId, huskId } = await runningTurn(bob, b);
  /** How many times each request ran, by its JSON-RPC id. */
  const runs = new Map<unknown, number>();
  let unblock = () => {};
  const { calls, clock } = testCalls(async (_caller, message) => {
    const id = "id" in message ? message.id : 0;
    const n = (runs.get(id) ?? 0) + 1;
    runs.set(id, n);
    if (id === "r1" && n === 1) {
      await new Promise<void>((resolve) => {
        unblock = resolve;
      });
    }
    return okAnswer(message, `${id} run ${n}`);
  }, 2);
  const frame = (requestId: string): HuskMcp => ({
    type: "husk.mcp",
    requestId,
    huskId,
    turnId,
    turnIdFrom: "host",
    message: { jsonrpc: "2.0", id: requestId, method: "tools/call" },
  });
  const textOf = async (hostId: string, requestId: string) =>
    answerOf(await calls.answer(hostId, frame(requestId))).result.content[0]
      .text as string;

  // r1 starts first and ends last: r2 is the oldest by end time.
  const r1 = calls.answer("host-1", frame("r1"));
  await until(() => runs.has("r1"));
  clock.t += 10;
  expect(await textOf("host-1", "r2")).toBe("r2 run 1");
  clock.t += 10;
  unblock();
  await r1;
  // host-2 has one entry (no-active-turn); it does not count for host-1.
  expect(await calls.answer("host-2", frame("r1"))).toEqual(NO_TURN);
  expect(calls.keptCount).toBe(3);

  clock.t += 10;
  // host-1 is at its limit: r3 removes r2, and r1 stays.
  expect(await textOf("host-1", "r3")).toBe("r3 run 1");
  expect(calls.keptCount).toBe(3);
  expect(await textOf("host-1", "r1")).toBe("r1 run 1");
  expect(await calls.answer("host-2", frame("r1"))).toEqual(NO_TURN);
  // r2 runs again, and removes r1, now the oldest.
  expect(await textOf("host-1", "r2")).toBe("r2 run 2");
  expect(await textOf("host-1", "r3")).toBe("r3 run 1");
  expect(await textOf("host-1", "r1")).toBe("r1 run 2");
  expect(calls.keptCount).toBe(3);
});

test("#629: at the limit of a host whose entries all run, a new call runs without a kept answer", async () => {
  const { bob, b } = await fixture();
  const { turnId, huskId } = await runningTurn(bob, b);
  /** How many times each request ran, by its JSON-RPC id. */
  const runs = new Map<unknown, number>();
  const blocked: (() => void)[] = [];
  const { calls } = testCalls(async (_caller, message) => {
    const id = "id" in message ? message.id : 0;
    const n = (runs.get(id) ?? 0) + 1;
    runs.set(id, n);
    if (id !== "r3") {
      await new Promise<void>((resolve) => blocked.push(resolve));
    }
    return okAnswer(message, `${id} run ${n}`);
  }, 2);
  const frame = (requestId: string): HuskMcp => ({
    type: "husk.mcp",
    requestId,
    huskId,
    turnId,
    turnIdFrom: "host",
    message: { jsonrpc: "2.0", id: requestId, method: "tools/call" },
  });
  const textOf = async (answer: Promise<HuskMcpResult["response"]>) =>
    answerOf(await answer).result.content[0].text as string;

  const r1 = calls.answer("host-1", frame("r1"));
  const r2 = calls.answer("host-1", frame("r2"));
  await until(() => blocked.length === 2);
  // Both entries run: r3 runs, and is not kept.
  expect(await textOf(calls.answer("host-1", frame("r3")))).toBe("r3 run 1");
  expect(calls.keptCount).toBe(2);
  expect(await textOf(calls.answer("host-1", frame("r3")))).toBe("r3 run 2");
  // The running entries stay, and their resends wait for them.
  const again = calls.answer("host-1", frame("r1"));
  for (const resolve of blocked) resolve();
  expect(await textOf(r1)).toBe("r1 run 1");
  expect(await textOf(again)).toBe("r1 run 1");
  expect(await textOf(r2)).toBe("r2 run 1");
  expect(runs).toEqual(
    new Map<unknown, number>([
      ["r1", 1],
      ["r2", 1],
      ["r3", 2],
    ]),
  );
});

/**
 * Sends `request` two times on the host's connection, as the host agent
 * does when it resends a frame, and resolves with the two answers.
 */
async function sendTwice(
  host: Awaited<ReturnType<typeof connectHost>>,
  request: HuskMcp,
): Promise<HuskMcpResult["response"][]> {
  const transport = (host.agent as unknown as { transport: Transport })
    .transport;
  const answers: HuskMcpResult["response"][] = [];
  const receive = transport.onFrame;
  transport.onFrame = (frame) => {
    if (typeof frame === "string") {
      const message = JSON.parse(frame);
      if (
        message.type === "husk.mcp.result" &&
        message.requestId === request.requestId
      ) {
        answers.push(message.response);
      }
    }
    receive?.(frame);
  };
  transport.send(encodeControl(request));
  transport.send(encodeControl(request));
  await until(() => answers.length === 2, 10_000);
  transport.onFrame = receive;
  return answers;
}

const toolFrame = (
  requestId: string,
  huskId: string,
  name: string,
  args: Record<string, unknown> = {},
): HuskMcp => ({
  type: "husk.mcp",
  requestId,
  huskId,
  turnId: turnOf(huskId),
  turnIdFrom: "host",
  message: {
    jsonrpc: "2.0",
    id: requestId,
    method: "tools/call",
    params: { name, arguments: args },
  },
});

test("#629: a resent subscribe_github makes one subscription, and both copies get its answer", async () => {
  const { bob, b, host } = await fixture();
  const { huskId } = await runningTurn(bob, b);
  const [first, second] = await sendTwice(
    host,
    toolFrame("sub-1", huskId, "subscribe_github", {
      threadId: b,
      kinds: ["ci.completed"],
    }),
  );
  const made = answerOf(first as HuskMcpResult["response"]).result;
  expect(made.isError).toBeFalsy();
  expect(second).toEqual(first);
  const rows = await h.db.query<{ id: string }>(
    "SELECT id FROM github_subscriptions WHERE thread_id = $1",
    [b],
  );
  expect(rows.map((row) => row.id)).toEqual([
    made.structuredContent.subscription.id,
  ]);
});

test("#629: a resent tools/call counts once against the husk call rates", async () => {
  const { bob, b, host, tool } = await fixture({
    agentLimits: { huskCallsPerMinute: 2, senderCallsPerMinute: 100 },
  });
  const { huskId } = await runningTurn(bob, b);
  const [first, second] = await sendTwice(
    host,
    toolFrame("rate-1", huskId, "list_projects"),
  );
  expect(
    answerOf(first as HuskMcpResult["response"]).result.isError,
  ).toBeFalsy();
  expect(second).toEqual(first);
  // One call counted: one more call fits, and the next is over the rate.
  expect((await tool(huskId, "list_projects")).projects).toBeDefined();
  expect((await tool(huskId, "list_projects")).error.code).toBe(
    "husk-call-rate",
  );
});

test("#629: a resend after a reconnect while the first copy runs gets one answer from one run", async () => {
  const { bob, b, host, tool } = await fixture();
  const { huskId } = await runningTurn(bob, b);
  const hub = h.app.services.hub;
  const handlers = hub.handlers as NonNullable<typeof hub.handlers>;
  const mcp = handlers.mcp;
  let frames = 0;
  handlers.mcp = (hostId, request) => {
    frames++;
    return mcp(hostId, request);
  };
  const call = tool(huskId, "test_block");
  await until(() => entered);
  // The answer of the first copy goes to the old connection.
  host.agent.disconnect();
  await until(() => !hub.isConnected("host-1"));
  await host.connect();
  // The host agent sent the frame again, and it waits for the first run.
  await until(() => frames === 2);
  release();
  expect(await call).toEqual({ done: true });
  expect(blockRuns).toBe(1);
});

// #371: depth, hop counts, the limits of #367 D3 Q2, and the turnId check.

/** Waits until the first turn of a thread runs, and records its husk. */
async function runningFirstTurn(turnId: string) {
  await until(
    async () => (await turnRow(turnId))?.status === "running",
    10_000,
  );
  const huskId = (await turnRow(turnId))?.husk_id as string;
  huskTurns.set(huskId, turnId);
  return huskId;
}

const countRows = async (sql: string, params: unknown[] = []) =>
  Number((await h.db.query<{ n: number | string }>(sql, params))[0]?.n ?? 0);

test("#592, #371: a husk.mcp whose turnId is not the husk's running turn gets no-active-turn, also when it comes again after a reconnect", async () => {
  const { bob, b, host } = await fixture();
  const first = await runningTurn(bob, b);
  await finish(host, first.huskId, first.turnId);
  const second = await runningTurn(bob, b);
  // One husk ran both turns: T1 ended, T2 runs.
  expect(second.huskId).toBe(first.huskId);
  const huskId = second.huskId;
  const listProjects = (id: number): JsonRpcCall => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "list_projects", arguments: {} },
  });

  // A call of T1 while T2 runs, and one with a turn ID that never ran.
  expect(
    await host.agent.callMcp(huskId, first.turnId, listProjects(1)),
  ).toEqual(NO_TURN);
  expect(
    await host.agent.callMcp(huskId, "never-ran", listProjects(2)),
  ).toEqual(NO_TURN);
  // A call of T2 works.
  const ok = await host.agent.callMcp(huskId, second.turnId, listProjects(3));
  expect(answerOf(ok).result.isError).toBeFalsy();

  // A call of T1 that the host agent sends again after a reconnect.
  host.agent.disconnect();
  await until(() => !h.app.services.hub.isConnected("host-1"));
  const resent = host.agent.callMcp(huskId, first.turnId, listProjects(4));
  const again = host.agent.callMcp(huskId, second.turnId, listProjects(5));
  await host.connect();
  expect(await resent).toEqual(NO_TURN);
  expect(answerOf(await again).result.isError).toBeFalsy();
  expect(await auditRows()).toEqual([]);
});

test("#371: depth is 0 for a person's thread and the parent's depth plus 1 for a thread that a husk call starts; hop counts go 0, 1, 2", async () => {
  const { alice, p, s, a, tool } = await fixture();
  const caller = await runningTurn(alice, s);
  const start = (huskId: string, title: string) =>
    tool(huskId, "start_thread", {
      projectId: p,
      title,
      turnId: crypto.randomUUID(),
      text: "work",
    });

  const child = await start(caller.huskId, "Child");
  expect(child.thread.depth).toBe(1);
  expect(child.turn.hopCount).toBe(1);
  const childHusk = await runningFirstTurn(child.turn.id);
  const grandchild = await start(childHusk, "Grandchild");
  expect(grandchild.thread.depth).toBe(2);
  expect(grandchild.turn.hopCount).toBe(2);
  const hop2 = await tool(childHusk, "send_message", {
    threadId: a,
    turnId: crypto.randomUUID(),
    text: "from the child",
  });
  expect(hop2.turn.hopCount).toBe(2);

  // The thread view shows it; a person's thread and message are 0.
  const view = async (id: string) =>
    (await alice.client.req("GET", `/api/threads/${id}`)).body.thread;
  expect((await view(s)).depth).toBe(0);
  expect((await view(child.thread.id)).depth).toBe(1);
  expect((await view(grandchild.thread.id)).depth).toBe(2);
  const sTurns = (await alice.client.req("GET", `/api/threads/${s}/turns`)).body
    .turns;
  expect(sTurns[0].hopCount).toBe(0);
  // A person's message to an agent-started thread is 0, and its thread keeps its depth.
  const person = await alice.client.req(
    "POST",
    `/api/threads/${grandchild.thread.id}/messages`,
    { turnId: crypto.randomUUID(), text: "from alice" },
  );
  expect(person.body.turn.hopCount).toBe(0);
});

test("#371: a message over the hop count limit is refused, and nothing is sent", async () => {
  const { alice, p, s, a, tool } = await fixture({
    agentLimits: { maxHopCount: 1 },
  });
  const caller = await runningTurn(alice, s);
  const child = await tool(caller.huskId, "start_thread", {
    projectId: p,
    turnId: crypto.randomUUID(),
    text: "work",
  });
  expect(child.turn.hopCount).toBe(1);
  const childHusk = await runningFirstTurn(child.turn.id);
  const turnId = crypto.randomUUID();
  const refused = await tool(childHusk, "send_message", {
    threadId: a,
    turnId,
    text: "hop 2",
  });
  expect(refused.error.code).toBe("hop-limit");
  expect(refused.error.message).toContain("hop count limit of 1");
  const startId = crypto.randomUUID();
  const refusedStart = await tool(childHusk, "start_thread", {
    projectId: p,
    turnId: startId,
    text: "hop 2",
  });
  expect(refusedStart.error.code).toBe("hop-limit");
  expect(
    await countRows(
      "SELECT count(*) AS n FROM messages WHERE turn_id IN ($1, $2)",
      [turnId, startId],
    ),
  ).toBe(0);
  expect(
    await countRows(
      "SELECT count(*) AS n FROM threads WHERE parent_thread_id = $1",
      [child.thread.id],
    ),
  ).toBe(0);
});

test("#371: agent messages in one turn: starts count, the next is refused, a retry still gets its turn, and a new turn has its own count", async () => {
  const { bob, s, t, b, host, tool } = await fixture({
    agentLimits: { messagesPerTurn: 2 },
    // The sent turns also run, so the next turn in B needs room in the cap.
    lifecycle: { maxConcurrentTurns: 10 },
  });
  const first = await runningTurn(bob, b);
  const send = (threadId: string, turnId = crypto.randomUUID()) =>
    tool(first.huskId, "send_message", { threadId, turnId, text: "hi" });
  const one = { threadId: s, turnId: crypto.randomUUID(), text: "one" };
  expect((await tool(first.huskId, "send_message", one)).turn.id).toBe(
    one.turnId,
  );
  expect((await send(t)).turn).toBeDefined();
  const refusedId = crypto.randomUUID();
  const refused = await send(s, refusedId);
  expect(refused.error.code).toBe("turn-message-limit");
  expect(refused.error.message).toContain("(2)");
  expect(
    await countRows("SELECT count(*) AS n FROM messages WHERE turn_id = $1", [
      refusedId,
    ]),
  ).toBe(0);
  // A retry of a sent message is not a new message.
  expect((await tool(first.huskId, "send_message", one)).turn.id).toBe(
    one.turnId,
  );
  // The next turn in the husk starts at 0.
  await finish(host, first.huskId, first.turnId);
  await runningTurn(bob, b);
  expect((await send(s)).turn).toBeDefined();
});

test("#371: starts in one turn: the next start is refused, and nothing is started", async () => {
  const { alice, p, s, tool } = await fixture({
    agentLimits: { startsPerTurn: 1 },
  });
  const caller = await runningTurn(alice, s);
  const start = (turnId = crypto.randomUUID()) =>
    tool(caller.huskId, "start_thread", { projectId: p, turnId, text: "go" });
  const firstId = crypto.randomUUID();
  expect((await start(firstId)).thread).toBeDefined();
  const refused = await start();
  expect(refused.error.code).toBe("turn-start-limit");
  expect(refused.error.message).toContain("starts in one turn (1)");
  // A retry of the first start still gets its thread.
  expect((await start(firstId)).turn.id).toBe(firstId);
  expect(
    await countRows(
      "SELECT count(*) AS n FROM threads WHERE parent_thread_id = $1",
      [s],
    ),
  ).toBe(1);
});

test("#371: open agent-started threads of a sender: the next start is refused until a husk stops", async () => {
  const { alice, p, s, a, tool } = await fixture({
    agentLimits: { openThreadsPerSender: 1 },
  });
  const caller = await runningTurn(alice, s);
  const start = () =>
    tool(caller.huskId, "start_thread", {
      projectId: p,
      turnId: crypto.randomUUID(),
      text: "go",
    });
  const child = await start();
  // Open with no husk yet: its turn is queued.
  const refused = await start();
  expect(refused.error.code).toBe("open-thread-limit");
  expect(refused.error.message).toContain("for each sender (1)");
  // A send is not a start: it is not refused.
  expect(
    (
      await tool(caller.huskId, "send_message", {
        threadId: a,
        turnId: crypto.randomUUID(),
        text: "still fine",
      })
    ).turn,
  ).toBeDefined();
  // Open while its husk runs.
  const childHusk = await runningFirstTurn(child.turn.id);
  expect((await start()).error.code).toBe("open-thread-limit");
  // Not open when its husk is stopped.
  await h.db.query("UPDATE husks SET state = 'stopped' WHERE id = $1", [
    childHusk,
  ]);
  expect((await start()).thread).toBeDefined();
});

test("#371: two starts at the same time at a limit of 1 get one refusal", async () => {
  const { alice, p, s, tool } = await fixture({
    agentLimits: { startsPerTurn: 1 },
  });
  const caller = await runningTurn(alice, s);
  const results = await Promise.all(
    [1, 2].map(() =>
      tool(caller.huskId, "start_thread", {
        projectId: p,
        turnId: crypto.randomUUID(),
        text: "go",
      }),
    ),
  );
  expect(results.filter((r) => r.thread).length).toBe(1);
  expect(results.filter((r) => r.error).map((r) => r.error.code)).toEqual([
    "turn-start-limit",
  ]);
  expect(
    await countRows(
      "SELECT count(*) AS n FROM threads WHERE parent_thread_id = $1",
      [s],
    ),
  ).toBe(1);
});

test("#371: two sends at the same time at a limit of 1 agent message get one refusal", async () => {
  const { bob, s, t, b, tool } = await fixture({
    agentLimits: { messagesPerTurn: 1 },
  });
  const caller = await runningTurn(bob, b);
  const results = await Promise.all(
    [s, t].map((threadId) =>
      tool(caller.huskId, "send_message", {
        threadId,
        turnId: crypto.randomUUID(),
        text: "go",
      }),
    ),
  );
  expect(results.filter((r) => r.turn).length).toBe(1);
  expect(results.filter((r) => r.error).map((r) => r.error.code)).toEqual([
    "turn-message-limit",
  ]);
});

test("#371: husk call rates: tools/call of one husk and of one sender, in any minute", async () => {
  const { bob, s, b, rpc, tool } = await fixture({
    agentLimits: { huskCallsPerMinute: 2, senderCallsPerMinute: 3 },
  });
  const one = await runningTurn(bob, b);
  const two = await runningTurn(bob, s);
  expect(two.huskId).not.toBe(one.huskId);
  const called = async (huskId: string) =>
    (await tool(huskId, "list_projects")).error?.code ?? "ok";

  expect(await called(one.huskId)).toBe("ok");
  // tools/list and initialize do not count.
  for (let i = 0; i < 3; i++) {
    expect(answerOf(await rpc(one.huskId, "tools/list")).result).toBeDefined();
  }
  expect(await called(one.huskId)).toBe("ok");
  const husk = await tool(one.huskId, "list_projects");
  expect(husk.error.code).toBe("husk-call-rate");
  expect(husk.error.message).toContain("(2 a minute)");
  // The other husk of the same sender: one more call, then the sender rate.
  expect(await called(two.huskId)).toBe("ok");
  const sender = await tool(two.huskId, "list_projects");
  expect(sender.error.code).toBe("sender-call-rate");
  expect(sender.error.message).toContain("(3 a minute)");
  // A refused call is a tool error inside a JSON-RPC answer.
  const raw = await rpc(two.huskId, "tools/call", {
    name: "list_projects",
    arguments: {},
  });
  expect(raw.ok).toBe(true);
  expect(answerOf(raw).result.isError).toBe(true);
  // A minute later, the calls are free again.
  h.advance(60_000);
  expect(await called(one.huskId)).toBe("ok");
  expect(await called(two.huskId)).toBe("ok");
});

test("#371: an agent-started thread with no husk is open while it has a queued turn", async () => {
  // A cap of 1: the child's turn waits for alice's running turn, with no husk.
  const { alice, p, s, tool } = await fixture({
    agentLimits: { openThreadsPerSender: 1 },
    lifecycle: { maxConcurrentTurns: 1 },
  });
  const caller = await runningTurn(alice, s);
  const start = () =>
    tool(caller.huskId, "start_thread", {
      projectId: p,
      turnId: crypto.randomUUID(),
      text: "go",
    });
  const child = await start();
  await until(async () =>
    (
      await alice.client.req("GET", `/api/threads/${child.thread.id}/turns`)
    ).body.turns.some((t: { waiting: string | null }) => t.waiting === "cap"),
  );
  expect(
    await countRows("SELECT count(*) AS n FROM husks WHERE thread_id = $1", [
      child.thread.id,
    ]),
  ).toBe(0);
  expect((await start()).error.code).toBe("open-thread-limit");
  // With its turn cancelled, it has no husk and no turn: not open.
  const cancelled = await alice.client.req(
    "POST",
    `/api/threads/${child.thread.id}/turns/${child.turn.id}/cancel`,
    {},
  );
  expect(cancelled.status).toBeLessThan(300);
  await ended(child.turn.id);
  expect((await start()).thread).toBeDefined();
});

test("#371: a start with parent S and a send into S by one sender at the same time do not deadlock", async () => {
  const { alice, p, s, t, tool } = await fixture({
    agentLimits: {
      startsPerTurn: 100,
      openThreadsPerSender: 100,
      messagesPerTurn: 100,
    },
  });
  // alice's turn in S starts children of S; her turn in T sends into S.
  const parent = await runningTurn(alice, s);
  const sender = await runningTurn(alice, t);
  for (let i = 0; i < 30; i++) {
    const [started, sent] = await Promise.all([
      tool(parent.huskId, "start_thread", {
        projectId: p,
        turnId: crypto.randomUUID(),
        text: "child",
      }),
      tool(sender.huskId, "send_message", {
        threadId: s,
        turnId: crypto.randomUUID(),
        text: "into S",
      }),
    ]);
    expect(started.error).toBeUndefined();
    expect(sent.error).toBeUndefined();
  }
}, 30_000);
