import { afterEach, describe, expect, test } from "bun:test";
import type {
  ClaudeCodeEvent,
  FakeAgentRunnerOptions,
} from "@holographic-donkey/protocol";
import {
  Client as McpClient,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  readyTemplate,
  reauth,
  startServer,
  until,
  untilRunnerHas,
  WEB_ORIGIN,
} from "./test/harness.ts";

// The MCP send tools (#513, #545): start_thread, send_message, cancel_turn,
// and archive_thread allow only what the token's user can do in the web UI, and only with a
// send token. Each call that changes something writes one audit row.

let h: Harness;
afterEach(() => h?.close());

const REPO = "scratch-org/scratch-repo";
const OTHER_REPO = "scratch-org/other-repo";
const SEND_TOOLS = [
  "start_thread",
  "send_message",
  "cancel_turn",
  "archive_thread",
  "delete_husk",
  "retry_restore",
  "set_thread_visibility",
];

/** A token of the user, and an SDK client on /mcp with it. */
async function mcp(user: ActiveUser, scope: "read" | "send" = "send") {
  await reauth(h, user);
  const made = await user.client.req("POST", "/api/me/mcp-tokens", {
    name: `t-${scope}`,
    scope,
  });
  expect(made.status).toBe(201);
  const transport = new StreamableHTTPClientTransport(
    new URL(`${h.base}/mcp`),
    {
      requestInit: {
        headers: {
          host: new URL(WEB_ORIGIN).host,
          authorization: `Bearer ${made.body.value}`,
        },
      },
    },
  );
  const client = new McpClient(
    { name: "hd-test", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(transport);
  const call = async (
    name: string,
    args: Record<string, unknown>,
    // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
  ): Promise<any> => {
    const result = await client.callTool({ name, arguments: args });
    return result.isError
      ? { error: (result.structuredContent as { error: unknown }).error }
      : result.structuredContent;
  };
  return { client, call, tokenId: made.body.token.id as string };
}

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

/**
 * alice owns a project with a thread shared with bob. Both have an
 * Anthropic credential. A host with a fake runner serves the husks.
 */
async function fixture(runner: FakeAgentRunnerOptions = {}) {
  h = await startServer();
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  h.github.reach.set("alice-gh", [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
    {
      id: 9002,
      repo: OTHER_REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const connect = await alice.client.req("POST", "/api/github/connect", {});
  const state = new URL(connect.body.url).searchParams.get("state") as string;
  await alice.client.req(
    "GET",
    `/api/github/callback?code=alice-gh-oauthcode&state=${state}`,
  );
  for (const user of [alice, bob]) {
    await user.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: `sk-ant-api03-test-token-not-real-${user.id.slice(0, 4)}`,
    });
  }
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
  });
  const projectId = project.body.project.id as string;
  const made = await alice.client.req("POST", "/api/threads", {
    projectId,
    title: "Shared with bob",
  });
  const shared = made.body.thread.id as string;
  await alice.client.req("POST", `/api/threads/${shared}/members`, {
    username: "bob",
  });
  const host = await connectHost(h, "host-1", { runner });
  return { alice, bob, projectId, shared, host };
}

const turnsOf = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}/turns`)).body
    .turns as {
    id: string;
    status: string;
    senderUserId: string;
    waiting: string | null;
    model: string | null;
    effort: string | null;
  }[];

/** The audit rows of the MCP send tools, oldest first. */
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

/** Reads a turn's events with read_events until its turn.ended. */
async function readToEnd(
  call: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{
    events: { seq: number; event: { type: string; turnId?: string } }[];
    nextAfterSeq: number;
  }>,
  threadId: string,
  turnId: string,
  afterSeq = 0,
) {
  const events: { type: string; turnId?: string }[] = [];
  let next = afterSeq;
  await until(async () => {
    const read = await call("read_events", { threadId, afterSeq: next });
    events.push(...read.events.map((e) => e.event));
    next = read.nextAfterSeq;
    return events.some((e) => e.type === "turn.ended" && e.turnId === turnId);
  }, 10_000);
  return { events, next };
}

test("end to end: an SDK client starts a thread, reads it to turn.ended, sends a reply, and reads that turn to its end", async () => {
  const { alice, projectId } = await fixture({
    events: (start) => [assistant(`Reply to ${start.turnId}`)],
  });
  const { client, call, tokenId } = await mcp(alice);

  const firstId = crypto.randomUUID();
  const started = await call("start_thread", {
    projectId,
    title: "From MCP",
    text: "Hello",
    turnId: firstId,
  });
  expect(started.error).toBeUndefined();
  const threadId = started.thread.id as string;
  expect(started.thread.title).toBe("From MCP");
  // The link to the thread's page (#1135).
  const url = `${WEB_ORIGIN}/threads/${threadId}`;
  expect(started.thread.url).toBe(url);
  expect(started.thread.creatorUserId).toBe(alice.id);
  expect(started.thread.members.map((m: { id: string }) => m.id)).toEqual([
    alice.id,
  ]);
  expect(started.turn).toMatchObject({
    id: firstId,
    threadId,
    senderUserId: alice.id,
    text: "Hello",
    status: "queued",
  });
  // The web UI sees the same thread.
  const web = await alice.client.req("GET", `/api/threads/${threadId}`);
  expect(web.status).toBe(200);
  expect(web.body.thread.url).toBe(url);

  const first = await readToEnd(call, threadId, firstId);
  expect(first.events.map((e) => e.type)).toEqual([
    "turn.started",
    "turn.event",
    "turn.ended",
  ]);

  const replyId = crypto.randomUUID();
  const sent = await call("send_message", {
    threadId,
    text: "Thanks",
    turnId: replyId,
  });
  expect(sent.turn).toMatchObject({
    id: replyId,
    threadId,
    senderUserId: alice.id,
  });
  // The husk runs, so the pump can start the reply's turn before
  // send_message reads it back (#663).
  expect(["queued", "running"]).toContain(sent.turn.status);
  const second = await readToEnd(call, threadId, replyId, first.next);
  expect(second.events.map((e) => e.type)).toEqual([
    "turn.started",
    "turn.event",
    "turn.ended",
  ]);
  const ended = await call("get_thread", { threadId });
  expect(ended.thread.url).toBe(url);
  const listed = await call("list_threads", {});
  expect(
    listed.threads.find((t: { id: string }) => t.id === threadId)?.url,
  ).toBe(url);
  expect(
    ended.turns.map((t: { id: string; status: string }) => [t.id, t.status]),
  ).toEqual([[replyId, "completed"]]);

  // One row for each change, with IDs and no message text. No rows for reads.
  expect(await auditRows()).toEqual([
    {
      action: "mcp.thread-started",
      actor: alice.id,
      details: { tokenId, threadId, turnId: firstId },
    },
    {
      action: "mcp.message-sent",
      actor: alice.id,
      details: { tokenId, threadId, turnId: replyId },
    },
  ]);
  await client.close();
});

describe("start_thread", () => {
  test("calls with the same turnId, also at the same time, make one thread and one turn", async () => {
    const { alice, projectId } = await fixture({ autoComplete: false });
    const { call } = await mcp(alice);
    const before = await h.db.query("SELECT id FROM threads ORDER BY id");
    const turnId = crypto.randomUUID();
    const args = { projectId, text: "Once", turnId };
    const results = await Promise.all([
      call("start_thread", args),
      call("start_thread", args),
      call("start_thread", args),
    ]);
    const again = await call("start_thread", args);
    const ids = [...results, again].map((r) => [r.thread?.id, r.turn?.id]);
    const threadId = results[0].thread.id as string;
    expect(ids).toEqual(Array(4).fill([threadId, turnId]));
    expect(await h.db.query("SELECT id FROM threads ORDER BY id")).toHaveLength(
      before.length + 1,
    );
    expect(
      await h.db.query("SELECT 1 FROM thread_members WHERE thread_id = $1", [
        threadId,
      ]),
    ).toHaveLength(1);
    expect(await turnsOf(alice, threadId)).toHaveLength(1);
    expect((await auditRows()).map((r) => r.action)).toEqual([
      "mcp.thread-started",
    ]);
    // A send_message retry returns the same turn and writes no row.
    const replyId = crypto.randomUUID();
    const reply = { threadId, text: "Reply", turnId: replyId };
    const sent = [
      await call("send_message", reply),
      await call("send_message", reply),
    ];
    expect(sent.map((r) => r.turn?.id)).toEqual([replyId, replyId]);
    expect(await turnsOf(alice, threadId)).toHaveLength(2);
    expect((await auditRows()).map((r) => r.action)).toEqual([
      "mcp.thread-started",
      "mcp.message-sent",
    ]);
  });

  test("a turnId of another message gets conflict and makes nothing", async () => {
    const { alice, bob, projectId, shared } = await fixture({
      autoComplete: false,
    });
    const { call } = await mcp(alice);
    // bob's message, the first on alice's thread.
    const used = crypto.randomUUID();
    const asBob = await mcp(bob);
    await asBob.call("send_message", {
      threadId: shared,
      text: "A",
      turnId: used,
    });
    const before = await h.db.query("SELECT id FROM threads ORDER BY id");
    const got = await call("start_thread", {
      projectId,
      text: "B",
      turnId: used,
    });
    expect(got.error.code).toBe("conflict");
    expect(await h.db.query("SELECT id FROM threads ORDER BY id")).toEqual(
      before,
    );
    // A later message on the new thread does not make its turnId a start.
    const startId = crypto.randomUUID();
    const started = await call("start_thread", {
      projectId,
      text: "C",
      turnId: startId,
    });
    const laterId = crypto.randomUUID();
    await call("send_message", {
      threadId: started.thread.id,
      text: "D",
      turnId: laterId,
    });
    const later = await call("start_thread", {
      projectId,
      text: "D",
      turnId: laterId,
    });
    expect(later.error.code).toBe("conflict");

    // A turnId that started a thread in one project is not a start in another.
    const other = await alice.client.req("POST", "/api/projects", {
      repo: OTHER_REPO,
    });
    expect(other.status).toBe(201);
    const elsewhere = await call("start_thread", {
      projectId: other.body.project.id,
      text: "C",
      turnId: startId,
    });
    expect(elsewhere.error.code).toBe("conflict");

    // After a delete of the thread, a retry does not return it.
    const deleted = await alice.client.req(
      "DELETE",
      `/api/threads/${started.thread.id}`,
    );
    expect(deleted.status).toBe(204);
    const retry = await call("start_thread", {
      projectId,
      text: "C",
      turnId: startId,
    });
    expect(retry.error.code).toBe("conflict");
  });

  test("on another user's project, the same error as POST /api/threads", async () => {
    const { bob, projectId } = await fixture();
    const { call } = await mcp(bob);
    const web = await bob.client.req("POST", "/api/threads", { projectId });
    expect(web.status).toBe(404);
    const before = await h.db.query("SELECT id FROM threads ORDER BY id");
    const got = await call("start_thread", {
      projectId,
      text: "Hi",
      turnId: crypto.randomUUID(),
    });
    expect(got.error).toEqual(web.body.error);
    expect(await h.db.query("SELECT id FROM threads ORDER BY id")).toEqual(
      before,
    );
    expect(await auditRows()).toEqual([]);
  });

  test("without a model or an effort, the turn uses the user's defaults; without a credential, anthropic-credential-missing", async () => {
    const { alice, projectId } = await fixture({ autoComplete: false });
    await alice.client.req("PUT", "/api/me/default-model", {
      defaultModel: "haiku",
    });
    await alice.client.req("PUT", "/api/me/default-effort", {
      defaultEffort: "max",
    });
    const { call } = await mcp(alice);
    const plain = await call("start_thread", {
      projectId,
      text: "Defaults",
      turnId: crypto.randomUUID(),
    });
    expect([plain.turn.model, plain.turn.effort]).toEqual(["haiku", "max"]);
    const chosen = await call("send_message", {
      threadId: plain.thread.id,
      text: "Chosen",
      turnId: crypto.randomUUID(),
      model: "opus",
      effort: null,
    });
    expect([chosen.turn.model, chosen.turn.effort]).toEqual(["opus", null]);

    const removed = await alice.client.req(
      "DELETE",
      "/api/me/anthropic-credential",
    );
    expect(removed.status).toBeLessThan(300);
    const before = await h.db.query("SELECT id FROM turns ORDER BY id");
    const threads = await h.db.query("SELECT id FROM threads ORDER BY id");
    for (const [name, args] of [
      ["start_thread", { projectId }],
      ["send_message", { threadId: plain.thread.id }],
    ] as const) {
      const got = await call(name, {
        ...args,
        text: "No credential",
        turnId: crypto.randomUUID(),
      });
      expect(got.error.code).toBe("anthropic-credential-missing");
    }
    expect(await h.db.query("SELECT id FROM turns ORDER BY id")).toEqual(
      before,
    );
    expect(await h.db.query("SELECT id FROM threads ORDER BY id")).toEqual(
      threads,
    );
  });

  test("a user at the sender cap gets a queued turn that waits on cap", async () => {
    const { alice, projectId, shared } = await fixture({ autoComplete: false });
    await h.db.query(
      "UPDATE users SET max_concurrent_turns = 1 WHERE id = $1",
      [alice.id],
    );
    const { call } = await mcp(alice);
    const running = crypto.randomUUID();
    await call("send_message", {
      threadId: shared,
      text: "Long",
      turnId: running,
    });
    await until(
      async () => (await turnsOf(alice, shared))[0]?.status === "running",
    );
    const started = await call("start_thread", {
      projectId,
      text: "Waits",
      turnId: crypto.randomUUID(),
    });
    await until(
      async () =>
        (await turnsOf(alice, started.thread.id))[0]?.waiting === "cap",
    );
    const got = await call("get_thread", { threadId: started.thread.id });
    expect(
      got.turns.map((t: { status: string; waiting: string }) => [
        t.status,
        t.waiting,
      ]),
    ).toEqual([["queued", "cap"]]);
  });
});

describe("send_message", () => {
  test("a non-member gets not-found; on a shared thread the turn is the token user's and billed to that user", async () => {
    const { alice, bob, shared, host } = await fixture({ autoComplete: false });
    const carol = await activeUser(h, "carol");
    await carol.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: "sk-ant-api03-test-token-not-real-carol",
    });
    const asCarol = await mcp(carol);
    const missing = await asCarol.call("send_message", {
      threadId: shared,
      text: "Let me in",
      turnId: crypto.randomUUID(),
    });
    expect(missing.error.code).toBe("not-found");
    expect(await turnsOf(alice, shared)).toEqual([]);

    const { call } = await mcp(bob);
    const turnId = crypto.randomUUID();
    const sent = await call("send_message", {
      threadId: shared,
      text: "From bob",
      turnId,
    });
    expect(sent.turn.senderUserId).toBe(bob.id);
    await until(
      async () => (await turnsOf(bob, shared))[0]?.status === "running",
    );
    // One model call with the turn token, as Claude Code makes it.
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const reply = await host.agent.requestTurnToken(huskId as string);
    if (!reply.ok || reply.kind !== "turn") throw new Error("no token");
    const response = await fetch(`${h.huskBase}/model-proxy/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": reply.token, "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-test",
        stream: true,
        messages: [],
      }),
    });
    expect(response.status).toBe(200);
    await response.text();
    const usage = async (user: ActiveUser) =>
      (await user.client.req("GET", "/api/me/usage")).body.total.outputTokens;
    await until(async () => (await usage(bob)) > 0);
    expect(await usage(alice)).toBe(0);
  });
});

