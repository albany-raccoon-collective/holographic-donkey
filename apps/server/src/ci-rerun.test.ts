import { afterEach, describe, expect, test } from "bun:test";
import type { HuskMcpResult } from "@holographic-donkey/protocol";
import { GithubError, type GithubRead } from "./github.ts";
import { callTool, type McpCaller, mcpTools } from "./mcp-tools.ts";
import {
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
} from "./test/harness.ts";

// `rerun_failed_jobs` (#940): a thread runs the failed jobs of one run of its
// project's repo again, with the GitHub App token, at most 2 times for each
// run, and the server posts each rerun on the thread.

/** The limit of #940, as a value here, so that a change of it fails a test. */
const LIMIT = 2;

let h: Harness;
afterEach(() => h?.close());

const REPO = "scratch-org/scratch-repo";
const OTHER = "scratch-org/other-repo";
const RUN = 20512345678;
const WORKFLOW = 7;
const BRANCH = "1162-feature/x";

const json = (body: unknown, status = 200): GithubRead => ({
  status,
  headers: new Headers(),
  body,
});

/** A run as GitHub's `GET /repos/{repo}/actions/runs/{id}` gives it. */
const runBody = (over: Record<string, unknown> = {}) => ({
  id: RUN,
  name: "CI",
  status: "completed",
  conclusion: "failure",
  run_attempt: 1,
  run_number: 10,
  workflow_id: WORKFLOW,
  head_branch: BRANCH,
  event: "pull_request",
  repository: { full_name: REPO },
  head_repository: { full_name: REPO },
  ...over,
});

// biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC answer
const answerOf = (response: HuskMcpResult["response"]): any => {
  if (!response.ok || !("answer" in response)) {
    throw new Error(`no answer: ${JSON.stringify(response)}`);
  }
  return response.answer;
};

/**
 * alice owns a bot project of REPO with the thread S, whose turn runs in its
 * husk. The fake GitHub has the failed run RUN in REPO.
 */
async function fixture() {
  h = await startServer();
  const alice = await activeUser(h, "alice");
  await alice.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: `sk-ant-api03-test-token-not-real-${alice.id.slice(0, 4)}`,
  });
  h.github.reach.set("alice-gh", [
    {
      id: 9001,
      repo: REPO,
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
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
    githubIdentity: "bot",
  });
  expect(project.status).toBe(201);
  const made = await alice.client.req("POST", "/api/threads", {
    projectId: project.body.project.id,
    title: "Author",
  });
  const s = made.body.thread.id as string;
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
  });
  const turnId = crypto.randomUUID();
  const sent = await alice.client.req("POST", `/api/threads/${s}/messages`, {
    turnId,
    text: "Go",
  });
  expect(sent.status).toBeLessThan(300);
  await until(async () => {
    const row = (
      await h.db.query<{ status: string }>(
        "SELECT status FROM turns WHERE id = $1",
        [turnId],
      )
    )[0];
    return row?.status === "running";
  }, 10_000);
  const huskId = (
    await h.db.query<{ husk_id: string }>(
      "SELECT husk_id FROM turns WHERE id = $1",
      [turnId],
    )
  )[0]?.husk_id as string;
  const setRun = (over: Record<string, unknown> = {}, repo = REPO) =>
    h.github.runs.set(`${repo} ${RUN}`, json(runBody(over)));
  setRun();

  let nextId = 1;
  /** One tool call through the husk's MCP path: the raw answer and the result or the error. */
  const viaHusk = async (args: Record<string, unknown>) => {
    const response = await host.agent.callMcp(
      huskId,
      turnId,
      {
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: { name: "rerun_failed_jobs", arguments: args },
      },
      "husk",
    );
    const answer = answerOf(response);
    return {
      raw: JSON.stringify(response),
      result: answer.result.isError
        ? { error: answer.result.structuredContent.error }
        : answer.result.structuredContent,
    };
  };
  const huskCaller = (): McpCaller => ({
    userId: alice.id,
    scope: "send",
    husk: { huskId, threadId: s, turnId },
  });
  /** One tool call with the registry, as the husk path makes it. */
  const call = async (
    args: Record<string, unknown> = { runId: RUN },
    caller: McpCaller = huskCaller(),
    // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
  ): Promise<any> => {
    const result = await callTool(
      mcpTools(h.app.services),
      caller,
      "rerun_failed_jobs",
      args,
      () => {},
    );
    return result.isError
      ? { error: (result.structuredContent as { error: unknown }).error }
      : result.structuredContent;
  };
  return { alice, s, huskId, turnId, setRun, viaHusk, call, huskCaller };
}

