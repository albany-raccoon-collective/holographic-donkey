import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { RealGithubApp, repoPermissions } from "./github.ts";

// RealGithubApp against a local fake of the GitHub REST API, with the
// response fields that GitHub's docs give for each endpoint (#295).

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

let adminGranted = true;
let mints = 0;
let readLifetimeMs = 3_600_000;
const revoked = new Set<string>();
let classic: { status: number; body: unknown } = { status: 200, body: {} };
let rulesets: Record<string, unknown> = {};
const asked: string[] = [];
/** The body of each mint, and each status write and token revoke (#776). */
const mintBodies: {
  repositories: string[];
  permissions: Record<string, string>;
}[] = [];
const statusWrites: { token: string | null; path: string; body: unknown }[] =
  [];
const revokes: string[] = [];
let statusesGranted = true;
let statusAnswer = 201;

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const token = request.headers.get("authorization");
    asked.push(pathname);
    if (pathname === "/app/installations/1/access_tokens") {
      const body = (await request.json()) as {
        repositories: string[];
        permissions: Record<string, string>;
      };
      const { permissions } = body;
      mintBodies.push(body);
      if (permissions.administration && !adminGranted) {
        return Response.json({ message: "permissions" }, { status: 403 });
      }
      if (permissions.statuses) {
        if (!statusesGranted) {
          return Response.json({ message: "permissions" }, { status: 422 });
        }
        return Response.json({
          token: `status-token-${mintBodies.length}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      return Response.json({
        token: permissions.administration
          ? "admin-token"
          : `read-token-${++mints}`,
        expires_at: new Date(
          Date.now() +
            (permissions.administration ? 3_600_000 : readLifetimeMs),
        ).toISOString(),
      });
    }
    if (pathname.startsWith("/repos/o/r/statuses/")) {
      statusWrites.push({ token, path: pathname, body: await request.json() });
      return Response.json({ id: 1 }, { status: statusAnswer });
    }
    if (pathname === "/installation/token" && request.method === "DELETE") {
      revokes.push(token ?? "");
      return new Response(null, { status: 204 });
    }
    if (pathname === "/repos/o/r/commits/main") {
      return revoked.has(token ?? "")
        ? Response.json({ message: "Bad credentials" }, { status: 401 })
        : new Response("a".repeat(40), { headers: { etag: '"head"' } });
    }
    if (pathname === "/repos/o/r/rules/branches/main") {
      return Response.json([
        {
          type: "deletion",
          ruleset_source_type: "Repository",
          ruleset_source: "o/r",
          ruleset_id: 5,
        },
        {
          type: "non_fast_forward",
          ruleset_source_type: "Organization",
          ruleset_source: "o",
          ruleset_id: 6,
        },
        {
          type: "pull_request",
          ruleset_source_type: "Repository",
          ruleset_source: "o/r",
          ruleset_id: 9,
        },
      ]);
    }
    if (token !== "Bearer admin-token") {
      return Response.json(
        { message: "Resource not accessible by integration" },
        { status: 403 },
      );
    }
    if (pathname === "/repos/o/r/branches/main/protection") {
      return Response.json(classic.body, { status: classic.status });
    }
    const id = pathname.match(/^\/repos\/o\/r\/rulesets\/(\d+)$/)?.[1];
    if (id && id in rulesets) return Response.json(rulesets[id]);
    return Response.json({ message: "Not Found" }, { status: 404 });
  },
});
afterAll(() => server.stop(true));

const makeApp = () =>
  new RealGithubApp({
    appId: "1",
    slug: "hd-test",
    clientId: "unused",
    clientSecret: "test-secret-not-real",
    privateKey,
    apiUrl: `http://localhost:${server.port}`,
  });
const app = makeApp();
const read = () => app.branchProtection(1, "o/r", "main");

beforeEach(() => {
  adminGranted = true;
  mints = 0;
  readLifetimeMs = 3_600_000;
  revoked.clear();
  asked.length = 0;
  mintBodies.length = 0;
  statusWrites.length = 0;
  revokes.length = 0;
  statusesGranted = true;
  statusAnswer = 201;
  classic = {
    status: 200,
    body: {
      url: "https://api.github.com/repos/o/r/branches/main/protection",
      enforce_admins: { url: "x", enabled: false },
      allow_force_pushes: { enabled: false },
      allow_deletions: { enabled: true },
    },
  };
  rulesets = {
    5: {
      id: 5,
      name: "a",
      enforcement: "active",
      bypass_actors: [
        { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" },
      ],
    },
    6: { id: 6, name: "b", enforcement: "active", bypass_actors: [] },
  };
});

test("reads ruleset_id, classic protection, and the bypass list of each ruleset that blocks force-push or deletion", async () => {
  const p = await read();
  expect(p.rules).toEqual([
    { type: "deletion", rulesetId: 5 },
    { type: "non_fast_forward", rulesetId: 6 },
    { type: "pull_request", rulesetId: 9 },
  ]);
  expect(p.classic).toEqual({
    enforceAdmins: false,
    allowForcePushes: false,
    allowDeletions: true,
  });
  expect(p.bypass).toEqual(
    new Map([
      [5, true],
      [6, false],
    ]),
  );
  // Ruleset 9 has no force-push or deletion rule, so it is not read.
  expect(asked).not.toContain("/repos/o/r/rulesets/9");
});

test("a branch with no classic protection has null, but a 404 for another reason is not read", async () => {
  classic = { status: 404, body: { message: "Branch not protected" } };
  expect((await read()).classic).toBeNull();
  classic = { status: 404, body: { message: "Branch not found" } };
  expect((await read()).classic).toBeInstanceOf(Error);
});

test("without Administration read, the rulesets are read and classic protection and bypass lists are errors", async () => {
  adminGranted = false;
  const p = await read();
  expect(p.rules).toHaveLength(3);
  expect(p.classic).toBeInstanceOf(Error);
  expect([...p.bypass.keys()]).toEqual([5, 6]);
  for (const value of p.bypass.values()) expect(value).toBeInstanceOf(Error);
});

test("a ruleset without bypass_actors has an unknown bypass list, not an empty one", async () => {
  rulesets[6] = { id: 6, name: "b", enforcement: "active" };
  expect((await read()).bypass.get(6)).toBeInstanceOf(Error);
});

test("a 403 on classic protection or a ruleset keeps the other reads", async () => {
  classic = {
    status: 403,
    body: { message: "Resource not accessible by integration" },
  };
  const p = await read();
  expect(p.classic).toBeInstanceOf(Error);
  expect(p.bypass).toEqual(
    new Map([
      [5, true],
      [6, false],
    ]),
  );
});

describe("branchHead installation token", () => {
  test("keeps the read token until 5 minutes before it expires, then gets a new one", async () => {
    const fresh = makeApp();
    // 6 minutes left: the token is reused.
    readLifetimeMs = 6 * 60_000;
    await fresh.branchHead(1, "o/r", "main");
    await fresh.branchHead(1, "o/r", "main", '"head"');
    expect(mints).toBe(1);
    // 4 minutes left: each call gets a new token.
    const near = makeApp();
    readLifetimeMs = 4 * 60_000;
    await near.branchHead(1, "o/r", "main");
    await near.branchHead(1, "o/r", "main");
    expect(mints).toBe(3);
  });

  test("gets a new token once after a 401 and then reads the branch", async () => {
    const fresh = makeApp();
    await fresh.branchHead(1, "o/r", "main");
    revoked.add("Bearer read-token-1");
    expect(await fresh.branchHead(1, "o/r", "main")).toEqual({
      commit: "a".repeat(40),
      etag: '"head"',
    });
    expect(mints).toBe(2);
    // The new token is kept.
    await fresh.branchHead(1, "o/r", "main");
    expect(mints).toBe(2);
  });

  test("a 401 on the new token too is an error, not a loop", async () => {
    const fresh = makeApp();
    revoked.add("Bearer read-token-1").add("Bearer read-token-2");
    await expect(fresh.branchHead(1, "o/r", "main")).rejects.toMatchObject({
      status: 401,
    });
    expect(mints).toBe(2);
  });
});

describe("setCommitStatus (#776)", () => {
  const sha = "b".repeat(40);
  const status = {
    state: "success" as const,
    context: "review/agent",
    description: "x".repeat(200),
    targetUrl: "https://github.com/o/r/pull/7#issuecomment-1",
  };

  test("mints a token with only statuses: write for the one repo, sets the status with it, and revokes it", async () => {
    expect(await app.setCommitStatus(1, "o/r", sha, status)).toEqual({
      revoked: true,
    });
    expect(mintBodies).toEqual([
      { repositories: ["r"], permissions: { statuses: "write" } },
    ]);
    expect(statusWrites).toEqual([
      {
        token: "Bearer status-token-1",
        path: `/repos/o/r/statuses/${sha}`,
        body: {
          state: "success",
          context: "review/agent",
          description: "x".repeat(140),
          target_url: status.targetUrl,
        },
      },
    ]);
    expect(revokes).toEqual(["Bearer status-token-1"]);
  });

  test("revokes the token also when GitHub refuses the status", async () => {
    statusAnswer = 422;
    await expect(
      app.setCommitStatus(1, "o/r", sha, status),
    ).rejects.toMatchObject({ status: 422 });
    expect(revokes).toEqual(["Bearer status-token-1"]);
  });

  test("an app without Commit statuses gets a mint error with GitHub's status, and sets nothing", async () => {
    statusesGranted = false;
    await expect(
      app.setCommitStatus(1, "o/r", sha, status),
    ).rejects.toMatchObject({ status: 422, step: "mint" });
    expect(statusWrites).toEqual([]);
  });

  test("a refused status write is not a mint error", async () => {
    statusAnswer = 403;
    const error = await app
      .setCommitStatus(1, "o/r", sha, status)
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 403 });
    expect((error as { step?: string }).step).toBeUndefined();
  });
});

test("no husk token kind has the statuses permission (#776)", () => {
  for (const kind of ["read", "write", "gh"] as const) {
    expect(Object.keys(repoPermissions(kind))).not.toContain("statuses");
  }
});