describe("cancel_turn", () => {
  test("cancels a queued turn at once and stops a running one; an ended turn gets turn-ended", async () => {
    const { alice, bob, shared, host } = await fixture({
      autoComplete: false,
    });
    const asAlice = await mcp(alice);
    const running = crypto.randomUUID();
    const queued = crypto.randomUUID();
    await asAlice.call("send_message", {
      threadId: shared,
      text: "1",
      turnId: running,
    });
    await until(
      async () => (await turnsOf(alice, shared))[0]?.status === "running",
    );
    await asAlice.call("send_message", {
      threadId: shared,
      text: "2",
      turnId: queued,
    });

    // Any member can cancel: bob cancels alice's turns.
    const asBob = await mcp(bob);
    const now = await asBob.call("cancel_turn", {
      threadId: shared,
      turnId: queued,
    });
    expect([now.turn.id, now.turn.status]).toEqual([queued, "cancelled"]);
    // Its turn.ended is stored when the cancel answers.
    const events = (
      await alice.client.req(
        "GET",
        `/api/threads/${shared}/events?afterSeq=0&limit=1000`,
      )
    ).body.events as { event: { type: string; turnId: string } }[];
    expect(
      events.filter(
        (e) => e.event.type === "turn.ended" && e.event.turnId === queued,
      ),
    ).toMatchObject([{ event: { outcome: { status: "cancelled" } } }]);
    // The runner holds each turn.stop, so the turn still runs at the
    // repeat cancel. Only the first cancel writes a row.
    const [huskId] = [...host.agent.husks.keys()] as string[];
    // The runner must have the turn, or it ignores the turn.stop (#895).
    await untilRunnerHas(host, huskId as string, running);
    const runner = host.runnerFor(huskId as string) as unknown as {
      receive: (message: { type: string }) => void;
    };
    const receive = runner.receive.bind(runner);
    const held: { type: string }[] = [];
    runner.receive = (message) =>
      message.type === "turn.stop" ? held.push(message) : receive(message);
    for (let i = 0; i < 2; i++) {
      const stop = await asBob.call("cancel_turn", {
        threadId: shared,
        turnId: running,
      });
      expect([stop.turn?.id, stop.turn?.status]).toEqual([running, "running"]);
    }
    await until(() => held.length === 2);
    receive(held[0] as { type: string });
    await until(async () =>
      (await turnsOf(alice, shared)).every((t) => t.status === "cancelled"),
    );
    for (const turnId of [queued, running]) {
      const ended = await asBob.call("cancel_turn", {
        threadId: shared,
        turnId,
      });
      expect(ended.error.code).toBe("turn-ended");
    }

    // A non-member gets not-found, the same as for a missing turn.
    const carol = await mcp(await activeUser(h, "carol"));
    const hidden = await carol.call("cancel_turn", {
      threadId: shared,
      turnId: running,
    });
    expect(hidden.error.code).toBe("not-found");

    expect(
      (await auditRows()).filter((r) => r.action === "mcp.turn-cancelled"),
    ).toEqual(
      [queued, running].map((turnId) => ({
        action: "mcp.turn-cancelled",
        actor: bob.id,
        details: { tokenId: asBob.tokenId, threadId: shared, turnId },
      })),
    );
  });
});

