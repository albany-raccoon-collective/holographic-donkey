import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { RealGithubApp, repoPermissions } from "./github.ts";

// The Actions calls of RealGithubApp (#940) against a local fake of the
// GitHub REST API: the read of one run and the rerun of its failed jobs.
// Each call mints a token with one Actions permission for the one repo, and
// revokes it.

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const mints: { repositories: string[]; permissions: unknown }[] = [];
const calls: {
  method: string;
  path: string;
  token: string | null;
  query?: Record<string, string>;
}[] = [];
const revokes: string[] = [];
let mintStatus = 201;
let rerunStatus = 201;
let revokeStatus = 204;

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    const token = request.headers.get("authorization");
    if (pathname === "/app/installations/1/access_tokens") {
      mints.push(
        (await request.json()) as {
          repositories: string[];
          permissions: unknown;
        },
      );
      if (mintStatus !== 201) {
        return Response.json(
          { message: "permissions" },
          { status: mintStatus },
        );
      }
      return Response.json(
        {
          token: `actions-token-${mints.length}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        { status: 201 },
      );
    }
    if (pathname === "/installation/token" && request.method === "DELETE") {
      revokes.push(token ?? "");
      return new Response(null, { status: revokeStatus });
    }
    if (pathname.includes("/workflows/")) {
      calls.push({
        method: request.method,
        path: pathname,
        token,
        query: Object.fromEntries(searchParams),
      });
      if (
        request.method === "GET" &&
        pathname === "/repos/o/r/actions/workflows/7/runs"
      ) {
        return Response.json({
          total_count: 1,
          workflow_runs: [{ id: 43, run_number: 11 }],
        });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    }
    calls.push({ method: request.method, path: pathname, token });
    if (request.method === "GET" && pathname === "/repos/o/r/actions/runs/42") {
      return Response.json({ id: 42, status: "completed", run_attempt: 1 });
    }
    if (
      request.method === "POST" &&
      pathname === "/repos/o/r/actions/runs/42/rerun-failed-jobs"
    ) {
      return Response.json({}, { status: rerunStatus });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  },
});
afterAll(() => server.stop(true));

const app = new RealGithubApp({
  appId: "1",
  slug: "hd-test",
  clientId: "unused",
  clientSecret: "test-secret-not-real",
  privateKey,
  apiUrl: `http://localhost:${server.port}`,
});

beforeEach(() => {
  mints.length = 0;
  calls.length = 0;
  revokes.length = 0;
  mintStatus = 201;
  rerunStatus = 201;
  revokeStatus = 204;
});

describe("workflowRun (#940)", () => {
  test("reads the run with a token that has only actions: read for the one repo, and revokes it", async () => {
    const read = await app.workflowRun(1, "o/r", 42);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ id: 42, status: "completed" });
    expect(mints).toEqual([
      { repositories: ["r"], permissions: { actions: "read" } },
    ]);
    expect(calls).toEqual([
      {
        method: "GET",
        path: "/repos/o/r/actions/runs/42",
        token: "Bearer actions-token-1",
      },
    ]);
    expect(revokes).toEqual(["Bearer actions-token-1"]);
  });

  test("gives GitHub's status for a run that the repo does not have", async () => {
    expect((await app.workflowRun(1, "o/r", 43)).status).toBe(404);
    expect(revokes).toEqual(["Bearer actions-token-1"]);
  });

  test("a refused mint is a mint error, and reads nothing", async () => {
    mintStatus = 422;
    await expect(app.workflowRun(1, "o/r", 42)).rejects.toMatchObject({
      status: 422,
      step: "mint",
    });
    expect(calls).toEqual([]);
  });

  test("a run ID that is not a positive whole number calls nothing", async () => {
    for (const runId of [0, -1, 1.5, Number.NaN]) {
      await expect(app.workflowRun(1, "o/r", runId)).rejects.toThrow();
      await expect(app.rerunFailedJobs(1, "o/r", runId)).rejects.toThrow();
    }
    expect(mints).toEqual([]);
  });
});

