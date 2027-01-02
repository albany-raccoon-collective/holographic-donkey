import {
  RERUN_FAILED_CONCLUSIONS,
  RERUN_FAILED_JOBS_LIMIT,
  RERUN_FAILED_JOBS_NOTICE_KIND,
  RERUN_SUPERSEDED_CHECK_CONCLUSIONS,
  type RerunFailedJobsResult,
  RerunFailedJobsResultSchema,
  type RerunFailedJobsToolInput,
  rerunFailedJobsNotice,
} from "@holographic-donkey/protocol";
import { one } from "./db.ts";
import { GithubError } from "./github.ts";
import { HttpError } from "./http.ts";
import type { McpCaller } from "./mcp-tools.ts";
import type { Services } from "./services.ts";
import { usableThread } from "./thread-access.ts";

// `rerun_failed_jobs` (#940, option A): a thread runs the failed jobs of one
// GitHub Actions run of its project's repo again, so that a flake on a
// required check does not wait for a person. The rules:
// - The repo comes from the calling thread's project, never from the input.
// - The server reads the run with a token that has only `actions: read`, and
//   runs it again with a token that has only `actions: write`, both minted
//   for the call and revoked (`GithubApp.workflowRun`, `rerunFailedJobs`).
//   It calls only the endpoint `rerun-failed-jobs`.
// - Only a `completed` run with a conclusion of `RERUN_FAILED_CONCLUSIONS`.
// - A run with a conclusion of `RERUN_SUPERSEDED_CHECK_CONCLUSIONS`
//   (`cancelled`, #1162) runs again only if no newer run of its workflow
//   exists for its head branch and event. The server reads the runs with the
//   same `actions: read` token rules (`GithubApp.workflowRuns`). Else it
//   refuses with `run-superseded`, and counts nothing.
// - At most `RERUN_FAILED_JOBS_LIMIT` reruns for each run, counted in the
//   table `ci_reruns`, so that a restart of the server keeps the count.
// - Each rerun is a notice on the calling thread and an audit row.

const refuse = (code: ConstructorParameters<typeof HttpError>[0], m: string) =>
  new HttpError(code, m);

const permission = () =>
  refuse(
    "github-permission",
    'GitHub refused the GitHub App token for this run. The App needs the permission "Actions: Read and write" on the repo: a person must give it.',
  );

const unavailable = (what: string, status?: number) =>
  refuse(
    "github-unavailable",
    `GitHub did not ${what} (${status ?? "no answer"}).`,
  );

/**
 * The tool error for a `GithubApp` call that threw, as a refused mint or no
 * answer from GitHub. The log line and the error hold only the status: never
 * a token.
 */
function githubFailure(s: Services, error: unknown, what: string): HttpError {
  const status = error instanceof GithubError ? error.status : undefined;
  const step = error instanceof GithubError ? error.step : undefined;
  s.log.warn("rerun_failed_jobs: GitHub call failed", { what, status, step });
  // GitHub refuses the mint of a token with a permission that the app does
  // not have with 403 or 422.
  if (step === "mint" && (status === 403 || status === 422)) {
    return permission();
  }
  return unavailable(what, status);
}

const sameRepo = (name: unknown, repo: string) =>
  typeof name === "string" && name.toLowerCase() === repo.toLowerCase();

const positive = (n: unknown): n is number =>
  Number.isSafeInteger(n) && (n as number) >= 1;

/**
 * The superseded check of #1162: throws `run-superseded` if a run of the same
 * workflow for the same head branch and event has a higher `run_number`
 * than `run`, as when a newer head cancelled it through `concurrency`. It
 * throws `github-unavailable` if GitHub does not give the fields or the runs,
 * so that a run with an unknown state never runs again.
 */
