import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type ClaudeCodeEvent,
  type Job,
  ThreadSchema,
  UsageResponseSchema,
} from "@holographic-donkey/protocol";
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

// Deleted threads (#717, #720): a delete hides a thread. Its members at the
// delete can still read it, nobody can write to it, and its creator can
// undelete it. A user who was not a member gets 404, as for a missing thread.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";

/**
 * alice owns a project and a thread shared with bob, with one completed
 * turn in a husk on host-1. carol is not a member.
 */
async function deletedFixture(options: { remove?: boolean } = {}) {
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  const carol = await activeUser(h, "carol");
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
  for (const user of [alice, bob, carol]) {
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
    title: "Old work",
  });
  const threadId = created.body.thread.id as string;
  const shared = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/members`,
    { username: "bob" },
  );
  expect(shared.status).toBe(201);
  const jobs: Job[] = [];
  /** The resumeSessionId of each turn.start, in order. */
  const resumed: (string | null)[] = [];
  const host = await connectHost(h, "host-1", {
    runner: {
      events: (begin) => {
        resumed.push(begin.resumeSessionId);
        return [
          {
            type: "system",
            subtype: "init",
            session_id: "session-abc",
            model: "claude",
          } satisfies ClaudeCodeEvent,
        ];
      },
    },
    host: {
      // Room for a husk for each thread of a test.
      capacity: () => ({
        cpus: { total: 64, free: 64 },
        memoryMiB: { total: 65_536, free: 65_536 },
        diskGiB: { total: 1000, free: 1000 },
        gpus: [],
      }),
      fail: (job) => {
        jobs.push(job);
        return undefined;
      },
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
  if (options.remove !== false) {
    const deleted = await alice.client.req(
      "DELETE",
      `/api/threads/${threadId}`,
    );
    expect(deleted.status).toBe(204);
  }
  return {
    alice,
    bob,
    carol,
    projectId,
    threadId,
    turnId,
    host,
    jobs,
    resumed,
  };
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

async function mcpToken(user: ActiveUser, scope: "read" | "send" = "read") {
  await reauth(h, user);
  const reply = await user.client.req("POST", "/api/me/mcp-tokens", {
    name: "t",
    scope,
  });
  expect(reply.status).toBe(201);
  return reply.body.value as string;
}

/** Calls a tool on /mcp, and returns its structured result. */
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

/** A socket to the thread stream or the terminal: open, or its close or HTTP refusal. */
async function socketOutcome(
  user: ActiveUser,
  path: string,
): Promise<"open" | number> {
  // A refusal comes before the upgrade, as a normal HTTP response.
  const refused = await fetch(`${h.base}${path}`, {
    headers: {
      origin: WEB_ORIGIN,
      cookie: `__Host-hd_session=${user.client.session}`,
    },
  });
  if (refused.status === 404 || refused.status === 409) return refused.status;
  const ws = new WebSocket(`${h.base.replace("http", "ws")}${path}`, {
    headers: {
      origin: WEB_ORIGIN,
      cookie: `__Host-hd_session=${user.client.session}`,
    },
  } as never);
  const outcome = await new Promise<"open" | number>((resolve) => {
    ws.onopen = () => resolve("open");
    ws.onerror = () => resolve(-1);
  });
  ws.close();
  return outcome;
}

describe("reads of a deleted thread", () => {
  test("its members at the delete read it; a user who was not a member gets 404", async () => {
    const { alice, bob, carol, threadId, turnId } = await deletedFixture();
    for (const user of [alice, bob]) {
      const got = await user.client.req("GET", `/api/threads/${threadId}`);
      expect(got.status).toBe(200);
      const thread = ThreadSchema.parse(got.body.thread);
      expect(thread.deletedAt).toBe(new Date(h.clock.t).toISOString());
      const turns = await user.client.req(
        "GET",
        `/api/threads/${threadId}/turns`,
      );
      expect(turns.status).toBe(200);
      expect(turns.body.turns.map((t: { id: string }) => t.id)).toEqual([
        turnId,
      ]);
      const events = await user.client.req(
        "GET",
        `/api/threads/${threadId}/events`,
      );
      expect(events.status).toBe(200);
      expect(events.body.events.length).toBeGreaterThan(0);
      expect(
        (await user.client.req("POST", `/api/threads/${threadId}/seen`, {}))
          .status,
      ).toBe(204);
      expect(
        (await user.client.req("GET", `/api/threads/${threadId}/portals`))
          .status,
      ).toBe(200);
      expect(
        (
          await user.client.req(
            "GET",
            `/api/threads/${threadId}/github-subscriptions`,
          )
        ).status,
      ).toBe(200);
      expect(await socketOutcome(user, `/api/threads/${threadId}/stream`)).toBe(
        "open",
      );
    }
    const missing = await carol.client.req(
      "GET",
      "/api/threads/no-such-thread",
    );
    expect(missing.status).toBe(404);
    for (const path of [
      "",
      "/turns",
      "/events",
      "/events?afterSeq=x",
      "/portals",
      "/github-subscriptions",
      "/services",
    ]) {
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
    expect(await socketOutcome(carol, `/api/threads/${threadId}/stream`)).toBe(
      404,
    );
  });

  test("a member who left before the delete gets 404", async () => {
    const { alice, bob, threadId } = await deletedFixture({ remove: false });
    const left = await bob.client.req(
      "DELETE",
      `/api/threads/${threadId}/members/${bob.id}`,
    );
    expect(left.status).toBe(204);
    await alice.client.req("DELETE", `/api/threads/${threadId}`);
    expect(
      (await bob.client.req("GET", `/api/threads/${threadId}`)).status,
    ).toBe(404);
  });

  test("lists hide deleted threads unless deleted=true", async () => {
    const { alice, bob, carol, projectId, threadId } = await deletedFixture();
    const live = await alice.client.req("POST", "/api/threads", { projectId });
    const liveId = live.body.thread.id as string;
    // A live archived thread is never in the deleted list, and an archived
    // deleted thread is in it.
    const archived = await alice.client.req("POST", "/api/threads", {
      projectId,
    });
    const archivedId = archived.body.thread.id as string;
    await alice.client.req("POST", `/api/threads/${archivedId}/archive`, {});
    await h.db.query("UPDATE threads SET archived_at = now() WHERE id = $1", [
      threadId,
    ]);
    // Both threads have the same created_at, so their order is by ID.
    const both = [archivedId, liveId].sort();
    expect((await listIds(alice)).sort()).toEqual(both);
    expect((await listIds(alice, "?deleted=false")).sort()).toEqual(both);
    expect(await listIds(alice, "?deleted=true")).toEqual([threadId]);
    expect(await listIds(bob)).toEqual([]);
    expect(await listIds(bob, "?deleted=true")).toEqual([threadId]);
    expect(await listIds(carol, "?deleted=true")).toEqual([]);
    const bad = await alice.client.req("GET", "/api/threads?deleted=yes");
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("invalid-request");
  });

  test("the MCP tools read a deleted thread for its members, and list_threads lists it only with deleted: true", async () => {
    const { alice, bob, carol, projectId, threadId } = await deletedFixture();
    const live = await alice.client.req("POST", "/api/threads", { projectId });
    const liveId = live.body.thread.id as string;
    const archived = await alice.client.req("POST", "/api/threads", {
      projectId,
    });
    const archivedId = archived.body.thread.id as string;
    await alice.client.req("POST", `/api/threads/${archivedId}/archive`, {});
    // An archived deleted thread is in the deleted list too, and a live
    // archived thread is not.
    await h.db.query("UPDATE threads SET archived_at = now() WHERE id = $1", [
      threadId,
    ]);
    const aliceValue = await mcpToken(alice);
    const ids = async (args: Record<string, unknown>) =>
      (
        (await call(aliceValue, "list_threads", args)).structuredContent
          .threads as { id: string }[]
      ).map((t) => t.id);
    expect(await ids({})).toEqual([liveId]);
    expect(await ids({ archived: true })).toEqual([archivedId]);
    expect(await ids({ deleted: true })).toEqual([threadId]);
    expect(await ids({ deleted: true, archived: false })).toEqual([threadId]);
    expect(await ids({ deleted: true, archived: true })).toEqual([threadId]);
    const listed = await call(aliceValue, "list_threads", { deleted: true });
    const [stored] = await h.db.query<{ deleted_at: string }>(
      "SELECT deleted_at FROM threads WHERE id = $1",
      [threadId],
    );
    expect(listed.structuredContent.threads[0].deletedAt).toBe(
      new Date(stored?.deleted_at as string).toISOString(),
    );

    const bobValue = await mcpToken(bob);
    const got = await call(bobValue, "get_thread", { threadId });
    expect(got.isError).toBeFalsy();
    expect(got.structuredContent.thread.deletedAt).not.toBeNull();
    const read = await call(bobValue, "read_events", { threadId });
    expect(read.isError).toBeFalsy();
    expect(read.structuredContent.events.length).toBeGreaterThan(0);

    const carolValue = await mcpToken(carol);
    for (const name of ["get_thread", "read_events"]) {
      const refused = await call(carolValue, name, { threadId });
      expect([
        name,
        refused.isError,
        refused.structuredContent.error.code,
      ]).toEqual([name, true, "not-found"]);
    }
    expect(
      (await call(carolValue, "list_threads", { deleted: true }))
        .structuredContent.threads,
    ).toEqual([]);
  });
});

describe("writes to a deleted thread", () => {
  test("each write gets 409 thread-deleted for a member, and 404 for a user who was not a member", async () => {
    const { alice, bob, carol, threadId, turnId } = await deletedFixture();
    const t = `/api/threads/${threadId}`;
    const subscription = crypto.randomUUID();
    const writes: [string, string, unknown?][] = [
      ["POST", `${t}/messages`, { turnId: crypto.randomUUID(), text: "Hi" }],
      ["POST", `${t}/turns/${turnId}/cancel`, {}],
      ["POST", `${t}/turns/${turnId}/send-now`, { runningTurnId: null }],
      ["POST", `${t}/start-fresh`, {}],
      ["POST", `${t}/retry-restore`, {}],
      ["PATCH", t, { title: "New title" }],
      ["DELETE", t],
      ["POST", `${t}/archive`, {}],
      ["POST", `${t}/unarchive`, {}],
      ["POST", `${t}/members`, { username: "carol" }],
      ["DELETE", `${t}/members/${bob.id}`],
      ["POST", `${t}/delete-husk`, {}],
      ["POST", `${t}/portals`, { port: 3000 }],
      ["DELETE", `${t}/portals/3000`],
      [
        "POST",
        `${t}/github-subscriptions`,
        { kinds: ["ci.completed"], filter: { type: "repo" } },
      ],
      ["DELETE", `${t}/github-subscriptions/${subscription}`],
    ];
    for (const [method, path, input] of writes) {
      for (const user of [alice, bob]) {
        const reply = await user.client.req(method, path, input);
        expect([method, path, reply.status, reply.body.error?.code]).toEqual([
          method,
          path,
          409,
          "thread-deleted",
        ]);
      }
      const hidden = await carol.client.req(method, path, input);
      expect([method, path, hidden.status, hidden.body.error?.code]).toEqual([
        method,
        path,
        404,
        "not-found",
      ]);
    }
    const bobSend = await mcpToken(bob, "send");
    const carolSend = await mcpToken(carol, "send");
    const tools: [string, Record<string, unknown>][] = [
      ["send_message", { threadId, turnId: crypto.randomUUID(), text: "Hi" }],
      ["cancel_turn", { threadId, turnId }],
      ["archive_thread", { threadId }],
      ["delete_husk", { threadId }],
      ["retry_restore", { threadId }],
      [
        "subscribe_github",
        { threadId, kinds: ["ci.completed"], filter: { type: "repo" } },
      ],
      ["unsubscribe_github", { threadId, subscriptionId: subscription }],
    ];
    for (const [name, args] of tools) {
      const refused = await call(bobSend, name, args);
      expect([name, refused.structuredContent?.error?.code]).toEqual([
        name,
        "thread-deleted",
      ]);
      const hidden = await call(carolSend, name, args);
      expect([name, hidden.structuredContent?.error?.code]).toEqual([
        name,
        "not-found",
      ]);
    }
    expect(await socketOutcome(bob, `${t}/terminal?cols=80&rows=24`)).toBe(409);
    expect(await socketOutcome(carol, `${t}/terminal?cols=80&rows=24`)).toBe(
      404,
    );
    // Nothing changed.
    const [row] = await h.db.query(
      "SELECT title, archived_at FROM threads WHERE id = $1",
      [threadId],
    );
    expect(row).toEqual({ title: "Old work", archived_at: null });
    const members = await h.db.query(
      "SELECT user_id FROM thread_members WHERE thread_id = $1 ORDER BY user_id",
      [threadId],
    );
    expect(members.map((m) => m.user_id).sort()).toEqual(
      [alice.id, bob.id].sort(),
    );
    expect(
      await h.db.query("SELECT 1 FROM turns WHERE thread_id = $1", [threadId]),
    ).toHaveLength(1);
  });

  // PGlite has one connection, so no second transaction can hold the thread
  // row while the writes wait. The server-postgres check runs this test.
  test.skipIf(!process.env.HD_TEST_DATABASE_URL)(
    "writes that wait for the delete's row lock get thread-deleted, on Postgres",
    async () => {
      const { alice, threadId } = await deletedFixture({ remove: false });
      await activeUser(h, "dave");
      // A delete that holds the thread row, not yet committed. The member
      // checks of the writes still see the thread as not deleted.
      let commit = () => {};
      const committed = new Promise<void>((resolve) => {
        commit = resolve;
      });
      let holding = () => {};
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      const deleter = h.db.transaction(async (tx) => {
        await tx.query("SELECT 1 FROM threads WHERE id = $1 FOR UPDATE", [
          threadId,
        ]);
        await tx.query("UPDATE threads SET deleted_at = now() WHERE id = $1", [
          threadId,
        ]);
        holding();
        await committed;
      });
      await held;
      const t = `/api/threads/${threadId}`;
      const writes = [
        alice.client.req("POST", `${t}/messages`, {
          turnId: crypto.randomUUID(),
          text: "Late",
        }),
        alice.client.req("POST", `${t}/archive`, {}),
        alice.client.req("POST", `${t}/members`, { username: "dave" }),
        alice.client.req("POST", `${t}/portals`, { port: 3000 }),
        alice.client.req("POST", `${t}/github-subscriptions`, {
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
      await deleter;
      const replies = await Promise.all(writes);
      expect(replies.map((r) => [r.status, r.body.error?.code])).toEqual(
        writes.map(() => [409, "thread-deleted"]),
      );
      expect(
        await h.db.query(
          "SELECT 1 FROM thread_members m JOIN users u ON u.id = m.user_id WHERE m.thread_id = $1 AND u.username = 'dave'",
          [threadId],
        ),
      ).toEqual([]);
      expect(
        await h.db.query("SELECT 1 FROM portals WHERE thread_id = $1", [
          threadId,
        ]),
      ).toEqual([]);
      expect(await h.db.query("SELECT 1 FROM github_subscriptions")).toEqual(
        [],
      );
    },
  );

  test("a send that waits for the delete's row lock gets thread-deleted", async () => {
    const { alice, threadId } = await deletedFixture({ remove: false });
    // The member check passed before the delete committed.
    await h.db.query("UPDATE threads SET deleted_at = now() WHERE id = $1", [
      threadId,
    ]);
    await expect(
      h.app.services.turns.send(
        threadId,
        alice.id,
        crypto.randomUUID(),
        "Late",
        null,
        null,
      ),
    ).rejects.toMatchObject({ code: "thread-deleted" });
  });
});

describe("undelete", () => {
  test("only the creator undeletes; the next message starts a fresh husk from the default branch", async () => {
    const { alice, bob, carol, threadId, jobs, resumed } =
      await deletedFixture();
    const undelete = (user: ActiveUser, input: unknown = {}) =>
      user.client.req("POST", `/api/threads/${threadId}/undelete`, input);
    const hidden = await undelete(carol);
    expect([hidden.status, hidden.body.error.code]).toEqual([404, "not-found"]);
    const refused = await undelete(bob);
    expect([refused.status, refused.body.error.code]).toEqual([
      403,
      "forbidden",
    ]);
    expect((await undelete(alice, "not an object")).status).toBe(400);
    expect(await listIds(alice)).toEqual([]);

    // The host confirmed the delete, so no late view of the delete comes.
    await until(
      async () =>
        (
          await h.db.query(
            "SELECT 1 FROM husks WHERE thread_id = $1 AND state <> 'deleted'",
            [threadId],
          )
        ).length === 0,
    );
    // An open page of the thread gets the new view.
    const seen: { type: string; thread?: { deletedAt: string | null } }[] = [];
    const unsubscribe = h.app.services.events.subscribe(threadId, {
      userId: bob.id,
      member: true,
      sessionId: "test-session",
      send: (message) => seen.push(message as (typeof seen)[number]),
      close: () => {},
    });
    const done = await undelete(alice);
    unsubscribe();
    expect(done.status).toBe(204);
    const views = seen.filter((m) => m.type === "thread");
    expect(views.length).toBeGreaterThan(0);
    expect(views.at(-1)?.thread?.deletedAt).toBeNull();
    expect(await listIds(alice)).toEqual([threadId]);
    expect(await listIds(bob)).toEqual([threadId]);
    expect(await listIds(alice, "?deleted=true")).toEqual([]);
    const thread = ThreadSchema.parse(
      (await alice.client.req("GET", `/api/threads/${threadId}`)).body.thread,
    );
    expect(thread.deletedAt).toBeNull();
    expect(thread.notices.at(-1)?.message).toContain(
      "alice undeleted the thread",
    );
    // Again is a success with no change.
    expect((await undelete(alice)).status).toBe(204);
    expect(
      (await alice.client.req("GET", `/api/threads/${threadId}`)).body.thread
        .notices,
    ).toHaveLength(thread.notices.length);

    // A write works again, and starts a new husk with no restore and no session.
    const spawnsBefore = jobs.filter((job) => job.kind === "spawn").length;
    const sent = await bob.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      { turnId: crypto.randomUUID(), text: "Back again" },
    );
    expect(sent.status).toBe(202);
    await until(
      async () => (await lastTurn(bob, threadId))?.status === "completed",
    );
    const spawns = jobs.filter((job) => job.kind === "spawn");
    expect(spawns).toHaveLength(spawnsBefore + 1);
    expect(spawns.at(-1)).not.toHaveProperty("restoreFrom");
    expect(resumed).toEqual([null, null]);
  });

  test("an undelete while a host has not deleted the husk forgets the husk and its backup", async () => {
    const { alice, threadId, host, jobs, resumed } = await deletedFixture({
      remove: false,
    });
    const [old] = await h.db.query<{ id: string }>(
      "SELECT id FROM husks WHERE thread_id = $1",
      [threadId],
    );
    // The host keeps a backup that it has not deleted yet.
    await h.db.query(
      "UPDATE husks SET backup_host_id = 'host-1' WHERE id = $1",
      [old?.id],
    );
    host.agent.disconnect();
    await until(() => !h.app.services.hub.isConnected("host-1"));
    expect(
      (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
    ).toBe(204);
    expect(
      (await alice.client.req("POST", `/api/threads/${threadId}/undelete`, {}))
        .status,
    ).toBe(204);
    const [row] = await h.db.query(
      "SELECT state, backup_host_id FROM husks WHERE id = $1",
      [old?.id],
    );
    expect(row).toEqual({ state: "deleted", backup_host_id: null });
    const [threadRow] = await h.db.query(
      "SELECT claude_session_id FROM threads WHERE id = $1",
      [threadId],
    );
    expect(threadRow?.claude_session_id).toBeNull();

    await host.connect();
    await until(() => h.app.services.hub.isConnected("host-1"));
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Back again",
    });
    await until(
      async () => (await lastTurn(alice, threadId))?.status === "completed",
    );
    const spawn = jobs.filter((job) => job.kind === "spawn").at(-1);
    expect(spawn).not.toHaveProperty("restoreFrom");
    expect(spawn && "huskId" in spawn && spawn.huskId).not.toBe(old?.id);
    expect(resumed.at(-1)).toBeNull();
  });

  test("a subthread cannot be undeleted, also after its owner is undeleted", async () => {
    const { alice, projectId, threadId } = await deletedFixture();
    const sub = await alice.client.req("POST", "/api/threads", { projectId });
    const subId = sub.body.thread.id as string;
    await h.db.query(
      "UPDATE threads SET husk_thread_id = $2, deleted_at = now() WHERE id = $1",
      [subId, threadId],
    );
    const undelete = (id: string) =>
      alice.client.req("POST", `/api/threads/${id}/undelete`, {});
    const whileOwnerDeleted = await undelete(subId);
    expect([
      whileOwnerDeleted.status,
      whileOwnerDeleted.body.error.code,
      whileOwnerDeleted.body.error.message,
    ]).toEqual([
      409,
      "thread-deleted",
      "Undelete the subthread's owner thread first",
    ]);
    expect((await undelete(threadId)).status).toBe(204);
    const afterOwner = await undelete(subId);
    expect([
      afterOwner.status,
      afterOwner.body.error.code,
      afterOwner.body.error.message,
    ]).toEqual([409, "thread-deleted", "A subthread cannot be undeleted."]);
    expect(
      (await alice.client.req("GET", `/api/threads/${subId}`)).body.thread
        .deletedAt,
    ).not.toBeNull();
  });

  test("a thread of a deleted project cannot be undeleted", async () => {
    const { alice, projectId, threadId } = await deletedFixture();
    expect(
      (await alice.client.req("DELETE", `/api/projects/${projectId}`)).status,
    ).toBe(204);
    const reply = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/undelete`,
      {},
    );
    expect([
      reply.status,
      reply.body.error.code,
      reply.body.error.message,
    ]).toEqual([409, "thread-deleted", "The project is deleted."]);
    expect(await listIds(alice)).toEqual([]);
    expect(
      (await alice.client.req("GET", `/api/threads/${threadId}`)).body.thread
        .deletedAt,
    ).not.toBeNull();
  });

  test("an undelete in the gap between the delete's commit and its delete jobs waits, and the husk still gets its delete job", async () => {
    const { alice, threadId, jobs } = await deletedFixture({ remove: false });
    const [old] = await h.db.query<{ id: string }>(
      "SELECT id FROM husks WHERE thread_id = $1",
      [threadId],
    );
    // Hold the delete after its commit, before it picks the husks to delete.
    const turns = h.app.services.turns as unknown as {
      revokeGitTokens: (huskId: string) => Promise<void>;
      undeleteThread: (threadId: string, username: string) => Promise<unknown>;
    };
    const revoke = turns.revokeGitTokens.bind(turns);
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = () => {};
    const inGap = new Promise<void>((resolve) => {
      reached = resolve;
    });
    turns.revokeGitTokens = async (huskId) => {
      reached();
      await released;
      return revoke(huskId);
    };
    const deleting = alice.client.req("DELETE", `/api/threads/${threadId}`);
    await inGap;
    const undelete = turns.undeleteThread.bind(turns);
    let entered = () => {};
    const inUndelete = new Promise<void>((resolve) => {
      entered = resolve;
    });
    turns.undeleteThread = (id, username) => {
      entered();
      return undelete(id, username);
    };
    let undeleted = false;
    const undeleting = alice.client
      .req("POST", `/api/threads/${threadId}/undelete`, {})
      .then((reply) => {
        undeleted = true;
        return reply;
      });
    // The undelete read the thread as deleted, and waits for the delete.
    // Without the wait, it ends in this window and marks the husk deleted.
    await inUndelete;
    await Promise.race([undeleting, Bun.sleep(200)]);
    expect(undeleted).toBe(false);
    release();
    expect((await deleting).status).toBe(204);
    expect((await undeleting).status).toBe(204);
    turns.revokeGitTokens = revoke;
    turns.undeleteThread = undelete;
    // The delete job goes out in the background; without the wait, none comes.
    await until(() =>
      jobs.some((job) => job.kind === "delete" && job.huskId === old?.id),
    );
    expect(
      (await alice.client.req("GET", `/api/threads/${threadId}`)).body.thread
        .deletedAt,
    ).toBeNull();
  });
});

