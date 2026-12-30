import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  FORGOT_HOST_MESSAGE,
  ForgetHostResponseSchema,
  HOST_FORGOTTEN_KIND,
  type Job,
} from "@holographic-donkey/protocol";
import type { Db } from "./db.ts";
import { callTool, type McpCaller, mcpTools } from "./mcp-tools.ts";
import {
  type ActiveUser,
  activeUser,
  addHost,
  connectHost,
  type Harness,
  startServer,
  until,
} from "./test/harness.ts";

// Forget a host that is gone for good (#1006): POST
// /api/admin/hosts/:id/forget and the MCP tool forget_host.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";

async function ownThread(): Promise<{ alice: ActiveUser; threadId: string }> {
  const alice = await activeUser(h, "alice");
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
  await alice.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-alicesecret0001",
  });
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
    githubIdentity: "creator",
  });
  const thread = await alice.client.req("POST", "/api/threads", {
    projectId: project.body.project.id,
    title: "Fix the build",
  });
  expect(thread.status).toBe(201);
  return { alice, threadId: thread.body.thread.id as string };
}

const turn = async (turnId: string) =>
  (
    await h.db.query(
      "SELECT status, reason, started_at, husk_id FROM turns WHERE id = $1",
      [turnId],
    )
  )[0];

const husk = async (huskId: string) =>
  (
    await h.db.query(
      "SELECT state, host_id, backup_host_id FROM husks WHERE id = $1",
      [huskId],
    )
  )[0];

const notices = (threadId: string) =>
  h.db.query<{ message: string; kind: string | null }>(
    "SELECT message, kind FROM thread_notices WHERE thread_id = $1 ORDER BY id",
    [threadId],
  );

const endedEvents = (turnId: string) =>
  h.db.query<{ event: { outcome: { status: string; reason?: string } } }>(
    "SELECT event FROM turn_events WHERE turn_id = $1 AND event->>'type' = 'turn.ended'",
    [turnId],
  );

async function send(alice: ActiveUser, threadId: string, text = "Fix it") {
  const turnId = crypto.randomUUID();
  const reply = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text },
  );
  expect(reply.status).toBe(202);
  return turnId;
}

/** A host that records each job it gets. */
async function recordingHost(hostId: string) {
  const jobs: Job[] = [];
  const host = await connectHost(h, hostId, {
    runner: { autoComplete: false },
    host: {
      fail: (job) => {
        jobs.push(job);
        return undefined;
      },
    },
  });
  return { ...host, jobs };
}

/**
 * A thread with a running turn and a queued turn on host-1, which then goes
 * away. The runner does not end turns by itself.
 */
async function goneHost() {
  const { alice, threadId } = await ownThread();
  const host = await recordingHost("host-1");
  const running = await send(alice, threadId);
  await until(async () => (await turn(running))?.started_at != null);
  const [huskId] = [...host.agent.husks.keys()] as string[];
  const queued = await send(alice, threadId, "Next");
  await h.app.services.turns.idle();
  expect((await turn(queued))?.status).toBe("queued");
  // The husk has a git token, and the running turn its `gh` token.
  const git = await host.agent.requestGithubToken(huskId as string, {
    repo: REPO,
    permission: "write",
  });
  if (!git.ok || git.kind !== "github") throw new Error("no git token");
  await until(async () => {
    const rows = await h.db.query(
      "SELECT 1 FROM turn_tokens WHERE turn_id = $1 AND gh_token_sealed IS NOT NULL",
      [running],
    );
    return rows.length === 1;
  });
  const [sealed] = await h.db.query<{ gh_token_sealed: string }>(
    "SELECT gh_token_sealed FROM turn_tokens WHERE turn_id = $1",
    [running],
  );
  const ghToken = await h.box.open(
    sealed?.gh_token_sealed as string,
    `gh:${running}`,
  );
  host.agent.disconnect();
  await until(() => !h.app.services.hub.isConnected("host-1"));
  return {
    alice,
    threadId,
    host,
    huskId: huskId as string,
    running,
    queued,
    gitToken: git.token,
    ghToken,
  };
}

async function admin() {
  return activeUser(h, "root", { admin: true });
}

