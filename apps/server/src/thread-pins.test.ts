import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MAX_PINS, ThreadSchema } from "@holographic-donkey/protocol";
import { mcpTools } from "./mcp-tools.ts";
import {
  type ActiveUser,
  activeUser,
  type Harness,
  reauth,
  startServer,
  until,
} from "./test/harness.ts";

// Thread pins (#784): a per-user pin of a thread that the user can read.
// Only `GET /api/threads` shows it, to its user only.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";

/** alice owns a project and a thread shared with bob. carol is not a member. */
async function fixture() {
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
  const projectId = project.body.project.id as string;
  const newThread = async (title: string) => {
    const created = await alice.client.req("POST", "/api/threads", {
      projectId,
      title,
    });
    expect(created.status).toBe(201);
    return created.body.thread.id as string;
  };
  const threadId = await newThread("Shared work");
  const shared = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/members`,
    { username: "bob" },
  );
  expect(shared.status).toBe(201);
  return { alice, bob, carol, threadId, newThread };
}

const pin = (user: ActiveUser, threadId: string) =>
  user.client.req("PUT", `/api/threads/${threadId}/pin`);
const unpin = (user: ActiveUser, threadId: string) =>
  user.client.req("DELETE", `/api/threads/${threadId}/pin`);

/** The user's default list, each thread parsed with the protocol schema. */
async function list(user: ActiveUser, query = "") {
  const reply = await user.client.req("GET", `/api/threads${query}`);
  expect(reply.status).toBe(200);
  return (reply.body.threads as unknown[]).map((t) => ThreadSchema.parse(t));
}

async function pinOf(user: ActiveUser, threadId: string, query = "") {
  const thread = (await list(user, query)).find((t) => t.id === threadId);
  return thread && { pinned: thread.pinned, pinnedAt: thread.pinnedAt };
}

/** The creator sets the visibility; the session has a recent reauth. */
async function setVisibility(
  user: ActiveUser,
  threadId: string,
  visibility: "private" | "public-read",
) {
  await reauth(h, user);
  const reply = await user.client.req(
    "PATCH",
    `/api/threads/${threadId}/visibility`,
    { visibility },
  );
  expect(reply.status).toBe(200);
}

/** How many times the thread is in the user's list. */
async function timesListed(user: ActiveUser, threadId: string, query = "") {
  return (await list(user, query)).filter((t) => t.id === threadId).length;
}

describe("pin and unpin (#784)", () => {
  test("a pin shows in the list with its time, and an unpin clears it", async () => {
    const { alice, threadId } = await fixture();
    expect(await pinOf(alice, threadId)).toEqual({
      pinned: false,
      pinnedAt: null,
    });
    const pinned = await pin(alice, threadId);
    expect(pinned.status).toBe(204);
    const at = new Date(h.clock.t).toISOString();
    expect(await pinOf(alice, threadId)).toEqual({
      pinned: true,
      pinnedAt: at,
    });
    // A second pin keeps the first time.
    h.advance(60_000);
    expect((await pin(alice, threadId)).status).toBe(204);
    expect((await pinOf(alice, threadId))?.pinnedAt).toBe(at);
    expect((await unpin(alice, threadId)).status).toBe(204);
    expect(await pinOf(alice, threadId)).toEqual({
      pinned: false,
      pinnedAt: null,
    });
    // An unpin of a thread that is not pinned is a success too.
    expect((await unpin(alice, threadId)).status).toBe(204);
  });

  test("a pin is for its user only", async () => {
    const { alice, bob, threadId } = await fixture();
    expect((await pin(bob, threadId)).status).toBe(204);
    expect((await pinOf(bob, threadId))?.pinned).toBe(true);
    expect((await pinOf(alice, threadId))?.pinned).toBe(false);
    const read = await alice.client.req("GET", `/api/threads/${threadId}`);
    expect(read.body.thread.pinned).toBeUndefined();
    // alice's unpin does not touch bob's pin.
    expect((await unpin(alice, threadId)).status).toBe(204);
    expect((await pinOf(bob, threadId))?.pinned).toBe(true);
  });

  test("a user who cannot read the thread gets 404, and a reader of a public thread can pin it", async () => {
    const { alice, carol, threadId } = await fixture();
    expect((await pin(carol, threadId)).status).toBe(404);
    expect((await unpin(carol, threadId)).status).toBe(404);
    expect((await pin(carol, "no-such-thread")).status).toBe(404);
    const rows = await h.db.query("SELECT 1 FROM thread_pins");
    expect(rows).toHaveLength(0);

    await reauth(h, alice);
    const made = await alice.client.req(
      "PATCH",
      `/api/threads/${threadId}/visibility`,
      { visibility: "public-read" },
    );
    expect(made.status).toBe(200);
    expect((await pin(carol, threadId)).status).toBe(204);
    // The default list shows the pinned public thread with member false, so
    // the sidebar can show it in Pinned. The public list marks it too.
    const listed = (await list(carol)).find((t) => t.id === threadId);
    expect(listed).toMatchObject({
      member: false,
      pinned: true,
      yourTurn: false,
    });
    expect((await pinOf(carol, threadId, "?public=true"))?.pinned).toBe(true);
    // list_threads lists only the threads that carol is a member of.
    const tools = mcpTools(h.app.services);
    const listTool = tools.find((t) => t.name === "list_threads");
    const result = (await listTool?.handler(
      { userId: carol.id, scope: "read" } as never,
      { archived: false, deleted: false, public: false, offset: 0 },
    )) as { threads: unknown[] } | undefined;
    expect(JSON.stringify(result)).not.toContain(threadId);

    // Back to private: carol cannot read it, so it is not listed, and her
    // pin does not count to the limit.
    await reauth(h, alice);
    await alice.client.req("PATCH", `/api/threads/${threadId}/visibility`, {
      visibility: "private",
    });
    expect(await pinOf(carol, threadId)).toBeUndefined();
    expect((await pin(carol, threadId)).status).toBe(404);
  });
});

describe("pins of public threads in each list (#784)", () => {
  test("the public list shows only the reader's own pin", async () => {
    const { alice, bob, carol, newThread } = await fixture();
    const open = await newThread("Open work");
    await setVisibility(alice, open, "public-read");
    // carol pins it. bob is not a member either, and sees no pin.
    expect((await pin(carol, open)).status).toBe(204);
    expect(await timesListed(bob, open, "?public=true")).toBe(1);
    expect(await pinOf(bob, open, "?public=true")).toEqual({
      pinned: false,
      pinnedAt: null,
    });
    expect((await pinOf(carol, open, "?public=true"))?.pinned).toBe(true);
  });

  test("a pinned public thread of a non-member is not in the deleted list, and is not listed after a delete", async () => {
    const { alice, carol, newThread } = await fixture();
    const open = await newThread("Open work");
    await setVisibility(alice, open, "public-read");
    expect((await pin(carol, open)).status).toBe(204);
    expect(await timesListed(carol, open)).toBe(1);
    expect(await timesListed(carol, open, "?deleted=true")).toBe(0);
    expect(
      (await alice.client.req("DELETE", `/api/threads/${open}`)).status,
    ).toBe(204);
    expect(await timesListed(carol, open)).toBe(0);
    expect(await timesListed(carol, open, "?deleted=true")).toBe(0);
  });

  test("a member's pinned public thread is listed one time", async () => {
    const { alice, threadId } = await fixture();
    await setVisibility(alice, threadId, "public-read");
    expect((await pin(alice, threadId)).status).toBe(204);
    expect(await timesListed(alice, threadId)).toBe(1);
    expect((await pinOf(alice, threadId))?.pinned).toBe(true);
  });
});

describe("the pin limit (#784)", () => {
  test("the pin of a thread that the user can no longer read does not count", async () => {
    const { alice, carol, newThread } = await fixture();
    const ids: string[] = [];
    for (let i = 0; i <= MAX_PINS; i++) {
      const id = await newThread(`Open ${i}`);
      await setVisibility(alice, id, "public-read");
      ids.push(id);
    }
    for (const id of ids.slice(0, MAX_PINS)) {
      expect((await pin(carol, id)).status).toBe(204);
    }
    const extra = ids[MAX_PINS] as string;
    expect((await pin(carol, extra)).body.error?.code).toBe("pin-limit");
    // carol cannot read the first thread now, so its pin does not count.
    await setVisibility(alice, ids[0] as string, "private");
    expect((await pin(carol, extra)).status).toBe(204);
  });

  test(`a pin past ${MAX_PINS} gets 409 pin-limit, and deleted threads do not count`, async () => {
    const { alice, threadId, newThread } = await fixture();
    const ids: string[] = [];
    for (let i = 0; i < MAX_PINS; i++) {
      const id = await newThread(`Thread ${i}`);
      ids.push(id);
      expect((await pin(alice, id)).status).toBe(204);
    }
    const refused = await pin(alice, threadId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("pin-limit");
    // A thread that is pinned already is not a new pin.
    expect((await pin(alice, ids[0] as string)).status).toBe(204);
    // A deleted thread keeps its pin, and the pin does not count.
    const deleted = await alice.client.req("DELETE", `/api/threads/${ids[0]}`);
    expect(deleted.status).toBe(204);
    expect((await pin(alice, threadId)).status).toBe(204);
    const rows = await h.db.query(
      "SELECT 1 FROM thread_pins WHERE user_id = $1",
      [alice.id],
    );
    expect(rows).toHaveLength(MAX_PINS + 1);
  });

  test("two pins at the same time cannot both pass the limit", async () => {
    const { alice, threadId, newThread } = await fixture();
    for (let i = 0; i < MAX_PINS - 1; i++) {
      expect((await pin(alice, await newThread(`Thread ${i}`))).status).toBe(
        204,
      );
    }
    const other = await newThread("Other");
    const [a, b] = await Promise.all([pin(alice, threadId), pin(alice, other)]);
    expect([a.status, b.status].sort()).toEqual([204, 409]);
  });
});

describe("a pin that races another pin of the same user (#784)", () => {
  // PGlite has one connection, so no second transaction can hold the user
  // row while the pin waits. The server-postgres check runs this test.
  test.skipIf(!process.env.HD_TEST_DATABASE_URL)(
    "a pin waits for the user's row lock, and then counts the other pin, on Postgres",
    async () => {
      const { alice, threadId, newThread } = await fixture();
      for (let i = 0; i < MAX_PINS - 1; i++) {
        expect((await pin(alice, await newThread(`Thread ${i}`))).status).toBe(
          204,
        );
      }
      const last = await newThread("Last");
      // A pin of the last free place, not yet committed.
      let commit = () => {};
      const committed = new Promise<void>((resolve) => {
        commit = resolve;
      });
      let holding = () => {};
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      const other = h.db.transaction(async (tx) => {
        await tx.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [
          alice.id,
        ]);
        await tx.query(
          "INSERT INTO thread_pins (user_id, thread_id, pinned_at) VALUES ($1, $2, now())",
          [alice.id, last],
        );
        holding();
        await committed;
      });
      await held;
      const late = pin(alice, threadId);
      await until(
        async () =>
          (
            await h.db.query(
              `SELECT 1 FROM pg_stat_activity
               WHERE application_name = current_setting('application_name')
                 AND wait_event_type = 'Lock'
                 AND query LIKE 'SELECT 1 FROM users WHERE id = $1 FOR UPDATE'`,
            )
          ).length === 1,
      );
      commit();
      await other;
      const reply = await late;
      expect([reply.status, reply.body.error?.code]).toEqual([
        409,
        "pin-limit",
      ]);
    },
  );
});

describe("the lock order of a pin (#784)", () => {
  // PGlite has one connection, so no second transaction can hold a row
  // while the pin waits. The server-postgres check runs this test.
  test.skipIf(!process.env.HD_TEST_DATABASE_URL)(
    "a pin and a writer that holds the thread row and then takes the user row do not deadlock, on Postgres",
    async () => {
      const { alice, threadId } = await fixture();
      // As an agent send or a GitHub subscribe: the thread row first, then
      // the user row.
      let next = () => {};
      const go = new Promise<void>((resolve) => {
        next = resolve;
      });
      let holding = () => {};
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      const writer = h.db.transaction(async (tx) => {
        await tx.query("SELECT 1 FROM threads WHERE id = $1 FOR UPDATE", [
          threadId,
        ]);
        holding();
        await go;
        await tx.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [
          alice.id,
        ]);
      });
      await held;
      const pinned = pin(alice, threadId);
      // The pin waits for a lock that the writer holds.
      await until(
        async () =>
          (
            await h.db.query(
              `SELECT 1 FROM pg_stat_activity
               WHERE application_name = current_setting('application_name')
                 AND wait_event_type = 'Lock'`,
            )
          ).length === 1,
      );
      next();
      await writer;
      expect((await pinned).status).toBe(204);
      expect((await pinOf(alice, threadId))?.pinned).toBe(true);
    },
  );
});

describe("pins of deleted and archived threads (#784)", () => {
  test("a deleted thread keeps its pin but is not listed, and cannot get a new pin", async () => {
    const { alice, threadId, newThread } = await fixture();
    expect((await pin(alice, threadId)).status).toBe(204);
    const other = await newThread("Other");
    expect(
      (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
    ).toBe(204);
    expect(
      (await alice.client.req("DELETE", `/api/threads/${other}`)).status,
    ).toBe(204);
    expect(await pinOf(alice, threadId)).toBeUndefined();
    // The Deleted list shows the pin mark, and the sidebar does not put it in
    // Pinned.
    expect((await pinOf(alice, threadId, "?deleted=true"))?.pinned).toBe(true);
    const refused = await pin(alice, other);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("thread-deleted");
    // After an undelete, the kept pin shows again.
    expect(
      (await alice.client.req("POST", `/api/threads/${threadId}/undelete`, {}))
        .status,
    ).toBe(204);
    expect((await pinOf(alice, threadId))?.pinned).toBe(true);
    // A member can unpin a deleted thread.
    expect((await unpin(alice, other)).status).toBe(204);
  });

  test("an archived thread that is pinned is listed with its archived mark", async () => {
    const { alice, threadId } = await fixture();
    expect((await pin(alice, threadId)).status).toBe(204);
    const archived = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/archive`,
      {},
    );
    expect(archived.status).toBe(200);
    const thread = (await list(alice)).find((t) => t.id === threadId);
    expect(thread?.pinned).toBe(true);
    expect(thread?.archivedAt).not.toBeNull();
  });
});
