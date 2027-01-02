import { describe, expect, test } from "bun:test";
import { ErrorCodeSchema } from "./browser-api-auth.ts";
import {
  RERUN_FAILED_CONCLUSIONS,
  RERUN_FAILED_JOBS_ERROR_CODES,
  RERUN_FAILED_JOBS_LIMIT,
  RERUN_FAILED_JOBS_NOTICE_KIND,
  RERUN_SUPERSEDED_CHECK_CONCLUSIONS,
  type RerunFailedJobsResult,
  RerunFailedJobsResultSchema,
  RerunFailedJobsToolInputSchema,
  rerunFailedJobsNotice,
  WorkflowRunIdSchema,
} from "./ci-rerun.ts";
import * as index from "./index.ts";

const result: RerunFailedJobsResult = {
  runId: 20512345678,
  repo: "albany-raccoon-collective/holographic-donkey",
  attempt: 2,
  rerunsLeft: 1,
};

describe("rerun_failed_jobs input", () => {
  test("takes a positive whole run ID", () => {
    expect(RerunFailedJobsToolInputSchema.parse({ runId: 1 })).toEqual({
      runId: 1,
    });
    expect(
      RerunFailedJobsToolInputSchema.parse({ runId: Number.MAX_SAFE_INTEGER }),
    ).toEqual({ runId: Number.MAX_SAFE_INTEGER });
  });

  test("refuses a run ID that is not a positive whole number", () => {
    for (const runId of [0, -1, 1.5, "123", null, Number.MAX_SAFE_INTEGER + 2])
      expect(RerunFailedJobsToolInputSchema.safeParse({ runId }).success).toBe(
        false,
      );
    expect(RerunFailedJobsToolInputSchema.safeParse({}).success).toBe(false);
  });

  test("refuses a field that names a repo, an owner, or a job", () => {
    for (const extra of [
      { repo: "someone/other" },
      { owner: "someone" },
      { jobId: 5 },
      { workflow: "ci.yml" },
    ])
      expect(
        RerunFailedJobsToolInputSchema.safeParse({ runId: 1, ...extra })
          .success,
      ).toBe(false);
  });
});

describe("rerun_failed_jobs result", () => {
  test("names the run, the repo, the attempt, and the reruns left", () => {
    expect(RerunFailedJobsResultSchema.parse(result)).toEqual(result);
    expect(
      RerunFailedJobsResultSchema.parse({
        ...result,
        attempt: 3,
        rerunsLeft: 0,
      }),
    ).toEqual({ ...result, attempt: 3, rerunsLeft: 0 });
  });

  test("the limit is 2 reruns for each run", () => {
    expect(RERUN_FAILED_JOBS_LIMIT).toBe(2);
  });

  test("refuses a result that is not possible after a rerun", () => {
    for (const bad of [
      { ...result, attempt: 1 },
      { ...result, rerunsLeft: RERUN_FAILED_JOBS_LIMIT },
      { ...result, rerunsLeft: -1 },
      { ...result, runId: 0 },
      { ...result, repo: "not a repo" },
      { ...result, extra: true },
    ])
      expect(RerunFailedJobsResultSchema.safeParse(bad).success).toBe(false);
    const { rerunsLeft: _, ...noLeft } = result;
    expect(RerunFailedJobsResultSchema.safeParse(noLeft).success).toBe(false);
  });

  test("the notice names the run, the repo, the attempt, and the reruns left", () => {
    expect(RERUN_FAILED_JOBS_NOTICE_KIND).toBe("rerun-failed-jobs");
    expect(rerunFailedJobsNotice(result)).toBe(
      "Failed jobs of run 20512345678 in albany-raccoon-collective/holographic-donkey run again: attempt 2, 1 of 2 reruns left.",
    );
  });
});

describe("rerun_failed_jobs rules", () => {
  test("only a failed run permits a rerun", () => {
    expect([...RERUN_FAILED_CONCLUSIONS]).toEqual([
      "failure",
      "timed_out",
      "cancelled",
    ]);
  });

  test("only a cancelled run needs the superseded check (#1162)", () => {
    expect([...RERUN_SUPERSEDED_CHECK_CONCLUSIONS]).toEqual(["cancelled"]);
    for (const c of RERUN_SUPERSEDED_CHECK_CONCLUSIONS)
      expect(RERUN_FAILED_CONCLUSIONS as readonly string[]).toContain(c);
  });

  test("each error code is an ErrorCode, and the decided codes are there", () => {
    for (const code of RERUN_FAILED_JOBS_ERROR_CODES)
      expect(ErrorCodeSchema.parse(code)).toBe(code);
    for (const code of [
      "run-not-in-project-repo",
      "run-not-failed",
      "run-superseded",
      "rerun-limit",
      "github-permission",
    ])
      expect(RERUN_FAILED_JOBS_ERROR_CODES as readonly string[]).toContain(
        code,
      );
  });

  test("the index exports the module", () => {
    expect(index.RerunFailedJobsToolInputSchema).toBe(
      RerunFailedJobsToolInputSchema,
    );
    expect(index.RerunFailedJobsResultSchema).toBe(RerunFailedJobsResultSchema);
    expect(index.WorkflowRunIdSchema).toBe(WorkflowRunIdSchema);
    expect(index.RERUN_FAILED_JOBS_LIMIT).toBe(RERUN_FAILED_JOBS_LIMIT);
  });
});