const forget = (user: ActiveUser, hostId: string) =>
  user.client.req("POST", `/api/admin/hosts/${hostId}/forget`, {});

test("only an admin with a recent authentication can forget a host", async () => {
  await addHost(h, "host-1");
  const alice = await activeUser(h, "alice");
  const notAdmin = await forget(alice, "host-1");
  expect(notAdmin.status).toBe(403);
  expect(notAdmin.body.error.code).toBe("forbidden");

  const root = await admin();
  // The recent authentication ends after 10 minutes.
  h.advance(11 * 60_000);
  const stale = await forget(root, "host-1");
  expect(stale.status).toBe(403);
  expect(stale.body.error.code).toBe("reauth-required");
  const audit = await h.db.query(
    "SELECT 1 FROM audit_log WHERE action = 'host.forgotten'",
  );
  expect(audit).toEqual([]);
});

test("an unknown host gets 404, and a connected host gets 409 host-connected with no change", async () => {
  const root = await admin();
  const unknown = await forget(root, "host-none");
  expect(unknown.status).toBe(404);
  expect(unknown.body.error.code).toBe("not-found");

  const { alice, threadId } = await ownThread();
  const host = await recordingHost("host-1");
  const running = await send(alice, threadId);
  await until(async () => (await turn(running))?.started_at != null);
  const [huskId] = [...host.agent.husks.keys()] as string[];
  const connected = await forget(root, "host-1");
  expect(connected.status).toBe(409);
  expect(connected.body.error.code).toBe("host-connected");
  expect(await husk(huskId as string)).toMatchObject({
    state: "running",
    host_id: "host-1",
  });
  expect((await turn(running))?.status).toBe("running");
  expect(await notices(threadId)).toEqual([]);
});

test("a forget deletes the husks, fails their turns, posts a notice, and keeps the host row and token", async () => {
  const root = await admin();
  const { alice, threadId, huskId, running, queued, gitToken, ghToken } =
    await goneHost();
  expect(h.github.revoked.map((r) => r.token)).not.toContain(gitToken);
  expect(h.github.revoked.map((r) => r.token)).not.toContain(ghToken);
  // A subthread in the same husk, and one that is deleted.
  for (const [id, deleted] of [
    ["sub-1", null],
    ["sub-2", new Date(h.clock.t)],
  ] as const) {
    await h.db.query(
      `INSERT INTO threads (id, project_id, creator_user_id, title, husk_thread_id, parent_thread_id, deleted_at)
       SELECT $1, project_id, creator_user_id, 'sub', id, id, $3 FROM threads WHERE id = $2`,
      [id, threadId, deleted],
    );
  }
  const before = await h.db.query(
    "SELECT id, token_hash FROM hosts WHERE id = 'host-1'",
  );

  const reply = await forget(root, "host-1");
  expect(reply.status).toBe(200);
  expect(ForgetHostResponseSchema.parse(reply.body)).toEqual({
    husks: 1,
    turns: 2,
  });
  expect(await husk(huskId)).toEqual({
    state: "deleted",
    host_id: null,
    backup_host_id: null,
  });
  for (const id of [running, queued]) {
    expect(await turn(id)).toMatchObject({
      status: "failed",
      reason: FORGOT_HOST_MESSAGE,
    });
    expect((await endedEvents(id)).map((row) => row.event.outcome)).toEqual([
      { status: "failed", reason: FORGOT_HOST_MESSAGE },
    ]);
  }
  // The turn token of the running turn is revoked.
  const tokens = await h.db.query(
    "SELECT revoked_at, token_sealed FROM turn_tokens WHERE turn_id = $1",
    [running],
  );
  expect(tokens[0]?.revoked_at).not.toBeNull();
  expect(tokens[0]?.token_sealed).toBeNull();
  // The husk's git token and the turn's `gh` token are revoked at GitHub,
  // and their rows hold no token.
  await until(() => {
    const revoked = h.github.revoked.map((r) => r.token);
    return revoked.includes(gitToken) && revoked.includes(ghToken);
  });
  expect(
    await h.db.query("SELECT 1 FROM husk_git_tokens WHERE husk_id = $1", [
      huskId,
    ]),
  ).toEqual([]);
  expect(
    await h.db.query(
      "SELECT 1 FROM turn_tokens WHERE turn_id = $1 AND gh_token_sealed IS NOT NULL",
      [running],
    ),
  ).toEqual([]);
  for (const id of [threadId, "sub-1"]) {
    expect(await notices(id)).toEqual([
      { message: FORGOT_HOST_MESSAGE, kind: HOST_FORGOTTEN_KIND },
    ]);
  }
  expect(await notices("sub-2")).toEqual([]);
  // The thread view shows the notice, and the husk as deleted.
  const view = await alice.client.req("GET", `/api/threads/${threadId}`);
  expect(view.body.thread.notices).toMatchObject([
    { message: FORGOT_HOST_MESSAGE, kind: HOST_FORGOTTEN_KIND },
  ]);
  expect(view.body.thread.husk).toMatchObject({ state: "deleted" });
  const hosts = await root.client.req("GET", "/api/admin/hosts");
  expect(hosts.body.hosts).toMatchObject([{ id: "host-1", husks: 0 }]);
  expect(
    await h.db.query("SELECT id, token_hash FROM hosts WHERE id = 'host-1'"),
  ).toEqual(before);
  const audit = await h.db.query<{ details: Record<string, unknown> }>(
    "SELECT details FROM audit_log WHERE action = 'host.forgotten'",
  );
  expect(audit.map((row) => row.details)).toEqual([
    { hostId: "host-1", husks: 1, turns: 2 },
  ]);

  // A second forget changes nothing.
  const again = await forget(root, "host-1");
  expect(again.body).toEqual({ husks: 0, turns: 0 });
  expect((await notices(threadId)).length).toBe(1);
});

