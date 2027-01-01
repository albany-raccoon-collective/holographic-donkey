import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { Job, JobResult } from "@holographic-donkey/protocol";
import { SERVICES_ENSURE_TIMEOUT_MS } from "../../host-agent/src/agent.ts";
import { BOOT_TIMEOUT_MS, DNS_TIMEOUT_MS } from "../../host-agent/src/incus.ts";
import type { HostHub } from "./hub.ts";
import {
  defaultJobTimeoutMs,
  JOB_TIMEOUT_MS,
  runJob,
  SPAWN_JOB_TIMEOUT_MS,
} from "./husks.ts";

// The job waits of runJob on a fake clock (#883). A spawn or a wake waits
// longer than the host agent's boot budget; other jobs keep 10 minutes.

const MINUTE = 60 * 1000;

const spawn = {
  kind: "spawn",
  huskId: "h1",
  project: {
    id: "p1",
    repo: "acme/repo",
    baseBranch: "main",
    huskSize: "small",
    githubIdentity: "app",
    nestedIncus: false,
  },
  template: "base",
  size: "small",
  gpus: 0,
} as unknown as Job;
const wake: Job = { kind: "wake", huskId: "h1" };
const pause: Job = { kind: "pause", huskId: "h1" };

const ok = (job: Job): JobResult =>
  ({ ok: true, output: { kind: job.kind, huskId: "h1" } }) as JobResult;

/** A hub whose host answers each job after `answerMs`, or never. */
function fakeHub(answerMs?: number): HostHub {
  return {
    jobs: {
      run: (_hostId: string, _jobId: string, job: Job) =>
        new Promise<JobResult>((resolve) => {
          if (answerMs !== undefined) {
            setTimeout(() => resolve(ok(job)), answerMs);
          }
        }),
    },
  } as unknown as HostHub;
}

/** Runs the job and moves the fake clock by `advanceMs`. */
async function settle(
  hub: HostHub,
  job: Job,
  advanceMs: number,
  timeoutMs?: number,
): Promise<JobResult | "timeout" | "pending"> {
  let outcome: JobResult | "timeout" | "pending" = "pending";
  const run = runJob(hub, timeoutMs, "host-1", `${job.kind}:h1`, job).then(
    (result) => {
      outcome = result;
    },
  );
  // Let runJob start its race before the clock moves.
  await Promise.resolve();
  jest.advanceTimersByTime(advanceMs);
  // The resolved race needs some microtask turns to reach `outcome`.
  for (let i = 0; i < 10 && outcome === "pending"; i++) await Promise.resolve();
  if (outcome !== "pending") await run;
  return outcome;
}

describe("runJob waits (#883)", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test("the spawn and wake wait is 27 minutes, at least 2 minutes longer than the host's two boots, DNS, and services budgets (#1167)", () => {
    expect(SPAWN_JOB_TIMEOUT_MS).toBe(27 * MINUTE);
    // A spawn can boot two times (#1163).
    const hostBudget =
      2 * BOOT_TIMEOUT_MS + DNS_TIMEOUT_MS + SERVICES_ENSURE_TIMEOUT_MS;
    expect(hostBudget).toBe(24 * MINUTE);
    expect(SPAWN_JOB_TIMEOUT_MS - hostBudget).toBeGreaterThanOrEqual(
      2 * MINUTE,
    );
    expect(defaultJobTimeoutMs(spawn)).toBe(SPAWN_JOB_TIMEOUT_MS);
    expect(defaultJobTimeoutMs(wake)).toBe(SPAWN_JOB_TIMEOUT_MS);
    expect(defaultJobTimeoutMs(pause)).toBe(JOB_TIMEOUT_MS);
    expect(JOB_TIMEOUT_MS).toBe(10 * MINUTE);
  });

  for (const job of [spawn, wake]) {
    test(`a ${job.kind} job that answers after 26 minutes does not time out`, async () => {
      const outcome = await settle(fakeHub(26 * MINUTE), job, 26 * MINUTE);
      expect(outcome).toEqual(ok(job));
    });

    test(`a ${job.kind} job with no answer in 27 minutes times out`, async () => {
      const hub = fakeHub();
      expect(await settle(hub, job, 27 * MINUTE - 1)).toBe("pending");
      expect(await settle(hub, job, 27 * MINUTE)).toBe("timeout");
    });
  }

  test("another job kind still times out after 10 minutes", async () => {
    const hub = fakeHub();
    expect(await settle(hub, pause, 10 * MINUTE - 1)).toBe("pending");
    expect(await settle(hub, pause, 10 * MINUTE)).toBe("timeout");
  });

  test("a pause job that answers after 11 minutes times out", async () => {
    expect(await settle(fakeHub(11 * MINUTE), pause, 11 * MINUTE)).toBe(
      "timeout",
    );
  });

  test("a timeout that the caller gives wins over the default", async () => {
    expect(await settle(fakeHub(), spawn, 500, 500)).toBe("timeout");
  });
});
