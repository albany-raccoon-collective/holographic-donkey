import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type ClaudeCodeEvent,
  ThreadSchema,
  type ThreadVisibility,
} from "@holographic-donkey/protocol";
import type { StreamMessage } from "./events.ts";
import { mcpTools } from "./mcp-tools.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  reauth,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";

// Thread visibility (#718, #744): private (members only), public-read (each
// user reads), and public-read-write (each user does what a member does, and
// a sender becomes a member). Only the creator changes it.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";

/**
 * alice (an admin) owns a project and a thread shared with bob, with one
 * completed turn in a husk on host-1. carol and dave are not members.
 */
async function fixture() {
  const alice = await activeUser(h, "alice", { admin: true });
  const bob = await activeUser(h, "bob");
  const carol = await activeUser(h, "carol");
  const dave = await activeUser(h, "dave");
  h.github.reach.set("alice-gh", [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await alice.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state") as string;
  await alice.client.req(
    "GET",
    `/api/github/callback?code=alice-gh-oauthcode&state=${state}`,
  );
  for (const user of [alice, bob, carol, dave]) {
    const saved = await user.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: "sk-ant-api03-test-token-not-real",
    });
    expect(saved.status).toBe(200);
  }
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
  });
  expect(project.status).toBe(201);
  const projectId = project.body.project.id as string;
  const created = await alice.client.req("POST", "/api/threads", {
    projectId,
    title: "Shared work",
  });
  const threadId = created.body.thread.id as string;
  const shared = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/members`,
    { username: "bob" },
  );
  expect(shared.status).toBe(201);
  const host = await connectHost(h, "host-1", {
    runner: {
      events: () => [
        {
          type: "system",
          subtype: "init",
          session_id: "session-abc",
          model: "claude",
        } satisfies ClaudeCodeEvent,
      ],
    },
    host: {
      capacity: () => ({
        cpus: { total: 64, free: 64 },
        memoryMiB: { total: 65_536, free: 65_536 },
        diskGiB: { total: 1000, free: 1000 },
        gpus: [],
      }),
    },
  });
  const turnId = crypto.randomUUID();
  await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId,
    text: "Do the work",
  });
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "completed",
  );
  return { alice, bob, carol, dave, projectId, threadId, turnId, host };
}

const lastTurn = async (user: ActiveUser, threadId: string) =>
  (
    await user.client.req("GET", `/api/threads/${threadId}/turns`)
  ).body.turns?.at(-1);

const listIds = async (user: ActiveUser, query = "") =>
  (
    (await user.client.req("GET", `/api/threads${query}`)).body.threads as {
      id: string;
    }[]
  ).map((t) => t.id);

/** The creator sets the visibility; the session has a recent reauth. */
async function setVisibility(
  user: ActiveUser,
  threadId: string,
  visibility: ThreadVisibility,
) {
  return user.client.req("PATCH", `/api/threads/${threadId}/visibility`, {
    visibility,
  });
}

const membersOf = async (threadId: string) =>
  (
    await h.db.query<{ user_id: string }>(
      "SELECT user_id FROM thread_members WHERE thread_id = $1",
      [threadId],
    )
  )
    .map((m) => m.user_id)
    .sort();

async function mcpToken(user: ActiveUser, scope: "read" | "send" = "send") {
  await reauth(h, user);
  const reply = await user.client.req("POST", "/api/me/mcp-tokens", {
    name: `t-${crypto.randomUUID().slice(0, 8)}`,
    scope,
  });
  expect(reply.status).toBe(201);
  return reply.body.value as string;
}

/** Calls a tool on /mcp, and returns its result. */
async function call(
  value: string,
  name: string,
  args: Record<string, unknown> = {},
  // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
): Promise<{ isError?: boolean; structuredContent: any }> {
  const res = await fetch(`${h.base}/mcp`, {
    method: "POST",
    headers: {
      host: new URL(WEB_ORIGIN).host,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      authorization: `Bearer ${value}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const json = JSON.parse(
    text.startsWith("{") ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? ""),
  );
  return json.result;
}

/** A socket to the thread stream or the terminal: open, or its HTTP refusal. */
async function socketOutcome(
  user: ActiveUser,
  path: string,
): Promise<"open" | number> {
  const headers = {
    origin: WEB_ORIGIN,
    cookie: `__Host-hd_session=${user.client.session}`,
  };
  // A refusal comes before the upgrade, as a normal HTTP response.
  const refused = await fetch(`${h.base}${path}`, { headers });
  if ([403, 404, 409].includes(refused.status)) return refused.status;
  const ws = new WebSocket(`${h.base.replace("http", "ws")}${path}`, {
    headers,
  } as never);
  const outcome = await new Promise<"open" | number>((resolve) => {
    ws.onopen = () => resolve("open");
    ws.onerror = () => resolve(-1);
  });
  ws.close();
  return outcome;
}

const READS = [
  "",
  "/turns",
  "/events",
  "/events?afterSeq=x",
  "/portals",
  "/github-subscriptions",
  "/services",
];

/** Each write route of a thread, with a body. */
function writes(threadId: string, turnId: string, otherUserId: string) {
  const t = `/api/threads/${threadId}`;
  const list: [string, string, unknown?][] = [
    ["POST", `${t}/messages`, { turnId: crypto.randomUUID(), text: "Hi" }],
    ["POST", `${t}/turns/${turnId}/cancel`, {}],
    ["POST", `${t}/turns/${turnId}/send-now`, { runningTurnId: null }],
    ["POST", `${t}/start-fresh`, {}],
    ["POST", `${t}/retry-restore`, {}],
    ["PATCH", t, { title: "New title" }],
    ["PATCH", `${t}/visibility`, { visibility: "private" }],
    ["DELETE", t],
    ["POST", `${t}/undelete`, {}],
    ["POST", `${t}/archive`, {}],
    ["POST", `${t}/unarchive`, {}],
    ["POST", `${t}/members`, { username: "dave" }],
    ["DELETE", `${t}/members/${otherUserId}`],
    ["POST", `${t}/delete-husk`, {}],
    ["POST", `${t}/portals`, { port: 3000 }],
    ["DELETE", `${t}/portals/3000`],
    [
      "POST",
      `${t}/github-subscriptions`,
      { kinds: ["ci.completed"], filter: { type: "repo" } },
    ],
    ["DELETE", `${t}/github-subscriptions/${crypto.randomUUID()}`],
  ];
  return list;
}