test("the next message starts a new husk on another host with no restore, and the forgotten host gets no job again", async () => {
  const root = await admin();
  const { alice, threadId, host, huskId } = await goneHost();
  // The husk had a backup on host-1, as after a stop (#761 probe F).
  await h.db.query(
    "UPDATE husks SET backup_host_id = 'host-1', backup_at = $2 WHERE id = $1",
    [huskId, new Date(h.clock.t)],
  );
  // An older husk of the thread, deleted, with its backup on host-1.
  await h.db.query(
    `INSERT INTO husks (id, thread_id, host_id, state, backup_host_id, backup_at, created_at)
     VALUES ('old-husk', $1, 'host-1', 'deleted', 'host-1', $2, $2)`,
    [threadId, new Date(h.clock.t - 60_000)],
  );
  // A failed restore of that backup blocked the thread.
  await h.db.query(
    `UPDATE threads SET restore_failed_at = $2, restore_failed_message = 'no disk'
     WHERE id = $1`,
    [threadId, new Date(h.clock.t)],
  );
  // A spawn on host-1 that was in flight before the forget. It gets no
  // result, and the forget drops it from the host's pending jobs.
  void h.app.services.hub.jobs.run("host-1", "spawn:late-husk", {
    kind: "spawn",
    huskId: "late-husk",
    project: {
      id: "p",
      repo: REPO,
      baseBranch: "main",
      huskSize: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
      githubIdentity: "creator",
      nestedIncus: false,
    },
    template: "t",
    size: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
    gpus: 0,
  } as Job);
  await until(() =>
    h.kvWrites.some((value) => value.includes("spawn:late-husk")),
  );
  const other = await recordingHost("host-2");
  expect((await forget(root, "host-1")).status).toBe(200);
  expect((await husk(huskId))?.backup_host_id).toBeNull();
  expect((await husk("old-husk"))?.backup_host_id).toBeNull();
  expect(
    await h.db.query(
      "SELECT restore_failed_at, restore_failed_message FROM threads WHERE id = $1",
      [threadId],
    ),
  ).toEqual([{ restore_failed_at: null, restore_failed_message: null }]);
  // That spawn times out after the forget, as a pump in flight writes it.
  // It does not hold the next turn.
  await h.db.query(
    `INSERT INTO husks (id, thread_id, host_id, state, spawn_timed_out_at)
     VALUES ('late-husk', $1, NULL, 'deleted', $2)`,
    [threadId, new Date(h.clock.t)],
  );
  const host1Jobs = host.jobs.length;

  const next = await send(alice, threadId, "Again");
  await until(async () => (await turn(next))?.started_at != null);
  const newHusk = (await turn(next))?.husk_id as string;
  expect(newHusk).not.toBe(huskId);
  expect(await husk(newHusk)).toMatchObject({
    state: "running",
    host_id: "host-2",
  });
  const spawn = other.jobs.find(
    (job) => job.kind === "spawn" && job.huskId === newHusk,
  );
  expect(spawn).toBeDefined();
  expect(spawn).not.toHaveProperty("restoreFrom");

  // host-1 comes back: no wake, spawn, or restore goes to it, and its old
  // husk is unknown to the control plane.
  await host.connect();
  await h.app.services.turns.idle();
  await until(() =>
    h.lines.some((line) =>
      line.includes("host has a husk the control plane does not know"),
    ),
  );
  expect(host.jobs.slice(host1Jobs)).toEqual([]);
  expect(await husk(huskId)).toMatchObject({ state: "deleted", host_id: null });
  expect((await turn(next))?.status).toBe("running");
});

