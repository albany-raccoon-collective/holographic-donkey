import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  BranchRulesResponseSchema,
  CreateProjectResponseSchema,
  type FakeAgentRunner,
  type HuskMcpResult,
  type Job,
  ProjectListResponseSchema,
  ProjectResponseSchema,
  ThreadSchema,
} from "@holographic-donkey/protocol";
import { callTool, mcpTools } from "./mcp-tools.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  reauth,
  startServer,
  until,
} from "./test/harness.ts";
import { NO_REPO_TOKEN_MESSAGE, OLD_RUNNER_EFFORT_KIND } from "./turns.ts";

// Part 3 of #1032: a project with no repo in the control plane. It has a
// name, no GitHub check, no setup template build, and no GitHub token. The
// tools and routes that need a repo refuse it with project-has-no-repo. A
// project with a repo does not change.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";
const SHA = "c".repeat(40);

async function connectGithub(user: ActiveUser, login: string) {
  h.github.reach.set(login, [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await user.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state") as string;
  const back = await user.client.req(
    "GET",
    `/api/github/callback?code=${login}-oauthcode&state=${state}`,
  );
  expect(back.status).toBe(303);
}

/** A user with an Anthropic credential, and with no GitHub connection. */
async function user(name = "alice"): Promise<ActiveUser> {
  const made = await activeUser(h, name);
  const saved = await made.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: `sk-ant-api03-test-token-not-real-${made.id.slice(0, 4)}`,
  });
  expect(saved.status).toBe(200);
  return made;
}

async function noRepoProject(owner: ActiveUser, name = "Notes") {
  const reply = await owner.client.req("POST", "/api/projects", { name });
  expect(reply.status).toBe(201);
  return CreateProjectResponseSchema.parse(reply.body);
}

async function newThread(owner: ActiveUser, projectId: string) {
  const reply = await owner.client.req("POST", "/api/threads", {
    projectId,
    title: "Work",
  });
  expect(reply.status).toBe(201);
  return reply.body.thread.id as string;
}

/** The job the control plane stored in Redis for a job ID. */
async function job(jobId: string): Promise<Job> {
  const text = await h.app.services.kv.get(`hd:job:${jobId}`);
  if (!text) throw new Error(`no job ${jobId}`);
  return JSON.parse(text).job;
}

const jobIds = (agent: { runs: Map<string, number> }, prefix: string) =>
  [...agent.runs.keys()].filter((id) => id.startsWith(prefix));

const templateRows = () => h.db.query("SELECT * FROM templates");

const notices = async (threadId: string) =>
  h.db.query<{ message: string; kind: string | null }>(
    `SELECT message, kind FROM thread_notices
     WHERE thread_id = $1 AND kind IS DISTINCT FROM $2 ORDER BY id`,
    [threadId, OLD_RUNNER_EFFORT_KIND],
  );

/** A message from `owner`; returns the turn when it runs, with its husk. */
async function runningTurn(
  owner: ActiveUser,
  threadId: string,
  host: Awaited<ReturnType<typeof connectHost>>,
) {
  const turnId = crypto.randomUUID();
  const sent = await owner.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text: "Do the work" },
  );
  expect(sent.status).toBeLessThan(300);
  await until(async () =>
    [...host.runners.values()].some((r: FakeAgentRunner) =>
      r.running.has(turnId),
    ),
  );
  const [row] = await h.db.query<{ husk_id: string }>(
    "SELECT husk_id FROM turns WHERE id = $1",
    [turnId],
  );
  return { turnId, huskId: row?.husk_id as string };
}

/** The sealed gh token of a turn, or null. */
async function turnGhToken(turnId: string): Promise<string | null> {
  const [row] = await h.db.query(
    "SELECT gh_token_sealed FROM turn_tokens WHERE turn_id = $1",
    [turnId],
  );
  return (row?.gh_token_sealed as string | null | undefined) ?? null;
}

/** Every GitHub token that the fake GitHub made. */
const githubTokens = () => [...h.github.minted, ...h.github.scoped];