describe("archive_thread", () => {
  test("a thread with a running turn gets turn-active; then any member archives it for all members and its husk pauses", async () => {
    const { alice, bob, shared, host } = await fixture({
      autoComplete: false,
    });
    const asAlice = await mcp(alice);
    const turnId = crypto.randomUUID();
    await asAlice.call("send_message", { threadId: shared, text: "1", turnId });
    await until(
      async () => (await turnsOf(alice, shared))[0]?.status === "running",
    );
    const asBob = await mcp(bob);
    const busy = await asBob.call("archive_thread", { threadId: shared });
    expect(busy.error.code).toBe("turn-active");
    const view = async () =>
      (await asAlice.call("get_thread", { threadId: shared })).thread;
    expect((await view()).archivedAt).toBeNull();

    // A non-member gets not-found.
    const carol = await mcp(await activeUser(h, "carol"));
    const hidden = await carol.call("archive_thread", { threadId: shared });
    expect(hidden.error.code).toBe("not-found");

    const [huskId] = [...host.agent.husks.keys()] as string[];
    const runner = host.runnerFor(huskId as string);
    await until(() => runner.running.has(turnId));
    runner.finishTurns();
    await until(
      async () => (await turnsOf(alice, shared))[0]?.status === "completed",
    );
    const archived = await asBob.call("archive_thread", { threadId: shared });
    expect(archived.thread.archivedAt).toBeString();
    expect((await view()).archivedAt).toBe(archived.thread.archivedAt);
    await until(async () => (await view()).husk?.state === "paused");
    // A repeat keeps the first archive time and writes no second row.
    const again = await asBob.call("archive_thread", { threadId: shared });
    expect(again.thread.archivedAt).toBe(archived.thread.archivedAt);

    expect(
      (await auditRows()).filter((r) => r.action === "mcp.thread-archived"),
    ).toEqual([
      {
        action: "mcp.thread-archived",
        actor: bob.id,
        details: { tokenId: asBob.tokenId, threadId: shared },
      },
    ]);
  });
});

