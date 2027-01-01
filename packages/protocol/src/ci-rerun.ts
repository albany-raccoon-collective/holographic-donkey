import { z } from "zod";
import type { ErrorCode } from "./browser-api-auth.ts";
import { RepoSchema } from "./projects.ts";

// The MCP tool `rerun_failed_jobs` (#940): a thread runs the failed jobs of
// one GitHub Actions run again, so that a flake on a required check does not
// wait for a person. `apps/server/API.md` describes the tool.
//
// The decided rules (cece, 2026-12-29, option A):
// - The server calls GitHub with the GitHub App token, not with the turn
//   token. The turn token has no Actions permission.
// - Only runs of the repo of the calling thread's project. The input has only
//   `runId`, and no field that names a repo, an owner, a workflow, or a job.
// - Only the failed jobs of a run that failed, or of a run that GitHub
//   cancelled and that no newer run replaced (#1162). The server uses the GitHub
//   endpoint `POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs`,
//   never the endpoint that runs all jobs again.
// - At most `RERUN_FAILED_JOBS_LIMIT` reruns for each run.
// - The server posts each rerun as a notice on the calling thread.

/**
 * The most reruns of one run with this tool, from all threads and all users
 * of the install together. A rerun from the GitHub page does not count. The
 * limit holds also for calls at the same time: the server counts a rerun
 * before it calls GitHub, and gives the count back if GitHub refuses.
 */
export const RERUN_FAILED_JOBS_LIMIT = 2;

/**
 * The run conclusions that permit a rerun. The run must also have the status
 * `completed`. Any other run, such as a run that still runs, or a run with the
 * conclusion `success` or `skipped`, gets `run-not-failed`.
 * A run with a conclusion of `RERUN_SUPERSEDED_CHECK_CONCLUSIONS` must also
 * pass the superseded check (#1162).
 */
export const RERUN_FAILED_CONCLUSIONS = [
  "failure",
  "timed_out",
  "cancelled",
] as const;
export type RerunFailedConclusion = (typeof RERUN_FAILED_CONCLUSIONS)[number];

/**
 * The conclusions of `RERUN_FAILED_CONCLUSIONS` that need the superseded
 * check (#1162, option B). GitHub gives a run the conclusion `cancelled` when
 * a job hits its `timeout-minutes` limit, but also when a newer run of the
 * same `concurrency` group cancels it. The server reads the runs of the same
 * workflow for the same head branch and event, with the same `actions: read`
 * token rules. If one of them has a higher `run_number`, the run gets
 * `run-superseded`, and the server counts nothing and calls no rerun.
 */
export const RERUN_SUPERSEDED_CHECK_CONCLUSIONS = [
  "cancelled",
] as const satisfies readonly RerunFailedConclusion[];

/** A GitHub Actions run ID: a positive whole number (`z.int()` refuses an unsafe integer). */
export const WorkflowRunIdSchema = z.int().min(1);

/**
 * The input of the MCP tool `rerun_failed_jobs`. The tool takes the repo from
 * the project of the calling thread: the thread of the running turn in the
 * husk. Only a turn in a husk has a thread. An MCP token has no thread, so a
 * call with an MCP token gets `invalid-request`. The schema is strict, unlike
 * the other tool inputs: a call that gives a repo or a job gets
 * `invalid-request`, so that a caller does not think that it can run a job of
 * another repo again.
 */
export const RerunFailedJobsToolInputSchema = z.strictObject({
  runId: WorkflowRunIdSchema,
});
export type RerunFailedJobsToolInput = z.input<
  typeof RerunFailedJobsToolInputSchema
>;

/**
 * The result of `rerun_failed_jobs`: the run, the repo of the run (the
 * project's repo), the attempt that the rerun starts (GitHub's `run_attempt`
 * after the rerun, so 2 or more), and the reruns that the run has left of
 * `RERUN_FAILED_JOBS_LIMIT` after this rerun.
 */
export const RerunFailedJobsResultSchema = z.strictObject({
  runId: WorkflowRunIdSchema,
  repo: RepoSchema,
  attempt: z.int().min(2),
  rerunsLeft: z
    .int()
    .min(0)
    .max(RERUN_FAILED_JOBS_LIMIT - 1),
});
export type RerunFailedJobsResult = z.infer<typeof RerunFailedJobsResultSchema>;

/** The `ThreadNotice.kind` of the notice that the server posts for each rerun. */
export const RERUN_FAILED_JOBS_NOTICE_KIND = "rerun-failed-jobs";

/** The `ThreadNotice.message` of a rerun. */
export function rerunFailedJobsNotice(result: RerunFailedJobsResult): string {
  return `Failed jobs of run ${result.runId} in ${result.repo} run again: attempt ${result.attempt}, ${result.rerunsLeft} of ${RERUN_FAILED_JOBS_LIMIT} reruns left.`;
}

/**
 * The error codes of `rerun_failed_jobs`, other than the codes that each MCP
 * tool can give.
 * - `invalid-request`: an input that the schema refuses, or a call with no
 *   thread, as with an MCP token that has no thread.
 * - `not-found`: a thread that the user cannot read.
 * - `forbidden`: a thread that the user can read but not write.
 * - `thread-deleted`: a call for a deleted thread.
 * - `project-has-no-repo` (409): the project has no repo (#1032). The
 *   server checks this before the GitHub connection.
 * - `github-not-connected` (409): the project has no GitHub connection.
 * - `run-not-in-project-repo` (404): the project's repo has no run with this
 *   ID. A run of another repo gets this code too.
 * - `run-not-failed` (409): the run is not `completed`, or its conclusion is
 *   not in `RERUN_FAILED_CONCLUSIONS`.
 * - `run-superseded` (409): the run has a conclusion of
 *   `RERUN_SUPERSEDED_CHECK_CONCLUSIONS`, and a newer run of its workflow
 *   exists for its head branch and event (#1162). Run the newer run again.
 * - `rerun-limit` (409): the run had `RERUN_FAILED_JOBS_LIMIT` reruns with
 *   this tool.
 * - `github-permission` (409): GitHub refuses the App token, as when the App
 *   does not have Actions: Read and write. A person must give the permission.
 * - `github-unavailable` (409): GitHub cannot be reached, or gives an error.
 */
export const RERUN_FAILED_JOBS_ERROR_CODES = [
  "invalid-request",
  "not-found",
  "forbidden",
  "thread-deleted",
  "project-has-no-repo",
  "github-not-connected",
  "run-not-in-project-repo",
  "run-not-failed",
  "run-superseded",
  "rerun-limit",
  "github-permission",
  "github-unavailable",
] as const satisfies readonly ErrorCode[];
export type RerunFailedJobsErrorCode =
  (typeof RERUN_FAILED_JOBS_ERROR_CODES)[number];