/** Each MCP tool that names a thread, with its arguments. */
function tools(threadId: string, turnId: string) {
  const list: [string, Record<string, unknown>][] = [
    ["get_thread", { threadId }],
    ["read_events", { threadId }],
    ["list_portals", { threadId }],
    ["list_github_subscriptions", { threadId }],
    ["send_message", { threadId, turnId: crypto.randomUUID(), text: "Hi" }],
    ["cancel_turn", { threadId, turnId }],
    ["archive_thread", { threadId }],
    ["delete_husk", { threadId }],
    ["retry_restore", { threadId }],
    [
      "subscribe_github",
      { threadId, kinds: ["ci.completed"], filter: { type: "repo" } },
    ],
    ["unsubscribe_github", { threadId, subscriptionId: crypto.randomUUID() }],
    ["set_thread_visibility", { threadId, visibility: "public-read" }],
  ];
  return list;
}

const READ_TOOLS = [
  "get_thread",
  "read_events",
  "list_portals",
  "list_github_subscriptions",
];

describe("the visibility column and the install default", () => {
  test("a thread starts private, takes the default at creation, and keeps it when the default changes", async () => {
    const { alice, bob, projectId, threadId } = await fixture();
    const got = await alice.client.req("GET", `/api/threads/${threadId}`);
    expect(ThreadSchema.parse(got.body.thread).visibility).toBe("private");
    expect(got.body.thread.member).toBe(true);

    const read = await alice.client.req("GET", "/api/admin/thread-visibility");
    expect(read.status).toBe(200);
    expect(read.body).toEqual({ defaultVisibility: "private" });
    // Admin only, with reauth, and one of the three levels.
    expect(
      (await bob.client.req("GET", "/api/admin/thread-visibility")).status,
    ).toBe(403);
    const bobPut = await bob.client.req("PUT", "/api/admin/thread-visibility", {
      defaultVisibility: "public-read",
    });
    expect(bobPut.status).toBe(403);
    const bad = await alice.client.req("PUT", "/api/admin/thread-visibility", {
      defaultVisibility: "public",
    });
    expect(bad.status).toBe(400);

    const put = await alice.client.req("PUT", "/api/admin/thread-visibility", {
      defaultVisibility: "public-read",
    });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ defaultVisibility: "public-read" });
    const audit = await h.db.query(
      "SELECT actor_user_id, details FROM audit_log WHERE action = 'settings.thread-visibility-changed'",
    );
    expect(audit).toEqual([
      {
        actor_user_id: alice.id,
        details: { from: "private", to: "public-read" },
      },
    ]);
    expect(
      (await alice.client.req("GET", "/api/admin/thread-visibility")).body,
    ).toEqual({ defaultVisibility: "public-read" });

    const made = await alice.client.req("POST", "/api/threads", { projectId });
    expect(made.body.thread.visibility).toBe("public-read");
    // The existing thread keeps its visibility.
    expect(
      (await alice.client.req("GET", `/api/threads/${threadId}`)).body.thread
        .visibility,
    ).toBe("private");

    // A thread that start_thread makes takes the default too.
    await alice.client.req("PUT", "/api/admin/thread-visibility", {
      defaultVisibility: "public-read-write",
    });
    const started = await call(await mcpToken(alice), "start_thread", {
      projectId,
      turnId: crypto.randomUUID(),
      text: "Go",
    });
    expect(started.structuredContent.thread.visibility).toBe(
      "public-read-write",
    );

    // Without a recent reauth, the admin gets reauth-required.
    h.advance(11 * 60_000);
    const stale = await alice.client.req(
      "PUT",
      "/api/admin/thread-visibility",
      {
        defaultVisibility: "private",
      },
    );
    expect(stale.body.error.code).toBe("reauth-required");
    const staleGet = await alice.client.req(
      "GET",
      "/api/admin/thread-visibility",
    );
    expect(staleGet.body.error.code).toBe("reauth-required");
  });
});