describe("delete_husk", () => {
  test("only the creator deletes the husk, not while a turn runs; the thread and the backup stay, and the result matches the route", async () => {
    const { alice, bob, shared, host } = await fixture({
      autoComplete: false,
    });
    const asAlice = await mcp(alice);
    const turnId = crypto.randomUUID();
    await asAlice.call("send_message", { threadId: shared, text: "1", turnId });
    await until(
      async () => (await turnsOf(alice, shared))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const busy = await asAlice.call("delete_husk", { threadId: shared });
    expect(busy.error.code).toBe("turn-active");
    expect(host.agent.husks.get(huskId as string)).toBe("running");

    const runner = host.runnerFor(huskId as string);
    await until(() => runner.running.has(turnId));
    runner.finishTurns();
    await until(
      async () => (await turnsOf(alice, shared))[0]?.status === "completed",
    );

    // A member who is not the creator gets forbidden, a non-member not-found.
    const asBob = await mcp(bob);
    const forbidden = await asBob.call("delete_husk", { threadId: shared });
    expect(forbidden.error.code).toBe("forbidden");
    const carol = await mcp(await activeUser(h, "carol"));
    const hidden = await carol.call("delete_husk", { threadId: shared });
    expect(hidden.error.code).toBe("not-found");
    expect(host.agent.husks.get(huskId as string)).toBe("running");

    // The delete runs in the background (#780): get_thread shows the end.
    // A held lock keeps it running, so a second call comes during it: it
    // gets started: true too, and writes no second audit row.
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = (
      h.app.services.turns as unknown as {
        withThread(threadId: string, fn: () => Promise<void>): Promise<void>;
      }
    ).withThread(shared, () => released);
    const deleted = await asAlice.call("delete_husk", { threadId: shared });
    expect(deleted).toEqual({ started: true });
    const during = await asAlice.call("delete_husk", { threadId: shared });
    expect(during).toEqual({ started: true });
    expect(
      (await asAlice.call("get_thread", { threadId: shared })).thread.husk
        .state,
    ).toBe("deleting");
    release();
    await held;
    await h.app.services.turns.idle();
    expect(host.agent.husks.get(huskId as string)).toBe("deleted");
    expect(host.agent.backups.has(huskId as string)).toBe(true);
    const view = (await asAlice.call("get_thread", { threadId: shared }))
      .thread;
    expect(view.husk.state).toBe("deleted");
    expect(view.members).toHaveLength(2);
    // Nothing more to delete: success, started false, and no second row.
    const again = await asAlice.call("delete_husk", { threadId: shared });
    expect(again).toEqual({ started: false });

    expect(
      (await auditRows()).filter((r) => r.action === "mcp.husk-deleted"),
    ).toEqual([
      {
        action: "mcp.husk-deleted",
        actor: alice.id,
        details: { tokenId: asAlice.tokenId, threadId: shared },
      },
    ]);
  });
});

test("a read token does not see or call the send tools, and the calls change nothing", async () => {
  const { alice, projectId, shared } = await fixture({ autoComplete: false });
  // A ready template: the spawn needs no build, so the pump that the send
  // kicks starts the turn, and idle() waits for all of it (#607).
  await readyTemplate(h, projectId, "host-1");
  const send = await mcp(alice);
  const queued = crypto.randomUUID();
  await send.call("send_message", {
    threadId: shared,
    text: "1",
    turnId: queued,
  });
  const { client, call } = await mcp(alice, "read");
  const listed = (await client.listTools()).tools.map((t) => t.name);
  for (const name of SEND_TOOLS) expect(listed).not.toContain(name);
  const sendListed = (await send.client.listTools()).tools;
  for (const name of SEND_TOOLS) {
    expect(sendListed.find((t) => t.name === name)?.description).toContain(
      name === "cancel_turn"
        ? "get_thread or read_events"
        : name === "archive_thread" || name === "delete_husk"
          ? "turn-active"
          : name === "retry_restore"
            ? "not-blocked"
            : name === "set_thread_visibility"
              ? "Only the thread's creator can do this"
              : "make a new UUID for each message",
    );
  }

  // The send above kicks the turn pump, which starts the queued turn. Wait for
  // it, so the snapshots differ only if a forbidden call changed something.
  await h.app.services.turns.idle();
  const threads = await h.db.query("SELECT id FROM threads ORDER BY id");
  const turns = await h.db.query("SELECT id, status FROM turns ORDER BY id");
  expect(turns).toEqual([{ id: queued, status: "running" }]);
  for (const [name, args] of [
    ["start_thread", { projectId, text: "x", turnId: crypto.randomUUID() }],
    [
      "send_message",
      { threadId: shared, text: "x", turnId: crypto.randomUUID() },
    ],
    ["cancel_turn", { threadId: shared, turnId: queued }],
    ["archive_thread", { threadId: shared }],
    ["delete_husk", { threadId: shared }],
    ["retry_restore", { threadId: shared }],
    ["set_thread_visibility", { threadId: shared, visibility: "public-read" }],
  ] as const) {
    const got = await call(name, args);
    expect(got.error.code).toBe("forbidden");
  }
  expect(await h.db.query("SELECT id FROM threads ORDER BY id")).toEqual(
    threads,
  );
  expect(await h.db.query("SELECT id, status FROM turns ORDER BY id")).toEqual(
    turns,
  );
  expect(
    await h.db.query("SELECT id FROM threads WHERE archived_at IS NOT NULL"),
  ).toEqual([]);
  expect((await auditRows()).map((r) => r.action)).toEqual([
    "mcp.message-sent",
  ]);
});