describe("usage", () => {
  test("each usage row names its thread and its state for the user", async () => {
    const { alice, bob, projectId, threadId, turnId } = await deletedFixture({
      remove: false,
    });
    const usageOn = async (user: ActiveUser, title: string) => {
      const made = await alice.client.req("POST", "/api/threads", {
        projectId,
        title,
      });
      const id = made.body.thread.id as string;
      if (user !== alice) {
        await alice.client.req("POST", `/api/threads/${id}/members`, {
          username: "bob",
        });
      }
      const turn = crypto.randomUUID();
      await user.client.req("POST", `/api/threads/${id}/messages`, {
        turnId: turn,
        text: "Hi",
      });
      await h.db.query(
        "INSERT INTO usage (turn_id, user_id, input_tokens, output_tokens) VALUES ($1, $2, 1, 1)",
        [turn, user.id],
      );
      await until(async () => {
        const last = await lastTurn(user, id);
        return last?.status === "completed";
      });
      return id;
    };
    // alice's turn on the fixture thread, which she deletes.
    await h.db.query(
      "INSERT INTO usage (turn_id, user_id, input_tokens, output_tokens) VALUES ($1, $2, 1, 1)",
      [turnId, alice.id],
    );
    const open = await usageOn(alice, "Open one");
    const archived = await usageOn(alice, "Archived one");
    await alice.client.req("POST", `/api/threads/${archived}/archive`, {});
    // bob sends a turn, then leaves the thread.
    const left = await usageOn(bob, "Left one");
    await bob.client.req("DELETE", `/api/threads/${left}/members/${bob.id}`);
    // bob was a member at the delete of the fixture thread.
    const bobTurn = crypto.randomUUID();
    await bob.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: bobTurn,
      text: "Mine",
    });
    await h.db.query(
      "INSERT INTO usage (turn_id, user_id, input_tokens, output_tokens) VALUES ($1, $2, 1, 1)",
      [bobTurn, bob.id],
    );
    await until(
      async () => (await lastTurn(bob, threadId))?.status === "completed",
    );
    // A thread that bob left and alice then deleted is "left" for bob.
    const leftDeleted = await usageOn(bob, "Left, then deleted");
    await bob.client.req(
      "DELETE",
      `/api/threads/${leftDeleted}/members/${bob.id}`,
    );
    for (const id of [threadId, leftDeleted]) {
      expect(
        (await alice.client.req("DELETE", `/api/threads/${id}`)).status,
      ).toBe(204);
    }

    const rows = async (user: ActiveUser) => {
      const reply = await user.client.req("GET", "/api/me/usage");
      expect(reply.status).toBe(200);
      const parsed = UsageResponseSchema.parse(reply.body);
      return Object.fromEntries(
        parsed.byThread.map((r) => [r.threadId, [r.title, r.state]]),
      );
    };
    expect(await rows(alice)).toEqual({
      [threadId]: ["Old work", "deleted"],
      [open]: ["Open one", "open"],
      [archived]: ["Archived one", "archived"],
    });
    expect(await rows(bob)).toEqual({
      [threadId]: ["Old work", "deleted"],
      [left]: ["Left one", "left"],
      [leftDeleted]: ["Left, then deleted", "left"],
    });
  });
});