describe("create a project with no repo", () => {
  test("a user with no GitHub connection makes a project with a name, null branch rules, and no build", async () => {
    const alice = await user();
    const host = await connectHost(h, "host-1");
    const created = await noRepoProject(alice, "  Notes  ");
    expect(created.branchRules).toBeNull();
    expect(created.project).toMatchObject({
      name: "Notes",
      repo: null,
      baseBranch: null,
      githubIdentity: "creator",
      nestedIncus: false,
      huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
      template: null,
    });
    const id = created.project.id;
    const one = ProjectResponseSchema.parse(
      (await alice.client.req("GET", `/api/projects/${id}`)).body,
    );
    expect(one.project).toEqual(created.project);
    const list = ProjectListResponseSchema.parse(
      (await alice.client.req("GET", "/api/projects")).body,
    );
    expect(list.projects).toEqual([created.project]);
    const [row] = await h.db.query(
      "SELECT name, repo, base_branch, installation_id, github_repo_id FROM projects WHERE id = $1",
      [id],
    );
    expect(row).toEqual({
      name: "Notes",
      repo: null,
      base_branch: null,
      installation_id: null,
      github_repo_id: null,
    });
    // A build would come on the host after the reply: a thread spawn later
    // shows that none came.
    expect(await templateRows()).toEqual([]);
    expect(jobIds(host.agent, "build:")).toEqual([]);
  });

  test("a create with no repo needs a name, and refuses a base branch, a GitHub identity, and nested Incus", async () => {
    const alice = await user();
    for (const [body, path] of [
      [{}, "name"],
      [{ name: "   " }, "name"],
      [{ name: "Notes", baseBranch: "main" }, "baseBranch"],
      [{ name: "Notes", githubIdentity: "bot" }, "githubIdentity"],
      [{ name: "Notes", nestedIncus: true }, "nestedIncus"],
    ] as const) {
      const reply = await alice.client.req("POST", "/api/projects", body);
      expect(reply.status).toBe(400);
      expect(reply.body.error.code).toBe("invalid-request");
      expect(reply.body.error.message).toStartWith(`${path}:`);
    }
    expect((await alice.client.req("GET", "/api/projects")).body).toEqual({
      projects: [],
    });
  });

  test("a project with a repo does not change: it needs a GitHub connection, builds its template, reads its branch rules, and keeps a name", async () => {
    const alice = await user();
    const refused = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
      name: "HD",
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("github-not-connected");
    await connectGithub(alice, "alice-gh");
    const host = await connectHost(h, "host-1");
    const reply = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
      name: "HD",
    });
    expect(reply.status).toBe(201);
    const created = CreateProjectResponseSchema.parse(reply.body);
    expect(created.project).toMatchObject({
      name: "HD",
      repo: REPO,
      baseBranch: "main",
    });
    expect(created.branchRules?.status).toBe("read");
    await until(() => jobIds(host.agent, "build:").length === 1);
    expect((await templateRows()).map((row) => row.repo)).toEqual([REPO]);
    const rules = await alice.client.req(
      "GET",
      `/api/projects/${created.project.id}/branch-rules`,
    );
    expect(BranchRulesResponseSchema.parse(rules.body).branchRules.status).toBe(
      "read",
    );
    // With no name, the name is null.
    const unnamed = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
    });
    expect(unnamed.body.project.name).toBeNull();
  });
});

