import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  STORE_DATA_NOTE,
  STORE_GET_MAX_BYTES,
  STORE_MAX_BYTES_PER_PROJECT,
  STORE_MAX_KEYS_PER_PROJECT,
  STORE_MAX_VALUE_BYTES,
  STORE_MAX_VERSIONS,
  StoreDeleteResultSchema,
  StoreGetResultSchema,
  StoreItemViewSchema,
  StoreListResultSchema,
  StorePutResultSchema,
} from "@holographic-donkey/protocol";
import type { Db } from "./db.ts";
import {
  callTool,
  MAX_RESULT_CHARS,
  type McpCaller,
  mcpTools,
} from "./mcp-tools.ts";
import { ObjectStore } from "./store.ts";
import {
  type ActiveUser,
  activeUser,
  type Harness,
  reauth,
  startServer,
} from "./test/harness.ts";

// The object store for husks (#773, part 2): the tools store_put, store_get,
// store_list, and store_delete, the access rules of each scope, the limits,
// the version history, the purge with a thread and a project, the audit
// rows, and the web routes of the project Store page.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";

async function withGithub(name: string): Promise<ActiveUser> {
  const user = await activeUser(h, name);
  h.github.reach.set(`${name}-gh`, [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await user.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state");
  await user.client.req(
    "GET",
    `/api/github/callback?code=${name}-gh-x&state=${state}`,
  );
  return user;
}

async function newProject(user: ActiveUser): Promise<string> {
  const reply = await user.client.req("POST", "/api/projects", { repo: REPO });
  expect(reply.status).toBe(201);
  return reply.body.project.id;
}

async function newThread(user: ActiveUser, projectId: string, title = "T") {
  const made = await user.client.req("POST", "/api/threads", {
    projectId,
    title,
  });
  expect(made.status).toBe(201);
  return made.body.thread.id as string;
}

async function addMember(owner: ActiveUser, threadId: string, name: string) {
  const added = await owner.client.req(
    "POST",
    `/api/threads/${threadId}/members`,
    { username: name },
  );
  expect(added.status).toBe(201);
}

async function setVisibility(
  owner: ActiveUser,
  threadId: string,
  visibility: "private" | "public-read" | "public-read-write",
) {
  await reauth(h, owner);
  const set = await owner.client.req(
    "PATCH",
    `/api/threads/${threadId}/visibility`,
    { visibility },
  );
  expect(set.status).toBe(200);
}

/** A call with an MCP token: no thread and no turn. */
const token = (
  user: { id: string },
  scope: "read" | "send" = "send",
): McpCaller => ({
  userId: user.id,
  scope,
  tokenId: "test-token-id",
  tokenName: "test-token",
});

/** A husk call from thread `threadId`, in its turn `turnId`. */
const husk = (
  user: { id: string },
  threadId: string,
  turnId = "turn-1",
): McpCaller => ({
  userId: user.id,
  scope: "send",
  husk: { huskId: "husk-1", threadId, turnId },
});

interface Called {
  // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
  body: any;
  error?: string;
  text: string;
}

async function tool(
  who: McpCaller,
  name: string,
  args: unknown,
): Promise<Called> {
  const result = await callTool(
    mcpTools(h.app.services),
    who,
    name,
    args,
    (e) => {
      throw e;
    },
  );
  const body = result.structuredContent as {
    error?: { code: string };
  };
  return {
    body,
    error: result.isError ? body.error?.code : undefined,
    text: result.content[0]?.text ?? "",
  };
}

/** A tool call that must work: its result. */
async function ok(who: McpCaller, name: string, args: unknown) {
  const called = await tool(who, name, args);
  if (called.error) throw new Error(`${name}: ${called.text}`);
  return called.body;
}

const auditRows = async (action: string) =>
  (
    await h.db.query<{
      actor_user_id: string;
      details: Record<string, unknown>;
    }>(
      "SELECT actor_user_id, details FROM audit_log WHERE action = $1 ORDER BY id",
      [action],
    )
  ).map((row) => ({ actor: row.actor_user_id, details: row.details }));

/**
 * alice owns project P with thread A. carol is a member of A. bob has no
 * access. dave and erin have no thread of P: tests make A public for them.
 */
async function fixture() {
  const alice = await withGithub("alice");
  const projectId = await newProject(alice);
  const a = await newThread(alice, projectId, "A");
  const carol = await activeUser(h, "carol");
  await addMember(alice, a, "carol");
  const bob = await activeUser(h, "bob");
  const dave = await activeUser(h, "dave");
  return { alice, projectId, a, carol, bob, dave };
}

describe("put, get, list, and delete (#773)", () => {
  test("a husk call writes and reads its own thread scope by default", async () => {
    const { alice, projectId, a } = await fixture();
    const put = await ok(husk(alice, a, "turn-7"), "store_put", {
      scope: "thread",
      key: "notes/plan.md",
      value: "Step 1.",
    });
    expect(StorePutResultSchema.parse(put)).toEqual(put);
    expect(put).toMatchObject({
      scope: "thread",
      projectId,
      threadId: a,
      key: "notes/plan.md",
      version: {
        version: 1,
        kind: "text",
        size: 7,
        writer: { userId: alice.id, threadId: a, turnId: "turn-7" },
        createdAt: new Date(h.clock.t).toISOString(),
      },
    });
    const got = await ok(husk(alice, a), "store_get", {
      scope: "thread",
      key: "notes/plan.md",
    });
    expect(StoreGetResultSchema.parse(got)).toEqual(got);
    expect(got).toMatchObject({
      value: "Step 1.",
      offset: 0,
      nextOffset: null,
      note: STORE_DATA_NOTE,
    });
    expect(got.versions).toEqual([put.version]);
    // The same key from an MCP token, with the threadId.
    const again = await ok(token(alice), "store_get", {
      scope: "thread",
      threadId: a,
      key: "notes/plan.md",
    });
    expect(again.value).toBe("Step 1.");
  });

  test("a husk call of a subthread uses the subthread's own scope, and gives threadId for the owner's", async () => {
    const { alice, projectId, a } = await fixture();
    const sub = await newThread(alice, projectId, "Sub");
    await h.db.query(
      "UPDATE threads SET husk_thread_id = $2, parent_thread_id = $2 WHERE id = $1",
      [sub, a],
    );
    await ok(husk(alice, sub), "store_put", {
      scope: "thread",
      key: "k",
      value: "sub",
    });
    await ok(husk(alice, a), "store_put", {
      scope: "thread",
      key: "k",
      value: "owner",
    });
    const mine = await ok(husk(alice, sub), "store_get", {
      scope: "thread",
      key: "k",
    });
    expect(mine).toMatchObject({ threadId: sub, value: "sub" });
    const owners = await ok(husk(alice, sub), "store_get", {
      scope: "thread",
      threadId: a,
      key: "k",
    });
    expect(owners).toMatchObject({ threadId: a, value: "owner" });
  });

  test("a husk call uses the project of its thread by default; a token gives projectId", async () => {
    const { alice, projectId, a } = await fixture();
    await ok(husk(alice, a), "store_put", {
      scope: "project",
      key: "shared",
      value: "fact",
    });
    const got = await ok(token(alice), "store_get", {
      scope: "project",
      projectId,
      key: "shared",
    });
    expect(got).toMatchObject({
      scope: "project",
      projectId,
      threadId: null,
      value: "fact",
    });
    expect(got.versions[0].writer).toEqual({
      userId: alice.id,
      threadId: a,
      turnId: "turn-1",
    });
  });

  test("a token call without a thread or project gets invalid-request", async () => {
    const { alice } = await fixture();
    for (const scope of ["thread", "project"]) {
      for (const name of [
        "store_put",
        "store_get",
        "store_list",
        "store_delete",
      ]) {
        const called = await tool(token(alice), name, {
          scope,
          key: "k",
          value: "v",
        });
        expect(called.error).toBe("invalid-request");
      }
    }
  });

  test("a read token lists and gets, but cannot put or delete", async () => {
    const { alice, projectId } = await fixture();
    const read = token(alice, "read");
    const where = { scope: "project", projectId };
    expect(
      (await tool(read, "store_put", { ...where, key: "k", value: "v" })).error,
    ).toBe("forbidden");
    expect(
      (await tool(read, "store_delete", { ...where, key: "k" })).error,
    ).toBe("forbidden");
    expect((await tool(read, "store_list", where)).error).toBeUndefined();
  });

  test("the scopes are apart: two threads and the project each have their own k", async () => {
    const { alice, projectId, a } = await fixture();
    const b = await newThread(alice, projectId, "B");
    for (const [who, scope, value] of [
      [husk(alice, a), "thread", "a"],
      [husk(alice, b), "thread", "b"],
      [husk(alice, a), "project", "p"],
    ] as const) {
      await ok(who, "store_put", { scope, key: "k", value });
    }
    const read = async (who: McpCaller, scope: string) =>
      (await ok(who, "store_get", { scope, key: "k" })).value;
    expect(await read(husk(alice, a), "thread")).toBe("a");
    expect(await read(husk(alice, b), "thread")).toBe("b");
    expect(await read(husk(alice, b), "project")).toBe("p");
    const list = await ok(husk(alice, a), "store_list", { scope: "thread" });
    expect(list.keys.map((k: { threadId: string }) => k.threadId)).toEqual([a]);
    expect(list.usage.keys).toBe(3);
  });

  test("a file is stored as bytes and read back as base64", async () => {
    const { alice, a } = await fixture();
    const bytes = Buffer.from([0, 1, 2, 255, 0x80, 10]);
    const put = await ok(husk(alice, a), "store_put", {
      scope: "thread",
      key: "blob.bin",
      file: bytes.toString("base64"),
    });
    expect(put.version).toMatchObject({ kind: "file", size: 6 });
    const got = await ok(husk(alice, a), "store_get", {
      scope: "thread",
      key: "blob.bin",
    });
    expect(Buffer.from(got.value, "base64")).toEqual(bytes);
  });

  test("a text with a NUL and an empty value are values", async () => {
    const { alice, a } = await fixture();
    for (const value of ["a\u0000b", ""]) {
      await ok(husk(alice, a), "store_put", {
        scope: "thread",
        key: "k",
        value,
      });
      const got = await ok(husk(alice, a), "store_get", {
        scope: "thread",
        key: "k",
      });
      expect(got).toMatchObject({ value, nextOffset: null });
    }
  });

  test("a missing key gets not-found from get and delete", async () => {
    const { alice, a } = await fixture();
    for (const name of ["store_get", "store_delete"]) {
      expect(
        (await tool(husk(alice, a), name, { scope: "thread", key: "none" }))
          .error,
      ).toBe("not-found");
    }
  });

  test("delete removes the key with each version; a new put starts at version 1", async () => {
    const { alice, a } = await fixture();
    const where = { scope: "thread", key: "k" };
    for (const value of ["1", "2", "3"]) {
      await ok(husk(alice, a), "store_put", { ...where, value });
    }
    const deleted = await ok(husk(alice, a), "store_delete", where);
    expect(StoreDeleteResultSchema.parse(deleted)).toEqual(deleted);
    expect(deleted).toMatchObject({ key: "k", deletedVersion: 3 });
    expect((await tool(husk(alice, a), "store_get", where)).error).toBe(
      "not-found",
    );
    const rows = await h.db.query("SELECT 1 FROM store_versions");
    expect(rows).toHaveLength(0);
    const put = await ok(husk(alice, a), "store_put", { ...where, value: "x" });
    expect(put.version.version).toBe(1);
  });
});

describe("ifVersion (#773)", () => {
  test("0 creates only; a wrong version gets conflict and changes nothing", async () => {
    const { alice, a } = await fixture();
    const where = { scope: "thread", key: "k" };
    const me = husk(alice, a);
    await ok(me, "store_put", { ...where, value: "v1", ifVersion: 0 });
    expect(
      (await tool(me, "store_put", { ...where, value: "x", ifVersion: 0 }))
        .error,
    ).toBe("conflict");
    expect(
      (await tool(me, "store_put", { ...where, value: "x", ifVersion: 2 }))
        .error,
    ).toBe("conflict");
    const v2 = await ok(me, "store_put", {
      ...where,
      value: "v2",
      ifVersion: 1,
    });
    expect(v2.version.version).toBe(2);
    expect((await ok(me, "store_get", where)).value).toBe("v2");
    expect(
      (
        await tool(me, "store_put", {
          scope: "thread",
          key: "new",
          value: "x",
          ifVersion: 1,
        })
      ).error,
    ).toBe("conflict");
  });

  test("a delete with a wrong ifVersion gets conflict and keeps the key", async () => {
    const { alice, a } = await fixture();
    const where = { scope: "thread", key: "k" };
    const me = husk(alice, a);
    await ok(me, "store_put", { ...where, value: "v1" });
    await ok(me, "store_put", { ...where, value: "v2" });
    expect(
      (await tool(me, "store_delete", { ...where, ifVersion: 1 })).error,
    ).toBe("conflict");
    expect((await ok(me, "store_get", where)).value).toBe("v2");
    const deleted = await ok(me, "store_delete", { ...where, ifVersion: 2 });
    expect(deleted.deletedVersion).toBe(2);
  });

  test("two puts with ifVersion 0 at the same time: one writes, the other gets conflict", async () => {
    const { alice, a } = await fixture();
    const results = await Promise.all(
      ["x", "y"].map((value) =>
        tool(husk(alice, a), "store_put", {
          scope: "thread",
          key: "race",
          value,
          ifVersion: 0,
        }),
      ),
    );
    expect(results.map((r) => r.error ?? "ok").sort()).toEqual([
      "conflict",
      "ok",
    ]);
  });
});

describe("the version history (#773)", () => {
  test("the store keeps the last 10 versions, each with its writer and time", async () => {
    const { alice, carol, a } = await fixture();
    const where = { scope: "thread", key: "k" };
    for (let n = 1; n <= STORE_MAX_VERSIONS + 2; n++) {
      h.advance(1000);
      const who = n % 2 === 0 ? husk(carol, a, `turn-${n}`) : token(alice);
      await ok(who, "store_put", {
        ...where,
        ...(who.husk ? {} : { threadId: a }),
        value: `v${n}`,
      });
    }
    const got = await ok(husk(alice, a), "store_get", where);
    expect(got.value).toBe(`v${STORE_MAX_VERSIONS + 2}`);
    expect(got.versions.map((v: { version: number }) => v.version)).toEqual(
      Array.from(
        { length: STORE_MAX_VERSIONS },
        (_, i) => STORE_MAX_VERSIONS + 2 - i,
      ),
    );
    expect(got.versions[0].writer).toEqual({
      userId: carol.id,
      threadId: a,
      turnId: `turn-${STORE_MAX_VERSIONS + 2}`,
    });
    expect(got.versions[1].writer).toEqual({
      userId: alice.id,
      threadId: null,
      turnId: null,
    });
    expect(
      new Date(got.versions[0].createdAt).getTime() -
        new Date(got.versions[1].createdAt).getTime(),
    ).toBe(1000);
    const old = await ok(husk(alice, a), "store_get", { ...where, version: 3 });
    expect(old).toMatchObject({ value: "v3", version: { version: 3 } });
    expect(
      (await tool(husk(alice, a), "store_get", { ...where, version: 2 })).error,
    ).toBe("not-found");
    const kept = await h.db.query("SELECT version FROM store_versions");
    expect(kept).toHaveLength(STORE_MAX_VERSIONS);
  });
});

describe("the access rules (#773)", () => {
  type Who = { caller: McpCaller; scope: "thread" | "project" };
  const tryAll = async ({ caller, scope }: Who, ids: object) => {
    const where = { scope, ...ids, key: "k" };
    return {
      put:
        (await tool(caller, "store_put", { ...where, value: "v" })).error ??
        "ok",
      get: (await tool(caller, "store_get", where)).error ?? "ok",
      list: (await tool(caller, "store_list", { scope, ...ids })).error ?? "ok",
      delete: (await tool(caller, "store_delete", where)).error ?? "ok",
    };
  };
  const ALL_OK = { put: "ok", get: "ok", list: "ok", delete: "ok" };
  const READ_ONLY = {
    put: "forbidden",
    get: "ok",
    list: "ok",
    delete: "forbidden",
  };
  const NONE = {
    put: "not-found",
    get: "not-found",
    list: "not-found",
    delete: "not-found",
  };

  /** Puts k in both scopes as alice, so that each read finds it. */
  const seed = async (alice: ActiveUser, a: string) => {
    await ok(husk(alice, a), "store_put", {
      scope: "thread",
      key: "k",
      value: "s",
    });
    await ok(husk(alice, a), "store_put", {
      scope: "project",
      key: "k",
      value: "s",
    });
  };

  test("the owner reads and writes both scopes", async () => {
    const { alice, projectId, a } = await fixture();
    await seed(alice, a);
    expect(
      await tryAll({ caller: token(alice), scope: "thread" }, { threadId: a }),
    ).toEqual(ALL_OK);
    await seed(alice, a);
    expect(
      await tryAll({ caller: token(alice), scope: "project" }, { projectId }),
    ).toEqual(ALL_OK);
  });

  test("the project owner writes the project scope with no thread of the project", async () => {
    const { alice, projectId, a } = await fixture();
    await seed(alice, a);
    const deleted = await alice.client.req("DELETE", `/api/threads/${a}`);
    expect(deleted.status).toBe(204);
    await ok(token(alice), "store_put", {
      scope: "project",
      projectId,
      key: "k",
      value: "v",
    });
    expect(
      await tryAll({ caller: token(alice), scope: "project" }, { projectId }),
    ).toEqual(ALL_OK);
  });

  test("a member of a thread of the project reads and writes both scopes", async () => {
    const { alice, carol, projectId, a } = await fixture();
    await seed(alice, a);
    expect(
      await tryAll({ caller: token(carol), scope: "thread" }, { threadId: a }),
    ).toEqual(ALL_OK);
    await seed(alice, a);
    expect(
      await tryAll({ caller: token(carol), scope: "project" }, { projectId }),
    ).toEqual(ALL_OK);
    await seed(alice, a);
    expect(
      await tryAll({ caller: husk(carol, a), scope: "project" }, {}),
    ).toEqual(ALL_OK);
  });

  test("a user with no access gets not-found for each tool and scope", async () => {
    const { alice, bob, projectId, a } = await fixture();
    await seed(alice, a);
    expect(
      await tryAll({ caller: token(bob), scope: "thread" }, { threadId: a }),
    ).toEqual(NONE);
    expect(
      await tryAll({ caller: token(bob), scope: "project" }, { projectId }),
    ).toEqual(NONE);
    expect(
      await tryAll(
        { caller: token(bob), scope: "thread" },
        { threadId: "no-such-thread" },
      ),
    ).toEqual(NONE);
    expect(
      await tryAll(
        { caller: token(bob), scope: "project" },
        { projectId: "no-such-project" },
      ),
    ).toEqual(NONE);
  });

  test("a public-read reader reads both scopes and writes neither", async () => {
    const { alice, dave, projectId, a } = await fixture();
    await seed(alice, a);
    await setVisibility(alice, a, "public-read");
    expect(
      await tryAll({ caller: token(dave), scope: "thread" }, { threadId: a }),
    ).toEqual(READ_ONLY);
    expect(
      await tryAll({ caller: token(dave), scope: "project" }, { projectId }),
    ).toEqual(READ_ONLY);
  });

  test("on a public-read-write thread a non-member writes the thread scope, but not the project scope", async () => {
    const { alice, dave, projectId, a } = await fixture();
    await seed(alice, a);
    await setVisibility(alice, a, "public-read-write");
    expect(
      await tryAll({ caller: token(dave), scope: "thread" }, { threadId: a }),
    ).toEqual(ALL_OK);
    expect(
      await tryAll({ caller: token(dave), scope: "project" }, { projectId }),
    ).toEqual(READ_ONLY);
  });

  test("a deleted public thread gives no read access to the project scope", async () => {
    const { alice, dave, projectId, a } = await fixture();
    await seed(alice, a);
    await setVisibility(alice, a, "public-read");
    expect((await alice.client.req("DELETE", `/api/threads/${a}`)).status).toBe(
      204,
    );
    expect(
      await tryAll({ caller: token(dave), scope: "project" }, { projectId }),
    ).toEqual(NONE);
    const web = await dave.client.req(
      "GET",
      `/api/projects/${projectId}/store`,
    );
    expect(web.status).toBe(404);
  });

  test("a private thread again: the reader loses access", async () => {
    const { alice, dave, projectId, a } = await fixture();
    await seed(alice, a);
    await setVisibility(alice, a, "public-read");
    await setVisibility(alice, a, "private");
    expect(
      await tryAll({ caller: token(dave), scope: "project" }, { projectId }),
    ).toEqual(NONE);
  });

  test("a member of only a deleted thread reads the project scope but does not write it", async () => {
    const { alice, carol, projectId, a } = await fixture();
    await seed(alice, a);
    const b = await newThread(alice, projectId, "B");
    expect((await alice.client.req("DELETE", `/api/threads/${a}`)).status).toBe(
      204,
    );
    expect(
      await tryAll({ caller: token(carol), scope: "project" }, { projectId }),
    ).toEqual(READ_ONLY);
    // The thread scope of the deleted thread: read, and a write gets thread-deleted.
    const where = { scope: "thread", threadId: a, key: "k" };
    expect((await tool(token(carol), "store_list", where)).body.keys).toEqual(
      [],
    );
    expect(
      (await tool(token(carol), "store_put", { ...where, value: "v" })).error,
    ).toBe("thread-deleted");
    expect(b).toBeTruthy();
  });

  test("a deleted project gets not-found", async () => {
    const { alice, projectId, a } = await fixture();
    expect((await alice.client.req("DELETE", `/api/threads/${a}`)).status).toBe(
      204,
    );
    expect(
      (await alice.client.req("DELETE", `/api/projects/${projectId}`)).status,
    ).toBe(204);
    expect(
      await tryAll({ caller: token(alice), scope: "project" }, { projectId }),
    ).toEqual(NONE);
  });
});

describe("the limits (#773)", () => {
  test("a value of 1 MiB is stored; one more byte gets store-value-too-large", async () => {
    const { alice, a } = await fixture();
    const me = husk(alice, a);
    const max = await ok(me, "store_put", {
      scope: "thread",
      key: "big",
      value: "x".repeat(STORE_MAX_VALUE_BYTES),
    });
    expect(max.version.size).toBe(STORE_MAX_VALUE_BYTES);
    const over = await tool(me, "store_put", {
      scope: "thread",
      key: "big",
      value: "x".repeat(STORE_MAX_VALUE_BYTES + 1),
    });
    expect(over.error).toBe("store-value-too-large");
    // The size counts UTF-8 bytes, not characters.
    const wide = await tool(me, "store_put", {
      scope: "thread",
      key: "wide",
      value: "é".repeat(STORE_MAX_VALUE_BYTES / 2 + 1),
    });
    expect(wide.error).toBe("store-value-too-large");
    const file = await tool(me, "store_put", {
      scope: "thread",
      key: "file",
      file: Buffer.alloc(STORE_MAX_VALUE_BYTES + 1).toString("base64"),
    });
    expect(file.error).toBe("store-value-too-large");
    const versions = await h.db.query("SELECT 1 FROM store_versions");
    expect(versions).toHaveLength(1);
  });

  /** Makes `count` keys in the project scope with SQL, with `size` bytes each. */
  const fill = async (projectId: string, count: number, size = 1) => {
    await h.db.query(
      `INSERT INTO store_keys (project_id, thread_id, key, latest_version, created_at)
       SELECT $1, NULL, 'fill/' || n, 1, now() FROM generate_series(1, $2::int) n`,
      [projectId, count],
    );
    await h.db.query(
      `INSERT INTO store_versions (key_id, version, kind, data, size, writer_user_id, created_at)
       SELECT id, 1, 'text', '', $2::int, 'u', now() FROM store_keys WHERE project_id = $1 AND key LIKE 'fill/%'`,
      [projectId, size],
    );
  };

  test("a project has at most 1000 keys in all its scopes; a new version of a key still fits", async () => {
    const { alice, projectId, a } = await fixture();
    await fill(projectId, STORE_MAX_KEYS_PER_PROJECT - 2);
    const me = husk(alice, a);
    await ok(me, "store_put", { scope: "project", key: "last-p", value: "v" });
    await ok(me, "store_put", { scope: "thread", key: "last-t", value: "v" });
    for (const scope of ["project", "thread"]) {
      const full = await tool(me, "store_put", {
        scope,
        key: "one-more",
        value: "v",
      });
      expect(full.error).toBe("store-full");
    }
    await ok(me, "store_put", { scope: "thread", key: "last-t", value: "v2" });
    const list = await ok(me, "store_list", {
      scope: "project",
      prefix: "last",
    });
    expect(list.usage).toMatchObject({ keys: STORE_MAX_KEYS_PER_PROJECT });
    // A delete makes room.
    await ok(me, "store_delete", { scope: "thread", key: "last-t" });
    await ok(me, "store_put", { scope: "thread", key: "one-more", value: "v" });
  });

  test("a project has at most 100 MiB, counting each kept version", async () => {
    const { alice, projectId, a } = await fixture();
    const me = husk(alice, a);
    await fill(projectId, 1, STORE_MAX_BYTES_PER_PROJECT - 10);
    await ok(me, "store_put", { scope: "thread", key: "k", value: "12345" });
    await ok(me, "store_put", { scope: "thread", key: "k", value: "12345" });
    // 10 bytes are used now: one more byte is over.
    const over = await tool(me, "store_put", {
      scope: "project",
      key: "x",
      value: "1",
    });
    expect(over.error).toBe("store-full");
    const list = await ok(me, "store_list", { scope: "project" });
    expect(list.usage.bytes).toBe(STORE_MAX_BYTES_PER_PROJECT);
    await ok(me, "store_put", { scope: "project", key: "empty", value: "" });
  });

  test("the bytes of the version that a put pushes out do not count", async () => {
    const { alice, projectId, a } = await fixture();
    const me = husk(alice, a);
    for (let n = 1; n <= STORE_MAX_VERSIONS; n++) {
      await ok(me, "store_put", {
        scope: "thread",
        key: "k",
        value: n === 1 ? "x".repeat(100) : "y",
      });
    }
    // 109 bytes in 10 versions; the store is full up to 50 bytes.
    await fill(projectId, 1, STORE_MAX_BYTES_PER_PROJECT - 109 - 50);
    // Version 11 pushes out the 100 bytes of version 1, so 100 more fit.
    await ok(me, "store_put", {
      scope: "thread",
      key: "k",
      value: "z".repeat(100),
    });
    const list = await ok(me, "store_list", { scope: "thread" });
    expect(list.usage.bytes).toBe(STORE_MAX_BYTES_PER_PROJECT - 50 - 100 + 100);
    // The pushed out version is not kept.
    expect(
      (await tool(me, "store_get", { scope: "thread", key: "k", version: 1 }))
        .error,
    ).toBe("not-found");
  });

  test("two new keys at the same time in a store with room for one: one gets store-full", async () => {
    const { alice, projectId, a } = await fixture();
    await fill(projectId, STORE_MAX_KEYS_PER_PROJECT - 1);
    const results = await Promise.all(
      ["r1", "r2"].map((key) =>
        tool(husk(alice, a), "store_put", {
          scope: "project",
          key,
          value: "v",
        }),
      ),
    );
    expect(results.map((r) => r.error ?? "ok").sort()).toEqual([
      "ok",
      "store-full",
    ]);
    const count = await h.db.query("SELECT 1 FROM store_keys");
    expect(count).toHaveLength(STORE_MAX_KEYS_PER_PROJECT);
  });
});

describe("store_get pieces (#773, decision 1)", () => {
  const readAll = async (who: McpCaller, key: string) => {
    const pieces: {
      value: string;
      offset: number;
      nextOffset: number | null;
    }[] = [];
    let offset = 0;
    for (;;) {
      const called = await tool(who, "store_get", {
        scope: "thread",
        key,
        offset,
      });
      expect(called.error).toBeUndefined();
      expect(called.text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
      expect(called.body.cut).toBeUndefined();
      expect(StoreGetResultSchema.parse(called.body)).toEqual(called.body);
      pieces.push(called.body);
      if (called.body.nextOffset === null) return pieces;
      offset = called.body.nextOffset;
    }
  };

  test("a long text comes in pieces of 8 KiB that join to the value", async () => {
    const { alice, a } = await fixture();
    const me = husk(alice, a);
    const value = Array.from({ length: 3000 }, (_, i) => `line ${i}\n`).join(
      "",
    );
    await ok(me, "store_put", { scope: "thread", key: "long", value });
    const pieces = await readAll(me, "long");
    expect(pieces.length).toBe(
      Math.ceil(Buffer.byteLength(value) / STORE_GET_MAX_BYTES),
    );
    expect(Buffer.byteLength(pieces[0]?.value ?? "")).toBe(STORE_GET_MAX_BYTES);
    expect(pieces.map((p) => p.value).join("")).toBe(value);
  });

  test("a piece never splits a UTF-8 character", async () => {
    const { alice, a } = await fixture();
    const me = husk(alice, a);
    // 3-byte characters: 8192 is not a multiple of 3.
    const value = "€".repeat(6000);
    await ok(me, "store_put", { scope: "thread", key: "euro", value });
    const pieces = await readAll(me, "euro");
    for (const piece of pieces) expect(piece.value).not.toContain("�");
    expect(pieces[0]?.nextOffset).toBe(8190);
    expect(pieces.map((p) => p.value).join("")).toBe(value);
    const mid = await tool(me, "store_get", {
      scope: "thread",
      key: "euro",
      offset: 1,
    });
    expect(mid.error).toBe("invalid-request");
  });

  test("a text that JSON makes longer comes in smaller pieces that fit the result cap", async () => {
    const { alice, a } = await fixture();
    const me = husk(alice, a);
    // Each control character is 6 characters in JSON.
    const value = "\u0001".repeat(20_000);
    await ok(me, "store_put", { scope: "thread", key: "esc", value });
    const pieces = await readAll(me, "esc");
    expect(Buffer.byteLength(pieces[0]?.value ?? "")).toBeLessThan(
      STORE_GET_MAX_BYTES,
    );
    expect(pieces.map((p) => p.value).join("")).toBe(value);
  });

  test("a file comes in base64 pieces that join to the bytes", async () => {
    const { alice, a } = await fixture();
    const me = husk(alice, a);
    const bytes = Buffer.from(
      Array.from({ length: 20_000 }, (_, i) => (i * 7) % 256),
    );
    await ok(me, "store_put", {
      scope: "thread",
      key: "bin",
      file: bytes.toString("base64"),
    });
    const pieces = await readAll(me, "bin");
    expect(pieces.map((p) => p.offset)).toEqual([0, 8192, 16384]);
    expect(
      Buffer.concat(pieces.map((p) => Buffer.from(p.value, "base64"))),
    ).toEqual(bytes);
  });

  test("an offset at the end gives the empty value, and past the end gets invalid-request", async () => {
    const { alice, a } = await fixture();
    const me = husk(alice, a);
    await ok(me, "store_put", { scope: "thread", key: "k", value: "abc" });
    const end = await ok(me, "store_get", {
      scope: "thread",
      key: "k",
      offset: 3,
    });
    expect(end).toMatchObject({ value: "", offset: 3, nextOffset: null });
    const past = await tool(me, "store_get", {
      scope: "thread",
      key: "k",
      offset: 4,
    });
    expect(past.error).toBe("invalid-request");
  });
});

describe("store_list (#773)", () => {
  test("lists in code point order, with a prefix, and in pages that fit the result cap", async () => {
    const { alice, a } = await fixture();
    const me = husk(alice, a);
    const keys = Array.from(
      { length: 150 },
      (_, i) => `notes/${String(i).padStart(3, "0")}`,
    );
    for (const key of [...keys].reverse()) {
      await ok(me, "store_put", { scope: "thread", key, value: "v" });
    }
    await ok(me, "store_put", { scope: "thread", key: "Other", value: "v" });
    const seen: string[] = [];
    let after: string | undefined;
    let pages = 0;
    for (;;) {
      const called = await tool(me, "store_list", {
        scope: "thread",
        prefix: "notes/",
        ...(after && { after }),
      });
      expect(called.text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
      expect(called.body.cut).toBeUndefined();
      expect(StoreListResultSchema.parse(called.body)).toEqual(called.body);
      pages++;
      seen.push(...called.body.keys.map((k: { key: string }) => k.key));
      if (called.body.nextAfter === null) break;
      expect(called.body.nextAfter).toBe(seen.at(-1));
      after = called.body.nextAfter;
    }
    expect(pages).toBeGreaterThan(1);
    expect(seen).toEqual(keys);
    const all = await ok(me, "store_list", { scope: "thread", prefix: "O" });
    expect(all.keys.map((k: { key: string }) => k.key)).toEqual(["Other"]);
  });

  test("_ in a prefix is a character, not a pattern", async () => {
    const { alice, a } = await fixture();
    const me = husk(alice, a);
    for (const key of ["a_b", "axb"]) {
      await ok(me, "store_put", { scope: "thread", key, value: "v" });
    }
    const list = await ok(me, "store_list", { scope: "thread", prefix: "a_" });
    expect(list.keys.map((k: { key: string }) => k.key)).toEqual(["a_b"]);
  });

  test("each key has its latest version, and the usage counts the project", async () => {
    const { alice, a } = await fixture();
    const me = husk(alice, a);
    await ok(me, "store_put", { scope: "thread", key: "k", value: "12" });
    await ok(me, "store_put", { scope: "thread", key: "k", value: "123" });
    await ok(me, "store_put", { scope: "project", key: "p", value: "1" });
    const list = await ok(me, "store_list", { scope: "thread" });
    expect(list.keys).toHaveLength(1);
    expect(list.keys[0].latest).toMatchObject({ version: 2, size: 3 });
    expect(list.usage).toEqual({
      keys: 2,
      bytes: 6,
      maxKeys: STORE_MAX_KEYS_PER_PROJECT,
      maxBytes: STORE_MAX_BYTES_PER_PROJECT,
    });
  });
});

describe("the purge (#773)", () => {
  test("a thread delete deletes its thread scope, and keeps the project scope and other threads", async () => {
    const { alice, projectId, a } = await fixture();
    const b = await newThread(alice, projectId, "B");
    await ok(husk(alice, a), "store_put", {
      scope: "thread",
      key: "k",
      value: "a",
    });
    await ok(husk(alice, a), "store_put", {
      scope: "thread",
      key: "k",
      value: "a2",
    });
    await ok(husk(alice, b), "store_put", {
      scope: "thread",
      key: "k",
      value: "b",
    });
    await ok(husk(alice, a), "store_put", {
      scope: "project",
      key: "k",
      value: "p",
    });
    expect((await alice.client.req("DELETE", `/api/threads/${a}`)).status).toBe(
      204,
    );
    const left = await h.db.query<{ thread_id: string | null }>(
      "SELECT thread_id FROM store_keys ORDER BY thread_id NULLS FIRST",
    );
    expect(left.map((r) => r.thread_id)).toEqual([null, b]);
    const versions = await h.db.query("SELECT 1 FROM store_versions");
    expect(versions).toHaveLength(2);
    // An undelete does not bring the keys back.
    const undeleted = await alice.client.req(
      "POST",
      `/api/threads/${a}/undelete`,
      {},
    );
    expect(undeleted.status).toBeLessThan(300);
    const list = await ok(token(alice), "store_list", {
      scope: "thread",
      threadId: a,
    });
    expect(list.keys).toEqual([]);
  });

  test("a project delete deletes the project scope", async () => {
    const { alice, projectId, a } = await fixture();
    await ok(husk(alice, a), "store_put", {
      scope: "project",
      key: "k",
      value: "p",
    });
    expect((await alice.client.req("DELETE", `/api/threads/${a}`)).status).toBe(
      204,
    );
    expect((await h.db.query("SELECT 1 FROM store_keys")).length).toBe(1);
    expect(
      (await alice.client.req("DELETE", `/api/projects/${projectId}`)).status,
    ).toBe(204);
    expect(await h.db.query("SELECT 1 FROM store_keys")).toHaveLength(0);
    expect(await h.db.query("SELECT 1 FROM store_versions")).toHaveLength(0);
  });
});

describe("a delete between the access check and the write (#773)", () => {
  test("a put after its thread was deleted gets thread-deleted and writes nothing", async () => {
    const { alice, a } = await fixture();
    const store = h.app.services.store;
    const caller = { userId: alice.id, husk: { threadId: a, turnId: "t" } };
    const where = await store.locate(caller, { scope: "thread" }, "write");
    expect((await alice.client.req("DELETE", `/api/threads/${a}`)).status).toBe(
      204,
    );
    await expect(
      store.put(caller, where, { key: "k", value: "v" }),
    ).rejects.toMatchObject({
      code: "thread-deleted",
    });
    expect(await h.db.query("SELECT 1 FROM store_keys")).toHaveLength(0);
  });

  test("a put after its project was deleted gets not-found and writes nothing", async () => {
    const { alice, projectId, a } = await fixture();
    const store = h.app.services.store;
    const caller = { userId: alice.id };
    const where = await store.locate(
      caller,
      { scope: "project", projectId },
      "write",
    );
    expect((await alice.client.req("DELETE", `/api/threads/${a}`)).status).toBe(
      204,
    );
    expect(
      (await alice.client.req("DELETE", `/api/projects/${projectId}`)).status,
    ).toBe(204);
    await expect(
      store.put(caller, where, { key: "k", value: "v" }),
    ).rejects.toMatchObject({
      code: "not-found",
    });
    expect(await h.db.query("SELECT 1 FROM store_keys")).toHaveLength(0);
  });
});

describe("a delete between the two reads of store_get (#773)", () => {
  test("gets not-found, not an empty value", async () => {
    const { alice, a } = await fixture();
    await ok(husk(alice, a), "store_put", {
      scope: "thread",
      key: "k",
      value: "abc",
    });
    // A database that deletes the key just before the read of the value.
    const db = h.db;
    const racing: Db = {
      ...db,
      query: async (text, params) => {
        if (text.startsWith("SELECT data FROM store_versions")) {
          await db.query("DELETE FROM store_keys");
        }
        return db.query(text, params);
      },
    };
    const store = new ObjectStore({
      db: racing,
      now: () => new Date(h.clock.t),
    });
    const where = await store.locate(
      { userId: alice.id, husk: { threadId: a, turnId: "t" } },
      { scope: "thread" },
      "read",
    );
    await expect(
      store.get(where, { key: "k", offset: 0 }, MAX_RESULT_CHARS),
    ).rejects.toMatchObject({ code: "not-found" });
  });
});

describe("the store tables (#854 review)", () => {
  test("store_keys has an index on project_id, for the usage count and the purge", async () => {
    const rows = await h.db.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'store_keys' AND indexname = 'store_keys_project_all' AND schemaname = current_schema()",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.indexdef).toContain("(project_id)");
  });
});

describe("the audit rows (#773)", () => {
  test("a put and a delete write one row each, with no value; reads write none", async () => {
    const { alice, projectId, a } = await fixture();
    await ok(husk(alice, a, "turn-9"), "store_put", {
      scope: "thread",
      key: "k",
      value: "secret-looking-value-not-real",
    });
    await ok(token(alice), "store_put", {
      scope: "project",
      projectId,
      key: "p",
      value: "v",
    });
    await ok(husk(alice, a), "store_get", { scope: "thread", key: "k" });
    await ok(husk(alice, a), "store_list", { scope: "thread" });
    await ok(husk(alice, a), "store_delete", { scope: "thread", key: "k" });
    const puts = await auditRows("mcp.store-put");
    expect(puts).toEqual([
      {
        actor: alice.id,
        details: {
          huskId: "husk-1",
          sourceThreadId: a,
          sourceTurnId: "turn-9",
          scope: "thread",
          projectId,
          threadId: a,
          key: "k",
          version: 1,
        },
      },
      {
        actor: alice.id,
        details: {
          tokenId: "test-token-id",
          scope: "project",
          projectId,
          threadId: null,
          key: "p",
          version: 1,
        },
      },
    ]);
    expect(await auditRows("mcp.store-deleted")).toEqual([
      {
        actor: alice.id,
        details: {
          huskId: "husk-1",
          sourceThreadId: a,
          sourceTurnId: "turn-1",
          scope: "thread",
          projectId,
          threadId: a,
          key: "k",
          version: 1,
        },
      },
    ]);
    const all = await h.db.query<{ details: unknown }>(
      "SELECT details FROM audit_log",
    );
    expect(JSON.stringify(all)).not.toContain("secret-looking-value-not-real");
  });

  test("a refused put writes no row", async () => {
    const { alice, a } = await fixture();
    await ok(husk(alice, a), "store_put", {
      scope: "thread",
      key: "k",
      value: "v",
    });
    await tool(husk(alice, a), "store_put", {
      scope: "thread",
      key: "k",
      value: "v",
      ifVersion: 0,
    });
    expect(await auditRows("mcp.store-put")).toHaveLength(1);
  });
});

describe("the web routes of the project Store page (#773)", () => {
  const base = (projectId: string) => `/api/projects/${projectId}/store`;

  test("the owner lists both scopes and reads a value with its versions", async () => {
    const { alice, projectId, a } = await fixture();
    await ok(husk(alice, a), "store_put", {
      scope: "project",
      key: "p",
      value: "v1",
    });
    await ok(husk(alice, a), "store_put", {
      scope: "project",
      key: "p",
      value: "v2",
    });
    await ok(husk(alice, a), "store_put", {
      scope: "thread",
      key: "t",
      value: "tv",
    });
    const list = await alice.client.req("GET", base(projectId));
    expect(list.status).toBe(200);
    expect(StoreListResultSchema.parse(list.body)).toEqual(list.body);
    expect(list.body.keys.map((k: { key: string }) => k.key)).toEqual(["p"]);
    expect(list.body.nextAfter).toBeNull();
    const threadList = await alice.client.req(
      "GET",
      `${base(projectId)}?threadId=${a}`,
    );
    expect(threadList.body.keys.map((k: { key: string }) => k.key)).toEqual([
      "t",
    ]);
    const item = await alice.client.req("GET", `${base(projectId)}/item?key=p`);
    expect(item.status).toBe(200);
    expect(StoreItemViewSchema.parse(item.body)).toEqual(item.body);
    expect(item.body).toMatchObject({ value: "v2", version: { version: 2 } });
    expect(item.body.versions).toHaveLength(2);
    const old = await alice.client.req(
      "GET",
      `${base(projectId)}/item?key=p&version=1`,
    );
    expect(old.body.value).toBe("v1");
  });

  test("the web gives the full value, also over 8 KiB", async () => {
    const { alice, projectId, a } = await fixture();
    const value = "x".repeat(100_000);
    await ok(husk(alice, a), "store_put", {
      scope: "project",
      key: "big",
      value,
    });
    const item = await alice.client.req(
      "GET",
      `${base(projectId)}/item?key=big`,
    );
    expect(item.body.value).toBe(value);
  });

  test("a thread of another project, a bad query, and a user with no access get errors", async () => {
    const { alice, bob, projectId, a } = await fixture();
    const other = await newProject(alice);
    const otherThread = await newThread(alice, other, "O");
    await ok(husk(alice, a), "store_put", {
      scope: "project",
      key: "p",
      value: "v",
    });
    expect(
      (
        await alice.client.req(
          "GET",
          `${base(projectId)}?threadId=${otherThread}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (await alice.client.req("GET", `${base(projectId)}/item?key=/bad`))
        .status,
    ).toBe(400);
    expect(
      (await alice.client.req("GET", `${base(projectId)}/item?key=p&version=`))
        .status,
    ).toBe(400);
    expect(
      (await alice.client.req("GET", `${base(projectId)}/item?key=none`))
        .status,
    ).toBe(404);
    expect((await bob.client.req("GET", base(projectId))).status).toBe(404);
    expect(
      (await bob.client.req("GET", `${base(projectId)}/item?key=p`)).status,
    ).toBe(404);
  });

  test("a public-read reader reads; only the owner deletes", async () => {
    const { alice, carol, dave, bob, projectId, a } = await fixture();
    await setVisibility(alice, a, "public-read");
    await ok(husk(alice, a), "store_put", {
      scope: "project",
      key: "p",
      value: "v",
    });
    expect(
      (await dave.client.req("GET", `${base(projectId)}/item?key=p`)).status,
    ).toBe(200);
    expect(
      (await dave.client.req("DELETE", `${base(projectId)}/item?key=p`)).status,
    ).toBe(403);
    expect(
      (await carol.client.req("DELETE", `${base(projectId)}/item?key=p`))
        .status,
    ).toBe(403);
    await setVisibility(alice, a, "private");
    expect(
      (await bob.client.req("DELETE", `${base(projectId)}/item?key=p`)).status,
    ).toBe(404);
    const wrong = await alice.client.req(
      "DELETE",
      `${base(projectId)}/item?key=p&ifVersion=2`,
    );
    expect(wrong.status).toBe(409);
    expect(wrong.body.error.code).toBe("conflict");
    const deleted = await alice.client.req(
      "DELETE",
      `${base(projectId)}/item?key=p&ifVersion=1`,
    );
    expect(deleted.status).toBe(200);
    expect(StoreDeleteResultSchema.parse(deleted.body)).toEqual(deleted.body);
    expect(await auditRows("store.deleted")).toEqual([
      {
        actor: alice.id,
        details: {
          scope: "project",
          projectId,
          threadId: null,
          key: "p",
          version: 1,
        },
      },
    ]);
  });

  test("the owner deletes a key of a thread scope", async () => {
    const { alice, carol, projectId, a } = await fixture();
    await ok(husk(carol, a), "store_put", {
      scope: "thread",
      key: "t",
      value: "v",
    });
    const deleted = await alice.client.req(
      "DELETE",
      `${base(projectId)}/item?key=t&threadId=${a}`,
    );
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({
      scope: "thread",
      threadId: a,
      key: "t",
    });
    // A deleted thread: the delete is a write, so it gets thread-deleted.
    expect((await alice.client.req("DELETE", `/api/threads/${a}`)).status).toBe(
      204,
    );
    const gone = await alice.client.req(
      "DELETE",
      `${base(projectId)}/item?key=t&threadId=${a}`,
    );
    expect(gone.status).toBe(409);
    expect(gone.body.error.code).toBe("thread-deleted");
  });
});
