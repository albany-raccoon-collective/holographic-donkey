import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  STORE_DATA_NOTE,
  STORE_MAX_BYTES_PER_PROJECT,
  STORE_MAX_KEYS_PER_PROJECT,
  StoreDeleteResultSchema,
  type StoreItemView,
  StoreItemViewSchema,
  type StoreKeyInfo,
  type StoreListResult,
  StoreListResultSchema,
  type StoreVersion,
} from "@holographic-donkey/protocol";
import { createFakeApi, FAKE_PASSWORD } from "../../dev/fake-api.ts";
import { api, type Thread, type User } from "../api.ts";
import {
  button,
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
  typeInto,
  unmount,
} from "../test-dom.tsx";
import { formatBytes, StorePage } from "./store.tsx";

setupDom();

// The project Store page (#773, part 3): it lists the keys of a scope with
// the project's usage, shows a value and its versions as text, and shows
// Delete only to the project's owner. Delete asks first.

const P = "proj-1";
const BASE = `/api/projects/${P}/store`;
const at = "2026-12-26T10:00:00.000Z";
const alice: User = {
  id: "user-alice",
  username: "alice",
  displayName: "Alice",
  isAdmin: false,
};
const dave: User = {
  id: "user-dave",
  username: "dave",
  displayName: "Dave",
  isAdmin: false,
};

const version = (
  n: number,
  over: Partial<StoreVersion> = {},
): StoreVersion => ({
  version: n,
  kind: "text",
  size: 12,
  writer: { userId: alice.id, threadId: "thread-a", turnId: "turn-1" },
  createdAt: at,
  ...over,
});

const where = { scope: "project" as const, projectId: P, threadId: null };
const keyInfo = (key: string, latest = version(1)): StoreKeyInfo => ({
  ...where,
  key,
  latest,
});
const listed = (...keys: StoreKeyInfo[]): StoreListResult => ({
  keys,
  nextAfter: null,
  usage: {
    // The project's keys in all its scopes: more than this list.
    keys: keys.length + 5,
    bytes: 1536,
    maxKeys: STORE_MAX_KEYS_PER_PROJECT,
    maxBytes: STORE_MAX_BYTES_PER_PROJECT,
  },
});
const item = (
  key: string,
  value: string,
  versions: StoreVersion[],
  shown = versions[0] as StoreVersion,
): StoreItemView => ({ ...where, key, version: shown, value, versions });

const threads = [
  { id: "thread-a", projectId: P, title: "Notes thread" },
  { id: "thread-x", projectId: "proj-other", title: "Other project" },
] as unknown as Thread[];

let net: FakeFetch;
let asked: string[];
let answer: boolean;
const realConfirm = globalThis.confirm;
beforeEach(() => {
  net = resetNetwork();
  asked = [];
  answer = true;
  globalThis.confirm = (question?: string) => {
    asked.push(question ?? "");
    return answer;
  };
});
afterEach(async () => {
  globalThis.confirm = realConfirm;
  await unmount();
});

/** The project as its owner reads it; another reader gets 404. */
function project(owner: boolean) {
  net.answer(
    `GET /api/projects/${P}`,
    owner
      ? {
          status: 200,
          body: {
            project: { id: P, repo: "alice-kim/notes", ownerUserId: alice.id },
          },
        }
      : { status: 404, body: { error: { code: "not-found", message: "x" } } },
  );
}

async function open(me: User) {
  const page = await render(
    <StorePage projectId={P} me={me} threads={threads} />,
  );
  await settle();
  return page;
}

const rowOf = (page: Element, key: string) => {
  const found = [...page.querySelectorAll(".store-keys li")].find(
    (li) => li.querySelector("code")?.textContent === key,
  );
  if (!found) throw new Error(`no row ${key}`);
  return found;
};