describe("change a project with no repo", () => {
  test("PATCH refuses repo, baseBranch, and nestedIncus: true with project-has-no-repo, and changes the size", async () => {
    const alice = await user();
    await connectGithub(alice, "alice-gh");
    const { project } = await noRepoProject(alice);
    const path = `/api/projects/${project.id}`;
    for (const [body, start] of [
      [{ repo: REPO }, "This project has no repo, and a repo cannot be added"],
      [{ baseBranch: "main" }, "baseBranch: a base branch needs a repo"],
      [{ nestedIncus: true }, "nestedIncus: nested Incus needs a repo"],
      [
        {
          nestedIncus: true,
          huskSize: { cpus: 4, memoryMiB: 8192, diskGiB: 30 },
        },
        "nestedIncus:",
      ],
    ] as const) {
      const reply = await alice.client.req("PATCH", path, body);
      expect(reply.status).toBe(409);
      expect(reply.body.error.code).toBe("project-has-no-repo");
      expect(reply.body.error.message).toStartWith(start);
    }
    const [row] = await h.db.query(
      "SELECT repo, base_branch, nested_incus, husk_size FROM projects WHERE id = $1",
      [project.id],
    );
    expect(row).toEqual({
      repo: null,
      base_branch: null,
      nested_incus: false,
      husk_size: project.huskSize,
    });
    const size = { cpus: 3, memoryMiB: 6144, diskGiB: 25 };
    const changed = await alice.client.req("PATCH", path, {
      huskSize: size,
      githubIdentity: "bot",
      nestedIncus: false,
    });
    expect(changed.status).toBe(200);
    expect(ProjectResponseSchema.parse(changed.body).project).toMatchObject({
      huskSize: size,
      githubIdentity: "bot",
      nestedIncus: false,
      repo: null,
      name: "Notes",
    });
    expect(await templateRows()).toEqual([]);
  });

  test("the MCP tool update_project changes the size of a project with no repo", async () => {
    const alice = await user();
    const { project } = await noRepoProject(alice);
    const size = { cpus: 4, memoryMiB: 8192, diskGiB: 30 };
    const result = await callTool(
      mcpTools(h.app.services),
      {
        userId: alice.id,
        scope: "send",
        tokenId: "test-token-id",
        tokenName: "test-token",
      },
      "update_project",
      { projectId: project.id, huskSize: size },
      (error) => {
        throw error;
      },
    );
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      project: { id: project.id, huskSize: size, repo: null },
    });
  });

  test("branch rules and rebuild get project-has-no-repo, and call no GitHub API", async () => {
    const alice = await user();
    const host = await connectHost(h, "host-1");
    const { project } = await noRepoProject(alice);
    let protection = 0;
    const read = h.github.branchProtection.bind(h.github);
    h.github.branchProtection = (...args) => {
      protection++;
      return read(...args);
    };
    const rules = await alice.client.req(
      "GET",
      `/api/projects/${project.id}/branch-rules`,
    );
    expect(rules.status).toBe(409);
    expect(rules.body.error).toEqual({
      code: "project-has-no-repo",
      message: "Branch rules need a repo, and this project has no repo.",
    });
    const rebuild = await alice.client.req(
      "POST",
      `/api/projects/${project.id}/rebuild`,
      {},
    );
    expect(rebuild.status).toBe(409);
    expect(rebuild.body.error).toEqual({
      code: "project-has-no-repo",
      message:
        "Setup template builds need a repo, and this project has no repo.",
    });
    expect(protection).toBe(0);
    expect(await templateRows()).toEqual([]);
    expect(jobIds(host.agent, "build:")).toEqual([]);
  });
});