async function refuseSuperseded(
  s: Services,
  github: NonNullable<Services["github"]>,
  installationId: number,
  repo: string,
  runId: number,
  run: {
    run_number?: unknown;
    workflow_id?: unknown;
    head_branch?: unknown;
    event?: unknown;
  },
): Promise<void> {
  const { run_number: number, workflow_id: workflowId } = run;
  const { head_branch: branch, event } = run;
  if (
    !positive(number) ||
    !positive(workflowId) ||
    typeof branch !== "string" ||
    branch === "" ||
    typeof event !== "string" ||
    event === ""
  ) {
    throw unavailable("give the workflow, branch, and event of the run", 200);
  }
  const list = await github
    .workflowRuns(installationId, repo, workflowId, { branch, event })
    .catch((error: unknown) => {
      throw githubFailure(s, error, "read the runs of the workflow");
    });
  if (list.status === 403) throw permission();
  const runs = (list.body as { workflow_runs?: unknown } | null)?.workflow_runs;
  if (list.status !== 200 || !Array.isArray(runs)) {
    throw unavailable("read the runs of the workflow", list.status);
  }
  const newer = runs.find((other) => {
    const o = other as {
      id?: unknown;
      run_number?: unknown;
      workflow_id?: unknown;
      head_branch?: unknown;
      event?: unknown;
    } | null;
    return (
      o !== null &&
      o.workflow_id === workflowId &&
      o.head_branch === branch &&
      o.event === event &&
      positive(o.run_number) &&
      o.run_number > number
    );
  }) as { id?: unknown } | undefined;
  if (newer) {
    throw refuse(
      "run-superseded",
      `Run ${runId} was cancelled, and the newer run ${String(newer.id)} of its workflow for the branch ${branch} and the event ${event} replaced it. Run the newer run again if it fails.`,
    );
  }
}

/**
 * Runs `rerun_failed_jobs` for `caller`. The repo is the project's repo of
 * the calling thread. Returns the result of the protocol.
 */
