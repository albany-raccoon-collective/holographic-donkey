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
  /** Answers by path prefix, such as 403 for `/actions/runs`. */
  fail: Map<string, { status: number; headers?: Record<string, string> }>;
  requests: { path: string; etag: string | null }[];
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
    if (path === "/app/installations/1/access_tokens") {
      return Response.json({
        token: "test-token-not-real",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    const repoPath = path.replace(/^\/repos\/o\/r/, "");
    fake.requests.push({
      path: `${repoPath}${url.search}`,
      etag: request.headers.get("if-none-match"),
    });
    for (const [prefix, failure] of fake.fail) {
      if (repoPath.startsWith(prefix)) {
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
      const runs = [...fake.runs].sort(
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
    let match = repoPath.match(/^\/pulls\/(\d+)$/);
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
    state: "open",
    html_url: `https://github.test/o/r/pull/${number}`,
    head: { sha, ref: `branch-${number}` },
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
  "/actions/runs?",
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
      "ci.completed",
      "issue.comment",
      "pr.merged",
      "pr.review",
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
      kind: "ci.completed",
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
    ]);
    await p.poll();
    expect(await store.since()).toMatchObject([
      { kind: "ci.completed", sha, number: 7, excerpt: "ci: failure" },
    ]);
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