describe("husks of a project with no repo", () => {
  test("the template code builds nothing for a project with no repo, also when a caller asks for a build", async () => {
    const alice = await user();
    const host = await connectHost(h, "host-1");
    const { project } = await noRepoProject(alice);
    const templates = h.app.services.templates;
    expect(await templates.build(project.id, "host-1")).toBe(false);
    await templates.projectCreated(project.id);
    await templates.rebuild(project.id);
    await templates.secretsChanged(project.id);
    expect(await templateRows()).toEqual([]);
    expect(jobIds(host.agent, "build:")).toEqual([]);
  });

  test("a project with no repo spawns from HUSK_TEMPLATE, starts no build, and its turn mints no gh token and adds no notice", async () => {
    const alice = await user();
    // A GitHub connection, so that only the missing repo stops the mint.
    await connectGithub(alice, "alice-gh");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const { project } = await noRepoProject(alice);
    const threadId = await newThread(alice, project.id);
    const { turnId, huskId } = await runningTurn(alice, threadId, host);
    const [spawn] = jobIds(host.agent, "spawn:");
    expect(await job(spawn as string)).toMatchObject({
      kind: "spawn",
      huskId,
      template: "husk-template",
      project: {
        id: project.id,
        repo: null,
        baseBranch: null,
        nestedIncus: false,
      },
    });
    expect(jobIds(host.agent, "build:")).toEqual([]);
    expect(await templateRows()).toEqual([]);
    expect(await turnGhToken(turnId)).toBeNull();
    expect(githubTokens()).toEqual([]);
    await h.app.services.turns.idle();
    expect(await notices(threadId)).toEqual([]);
    expect(h.lines.filter((line) => line.includes("gh token"))).toEqual([]);
  });

  test("a project with a repo does not change: its husk waits for a build, spawns from the template, and its turn gets a gh token", async () => {
    const alice = await user();
    await connectGithub(alice, "alice-gh");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const made = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
    });
    const projectId = made.body.project.id as string;
    const threadId = await newThread(alice, projectId);
    const { turnId, huskId } = await runningTurn(alice, threadId, host);
    expect(jobIds(host.agent, "build:")).toHaveLength(1);
    const [spawn] = jobIds(host.agent, "spawn:");
    const spawned = await job(spawn as string);
    expect(spawned).toMatchObject({
      kind: "spawn",
      huskId,
      project: { id: projectId, repo: REPO, baseBranch: "main" },
    });
    expect(spawned).not.toMatchObject({ template: "husk-template" });
    expect(await turnGhToken(turnId)).not.toBeNull();
    // The clone's read token and the turn's gh token.
    expect(h.github.scoped.map((s) => s.permission)).toEqual(["read", "gh"]);
  });

  test("each git and gh token request of a husk with no repo gets project-has-no-repo; the turn token still works", async () => {
    const alice = await user();
    await connectGithub(alice, "alice-gh");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const { project } = await noRepoProject(alice);
    const threadId = await newThread(alice, project.id);
    const { turnId, huskId } = await runningTurn(alice, threadId, host);
    for (const named of [turnId, undefined]) {
      for (const permission of ["read", "write", "gh"] as const) {
        for (const repo of [REPO, "other-org/other-repo"]) {
          expect(
            await host.agent.requestGithubToken(
              huskId,
              { repo, permission },
              named,
            ),
          ).toEqual({
            ok: false,
            error: {
              code: "project-has-no-repo",
              message: NO_REPO_TOKEN_MESSAGE,
            },
          });
        }
      }
    }
    expect(githubTokens()).toEqual([]);
    expect(await h.db.query("SELECT * FROM husk_git_tokens")).toEqual([]);
    expect(await h.db.query("SELECT * FROM git_write_grants")).toEqual([]);
    expect(await host.agent.requestTurnToken(huskId, turnId)).toMatchObject({
      ok: true,
      kind: "turn",
    });
  });
});

