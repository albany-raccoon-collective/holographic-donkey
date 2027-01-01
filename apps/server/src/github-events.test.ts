import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createTestDb, type Db } from "./db.ts";
import { RealGithubApp } from "./github.ts";
import {
  EXCERPT_MAX,
  GithubEventStore,
  GithubPoller,
  mergeQueuePr,
  type WatchedRepo,
} from "./github-events.ts";
import { createLogger } from "./log.ts";

// The event poller (#578), with RealGithubApp against a fake of GitHub's
// REST lists. The fake sorts and pages each list as GitHub does, answers 304
// for a matching If-None-Match, and sends its clock in the Date header.

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const START = Date.parse("2026-12-21T12:00:00Z");
let clock = START;
const at = (seconds: number) =>
  new Date(START + seconds * 1000).toISOString().replace(".000Z", "Z");
let nextId = 1000;

type Obj = Record<string, unknown>;
interface Fake {
  issues: Obj[];
  comments: Obj[];
  reviewComments: Obj[];
  runs: Obj[];
  pulls: Map<number, Obj>;
  reviews: Map<number, Obj[]>;
  statuses: Map<string, Obj[]>;
  closedBy: Map<number, string>;
  /** Deployments, newest first by creation, and their statuses, newest first (#771). */
  deployments: Obj[];
  deploymentStatuses: Map<number, Obj[]>;
  /** The environments that each waiting run waits for (#771). */
  pendingDeployments: Map<number, Obj[]>;
  /**
   * Answers by path prefix, with the query, such as 403 for `/actions/runs`.
   * `o/s /issues` is for one repo only.
   */
  fail: Map<string, { status: number; headers?: Record<string, string> }>;
  requests: { repo: string; path: string; etag: string | null }[];
}
let fake: Fake;

function reset() {
  fake = {
    issues: [],
    comments: [],
    reviewComments: [],
    runs: [],
    pulls: new Map(),
    reviews: new Map(),
    statuses: new Map(),
    closedBy: new Map(),
    deployments: [],
    deploymentStatuses: new Map(),
    pendingDeployments: new Map(),
    fail: new Map(),
    requests: [],
  };
}
reset();

const byUpdated = (a: Obj, b: Obj) =>
  String(b.updated_at).localeCompare(String(a.updated_at)) ||
  Number(b.id) - Number(a.id);

function paged(items: Obj[], url: URL): Obj[] {
  const perPage = Number(url.searchParams.get("per_page") ?? 30);
  const page = Number(url.searchParams.get("page") ?? 1);
  return items.slice((page - 1) * perPage, page * perPage);
}