describe("workflowRuns (#1162)", () => {
  test("reads the newest runs of the workflow for the branch and event with a token that has only actions: read for the one repo, and revokes it", async () => {
    const read = await app.workflowRuns(1, "o/r", 7, {
      branch: "1162-a/b&c",
      event: "pull_request",
    });
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ workflow_runs: [{ id: 43 }] });
    expect(mints).toEqual([
      { repositories: ["r"], permissions: { actions: "read" } },
    ]);
    expect(calls).toEqual([
      {
        method: "GET",
        path: "/repos/o/r/actions/workflows/7/runs",
        token: "Bearer actions-token-1",
        query: {
          branch: "1162-a/b&c",
          event: "pull_request",
          exclude_pull_requests: "true",
          per_page: "20",
        },
      },
    ]);
    expect(revokes).toEqual(["Bearer actions-token-1"]);
  });

  test("gives GitHub's status, and a refused mint reads nothing", async () => {
    const read = await app.workflowRuns(1, "o/r", 8, {
      branch: "main",
      event: "push",
    });
    expect(read.status).toBe(404);
    expect(revokes).toEqual(["Bearer actions-token-1"]);
    calls.length = 0;
    mintStatus = 403;
    await expect(
      app.workflowRuns(1, "o/r", 7, { branch: "main", event: "push" }),
    ).rejects.toMatchObject({ status: 403, step: "mint" });
    expect(calls).toEqual([]);
  });

  test("a workflow ID that is not a positive whole number calls nothing", async () => {
    for (const id of [0, -1, 1.5, Number.NaN]) {
      await expect(
        app.workflowRuns(1, "o/r", id, { branch: "main", event: "push" }),
      ).rejects.toThrow();
    }
    expect(mints).toEqual([]);
  });
});

describe("rerunFailedJobs (#940)", () => {
  test("calls only rerun-failed-jobs, with a token that has only actions: write for the one repo, and revokes it", async () => {
    expect(await app.rerunFailedJobs(1, "o/r", 42)).toEqual({
      status: 201,
      revoked: true,
    });
    expect(mints).toEqual([
      { repositories: ["r"], permissions: { actions: "write" } },
    ]);
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/repos/o/r/actions/runs/42/rerun-failed-jobs",
        token: "Bearer actions-token-1",
      },
    ]);
    expect(revokes).toEqual(["Bearer actions-token-1"]);
  });

  test("revokes the token also when GitHub refuses the rerun, and gives GitHub's status", async () => {
    rerunStatus = 403;
    expect(await app.rerunFailedJobs(1, "o/r", 42)).toEqual({
      status: 403,
      revoked: true,
    });
    expect(revokes).toEqual(["Bearer actions-token-1"]);
  });

  test("a refused revoke gives revoked: false", async () => {
    revokeStatus = 500;
    expect(await app.rerunFailedJobs(1, "o/r", 42)).toEqual({
      status: 201,
      revoked: false,
    });
  });

  test("revokes the token also when the call to GitHub throws, as with no answer", async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (String(input).includes("/actions/runs/")) {
        throw new TypeError("connection refused");
      }
      return real(input, init);
    }) as typeof fetch;
    try {
      await expect(app.rerunFailedJobs(1, "o/r", 42)).rejects.toThrow(
        "connection refused",
      );
      await expect(app.workflowRun(1, "o/r", 42)).rejects.toThrow(
        "connection refused",
      );
    } finally {
      globalThis.fetch = real;
    }
    expect(revokes).toEqual([
      "Bearer actions-token-1",
      "Bearer actions-token-2",
    ]);
  });

  test("an app without Actions write gets a mint error, and reruns nothing", async () => {
    mintStatus = 403;
    await expect(app.rerunFailedJobs(1, "o/r", 42)).rejects.toMatchObject({
      status: 403,
      step: "mint",
    });
    expect(calls).toEqual([]);
  });
});

test("no husk token kind has the actions permission (#940)", () => {
  for (const kind of ["read", "write", "gh"] as const) {
    expect(Object.keys(repoPermissions(kind))).not.toContain("actions");
  }
});