describe("tools that need a repo", () => {
  // biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC answer
  const answerOf = (response: HuskMcpResult["response"]): any => {
    if (!response.ok || !("answer" in response)) {
      throw new Error(`no answer: ${JSON.stringify(response)}`);
    }
    return response.answer;
  };

  async function fixture() {
    const alice = await user();
    await connectGithub(alice, "alice-gh");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const { project } = await noRepoProject(alice);
    const threadId = await newThread(alice, project.id);
    const turn = await runningTurn(alice, threadId, host);
    let nextId = 1;
    /** A tool call from the husk during the turn: the error, or the result. */
    const tool = async (name: string, args: Record<string, unknown>) => {
      const answer = answerOf(
        await host.agent.callMcp(
          turn.huskId,
          turn.turnId,
          {
            jsonrpc: "2.0",
            id: nextId++,
            method: "tools/call",
            params: { name, arguments: args },
          },
          "husk",
        ),
      );
      return answer.result.isError
        ? { error: answer.result.structuredContent.error }
        : answer.result.structuredContent;
    };
    return { alice, threadId, tool };
  }

  test("submit_review gets project-has-no-repo with no-repo, reads no pull request, and audits repo: null", async () => {
    const f = await fixture();
    expect(
      await f.tool("submit_review", {
        pr: 7,
        sha: SHA,
        verdict: "success",
        commentUrl: `https://github.com/${REPO}/pull/7#issuecomment-555`,
      }),
    ).toEqual({
      error: {
        code: "project-has-no-repo",
        message:
          "no-repo: The project has no repo, so it has no pull request to review.",
      },
    });
    expect(h.github.readCalls).toEqual([]);
    expect(h.github.statuses).toEqual([]);
    const audits = await h.db.query<{ details: Record<string, unknown> }>(
      "SELECT details FROM audit_log WHERE action = 'mcp.review-refused'",
    );
    expect(audits.map((a) => a.details)).toEqual([
      expect.objectContaining({ repo: null, reason: "no-repo" }),
    ]);
  });

  test("subscribe_github gets project-has-no-repo, in the tool and in the API, and adds no subscription", async () => {
    const f = await fixture();
    expect(
      await f.tool("subscribe_github", {
        threadId: f.threadId,
        kinds: ["ci.completed"],
      }),
    ).toEqual({
      error: {
        code: "project-has-no-repo",
        message: "The project has no repo, so it has no GitHub events.",
      },
    });
    const reply = await f.alice.client.req(
      "POST",
      `/api/threads/${f.threadId}/github-subscriptions`,
      { kinds: ["ci.completed"] },
    );
    expect(reply.status).toBe(409);
    expect(reply.body.error.code).toBe("project-has-no-repo");
    expect(await h.db.query("SELECT * FROM github_subscriptions")).toEqual([]);
    expect(
      await f.tool("list_github_subscriptions", {
        threadId: f.threadId,
      }),
    ).toMatchObject({
      subscriptions: [],
    });
  });

  test("rerun_failed_jobs gets project-has-no-repo and reads no run", async () => {
    const f = await fixture();
    let reads = 0;
    const read = h.github.workflowRun.bind(h.github);
    h.github.workflowRun = (...args) => {
      reads++;
      return read(...args);
    };
    expect(await f.tool("rerun_failed_jobs", { runId: 42 })).toEqual({
      error: {
        code: "project-has-no-repo",
        message: "The project has no repo, so it has no CI runs.",
      },
    });
    expect(reads).toBe(0);
    expect(await h.db.query("SELECT * FROM ci_reruns")).toEqual([]);
  });

  test("list_projects and list_threads give the name, and null as repo and base branch", async () => {
    const f = await fixture();
    expect(await f.tool("list_projects", {})).toMatchObject({
      projects: [{ name: "Notes", repo: null, baseBranch: null }],
    });
    await reauth(h, f.alice);
    const listed = await f.tool("list_threads", {});
    expect(listed.threads).toEqual([
      expect.objectContaining({ id: f.threadId, repo: null }),
    ]);
  });
});

describe("the thread view gives the project name (#1077)", () => {
  /** The thread in the thread list and in the single-thread view. */
  async function views(owner: ActiveUser, threadId: string) {
    const listed = await owner.client.req("GET", "/api/threads");
    expect(listed.status).toBe(200);
    const one = await owner.client.req("GET", `/api/threads/${threadId}`);
    expect(one.status).toBe(200);
    return [
      ThreadSchema.parse(
        listed.body.threads.find((t: { id: string }) => t.id === threadId),
      ),
      ThreadSchema.parse(one.body.thread),
    ];
  }

  test("a thread of a project with no repo gives its name and null as repo", async () => {
    const alice = await user();
    const project = await noRepoProject(alice, "Notes");
    const threadId = await newThread(alice, project.project.id);
    for (const view of await views(alice, threadId)) {
      expect(view).toMatchObject({ projectName: "Notes", repo: null });
    }
  });

  test("a thread of a project with a repo gives the name, or null for a project with no name", async () => {
    const alice = await user();
    await connectGithub(alice, "alice-gh");
    for (const [name, projectName] of [
      ["HD", "HD"],
      [undefined, null],
    ] as const) {
      const reply = await alice.client.req("POST", "/api/projects", {
        repo: REPO,
        ...(name === undefined ? {} : { name }),
      });
      expect(reply.status).toBe(201);
      const created = CreateProjectResponseSchema.parse(reply.body);
      const threadId = await newThread(alice, created.project.id);
      for (const view of await views(alice, threadId)) {
        expect(view).toMatchObject({ projectName, repo: REPO });
      }
    }
  });
});
