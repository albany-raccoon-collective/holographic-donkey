import { afterEach, describe, expect, test } from "bun:test";
import type { Thread } from "@holographic-donkey/protocol";
import {
  type ListedThread,
  listedThreads,
  listedViews,
  listThreads,
  threadView,
} from "./routes/threads.ts";
import {
  type ActiveUser,
  activeUser,
  type Harness,
  reauth,
  startServer,
  WEB_ORIGIN,
} from "./test/harness.ts";

// The thread lists (#982): `GET /api/threads` and `list_threads` make the
// views of all listed threads with a fixed number of queries, and
// `list_threads` makes only the views of its page. Each user sees the same
// threads and the same fields as with one view for each thread.

let h: Harness;
afterEach(() => h?.close());

const REPO = "scratch-org/scratch-repo";

async function fixture() {
  h = await startServer();
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  const carol = await activeUser(h, "carol");
  h.github.reach.set("alice-gh", [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await alice.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state") as string;
  await alice.client.req(
    "GET",
    `/api/github/callback?code=alice-gh-oauthcode&state=${state}`,
  );
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
  });
  expect(project.status).toBe(201);
  return {
    alice,
    bob,
    carol,
    projectId: project.body.project.id as string,
  };
}

/** Counts the queries of the server's database while `fn` runs. */
async function countQueries(fn: () => Promise<unknown>): Promise<number> {
  const query = h.db.query;
  let count = 0;
  h.db.query = ((text: string, params?: unknown[]) => {
    count++;
    return query(text, params);
  }) as typeof query;
  try {
    await fn();
  } finally {
    h.db.query = query;
  }
  return count;
}

/**
 * Adds `n` threads of `userId` with SQL, each with a member row, a husk,
 * and 2 notices. Thread `i` is created `i` seconds after `base`.
 */
async function seedThreads(
  projectId: string,
  userId: string,
  n: number,
  prefix: string,
  title = "seeded",
) {
  const base = "2026-12-01T00:00:00Z";
  await h.db.query(
    `INSERT INTO threads (id, project_id, creator_user_id, title, created_at, updated_at)
     SELECT $4 || i, $1, $2, $6 || ' ' || i,
       $3::timestamptz + i * interval '1 second', $3::timestamptz
     FROM generate_series(1, $5::int) i`,
    [projectId, userId, base, prefix, n, title],
  );
  await h.db.query(
    `INSERT INTO thread_members (thread_id, user_id, added_at)
     SELECT $3 || i, $1, $2::timestamptz FROM generate_series(1, $4::int) i`,
    [userId, base, prefix, n],
  );
  await h.db.query(
    `INSERT INTO husks (id, thread_id, state, created_at, updated_at)
     SELECT 'husk-' || $2 || i, $2 || i, 'stopped', $1::timestamptz, $1::timestamptz
     FROM generate_series(1, $3::int) i`,
    [base, prefix, n],
  );
  await h.db.query(
    `INSERT INTO thread_notices (thread_id, message, created_at)
     SELECT $2 || i, 'notice ' || k, $1::timestamptz
     FROM generate_series(1, $3::int) i, generate_series(1, 2) k`,
    [base, prefix, n],
  );
}

async function mcpToken(user: ActiveUser) {
  await reauth(h, user);
  const reply = await user.client.req("POST", "/api/me/mcp-tokens", {
    name: "t",
    scope: "read",
  });
  expect(reply.status).toBe(201);
  return reply.body.value as string;
}