function answer(request: Request, body: unknown): Response {
  const text = JSON.stringify(body);
  const etag = `"${Bun.hash(text).toString(16)}"`;
  const headers = {
    etag,
    date: new Date(clock).toUTCString(),
    "x-ratelimit-remaining": "4000",
  };
  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(text, {
    headers: { ...headers, "content-type": "application/json" },
  });
}

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/app/installations/2/access_tokens") {
      // The app is no longer installed there.
      return Response.json({ message: "Not Found" }, { status: 404 });
    }
    if (/^\/app\/installations\/\d+\/access_tokens$/.test(path)) {
      return Response.json({
        token: "test-token-not-real",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    const repo = path.match(/^\/repos\/(o\/[a-z]+)/)?.[1] ?? "";
    const repoPath = path.slice(`/repos/${repo}`.length);
    fake.requests.push({
      repo,
      path: `${repoPath}${url.search}`,
      etag: request.headers.get("if-none-match"),
    });
    for (const [prefix, failure] of fake.fail) {
      const [failRepo, failPath] = prefix.includes(" ")
        ? prefix.split(" ")
        : [repo, prefix];
      if (
        failRepo === repo &&
        `${repoPath}${url.search}`.startsWith(failPath as string)
      ) {
        return Response.json(
          { message: "Resource not accessible by integration" },
          { status: failure.status, headers: failure.headers },
        );
      }
    }
    if (repoPath === "/issues") {
      return answer(request, paged([...fake.issues].sort(byUpdated), url));
    }
    if (repoPath === "/issues/comments") {
      return answer(request, paged([...fake.comments].sort(byUpdated), url));
    }
    if (repoPath === "/pulls/comments") {
      return answer(
        request,
        paged([...fake.reviewComments].sort(byUpdated), url),
      );
    }
    if (repoPath === "/actions/runs") {
      const status = url.searchParams.get("status");
      const runs = fake.runs
        .filter((run) => !status || run.status === status)
        .sort(
          (a, b) =>
            String(b.created_at).localeCompare(String(a.created_at)) ||
            Number(b.id) - Number(a.id),
        );
      return answer(request, {
        total_count: runs.length,
        workflow_runs: paged(runs, url),
      });
    }
    if (repoPath === "/pulls") {
      const open = [...fake.pulls.values()].filter((p) => p.state === "open");
      return answer(request, paged(open.sort(byUpdated), url));
    }
    if (repoPath === "/deployments") {
      const sorted = [...fake.deployments].sort(
        (a, b) =>
          String(b.created_at).localeCompare(String(a.created_at)) ||
          Number(b.id) - Number(a.id),
      );
      return answer(request, paged(sorted, url));
    }
    let match = repoPath.match(/^\/deployments\/(\d+)\/statuses$/);
    if (match) {
      return answer(
        request,
        paged(fake.deploymentStatuses.get(Number(match[1])) ?? [], url),
      );
    }
    match = repoPath.match(/^\/actions\/runs\/(\d+)\/pending_deployments$/);
    if (match) {
      return answer(
        request,
        fake.pendingDeployments.get(Number(match[1])) ?? [],
      );
    }
    match = repoPath.match(/^\/actions\/runs\/(\d+)$/);
    if (match) {
      const run = fake.runs.find((r) => r.id === Number(match?.[1]));
      return run
        ? answer(request, run)
        : Response.json({ message: "Not Found" }, { status: 404 });
    }
    match = repoPath.match(/^\/pulls\/(\d+)$/);
    if (match) {
      const pull = fake.pulls.get(Number(match[1]));
      return pull
        ? answer(request, pull)
        : Response.json({ message: "Not Found" }, { status: 404 });
    }
    match = repoPath.match(/^\/pulls\/(\d+)\/reviews$/);
    if (match) {
      return answer(
        request,
        paged(fake.reviews.get(Number(match[1])) ?? [], url),
      );
    }
    match = repoPath.match(/^\/issues\/(\d+)$/);
    if (match) {
      const login = fake.closedBy.get(Number(match[1]));
      return answer(request, { closed_by: login ? { login } : null });
    }
    match = repoPath.match(/^\/commits\/([0-9a-f]+)\/status$/);
    if (match) {
      return answer(request, {
        state: "pending",
        statuses: fake.statuses.get(match[1] as string) ?? [],
      });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  },
});
afterAll(() => server.stop(true));

const github = new RealGithubApp({
  appId: "1",
  slug: "hd-test",
  clientId: "unused",
  clientSecret: "unused",
  privateKey,
  apiUrl: `http://127.0.0.1:${server.port}`,
});

const REPO: WatchedRepo = { repo: "o/r", installationId: 1 };
let db: Db;
let store: GithubEventStore;
let logs: { level: string; message: string; [key: string]: unknown }[];
let watched: WatchedRepo[];

function poller() {
  return new GithubPoller({
    db,
    store,
    github,
    log: createLogger((line) => logs.push(JSON.parse(line))),
    watched: async () => watched,
    intervalMs: 30_000,
    now: () => new Date(clock),
  });
}

beforeEach(async () => {
  reset();
  clock = START;
  db = await createTestDb();
  store = new GithubEventStore(db, () => new Date(clock));
  logs = [];
  watched = [REPO];
});
afterEach(async () => {
  await db.close();
});

/** Moves the clock, as the time between two polls. */
const advance = (seconds: number) => {
  clock += seconds * 1000;
};
const now = () => at((clock - START) / 1000);

function addComment(number: number, body: string, time = now()): Obj {
  const comment = {
    id: nextId++,
    body,
    html_url: `https://github.test/o/r/issues/${number}#c`,
    issue_url: `https://api.github.test/repos/o/r/issues/${number}`,
    user: { login: "alice" },
    author_association: "MEMBER",
    created_at: time,
    updated_at: time,
  };
  fake.comments.push(comment);
  return comment;
}

function addPull(number: number, sha: string, time = now()) {
  const id = nextId++;
  fake.issues.push({
    id,
    number,
    title: `PR ${number}`,
    body: "body",
    state: "open",
    html_url: `https://github.test/o/r/pull/${number}`,
    user: { login: "bob" },
    author_association: "COLLABORATOR",
    created_at: time,
    updated_at: time,
    closed_at: null,
    pull_request: { merged_at: null },
  });
  fake.pulls.set(number, {
    number,
    title: `PR ${number}`,
    state: "open",
    html_url: `https://github.test/o/r/pull/${number}`,
    head: { sha, ref: `branch-${number}`, repo: { full_name: "o/r" } },
    user: { login: "bob" },
    author_association: "COLLABORATOR",
    merged_at: null,
    merged_by: null,
    updated_at: time,
  });
}

function addRun(status: string, time = now()): Obj {
  const run = {
    id: nextId++,
    name: "check",
    status,
    conclusion: status === "completed" ? "success" : null,
    html_url: "https://github.test/o/r/actions/runs/1",
    head_sha: "c".repeat(40),
    head_branch: "branch-7",
    head_repository: { full_name: "o/r" },
    run_attempt: 1,
    actor: { login: "bob" },
    pull_requests: [{ number: 7 }],
    created_at: time,
    updated_at: time,
  };
  fake.runs.push(run);
  return run;
}

const kinds = async () => (await store.since()).map((event) => event.kind);
const LISTS = [
  "/issues?",
  "/issues/comments?",
  "/pulls/comments?",
  "/actions/runs?per_page",
  "/actions/runs?status=queued",
  "/actions/runs?status=in_progress",
];

describe("GithubPoller", () => {
  test("with no watched repo, it sends no request", async () => {
    watched = [];
    await poller().poll();
    expect(fake.requests).toEqual([]);
  });

  test("an unchanged list sends If-None-Match and stores nothing", async () => {
    addComment(1, "old");
    const p = poller();
    await p.poll();
    expect(await store.since()).toEqual([]);
    fake.requests = [];
    advance(30);
    await p.poll();
    for (const list of LISTS) {
      const sent = fake.requests.filter((r) => r.path.startsWith(list));
      expect(sent).toHaveLength(1);
      expect(sent[0]?.etag).toMatch(/^"/);
    }
    expect(await store.since()).toEqual([]);
  });

  test("the first poll starts from now and stores no old events", async () => {
    addComment(1, "a minute old", at(-30));
    addPull(7, "a".repeat(40), at(-50));
    fake.reviews.set(7, [
      {
        id: nextId++,
        state: "APPROVED",
        html_url: "https://github.test/o/r/pull/7#r",
        user: { login: "carol" },
        submitted_at: at(-20),
      },
    ]);
    addRun("completed", at(-40));
    fake.statuses.set("a".repeat(40), [
      { id: nextId++, state: "success", context: "old", updated_at: at(-20) },
    ]);
    const p = poller();
    await p.poll();
    advance(30);
    addComment(1, "new");
    await p.poll();
    const events = await store.since();
    expect(events.map((e) => [e.kind, e.excerpt])).toEqual([
      ["issue.comment", "new"],
    ]);
  });

  test("a new comment, review, merge, run, and final status each store one event", async () => {
    const sha = "a".repeat(40);
    addPull(7, sha, at(-100));
    const run = addRun("in_progress", at(-60));
    const p = poller();
    await p.poll();
    expect(await store.since()).toEqual([]);

    advance(30);
    addComment(7, "looks good");
    fake.reviews.set(7, [
      {
        id: nextId++,
        state: "APPROVED",
        body: "ship it",
        html_url: "https://github.test/o/r/pull/7#r",
        user: { login: "carol" },
        author_association: "MEMBER",
        submitted_at: now(),
        commit_id: sha,
      },
    ]);
    // The review alone does not change the PR in the issues list.
    await p.poll();
    expect((await kinds()).sort()).toEqual(["issue.comment", "pr.review"]);

    advance(30);
    fake.statuses.set(sha, [
      {
        id: nextId++,
        state: "pending",
        context: "review/agent",
        updated_at: now(),
      },
    ]);
    await p.poll();
    expect(await kinds()).toHaveLength(2);

    advance(30);
    fake.statuses.set(sha, [
      {
        id: nextId++,
        state: "success",
        context: "review/agent",
        description: "approved",
        target_url: "https://github.test/o/r/pull/7#s",
        creator: { login: "hd[bot]" },
        updated_at: now(),
      },
    ]);
    run.status = "completed";
    run.conclusion = "failure";
    run.updated_at = now();
    const issue = fake.issues[0] as Obj;
    Object.assign(issue, {
      state: "closed",
      closed_at: now(),
      updated_at: now(),
      pull_request: { merged_at: now() },
    });
    Object.assign(fake.pulls.get(7) as Obj, {
      state: "closed",
      merged_at: now(),
      merged_by: { login: "dave" },
    });
    await p.poll();
    const events = await store.since();
    expect(events.map((e) => e.kind).sort()).toEqual([
      "ci.completed",
      "issue.comment",
      "pr.merged",
      "pr.review",
      "status.changed",
    ]);
    const merged = events.find((e) => e.kind === "pr.merged");
    expect(merged).toMatchObject({
      number: 7,
      sha,
      branch: "branch-7",
      actor: "dave",
    });
    const status = events.find((e) => e.key.startsWith("status:"));
    expect(status).toMatchObject({
      kind: "status.changed",
      sha,
      branch: "branch-7",
      prNumbers: [7],
      actor: "hd[bot]",
      url: "https://github.test/o/r/pull/7#s",
    });
    const finished = events.find((e) => e.key.startsWith("run:"));
    expect(finished).toMatchObject({
      sha: "c".repeat(40),
      branch: "branch-7",
      prNumbers: [7],
      excerpt: "check: failure",
    });
    const review = events.find((e) => e.kind === "pr.review");
    expect(review).toMatchObject({
      actor: "carol",
      authorAssociation: "MEMBER",
      excerpt: "APPROVED: ship it",
    });

    // A second read of the same data stores nothing, also without ETags.
    advance(30);
    await p.poll();
    await db.query("UPDATE github_poll_lists SET etag = NULL");
    await p.poll();
    expect(await store.since()).toHaveLength(5);
  });

  test("an opened and a closed issue store events with the actor", async () => {
    const p = poller();
    await p.poll();
    advance(30);
    fake.issues.push({
      id: 55,
      number: 3,
      title: "Bug",
      body: "x".repeat(EXCERPT_MAX + 100),
      state: "open",
      html_url: "https://github.test/o/r/issues/3",
      user: { login: "erin" },
      author_association: "NONE",
      created_at: now(),
      updated_at: now(),
      closed_at: null,
    });
    await p.poll();
    advance(30);
    Object.assign(fake.issues[0] as Obj, {
      state: "closed",
      closed_at: now(),
      updated_at: now(),
    });
    fake.closedBy.set(3, "frank");
    await p.poll();
    const events = await store.since();
    expect(events.map((e) => [e.kind, e.actor, e.authorAssociation])).toEqual([
      ["issue.opened", "erin", "NONE"],
      ["issue.closed", "frank", null],
    ]);
    expect(Array.from(events[0]?.excerpt ?? "")).toHaveLength(EXCERPT_MAX);
  });

  test("a new PR stores pr.opened with its head", async () => {
    const p = poller();
    await p.poll();
    advance(30);
    addPull(9, "b".repeat(40));
    await p.poll();
    expect(await store.since()).toMatchObject([
      { kind: "pr.opened", number: 9, sha: "b".repeat(40), branch: "branch-9" },
    ]);
  });

  test("after a stop, the next poll stores the events of the stop", async () => {
    await poller().poll();
    advance(600);
    addComment(1, "during the stop", at(300));
    addRun("completed", at(400));
    advance(30);
    await poller().poll();
    expect((await kinds()).sort()).toEqual(["ci.completed", "issue.comment"]);
  });

  test("with more changes than one page, it reads pages until its cursor", async () => {
    addComment(1, "old", at(-5));
    const p = poller();
    await p.poll();
    advance(200);
    for (let i = 0; i < 120; i++) addComment(1, `c${i}`, at(i + 70));
    fake.requests = [];
    await p.poll();
    const pages = fake.requests.filter((r) =>
      r.path.startsWith("/issues/comments?"),
    );
    expect(
      pages.map((r) => new URLSearchParams(r.path.split("?")[1]).get("page")),
    ).toEqual([null, "2", "3"]);
    expect(await store.since(0, 500)).toHaveLength(120);
  });

  test("a long run stores its end after 50 newer runs", async () => {
    const run = addRun("in_progress", at(-600));
    const p = poller();
    await p.poll();
    advance(600);
    for (let i = 0; i < 60; i++) addRun("completed", at(i - 59));
    run.status = "completed";
    run.updated_at = now();
    await p.poll();
    const ends = (await store.since(0, 500)).filter(
      (e) => e.key === `run:${run.id}:1`,
    );
    expect(ends).toHaveLength(1);
  });

  test("a push moves the tracked head, and its new status is stored", async () => {
    addPull(7, "a".repeat(40), at(-100));
    const p = poller();
    await p.poll();
    advance(30);
    const sha = "d".repeat(40);
    (fake.pulls.get(7) as Obj).head = { sha, ref: "branch-7" };
    Object.assign(fake.issues[0] as Obj, { updated_at: now() });
    await p.poll();
    advance(30);
    fake.statuses.set(sha, [
      { id: nextId++, state: "failure", context: "ci", updated_at: now() },
      { id: nextId++, state: "error", context: "lint", updated_at: now() },
    ]);
    await p.poll();
    expect(await store.since()).toMatchObject([
      // The new head is a push (#771).
      { kind: "pr.pushed", sha, number: 7, branch: "branch-7" },
      { kind: "status.changed", sha, number: 7, excerpt: "ci: failure" },
      { kind: "status.changed", sha, number: 7, excerpt: "lint: error" },
    ]);
  });

  test("a new head of an open pull request is one pr.pushed, and the first poll and a closed one give none (#771)", async () => {
    addPull(7, "a".repeat(40), at(-100));
    addPull(8, "b".repeat(40), at(-100));
    const p = poller();
    await p.poll();
    expect(await kinds()).toEqual([]);
    advance(30);
    const sha = "e".repeat(40);
    (fake.pulls.get(7) as Obj).head = {
      sha,
      ref: "branch-7",
      repo: { full_name: "o/r" },
    };
    Object.assign(fake.issues[0] as Obj, { updated_at: now() });
    // #8 closes with a new head: no push.
    Object.assign(fake.pulls.get(8) as Obj, {
      state: "closed",
      head: { sha: "f".repeat(40), ref: "branch-8" },
    });
    Object.assign(fake.issues[1] as Obj, {
      state: "closed",
      closed_at: now(),
      updated_at: now(),
    });
    await p.poll();
    advance(30);
    Object.assign(fake.issues[0] as Obj, { updated_at: now() });
    await p.poll();
    const pushed = (await store.since()).filter((e) => e.kind === "pr.pushed");
    expect(pushed).toMatchObject([
      {
        key: `pushed:7:${sha}`,
        number: 7,
        sha,
        branch: "branch-7",
        prNumbers: [7],
        excerpt: "PR 7",
        subjectAuthor: "bob",
        subjectAssociation: "COLLABORATOR",
        headRepo: "o/r",
      },
    ]);
  });

  test("a run that waits for a deployment approval is one deploy.waiting for each environment and attempt (#771)", async () => {
    const p = poller();
    await p.poll();
    advance(30);
    const run = addRun("waiting");
    fake.pendingDeployments.set(run.id as number, [
      { environment: { id: 5, name: "chocolate" } },
    ]);
    // The first poll adds the run; the next one reads it.
    await p.poll();
    advance(30);
    await p.poll();
    advance(30);
    await p.poll();
    // A re-run waits again: a new event.
    Object.assign(run, { run_attempt: 2, updated_at: now() });
    advance(30);
    await p.poll();
    const waiting = (await store.since()).filter(
      (e) => e.kind === "deploy.waiting",
    );
    expect(waiting).toMatchObject([
      {
        key: `waiting:${run.id}:1:5`,
        excerpt: "chocolate: waiting",
        sha: "c".repeat(40),
        prNumbers: [7],
        headRepo: "o/r",
      },
      { key: `waiting:${run.id}:2:5` },
    ]);
  });

  test("a deployment is deploy.completed once when its newest status is final, and one from before the first poll is not (#771)", async () => {
    const old = {
      id: nextId++,
      sha: "c".repeat(40),
      environment: "chocolate",
      created_at: at(-60),
    };
    fake.deployments.push(old);
    fake.deploymentStatuses.set(old.id, [
      { id: nextId++, state: "in_progress", created_at: now() },
    ]);
    const p = poller();
    await p.poll();
    advance(30);
    const deployment = {
      id: nextId++,
      sha: "d".repeat(40),
      environment: "chocolate",
      created_at: now(),
    };
    fake.deployments.push(deployment);
    fake.deploymentStatuses.set(deployment.id, [
      { id: nextId++, state: "in_progress", created_at: now() },
    ]);
    await p.poll();
    expect(await kinds()).toEqual([]);
    advance(30);
    const final = {
      id: nextId++,
      state: "failure",
      creator: { login: "github-actions[bot]" },
      log_url: "https://github.test/o/r/actions/runs/9",
      created_at: now(),
    };
    fake.deploymentStatuses.set(deployment.id, [
      final,
      ...(fake.deploymentStatuses.get(deployment.id) ?? []),
    ]);
    fake.deploymentStatuses.set(old.id, [
      { id: nextId++, state: "success", created_at: now() },
    ]);
    await p.poll();
    advance(30);
    await p.poll();
    expect(await store.since()).toMatchObject([
      {
        key: `deploy:${deployment.id}:${final.id}`,
        kind: "deploy.completed",
        sha: "d".repeat(40),
        excerpt: "chocolate: failure",
        url: "https://github.test/o/r/actions/runs/9",
        actor: "github-actions[bot]",
        headRepo: "o/r",
      },
    ]);
    expect(await store.since()).toHaveLength(1);
  });

  test("two events with the same update time are both stored", async () => {
    const p = poller();
    await p.poll();
    advance(30);
    const same = now();
    addComment(1, "first", same);
    await p.poll();
    // GitHub shows the second one late, with the same time.
    addComment(1, "second", same);
    advance(30);
    await p.poll();
    expect((await store.since()).map((e) => e.excerpt)).toEqual([
      "first",
      "second",
    ]);
  });

  test("an item that a list shows 2 minutes late is stored", async () => {
    const p = poller();
    await p.poll();
    advance(200);
    addComment(1, "on time");
    await p.poll();
    // GitHub showed a review's updated_at about 65 s late (#578).
    addComment(1, "late", at(80));
    advance(30);
    await p.poll();
    expect((await store.since()).map((e) => e.excerpt)).toEqual([
      "on time",
      "late",
    ]);
  });

  test("a 403 or 404 list is logged, and the other lists are still read", async () => {
    const p = poller();
    await p.poll();
    fake.fail.set("/actions/runs", { status: 403 });
    fake.fail.set("/pulls/comments", { status: 404 });
    advance(30);
    addComment(1, "still read");
    await p.poll();
    expect(await kinds()).toEqual(["issue.comment"]);
    const failed = logs.filter(
      (l) => l.message === "github event list read failed",
    );
    expect(failed.map((l) => [l.list, l.status])).toEqual([
      ["review-comments", 404],
      ["runs", 403],
      ["runs-queued", 403],
      ["runs-in-progress", 403],
      ["runs-waiting", 403],
    ]);
  });

  for (const [name, failure] of [
    [
      "x-ratelimit-reset",
      {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String((START + 120_000) / 1000),
        },
      },
    ],
    ["retry-after", { status: 429, headers: { "retry-after": "120" } }],
  ] as const) {
    test(`after a rate limit (${name}), it waits until GitHub's time`, async () => {
      const p = poller();
      await p.poll();
      fake.fail.set("/issues", failure);
      fake.requests = [];
      await p.poll();
      expect(fake.requests).toHaveLength(1);
      expect(logs.map((l) => l.message)).toContain(
        "github rate limit: event poll waits",
      );
      fake.fail.clear();
      advance(119);
      await p.poll();
      expect(fake.requests).toHaveLength(1);
      advance(2);
      await p.poll();
      expect(fake.requests.length).toBeGreaterThan(1);
    });
  }

  test("a re-run of a run past page 1 stores its end", async () => {
    // GitHub keeps the first created_at on a re-run, so it stays down the list.
    const run = addRun("completed", at(-7200));
    const p = poller();
    await p.poll();
    for (let i = 0; i < 60; i++) addRun("completed", at(i - 120));
    advance(30);
    Object.assign(run, {
      run_attempt: 2,
      status: "queued",
      conclusion: null,
      updated_at: now(),
    });
    await p.poll();
    advance(30);
    Object.assign(run, { status: "in_progress", updated_at: now() });
    await p.poll();
    advance(30);
    Object.assign(run, {
      status: "completed",
      conclusion: "success",
      updated_at: now(),
    });
    await p.poll();
    advance(30);
    await p.poll();
    const ends = (await store.since(0, 500)).filter((e) =>
      e.key.startsWith(`run:${run.id}:`),
    );
    expect(ends.map((e) => e.key)).toEqual([`run:${run.id}:2`]);
  });

  test("a run stays pending over many polls until it completes", async () => {
    const run = addRun("in_progress", at(-10));
    const p = poller();
    await p.poll();
    for (let i = 0; i < 4; i++) {
      advance(30);
      run.updated_at = now();
      addComment(1, `c${i}`);
      await p.poll();
    }
    advance(30);
    Object.assign(run, { status: "completed", updated_at: now() });
    await p.poll();
    expect(
      (await store.since()).filter((e) => e.key === `run:${run.id}:1`),
    ).toHaveLength(1);
  });

  test("a new PR is tracked even if a later list in the same poll fails", async () => {
    const p = poller();
    await p.poll();
    advance(30);
    const sha = "e".repeat(40);
    addPull(9, sha);
    fake.fail.set("/actions/runs", {
      status: 429,
      headers: { "retry-after": "60" },
    });
    await p.poll();
    fake.fail.clear();
    advance(61);
    fake.statuses.set(sha, [
      { id: nextId++, state: "success", context: "ci", updated_at: now() },
    ]);
    await p.poll();
    expect((await kinds()).sort()).toEqual(["pr.opened", "status.changed"]);
  });

  test("if a changed PR cannot be read, the next poll tracks it", async () => {
    const p = poller();
    await p.poll();
    advance(30);
    const sha = "9".repeat(40);
    addPull(9, sha);
    fake.fail.set("/pulls/9", { status: 502 });
    await p.poll();
    fake.fail.clear();
    advance(30);
    await p.poll();
    advance(30);
    fake.statuses.set(sha, [
      { id: nextId++, state: "success", context: "ci", updated_at: now() },
    ]);
    await p.poll();
    expect((await kinds()).sort()).toEqual(["pr.opened", "status.changed"]);
  });

  test("a review read again without an ETag is stored one time", async () => {
    addPull(7, "a".repeat(40), at(-100));
    const p = poller();
    await p.poll();
    advance(30);
    fake.reviews.set(7, [
      {
        id: nextId++,
        state: "COMMENTED",
        html_url: "https://github.test/o/r/pull/7#r",
        user: { login: "carol" },
        submitted_at: now(),
      },
    ]);
    await p.poll();
    advance(30);
    await db.query("UPDATE github_poll_prs SET reviews_etag = NULL");
    await p.poll();
    expect(await kinds()).toEqual(["pr.review"]);
  });

  test("if the first read of open PRs fails, the next poll tracks them", async () => {
    const sha = "f".repeat(40);
    addPull(7, sha, at(-100));
    fake.fail.set("/pulls?state=open", { status: 502 });
    const p = poller();
    await p.poll();
    fake.fail.clear();
    advance(30);
    await p.poll();
    advance(30);
    fake.statuses.set(sha, [
      { id: nextId++, state: "success", context: "ci", updated_at: now() },
    ]);
    await p.poll();
    expect(await kinds()).toEqual(["status.changed"]);
  });

  test("a closed PR is read one more time, not again in the overlap", async () => {
    addPull(7, "a".repeat(40), at(-100));
    fake.issues.push({
      id: 77,
      number: 3,
      title: "Other",
      state: "open",
      html_url: "https://github.test/o/r/issues/3",
      created_at: at(-100),
      updated_at: at(-100),
    });
    const p = poller();
    await p.poll();
    advance(30);
    Object.assign(fake.issues[0] as Obj, {
      state: "closed",
      closed_at: now(),
      updated_at: now(),
    });
    Object.assign(fake.pulls.get(7) as Obj, { state: "closed" });
    fake.closedBy.set(7, "dave");
    await p.poll();
    expect(await kinds()).toEqual(["pr.closed"]);
    fake.requests = [];
    for (let i = 0; i < 12; i++) {
      advance(20);
      Object.assign(fake.issues[1] as Obj, { updated_at: now() });
      await p.poll();
    }
    const reads = fake.requests.filter(
      (r) => r.path.startsWith("/pulls/7") || r.path.startsWith("/issues/7"),
    );
    expect(reads).toEqual([]);
    expect(await kinds()).toEqual(["pr.closed"]);
  });

  test("an issue that closes, reopens, and closes again stores two closes", async () => {
    fake.issues.push({
      id: 66,
      number: 4,
      title: "Flaky",
      state: "open",
      html_url: "https://github.test/o/r/issues/4",
      created_at: at(-100),
      updated_at: at(-100),
    });
    const p = poller();
    await p.poll();
    const issue = fake.issues[0] as Obj;
    for (const state of ["closed", "open", "closed"]) {
      advance(30);
      Object.assign(issue, {
        state,
        updated_at: now(),
        ...(state === "closed" ? { closed_at: now() } : {}),
      });
      await p.poll();
    }
    expect(await kinds()).toEqual(["issue.closed", "issue.closed"]);
  });

  test("it reads at most 10 pages of a list, and logs a warning", async () => {
    const p = poller();
    await p.poll();
    advance(1000);
    for (let i = 0; i < 600; i++) addComment(1, `c${i}`, at(i % 900));
    fake.requests = [];
    await p.poll();
    const pages = fake.requests.filter((r) =>
      r.path.startsWith("/issues/comments?"),
    );
    expect(pages).toHaveLength(10);
    expect(await store.since(0, 1000)).toHaveLength(500);
    expect(logs.map((l) => l.message)).toContain(
      "github event list has more pages than the poller reads",
    );
  });

  test("a rate limit with no time waits 60 s, only for its installation", async () => {
    const other: WatchedRepo = { repo: "o/s", installationId: 3 };
    watched = [REPO, other];
    const p = poller();
    await p.poll();
    fake.fail.set("o/r /issues", { status: 429 });
    fake.requests = [];
    await p.poll();
    const repos = () => new Set(fake.requests.map((r) => r.repo));
    expect(repos()).toEqual(new Set(["o/r", "o/s"]));
    fake.fail.clear();
    fake.requests = [];
    advance(59);
    await p.poll();
    expect(repos()).toEqual(new Set(["o/s"]));
    fake.requests = [];
    advance(2);
    await p.poll();
    expect(repos()).toEqual(new Set(["o/r", "o/s"]));
  });

  test("a repo that throws does not stop the repos after it", async () => {
    // Installation 2 cannot mint a token: the app was removed there.
    watched = [{ repo: "o/gone", installationId: 2 }, REPO];
    const p = poller();
    await p.poll();
    advance(30);
    addComment(1, "still read");
    await p.poll();
    expect(await kinds()).toEqual(["issue.comment"]);
    expect(
      logs.filter((l) => l.message === "github event poll of a repo failed"),
    ).toHaveLength(2);
  });

  test("each poll deletes events older than 7 days", async () => {
    const p = poller();
    await p.poll();
    advance(30);
    addComment(1, "old soon");
    await p.poll();
    expect(await store.since()).toHaveLength(1);
    advance(7 * 24 * 3600 + 1);
    await p.poll();
    expect(await store.since()).toEqual([]);
  });

  test("a NUL in GitHub text is removed, and the list goes on", async () => {
    const p = poller();
    await p.poll();
    advance(30);
    addComment(1, "a\u0000b");
    await p.poll();
    advance(30);
    addComment(1, "next");
    await p.poll();
    expect((await store.since()).map((e) => e.excerpt)).toEqual(["ab", "next"]);
  });

  test("without a GitHub App, it sends no request", async () => {
    await new GithubPoller({
      db,
      store,
      log: createLogger(() => {}),
      watched: async () => watched,
      intervalMs: 30_000,
    }).poll();
    expect(fake.requests).toEqual([]);
  });
});

describe("GithubPoller pending runs of a head (#925)", () => {
  const head = "d".repeat(40);
  const runOf = (sha: string, status: string, time = now()) =>
    Object.assign(addRun(status, time), { head_sha: sha });
  const end = (run: Obj, conclusion = "success") =>
    Object.assign(run, { status: "completed", conclusion, updated_at: now() });
  const pendingOf = async (run: Obj) =>
    (await store.since(0, 500)).find((e) => e.key === `run:${run.id}:1`)
      ?.pendingRuns;

  test("the end of a run counts the other pending runs of its head, not of another head", async () => {
    const a = runOf(head, "in_progress", at(-30));
    const b = runOf(head, "queued", at(-20));
    const other = runOf("9".repeat(40), "in_progress", at(-10));
    const p = poller();
    await p.poll();
    advance(30);
    end(a, "failure");
    await p.poll();
    expect(await pendingOf(a)).toBe(1);
    advance(30);
    end(b);
    await p.poll();
    expect(await pendingOf(b)).toBe(0);
    advance(30);
    end(other);
    await p.poll();
    expect(await pendingOf(other)).toBe(0);
    // Each event of a run has a count; a commit status has none.
    for (const event of await store.since(0, 500)) {
      expect(event.kind).toBe("ci.completed");
    }
  });

  test("a run that ends below page 1 of the runs list counts the other pending runs of its head", async () => {
    const a = runOf(head, "in_progress", at(-900));
    const b = runOf(head, "in_progress", at(-890));
    // 60 newer runs of another head that ended before the first poll: the
    // ends of a and b come only from the reads of the pending runs.
    for (let i = 0; i < 60; i++) addRun("completed", at(i - 800));
    const p = poller();
    await p.poll();
    advance(30);
    await p.poll();
    advance(30);
    end(a);
    await p.poll();
    expect(await pendingOf(a)).toBe(1);
    advance(30);
    end(b);
    await p.poll();
    expect(await pendingOf(b)).toBe(0);
  });

  test("in the runs list, a new run of the head that is not completed counts", async () => {
    const p = poller();
    await p.poll();
    advance(30);
    const done = runOf(head, "completed");
    const queued = runOf(head, "queued");
    await p.poll();
    expect(await pendingOf(done)).toBe(1);
    advance(30);
    end(queued);
    await p.poll();
    expect(await pendingOf(queued)).toBe(0);
  });

  test("a pending run from before #925, with no head, gets its head at its next read", async () => {
    const a = runOf(head, "in_progress", at(-30));
    const b = runOf(head, "in_progress", at(-20));
    const p = poller();
    await p.poll();
    await db.query("UPDATE github_poll_runs SET head_sha = NULL");
    advance(30);
    await p.poll();
    advance(30);
    end(a);
    await p.poll();
    expect(await pendingOf(a)).toBe(1);
    advance(30);
    end(b);
    await p.poll();
    expect(await pendingOf(b)).toBe(0);
  });

  test("a run older than the pending limit does not count", async () => {
    const stuck = runOf(head, "in_progress", at(-30));
    const p = poller();
    await p.poll();
    await db.query(
      "UPDATE github_poll_runs SET added_at = $1 WHERE run_id = $2",
      [new Date(clock - 4 * 24 * 60 * 60_000), stuck.id],
    );
    advance(30);
    const done = runOf(head, "completed");
    await p.poll();
    expect(await pendingOf(done)).toBe(0);
  });

  test("a commit status is status.changed with no count", async () => {
    addPull(7, head, at(-100));
    const p = poller();
    await p.poll();
    advance(30);
    fake.statuses.set(head, [
      {
        id: nextId++,
        state: "success",
        context: "review/agent",
        updated_at: now(),
      },
    ]);
    await p.poll();
    expect(await store.since()).toMatchObject([
      {
        kind: "status.changed",
        sha: head,
        excerpt: "review/agent: success",
        pendingRuns: null,
      },
    ]);
  });
});

describe("GithubPoller text authors (#579)", () => {
  test("events store the issue or PR author and the head repo of CI", async () => {
    const sha = "4".repeat(40);
    addPull(7, sha, at(-100));
    const p = poller();
    await p.poll();
    advance(30);
    fake.reviews.set(7, [
      {
        id: nextId++,
        state: "APPROVED",
        html_url: "https://github.test/o/r/pull/7#r",
        user: { login: "carol" },
        author_association: "MEMBER",
        submitted_at: now(),
      },
    ]);
    fake.statuses.set(sha, [
      { id: nextId++, state: "success", context: "ci", updated_at: now() },
    ]);
    const run = addRun("completed");
    run.head_repository = { full_name: "mallory/r" };
    Object.assign(fake.issues[0] as Obj, {
      state: "closed",
      closed_at: now(),
      updated_at: now(),
    });
    Object.assign(fake.pulls.get(7) as Obj, { state: "closed" });
    fake.closedBy.set(7, "hd-test[bot]");
    await p.poll();
    const events = await store.since();
    const byKind = (kind: string) => events.find((e) => e.kind === kind);
    expect(byKind("pr.closed")).toMatchObject({
      actor: "hd-test[bot]",
      subjectAuthor: "bob",
      subjectAssociation: "COLLABORATOR",
    });
    expect(byKind("pr.review")).toMatchObject({
      actor: "carol",
      subjectAuthor: "bob",
      subjectAssociation: "COLLABORATOR",
    });
    const ci = events.filter(
      (e) => e.kind === "ci.completed" || e.kind === "status.changed",
    );
    expect(ci.find((e) => e.key.startsWith("status:"))?.headRepo).toBe("o/r");
    expect(ci.find((e) => e.key.startsWith("run:"))?.headRepo).toBe(
      "mallory/r",
    );
  });
});

describe("GithubPoller head repos and old PR rows (#579)", () => {
  test("a commit status of a tracked fork PR stores the fork's head repo", async () => {
    const sha = "5".repeat(40);
    addPull(8, sha, at(-100));
    (fake.pulls.get(8) as { head: Obj }).head.repo = {
      full_name: "mallory/r",
    };
    const p = poller();
    await p.poll();
    advance(30);
    fake.statuses.set(sha, [
      { id: nextId++, state: "failure", context: "ci", updated_at: now() },
    ]);
    await p.poll();
    const status = (await store.since()).find((e) =>
      e.key.startsWith("status:"),
    );
    expect(status?.headRepo).toBe("mallory/r");
  });

  test("a PR row tracked before #579, with no author or head repo, gets them on its next update", async () => {
    addPull(9, "6".repeat(40), at(-100));
    const p = poller();
    await p.poll();
    // As a row that an older server tracked.
    await db.query(
      "UPDATE github_poll_prs SET author = NULL, author_association = NULL, head_repo = NULL",
    );
    advance(30);
    Object.assign(fake.issues[0] as Obj, { updated_at: now() });
    Object.assign(fake.pulls.get(9) as Obj, { updated_at: now() });
    await p.poll();
    const [row] = await db.query(
      "SELECT author, author_association, head_repo FROM github_poll_prs WHERE number = 9",
    );
    expect(row).toEqual({
      author: "bob",
      author_association: "COLLABORATOR",
      head_repo: "o/r",
    });
  });
});

// The five cases of the #582 review, tested with #579, which turns the
// poller on.
describe("GithubPoller limits and skips", () => {
  const trackedPrs = async () =>
    (
      await db.query<{ number: number }>(
        "SELECT number FROM github_poll_prs ORDER BY number",
      )
    ).map((row) => Number(row.number));
  const pendingRuns = async () =>
    (
      await db.query<{ run_id: string | number }>(
        "SELECT run_id FROM github_poll_runs ORDER BY run_id",
      )
    ).map((row) => Number(row.run_id));

  test("a 404 on a pull request is skipped, and the PRs after it are tracked", async () => {
    const p = poller();
    await p.poll();
    advance(30);
    addPull(10, "1".repeat(40), at(25));
    // PR 9 is newer, so the list has it first. GitHub answers 404 for it.
    addPull(9, "2".repeat(40), now());
    fake.pulls.delete(9);
    await p.poll();
    expect(await trackedPrs()).toEqual([10]);
    expect(
      logs.some(
        (l) =>
          l.message === "github pull request read failed" &&
          l.number === 9 &&
          l.status === 404,
      ),
    ).toBe(true);
    // The issues list is saved, so the next poll does not read PR 9 again.
    fake.requests = [];
    advance(30);
    await p.poll();
    expect(fake.requests.filter((r) => r.path === "/pulls/9")).toEqual([]);
    expect((await kinds()).sort()).toEqual(["pr.opened", "pr.opened"]);
  });

  test("a 404 on a run drops the run", async () => {
    const run = addRun("in_progress", at(-10));
    const p = poller();
    await p.poll();
    expect(await pendingRuns()).toEqual([run.id as number]);
    advance(30);
    fake.runs = fake.runs.filter((r) => r !== run);
    await p.poll();
    expect(await pendingRuns()).toEqual([]);
    fake.requests = [];
    advance(30);
    await p.poll();
    expect(
      fake.requests.filter((r) => r.path.startsWith(`/actions/runs/${run.id}`)),
    ).toEqual([]);
  });

  test("a pending run is dropped 3 days after the poller saw it", async () => {
    const run = addRun("in_progress", at(-10));
    const p = poller();
    await p.poll();
    advance(3 * 24 * 3600 - 60);
    await p.poll();
    expect(await pendingRuns()).toEqual([run.id as number]);
    fake.requests = [];
    advance(61);
    await p.poll();
    expect(await pendingRuns()).toEqual([]);
    expect(
      fake.requests.filter((r) => r.path.startsWith(`/actions/runs/${run.id}`)),
    ).toEqual([]);
  });

  test("the row of a closed pull request is deleted 1 day after it closed", async () => {
    addPull(7, "a".repeat(40), at(-100));
    const p = poller();
    await p.poll();
    advance(30);
    Object.assign(fake.issues[0] as Obj, {
      state: "closed",
      closed_at: now(),
      updated_at: now(),
    });
    Object.assign(fake.pulls.get(7) as Obj, { state: "closed" });
    await p.poll();
    expect(await trackedPrs()).toEqual([7]);
    advance(24 * 3600 - 60);
    await p.poll();
    expect(await trackedPrs()).toEqual([7]);
    advance(61);
    await p.poll();
    expect(await trackedPrs()).toEqual([]);
  });

  test("at most 50 open pull requests are tracked: the ones that changed last", async () => {
    for (let n = 1; n <= 50; n++) {
      addPull(n, n.toString(16).padStart(40, "0"), at(-1000 + n));
    }
    const p = poller();
    await p.poll();
    expect(await trackedPrs()).toHaveLength(50);
    advance(30);
    for (let n = 51; n <= 55; n++) {
      addPull(n, n.toString(16).padStart(40, "0"), now());
    }
    fake.requests = [];
    await p.poll();
    const tracked = await trackedPrs();
    expect(tracked).toHaveLength(50);
    for (let n = 51; n <= 55; n++) expect(tracked).toContain(n);
    // The 5 that changed first are no longer read.
    const reviews = new Set(
      fake.requests
        .filter((r) => /^\/pulls\/\d+\/reviews/.test(r.path))
        .map((r) => Number(r.path.split("/")[2])),
    );
    expect(reviews.size).toBe(50);
    for (let n = 1; n <= 5; n++) {
      expect(tracked).not.toContain(n);
      expect(reviews.has(n)).toBe(false);
    }
  });
});

describe("GithubPoller merge-queue runs (#1046)", () => {
  const base = "a".repeat(40);
  const queueRun = (branch: string, headRepo = "o/r") =>
    Object.assign(addRun("completed"), {
      head_branch: branch,
      head_repository: { full_name: headRepo },
      head_sha: "e".repeat(40),
      conclusion: "failure",
      pull_requests: [],
    });

  test("a merge-queue run in the repo maps to its PR, and a fork run or another branch does not", async () => {
    const p = poller();
    await p.poll();
    advance(30);
    const queued = queueRun(`gh-readonly-queue/main/pr-42-${base}`);
    const nested = queueRun(`gh-readonly-queue/release/v2/pr-43-${base}`);
    const fork = queueRun(`gh-readonly-queue/main/pr-44-${base}`, "f/r");
    const plain = queueRun("feature");
    // GitHub's own PR list wins over the branch.
    const listed = Object.assign(
      queueRun(`gh-readonly-queue/main/pr-45-${base}`),
      { pull_requests: [{ number: 46 }] },
    );
    await p.poll();
    const runs = new Map(
      (await store.since()).map((event) => [event.key, event]),
    );
    const of = (run: Obj) => runs.get(`run:${run.id}:1`);
    expect(of(queued)).toMatchObject({
      kind: "ci.completed",
      number: 42,
      prNumbers: [42],
      branch: `gh-readonly-queue/main/pr-42-${base}`,
      headRepo: "o/r",
    });
    expect(of(nested)).toMatchObject({ number: 43, prNumbers: [43] });
    expect(of(fork)).toMatchObject({ number: null, prNumbers: [] });
    expect(of(plain)).toMatchObject({ number: null, prNumbers: [] });
    expect(of(listed)).toMatchObject({ number: 46, prNumbers: [46] });
  });

  test("a waiting merge-queue run in the repo gives deploy.waiting its PR, and a fork run does not", async () => {
    const p = poller();
    await p.poll();
    advance(30);
    const waiting = (branch: string, headRepo: string) => {
      const run = Object.assign(addRun("waiting"), {
        head_branch: branch,
        head_repository: { full_name: headRepo },
        pull_requests: [],
      });
      fake.pendingDeployments.set(run.id as number, [
        { environment: { id: 5, name: "chocolate" } },
      ]);
      return run;
    };
    const queued = waiting(`gh-readonly-queue/main/pr-42-${base}`, "o/r");
    const fork = waiting(`gh-readonly-queue/main/pr-44-${base}`, "f/r");
    // The first poll adds the runs; the next one reads them.
    await p.poll();
    advance(30);
    await p.poll();
    const events = new Map(
      (await store.since())
        .filter((e) => e.kind === "deploy.waiting")
        .map((e) => [e.key, e]),
    );
    expect(events.get(`waiting:${queued.id}:1:5`)).toMatchObject({
      number: 42,
      prNumbers: [42],
    });
    expect(events.get(`waiting:${fork.id}:1:5`)).toMatchObject({
      number: null,
      prNumbers: [],
    });
  });

  test("mergeQueuePr reads only the merge-queue branch form", () => {
    const sha = "0123456789abcdef".repeat(4);
    expect(
      mergeQueuePr(`gh-readonly-queue/main/pr-1033-${sha.slice(0, 40)}`),
    ).toBe(1033);
    expect(mergeQueuePr(`gh-readonly-queue/a/b/c/pr-7-${sha}`)).toBe(7);
    for (const branch of [
      null,
      "main",
      `gh-readonly-queue/pr-7-${sha.slice(0, 40)}`,
      `gh-readonly-queue/main/pr-0-${sha.slice(0, 40)}`,
      `gh-readonly-queue/main/pr-07-${sha.slice(0, 40)}`,
      `gh-readonly-queue/main/pr-7-${sha.slice(0, 39)}`,
      `gh-readonly-queue/main/pr-7-${sha.slice(0, 40).toUpperCase()}`,
      `gh-readonly-queue/main/pr-7-${sha.slice(0, 40)}-x`,
      `x/gh-readonly-queue/main/pr-7-${sha.slice(0, 40)}`,
      `gh-readonly-queue/main/pr-12345678901-${sha.slice(0, 40)}`,
    ]) {
      expect(mergeQueuePr(branch)).toBeNull();
    }
  });
});

describe("GithubEventStore", () => {
  test("it deletes events 7 days after it recorded them", async () => {
    const event = {
      key: "comment:1",
      kind: "issue.comment" as const,
      repo: "o/r",
      number: 1,
      sha: null,
      branch: null,
      prNumbers: [],
      actor: "alice",
      authorAssociation: "MEMBER",
      url: "https://github.test/o/r/issues/1",
      at: new Date(clock),
      excerpt: "hi",
    };
    const seen: string[] = [];
    store.onRecorded = (events) => seen.push(...events.map((e) => e.key));
    expect(await store.record([event, event])).toHaveLength(1);
    expect(await store.record([event])).toEqual([]);
    expect(seen).toEqual(["comment:1"]);
    advance(7 * 24 * 3600 - 1);
    await store.prune();
    expect(await store.since()).toHaveLength(1);
    advance(2);
    await store.prune();
    expect(await store.since()).toEqual([]);
  });
});