test("a husk with a pending wake: the wake is not sent again when the host comes back", async () => {
  const root = await admin();
  const { threadId, host, huskId, running, queued } = await goneHost();
  // A wake job of the husk that the host never answered.
  // The job never gets a result here: the host is away.
  void h.app.services.hub.jobs.run("host-1", `wake:${huskId}:test`, {
    kind: "wake",
    huskId,
  });
  await until(() =>
    h.kvWrites.some((value) => value.includes(`wake:${huskId}:test`)),
  );
  expect((await forget(root, "host-1")).status).toBe(200);
  expect((await turn(running))?.status).toBe("failed");
  expect((await turn(queued))?.status).toBe("failed");
  // The host's pending jobs are gone, so a register gets none of them.
  expect(await h.app.services.kv.hgetall("hd:host-jobs:host-1")).toEqual({});
  const before = host.jobs.length;
  await host.connect();
  await h.app.services.turns.idle();
  expect(host.jobs.slice(before).filter((job) => job.kind === "wake")).toEqual(
    [],
  );
  expect(await notices(threadId)).toHaveLength(1);
});

test("a host that registers during the forget keeps its husks and turns", async () => {
  const root = await admin();
  const { threadId, host, huskId, running, queued } = await goneHost();
  // The host registers after the forget has read the turns, before its
  // commit. On PGlite a real register waits for the transaction, also for
  // its token check, so the hub says "connected" from that point, as the
  // register sets it before its first await.
  const db = h.db as Db;
  const hub = h.app.services.hub;
  const original = db.transaction.bind(db);
  const isConnected = hub.isConnected.bind(hub);
  let raced = false;
  hub.isConnected = (id) => (raced && id === "host-1") || isConnected(id);
  db.transaction = (fn) =>
    original((tx) =>
      fn({
        ...tx,
        query: async (text, params) => {
          const rows = await tx.query(text, params);
          if (text.includes("t.husk_id = ANY")) raced = true;
          return rows as never;
        },
      }),
    ) as never;
  const reply = await forget(root, "host-1");
  db.transaction = original;
  hub.isConnected = isConnected;
  expect(raced).toBe(true);
  expect(reply.status).toBe(409);
  expect(reply.body.error.code).toBe("host-connected");
  expect(await husk(huskId)).toMatchObject({
    state: "running",
    host_id: "host-1",
  });
  expect((await turn(running))?.status).toBe("running");
  expect((await turn(queued))?.status).toBe("queued");
  expect(await notices(threadId)).toEqual([]);
  expect(
    await h.db.query("SELECT 1 FROM audit_log WHERE action = 'host.forgotten'"),
  ).toEqual([]);
  // The register then finds its husk known, and the turn goes on.
  await host.connect();
  await h.app.services.turns.idle();
  expect(
    h.lines.some((line) =>
      line.includes("host has a husk the control plane does not know"),
    ),
  ).toBe(false);
  expect((await turn(running))?.status).toBe("running");
});

