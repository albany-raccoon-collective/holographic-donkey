import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  ENV_TOTAL_MAX_BYTES,
  ENV_VALUE_MAX_BYTES,
  type EnvAnswer,
  FakeHostAgent,
  type Job,
} from "@holographic-donkey/protocol";
import { BUILD_SECRETS_TOO_LARGE } from "./secrets.ts";
import { nestedBuildFailedReason } from "./templates.ts";
import {
  type ActiveUser,
  activeUser,
  addHost,
  connectHost,
  DEFAULT_HEAD,
  type Harness,
  hostSocket,
  readyTemplate,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";
import {
  HOST_TIMEOUT_REASON,
  NESTED_INCUS_NO_VM_HOST_REASON,
} from "./turns.ts";

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";
const NEW_HEAD = "b".repeat(40);

async function owner(name = "alice"): Promise<ActiveUser> {
  const user = await activeUser(h, name);
  h.github.reach.set(`${name}-gh`, [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await user.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state");
  await user.client.req(
    "GET",
    `/api/github/callback?code=${name}-gh-x&state=${state}`,
  );
  const saved = await user.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-test-not-real",
  });
  expect(saved.status).toBe(200);
  return user;
}

async function project(user: ActiveUser): Promise<string> {
  const reply = await user.client.req("POST", "/api/projects", { repo: REPO });
  expect(reply.status).toBe(201);
  return reply.body.project.id;
}

async function thread(user: ActiveUser, projectId: string): Promise<string> {
  const reply = await user.client.req("POST", "/api/threads", { projectId });
  expect(reply.status).toBe(201);
  return reply.body.thread.id;
}

const send = (user: ActiveUser, threadId: string) =>
  user.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId: crypto.randomUUID(),
    text: "Do the work",
  });