/** A run in GitHub's list of the runs of a workflow. */
const listRun = (over: Record<string, unknown> = {}) => ({
  ...runBody({ conclusion: "failure" }),
  ...over,
});

const setList = (runs: unknown[]) =>
  h.github.workflowRunLists.set(
    `${REPO} ${WORKFLOW}`,
    json({ total_count: runs.length, workflow_runs: runs }),
  );

const posts = () =>
  h.github.actionsCalls.filter((c) => c.method === "POST").map((c) => c.path);

const RERUN_PATH = `/repos/${REPO}/actions/runs/${RUN}/rerun-failed-jobs`;

const counted = async () =>
  (
    await h.db.query<{ reruns: number }>(
      "SELECT reruns FROM ci_reruns WHERE run_id = $1",
      [RUN],
    )
  )[0]?.reruns ?? 0;

const notices = (threadId: string) =>
  h.db.query<{ message: string; kind: string | null }>(
    "SELECT message, kind FROM thread_notices WHERE thread_id = $1 AND kind = 'rerun-failed-jobs' ORDER BY id",
    [threadId],
  );

describe("rerun_failed_jobs", () => {
  test("a failed run of the project's repo runs its failed jobs again, with an Actions-only token that is revoked and never in the answer or a log, and a notice and an audit row", async () => {
    const f = await fixture();
    const { raw, result } = await f.viaHusk({ runId: RUN });
    expect(result).toEqual({
      runId: RUN,
      repo: REPO,
      attempt: 2,
      rerunsLeft: LIMIT - 1,
    });
    // One read with actions: read, one rerun with actions: write, and no
    // other Actions call.
    expect(
      h.github.actionsCalls.map((c) => [c.method, c.path, c.permissions]),
    ).toEqual([
      ["GET", `/repos/${REPO}/actions/runs/${RUN}`, { actions: "read" }],
      ["POST", RERUN_PATH, { actions: "write" }],
    ]);
    const tokens = h.github.actionsCalls.map((c) => c.token);
    expect(h.github.revoked.map((r) => r.token)).toEqual(
      expect.arrayContaining(tokens),
    );
    for (const token of tokens) {
      expect(raw).not.toContain(token);
      expect(h.lines.join("\n")).not.toContain(token);
    }
    expect(await notices(f.s)).toEqual([
      {
        kind: "rerun-failed-jobs",
        message: `Failed jobs of run ${RUN} in ${REPO} run again: attempt 2, 1 of 2 reruns left.`,
      },
    ]);
    const thread = await f.alice.client.req("GET", `/api/threads/${f.s}`);
    expect(thread.body.thread.notices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "rerun-failed-jobs" }),
      ]),
    );
    const audits = await h.db.query<{
      action: string;
      actor_user_id: string;
      details: Record<string, unknown>;
    }>(
      "SELECT action, actor_user_id, details FROM audit_log WHERE action = 'mcp.failed-jobs-rerun'",
    );
    expect(audits).toEqual([
      {
        action: "mcp.failed-jobs-rerun",
        actor_user_id: f.alice.id,
        details: {
          huskId: f.huskId,
          sourceThreadId: f.s,
          sourceTurnId: f.turnId,
          repo: REPO,
          runId: RUN,
          attempt: 2,
          rerunsLeft: 1,
        },
      },
    ]);
  });

  test("a run that timed out runs again too, and the attempt follows GitHub's run_attempt", async () => {
    const f = await fixture();
    f.setRun({ conclusion: "timed_out", run_attempt: 3 });
    expect(await f.call()).toMatchObject({ attempt: 4, rerunsLeft: 1 });
    expect(posts()).toEqual([RERUN_PATH]);
  });

  test("the input cannot name a repo, an owner, or a job, and the repo is the project's", async () => {
    const f = await fixture();
    for (const extra of [{ repo: OTHER }, { owner: "x" }, { jobId: 1 }]) {
      const result = await f.call({ runId: RUN, ...extra });
      expect(result.error.code).toBe("invalid-request");
    }
    expect(h.github.actionsCalls).toEqual([]);
    // A run that only another repo has: the server reads it in the
    // project's repo, where GitHub has no such run.
    h.github.runs.clear();
    f.setRun({ repository: { full_name: OTHER } }, OTHER);
    const result = await f.call();
    expect(result.error.code).toBe("run-not-in-project-repo");
    expect(h.github.actionsCalls.map((c) => c.path)).toEqual([
      `/repos/${REPO}/actions/runs/${RUN}`,
    ]);
    expect(posts()).toEqual([]);
  });

  test("a run whose repository is not the project's repo, or whose commit is from a fork, is refused", async () => {
    const f = await fixture();
    f.setRun({ repository: { full_name: OTHER } });
    expect((await f.call()).error.code).toBe("run-not-in-project-repo");
    f.setRun({ id: RUN + 1 });
    expect((await f.call()).error.code).toBe("run-not-in-project-repo");
    f.setRun({ head_repository: { full_name: "someone/fork" } });
    const fork = await f.call();
    expect(fork.error.code).toBe("run-not-in-project-repo");
    expect(fork.error.message).toContain("fork");
    f.setRun({ head_repository: null });
    expect((await f.call()).error.code).toBe("run-not-in-project-repo");
    expect(posts()).toEqual([]);
    expect(await counted()).toBe(0);
  });

  test("a run that is not completed with a failure is refused, and counts no rerun", async () => {
    const f = await fixture();
    for (const over of [
      { status: "in_progress", conclusion: null },
      { status: "queued", conclusion: null },
      { conclusion: "success" },
      { conclusion: "skipped" },
      { status: "in_progress", conclusion: "failure" },
    ]) {
      f.setRun(over);
      const result = await f.call();
      expect(result.error.code).toBe("run-not-failed");
    }
    expect(posts()).toEqual([]);
    expect(await counted()).toBe(0);
    expect(await notices(f.s)).toEqual([]);
  });

  test("a cancelled run with no newer run of its workflow for its branch and event runs again, after a list read with only actions: read, and counts (#1162)", async () => {
    const f = await fixture();
    f.setRun({ conclusion: "cancelled" });
    // Only older runs, the run itself, and newer runs of another branch,
    // event, or workflow.
    setList([
      listRun({ id: RUN, run_number: 10 }),
      listRun({ id: RUN - 5, run_number: 9 }),
      listRun({ id: RUN + 1, run_number: 11, head_branch: "main" }),
      listRun({ id: RUN + 2, run_number: 12, event: "push" }),
      listRun({ id: RUN + 3, run_number: 13, workflow_id: WORKFLOW + 1 }),
    ]);
    expect(await f.call()).toMatchObject({ attempt: 2, rerunsLeft: LIMIT - 1 });
    expect(
      h.github.actionsCalls.map((c) => [c.method, c.path, c.permissions]),
    ).toEqual([
      ["GET", `/repos/${REPO}/actions/runs/${RUN}`, { actions: "read" }],
      [
        "GET",
        `/repos/${REPO}/actions/workflows/${WORKFLOW}/runs?${new URLSearchParams({ branch: BRANCH, event: "pull_request" })}`,
        { actions: "read" },
      ],
      ["POST", RERUN_PATH, { actions: "write" }],
    ]);
    const tokens = h.github.actionsCalls.map((c) => c.token);
    expect(h.github.revoked.map((r) => r.token)).toEqual(
      expect.arrayContaining(tokens),
    );
    expect(await counted()).toBe(1);
    expect(await notices(f.s)).toHaveLength(1);
    // The second rerun counts against the same limit.
    f.setRun({ conclusion: "cancelled", run_attempt: 2 });
    expect(await f.call()).toMatchObject({ attempt: 3, rerunsLeft: 0 });
    f.setRun({ conclusion: "cancelled", run_attempt: 3 });
    expect((await f.call()).error.code).toBe("rerun-limit");
    expect(posts()).toEqual([RERUN_PATH, RERUN_PATH]);
  });

  test("a cancelled run with a newer run of its workflow for its branch and event gets run-superseded, and nothing is counted or called (#1162)", async () => {
    const f = await fixture();
    f.setRun({ conclusion: "cancelled" });
    setList([
      listRun({ id: RUN + 9, run_number: 11 }),
      listRun({ id: RUN, run_number: 10 }),
    ]);
    const result = await f.call();
    expect(result.error.code).toBe("run-superseded");
    expect(result.error.message).toContain(String(RUN + 9));
    expect(posts()).toEqual([]);
    expect(await counted()).toBe(0);
    expect(await notices(f.s)).toEqual([]);
    const audits = await h.db.query(
      "SELECT 1 FROM audit_log WHERE action = 'mcp.failed-jobs-rerun'",
    );
    expect(audits).toEqual([]);
    // A refusal keeps the full limit for a later call.
    setList([]);
    expect(await f.call()).toMatchObject({ rerunsLeft: LIMIT - 1 });
  });

  test("a cancelled run whose workflow, branch, event, or run list GitHub does not give is refused, and counts nothing (#1162)", async () => {
    const f = await fixture();
    for (const over of [
      { run_number: undefined },
      { workflow_id: undefined },
      { workflow_id: "7" },
      { head_branch: null },
      { head_branch: "" },
      { event: undefined },
    ]) {
      f.setRun({ conclusion: "cancelled", ...over });
      expect((await f.call()).error.code).toBe("github-unavailable");
    }
    f.setRun({ conclusion: "cancelled" });
    for (const [answer, code] of [
      [
        json({ message: "Resource not accessible by integration" }, 403),
        "github-permission",
      ],
      [json({ message: "x" }, 502), "github-unavailable"],
      [json({ total_count: 0 }), "github-unavailable"],
      [json(null), "github-unavailable"],
      [json({ workflow_runs: [] }, 500), "github-unavailable"],
    ] as const) {
      h.github.workflowRunLists.set(`${REPO} ${WORKFLOW}`, answer);
      expect((await f.call()).error.code).toBe(code);
    }
    expect(posts()).toEqual([]);
    expect(await counted()).toBe(0);
  });

  test("a failed or timed-out run does not read the run list, and a cancelled fork run is refused before it (#1162)", async () => {
    const f = await fixture();
    setList([listRun({ id: RUN + 9, run_number: 11 })]);
    expect(await f.call()).toMatchObject({ rerunsLeft: LIMIT - 1 });
    expect(h.github.actionsCalls.map((c) => c.path)).not.toContainEqual(
      expect.stringContaining("/workflows/"),
    );
    f.setRun({
      conclusion: "cancelled",
      head_repository: { full_name: "someone/fork" },
    });
    expect((await f.call()).error.code).toBe("run-not-in-project-repo");
    f.setRun({ conclusion: "cancelled", repository: { full_name: OTHER } });
    expect((await f.call()).error.code).toBe("run-not-in-project-repo");
    expect(h.github.actionsCalls.map((c) => c.path)).not.toContainEqual(
      expect.stringContaining("/workflows/"),
    );
    expect(posts()).toEqual([RERUN_PATH]);
  });

  test("a third rerun of a run is refused, also after a restart of the server", async () => {
    const f = await fixture();
    expect(await f.call()).toMatchObject({ attempt: 2, rerunsLeft: 1 });
    f.setRun({ run_attempt: 2 });
    expect(await f.call()).toMatchObject({ attempt: 3, rerunsLeft: 0 });
    f.setRun({ run_attempt: 3 });
    const third = await f.call();
    expect(third.error.code).toBe("rerun-limit");
    expect(posts()).toEqual([RERUN_PATH, RERUN_PATH]);
    expect(await notices(f.s)).toHaveLength(2);

    h = await h.restart();
    h.github.runs.set(`${REPO} ${RUN}`, json(runBody({ run_attempt: 3 })));
    const after = await f.call();
    expect(after.error.code).toBe("rerun-limit");
    expect(posts()).toEqual([]);
  });

  test("the limit holds for calls at the same time", async () => {
    const f = await fixture();
    let release = () => {};
    h.github.holdRerun = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = [f.call(), f.call(), f.call()];
    await until(() => posts().length === LIMIT);
    release();
    const results = await Promise.all(calls);
    expect(results.map((r) => r.error?.code ?? "ok").sort()).toEqual([
      "ok",
      "ok",
      "rerun-limit",
    ]);
    expect(posts()).toHaveLength(LIMIT);
    expect(await counted()).toBe(LIMIT);
  });

  test("a rerun that GitHub refuses gives its count back, with the protocol's error codes", async () => {
    const f = await fixture();
    for (const [status, code] of [
      [403, "github-permission"],
      [404, "run-not-in-project-repo"],
      [500, "github-unavailable"],
    ] as const) {
      h.github.rerunStatus = status;
      expect((await f.call()).error.code).toBe(code);
      expect(await counted()).toBe(0);
    }
    expect(await notices(f.s)).toEqual([]);
    h.github.rerunStatus = 201;
    expect(await f.call()).toMatchObject({ rerunsLeft: 1 });
  });

  test("a rerun call that throws, as with no answer from GitHub, gives its count back and posts no notice", async () => {
    const f = await fixture();
    h.github.throwRerun = new GithubError("no answer");
    const result = await f.call();
    expect(result.error.code).toBe("github-unavailable");
    expect(posts()).toEqual([RERUN_PATH]);
    expect(await counted()).toBe(0);
    expect(await notices(f.s)).toEqual([]);
    h.github.throwRerun = undefined;
    expect(await f.call()).toMatchObject({ rerunsLeft: 1 });
  });

  test("GitHub's 403 on the read, or a refused Actions token, is github-permission; a read error is github-unavailable", async () => {
    const f = await fixture();
    h.github.runs.set(
      `${REPO} ${RUN}`,
      json({ message: "Resource not accessible by integration" }, 403),
    );
    expect((await f.call()).error.code).toBe("github-permission");
    h.github.runs.set(`${REPO} ${RUN}`, json({ message: "x" }, 502));
    expect((await f.call()).error.code).toBe("github-unavailable");
    f.setRun();
    for (const status of [403, 422]) {
      h.github.refuseActions = status;
      const result = await f.call();
      expect(result.error.code).toBe("github-permission");
      expect(result.error.message).toContain("Actions: Read and write");
    }
    expect(posts()).toEqual([]);
    expect(await counted()).toBe(0);
  });

  test("an MCP token caller, which has no thread, gets invalid-request and calls no GitHub", async () => {
    const f = await fixture();
    const result = await f.call(
      { runId: RUN },
      {
        userId: f.alice.id,
        scope: "send",
        tokenId: "test-token-id",
        tokenName: "test-token",
      },
    );
    expect(result.error.code).toBe("invalid-request");
    expect(h.github.actionsCalls).toEqual([]);
  });

  test("a project with no GitHub App installation gets github-not-connected", async () => {
    const f = await fixture();
    await h.db.query("UPDATE projects SET installation_id = NULL");
    expect((await f.call()).error.code).toBe("github-not-connected");
    expect(h.github.actionsCalls).toEqual([]);
  });

  test("a user who cannot write the thread gets the thread errors, and calls no GitHub", async () => {
    const f = await fixture();
    const bob = await activeUser(h, "bob");
    const asBob: McpCaller = {
      ...f.huskCaller(),
      userId: bob.id,
    } as McpCaller;
    expect((await f.call({ runId: RUN }, asBob)).error.code).toBe("not-found");
    // Bob can read a public-read thread, but not write it.
    await h.db.query(
      "UPDATE threads SET visibility = 'public-read' WHERE id = $1",
      [f.s],
    );
    expect((await f.call({ runId: RUN }, asBob)).error.code).toBe("forbidden");
    await h.db.query("UPDATE threads SET deleted_at = now() WHERE id = $1", [
      f.s,
    ]);
    expect((await f.call()).error.code).toBe("thread-deleted");
    expect(h.github.actionsCalls).toEqual([]);
  });
});