test("the forget_host tool is for an admin's MCP token only, with the rules of the route", async () => {
  const { huskId, running } = await goneHost();
  const root = await admin();
  const alice = await activeUser(h, "carol");
  const tool = (caller: McpCaller, args: unknown) =>
    callTool(mcpTools(h.app.services), caller, "forget_host", args, () => {});
  const token = (userId: string): McpCaller => ({
    userId,
    scope: "send",
    tokenId: "test-token-id",
    tokenName: "test-token",
  });
  expect(
    (await tool(token(alice.id), { hostId: "host-1" })).structuredContent,
  ).toMatchObject({ error: { code: "forbidden" } });
  // An agent in a husk never forgets a host, also as an admin.
  expect(
    (
      await tool(
        {
          userId: root.id,
          scope: "send",
          husk: { huskId: "h", threadId: "t", turnId: "u" },
        } as McpCaller,
        { hostId: "host-1" },
      )
    ).structuredContent,
  ).toMatchObject({ error: { code: "forbidden" } });
  // A read token does not get the tool.
  expect(
    (
      await tool({ ...token(root.id), scope: "read" } as McpCaller, {
        hostId: "host-1",
      })
    ).structuredContent,
  ).toMatchObject({ error: { code: "forbidden" } });
  expect((await husk(huskId))?.state).toBe("running");

  expect(
    (await tool(token(root.id), { hostId: "host-none" })).structuredContent,
  ).toMatchObject({ error: { code: "not-found" } });
  await connectHost(h, "host-live");
  expect(
    (await tool(token(root.id), { hostId: "host-live" })).structuredContent,
  ).toMatchObject({ error: { code: "host-connected" } });

  const done = await tool(token(root.id), { hostId: "host-1" });
  expect(done.isError).toBeFalsy();
  expect(done.structuredContent).toEqual({ husks: 1, turns: 2 });
  expect((await husk(huskId))?.state).toBe("deleted");
  expect((await turn(running))?.status).toBe("failed");
  const audit = await h.db.query<{ details: Record<string, unknown> }>(
    "SELECT details FROM audit_log WHERE action = 'host.forgotten'",
  );
  expect(audit.map((row) => row.details)).toEqual([
    { hostId: "host-1", husks: 1, turns: 2, tokenId: "test-token-id" },
  ]);
});

test("a host that registers between the forget's commit and its last steps gets no pending job (#1013)", async () => {
  const root = await admin();
  const { host, huskId } = await goneHost();
  void h.app.services.hub.jobs.run("host-1", `wake:${huskId}:window`, {
    kind: "wake",
    huskId,
  });
  await until(() =>
    h.kvWrites.some((value) => value.includes(`wake:${huskId}:window`)),
  );
  // The host registers just after the forget commits, and its register
  // resends the pending jobs before the forget goes on.
  const db = h.db as Db;
  const jobs = h.app.services.hub.jobs;
  const original = db.transaction.bind(db);
  const resend = jobs.resendPending.bind(jobs);
  let resent: (() => void) | undefined;
  jobs.resendPending = async (id) => {
    await resend(id);
    resent?.();
  };
  let registered = false;
  db.transaction = (async (fn: (tx: Db) => Promise<unknown>) => {
    let isForget = false;
    const result = await original((tx) =>
      fn({
        ...tx,
        query: async (text, params) => {
          if (text.includes("UPDATE husks SET state = 'deleted', reason")) {
            isForget = true;
          }
          return (await tx.query(text, params)) as never;
        },
      }),
    );
    if (isForget && !registered) {
      registered = true;
      const done = new Promise<void>((resolve) => {
        resent = resolve;
      });
      await host.connect();
      await done;
    }
    return result;
  }) as never;
  const before = host.jobs.length;
  const reply = await forget(root, "host-1");
  db.transaction = original;
  jobs.resendPending = resend;
  expect(registered).toBe(true);
  expect(reply.status).toBe(200);
  await h.app.services.turns.idle();
  expect(host.jobs.slice(before).filter((job) => job.kind === "wake")).toEqual(
    [],
  );
  expect(await husk(huskId)).toMatchObject({ state: "deleted", host_id: null });
});