export async function rerunFailedJobs(
  s: Services,
  caller: McpCaller,
  input: RerunFailedJobsToolInput,
): Promise<RerunFailedJobsResult> {
  const runId = input.runId;
  // The thread is the calling turn's thread, never an argument. An MCP
  // token has no thread.
  if (!caller.husk) {
    throw refuse(
      "invalid-request",
      "rerun_failed_jobs runs the failed jobs of a run of the calling thread's project. Only a turn in a husk has a thread: an MCP token has none.",
    );
  }
  const threadId = caller.husk.threadId;
  const { row: thread } = await usableThread(
    s.db,
    caller.userId,
    threadId,
    "write",
  );
  const project = await one<{
    repo: string | null;
    installation_id: number | string | null;
    deleted_at: Date | string | null;
  }>(
    s.db,
    "SELECT repo, installation_id, deleted_at FROM projects WHERE id = $1",
    [thread.project_id],
  );
  if (!project) throw new HttpError("not-found", "No such thread.");
  if (project.deleted_at) {
    throw refuse("thread-deleted", "The project is deleted.");
  }
  if (project.repo === null) {
    throw refuse(
      "project-has-no-repo",
      "The project has no repo, so it has no CI runs.",
    );
  }
  const github = s.github;
  if (!github || !project.installation_id) {
    throw refuse(
      "github-not-connected",
      "The project has no GitHub App installation.",
    );
  }
  const repo = project.repo;
  const installationId = Number(project.installation_id);

  // Read the run in the project's repo. A run of another repo is not found
  // there.
  const read = await github
    .workflowRun(installationId, repo, runId)
    .catch((error: unknown) => {
      throw githubFailure(s, error, "read the run");
    });
  const notInRepo = () =>
    refuse(
      "run-not-in-project-repo",
      `${repo} has no GitHub Actions run ${runId}.`,
    );
  if (read.status === 404) throw notInRepo();
  if (read.status === 403) throw permission();
  if (read.status !== 200 || read.body === null) {
    throw unavailable("read the run", read.status);
  }
  const run = read.body as {
    id?: unknown;
    status?: unknown;
    conclusion?: unknown;
    run_attempt?: unknown;
    run_number?: unknown;
    workflow_id?: unknown;
    head_branch?: unknown;
    event?: unknown;
    repository?: { full_name?: unknown } | null;
    head_repository?: { full_name?: unknown } | null;
  };
  if (run.id !== runId || !sameRepo(run.repository?.full_name, repo)) {
    throw notInRepo();
  }
  // A run of a fork's commit is outside work: only the decider takes it.
  if (!sameRepo(run.head_repository?.full_name, repo)) {
    throw refuse(
      "run-not-in-project-repo",
      `Run ${runId} is for a commit from a fork, not from ${repo}. The decider runs outside work again.`,
    );
  }
  if (
    run.status !== "completed" ||
    !(RERUN_FAILED_CONCLUSIONS as readonly unknown[]).includes(run.conclusion)
  ) {
    throw refuse(
      "run-not-failed",
      `Run ${runId} is ${String(run.status)} with the conclusion ${String(run.conclusion)}. Only a completed run with the conclusion ${RERUN_FAILED_CONCLUSIONS.join(", ")} can run its failed jobs again.`,
    );
  }
  const attempt = run.run_attempt;
  if (!Number.isSafeInteger(attempt) || (attempt as number) < 1) {
    throw unavailable("give the attempt of the run", read.status);
  }
  if (
    (RERUN_SUPERSEDED_CHECK_CONCLUSIONS as readonly unknown[]).includes(
      run.conclusion,
    )
  ) {
    await refuseSuperseded(s, github, installationId, repo, runId, run);
  }

  // Count the rerun before the call to GitHub, so that the limit holds for
  // calls at the same time. A refused call gives the count back.
  const counted = await one<{ reruns: number }>(
    s.db,
    `INSERT INTO ci_reruns (run_id, repo, reruns, updated_at) VALUES ($1, lower($2), 1, $3)
     ON CONFLICT (run_id) DO UPDATE SET reruns = ci_reruns.reruns + 1, updated_at = $3
       WHERE ci_reruns.reruns < $4
     RETURNING reruns`,
    [runId, repo, s.now(), RERUN_FAILED_JOBS_LIMIT],
  );
  if (!counted) {
    throw refuse(
      "rerun-limit",
      `Run ${runId} had ${RERUN_FAILED_JOBS_LIMIT} reruns of its failed jobs with this tool. A person runs it again on GitHub, or push a fix.`,
    );
  }
  const giveBack = () =>
    s.db.query(
      "UPDATE ci_reruns SET reruns = reruns - 1, updated_at = $2 WHERE run_id = $1 AND reruns > 0",
      [runId, s.now()],
    );
  let rerun: { status: number; revoked: boolean };
  try {
    rerun = await github.rerunFailedJobs(installationId, repo, runId);
  } catch (error) {
    // No answer from GitHub. GitHub can have started the rerun all the same,
    // so the give-back can let one more rerun through. This is a small risk:
    // GitHub refuses a rerun of a run that runs.
    await giveBack();
    throw githubFailure(s, error, "run the failed jobs again");
  }
  if (!rerun.revoked) {
    s.log.warn("rerun_failed_jobs: token not revoked", { repo, runId });
  }
  if (rerun.status !== 201) {
    await giveBack();
    if (rerun.status === 404) throw notInRepo();
    if (rerun.status === 403) throw permission();
    throw unavailable("run the failed jobs again", rerun.status);
  }

  const result = RerunFailedJobsResultSchema.parse({
    runId,
    repo,
    attempt: (attempt as number) + 1,
    rerunsLeft: RERUN_FAILED_JOBS_LIMIT - Number(counted.reruns),
  });
  await s.db.query(
    "INSERT INTO thread_notices (thread_id, message, kind, created_at) VALUES ($1, $2, $3, $4)",
    [
      threadId,
      rerunFailedJobsNotice(result),
      RERUN_FAILED_JOBS_NOTICE_KIND,
      s.now(),
    ],
  );
  s.turns.onThreadChanged?.(threadId);
  await s.audit.record({
    action: "mcp.failed-jobs-rerun",
    actorUserId: caller.userId,
    details: {
      huskId: caller.husk.huskId,
      sourceThreadId: threadId,
      sourceTurnId: caller.husk.turnId,
      repo,
      runId,
      attempt: result.attempt,
      rerunsLeft: result.rerunsLeft,
    },
  });
  return result;
}