describe("PATCH /api/threads/:id/visibility", () => {
  test("only the creator changes it, with reauth, and it is audited", async () => {
    const { alice, bob, carol, threadId } = await fixture();
    const hidden = await setVisibility(carol, threadId, "public-read");
    expect([hidden.status, hidden.body.error.code]).toEqual([404, "not-found"]);
    const notCreator = await setVisibility(bob, threadId, "public-read");
    expect([notCreator.status, notCreator.body.error.code]).toEqual([
      403,
      "forbidden",
    ]);
    const bad = await alice.client.req(
      "PATCH",
      `/api/threads/${threadId}/visibility`,
      { visibility: "public" },
    );
    expect(bad.status).toBe(400);

    const set = await setVisibility(alice, threadId, "public-read");
    expect(set.status).toBe(200);
    expect(ThreadSchema.parse(set.body.thread).visibility).toBe("public-read");
    expect(set.body.thread.member).toBe(true);
    const audit = await h.db.query(
      "SELECT actor_user_id, details FROM audit_log WHERE action = 'thread.visibility-changed'",
    );
    expect(audit).toEqual([
      {
        actor_user_id: alice.id,
        details: { threadId, from: "private", to: "public-read" },
      },
    ]);
    // A non-creator of a public-read thread gets 403 too.
    const reader = await setVisibility(carol, threadId, "private");
    expect([reader.status, reader.body.error.code]).toEqual([403, "forbidden"]);
    await setVisibility(alice, threadId, "public-read-write");
    const writer = await setVisibility(carol, threadId, "private");
    expect([writer.status, writer.body.error.code]).toEqual([403, "forbidden"]);

    h.advance(11 * 60_000);
    const stale = await setVisibility(alice, threadId, "private");
    expect(stale.body.error.code).toBe("reauth-required");
    expect(
      (await alice.client.req("GET", `/api/threads/${threadId}`)).body.thread
        .visibility,
    ).toBe("public-read-write");
  });

  test("a deleted thread gets thread-deleted, and a subthread conflict; the owner's change applies to its subthreads", async () => {
    const { alice, carol, projectId, threadId } = await fixture();
    const subthreadId = crypto.randomUUID();
    await h.db.query(
      `INSERT INTO threads (id, project_id, creator_user_id, title, created_at, updated_at, parent_thread_id, depth, husk_thread_id)
       VALUES ($1, $2, $3, 'Sub', now(), now(), $4, 1, $4)`,
      [subthreadId, projectId, alice.id, threadId],
    );
    await h.db.query(
      "INSERT INTO thread_members (thread_id, user_id) VALUES ($1, $2)",
      [subthreadId, alice.id],
    );
    const sub = await setVisibility(alice, subthreadId, "public-read");
    expect([sub.status, sub.body.error.code]).toEqual([409, "conflict"]);
    expect(
      (await carol.client.req("GET", `/api/threads/${subthreadId}`)).status,
    ).toBe(404);

    expect((await setVisibility(alice, threadId, "public-read")).status).toBe(
      200,
    );
    const read = await carol.client.req("GET", `/api/threads/${subthreadId}`);
    expect(read.status).toBe(200);
    expect(read.body.thread.visibility).toBe("public-read");
    expect(read.body.thread.member).toBe(false);
    // A subthread is never more public than its owner, also if its own
    // column says so.
    await h.db.query(
      "UPDATE threads SET visibility = 'public-read-write' WHERE id = $1",
      [subthreadId],
    );
    const send = await carol.client.req(
      "POST",
      `/api/threads/${subthreadId}/messages`,
      { turnId: crypto.randomUUID(), text: "Hi" },
    );
    expect([send.status, send.body.error.code]).toEqual([403, "forbidden"]);
    await setVisibility(alice, threadId, "private");
    expect(
      (await carol.client.req("GET", `/api/threads/${subthreadId}`)).status,
    ).toBe(404);

    await h.db.query("DELETE FROM threads WHERE id = $1", [subthreadId]);
    expect(
      (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
    ).toBe(204);
    const deleted = await setVisibility(alice, threadId, "public-read");
    expect([deleted.status, deleted.body.error.code]).toEqual([
      409,
      "thread-deleted",
    ]);
  });
});

describe("a private thread", () => {
  test("is 404 for a non-member on every route, the stream, the terminal, and each MCP tool", async () => {
    const { bob, carol, threadId, turnId } = await fixture();
    const missing = await carol.client.req("GET", "/api/threads/no-such");
    for (const path of READS) {
      const reply = await carol.client.req(
        "GET",
        `/api/threads/${threadId}${path}`,
      );
      expect([path, reply.status, reply.body]).toEqual([
        path,
        404,
        missing.body,
      ]);
    }
    for (const [method, path, input] of writes(threadId, turnId, bob.id)) {
      const reply = await carol.client.req(method, path, input);
      expect([method, path, reply.status, reply.body.error?.code]).toEqual([
        method,
        path,
        404,
        "not-found",
      ]);
    }
    expect(await socketOutcome(carol, `/api/threads/${threadId}/stream`)).toBe(
      404,
    );
    expect(
      await socketOutcome(
        carol,
        `/api/threads/${threadId}/terminal?cols=80&rows=24`,
      ),
    ).toBe(404);
    const value = await mcpToken(carol);
    for (const [name, args] of tools(threadId, turnId)) {
      const refused = await call(value, name, args);
      expect([name, refused.structuredContent?.error?.code]).toEqual([
        name,
        "not-found",
      ]);
    }
    expect(await listIds(carol, "?public=true")).toEqual([]);
    expect(await membersOf(threadId)).not.toContain(carol.id);
  });
});

describe("a public-read thread", () => {
  test("each user reads it with member false, and every write gets 403 forbidden", async () => {
    const { alice, bob, carol, threadId, turnId } = await fixture();
    expect((await setVisibility(alice, threadId, "public-read")).status).toBe(
      200,
    );
    const got = await carol.client.req("GET", `/api/threads/${threadId}`);
    expect(got.status).toBe(200);
    const thread = ThreadSchema.parse(got.body.thread);
    expect([thread.visibility, thread.member]).toEqual(["public-read", false]);
    expect(
      (await bob.client.req("GET", `/api/threads/${threadId}`)).body.thread
        .member,
    ).toBe(true);
    for (const path of READS.filter((p) => !p.includes("afterSeq=x"))) {
      const reply = await carol.client.req(
        "GET",
        `/api/threads/${threadId}${path}`,
      );
      expect([path, reply.status]).toEqual([path, 200]);
    }
    const events = await carol.client.req(
      "GET",
      `/api/threads/${threadId}/events`,
    );
    expect(events.body.events.length).toBeGreaterThan(0);
    const turns = await carol.client.req(
      "GET",
      `/api/threads/${threadId}/turns`,
    );
    expect(turns.body.turns.map((t: { id: string }) => t.id)).toEqual([turnId]);
    // A non-member has no "seen" mark: the call does nothing.
    expect(
      (await carol.client.req("POST", `/api/threads/${threadId}/seen`, {}))
        .status,
    ).toBe(204);
    expect(await socketOutcome(carol, `/api/threads/${threadId}/stream`)).toBe(
      "open",
    );

    for (const [method, path, input] of writes(threadId, turnId, bob.id)) {
      const reply = await carol.client.req(method, path, input);
      expect([method, path, reply.status, reply.body.error?.code]).toEqual([
        method,
        path,
        403,
        "forbidden",
      ]);
    }
    expect(
      await socketOutcome(
        carol,
        `/api/threads/${threadId}/terminal?cols=80&rows=24`,
      ),
    ).toBe(403);

    const value = await mcpToken(carol);
    for (const [name, args] of tools(threadId, turnId)) {
      const reply = await call(value, name, args);
      if (READ_TOOLS.includes(name)) {
        expect([name, reply.isError ?? false]).toEqual([name, false]);
      } else {
        expect([name, reply.structuredContent?.error?.code]).toEqual([
          name,
          "forbidden",
        ]);
      }
    }
    const mcpGot = await call(value, "get_thread", { threadId });
    expect(mcpGot.structuredContent.thread.member).toBe(false);
    const mcpEvents = await call(value, "read_events", { threadId });
    expect(mcpEvents.structuredContent.events.length).toBeGreaterThan(0);

    // Nothing changed.
    expect(await membersOf(threadId)).toEqual([alice.id, bob.id].sort());
    const [row] = await h.db.query(
      "SELECT title, archived_at, deleted_at FROM threads WHERE id = $1",
      [threadId],
    );
    expect(row).toEqual({
      title: "Shared work",
      archived_at: null,
      deleted_at: null,
    });
    expect(
      await h.db.query("SELECT 1 FROM turns WHERE thread_id = $1", [threadId]),
    ).toHaveLength(1);
  });
});

describe("a public-read-write thread", () => {
  test("a user who sends becomes a member, and the creator's actions stay with the creator", async () => {
    const { alice, bob, carol, dave, threadId, turnId } = await fixture();
    expect(
      (await setVisibility(alice, threadId, "public-read-write")).status,
    ).toBe(200);
    // The creator's actions: 403 for a user who is not the creator.
    const t = `/api/threads/${threadId}`;
    const creatorOnly: [string, string, unknown?][] = [
      ["PATCH", t, { title: "New title" }],
      ["PATCH", `${t}/visibility`, { visibility: "private" }],
      ["DELETE", t],
      ["POST", `${t}/undelete`, {}],
      ["POST", `${t}/members`, { username: "dave" }],
      ["DELETE", `${t}/members/${bob.id}`],
      ["POST", `${t}/delete-husk`, {}],
    ];
    for (const [method, path, input] of creatorOnly) {
      const reply = await carol.client.req(method, path, input);
      expect([method, path, reply.status, reply.body.error?.code]).toEqual([
        method,
        path,
        403,
        "forbidden",
      ]);
    }
    // The other writes work for a non-member, who stays a non-member.
    const port = await carol.client.req("POST", `${t}/portals`, {
      port: 3000,
    });
    expect(port.status).toBe(201);
    expect((await carol.client.req("DELETE", `${t}/portals/3000`)).status).toBe(
      204,
    );
    expect((await carol.client.req("POST", `${t}/archive`, {})).status).toBe(
      200,
    );
    expect((await carol.client.req("POST", `${t}/unarchive`, {})).status).toBe(
      200,
    );
    const cancel = await carol.client.req(
      "POST",
      `${t}/turns/${turnId}/cancel`,
      {},
    );
    expect(cancel.body.error?.code).toBe("turn-ended");
    expect(await socketOutcome(carol, `${t}/terminal?cols=80&rows=24`)).toBe(
      "open",
    );
    expect(await membersOf(threadId)).toEqual([alice.id, bob.id].sort());
    const before = await carol.client.req("GET", t);
    expect(before.body.thread.member).toBe(false);

    // A message makes the sender a member, and the turn is the sender's.
    const sent = await carol.client.req("POST", `${t}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Carol here",
    });
    expect(sent.status).toBe(202);
    expect(sent.body.turn.senderUserId ?? sent.body.turn.sender?.id).toBe(
      carol.id,
    );
    expect(await membersOf(threadId)).toContain(carol.id);
    const after = await carol.client.req("GET", t);
    expect(after.body.thread.member).toBe(true);
    expect(await listIds(carol)).toContain(threadId);
    await until(
      async () => (await lastTurn(alice, threadId))?.status === "completed",
    );

    // send_message makes its sender a member too.
    const value = await mcpToken(dave);
    const viaTool = await call(value, "send_message", {
      threadId,
      turnId: crypto.randomUUID(),
      text: "Dave here",
    });
    expect(viaTool.isError).toBeFalsy();
    expect(await membersOf(threadId)).toContain(dave.id);

    // A member stays a member when the thread goes private.
    await setVisibility(alice, threadId, "private");
    expect((await carol.client.req("GET", t)).status).toBe(200);
  });

  test("a subscription to GitHub events makes the subscriber a member", async () => {
    const { alice, carol, threadId } = await fixture();
    await setVisibility(alice, threadId, "public-read-write");
    const reply = await carol.client.req(
      "POST",
      `/api/threads/${threadId}/github-subscriptions`,
      { kinds: ["ci.completed"], filter: { type: "repo" } },
    );
    expect(reply.status).toBe(201);
    expect(await membersOf(threadId)).toContain(carol.id);
  });

  test("a change back to public-read refuses the next message of a non-member", async () => {
    const { alice, carol, threadId } = await fixture();
    await setVisibility(alice, threadId, "public-read-write");
    await setVisibility(alice, threadId, "public-read");
    const reply = await carol.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      { turnId: crypto.randomUUID(), text: "Hi" },
    );
    expect([reply.status, reply.body.error.code]).toEqual([403, "forbidden"]);
    expect(await membersOf(threadId)).not.toContain(carol.id);
  });
});

describe("a join that races a visibility change", () => {
  // PGlite has one connection, so no second transaction can hold the thread
  // row while the writes wait. The server-postgres check runs this test.
  test.skipIf(!process.env.HD_TEST_DATABASE_URL)(
    "a message and a subscription that wait for the change's row lock see public-read, on Postgres",
    async () => {
      const { alice, carol, threadId } = await fixture();
      await setVisibility(alice, threadId, "public-read-write");
      // A change to public-read that holds the thread row, not yet
      // committed. The checks before the lock still see public-read-write.
      let commit = () => {};
      const committed = new Promise<void>((resolve) => {
        commit = resolve;
      });
      let holding = () => {};
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      const changer = h.db.transaction(async (tx) => {
        await tx.query("SELECT 1 FROM threads WHERE id = $1 FOR UPDATE", [
          threadId,
        ]);
        await tx.query(
          "UPDATE threads SET visibility = 'public-read' WHERE id = $1",
          [threadId],
        );
        holding();
        await committed;
      });
      await held;
      const t = `/api/threads/${threadId}`;
      const writes = [
        carol.client.req("POST", `${t}/messages`, {
          turnId: crypto.randomUUID(),
          text: "Late",
        }),
        carol.client.req("POST", `${t}/github-subscriptions`, {
          kinds: ["ci.completed"],
          filter: { type: "repo" },
        }),
      ];
      await until(
        async () =>
          (
            await h.db.query(
              `SELECT 1 FROM pg_stat_activity
               WHERE application_name = current_setting('application_name')
                 AND wait_event_type = 'Lock'
                 AND query LIKE 'SELECT %deleted_at FROM threads WHERE id = $1 FOR UPDATE'`,
            )
          ).length === writes.length,
      );
      commit();
      await changer;
      const replies = await Promise.all(writes);
      expect(replies.map((r) => [r.status, r.body.error?.code])).toEqual(
        writes.map(() => [403, "forbidden"]),
      );
      expect(await membersOf(threadId)).not.toContain(carol.id);
      expect(
        await h.db.query("SELECT 1 FROM turns WHERE thread_id = $1", [
          threadId,
        ]),
      ).toHaveLength(1);
      expect(await h.db.query("SELECT 1 FROM github_subscriptions")).toEqual(
        [],
      );
    },
  );
});

describe("a deleted public thread", () => {
  test("is readable only by its members at the delete", async () => {
    const { alice, carol, threadId } = await fixture();
    await setVisibility(alice, threadId, "public-read-write");
    expect(await listIds(carol, "?public=true")).toEqual([threadId]);
    expect(
      (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
    ).toBe(204);
    for (const path of READS) {
      const reply = await carol.client.req(
        "GET",
        `/api/threads/${threadId}${path}`,
      );
      expect([path, reply.status]).toEqual([path, 404]);
    }
    expect(await socketOutcome(carol, `/api/threads/${threadId}/stream`)).toBe(
      404,
    );
    const send = await carol.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      { turnId: crypto.randomUUID(), text: "Hi" },
    );
    expect(send.status).toBe(404);
    const value = await mcpToken(carol);
    for (const name of ["get_thread", "read_events"]) {
      const reply = await call(value, name, { threadId });
      expect([name, reply.structuredContent.error.code]).toEqual([
        name,
        "not-found",
      ]);
    }
    expect(await listIds(carol, "?public=true")).toEqual([]);
    expect(
      (await alice.client.req("GET", `/api/threads/${threadId}`)).status,
    ).toBe(200);
  });
});

describe("lists", () => {
  test("public=true lists only the public threads that the user is not a member of", async () => {
    const { alice, bob, carol, projectId, threadId } = await fixture();
    const other = await alice.client.req("POST", "/api/threads", {
      projectId,
    });
    const otherId = other.body.thread.id as string;
    const third = await alice.client.req("POST", "/api/threads", {
      projectId,
    });
    const thirdId = third.body.thread.id as string;
    await setVisibility(alice, threadId, "public-read");
    await setVisibility(alice, otherId, "public-read-write");
    // The default lists do not change.
    expect(await listIds(carol)).toEqual([]);
    expect(await listIds(carol, "?public=false")).toEqual([]);
    expect((await listIds(carol, "?public=true")).sort()).toEqual(
      [threadId, otherId].sort(),
    );
    const listed = (await carol.client.req("GET", "/api/threads?public=true"))
      .body.threads as { member: boolean; yourTurn: boolean }[];
    for (const t of listed) {
      expect([t.member, t.yourTurn]).toEqual([false, false]);
    }
    // bob is a member of threadId only.
    expect(await listIds(bob, "?public=true")).toEqual([otherId]);
    expect(await listIds(alice, "?public=true")).toEqual([]);
    expect((await listIds(alice)).sort()).toEqual(
      [threadId, otherId, thirdId].sort(),
    );

    const both = await carol.client.req(
      "GET",
      "/api/threads?public=true&deleted=true",
    );
    expect([both.status, both.body.error.code]).toEqual([
      400,
      "invalid-request",
    ]);
    const bad = await carol.client.req("GET", "/api/threads?public=yes");
    expect([bad.status, bad.body.error.message]).toEqual([
      400,
      "deleted and public must each be true or false.",
    ]);

    const value = await mcpToken(carol, "read");
    const tool = await call(value, "list_threads", { public: true });
    const items = tool.structuredContent.threads as {
      id: string;
      visibility: string;
      member: boolean;
    }[];
    expect(
      items
        .map((t) => [t.id, t.visibility, t.member])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual(
      [
        [threadId, "public-read", false],
        [otherId, "public-read-write", false],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    expect(
      (await call(value, "list_threads", {})).structuredContent.threads,
    ).toEqual([]);
    const toolBoth = await call(value, "list_threads", {
      public: true,
      deleted: true,
    });
    expect(toolBoth.structuredContent.error.code).toBe("invalid-request");
    const aliceValue = await mcpToken(alice, "read");
    const mine = (await call(aliceValue, "list_threads", {})).structuredContent
      .threads as { id: string; visibility: string; member: boolean }[];
    expect(mine.find((t) => t.id === threadId)).toMatchObject({
      visibility: "public-read",
      member: true,
    });
  });
});

describe("set_thread_visibility", () => {
  test("only the creator changes it, and it is audited with the token", async () => {
    const { alice, bob, carol, threadId } = await fixture();
    const carolValue = await mcpToken(carol);
    const hidden = await call(carolValue, "set_thread_visibility", {
      threadId,
      visibility: "public-read",
    });
    expect(hidden.structuredContent.error.code).toBe("not-found");
    const bobValue = await mcpToken(bob);
    const notCreator = await call(bobValue, "set_thread_visibility", {
      threadId,
      visibility: "public-read",
    });
    expect(notCreator.structuredContent.error.code).toBe("forbidden");
    const aliceValue = await mcpToken(alice);
    const set = await call(aliceValue, "set_thread_visibility", {
      threadId,
      visibility: "public-read",
    });
    expect(set.isError).toBeFalsy();
    expect(set.structuredContent.thread.visibility).toBe("public-read");
    const [token] = await h.db.query<{ id: string }>(
      "SELECT id FROM mcp_tokens WHERE user_id = $1",
      [alice.id],
    );
    const audit = await h.db.query(
      "SELECT actor_user_id, details FROM audit_log WHERE action = 'thread.visibility-changed'",
    );
    expect(audit).toEqual([
      {
        actor_user_id: alice.id,
        details: {
          tokenId: token?.id,
          threadId,
          from: "private",
          to: "public-read",
        },
      },
    ]);
    // An agent in a husk never changes a visibility.
    const tool = mcpTools(h.app.services).find(
      (t) => t.name === "set_thread_visibility",
    );
    const husk = tool?.handler(
      {
        userId: alice.id,
        scope: "send",
        husk: { huskId: "husk-1", threadId, turnId: "turn-1" },
      },
      { threadId, visibility: "private" },
    );
    await expect(husk).rejects.toMatchObject({ code: "forbidden" });
    expect(
      (await alice.client.req("GET", `/api/threads/${threadId}`)).body.thread
        .visibility,
    ).toBe("public-read");
    // An MCP token has no reauth, so it never sets public-read-write.
    const open = await call(aliceValue, "set_thread_visibility", {
      threadId,
      visibility: "public-read-write",
    });
    expect([open.isError, open.structuredContent.error]).toEqual([
      true,
      { code: "forbidden", message: "Set public-read-write in the web UI." },
    ]);
    expect(
      (await alice.client.req("GET", `/api/threads/${threadId}`)).body.thread
        .visibility,
    ).toBe("public-read");
    expect(
      await h.db.query(
        "SELECT 1 FROM audit_log WHERE action = 'thread.visibility-changed'",
      ),
    ).toHaveLength(1);
    // The web UI route, with reauth, sets it.
    expect(
      (await setVisibility(alice, threadId, "public-read-write")).status,
    ).toBe(200);
    // A read token does not see it.
    const readValue = await mcpToken(alice, "read");
    const refused = await call(readValue, "set_thread_visibility", {
      threadId,
      visibility: "private",
    });
    expect(refused.isError).toBe(true);
  });
});

/** A thread stream through `app.ts`, as the browser opens it. */
async function openStream(user: ActiveUser, threadId: string) {
  const ws = new WebSocket(
    `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
    {
      headers: {
        origin: WEB_ORIGIN,
        cookie: `__Host-hd_session=${user.client.session}`,
      },
    } as never,
  );
  const frames: StreamMessage[] = [];
  ws.onmessage = (m) => frames.push(JSON.parse(String(m.data)));
  let code: number | undefined;
  const closed = new Promise<number>((resolve) => {
    ws.onclose = (event) => {
      code = event.code;
      resolve(event.code);
    };
  });
  // The replay ends with the services frame.
  await until(() => frames.some((f) => f.type === "services"));
  /** The `thread` frames, as [member, visibility]. */
  const threads = () =>
    frames.flatMap((f) =>
      f.type === "thread" ? [[f.thread.member, f.thread.visibility]] : [],
    );
  return { ws, frames, threads, closed, code: () => code };
}

/** Adds a subthread of `ownerId` with alice as its only member. */
async function subthreadOf(
  ownerId: string,
  projectId: string,
  aliceId: string,
) {
  const id = crypto.randomUUID();
  await h.db.query(
    `INSERT INTO threads (id, project_id, creator_user_id, title, created_at, updated_at, parent_thread_id, depth, husk_thread_id)
     VALUES ($1, $2, $3, 'Sub', now(), now(), $4, 1, $4)`,
    [id, projectId, aliceId, ownerId],
  );
  await h.db.query(
    "INSERT INTO thread_members (thread_id, user_id) VALUES ($1, $2)",
    [id, aliceId],
  );
  return id;
}

describe("real thread streams (#752 review)", () => {
  test("a non-member's stream keeps no husk awake, a sender's stream gets member true and stays open after a change to private, and other non-members' sockets on the owner and the subthread close with 4403", async () => {
    const { alice, carol, dave, projectId, threadId } = await fixture();
    expect(
      (await setVisibility(alice, threadId, "public-read-write")).status,
    ).toBe(200);
    const subthreadId = await subthreadOf(threadId, projectId, alice.id);
    const touched = async () =>
      (
        await h.db.query<{ last_interaction_at: string }>(
          "SELECT last_interaction_at FROM husks WHERE thread_id = $1",
          [threadId],
        )
      )[0]?.last_interaction_at;
    h.advance(60_000);
    const before = await touched();
    expect(before).toBeDefined();

    const carolStream = await openStream(carol, threadId);
    const daveOwner = await openStream(dave, threadId);
    const daveSub = await openStream(dave, subthreadId);
    // Non-member streams do not keep the husk awake or touch it.
    expect(h.app.services.events.watched()).toEqual([]);
    expect(await touched()).toEqual(before);

    // A member's stream on the subthread sees its publishes.
    const aliceSub = await openStream(alice, subthreadId);

    // The fixture's turn shows as running, so carol's turn stays queued, and
    // no turn start or end publishes the thread: only the publish of her
    // queued turn can give her member true.
    await h.db.query(
      "UPDATE turns SET status = 'running', ended_at = NULL WHERE thread_id = $1",
      [threadId],
    );
    // carol sends, and so becomes a member: her stream gets member true.
    const sent = await carol.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      { turnId: crypto.randomUUID(), text: "Carol here" },
    );
    expect(sent.status).toBe(202);
    await until(() =>
      carolStream.threads().some(([member]) => member === true),
    );
    expect((await lastTurn(alice, threadId))?.status).toBe("queued");

    expect((await setVisibility(alice, threadId, "private")).status).toBe(200);
    expect(await daveOwner.closed).toBe(4403);
    expect(await daveSub.closed).toBe(4403);
    // The owner's publish comes after its closes: carol gets it, open.
    await until(() =>
      carolStream.threads().some(([, visibility]) => visibility === "private"),
    );
    expect(carolStream.code()).toBeUndefined();
    expect(carolStream.ws.readyState).toBe(WebSocket.OPEN);
    // The subthread's members get its new view.
    await until(() =>
      aliceSub.threads().some(([, visibility]) => visibility === "private"),
    );
    expect(aliceSub.code()).toBeUndefined();
    carolStream.ws.close();
    aliceSub.ws.close();
  });

  test("a subscriber who joins by a GitHub subscription gets member true on the stream, and the stream stays open after a change to private", async () => {
    const { alice, carol, dave, threadId } = await fixture();
    await setVisibility(alice, threadId, "public-read-write");
    const carolStream = await openStream(carol, threadId);
    const daveStream = await openStream(dave, threadId);
    const reply = await carol.client.req(
      "POST",
      `/api/threads/${threadId}/github-subscriptions`,
      { kinds: ["ci.completed"], filter: { type: "repo" } },
    );
    expect(reply.status).toBe(201);
    await until(() =>
      carolStream.threads().some(([member]) => member === true),
    );
    // dave's view of the same publish says member false.
    await until(() => daveStream.threads().length > 0);
    expect(new Set(daveStream.threads().map(([member]) => member))).toEqual(
      new Set([false]),
    );
    await setVisibility(alice, threadId, "private");
    expect(await daveStream.closed).toBe(4403);
    await until(() =>
      carolStream.threads().some(([, visibility]) => visibility === "private"),
    );
    expect(carolStream.code()).toBeUndefined();
    carolStream.ws.close();
  });
});

describe("the thread stream", () => {
  test("each subscriber gets member for itself, and a change closes the sockets that it no longer allows", async () => {
    const { alice, carol, threadId } = await fixture();
    await setVisibility(alice, threadId, "public-read-write");
    const { events } = h.app.services;
    const got: Record<string, StreamMessage[]> = { alice: [], carol: [] };
    const closed: Record<string, number[]> = {
      alice: [],
      carol: [],
      terminal: [],
    };
    events.subscribe(threadId, {
      userId: alice.id,
      sessionId: "s-alice",
      member: true,
      send: (message) => got.alice?.push(message),
      close: (code) => closed.alice?.push(code),
    });
    events.subscribe(threadId, {
      userId: carol.id,
      sessionId: "s-carol",
      member: false,
      send: (message) => got.carol?.push(message),
      close: (code) => closed.carol?.push(code),
    });
    // A terminal socket of carol: no send.
    events.subscribe(threadId, {
      userId: carol.id,
      sessionId: "s-carol-terminal",
      member: false,
      close: (code) => closed.terminal?.push(code),
    });
    // A non-member's stream does not keep the husk awake.
    expect(events.watched()).toEqual([threadId]);

    await alice.client.req("PATCH", `/api/threads/${threadId}`, {
      title: "Renamed",
    });
    const member = (list: StreamMessage[] | undefined) =>
      list
        ?.filter((m) => m.type === "thread")
        .map((m) => (m.type === "thread" ? m.thread.member : undefined));
    // A late publish of the fixture's turn can add a frame: each frame has
    // the subscriber's own value.
    expect(member(got.alice)?.length).toBeGreaterThan(0);
    expect(new Set(member(got.alice))).toEqual(new Set([true]));
    expect(member(got.carol)?.length).toBeGreaterThan(0);
    expect(new Set(member(got.carol))).toEqual(new Set([false]));

    // public-read closes the terminal of a non-member, not the stream.
    await setVisibility(alice, threadId, "public-read");
    expect(closed).toEqual({ alice: [], carol: [], terminal: [4403] });
    // private closes the stream of a non-member too.
    await setVisibility(alice, threadId, "private");
    expect(closed.carol).toEqual([4403]);
    expect(closed.alice).toEqual([]);
  });

  test("watched counts only member streams", async () => {
    const { alice, carol, threadId } = await fixture();
    const { events } = h.app.services;
    const off = events.subscribe(threadId, {
      userId: carol.id,
      sessionId: "s-carol",
      member: false,
      send: () => {},
      close: () => {},
    });
    expect(events.watched()).toEqual([]);
    const on = events.subscribe(threadId, {
      userId: alice.id,
      sessionId: "s-alice",
      member: true,
      send: () => {},
      close: () => {},
    });
    expect(events.watched()).toEqual([threadId]);
    on();
    off();
  });

  /**
   * On a thread with `visibility`, holds a read of the view from while bob
   * is still a member, removes bob, and then subscribes bob as a non-member,
   * as in the upgrade gap. `release` ends the held read.
   */
  async function staleRead(
    visibility: ThreadVisibility,
    socket: { send: boolean },
  ) {
    const { alice, bob, threadId } = await fixture();
    expect((await setVisibility(alice, threadId, visibility)).status).toBe(200);
    const { events } = h.app.services;
    const view = async () =>
      (await alice.client.req("GET", `/api/threads/${threadId}`)).body.thread;
    // A slow read: bob is still a member when it reads.
    const stale = await view();
    expect(stale.members.map((m: { id: string }) => m.id)).toContain(bob.id);
    let release: () => void = () => {};
    const slow = events.publishThread(
      threadId,
      () =>
        new Promise((resolve) => {
          release = () => resolve(stale);
        }),
    );
    // bob is removed. The removal publishes its view, before bob's new
    // socket subscribes, as in the upgrade gap.
    const removed = await alice.client.req(
      "DELETE",
      `/api/threads/${threadId}/members/${bob.id}`,
    );
    expect(removed.status).toBe(204);
    const got: StreamMessage[] = [];
    const closed: number[] = [];
    const off = events.subscribe(threadId, {
      userId: bob.id,
      sessionId: "s-bob",
      member: false,
      ...(socket.send && { send: (message) => got.push(message) }),
      close: (code) => closed.push(code),
    });
    return { alice, threadId, events, stale, slow, release, got, closed, off };
  }

  test("a view read before a member removal and published after the removal's view is dropped, so the removed user stays a non-member, and a change to private closes the stream (#847)", async () => {
    const { alice, threadId, events, stale, slow, release, got, closed, off } =
      await staleRead("public-read", { send: true });
    // The slow read ends now: its view is older than the removal's, so it is
    // not published, and bob stays a non-member.
    release();
    expect(await slow).toEqual(stale);
    expect(got.filter((m) => m.type === "thread")).toEqual([]);
    expect(events.watched()).toEqual([]);
    // private closes the stream of the non-member bob. With no read in
    // progress, the change's view publishes again.
    expect((await setVisibility(alice, threadId, "private")).status).toBe(200);
    expect(closed).toEqual([4403]);
    const threads = got.flatMap((m) => (m.type === "thread" ? [m] : []));
    expect(threads.map((m) => m.thread.member)).toEqual([false]);
    off();
  });

  test("a stale view does not keep the terminal or portal socket of a removed member open after a change from public-read-write to public-read (#847)", async () => {
    const { alice, threadId, stale, slow, release, closed, off } =
      await staleRead("public-read-write", { send: false });
    release();
    expect(await slow).toEqual(stale);
    // public-read closes the sockets with no send of each non-member.
    expect((await setVisibility(alice, threadId, "public-read")).status).toBe(
      200,
    );
    expect(closed).toEqual([4403]);
    off();
  });
});

describe("the upgrade gap (#753)", () => {
  /**
   * Runs `change` once, in the gap between the upgrade's access check of
   * the user's next thread stream and its subscribe.
   */
  function inTheGap(userId: string, change: () => Promise<unknown>) {
    h.socketHooks.afterCheck = async (kind, _threadId, checked) => {
      if (kind !== "thread" || checked !== userId) return;
      h.socketHooks.afterCheck = undefined;
      await change();
    };
  }

  /** A thread stream, with no wait for its replay. */
  function rawStream(user: ActiveUser, threadId: string) {
    const ws = new WebSocket(
      `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
      {
        headers: {
          origin: WEB_ORIGIN,
          cookie: `__Host-hd_session=${user.client.session}`,
        },
      } as never,
    );
    const frames: StreamMessage[] = [];
    ws.onmessage = (m) => frames.push(JSON.parse(String(m.data)));
    const closed = new Promise<number>((resolve) => {
      ws.onclose = (event) => resolve(event.code);
    });
    return { frames, closed };
  }

  test("a change to private or a member removal in the gap closes the stream with 4403, before any event", async () => {
    const { alice, bob, carol, threadId } = await fixture();
    expect((await setVisibility(alice, threadId, "public-read")).status).toBe(
      200,
    );
    inTheGap(carol.id, () => setVisibility(alice, threadId, "private"));
    const carolStream = rawStream(carol, threadId);
    expect(await carolStream.closed).toBe(4403);
    expect(carolStream.frames).toEqual([]);

    inTheGap(bob.id, () =>
      alice.client.req("DELETE", `/api/threads/${threadId}/members/${bob.id}`),
    );
    const bobStream = rawStream(bob, threadId);
    expect(await bobStream.closed).toBe(4403);
    expect(bobStream.frames).toEqual([]);
  });

  test("a member refused by the second check touches no husk when the stream closes", async () => {
    const { alice, bob, threadId } = await fixture();
    const { husks } = h.app.services.turns;
    const touch = husks.touch.bind(husks);
    const touched: string[] = [];
    husks.touch = (id: string, portal?: boolean) => {
      touched.push(id);
      return touch(id, portal);
    };
    inTheGap(bob.id, () =>
      alice.client.req("DELETE", `/api/threads/${threadId}/members/${bob.id}`),
    );
    expect(await rawStream(bob, threadId).closed).toBe(4403);
    // alice's stream touches the husk after bob's socket closed on the
    // server, so a touch of bob's close would come first.
    const aliceStream = await openStream(alice, threadId);
    await until(() => touched.length > 0);
    expect(touched).toEqual([threadId]);
    aliceStream.ws.close();
  });

  test("a member removed in the gap of a public-read thread reads as a non-member: no husk touch, and a change to private closes the stream", async () => {
    const { alice, bob, threadId } = await fixture();
    expect((await setVisibility(alice, threadId, "public-read")).status).toBe(
      200,
    );
    const touched = async () =>
      (
        await h.db.query<{ last_interaction_at: string }>(
          "SELECT last_interaction_at FROM husks WHERE thread_id = $1",
          [threadId],
        )
      )[0]?.last_interaction_at;
    h.advance(60_000);
    const before = await touched();
    inTheGap(bob.id, () =>
      alice.client.req("DELETE", `/api/threads/${threadId}/members/${bob.id}`),
    );
    const bobStream = await openStream(bob, threadId);
    expect(h.app.services.events.watched()).toEqual([]);
    expect(await touched()).toEqual(before);
    expect((await setVisibility(alice, threadId, "private")).status).toBe(200);
    expect(await bobStream.closed).toBe(4403);
  });
});