/** Calls `list_threads` on /mcp and gives its structured result. */
async function listThreadsTool(
  value: string,
  args: Record<string, unknown> = {},
) {
  const res = await fetch(`${h.base}/mcp`, {
    method: "POST",
    headers: {
      host: new URL(WEB_ORIGIN).host,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      authorization: `Bearer ${value}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_threads", arguments: args },
    }),
  });
  const text = await res.text();
  const json = JSON.parse(
    text.startsWith("{") ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? ""),
  );
  expect(json.result.isError).toBeUndefined();
  return json.result.structuredContent as {
    threads: { id: string }[];
    more: boolean;
    nextOffset: number;
  };
}

/** All pages of `list_threads`, and the number of pages. */
async function allPages(value: string, args: Record<string, unknown> = {}) {
  const threads: Record<string, unknown>[] = [];
  let offset = 0;
  let pages = 0;
  for (;;) {
    const page = await listThreadsTool(value, { ...args, offset });
    pages++;
    threads.push(...page.threads);
    if (!page.more) return { threads, pages };
    offset = page.nextOffset;
  }
}

describe("the queries of a thread list do not grow with its length (#982)", () => {
  test("GET /api/threads: the same number of queries for 5 and for 50 threads", async () => {
    const { alice, projectId } = await fixture();
    await seedThreads(projectId, alice.id, 5, "a-");
    const five = await countQueries(() =>
      alice.client.req("GET", "/api/threads"),
    );
    await seedThreads(projectId, alice.id, 45, "b-");
    let listed = 0;
    const fifty = await countQueries(async () => {
      listed = (await alice.client.req("GET", "/api/threads")).body.threads
        .length;
    });
    expect(listed).toBe(50);
    expect(fifty).toBe(five);
  });

  test("list_threads: the same number of queries for each page, for 5 and for 50 threads", async () => {
    const { alice, projectId } = await fixture();
    const value = await mcpToken(alice);
    // 34 threads with a long title fill one page (#973).
    const title = "t".repeat(190);
    await seedThreads(projectId, alice.id, 5, "a-", title);
    const five = await countQueries(() => listThreadsTool(value));
    await seedThreads(projectId, alice.id, 45, "b-", title);
    let got = { threads: [] as Record<string, unknown>[], pages: 0 };
    const fifty = await countQueries(async () => {
      got = await allPages(value);
    });
    expect(got.threads.length).toBe(50);
    // A page holds fewer than 50 threads, so the views of 50 threads take
    // more than one call. Each call costs at most one more round of views
    // than a list of 5.
    expect(got.pages).toBeGreaterThan(1);
    expect(fifty).toBeLessThanOrEqual(got.pages * (five + VIEW_QUERIES));
  });

  test("list_threads makes the views of its page only", async () => {
    const { alice, projectId } = await fixture();
    const value = await mcpToken(alice);
    await seedThreads(projectId, alice.id, 200, "a-", "t".repeat(190));
    const views = await countViews(() => listThreadsTool(value));
    const page = (await listThreadsTool(value)).threads.length;
    expect(page).toBeGreaterThan(20);
    expect(page).toBeLessThan(200);
    // The page, and at most a part of a round that did not fit.
    expect(views).toBeGreaterThanOrEqual(page);
    expect(views).toBeLessThan(2 * page);
  });
  test("a list_threads page with short titles holds more threads than one round of views", async () => {
    const { alice, projectId } = await fixture();
    const value = await mcpToken(alice);
    await seedThreads(projectId, alice.id, 80, "a-");
    const page = await listThreadsTool(value);
    // About 55 threads with a short title fit one page, more than the 40
    // views of the first round.
    expect(page.threads.length).toBeGreaterThan(40);
    expect(page.threads.length).toBeLessThan(80);
    expect(page.more).toBe(true);
    expect(page.nextOffset).toBe(page.threads.length);
    expect(JSON.stringify(page).length).toBeGreaterThan(19_000);
  });

  test("a listed thread that is gone before its view gets 404, as before", async () => {
    const { alice, projectId } = await fixture();
    await seedThreads(projectId, alice.id, 2, "a-");
    const rows = await listedThreads(h.app.services, alice.id);
    expect(rows.map((row) => row.id)).toEqual(["a-2", "a-1"]);
    const gone = [...rows, { ...(rows[0] as ListedThread), id: "gone" }];
    await expect(
      listedViews(h.app.services, alice.id, gone),
    ).rejects.toMatchObject({ code: "not-found" });
  });
});

/** The queries of one round of views for a list of threads. */
const VIEW_QUERIES = 6;

/** Counts the rows of `threads` that the view queries read while `fn` runs. */
async function countViews(fn: () => Promise<unknown>): Promise<number> {
  const query = h.db.query;
  let views = 0;
  h.db.query = (async (text: string, params?: unknown[]) => {
    const rows = await query(text, params);
    if (text.includes("AS owner_visibility")) views += rows.length;
    return rows;
  }) as typeof query;
  try {
    await fn();
  } finally {
    h.db.query = query;
  }
  return views;
}

describe("a batched list shows each user the same threads and fields (#982)", () => {
  test("membership, visibility, public threads, pins, subthreads, deleted and archived threads", async () => {
    const { alice, bob, carol, projectId } = await fixture();
    const s = h.app.services;
    let t = Date.parse("2026-12-01T00:00:00Z");
    const at = () => {
      t += 1000;
      return new Date(t).toISOString();
    };
    const thread = async (
      id: string,
      creator: string,
      members: string[],
      extra: {
        visibility?: string;
        husk?: string;
        archived?: boolean;
        deleted?: boolean;
      } = {},
    ) => {
      const created = at();
      await h.db.query(
        `INSERT INTO threads (id, project_id, creator_user_id, title, created_at,
           updated_at, visibility, husk_thread_id, parent_thread_id, depth,
           archived_at, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $7, $8, $9, $10)`,
        [
          id,
          projectId,
          creator,
          `title of ${id}`,
          created,
          extra.visibility ?? "private",
          extra.husk ?? null,
          extra.husk ? 1 : 0,
          extra.archived ? at() : null,
          extra.deleted ? at() : null,
        ],
      );
      for (const user of members) {
        await h.db.query(
          "INSERT INTO thread_members (thread_id, user_id, added_at) VALUES ($1, $2, $3)",
          [id, user, at()],
        );
      }
    };
    const a = alice.id;
    const b = bob.id;
    const c = carol.id;
    // Own and shared threads, with a husk, turns, and notices.
    await thread("own", a, [a]);
    await thread("shared", a, [a, b]);
    await thread("bob-private", b, [b]);
    await thread("carol-read", c, [c], { visibility: "public-read" });
    await thread("carol-write", c, [c, a], { visibility: "public-read-write" });
    await thread("carol-private", c, [c]);
    // A subthread of a public thread has the visibility of its owner.
    await thread("carol-sub", c, [c], { husk: "carol-read" });
    await thread("own-sub", a, [a, b], { husk: "own" });
    await thread("archived", a, [a], { archived: true });
    await thread("archived-public", b, [b], {
      visibility: "public-read",
      archived: true,
    });
    await thread("deleted", a, [a, b], { deleted: true });
    await thread("deleted-public", c, [c], {
      visibility: "public-read",
      deleted: true,
    });
    // Pins: a public thread of carol, a private thread of carol (not
    // listed), a deleted public thread (not listed), and an own thread.
    for (const [user, id] of [
      [a, "carol-read"],
      [a, "carol-private"],
      [a, "deleted-public"],
      [a, "shared"],
      [b, "carol-sub"],
    ] as const) {
      await h.db.query(
        "INSERT INTO thread_pins (user_id, thread_id, pinned_at) VALUES ($1, $2, $3)",
        [user, id, at()],
      );
    }
    // Husks: two for "own" (the newest counts, also for "own-sub"), one for
    // "carol-read" and "shared".
    for (const [id, owner, state] of [
      ["h-own-old", "own", "deleted"],
      ["h-own", "own", "running"],
      ["h-carol", "carol-read", "stopped"],
      ["h-shared", "shared", "paused"],
    ] as const) {
      await h.db.query(
        "INSERT INTO husks (id, thread_id, state, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)",
        [id, owner, state, at()],
      );
    }
    // Turns: a running turn in "own", a queued turn in "own-sub", and an
    // ended turn in "shared" for "your turn".
    for (const [turn, id, status, ended] of [
      ["turn-run", "own", "running", false],
      ["turn-queue", "own-sub", "queued", false],
      ["turn-end", "shared", "succeeded", true],
    ] as const) {
      await h.db.query(
        "INSERT INTO messages (turn_id, thread_id, sender_user_id, text, created_at) VALUES ($1, $2, $3, 'hi', $4)",
        [turn, id, a, at()],
      );
      await h.db.query(
        `INSERT INTO turns (id, thread_id, sender_user_id, status, queued_at, ended_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [turn, id, a, status, at(), ended ? at() : null],
      );
    }
    // Notices: 55 in "shared" (a view keeps the last 50), 2 in "carol-read".
    for (let i = 0; i < 55; i++) {
      await h.db.query(
        "INSERT INTO thread_notices (thread_id, message, kind, created_at) VALUES ('shared', $1, $2, $3)",
        [`notice ${i}`, i % 2 ? "restore" : null, at()],
      );
    }
    for (const message of ["first", "second"]) {
      await h.db.query(
        "INSERT INTO thread_notices (thread_id, message, created_at) VALUES ('carol-read', $1, $2)",
        [message, at()],
      );
    }

    /** One view for each thread: the code that the lists used before. */
    const oneByOne = async (userId: string, list: Thread[]) => {
      const views = [];
      for (const listed of list) {
        const view = await threadView(
          s.db,
          listed.id,
          s.config.lifecycle,
          userId,
          s.turns.viewStatus,
          s.config.webOrigin,
        );
        views.push(view);
      }
      return views;
    };
    const check = async (
      user: ActiveUser,
      filter: Parameters<typeof listThreads>[2],
      expected: string[],
    ) => {
      const list = await listThreads(s, user.id, filter);
      expect(list.map((x) => x.id)).toEqual(expected);
      const views = await oneByOne(user.id, list);
      expect(
        list.map(({ yourTurn, pinned, pinnedAt, ...view }) => view),
      ).toEqual(views as Thread[]);
      return list;
    };

    // Newest first.
    const aliceAll = await check(alice, { withPins: true }, [
      "archived",
      "own-sub",
      "carol-write",
      "carol-read",
      "shared",
      "own",
    ]);
    expect(aliceAll.map((x) => [x.id, x.member, x.pinned, x.yourTurn])).toEqual(
      [
        ["archived", true, false, false],
        ["own-sub", true, false, false],
        ["carol-write", true, false, false],
        ["carol-read", false, true, false],
        ["shared", true, true, true],
        ["own", true, false, false],
      ],
    );
    const own = aliceAll.find((x) => x.id === "own") as Thread;
    const ownSub = aliceAll.find((x) => x.id === "own-sub") as Thread;
    const shared = aliceAll.find((x) => x.id === "shared") as Thread;
    expect(own.husk?.state).toBe("running");
    expect(ownSub.husk?.state).toBe("running");
    expect(own.activeTurnId).toBe("turn-run");
    expect(ownSub.turnQueued).toBe(true);
    expect(ownSub.members.map((m) => m.id)).toEqual([a, b]);
    expect(shared.notices.length).toBe(50);
    expect(shared.notices[0]?.message).toBe("notice 5");
    expect(shared.notices[49]?.message).toBe("notice 54");
    await check(alice, {}, [
      "archived",
      "own-sub",
      "carol-write",
      "shared",
      "own",
    ]);
    await check(alice, { deleted: true }, ["deleted"]);
    const alicePublic = await check(alice, { public: true }, [
      "archived-public",
      "carol-sub",
      "carol-read",
    ]);
    expect(alicePublic.map((x) => [x.visibility, x.member])).toEqual([
      ["public-read", false],
      ["public-read", false],
      ["public-read", false],
    ]);
    await check(bob, { withPins: true }, [
      "archived-public",
      "own-sub",
      "carol-sub",
      "bob-private",
      "shared",
    ]);
    await check(bob, { deleted: true }, ["deleted"]);
    await check(bob, { public: true }, [
      "carol-sub",
      "carol-write",
      "carol-read",
    ]);
    await check(carol, { withPins: true }, [
      "carol-sub",
      "carol-private",
      "carol-write",
      "carol-read",
    ]);
    await check(carol, { deleted: true }, ["deleted-public"]);
    await check(carol, { public: true }, ["archived-public"]);

    // list_threads gives the same threads and fields as GET /api/threads.
    for (const user of [alice, bob, carol]) {
      const value = await mcpToken(user);
      for (const filter of [
        {},
        { archived: true },
        { deleted: true },
        { public: true },
        { public: true, archived: true },
      ]) {
        const web = (await listThreads(s, user.id, {
          deleted: "deleted" in filter,
          public: "public" in filter,
        })) as (Thread & { yourTurn: boolean })[];
        const archived = "archived" in filter;
        const expected = web
          .filter(
            (x) => "deleted" in filter || (x.archivedAt !== null) === archived,
          )
          .map((x) => ({
            id: x.id,
            title: x.title,
            url: x.url,
            kind: x.kind,
            huskThreadId: x.huskThreadId,
            parentThreadId: x.parentThreadId,
            projectId: x.projectId,
            repo: x.repo,
            activeTurnId: x.activeTurnId,
            turnQueued: x.turnQueued,
            yourTurn: x.yourTurn,
            archivedAt: x.archivedAt,
            deletedAt: x.deletedAt,
            visibility: x.visibility,
            member: x.member,
            huskState: x.husk?.state ?? null,
            updatedAt: x.updatedAt,
          }));
        expect((await allPages(value, filter)).threads).toEqual(expected);
      }
    }
  });
});