const turns = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}/turns`)).body.turns;

/** The job the control plane stored in Redis for a job ID. */
async function job(jobId: string): Promise<Job> {
  const text = await h.app.services.kv.get(`hd:job:${jobId}`);
  if (!text) throw new Error(`no job ${jobId}`);
  return JSON.parse(text).job;
}

const builds = (agent: { runs: Map<string, number> }) =>
  [...agent.runs.keys()].filter((id) => id.startsWith("build:"));
const spawns = (agent: { runs: Map<string, number> }) =>
  [...agent.runs.keys()].filter((id) => id.startsWith("spawn:"));

/**
 * Waits until a host has every job that the server started to send it
 * before this call. A job comes on the host socket after the HTTP reply that
 * caused it, so a count read directly after the reply can miss it. A probe
 * job goes through the same job queue and socket after those jobs, so when
 * the probe arrives, they have arrived too.
 */
async function delivered(
  hostId: string,
  agent: { runs: Map<string, number> },
): Promise<void> {
  const probe = `probe:${crypto.randomUUID()}`;
  void h.app.services.hub.jobs.run(hostId, probe, {
    kind: "exec",
    huskId: "probe",
    command: ["true"],
  });
  await until(() => agent.runs.has(probe));
}

const getTemplate = async (user: ActiveUser, projectId: string) =>
  (await user.client.req("GET", `/api/projects/${projectId}`)).body.project
    .template;

describe("template builds", () => {
  test("a new project builds once on each connected host, and its first turn waits for the template", async () => {
    const alice = await owner();
    const one = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const two = await connectHost(h, "host-2", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    await until(
      () => builds(one.agent).length === 1 && builds(two.agent).length === 1,
    );
    const built = await job(builds(one.agent)[0] as string);
    expect(built).toMatchObject({
      kind: "build-template",
      project: { id: projectId, repo: REPO, baseBranch: "main" },
      baseCommit: DEFAULT_HEAD,
      secretsVersion: 0,
    });
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "building",
      commit: DEFAULT_HEAD,
      builtAt: null,
      reason: null,
    });

    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(async () => {
      const [turn] = await turns(alice, threadId);
      return turn?.status === "queued" && turn.waiting === "template";
    });
    expect(spawns(one.agent)).toHaveLength(0);
    expect(spawns(two.agent)).toHaveLength(0);

    // The builds end; the turn spawns from the new template, with no new message.
    await until(async () => {
      one.agent.completeJobs();
      two.agent.completeJobs();
      return (await turns(alice, threadId))[0]?.status === "completed";
    });
    const [spawn] = [...spawns(one.agent), ...spawns(two.agent)];
    expect((await job(spawn as string)) as unknown).toMatchObject({
      template: `template-${projectId}-${DEFAULT_HEAD.slice(0, 12)}-s0`,
    });
    expect(builds(one.agent)).toHaveLength(1);
    expect(builds(two.agent)).toHaveLength(1);
    expect((await turns(alice, threadId))[0].waiting).toBeNull();
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "ready",
      builtAt: expect.any(String),
    });
  });

  test("a turn that waits for the template holds no room, and its spawn holds the room again (#601)", async () => {
    const alice = await owner();
    const one = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const hub = h.app.services.hub;
    const projectId = await project(alice);
    await until(() => builds(one.agent).length === 1);
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(async () => {
      const [turn] = await turns(alice, threadId);
      return turn?.status === "queued" && turn.waiting === "template";
    });
    const free = hub.capacity("host-1");
    if (!free) throw new Error("no capacity");
    const all = {
      size: {
        cpus: free.cpus.free,
        memoryMiB: free.memoryMiB.free,
        diskGiB: free.diskGiB.free,
      },
      gpus: 0,
    };
    /** A new connection of the fake host sends the same capacity report. */
    const report = async () => {
      const before = hub.capacity("host-1");
      await one.connect();
      await until(() => {
        const now = hub.capacity("host-1");
        return now !== undefined && now !== before;
      });
    };
    // No spawn runs during the wait, so a report frees the husk's room.
    expect(hub.place(all)).toBeUndefined();
    await report();
    expect(hub.place(all)).toBe("host-1");
    await report();
    // The build ends and the spawn starts: a report does not free its room.
    one.agent.completeJobs();
    await until(() => spawns(one.agent).length === 1);
    await report();
    expect(hub.place(all)).toBeUndefined();
    one.agent.completeJobs();
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    await report();
    expect(hub.place(all)).toBe("host-1");
  });

  test("a new project reads the base branch head once for all connected hosts", async () => {
    const alice = await owner();
    const one = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const two = await connectHost(h, "host-2", {
      host: { autoComplete: false },
    });
    h.github.headCalls.length = 0;
    h.github.heads.set(REPO, NEW_HEAD);
    const projectId = await project(alice);
    await until(
      () => builds(one.agent).length === 1 && builds(two.agent).length === 1,
    );
    expect(h.github.headCalls).toHaveLength(1);
    for (const agent of [one.agent, two.agent]) {
      expect(await job(builds(agent)[0] as string)).toMatchObject({
        project: { id: projectId },
        baseCommit: NEW_HEAD,
      });
    }
  });

  test("a build that ends while a spawn reads the templates starts no second build", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    await until(() => builds(host.agent).length === 1);
    // The build ends just after the spawn reads the ready templates, before
    // it decides (#276). On Postgres, another connection can commit there.
    const db = h.app.services.db;
    const query = db.query;
    db.query = (async (text: string, params?: unknown[]) => {
      const rows = await query(text, params);
      if (text.includes("state = 'ready'")) {
        db.query = query;
        host.agent.completeJobs();
        await until(
          async () => (await getTemplate(alice, projectId))?.state === "ready",
        );
      }
      return rows;
    }) as typeof query;
    // `choose` starts a build without waiting for it, so count the calls:
    // a job that is not sent yet is not on the host.
    const templates = h.app.services.templates;
    const build = templates.build;
    let calls = 0;
    templates.build = (...args) => {
      calls += 1;
      return build.apply(templates, args);
    };
    expect(await templates.choose(projectId, "host-1")).toBe("wait");
    templates.build = build;
    expect(calls).toBe(0);
  });

  test("a spawn during a rebuild uses the older ready template", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    await readyTemplate(h, projectId, "host-1", "tpl-old");
    const rebuilt = await alice.client.req(
      "POST",
      `/api/projects/${projectId}/rebuild`,
      {},
    );
    expect(rebuilt.status).toBe(202);
    expect(rebuilt.body.project.template.state).toBe("building");
    await until(() => builds(host.agent).length === 1);

    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(() => spawns(host.agent).length === 1);
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({ template: "tpl-old" });
  });

  test("a failed first build lets the husk spawn from HUSK_TEMPLATE, and the project shows why", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: {
        buildTemplate: () => ({
          ok: false,
          error: { code: "internal", message: ".agents/setup exited with 1" },
        }),
      },
    });
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({ template: "husk-template" });
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "failed",
      commit: DEFAULT_HEAD,
      reason: ".agents/setup exited with 1",
    });
    // One build: the next spawn does not build again.
    await send(alice, threadId);
    await until(async () =>
      (await turns(alice, threadId)).every(
        (turn: { status: string }) => turn.status === "completed",
      ),
    );
    expect(builds(host.agent)).toHaveLength(1);
  });

  test("a failed build masks project secrets in templates.reason (#299)", async () => {
    const projectValue = "probe-tpl-line1-not-real\nprobe-tpl-line2-not-real";
    const [, lineTwo] = projectValue.split("\n") as [string, string];
    const alice = await owner();
    const projectId = await project(alice);
    expect(
      (
        await alice.client.req(
          "PUT",
          `/api/projects/${projectId}/secrets/BUILD_TOKEN`,
          { value: projectValue },
        )
      ).status,
    ).toBe(200);
    await connectHost(h, "host-1", {
      host: {
        buildTemplate: () => ({
          ok: false,
          error: { code: "internal", message: `setup failed: ${lineTwo}` },
        }),
      },
    });
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "failed",
      reason: "setup failed: [secret]",
    });
    const [row] = await h.db.query<{ reason: string }>(
      "SELECT reason FROM templates WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1",
      [projectId],
    );
    expect(row?.reason).toBe("setup failed: [secret]");
    expect(row?.reason).not.toContain(lineTwo);
  });

  test("a no-template spawn failure builds a new template, and the turn waits and then starts", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    // The host has no templates, as after husk-base changed. It has room
    // for one husk and sends no new capacity report, so the second spawn
    // starts only if the first husk gave back its room (#446).
    const host = await connectHost(h, "host-1", {
      host: {
        templates: [],
        capacity: {
          cpus: { total: 4, free: 4 },
          memoryMiB: { total: 6000, free: 6000 },
          diskGiB: { total: 30, free: 30 },
          gpus: [],
        },
      },
    });
    const old = await readyTemplate(h, projectId, "host-1", "tpl-old");
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    const used = await Promise.all(
      spawns(host.agent).map(
        async (id) => ((await job(id)) as { template: string }).template,
      ),
    );
    expect(used).toEqual([
      "tpl-old",
      `template-${projectId}-${DEFAULT_HEAD.slice(0, 12)}-s0`,
    ]);
    expect(builds(host.agent)).toHaveLength(1);
    const rows = await h.db.query<{ id: string; state: string }>(
      "SELECT id, state FROM templates WHERE project_id = $1 ORDER BY created_at",
      [projectId],
    );
    expect(rows.map((row) => row.state)).toEqual(["gone", "ready"]);
    expect(rows[0]?.id).toBe(old);
    // The husk that never existed is gone; the thread has one running husk.
    const husks = await h.db.query<{ state: string }>(
      "SELECT state FROM husks WHERE thread_id = $1",
      [threadId],
    );
    expect(husks.map((husk) => husk.state)).toEqual(["running"]);
  });

  test("a build that never answers fails after its timeout, and the waiting turn spawns from HUSK_TEMPLATE", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.waiting === "template",
    );
    // The turn can wait before the build job gets to the host.
    await until(() => builds(host.agent).length === 1);
    const buildId = builds(host.agent)[0] as string;
    const templates = h.app.services.templates;

    // Before the timeout, nothing changes.
    h.advance(59 * 60 * 1000);
    await templates.expireBuilds();
    expect((await getTemplate(alice, projectId)).state).toBe("building");
    expect(spawns(host.agent)).toHaveLength(0);

    h.advance(2 * 60 * 1000);
    await templates.expireBuilds();
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "failed",
      reason: "The build did not finish in 60 minutes.",
    });
    expect(
      await host.agent.requestGithubToken(buildId, {
        repo: REPO,
        permission: "read",
      }),
    ).toMatchObject({ ok: false, error: { code: "no-active-turn" } });
    await until(() => spawns(host.agent).length === 1);
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({ template: "husk-template" });

    // The late build result changes nothing.
    await until(async () => {
      host.agent.completeJobs();
      return (await turns(alice, threadId))[0]?.status !== "queued";
    });
    await until(() => !host.agent.runningJobIds.includes(buildId));
    await h.app.services.turns.idle();
    expect((await getTemplate(alice, projectId)).state).toBe("failed");
  });

  test("POST /api/projects/:id/rebuild works for the owner and is 404 for another user", async () => {
    const alice = await owner();
    const bob = await activeUser(h, "bob");
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1");
    const denied = await bob.client.req(
      "POST",
      `/api/projects/${projectId}/rebuild`,
      {},
    );
    expect(denied.status).toBe(404);
    expect(builds(host.agent)).toHaveLength(0);
    const ok = await alice.client.req(
      "POST",
      `/api/projects/${projectId}/rebuild`,
      {},
    );
    expect(ok.status).toBe(202);
    await until(
      async () => (await getTemplate(alice, projectId))?.state === "ready",
    );
    expect(builds(host.agent)).toHaveLength(1);
  });
});

describe("re-point a project (#208)", () => {
  const MOVED = "new-org/renamed-repo";
  /** What alice's connection reaches after the repo moved to a new org. */
  const moved = (id = 9001) => [
    {
      id,
      repo: MOVED,
      private: true,
      defaultBranch: "main",
      installationId: 88,
    },
  ];
  const repoPoint = (user: ActiveUser, projectId: string, repo: string) =>
    user.client.req("PATCH", `/api/projects/${projectId}`, { repo });
  // Bun.SQL returns bigint columns as strings and PGlite as numbers; the
  // server reads both with Number().
  const stored = async (projectId: string) => {
    const [row] = await h.db.query(
      "SELECT repo, installation_id, github_repo_id, previous_repos FROM projects WHERE id = $1",
      [projectId],
    );
    if (!row) return row;
    const number = (value: unknown) => (value === null ? null : Number(value));
    return {
      ...row,
      installation_id: number(row.installation_id),
      github_repo_id: number(row.github_repo_id),
    };
  };

  test("the owner re-points to the same repo under a new name: the threads stay, the installation changes, and the template builds again from the new name", async () => {
    // Builds stay open, so the rebuild below can ask for a token.
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const alice = await owner();
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    await until(() => builds(host.agent).length === 1);
    host.agent.completeJobs();
    await until(
      async () => (await getTemplate(alice, projectId))?.state === "ready",
    );
    h.github.reach.set("alice-gh", moved());

    const reply = await repoPoint(alice, projectId, MOVED.toUpperCase());
    expect(reply.status).toBe(200);
    expect(reply.body.project.repo).toBe(MOVED);
    expect(await stored(projectId)).toMatchObject({
      repo: MOVED,
      installation_id: 88,
      github_repo_id: 9001,
      previous_repos: [REPO],
    });
    const threads = await alice.client.req("GET", `/api/threads/${threadId}`);
    expect(threads.status).toBe(200);
    expect(threads.body.thread.repo).toBe(MOVED);

    await until(() => builds(host.agent).length === 2);
    const rebuilt = builds(host.agent)[1] as string;
    expect(await job(rebuilt)).toMatchObject({
      kind: "build-template",
      project: { id: projectId, repo: MOVED },
    });
    // A build that clones from the old name gets a token for the new repo.
    const read = await host.agent.requestGithubToken(rebuilt, {
      repo: REPO,
      permission: "read",
    });
    expect(read).toMatchObject({ ok: true, kind: "github" });
    expect(h.github.minted.at(-1)).toEqual({
      installationId: 88,
      repo: MOVED,
      permission: "read",
    });
  });

  test("a re-point during a build builds once more from the new name after that build ends (#228)", async () => {
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const alice = await owner();
    const projectId = await project(alice);
    await until(() => builds(host.agent).length === 1);
    const first = builds(host.agent)[0] as string;
    expect(await job(first)).toMatchObject({ project: { repo: REPO } });

    h.github.reach.set("alice-gh", moved());
    expect((await repoPoint(alice, projectId, MOVED)).status).toBe(200);
    // One build per project per host at a time.
    await delivered("host-1", host.agent);
    expect(builds(host.agent)).toHaveLength(1);

    host.agent.completeJobs();
    await until(() => builds(host.agent).length === 2);
    expect(await job(builds(host.agent)[1] as string)).toMatchObject({
      project: { id: projectId, repo: MOVED },
      baseCommit: DEFAULT_HEAD,
    });
    // The second build has the new name: no third build.
    host.agent.completeJobs();
    await until(async () => {
      const rows = await h.db.query(
        "SELECT 1 FROM templates WHERE project_id = $1 AND state = 'building'",
        [projectId],
      );
      return rows.length === 0;
    });
    await delivered("host-1", host.agent);
    expect(builds(host.agent)).toHaveLength(2);
  });

  test("a re-point to another repo ID, by another user, or to a repo out of reach fails and changes nothing", async () => {
    const host = await connectHost(h, "host-1");
    const alice = await owner();
    const bob = await activeUser(h, "bob");
    const projectId = await project(alice);
    await until(() => builds(host.agent).length === 1);
    const before = await stored(projectId);

    h.github.reach.set("alice-gh", moved(4242));
    const other = await repoPoint(alice, projectId, MOVED);
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe("repo-mismatch");

    h.github.reach.set("alice-gh", moved());
    const notOwner = await repoPoint(bob, projectId, MOVED);
    expect(notOwner.status).toBe(404);

    const far = await repoPoint(alice, projectId, "someone/else");
    expect(far.status).toBe(403);
    expect(far.body.error.code).toBe("repo-not-reachable");

    expect(await stored(projectId)).toEqual(before);
    await h.app.services.turns.idle();
    expect(builds(host.agent)).toHaveLength(1);
  });

  test("a project without a saved repo ID saves the ID at its first re-point, and holds it after that", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    await h.db.query(
      "UPDATE projects SET github_repo_id = NULL WHERE id = $1",
      [projectId],
    );
    h.github.reach.set("alice-gh", moved(555));
    expect((await repoPoint(alice, projectId, MOVED)).status).toBe(200);
    expect(await stored(projectId)).toMatchObject({ github_repo_id: 555 });

    h.github.reach.set("alice-gh", [
      {
        id: 556,
        repo: "new-org/third",
        private: true,
        defaultBranch: "main",
        installationId: 88,
      },
    ]);
    const again = await repoPoint(alice, projectId, "new-org/third");
    expect(again.body.error.code).toBe("repo-mismatch");
  });
});

describe("base branch polling", () => {
  test("polling sends one conditional request per project, builds nothing on 304, and builds a new commit", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1");
    const used = await project(alice);
    await until(
      async () => (await getTemplate(alice, used))?.state === "ready",
    );
    await send(alice, await thread(alice, used));
    // A second project whose only thread was last used 8 days ago.
    const stale = await project(alice);
    const staleThread = await thread(alice, stale);
    await h.db.query("UPDATE threads SET created_at = $2 WHERE id = $1", [
      staleThread,
      new Date(h.clock.t - 8 * 24 * 3600 * 1000),
    ]);
    await until(() => builds(host.agent).length === 2);
    await until(
      async () => (await getTemplate(alice, stale))?.state === "ready",
    );

    const templates = h.app.services.templates;
    h.github.headCalls.length = 0;
    await templates.poll();
    expect(h.github.headCalls).toEqual([
      { repo: REPO, branch: "main", etag: `"${DEFAULT_HEAD}"` },
    ]);
    expect(builds(host.agent)).toHaveLength(2);

    h.github.heads.set(REPO, NEW_HEAD);
    h.github.headCalls.length = 0;
    await templates.poll();
    expect(h.github.headCalls).toHaveLength(1);
    await until(() => builds(host.agent).length === 3);
    const [newest] = builds(host.agent).slice(-1);
    expect(await job(newest as string)).toMatchObject({
      project: { id: used },
      baseCommit: NEW_HEAD,
    });
    await until(
      async () => (await getTemplate(alice, used))?.commit === NEW_HEAD,
    );
    // The older template is gone; one ready template is left on the host.
    // The build result marks the new template ready before it marks the
    // older one gone, so wait for both.
    await until(async () => {
      const ready = await h.db.query<{ base_commit: string }>(
        "SELECT base_commit FROM templates WHERE project_id = $1 AND state = 'ready'",
        [used],
      );
      return ready.length === 1 && ready[0]?.base_commit === NEW_HEAD;
    });
  });

  test("a branch move during a build builds the newest commit after it", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    await send(alice, await thread(alice, projectId));
    await until(() => builds(host.agent).length === 1);
    h.github.heads.set(REPO, NEW_HEAD);
    await h.app.services.templates.poll();
    // One build per project per host at a time.
    expect(builds(host.agent)).toHaveLength(1);
    host.agent.completeJobs();
    await until(() => builds(host.agent).length === 2);
    const [second] = builds(host.agent).slice(-1);
    expect(await job(second as string)).toMatchObject({ baseCommit: NEW_HEAD });
  });

  test("an error after a build ends still starts the turns that wait for the template", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(async () => {
      const [turn] = await turns(alice, threadId);
      return turn?.status === "queued" && turn.waiting === "template";
    });
    await until(() => builds(host.agent).length === 1);
    // The branch moves, so the end of the build starts a second build, and
    // that INSERT fails.
    h.github.heads.set(REPO, NEW_HEAD);
    await h.app.services.templates.poll();
    await h.db.exec(`
      CREATE FUNCTION fail_insert() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'probe142 insert failed'; END $$;
      CREATE TRIGGER fail_insert BEFORE INSERT ON templates
        FOR EACH ROW EXECUTE FUNCTION fail_insert();
    `);
    await until(async () => {
      host.agent.completeJobs();
      return spawns(host.agent).length === 1;
    });
    expect(h.lines.some((line) => line.includes("probe142"))).toBe(true);
    expect(builds(host.agent)).toHaveLength(1);
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({
      template: `template-${projectId}-${DEFAULT_HEAD.slice(0, 12)}-s0`,
    });
  });

  test("an error in the update that marks older templates gone also undoes the ready update", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    await connectHost(h, "host-1");
    const old = await readyTemplate(h, projectId, "host-1", "tpl-old");
    await h.db.exec(`
      CREATE FUNCTION fail_gone() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'probe142 gone failed'; END $$;
      CREATE TRIGGER fail_gone BEFORE UPDATE ON templates
        FOR EACH ROW WHEN (NEW.state = 'gone') EXECUTE FUNCTION fail_gone();
    `);
    const ok = await alice.client.req(
      "POST",
      `/api/projects/${projectId}/rebuild`,
      {},
    );
    expect(ok.status).toBe(202);
    await until(() => h.lines.some((line) => line.includes("probe142")));
    const rows = await h.db.query<{ id: string; state: string }>(
      "SELECT id, state FROM templates WHERE project_id = $1 ORDER BY created_at",
      [projectId],
    );
    expect(rows.map((row) => row.state)).toEqual(["ready", "building"]);
    expect(rows[0]?.id).toBe(old);
  });
});

describe("build tokens", () => {
  test("a build gets no token after its expires_at, also before the sweep fails it", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    await until(() => builds(host.agent).length === 1);
    const buildId = builds(host.agent)[0] as string;
    const read = () =>
      host.agent.requestGithubToken(buildId, {
        repo: REPO,
        permission: "read",
      });
    expect(await read()).toMatchObject({ ok: true });
    const minted = h.github.minted.length;

    // Past expires_at. The harness starts no sweep, and nothing calls expireBuilds.
    h.advance(60 * 60 * 1000 + 1);
    expect(await read()).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
    expect(h.github.minted).toHaveLength(minted);
    expect((await getTemplate(alice, projectId)).state).toBe("building");
  });

  test("a build gets only a read token for its repo, only from its host, and only while it runs", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const other = await connectHost(h, "host-2", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    await until(() => builds(host.agent).length === 1);
    const buildId = builds(host.agent)[0] as string;
    expect(buildId).toContain(":");

    const read = await host.agent.requestGithubToken(buildId, {
      repo: REPO,
      permission: "read",
    });
    expect(read).toMatchObject({
      ok: true,
      kind: "github",
      identity: { kind: "bot" },
    });
    expect(h.github.minted.at(-1)).toEqual({
      installationId: 77,
      repo: REPO,
      permission: "read",
    });
    const minted = h.github.minted.length;

    const refused = async (
      reply: Promise<unknown>,
      code: "no-active-turn" | "repo-not-allowed",
    ) => expect(await reply).toMatchObject({ ok: false, error: { code } });
    await refused(
      host.agent.requestGithubToken(buildId, {
        repo: "scratch-org/other-repo",
        permission: "read",
      }),
      "repo-not-allowed",
    );
    await refused(
      host.agent.requestGithubToken(buildId, {
        repo: REPO,
        permission: "write",
      }),
      "no-active-turn",
    );
    await refused(host.agent.requestTurnToken(buildId), "no-active-turn");
    await refused(
      other.agent.requestGithubToken(buildId, {
        repo: REPO,
        permission: "read",
      }),
      "no-active-turn",
    );
    await refused(
      host.agent.requestGithubToken("build:unknown", {
        repo: REPO,
        permission: "read",
      }),
      "no-active-turn",
    );

    // Wait on this build's own row. The project's template view shows the
    // newest build on any host, and host-2's build can end first (#324).
    host.agent.completeJobs();
    await until(async () => {
      const rows = await h.db.query<{ state: string }>(
        "SELECT state FROM templates WHERE build_job_id = $1",
        [buildId],
      );
      return rows[0]?.state === "ready";
    });
    await refused(
      host.agent.requestGithubToken(buildId, {
        repo: REPO,
        permission: "read",
      }),
      "no-active-turn",
    );
    expect(h.github.minted).toHaveLength(minted);
  });
});

describe("secrets for setup", () => {
  // Test values only.
  const PROJECT_VALUE = "probe97-project-value-not-real";
  const PERSONAL_VALUE = "probe97-personal-value-not-real";

  const putProject = (
    user: ActiveUser,
    projectId: string,
    name: string,
    value: string,
  ) =>
    user.client.req("PUT", `/api/projects/${projectId}/secrets/${name}`, {
      value,
    });

  const version = async (projectId: string) =>
    Number(
      (
        await h.db.query<{ secrets_version: number }>(
          "SELECT secrets_version FROM projects WHERE id = $1",
          [projectId],
        )
      )[0]?.secrets_version,
    );

  const notFound: EnvAnswer = {
    ok: false,
    error: { code: "husk-not-found", message: "This host has no such husk." },
  };

  test("a running build gets the project's secrets and no personal secret, only from its host and before it ends or expires", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const other = await connectHost(h, "host-2", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    expect(
      (await putProject(alice, projectId, "SHARED", PROJECT_VALUE)).status,
    ).toBe(200);
    expect(
      (await putProject(alice, projectId, "PROJECT_ONLY", "p2")).status,
    ).toBe(200);
    // The creator's personal secrets never go to setup, also with the same name.
    await alice.client.req("PUT", "/api/me/secrets/SHARED", {
      value: PERSONAL_VALUE,
    });
    await alice.client.req("PUT", "/api/me/secrets/PERSONAL_ONLY", {
      value: PERSONAL_VALUE,
    });
    await until(
      () => builds(host.agent).length === 1 && builds(other.agent).length === 1,
    );
    const buildId = builds(host.agent)[0] as string;
    expect(buildId).toContain(":");

    expect(await host.agent.requestEnv(buildId)).toEqual({
      ok: true,
      entries: [
        { name: "PROJECT_ONLY", value: "p2" },
        { name: "SHARED", value: PROJECT_VALUE },
      ],
      portalUrl: null,
      threadId: null,
    });
    const saved = await h.db.query<{ secrets_version: number }>(
      "SELECT secrets_version FROM templates WHERE build_job_id = $1",
      [buildId],
    );
    expect(Number(saved[0]?.secrets_version)).toBe(2);

    // Another host, or an unknown build ID.
    expect(await other.agent.requestEnv(buildId)).toEqual(notFound);
    expect(await host.agent.requestEnv("build:unknown")).toEqual(notFound);

    // Past expires_at, before the sweep fails the build.
    h.advance(60 * 60 * 1000 + 1);
    expect(await host.agent.requestEnv(buildId)).toEqual(notFound);
    h.advance(-(60 * 60 * 1000 + 1));
    expect((await host.agent.requestEnv(buildId)).ok).toBe(true);

    // A finished build.
    host.agent.completeJobs();
    await until(async () => {
      const rows = await h.db.query(
        "SELECT 1 FROM templates WHERE build_job_id = $1 AND state = 'ready'",
        [buildId],
      );
      return rows.length === 1;
    });
    expect(await host.agent.requestEnv(buildId)).toEqual(notFound);

    // host-2's build started before the secrets changed and never read
    // them, so its template is out of date and it builds once more.
    other.agent.completeJobs();
    await until(() => builds(other.agent).length === 2);
    expect(await job(builds(other.agent)[1] as string)).toMatchObject({
      secretsVersion: 2,
    });

    // No value in Redis (the build job and its result), the logs, or the audit log.
    const redis = h.kvWrites.join("\n");
    const logs = h.lines.join("\n");
    const audit = JSON.stringify(await h.db.query("SELECT * FROM audit_log"));
    expect(redis).toContain(buildId);
    expect(logs).toContain("env request refused");
    for (const value of [PROJECT_VALUE, PERSONAL_VALUE]) {
      expect(redis).not.toContain(value);
      expect(logs).not.toContain(value);
      expect(audit).not.toContain(value);
    }
  });

  test("adding, replacing, and deleting a project secret each increment the version; a personal secret does not", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    expect(await version(projectId)).toBe(0);
    await putProject(alice, projectId, "TOKEN", "one");
    expect(await version(projectId)).toBe(1);
    await putProject(alice, projectId, "TOKEN", "two");
    expect(await version(projectId)).toBe(2);
    const removed = await alice.client.req(
      "DELETE",
      `/api/projects/${projectId}/secrets/TOKEN`,
    );
    expect(removed.status).toBe(204);
    expect(await version(projectId)).toBe(3);
    // A refused change does not count.
    await putProject(alice, projectId, "HOME", "x");
    await alice.client.req("DELETE", `/api/projects/${projectId}/secrets/NONE`);
    await alice.client.req("PUT", "/api/me/secrets/TOKEN", { value: "x" });
    await alice.client.req("DELETE", "/api/me/secrets/TOKEN");
    expect(await version(projectId)).toBe(3);
  });

  test("a secret change sends one build with the new version to each connected host with a template", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const one = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const two = await connectHost(h, "host-2", {
      host: { autoComplete: false },
    });
    const none = await connectHost(h, "host-3", {
      host: { autoComplete: false },
    });
    await readyTemplate(h, projectId, "host-1", "tpl-1");
    await readyTemplate(h, projectId, "host-2", "tpl-2");

    await putProject(alice, projectId, "TOKEN", PROJECT_VALUE);
    await delivered("host-1", one.agent);
    await delivered("host-2", two.agent);
    await delivered("host-3", none.agent);
    expect(builds(one.agent)).toHaveLength(1);
    expect(builds(two.agent)).toHaveLength(1);
    expect(builds(none.agent)).toHaveLength(0);
    for (const agent of [one.agent, two.agent]) {
      expect(await job(builds(agent)[0] as string)).toMatchObject({
        kind: "build-template",
        baseCommit: DEFAULT_HEAD,
        secretsVersion: 1,
      });
    }
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "building",
      reason: "secrets-changed",
    });
    // A second change while the builds run starts no second build now.
    await putProject(alice, projectId, "TOKEN", "probe97-second-not-real");
    await delivered("host-1", one.agent);
    await delivered("host-2", two.agent);
    expect(builds(one.agent)).toHaveLength(1);
    expect(builds(two.agent)).toHaveLength(1);
  });

  test("a spawn while the only ready template is out of date waits with template, then spawns from the new template", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    await readyTemplate(h, projectId, "host-1", "tpl-old");
    // The change happens while no host is connected for the rebuild.
    await h.db.query(
      "UPDATE projects SET secrets_version = secrets_version + 1 WHERE id = $1",
      [projectId],
    );

    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(async () => {
      const [turn] = await turns(alice, threadId);
      return turn?.status === "queued" && turn.waiting === "template";
    });
    expect(spawns(host.agent)).toHaveLength(0);
    // The spawn started the rebuild.
    await until(() => builds(host.agent).length === 1);
    expect(await job(builds(host.agent)[0] as string)).toMatchObject({
      secretsVersion: 1,
    });

    await until(async () => {
      host.agent.completeJobs();
      return spawns(host.agent).length === 1;
    });
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({
      template: `template-${projectId}-${DEFAULT_HEAD.slice(0, 12)}-s1`,
    });
  });

  test("a failed rebuild after a secret change spawns from HUSK_TEMPLATE, never from the out-of-date template", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: {
        buildTemplate: () => ({
          ok: false,
          error: { code: "internal", message: ".agents/setup exited with 1" },
        }),
      },
    });
    await readyTemplate(h, projectId, "host-1", "tpl-old");
    await putProject(alice, projectId, "TOKEN", PROJECT_VALUE);
    await until(
      async () => (await getTemplate(alice, projectId))?.state === "failed",
    );
    expect(builds(host.agent)).toHaveLength(1);

    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    const used = await Promise.all(
      spawns(host.agent).map(
        async (id) => ((await job(id)) as { template: string }).template,
      ),
    );
    expect(used).toEqual(["husk-template"]);
    // The failed build is the newest: the spawn starts no other build.
    expect(builds(host.agent)).toHaveLength(1);
  });

  test("a secret change after a build read the secrets makes its template out of date, and builds once more", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    await readyTemplate(h, projectId, "host-1", "tpl-old");
    await putProject(alice, projectId, "TOKEN", "probe97-first-not-real");
    await delivered("host-1", host.agent);
    expect(builds(host.agent)).toHaveLength(1);
    const first = builds(host.agent)[0] as string;
    expect((await host.agent.requestEnv(first)).ok).toBe(true);

    await putProject(alice, projectId, "TOKEN", PROJECT_VALUE);
    await delivered("host-1", host.agent);
    expect(builds(host.agent)).toHaveLength(1);
    host.agent.completeJobs();
    await until(() => builds(host.agent).length === 2);
    const second = builds(host.agent)[1] as string;
    expect(await job(second)).toMatchObject({
      baseCommit: DEFAULT_HEAD,
      secretsVersion: 2,
    });
    const rows = await h.db.query<{ state: string; secrets_version: number }>(
      "SELECT state, secrets_version FROM templates WHERE build_job_id = $1",
      [first],
    );
    expect(rows[0]?.state).toBe("ready");
    expect(Number(rows[0]?.secrets_version)).toBe(1);
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "building",
      reason: "secrets-changed",
    });

    // A spawn now waits: the first build's template is out of date.
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.waiting === "template",
    );
    expect(spawns(host.agent)).toHaveLength(0);
    expect((await host.agent.requestEnv(second)).ok).toBe(true);
    await until(async () => {
      host.agent.completeJobs();
      return spawns(host.agent).length === 1;
    });
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({
      template: `template-${projectId}-${DEFAULT_HEAD.slice(0, 12)}-s2`,
    });
    // The second build read the newest secrets: no third build.
    await delivered("host-1", host.agent);
    expect(builds(host.agent)).toHaveLength(2);
  });

  test("at ENV_TOTAL_MAX_BYTES a build gets its secrets; one byte over fails the build, shows the reason, and spawns waiting turns from HUSK_TEMPLATE", async () => {
    expect(ENV_TOTAL_MAX_BYTES).toBe(1_048_576);
    const alice = await owner();
    const projectId = await project(alice);

    // 15 secrets of 3 + 65,536 = 65,539 bytes (983,085 bytes) plus P15 (3
    // bytes name + 65,488 bytes value = 65,491 bytes) = 1,048,576 bytes.
    // "é" is 2 UTF-8 bytes and 1 UTF-16 code unit, so counting string lengths
    // instead of UTF-8 bytes fails at the boundary.
    const full = "p".repeat(ENV_VALUE_MAX_BYTES);
    for (let i = 0; i < 15; i++) {
      const name = `P${String(i).padStart(2, "0")}`;
      expect((await putProject(alice, projectId, name, full)).status).toBe(200);
    }
    const lastValue = (extra: number) => `é${"p".repeat(65_486 + extra)}`;
    const total = (extra: number) =>
      15 * (3 + ENV_VALUE_MAX_BYTES) +
      Buffer.byteLength("P15") +
      Buffer.byteLength(lastValue(extra));
    expect(total(0)).toBe(ENV_TOTAL_MAX_BYTES);
    expect(total(1)).toBe(ENV_TOTAL_MAX_BYTES + 1);
    expect(
      (await putProject(alice, projectId, "P15", lastValue(0))).status,
    ).toBe(200);

    // A reserved name stored before it became reserved does not count toward
    // the cap, and personal secrets do not go to setup or count toward it.
    await h.db.query(
      "INSERT INTO secrets (id, scope, owner_id, name, value_sealed, updated_by) VALUES ($1, 'project', $2, 'PS1', $3, $4)",
      [
        crypto.randomUUID(),
        projectId,
        await h.app.services.box.seal(
          "probe-reserved-not-real",
          `secret:project:${projectId}:PS1`,
        ),
        alice.id,
      ],
    );
    expect(
      (
        await alice.client.req("PUT", "/api/me/secrets/PERSONAL", {
          value: full,
        })
      ).status,
    ).toBe(200);

    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    expect(
      (await alice.client.req("POST", `/api/projects/${projectId}/rebuild`, {}))
        .status,
    ).toBe(202);
    await until(() => builds(host.agent).length === 1);
    const first = builds(host.agent)[0] as string;

    // Exactly 1 MiB: the build gets all 16 project secrets and finishes ready.
    const atCap = await host.agent.requestEnv(first);
    expect(atCap.ok && atCap.entries.length).toBe(16);
    host.agent.completeJobs();
    await until(
      async () => (await getTemplate(alice, projectId))?.state === "ready",
    );

    // One byte over 1 MiB: the save works and starts a rebuild.
    expect(
      (await putProject(alice, projectId, "P15", lastValue(1))).status,
    ).toBe(200);
    await until(() => builds(host.agent).length === 2);
    const second = builds(host.agent)[1] as string;

    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.waiting === "template",
    );
    expect(spawns(host.agent)).toHaveLength(0);

    // env.request refuses the secrets and fails the template before setup runs.
    const refused = await host.agent.requestEnv(second);
    expect(refused).toEqual({
      ok: false,
      error: { code: "unavailable", message: BUILD_SECRETS_TOO_LARGE },
    });
    const failed = await getTemplate(alice, projectId);
    expect(failed).toMatchObject({
      state: "failed",
      commit: DEFAULT_HEAD,
      builtAt: expect.any(String),
      reason:
        "The project secrets are over 1 MiB, so .agents/setup did not run.",
    });
    for (const leak of ["P00", "P15", "PS1", "é"]) {
      expect(failed.reason).not.toContain(leak);
    }

    // Waiting turns spawn from HUSK_TEMPLATE right away.
    await until(() => spawns(host.agent).length === 1);
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({ template: "husk-template" });

    // A late job result from the host cannot overwrite the failed reason or
    // mark the template ready.
    host.agent.completeJobs();
    await until(() => !host.agent.runningJobIds.includes(second));
    await h.app.services.turns.idle();
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "failed",
      reason: BUILD_SECRETS_TOO_LARGE,
    });

    // Under the cap again: deleting P15 starts a build that gets 15 secrets.
    expect(
      (
        await alice.client.req(
          "DELETE",
          `/api/projects/${projectId}/secrets/P15`,
        )
      ).status,
    ).toBe(204);
    await until(() => builds(host.agent).length === 3);
    const third = builds(host.agent)[2] as string;
    const recovered = await host.agent.requestEnv(third);
    expect(recovered.ok && recovered.entries.length).toBe(15);
  });
});

describe("templates.prune", () => {
  const remove = async (user: ActiveUser, projectId: string) => {
    const reply = await user.client.req("DELETE", `/api/projects/${projectId}`);
    expect(reply.status).toBe(204);
  };

  test("a host that registers gets every deleted project, newest first, after register.accepted", async () => {
    const alice = await owner();
    const live = await project(alice);
    const older = await project(alice);
    const newer = await project(alice);
    await remove(alice, older);
    h.advance(1000);
    await remove(alice, newer);

    const host = await connectHost(h, "host-1");
    expect(host.reply.type).toBe("register.accepted");
    // Each frame is a separate WebSocket message, so a prune sent before
    // register.accepted would already be recorded here.
    expect(host.agent.templatePrunes).toEqual([]);
    await until(() => host.agent.templatePrunes.length === 1);
    expect(host.agent.templatePrunes).toEqual([[newer, older]]);
    expect(host.agent.templatePrunes.flat()).not.toContain(live);
  });

  test("a delete goes to each connected host, and an offline host gets it at its next registration", async () => {
    const alice = await owner();
    const live = await project(alice);
    const gone = await project(alice);
    const online = [
      await connectHost(h, "host-1"),
      await connectHost(h, "host-2"),
    ];
    const offline = await connectHost(h, "host-3");
    const all = [...online, offline];
    await until(() => all.every((host) => host.agent.templatePrunes.length));
    for (const host of all) expect(host.agent.templatePrunes).toEqual([[]]);
    offline.agent.disconnect();
    await until(() => !h.app.services.hub.isConnected("host-3"));

    await remove(alice, gone);
    await until(() =>
      online.every((host) => host.agent.templatePrunes.length === 2),
    );
    for (const host of online) {
      expect(host.agent.templatePrunes).toEqual([[], [gone]]);
    }
    expect(offline.agent.templatePrunes).toEqual([[]]);

    await offline.connect();
    await until(() => offline.agent.templatePrunes.length === 2);
    expect(offline.agent.templatePrunes).toEqual([[], [gone]]);
    for (const host of online)
      expect(host.agent.templatePrunes).toHaveLength(2);
    expect(
      all.flatMap((host) => host.agent.templatePrunes.flat()),
    ).not.toContain(live);
  });

  test("a delete while a host registers reaches the host after register.accepted", async () => {
    const alice = await owner();
    const gone = await project(alice);
    // Hold the hub's last_seen_at update, the await inside registration.
    let held!: () => void;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const query = h.db.query.bind(h.db);
    h.db.query = (async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("UPDATE hosts SET last_seen_at")) {
        held();
        await released;
      }
      return query(sql, params);
    }) as typeof h.db.query;

    const token = await addHost(h, "host-1");
    const transport = await hostSocket(h, token);
    const agent = new FakeHostAgent({ hostId: "host-1" });
    const reply = agent.connect(transport);
    const types: string[] = [];
    const receive = transport.onFrame;
    transport.onFrame = (frame) => {
      if (typeof frame === "string") types.push(JSON.parse(frame).type);
      receive?.(frame);
    };
    await holding;
    await remove(alice, gone);
    release();
    expect((await reply).type).toBe("register.accepted");
    await until(() => agent.templatePrunes.length === 2);
    expect(types.filter((type) => type !== "heartbeat")).toEqual([
      "register.accepted",
      "templates.prune",
      "templates.prune",
    ]);
    expect(agent.templatePrunes).toEqual([[gone], [gone]]);
    agent.disconnect();
  });

  test("with more than 10000 deleted projects, a host gets the newest 10000", async () => {
    const alice = await activeUser(h, "alice");
    const insert = (deletedAt: Date | null, count: number) =>
      h.db.query(
        `INSERT INTO projects (id, owner_user_id, repo, base_branch, husk_size, github_identity, deleted_at)
         SELECT gen_random_uuid()::text, $1, 'o/r', 'main', '{}'::jsonb, 'creator',
                $2::timestamptz - make_interval(secs => g)
         FROM generate_series(1, $3::int) g`,
        [alice.id, deletedAt, count],
      );
    await insert(new Date(h.clock.t), 10_001);
    await insert(null, 1);
    const ids = async (sql: string) =>
      (await h.db.query(sql)).map((row) => row.id as string);
    const [live] = await ids(
      "SELECT id FROM projects WHERE deleted_at IS NULL",
    );
    const [newest] = await ids(
      "SELECT id FROM projects WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 1",
    );
    const [oldest] = await ids(
      "SELECT id FROM projects WHERE deleted_at IS NOT NULL ORDER BY deleted_at LIMIT 1",
    );

    const host = await connectHost(h, "host-1");
    await until(() => host.agent.templatePrunes.length === 1);
    const [list] = host.agent.templatePrunes;
    expect(list).toHaveLength(10_000);
    expect(list?.[0]).toBe(newest as string);
    expect(list).not.toContain(oldest as string);
    expect(list).not.toContain(live as string);
  });
});

describe("nested Incus (#422)", () => {
  const NESTED_SIZE = { cpus: 4, memoryMiB: 8192, diskGiB: 30 };
  const patch = (user: ActiveUser, projectId: string, input: object) =>
    user.client.req("PATCH", `/api/projects/${projectId}`, input);
  const spawnJob = async (agent: { runs: Map<string, number> }) =>
    (await job(spawns(agent)[0] as string)) as unknown;

  test("with the setting off, the project keeps the default size, and its build and spawn send nestedIncus false", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1");
    const reply = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
    });
    expect(reply.body.project).toMatchObject({
      nestedIncus: false,
      huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
    });
    const projectId = reply.body.project.id;
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(() => spawns(host.agent).length === 1);
    expect(await job(builds(host.agent)[0] as string)).toMatchObject({
      project: { nestedIncus: false },
    });
    expect(await spawnJob(host.agent)).toMatchObject({
      project: { nestedIncus: false },
      size: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
    });
  });

  test("a project made with the setting on gets the nested size, and its build and spawn send nestedIncus true", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1");
    const reply = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
      nestedIncus: true,
    });
    expect(reply.status).toBe(201);
    expect(reply.body.project).toMatchObject({
      nestedIncus: true,
      huskSize: NESTED_SIZE,
    });
    const projectId = reply.body.project.id;
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(() => spawns(host.agent).length === 1);
    expect(await job(builds(host.agent)[0] as string)).toMatchObject({
      kind: "build-template",
      project: { nestedIncus: true, huskSize: NESTED_SIZE },
    });
    expect(await spawnJob(host.agent)).toMatchObject({
      project: { nestedIncus: true },
      size: NESTED_SIZE,
    });
  });

  test("an explicit size wins over the nested size", async () => {
    const alice = await owner();
    const size = { cpus: 3, memoryMiB: 6144, diskGiB: 25 };
    const reply = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
      nestedIncus: true,
      huskSize: size,
    });
    expect(reply.body.project).toMatchObject({
      nestedIncus: true,
      huskSize: size,
    });
    const changed = await patch(alice, reply.body.project.id, {
      nestedIncus: false,
    });
    expect(changed.body.project).toMatchObject({
      nestedIncus: false,
      huskSize: size,
    });
  });

  test("turning the setting on raises each part of the size to the nested size, rebuilds, and a spawn never copies the template built without it", async () => {
    const alice = await owner();
    const created = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
      huskSize: { cpus: 8, memoryMiB: 4096, diskGiB: 20 },
    });
    const projectId = created.body.project.id;
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    await readyTemplate(h, projectId, "host-1", "tpl-plain");
    const on = await patch(alice, projectId, { nestedIncus: true });
    expect(on.status).toBe(200);
    expect(on.body.project).toMatchObject({
      nestedIncus: true,
      huskSize: { cpus: 8, memoryMiB: 8192, diskGiB: 30 },
    });
    await until(() => builds(host.agent).length === 1);
    expect(await job(builds(host.agent)[0] as string)).toMatchObject({
      project: { nestedIncus: true },
    });

    // The rebuild runs, and the only ready template has no Incus.
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(async () => {
      const [turn] = await turns(alice, threadId);
      return turn?.status === "queued" && turn.waiting === "template";
    });
    expect(spawns(host.agent)).toHaveLength(0);
    await until(async () => {
      host.agent.completeJobs();
      return spawns(host.agent).length === 1;
    });
    expect(await spawnJob(host.agent)).toMatchObject({
      template: `template-${projectId}-${DEFAULT_HEAD.slice(0, 12)}-s0`,
      project: { nestedIncus: true },
    });
  });

  test("turning the setting off keeps the size and rebuilds; the same value does not rebuild", async () => {
    const alice = await owner();
    const created = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
      nestedIncus: true,
    });
    const projectId = created.body.project.id;
    const host = await connectHost(h, "host-1");
    await readyTemplate(h, projectId, "host-1", "tpl-nested");
    await h.db.query(
      "UPDATE templates SET nested_incus = true WHERE project_id = $1",
      [projectId],
    );
    const same = await patch(alice, projectId, { nestedIncus: true });
    expect(same.status).toBe(200);
    await delivered("host-1", host.agent);
    expect(builds(host.agent)).toHaveLength(0);

    const off = await patch(alice, projectId, { nestedIncus: false });
    expect(off.body.project).toMatchObject({
      nestedIncus: false,
      huskSize: NESTED_SIZE,
    });
    await until(() => builds(host.agent).length === 1);
    expect(await job(builds(host.agent)[0] as string)).toMatchObject({
      project: { nestedIncus: false },
    });
  });

  test("only the owner can change the setting: another user gets 404, and nothing changes or builds", async () => {
    const alice = await owner();
    const bob = await owner("bob");
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1");
    await readyTemplate(h, projectId, "host-1", "tpl-plain");
    const denied = await patch(bob, projectId, { nestedIncus: true });
    expect(denied.status).toBe(404);
    await delivered("host-1", host.agent);
    expect(builds(host.agent)).toHaveLength(0);
    expect(
      (await alice.client.req("GET", `/api/projects/${projectId}`)).body
        .project,
    ).toMatchObject({
      nestedIncus: false,
      huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
    });
  });

  test("a build resent after a host registers keeps the setting it started with, and the build after it uses the project's", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    // A build that started with the setting on; the project has it off now.
    const id = crypto.randomUUID();
    await h.db.query(
      `INSERT INTO templates (id, project_id, host_id, base_commit, build_job_id, state, expires_at, secrets_version, repo, nested_incus)
       VALUES ($1, $2, 'host-1', $3, $4, 'building', $5, 0, $6, true)`,
      [
        id,
        projectId,
        DEFAULT_HEAD,
        `build:${id}`,
        new Date(h.clock.t + 60 * 60 * 1000),
        REPO,
      ],
    );
    await h.app.services.templates.hostRegistered("host-1");
    await until(() => host.agent.runs.has(`build:${id}`));
    expect(await job(`build:${id}`)).toMatchObject({
      project: { nestedIncus: true },
    });
    host.agent.completeJobs();
    await until(async () => {
      const rows = await h.db.query(
        "SELECT 1 FROM templates WHERE project_id = $1 AND state = 'building' AND nested_incus = false",
        [projectId],
      );
      return rows.length === 1;
    });
  });

  test("a change during a build builds once more with the new setting when the build ends", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    await until(() => builds(host.agent).length === 1);
    expect((await patch(alice, projectId, { nestedIncus: true })).status).toBe(
      200,
    );
    // The build runs, so the change starts no second build yet.
    await delivered("host-1", host.agent);
    expect(builds(host.agent)).toHaveLength(1);
    host.agent.completeJobs();
    await until(() => builds(host.agent).length === 2);
    expect(await job(builds(host.agent)[1] as string)).toMatchObject({
      project: { nestedIncus: true },
    });
    expect(await job(builds(host.agent)[0] as string)).toMatchObject({
      project: { nestedIncus: false },
    });
  });
});

describe("nested Incus template builds only on VM hosts (#822)", () => {
  const both = async () => ({
    vm: await connectHost(h, "host-v", { host: { instanceKind: "vm" } }),
    container: await connectHost(h, "host-c", {
      host: { instanceKind: "container" },
    }),
  });
  const create = async (user: ActiveUser, nestedIncus: boolean) => {
    const reply = await user.client.req("POST", "/api/projects", {
      repo: REPO,
      nestedIncus,
    });
    expect(reply.status).toBe(201);
    return reply.body.project.id as string;
  };
  /** Waits until no build of the project runs, and gives each template's host and state. */
  const settled = async (projectId: string) => {
    const rows = async () =>
      await h.db.query(
        "SELECT host_id, state FROM templates WHERE project_id = $1 ORDER BY host_id, created_at",
        [projectId],
      );
    await until(async () =>
      (await rows()).every((row) => row.state !== "building"),
    );
    return rows();
  };

  test("a new nested project builds only on the VM host", async () => {
    const alice = await owner();
    const { vm, container } = await both();
    const projectId = await create(alice, true);
    await until(() => builds(vm.agent).length === 1);
    await delivered("host-c", container.agent);
    await delivered("host-v", vm.agent);
    expect(builds(container.agent)).toEqual([]);
    expect(builds(vm.agent)).toHaveLength(1);
    expect(await settled(projectId)).toEqual([
      { host_id: "host-v", state: "ready" },
    ]);
  });

  test("a new plain project builds on the VM host and on the container host", async () => {
    const alice = await owner();
    const { vm, container } = await both();
    const projectId = await create(alice, false);
    await until(
      () =>
        builds(vm.agent).length === 1 && builds(container.agent).length === 1,
    );
    expect(await settled(projectId)).toEqual([
      { host_id: "host-c", state: "ready" },
      { host_id: "host-v", state: "ready" },
    ]);
  });

  test("turning nested Incus on rebuilds only on the VM host", async () => {
    const alice = await owner();
    const { vm, container } = await both();
    const projectId = await create(alice, false);
    await until(
      () =>
        builds(vm.agent).length === 1 && builds(container.agent).length === 1,
    );
    await settled(projectId);
    const changed = await alice.client.req(
      "PATCH",
      `/api/projects/${projectId}`,
      { nestedIncus: true },
    );
    expect(changed.status).toBe(200);
    // A build that ends can start one more valid build, so the VM host can
    // get more than 2 builds (#912).
    await until(() => builds(vm.agent).length >= 2);
    await settled(projectId);
    await delivered("host-c", container.agent);
    expect(builds(container.agent)).toHaveLength(1);
    expect(builds(vm.agent).length).toBeGreaterThanOrEqual(2);
    // The newest rebuild on the VM host has nested Incus on.
    expect(await job(builds(vm.agent).at(-1) as string)).toMatchObject({
      project: { nestedIncus: true },
    });
  });

  test("a turn that waits for its template on a container host fails when nested Incus turns on, and does not stay queued", async () => {
    const alice = await owner();
    // The builds run until the test ends them.
    const container = await connectHost(h, "host-c", {
      host: {
        instanceKind: "container",
        hold: (job) => job.kind === "build-template",
      },
    });
    const projectId = await create(alice, false);
    const threadId = await thread(alice, projectId);
    expect((await send(alice, threadId)).status).toBe(202);
    await until(
      async () => (await turns(alice, threadId))[0]?.waiting === "template",
    );
    const [creating] = await h.db.query(
      "SELECT id, host_id, state FROM husks WHERE thread_id = $1",
      [threadId],
    );
    expect(creating).toMatchObject({ host_id: "host-c", state: "creating" });
    const changed = await alice.client.req(
      "PATCH",
      `/api/projects/${projectId}`,
      { nestedIncus: true },
    );
    expect(changed.status).toBe(200);
    // The plain build ends. Its template does not fit the nested project,
    // and no nested build can start on the container host.
    container.agent.completeJobs();
    let turn: { status: string; reason: string | null } | undefined;
    await until(async () => {
      [turn] = await turns(alice, threadId);
      return turn?.status !== "queued";
    });
    expect(turn).toMatchObject({
      status: "failed",
      reason: NESTED_INCUS_NO_VM_HOST_REASON,
    });
    // The creating husk is gone, and no spawn went to the host.
    expect(
      await h.db.query("SELECT id FROM husks WHERE id = $1", [creating?.id]),
    ).toEqual([]);
    await delivered("host-c", container.agent);
    expect(spawns(container.agent)).toEqual([]);
    expect(builds(container.agent)).toHaveLength(1);
  });

  test("a secret change of a nested project rebuilds only on the VM host", async () => {
    const alice = await owner();
    const { vm, container } = await both();
    const projectId = await create(alice, false);
    await until(
      () =>
        builds(vm.agent).length === 1 && builds(container.agent).length === 1,
    );
    await settled(projectId);
    // Turned on with the old templates on both hosts, then a secret change.
    await h.db.query("UPDATE projects SET nested_incus = true WHERE id = $1", [
      projectId,
    ]);
    await h.app.services.templates.secretsChanged(projectId);
    // A build that ends can start one more valid build, so the VM host can
    // get more than 2 builds (#912).
    await until(() => builds(vm.agent).length >= 2);
    await settled(projectId);
    await delivered("host-c", container.agent);
    expect(builds(container.agent)).toHaveLength(1);
    // The newest template on the VM host becomes ready, with nested Incus
    // on. A wait, not one read: `settled` can return before the build that
    // ended starts one more build (#912).
    let newest: unknown;
    await until(async () => {
      [newest] = await h.db.query(
        "SELECT state, nested_incus FROM templates WHERE project_id = $1 AND host_id = 'host-v' ORDER BY created_at DESC LIMIT 1",
        [projectId],
      );
      return (newest as { state?: string } | undefined)?.state === "ready";
    });
    expect(newest).toEqual({ state: "ready", nested_incus: true });
    await delivered("host-c", container.agent);
    expect(builds(container.agent)).toHaveLength(1);
  });
});

describe("nested Incus only on VM hosts (#809)", () => {
  /** A capacity report with this much free memory. */
  const room = (memoryFree: number) => ({
    cpus: { total: 16, free: 16 },
    memoryMiB: { total: 65536, free: memoryFree },
    diskGiB: { total: 500, free: 500 },
    gpus: [],
  });
  const nestedProject = async (user: ActiveUser) => {
    const reply = await user.client.req("POST", "/api/projects", {
      repo: REPO,
      nestedIncus: true,
    });
    expect(reply.status).toBe(201);
    return reply.body.project.id as string;
  };
  const ended = async (user: ActiveUser, threadId: string) => {
    let turn: { status: string; reason: string | null } | undefined;
    await until(async () => {
      [turn] = await turns(user, threadId);
      return turn?.status === "failed" || turn?.status === "succeeded";
    });
    return turn;
  };

  test("a nested project goes to the VM host, also when a container host has more room", async () => {
    const alice = await owner();
    const container = await connectHost(h, "host-c", {
      host: { instanceKind: "container", capacity: room(60000) },
    });
    const vm = await connectHost(h, "host-v", {
      host: { instanceKind: "vm", capacity: room(20000) },
    });
    const nested = await thread(alice, await nestedProject(alice));
    expect((await send(alice, nested)).status).toBe(202);
    await until(() => spawns(vm.agent).length === 1);
    // The plain project goes to the container host, which has more room.
    const plain = await thread(alice, await project(alice));
    expect((await send(alice, plain)).status).toBe(202);
    await until(() => spawns(container.agent).length === 1);
    await delivered("host-c", container.agent);
    await delivered("host-v", vm.agent);
    expect(spawns(vm.agent)).toHaveLength(1);
    expect(spawns(container.agent)).toHaveLength(1);
    const husks = await h.db.query(
      "SELECT thread_id, host_id FROM husks ORDER BY host_id",
    );
    expect(husks).toEqual([
      { thread_id: plain, host_id: "host-c" },
      { thread_id: nested, host_id: "host-v" },
    ]);
  });

  test("with only container hosts, a nested turn fails at once with the reason, and a plain turn runs", async () => {
    const alice = await owner();
    const container = await connectHost(h, "host-c", {
      host: { instanceKind: "container" },
    });
    const nested = await thread(alice, await nestedProject(alice));
    expect((await send(alice, nested)).status).toBe(202);
    expect(await ended(alice, nested)).toMatchObject({
      status: "failed",
      reason: NESTED_INCUS_NO_VM_HOST_REASON,
    });
    expect(NESTED_INCUS_NO_VM_HOST_REASON).toContain("nested Incus");
    expect(NESTED_INCUS_NO_VM_HOST_REASON).toContain("Container hosts");
    const plain = await thread(alice, await project(alice));
    expect((await send(alice, plain)).status).toBe(202);
    await until(() => spawns(container.agent).length === 1);
    await delivered("host-c", container.agent);
    expect(spawns(container.agent)).toHaveLength(1);
    const husks = await h.db.query("SELECT thread_id FROM husks");
    expect(husks).toEqual([{ thread_id: plain }]);
  });

  test("with no host at all, a nested turn waits for room, as any turn does", async () => {
    const alice = await owner();
    const nested = await thread(alice, await nestedProject(alice));
    expect((await send(alice, nested)).status).toBe(202);
    await until(
      async () => (await turns(alice, nested))[0]?.waiting === "room",
    );
    // A VM host comes online, and the waiting turn gets a husk there.
    const vm = await connectHost(h, "host-v", { host: { instanceKind: "vm" } });
    await until(() => spawns(vm.agent).length === 1);
  });

  test("with the VM host full, a nested turn waits for room, and an idle husk on a container host is not evicted", async () => {
    const alice = await owner();
    const vm = await connectHost(h, "host-v", {
      host: { instanceKind: "vm", capacity: room(0) },
    });
    const container = await connectHost(h, "host-c", {
      host: { instanceKind: "container", capacity: room(0) },
    });
    // An idle paused husk of a plain thread on the container host, out of
    // the eviction window, so an eviction there would stop it.
    const plain = await thread(alice, await project(alice));
    const old = new Date(h.clock.t - 24 * 60 * 60 * 1000);
    await h.db.query(
      `INSERT INTO husks (id, thread_id, host_id, state, last_work_at, last_interaction_at)
       VALUES ('idle-husk', $1, 'host-c', 'paused', $2, $2)`,
      [plain, old],
    );
    const nested = await thread(alice, await nestedProject(alice));
    expect((await send(alice, nested)).status).toBe(202);
    await until(
      async () => (await turns(alice, nested))[0]?.waiting === "room",
    );
    await h.app.services.turns.idle();
    await delivered("host-c", container.agent);
    await delivered("host-v", vm.agent);
    // The container host got only its template builds: no stop, no spawn.
    const jobIds = (agent: { runs: Map<string, number> }) =>
      [...agent.runs.keys()].filter(
        (id) => !id.startsWith("build:") && !id.startsWith("probe:"),
      );
    expect(jobIds(container.agent)).toEqual([]);
    expect(jobIds(vm.agent)).toEqual([]);
    const [idle] = await h.db.query(
      "SELECT state FROM husks WHERE id = 'idle-husk'",
    );
    expect(idle?.state).toBe("paused");
  });

  test("a restore retry whose backup host is offline fails at once when only a container host is online", async () => {
    const alice = await owner();
    await addHost(h, "host-gone");
    const container = await connectHost(h, "host-c", {
      host: { instanceKind: "container" },
    });
    const nested = await thread(alice, await nestedProject(alice));
    await h.db.query(
      `INSERT INTO husks (id, thread_id, host_id, state, last_work_at, last_interaction_at, backup_host_id)
       VALUES ('old-husk', $1, 'host-gone', 'deleted', $2, $2, 'host-gone')`,
      [nested, new Date(h.clock.t)],
    );
    await h.db.query(
      "UPDATE threads SET restore_retried_at = $2 WHERE id = $1",
      [nested, new Date(h.clock.t)],
    );
    expect((await send(alice, nested)).status).toBe(202);
    expect(await ended(alice, nested)).toMatchObject({
      status: "failed",
      reason: NESTED_INCUS_NO_VM_HOST_REASON,
    });
    await delivered("host-c", container.agent);
    expect(spawns(container.agent)).toHaveLength(0);
  });

  test("a restore retry that can go only to a container host fails with the reason", async () => {
    const alice = await owner();
    const vm = await connectHost(h, "host-v", { host: { instanceKind: "vm" } });
    const container = await connectHost(h, "host-c", {
      host: { instanceKind: "container" },
    });
    const nested = await thread(alice, await nestedProject(alice));
    // The thread's earlier husk left its backup on the container host, and
    // a first restore failed, so the retry may use only that host.
    await h.db.query(
      `INSERT INTO husks (id, thread_id, host_id, state, last_work_at, last_interaction_at, backup_host_id)
       VALUES ('old-husk', $1, 'host-c', 'deleted', $2, $2, 'host-c')`,
      [nested, new Date(h.clock.t)],
    );
    await h.db.query(
      "UPDATE threads SET restore_retried_at = $2 WHERE id = $1",
      [nested, new Date(h.clock.t)],
    );
    expect((await send(alice, nested)).status).toBe(202);
    expect(await ended(alice, nested)).toMatchObject({
      status: "failed",
      reason: NESTED_INCUS_NO_VM_HOST_REASON,
    });
    await delivered("host-c", container.agent);
    await delivered("host-v", vm.agent);
    expect(spawns(vm.agent)).toHaveLength(0);
    expect(spawns(container.agent)).toHaveLength(0);
  });
});

describe("a failed nested Incus build (#437)", () => {
  const SETUP_ERROR = ".agents/setup exited with 1";
  const failedText = (error: string) =>
    nestedBuildFailedReason(error, WEB_ORIGIN);
  const husks = (threadId: string) =>
    h.db.query("SELECT state FROM husks WHERE thread_id = $1", [threadId]);
  const spawnJob = async (agent: { runs: Map<string, number> }) =>
    (await job(spawns(agent)[0] as string)) as unknown;

  async function nestedProject(user: ActiveUser): Promise<string> {
    const reply = await user.client.req("POST", "/api/projects", {
      repo: REPO,
      nestedIncus: true,
    });
    expect(reply.status).toBe(201);
    return reply.body.project.id;
  }

  test("fails each queued turn with the build error and no spawn, and a turn starts after a build works", async () => {
    const alice = await owner();
    let broken = true;
    const host = await connectHost(h, "host-1", {
      host: {
        autoComplete: false,
        buildTemplate: (job) =>
          broken
            ? { ok: false, error: { code: "internal", message: SETUP_ERROR } }
            : {
                ok: true,
                output: {
                  kind: "build-template",
                  template: `tpl-nested-${job.baseCommit.slice(0, 7)}`,
                },
              },
      },
    });
    const projectId = await nestedProject(alice);
    const threadId = await thread(alice, projectId);
    // Two turns are queued while the build runs.
    await send(alice, threadId);
    await send(alice, threadId);
    await until(async () => {
      const queued = await turns(alice, threadId);
      return (
        queued.length === 2 &&
        queued.every((turn: { status: string }) => turn.status === "queued") &&
        queued[0].waiting === "template"
      );
    });
    await until(() => builds(host.agent).length === 1);
    host.agent.completeJobs();
    await until(async () =>
      (await turns(alice, threadId)).every(
        (turn: { status: string }) => turn.status === "failed",
      ),
    );
    for (const turn of await turns(alice, threadId)) {
      expect(turn.reason).toBe(failedText(SETUP_ERROR));
    }
    expect(failedText(SETUP_ERROR)).toContain(`${WEB_ORIGIN}/projects`);
    expect(spawns(host.agent)).toHaveLength(0);
    expect(await husks(threadId)).toHaveLength(0);

    // A turn sent after the failure fails at once, and builds nothing.
    await send(alice, threadId);
    await until(async () =>
      (await turns(alice, threadId)).every(
        (turn: { status: string }) => turn.status === "failed",
      ),
    );
    await delivered("host-1", host.agent);
    expect(builds(host.agent)).toHaveLength(1);
    expect(spawns(host.agent)).toHaveLength(0);

    // The owner rebuilds, the build works, and the next turn starts.
    broken = false;
    const rebuilt = await alice.client.req(
      "POST",
      `/api/projects/${projectId}/rebuild`,
      {},
    );
    expect(rebuilt.status).toBe(202);
    await until(() => builds(host.agent).length === 2);
    host.agent.completeJobs();
    await until(
      async () => (await getTemplate(alice, projectId)).state === "ready",
    );
    await send(alice, threadId);
    await until(async () => {
      host.agent.completeJobs();
      return (await turns(alice, threadId)).some(
        (turn: { status: string }) => turn.status === "completed",
      );
    });
    expect(await spawnJob(host.agent)).toMatchObject({
      template: `tpl-nested-${DEFAULT_HEAD.slice(0, 7)}`,
      project: { nestedIncus: true },
    });
  });

  test("a build that never answers fails the waiting turn after its timeout, with no spawn", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const projectId = await nestedProject(alice);
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.waiting === "template",
    );
    h.advance(61 * 60 * 1000);
    await h.app.services.templates.expireBuilds();
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    expect((await turns(alice, threadId))[0].reason).toBe(
      failedText("The build did not finish in 60 minutes."),
    );
    expect(spawns(host.agent)).toHaveLength(0);
    expect(await husks(threadId)).toHaveLength(0);
  });

  test("a ready template still starts husks after a newer build failed", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: {
        buildTemplate: () => ({
          ok: false,
          error: { code: "internal", message: SETUP_ERROR },
        }),
      },
    });
    const projectId = await nestedProject(alice);
    await until(
      async () => (await getTemplate(alice, projectId))?.state === "failed",
    );
    // An older ready template, built with nested Incus on.
    const old = await readyTemplate(h, projectId, "host-1", "tpl-old");
    await h.db.query(
      "UPDATE templates SET nested_incus = true, created_at = created_at - interval '1 hour' WHERE id = $1",
      [old],
    );
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    expect(await spawnJob(host.agent)).toMatchObject({ template: "tpl-old" });
  });

  test("a refusal after a spawn timed out keeps the husk, and the late spawn result lands on it (#449)", async () => {
    await h.close();
    h = await startServer({ jobTimeoutMs: 300 });
    const alice = await owner();
    const projectId = await nestedProject(alice);
    // The host connects after the project, so only the rebuild below builds.
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const old = await readyTemplate(h, projectId, "host-1", "tpl-old");
    await h.db.query("UPDATE templates SET nested_incus = true WHERE id = $1", [
      old,
    ]);
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    expect((await turns(alice, threadId))[0].reason).toBe(HOST_TIMEOUT_REASON);
    const [husk] = await h.db.query(
      "SELECT id, state FROM husks WHERE thread_id = $1",
      [threadId],
    );
    expect(husk?.state).toBe("creating");
    expect(spawns(host.agent)).toEqual([`spawn:${husk?.id}`]);

    // A secret change makes the template out of date, and its rebuild fails.
    // Only the build gets a result: the spawn still runs on the host.
    await alice.client.req("PUT", `/api/projects/${projectId}/secrets/TOKEN`, {
      value: "probe449-not-real",
    });
    await until(() => builds(host.agent).length === 1);
    await h.app.services.hub.jobs.complete(builds(host.agent)[0] as string, {
      ok: false,
      error: { code: "internal", message: SETUP_ERROR },
    });
    await until(
      async () => (await getTemplate(alice, projectId))?.state === "failed",
    );

    // The next turn is refused, but the husk row stays.
    await send(alice, threadId);
    await until(async () => {
      const all = await turns(alice, threadId);
      return all.length === 2 && all[1].status === "failed";
    });
    expect((await turns(alice, threadId))[1].reason).toBe(
      failedText(SETUP_ERROR),
    );
    expect(
      await h.db.query("SELECT id, state FROM husks WHERE thread_id = $1", [
        threadId,
      ]),
    ).toEqual([{ id: husk?.id, state: "creating" }]);
    expect(spawns(host.agent)).toHaveLength(1);

    // The spawn ends on the host. Its state reports land on the known row.
    // The thread has no active turn, so the clone gets no token.
    host.agent.completeJobs();
    await until(async () => {
      const [row] = await h.db.query("SELECT state FROM husks WHERE id = $1", [
        husk?.id,
      ]);
      return row?.state === "failed";
    });
    const [row] = await h.db.query("SELECT reason FROM husks WHERE id = $1", [
      husk?.id,
    ]);
    expect(row?.reason).toContain("no token to clone");
  });

  describe("an old failed build (#875)", () => {
    const OLD_ERROR = "Failed to create volume: disk is larger than 400GiB";

    /** A failed nested build row, `daysAgo` days old. */
    async function failedRow(
      projectId: string,
      commit: string | null,
      daysAgo: number,
    ): Promise<string> {
      const id = crypto.randomUUID();
      await h.db.query(
        `INSERT INTO templates (id, project_id, host_id, base_commit, build_job_id, state, reason, built_at, nested_incus, created_at)
         VALUES ($1, $2, 'host-1', $3, $4, 'failed', $5, $6, true, now() - make_interval(days => $7))`,
        [
          id,
          projectId,
          commit,
          `build:${id}`,
          OLD_ERROR,
          new Date(h.clock.t),
          daysAgo,
        ],
      );
      return id;
    }

    /** A nested ready template row `tpl-old`, 1 day old, in `state`. */
    async function oldTemplate(
      projectId: string,
      state: "ready" | "gone",
    ): Promise<string> {
      const id = await readyTemplate(h, projectId, "host-1", "tpl-old");
      await h.db.query(
        "UPDATE templates SET nested_incus = true, state = $2, created_at = now() - interval '1 day' WHERE id = $1",
        [id, state],
      );
      return id;
    }

    /** The project's known base branch head, as a poll records it. */
    const knownHead = (projectId: string, commit: string) =>
      h.db.query(
        "UPDATE projects SET head_branch = base_branch, head_commit = $2 WHERE id = $1",
        [projectId, commit],
      );

    const completed = async (user: ActiveUser, threadId: string) =>
      (await turns(user, threadId)).every(
        (turn: { status: string }) => turn.status === "completed",
      );

    test("a gone template and an older failed row: the turn waits, one build starts, and the turn completes", async () => {
      const alice = await owner();
      const projectId = await nestedProject(alice);
      // The host connects after the project, so only the turn builds.
      const host = await connectHost(h, "host-1", {
        host: { autoComplete: false, templates: [] },
      });
      await failedRow(projectId, DEFAULT_HEAD, 3);
      await oldTemplate(projectId, "gone");
      const threadId = await thread(alice, projectId);
      await send(alice, threadId);
      await until(
        async () => (await turns(alice, threadId))[0]?.waiting === "template",
      );
      await until(() => builds(host.agent).length === 1);
      host.agent.completeJobs();
      await until(async () => {
        host.agent.completeJobs();
        return completed(alice, threadId);
      });
      expect(builds(host.agent)).toHaveLength(1);
      const [built] = await h.db.query(
        "SELECT name FROM templates WHERE project_id = $1 AND state = 'ready'",
        [projectId],
      );
      expect(await spawnJob(host.agent)).toMatchObject({
        template: built?.name,
      });
    });

    test("a turn that comes while the build after a missing template reads the head waits, and does not fail", async () => {
      const alice = await owner();
      const projectId = await nestedProject(alice);
      // The host has no templates, as after husk-base changed.
      const host = await connectHost(h, "host-1", {
        host: {
          templates: [],
          // Room for both husks.
          capacity: {
            cpus: { total: 32, free: 32 },
            memoryMiB: { total: 64000, free: 64000 },
            diskGiB: { total: 500, free: 500 },
            gpus: [],
          },
        },
      });
      await failedRow(projectId, DEFAULT_HEAD, 3);
      await oldTemplate(projectId, "ready");
      // Hold each head read until `release`.
      const github = h.github;
      const read = github.branchHead.bind(github);
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      github.branchHead = async (...args) => {
        reads++;
        await held;
        return read(...args);
      };
      // Count the build() calls that run and the calls that ended.
      const templates = h.app.services.templates;
      const build = templates.build.bind(templates);
      let running = 0;
      let built = 0;
      templates.build = async (...args) => {
        running++;
        try {
          return await build(...args);
        } finally {
          running--;
          built++;
        }
      };
      const first = await thread(alice, projectId);
      await send(alice, first);
      // The spawn got no-template, and the build waits on the head.
      await until(() => reads === 1);
      expect(spawns(host.agent)).toHaveLength(1);
      // Jobs now wait for completeJobs(). The fake host completes a build in
      // some milliseconds, so the first build must not become ready before
      // the second build() call tries its insert (#906). A real build takes
      // minutes.
      (
        host.agent as unknown as { options: { autoComplete?: boolean } }
      ).options.autoComplete = false;
      const second = await thread(alice, projectId);
      await send(alice, second);
      await until(
        async () => (await turns(alice, second))[0]?.waiting === "template",
      );
      expect((await turns(alice, second))[0].status).toBe("queued");
      // The second turn's build() also waits on the head.
      await until(() => reads === 2);
      release();
      await until(() => built >= 2 && running === 0);
      await until(async () => {
        host.agent.completeJobs();
        return (
          (await completed(alice, first)) && (await completed(alice, second))
        );
      });
      expect(builds(host.agent)).toHaveLength(1);
    });

    test("a missing template returns only after its new build has a row", async () => {
      const alice = await owner();
      const projectId = await nestedProject(alice);
      await connectHost(h, "host-1", { host: { autoComplete: false } });
      const old = await oldTemplate(projectId, "ready");
      await h.app.services.templates.missing(old);
      const rows = await h.db.query(
        "SELECT state FROM templates WHERE project_id = $1 AND host_id = 'host-1' AND state = 'building'",
        [projectId],
      );
      expect(rows).toHaveLength(1);
    });

    test("a missing template on a host that cannot build it logs a warning with the project and host", async () => {
      const alice = await owner();
      const projectId = await nestedProject(alice);
      await connectHost(h, "host-1", {
        host: { autoComplete: false, instanceKind: "container" },
      });
      const old = await oldTemplate(projectId, "ready");
      await h.app.services.templates.missing(old);
      const warned = h.lines
        .map((line) => JSON.parse(line))
        .find(
          (line) =>
            line.message === "no template build after a missing template",
        );
      expect(warned).toMatchObject({
        level: "warn",
        projectId,
        hostId: "host-1",
      });
    });

    test("a failed row at an older commit than the head builds the head, and the turn waits and completes", async () => {
      const alice = await owner();
      const projectId = await nestedProject(alice);
      const host = await connectHost(h, "host-1", {
        host: { autoComplete: false },
      });
      h.github.heads.set(REPO, NEW_HEAD);
      await knownHead(projectId, NEW_HEAD);
      await failedRow(projectId, DEFAULT_HEAD, 3);
      const threadId = await thread(alice, projectId);
      await send(alice, threadId);
      await until(
        async () => (await turns(alice, threadId))[0]?.waiting === "template",
      );
      await until(() => builds(host.agent).length === 1);
      expect(await job(builds(host.agent)[0] as string)).toMatchObject({
        baseCommit: NEW_HEAD,
      });
      await until(async () => {
        host.agent.completeJobs();
        return completed(alice, threadId);
      });
    });

    test("a failed row with no known head fails the turn with its error, and builds nothing", async () => {
      const alice = await owner();
      const projectId = await nestedProject(alice);
      const host = await connectHost(h, "host-1", {
        host: { autoComplete: false },
      });
      const [known] = await h.db.query(
        "SELECT head_commit FROM projects WHERE id = $1",
        [projectId],
      );
      expect(known?.head_commit).toBeNull();
      await failedRow(projectId, DEFAULT_HEAD, 3);
      const threadId = await thread(alice, projectId);
      await send(alice, threadId);
      await until(
        async () => (await turns(alice, threadId))[0]?.status === "failed",
      );
      expect((await turns(alice, threadId))[0].reason).toBe(
        failedText(OLD_ERROR),
      );
      await delivered("host-1", host.agent);
      expect(builds(host.agent)).toHaveLength(0);
    });

    test("a failed row with no commit fails the turn with its error, also with a known head", async () => {
      const alice = await owner();
      const projectId = await nestedProject(alice);
      const host = await connectHost(h, "host-1", {
        host: { autoComplete: false },
      });
      await knownHead(projectId, NEW_HEAD);
      // As when the control plane could not read the head.
      await failedRow(projectId, null, 3);
      const threadId = await thread(alice, projectId);
      await send(alice, threadId);
      await until(
        async () => (await turns(alice, threadId))[0]?.status === "failed",
      );
      expect((await turns(alice, threadId))[0].reason).toBe(
        failedText(OLD_ERROR),
      );
      await delivered("host-1", host.agent);
      expect(builds(host.agent)).toHaveLength(0);
    });

    test("a failed row at the head fails the turn with its error, and builds nothing", async () => {
      const alice = await owner();
      const projectId = await nestedProject(alice);
      const host = await connectHost(h, "host-1", {
        host: { autoComplete: false },
      });
      h.github.heads.set(REPO, NEW_HEAD);
      await knownHead(projectId, NEW_HEAD);
      await failedRow(projectId, NEW_HEAD, 3);
      const threadId = await thread(alice, projectId);
      await send(alice, threadId);
      await until(
        async () => (await turns(alice, threadId))[0]?.status === "failed",
      );
      expect((await turns(alice, threadId))[0].reason).toBe(
        failedText(OLD_ERROR),
      );
      await delivered("host-1", host.agent);
      expect(builds(host.agent)).toHaveLength(0);
      expect(spawns(host.agent)).toHaveLength(0);
    });
  });
});