describe("the project Store page (#773)", () => {
  test("lists the keys with the usage, and shows a value and its versions as text", async () => {
    project(true);
    net.answer(`GET ${BASE}`, {
      status: 200,
      body: listed(keyInfo("notes/plan.md", version(2)), keyInfo("state.json")),
    });
    const page = await open(alice);
    expect(page.querySelector("h1")?.textContent).toBe(
      "Store of alice-kim/notes",
    );
    expect(page.textContent).toContain(STORE_DATA_NOTE);
    expect(page.querySelector('[role="status"]')?.textContent).toBe(
      "The project uses 7 of 1000 keys and 1.5 KiB of 100 MiB, in all its scopes.",
    );
    expect(
      [...page.querySelectorAll(".store-keys li code")].map(
        (c) => c.textContent,
      ),
    ).toEqual(["notes/plan.md", "state.json"]);
    expect(rowOf(page, "notes/plan.md").textContent).toContain(
      "Version 2 · text, 12 bytes · by you in Notes thread",
    );

    // A value with HTML shows as text.
    const html = '<img src=x onerror="alert(1)"><b>Step 1</b>';
    net.answer(`GET ${BASE}/item?key=notes%2Fplan.md`, {
      status: 200,
      body: item("notes/plan.md", html, [
        version(2),
        version(1, {
          writer: { userId: dave.id, threadId: null, turnId: null },
        }),
      ]),
    });
    await step(() => button(rowOf(page, "notes/plan.md"), "Show").click());
    await settle();
    const pre = page.querySelector(".store-value pre");
    expect(pre?.textContent).toBe(html);
    expect(page.querySelector(".store-value img, .store-value b")).toBeNull();
    const versions = [...page.querySelectorAll(".store-versions li")].map(
      (li) => li.textContent,
    );
    expect(versions[0]).toContain("Version 2");
    expect(versions[0]).toContain("Shown");
    expect(versions[1]).toContain(
      `Version 1 · text, 12 bytes · by user ${dave.id} with an MCP token`,
    );

    // An older version.
    net.answer(`GET ${BASE}/item?key=notes%2Fplan.md&version=1`, {
      status: 200,
      body: item(
        "notes/plan.md",
        "Old plan.",
        [version(2), version(1)],
        version(1),
      ),
    });
    await step(() => button(page, "Show version 1").click());
    await settle();
    expect(page.querySelector(".store-value pre")?.textContent).toBe(
      "Old plan.",
    );
    expect(button(page, "Show version 2")).toBeDefined();
  });

  test("a file shows as base64 text, with a note", async () => {
    project(true);
    net.answer(`GET ${BASE}`, {
      status: 200,
      body: listed(keyInfo("blob.bin", version(1, { kind: "file", size: 3 }))),
    });
    const page = await open(alice);
    net.answer(`GET ${BASE}/item?key=blob.bin`, {
      status: 200,
      body: item("blob.bin", "AAEC", [version(1, { kind: "file", size: 3 })]),
    });
    await step(() => button(rowOf(page, "blob.bin"), "Show").click());
    await settle();
    expect(page.textContent).toContain("A file: its bytes show as base64.");
    expect(page.querySelector(".store-value pre")?.textContent).toBe("AAEC");
  });

  test("the scope picker lists the threads of this project and reads one thread's scope", async () => {
    project(true);
    net.answer(`GET ${BASE}`, { status: 200, body: listed() });
    const page = await open(alice);
    expect(page.textContent).toContain("No keys in this scope.");
    const select = page.querySelector("select") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "The project (each thread)",
      "Thread: Notes thread",
    ]);
    net.answer(`GET ${BASE}?threadId=thread-a`, {
      status: 200,
      body: {
        ...listed(),
        keys: [{ ...keyInfo("t-key"), scope: "thread", threadId: "thread-a" }],
      },
    });
    await step(() => {
      select.value = "thread-a";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(net.sent(`GET ${BASE}?threadId=thread-a`)).toHaveLength(1);
    expect(rowOf(page, "t-key")).toBeDefined();
    // The item request names the thread too.
    net.answer(`GET ${BASE}/item?threadId=thread-a&key=t-key`, {
      status: 200,
      body: item("t-key", "thread value", [version(1)]),
    });
    await step(() => button(rowOf(page, "t-key"), "Show").click());
    await settle();
    expect(page.querySelector(".store-value pre")?.textContent).toBe(
      "thread value",
    );
  });

  test("a delete in a thread scope names the thread, and a new scope closes the open value", async () => {
    project(true);
    net.answer(`GET ${BASE}`, { status: 200, body: listed(keyInfo("k")) });
    const page = await open(alice);
    const select = page.querySelector("select") as HTMLSelectElement;
    const pick = (value: string) =>
      step(() => {
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
    const inThread = {
      ...keyInfo("k", version(2)),
      scope: "thread" as const,
      threadId: "thread-a",
    };
    net.answer(`GET ${BASE}?threadId=thread-a`, {
      status: 200,
      body: { ...listed(), keys: [inThread] },
    });
    await pick("thread-a");
    await settle();
    net.answer(`GET ${BASE}/item?threadId=thread-a&key=k`, {
      status: 200,
      body: {
        ...item("k", "thread value", [version(2), version(1)]),
        scope: "thread",
        threadId: "thread-a",
      },
    });
    await step(() => button(rowOf(page, "k"), "Show").click());
    await settle();
    net.answer(`DELETE ${BASE}/item?threadId=thread-a&key=k&ifVersion=2`, {
      status: 200,
      body: { ...inThread, deletedVersion: 2 },
    });
    net.answer(`GET ${BASE}?threadId=thread-a`, {
      status: 200,
      body: listed(),
    });
    await step(() => button(page, "Delete").click());
    await settle();
    expect(
      net.calls.filter((c) => c.method === "DELETE").map((c) => c.path),
    ).toEqual([`${BASE}/item?threadId=thread-a&key=k&ifVersion=2`]);

    // Back to the project scope, with its key open; then a new scope closes it.
    net.answer(`GET ${BASE}`, { status: 200, body: listed(keyInfo("k")) });
    await pick("");
    await settle();
    net.answer(`GET ${BASE}/item?key=k`, {
      status: 200,
      body: item("k", "project value", [version(1)]),
    });
    await step(() => button(rowOf(page, "k"), "Show").click());
    await settle();
    expect(page.querySelector(".store-value pre")?.textContent).toBe(
      "project value",
    );
    net.answer(`GET ${BASE}?threadId=thread-a`, {
      status: 200,
      body: listed(),
    });
    await pick("thread-a");
    await settle();
    expect(page.querySelector(".store-value")).toBeNull();
  });

  test("the prefix filter asks the server for the keys that start with it", async () => {
    project(true);
    net.answer(`GET ${BASE}`, { status: 200, body: listed(keyInfo("a")) });
    const page = await open(alice);
    net.answer(`GET ${BASE}?prefix=notes%2F`, { status: 200, body: listed() });
    await step(() =>
      typeInto(page.querySelector("input") as HTMLInputElement, "notes/"),
    );
    await settle();
    expect(net.sent(`GET ${BASE}?prefix=notes%2F`)).toHaveLength(1);
    expect(page.textContent).toContain("No keys start with this text.");
  });

  test("Delete asks first: No deletes nothing, Yes deletes with ifVersion and reloads the list", async () => {
    project(true);
    net.answer(`GET ${BASE}`, {
      status: 200,
      body: listed(keyInfo("k", version(3))),
    });
    const page = await open(alice);
    net.answer(`GET ${BASE}/item?key=k`, {
      status: 200,
      body: item("k", "v3", [version(3), version(2)]),
    });
    await step(() => button(rowOf(page, "k"), "Show").click());
    await settle();

    answer = false;
    await step(() => button(page, "Delete").click());
    await settle();
    expect(asked).toEqual([
      "Delete the key k with its 2 versions? Agents can no longer read it, and this cannot be undone.",
    ]);
    expect(net.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);

    answer = true;
    net.answer(`DELETE ${BASE}/item?key=k&ifVersion=3`, {
      status: 200,
      body: { ...where, key: "k", deletedVersion: 3 },
    });
    net.answer(`GET ${BASE}`, { status: 200, body: listed() });
    await step(() => button(page, "Delete").click());
    await settle();
    expect(net.sent(`DELETE ${BASE}/item?key=k&ifVersion=3`)).toHaveLength(1);
    expect(page.querySelector(".store-value")).toBeNull();
    expect(page.textContent).toContain("No keys in this scope.");
  });

  test("a delete while an older version shows sends the latest version as ifVersion", async () => {
    project(true);
    net.answer(`GET ${BASE}`, {
      status: 200,
      body: listed(keyInfo("k", version(3))),
    });
    const page = await open(alice);
    net.answer(`GET ${BASE}/item?key=k`, {
      status: 200,
      body: item("k", "v3", [version(3), version(2)]),
    });
    await step(() => button(rowOf(page, "k"), "Show").click());
    await settle();
    net.answer(`GET ${BASE}/item?key=k&version=2`, {
      status: 200,
      body: item("k", "v2", [version(3), version(2)], version(2)),
    });
    await step(() => button(page, "Show version 2").click());
    await settle();
    expect(page.querySelector(".store-value pre")?.textContent).toBe("v2");
    net.answer(`DELETE ${BASE}/item?key=k&ifVersion=3`, {
      status: 200,
      body: { ...where, key: "k", deletedVersion: 3 },
    });
    net.answer(`GET ${BASE}`, { status: 200, body: listed() });
    await step(() => button(page, "Delete").click());
    await settle();
    expect(net.sent(`DELETE ${BASE}/item?key=k&ifVersion=3`)).toHaveLength(1);
  });

  const conflictText =
    "An agent wrote a new version since this page read the key, so nothing was deleted. The page now shows the latest version. To delete the key, click Delete again.";
  const conflict = {
    status: 409,
    body: {
      error: {
        code: "conflict",
        message: "ifVersion is 1, but the latest version is 2.",
      },
    },
  };

  test("a delete after an agent wrote a new version says so, shows the new value, and a second Delete deletes it", async () => {
    project(true);
    net.answer(`GET ${BASE}`, { status: 200, body: listed(keyInfo("k")) });
    const page = await open(alice);
    net.answer(`GET ${BASE}/item?key=k`, {
      status: 200,
      body: item("k", "v1", [version(1)]),
    });
    await step(() => button(rowOf(page, "k"), "Show").click());
    await settle();
    net.answer(`DELETE ${BASE}/item?key=k&ifVersion=1`, conflict);
    net.answer(`GET ${BASE}/item?key=k`, {
      status: 200,
      body: item("k", "v2 from an agent", [version(2), version(1)]),
    });
    net.answer(`GET ${BASE}`, {
      status: 200,
      body: listed(keyInfo("k", version(2))),
    });
    await step(() => button(page, "Delete").click());
    await settle();
    expect(page.querySelector('[role="alert"]')?.textContent).toBe(
      conflictText,
    );
    // One click: the page read the key and the list again by itself.
    expect(net.sent(`GET ${BASE}/item?key=k`)).toHaveLength(2);
    expect(net.sent(`GET ${BASE}`)).toHaveLength(2);
    expect(page.querySelector(".store-value pre")?.textContent).toBe(
      "v2 from an agent",
    );
    expect(rowOf(page, "k").textContent).toContain("Version 2");
    net.answer(`DELETE ${BASE}/item?key=k&ifVersion=2`, {
      status: 200,
      body: { ...where, key: "k", deletedVersion: 2 },
    });
    net.answer(`GET ${BASE}`, { status: 200, body: listed() });
    await step(() => button(page, "Delete").click());
    await settle();
    expect(net.sent(`DELETE ${BASE}/item?key=k&ifVersion=2`)).toHaveLength(1);
    expect(page.querySelector(".store-value")).toBeNull();
    expect(page.querySelector('[role="alert"]')).toBeNull();
  });

  test("a conflict while an older version shows goes to the latest version", async () => {
    project(true);
    net.answer(`GET ${BASE}`, {
      status: 200,
      body: listed(keyInfo("k", version(2))),
    });
    const page = await open(alice);
    net.answer(`GET ${BASE}/item?key=k`, {
      status: 200,
      body: item("k", "v2", [version(2), version(1)]),
    });
    await step(() => button(rowOf(page, "k"), "Show").click());
    await settle();
    net.answer(`GET ${BASE}/item?key=k&version=1`, {
      status: 200,
      body: item("k", "v1", [version(2), version(1)], version(1)),
    });
    await step(() => button(page, "Show version 1").click());
    await settle();
    net.answer(`DELETE ${BASE}/item?key=k&ifVersion=2`, conflict);
    net.answer(`GET ${BASE}/item?key=k`, {
      status: 200,
      body: item("k", "v3", [version(3), version(2), version(1)]),
    });
    net.answer(`GET ${BASE}`, {
      status: 200,
      body: listed(keyInfo("k", version(3))),
    });
    await step(() => button(page, "Delete").click());
    await settle();
    expect(page.querySelector('[role="alert"]')?.textContent).toBe(
      conflictText,
    );
    expect(page.querySelector(".store-value pre")?.textContent).toBe("v3");
    // Another version clears the conflict text.
    net.answer(`GET ${BASE}/item?key=k&version=1`, {
      status: 200,
      body: item("k", "v1", [version(3), version(2), version(1)], version(1)),
    });
    await step(() => button(page, "Show version 1").click());
    await settle();
    expect(page.querySelector('[role="alert"]')).toBeNull();
  });

  test("a reader who is not the owner sees the keys and values, and no Delete", async () => {
    project(false);
    net.answer(`GET ${BASE}`, { status: 200, body: listed(keyInfo("k")) });
    const page = await open(dave);
    expect(page.querySelector("h1")?.textContent).toBe("Store");
    net.answer(`GET ${BASE}/item?key=k`, {
      status: 200,
      body: item("k", "shared fact", [version(1)]),
    });
    await step(() => button(rowOf(page, "k"), "Show").click());
    await settle();
    expect(page.querySelector(".store-value pre")?.textContent).toBe(
      "shared fact",
    );
    expect(
      [...page.querySelectorAll("button")].map((b) => b.textContent),
    ).not.toContain("Delete");
  });

  test("a reader who is not the owner sees the repo of a thread of the project (#859)", async () => {
    project(false);
    net.answer(`GET ${BASE}`, { status: 200, body: listed() });
    const page = await render(
      <StorePage
        projectId={P}
        me={dave}
        threads={
          [
            { id: "thread-x", projectId: "proj-other", repo: "other/repo" },
            { id: "thread-a", projectId: P, repo: "alice-kim/notes" },
          ] as unknown as Thread[]
        }
      />,
    );
    await settle();
    expect(page.querySelector("h1")?.textContent).toBe(
      "Store of alice-kim/notes",
    );
  });

  test("with no thread of the project in the list, a reader who is not the owner sees no repo name (#859)", async () => {
    project(false);
    net.answer(`GET ${BASE}`, { status: 200, body: listed() });
    const page = await render(
      <StorePage
        projectId={P}
        me={dave}
        threads={
          [
            { id: "thread-x", projectId: "proj-other", repo: "other/repo" },
          ] as unknown as Thread[]
        }
      />,
    );
    await settle();
    expect(page.querySelector("h1")?.textContent).toBe("Store");
  });

  test("the owner sees the project's repo, not a thread's (#859)", async () => {
    project(true);
    net.answer(`GET ${BASE}`, { status: 200, body: listed() });
    const page = await render(
      <StorePage
        projectId={P}
        me={alice}
        threads={
          [
            { id: "thread-a", projectId: P, repo: "old-name/notes" },
          ] as unknown as Thread[]
        }
      />,
    );
    await settle();
    expect(page.querySelector("h1")?.textContent).toBe(
      "Store of alice-kim/notes",
    );
  });

  test("the owner of a project with a name sees the name (#1032)", async () => {
    net.answer(`GET /api/projects/${P}`, {
      status: 200,
      body: {
        project: { id: P, name: "Scratch", repo: null, ownerUserId: alice.id },
      },
    });
    net.answer(`GET ${BASE}`, { status: 200, body: listed() });
    const page = await open(alice);
    expect(page.querySelector("h1")?.textContent).toBe("Store of Scratch");
  });

  test("a reader who is not the owner, with only threads with no repo, sees no label (#1032)", async () => {
    project(false);
    net.answer(`GET ${BASE}`, { status: 200, body: listed() });
    const page = await render(
      <StorePage
        projectId={P}
        me={dave}
        threads={
          [{ id: "thread-a", projectId: P, repo: null }] as unknown as Thread[]
        }
      />,
    );
    await settle();
    expect(page.querySelector("h1")?.textContent).toBe("Store");
  });

  test("a user with no access sees the server's error", async () => {
    project(false);
    net.answer(`GET ${BASE}`, {
      status: 404,
      body: { error: { code: "not-found", message: "Not found." } },
    });
    const page = await open(dave);
    expect(page.querySelector('[role="alert"]')?.textContent).toBe(
      "It does not exist, or you do not have access to it.",
    );
  });
});

describe("the fake API's store (#773)", () => {
  const origin = "http://localhost:5173";
  const NativeRequest = Request;
  const NativeHeaders = Headers;
  const NativeResponse = Response;

  /** Logs `username` in to `fake` with the shared client, as a browser would. */
  async function logIn(
    fake: ReturnType<typeof createFakeApi>,
    username: string,
  ) {
    const jar = new Map<string, string>();
    const toFake = async (url: string, init: RequestInit = {}) => {
      const headers = new NativeHeaders(init.headers);
      headers.set("Origin", origin);
      headers.set(
        "Cookie",
        [...jar].map(([key, val]) => `${key}=${val}`).join("; "),
      );
      const happyResponse = globalThis.Response;
      globalThis.Response = NativeResponse;
      const response = await fake
        .handle(
          new NativeRequest(origin + url, { ...init, headers }),
          {} as never,
        )
        .finally(() => {
          globalThis.Response = happyResponse;
        });
      if (!response) throw new Error("unexpected upgrade");
      for (const cookie of response.headers.getSetCookie()) {
        const [pair = ""] = cookie.split(";");
        const at = pair.indexOf("=");
        jar.set(pair.slice(0, at), pair.slice(at + 1));
      }
      return response;
    };
    Object.assign(globalThis, { fetch: toFake });
    api.forgetSession();
    await api.post("/api/auth/login", { username, password: FAKE_PASSWORD });
    await api.post("/api/auth/second-factor/totp", { code: "123456" });
    await api.get("/api/session");
  }

  test("answers with the protocol's shapes and rules: a member reads, only the owner deletes", async () => {
    const fake = createFakeApi({ webOrigin: origin, githubApp: true });
    // The fake takes one code for each user in each 30 seconds, so each
    // user logs in one time. Bob is a member of "Codeword notes": he reads,
    // and his delete gets 403.
    await logIn(fake, "bob");
    expect(StoreListResultSchema.parse(await api.get(BASE)).keys).toHaveLength(
      2,
    );
    await expect(api.delete(`${BASE}/item?key=logo.bin`)).rejects.toMatchObject(
      {
        status: 403,
      },
    );

    await logIn(fake, "alice");
    const list = StoreListResultSchema.parse(await api.get(BASE));
    expect(list.keys.map((k) => k.key)).toEqual(["logo.bin", "notes/plan.md"]);
    expect(list.usage.keys).toBe(3);
    const plan = StoreItemViewSchema.parse(
      await api.get(`${BASE}/item?key=notes%2Fplan.md`),
    );
    expect(plan.versions.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(plan.value).toContain("<b>Ship</b>");
    const thread = StoreListResultSchema.parse(
      await api.get(`${BASE}?threadId=thread-1`),
    );
    expect(thread.keys.map((k) => [k.scope, k.threadId, k.key])).toEqual([
      ["thread", "thread-1", "state.json"],
    ]);
    await expect(
      api.delete(`${BASE}/item?key=logo.bin&ifVersion=2`),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      api.get(`${BASE}/item?key=notes%2Fplan.md&version=abc`),
    ).rejects.toMatchObject({ status: 400 });
    // A delete is a write: a deleted thread gets 409, also for the owner.
    await expect(
      api.delete(`${BASE}/item?threadId=thread-16&key=k`),
    ).rejects.toMatchObject({ status: 409, code: "thread-deleted" });
    StoreDeleteResultSchema.parse(
      await api.delete(`${BASE}/item?key=logo.bin&ifVersion=1`),
    );
    expect(
      StoreListResultSchema.parse(await api.get(BASE)).keys.map((k) => k.key),
    ).toEqual(["notes/plan.md"]);
  });
});

describe("formatBytes", () => {
  test("bytes, KiB, MiB", () => {
    expect(formatBytes(1)).toBe("1 byte");
    expect(formatBytes(300)).toBe("300 bytes");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(12 * 1024)).toBe("12 KiB");
    expect(formatBytes(STORE_MAX_BYTES_PER_PROJECT)).toBe("100 MiB");
  });
});