test("a spawn that fails after the forget leaves the husk deleted, with no retry (#1013)", async () => {
  const root = await admin();
  const { alice, threadId } = await ownThread();
  let failSpawn = false;
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
    host: {
      hold: (job) => job.kind === "spawn" && !failSpawn,
      fail: (job) =>
        failSpawn && job.kind === "spawn"
          ? { code: "internal", message: "disk full" }
          : undefined,
    },
  });
  const turnId = await send(alice, threadId);
  await until(() =>
    host.agent.runningJobIds.some((id) => id.startsWith("spawn:")),
  );
  const [row] = await h.db.query<{ id: string }>(
    "SELECT id FROM husks WHERE thread_id = $1",
    [threadId],
  );
  const huskId = row?.id as string;
  host.agent.disconnect();
  await until(() => !h.app.services.hub.isConnected("host-1"));
  expect((await forget(root, "host-1")).body).toEqual({ husks: 1, turns: 1 });
  expect(await husk(huskId)).toMatchObject({ state: "deleted", host_id: null });
  // The host comes back, and its held spawn fails. The spawn waiter still
  // waits, so it gets the error.
  await host.connect();
  failSpawn = true;
  const spawns = () =>
    [...host.agent.runs.keys()].filter((id) => id.startsWith("spawn:")).length;
  const before = spawns();
  host.agent.completeJobs();
  await until(
    async () =>
      (await h.app.services.hub.jobs.stored(`spawn:${huskId}`))?.result !==
      undefined,
  );
  await h.app.services.turns.idle();
  expect(await husk(huskId)).toMatchObject({ state: "deleted", host_id: null });
  expect(spawns()).toBe(before);
  expect(
    h.lines.some((line) => line.includes("spawn failed on a deleted husk")),
  ).toBe(true);
  expect((await turn(turnId))?.status).toBe("failed");
});

// PGlite has one connection, so a register cannot wait on the host row
// while the forget holds it. The server-postgres check runs this.
describe.skipIf(!process.env.HD_TEST_DATABASE_URL)(
  "the forget and connect race, on Postgres",
  () => {
    const REGISTER_UPDATE =
      "UPDATE hosts SET last_seen_at = now(), instance_kind = $2 WHERE id = $1";

    test("a register after the last check waits for the forget's commit, and gets no pending job (#1013)", async () => {
      const root = await admin();
      const { host, huskId } = await goneHost();
      void h.app.services.hub.jobs.run("host-1", `wake:${huskId}:race`, {
        kind: "wake",
        huskId,
      });
      await until(() =>
        h.kvWrites.some((value) => value.includes(`wake:${huskId}:race`)),
      );
      // The forget stops after its last check of the connection, in its
      // transaction, with the host row locked.
      const jobs = h.app.services.hub.jobs;
      const drop = jobs.dropPending.bind(jobs);
      let stopped = () => {};
      const atDrop = new Promise<void>((resolve) => {
        stopped = resolve;
      });
      let go = () => {};
      const goOn = new Promise<void>((resolve) => {
        go = resolve;
      });
      jobs.dropPending = async (id) => {
        stopped();
        await goOn;
        await drop(id);
      };
      const before = host.jobs.length;
      const reply = forget(root, "host-1");
      await atDrop;
      // The host registers now. Its write of the host row waits for the lock.
      await host.connect();
      await until(
        async () =>
          (
            await h.db.query(
              `SELECT 1 FROM pg_stat_activity
               WHERE application_name = current_setting('application_name')
                 AND wait_event_type = 'Lock'
                 AND query = $1`,
              [REGISTER_UPDATE],
            )
          ).length === 1,
      );
      go();
      expect((await reply).status).toBe(200);
      jobs.dropPending = drop;
      // The register goes on after the commit: the husk is unknown, and
      // no pending job goes to the host.
      await until(() =>
        h.lines.some((line) =>
          line.includes("host has a husk the control plane does not know"),
        ),
      );
      await h.app.services.turns.idle();
      expect(
        host.jobs.slice(before).filter((job) => job.kind === "wake"),
      ).toEqual([]);
      expect(await husk(huskId)).toMatchObject({
        state: "deleted",
        host_id: null,
      });
      expect(h.app.services.hub.isConnected("host-1")).toBe(true);
    });
  },
);
