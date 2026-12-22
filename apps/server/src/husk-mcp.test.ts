import { afterEach, expect, test } from "bun:test";
import type {
  ClaudeCodeEvent,
  HuskMcpResult,
  JsonRpcCall,
  TurnStart,
} from "@holographic-donkey/protocol";
import { HuskMcpCalls } from "./husk-mcp.ts";
import { createLogger } from "./log.ts";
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

const REPO = "scratch-org/scratch-repo";
const BOB_REPO = "scratch-org/bobs-repo";
const SHARED_TITLE = 'Shared "one"\nline two';

/** A test tool that waits until the test releases it. */
let entered = false;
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
async function fixture() {
  entered = false;
  h = await startServer({ mcpTools: withBlockTool });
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
    host.agent.callMcp(huskId, "turn-1", {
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
  return { turnId, huskId: (await turnRow(turnId))?.husk_id as string };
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
  expect(await host.agent.callMcp(huskId, "turn-1", notification)).toEqual(
    NO_TURN,
  );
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
  const response = await host.agent.callMcp(huskId, "turn-1", {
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
    await host.agent.callMcp(huskId, "turn-1", {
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

  // A message from a person: source person, no header, no parent.
  expect(
    (await alice.client.req("GET", `/api/threads/${s}/turns`)).body.turns[0]
      .source,
  ).toBe("person");
  expect(starts.find((x) => x.turnId === caller.turnId)?.text).toBe("Go");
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
    turnId: "turn-1",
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
