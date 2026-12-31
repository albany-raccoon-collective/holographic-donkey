import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { App } from "./App.tsx";
import type { Thread, User } from "./api.ts";
import { forgetPeerNames, loadPeerNames } from "./peerNames.ts";
import {
  type FakeFetch,
  FakeSocket,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
  typeInto,
} from "./test-dom.tsx";
import { threadFixture } from "./test-fixtures.ts";

setupDom();

const alice: User = {
  id: "user-alice",
  username: "alice",
  displayName: "Alice",
  isAdmin: false,
};
const AUTHORIZE = "/api/portals/authorize?host=x&path=/";

let net: FakeFetch;
let replaced: string[];
beforeEach(() => {
  net = resetNetwork();
  replaced = [];
  spyOn(location, "replace").mockImplementation((url) => {
    replaced.push(String(url));
  });
});

/** Opens the web UI at `/?next=<next>`, as the server redirects a portal login. */
async function openWithNext(query: string) {
  history.replaceState(null, "", `/${query}`);
  net.answer("GET /api/session", { status: 401, body: {} });
  return render(<App />);
}

/** Logs in with a password and a code, and returns the page after the code. */
async function logIn(page: Element) {
  await settle();
  const [username, password] = [...page.querySelectorAll("input")];
  if (!username || !password) throw new Error("no login form");
  net.answer("POST /api/auth/login", {
    status: 200,
    body: { user: alice, stage: "second-factor", csrfToken: "t" },
  });
  await step(() => typeInto(username, "alice"));
  await step(() => typeInto(password, "test-password-not-real"));
  await step(() => page.querySelector("form")?.requestSubmit());
  await settle();

  // The second-factor screen keeps the address, and so keeps `next`.
  expect(page.textContent).toContain("Verify it is you");
  expect(replaced).toEqual([]);
  const code = page.querySelector("input");
  if (!code) throw new Error("no code field");
  net.answer("POST /api/auth/second-factor/totp", {
    status: 200,
    body: { user: alice, stage: "active", csrfToken: "t" },
  });
  net.answer("GET /api/session", {
    status: 200,
    body: { user: alice, stage: "active", csrfToken: "t" },
  });
  await step(() => typeInto(code, "123456"));
  await step(() => page.querySelector("form")?.requestSubmit());
  await settle();
}

describe("next after login", () => {
  test("goes to the portal authorize step with a full page load after the second factor", async () => {
    const page = await openWithNext(`?next=${encodeURIComponent(AUTHORIZE)}`);
    await logIn(page);
    expect(replaced).toEqual([AUTHORIZE]);
    // The threads do not flash up while the browser leaves.
    expect(page.textContent).not.toContain("Log out");
  });

  test.each([
    ["//evil.example"],
    ["https://evil.example"],
    ["/\\evil.example"],
    ["%2F%2Fevil.example"],
    ["/api/portals/authorize"],
    ["/api/portals/authorize/../../evil"],
    [" /api/portals/authorize?host=x"],
    ["//evil.example/api/portals/authorize?host=x"],
  ])("ignores next=%s and shows the threads", async (value) => {
    // `value` goes in the address as written, so `%2F%2F` is one decoding deep.
    const page = await openWithNext(`?next=${value}`);
    await logIn(page);
    expect(replaced).toEqual([]);
    expect(page.textContent).toContain("Log out");
  });

  test("ignores a next that is encoded twice", async () => {
    const page = await openWithNext(
      `?next=${encodeURIComponent(encodeURIComponent(AUTHORIZE))}`,
    );
    await logIn(page);
    expect(replaced).toEqual([]);
    expect(page.textContent).toContain("Log out");
  });

  test("stays on the threads when next is missing", async () => {
    const page = await openWithNext("");
    await logIn(page);
    expect(replaced).toEqual([]);
    expect(page.textContent).toContain("Log out");
  });
});

describe("the Store page route (#773)", () => {
  test("/projects/:id/store opens the Store page with the sidebar's threads of the project", async () => {
    const thread = (id: string, projectId: string, title: string) =>
      ({
        id,
        projectId,
        repo: "owner/repo",
        projectName: null,
        title,
        harness: "claude-code",
        creatorUserId: alice.id,
        members: [alice],
        husk: null,
        activeTurnId: null,
        turnQueued: false,
        archivedAt: null,
        deletedAt: null,
        visibility: "private",
        member: true,
        parentThreadId: null,
        depth: 0,
        kind: "thread",
        huskThreadId: null,
        restoreFailed: null,
        notices: [],
        createdAt: "2026-12-10T00:00:00Z",
        updatedAt: "2026-12-10T00:00:00Z",
      }) as Thread;
    history.replaceState(null, "", "/projects/proj%2F1/store");
    net.answer("GET /api/session", {
      status: 200,
      body: { user: alice, stage: "active", csrfToken: "t" },
    });
    net.answer("GET /api/threads", {
      status: 200,
      body: {
        threads: [
          thread("t-1", "proj/1", "In the project"),
          thread("t-2", "proj-2", "Not in it"),
        ],
      },
    });
    net.answer("GET /api/projects/proj%2F1", {
      status: 200,
      body: {
        project: { id: "proj/1", repo: "owner/repo", ownerUserId: alice.id },
      },
    });
    net.answer("GET /api/projects/proj%2F1/store", {
      status: 200,
      body: {
        keys: [],
        nextAfter: null,
        usage: { keys: 0, bytes: 0, maxKeys: 1000, maxBytes: 104857600 },
      },
    });
    const page = await render(<App />);
    await settle();
    expect(page.querySelector("main h1")?.textContent).toBe(
      "Store of owner/repo",
    );
    const options = [...page.querySelectorAll("main select option")].map(
      (o) => o.textContent,
    );
    expect(options).toEqual([
      "The project (each thread)",
      "Thread: In the project",
    ]);
  });
});

describe("the project page route (#1093)", () => {
  test("/projects/:id opens the project page, with the sidebar's threads of the project", async () => {
    history.replaceState(null, "", "/projects/proj%2F1");
    net.answer("GET /api/session", {
      status: 200,
      body: { user: alice, stage: "active", csrfToken: "t" },
    });
    net.answer("GET /api/threads", {
      status: 200,
      body: {
        threads: [
          threadFixture({ id: "t-1", projectId: "proj/1", title: "In it" }),
          threadFixture({ id: "t-2", projectId: "proj-2", title: "Not in it" }),
        ],
      },
    });
    net.answer("GET /api/projects/proj%2F1", {
      status: 200,
      body: {
        project: {
          id: "proj/1",
          name: "Main app",
          repo: null,
          baseBranch: null,
          huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
          githubIdentity: "creator",
          nestedIncus: false,
          ownerUserId: alice.id,
          createdAt: "2026-12-10T00:00:00Z",
          template: null,
        },
      },
    });
    const page = await render(<App />);
    await settle();
    expect(page.querySelector("main h1")?.textContent).toBe("Main app");
    const titles = [
      ...page.querySelectorAll("main #project-threads .sidebar-title"),
    ].map((t) => t.textContent);
    expect(titles).toEqual(["In it"]);
  });
});

describe("Admin › Integrations route (#497)", () => {
  async function openAs(user: typeof alice) {
    history.replaceState(null, "", "/admin/integrations");
    net.answer("GET /api/session", {
      status: 200,
      body: { user, stage: "active", csrfToken: "t" },
    });
    net.answer("GET /api/threads", { status: 200, body: { threads: [] } });
    net.answer("GET /api/admin/integrations/discord", {
      status: 200,
      body: { configured: false },
    });
    const page = await render(<App />);
    await settle();
    return page;
  }

  test("an admin gets the page", async () => {
    const page = await openAs({ ...alice, isAdmin: true });
    expect(page.querySelector("main h1")?.textContent).toBe("Integrations");
    expect(net.sent("GET /api/admin/integrations/discord")).toHaveLength(1);
  });

  test("a user who is not an admin gets Not found, and the page sends no request", async () => {
    const page = await openAs(alice);
    expect(page.querySelector("main h1")?.textContent).toBe("Not found");
    expect(net.sent("GET /api/admin/integrations/discord")).toHaveLength(0);
  });
});

describe("logout (#709)", () => {
  test("drops the peer names, so the next user gets a new GET /api/peers", async () => {
    forgetPeerNames();
    history.replaceState(null, "", "/");
    net.answer("GET /api/session", {
      status: 200,
      body: { user: alice, stage: "active", csrfToken: "t" },
    });
    net.answer("GET /api/threads", { status: 200, body: { threads: [] } });
    const page = await render(<App />);
    await settle();
    net.answer("GET /api/peers", {
      status: 200,
      body: { peers: [{ id: "peer-1", name: "chocolate-deploy" }] },
    });
    expect((await loadPeerNames()).get("peer-1")).toBe("chocolate-deploy");

    const logout = [...page.querySelectorAll("button")].find(
      (b) => b.textContent === "Log out",
    );
    if (!logout) throw new Error("no Log out button");
    net.answer("POST /api/auth/logout", { status: 204 });
    await step(() => logout.click());
    await settle();
    expect(net.sent("POST /api/auth/logout")).toHaveLength(1);

    // The next user owns no peer-1.
    net.answer("GET /api/peers", { status: 200, body: { peers: [] } });
    expect((await loadPeerNames()).get("peer-1")).toBeUndefined();
    expect(net.sent("GET /api/peers")).toHaveLength(2);
  });
});

describe("sidebar", () => {
  test("loads the threads again when the open thread's stream changes its turn", async () => {
    const t: Thread = {
      id: "thread-1",
      projectId: "proj-1",
      repo: "owner/repo",
      projectName: null,
      title: "Fix the cache",
      harness: "claude-code",
      creatorUserId: alice.id,
      members: [alice],
      husk: null,
      activeTurnId: "turn-1",
      turnQueued: false,
      archivedAt: null,
      deletedAt: null,
      visibility: "private",
      member: true,
      parentThreadId: null,
      depth: 0,
      kind: "thread",
      huskThreadId: null,
      restoreFailed: null,
      notices: [],
      createdAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
    };
    history.replaceState(null, "", "/threads/thread-1");
    net.answer("GET /api/session", {
      status: 200,
      body: { user: alice, stage: "active", csrfToken: "t" },
    });
    net.answer("GET /api/threads", { status: 200, body: { threads: [t] } });
    net.answer("GET /api/threads/thread-1", {
      status: 200,
      body: { thread: t },
    });
    net.answer("GET /api/threads/thread-1/turns", {
      status: 200,
      body: { turns: [] },
    });
    const page = await render(<App />);
    await settle();
    const group = () =>
      page.querySelector("[aria-label=Threads] section .sidebar-group-name")
        ?.textContent;
    expect(group()).toBe("Active");

    const socket = FakeSocket.all.at(-1);
    if (!socket) throw new Error("no socket");
    await step(() => socket.open());
    const ended = { ...t, activeTurnId: null };
    net.answer("GET /api/threads", { status: 200, body: { threads: [ended] } });
    await step(() => socket.send({ type: "thread", thread: ended }));
    await settle();
    expect(net.sent("GET /api/threads")).toHaveLength(2);
    expect(group()).toBe("Inactive");
  });

  test("gives the sidebar's threads to the thread page for its links (#372)", async () => {
    const t: Thread = {
      id: "thread-1",
      projectId: "proj-1",
      repo: "owner/repo",
      projectName: null,
      title: "Fix the cache",
      harness: "claude-code",
      creatorUserId: alice.id,
      members: [alice],
      husk: null,
      activeTurnId: null,
      turnQueued: false,
      archivedAt: null,
      deletedAt: null,
      visibility: "private",
      member: true,
      parentThreadId: null,
      depth: 0,
      kind: "thread",
      huskThreadId: null,
      restoreFailed: null,
      notices: [],
      createdAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
    };
    const child: Thread = {
      ...t,
      id: "thread-2",
      title: "Split the cache",
      parentThreadId: "thread-1",
    };
    history.replaceState(null, "", "/threads/thread-1");
    net.answer("GET /api/session", {
      status: 200,
      body: { user: alice, stage: "active", csrfToken: "t" },
    });
    net.answer("GET /api/threads", {
      status: 200,
      body: { threads: [child, t] },
    });
    net.answer("GET /api/threads/thread-1", {
      status: 200,
      body: { thread: t },
    });
    net.answer("GET /api/threads/thread-1/turns", {
      status: 200,
      body: { turns: [] },
    });
    const page = await render(<App />);
    await settle();
    const links = [
      ...page.querySelectorAll('main [aria-label="Started threads"] a'),
    ];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "/threads/thread-2",
    ]);
  });

  test("opening a thread marks it seen, then loads the threads again (#460)", async () => {
    const t: Thread = {
      id: "thread-1",
      projectId: "proj-1",
      repo: "owner/repo",
      projectName: null,
      title: "Fix the cache",
      harness: "claude-code",
      creatorUserId: alice.id,
      members: [alice],
      husk: null,
      activeTurnId: null,
      turnQueued: false,
      archivedAt: null,
      deletedAt: null,
      visibility: "private",
      member: true,
      parentThreadId: null,
      depth: 0,
      kind: "thread",
      huskThreadId: null,
      restoreFailed: null,
      notices: [],
      createdAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
    };
    history.replaceState(null, "", "/threads/thread-1");
    net.answer("GET /api/session", {
      status: 200,
      body: { user: alice, stage: "active", csrfToken: "t" },
    });
    net.answer("GET /api/threads", {
      status: 200,
      body: { threads: [{ ...t, yourTurn: true }] },
    });
    net.answer("POST /api/threads/thread-1/seen", { status: 204 });
    net.answer("GET /api/threads", {
      status: 200,
      body: { threads: [{ ...t, yourTurn: false }] },
    });
    net.answer("GET /api/threads/thread-1", {
      status: 200,
      body: { thread: t },
    });
    net.answer("GET /api/threads/thread-1/turns", {
      status: 200,
      body: { turns: [] },
    });
    const page = await render(<App />);
    await settle();
    await settle();
    expect(net.sent("POST /api/threads/thread-1/seen")).toHaveLength(1);
    expect(net.sent("GET /api/threads")).toHaveLength(2);
    expect(
      page.querySelector("[aria-label=Threads] section .sidebar-group-name")
        ?.textContent,
    ).toBe("Inactive");
  });

  describe("a turn ends while the thread page is open (#465)", () => {
    afterEach(() => {
      Reflect.deleteProperty(document, "visibilityState");
    });

    /** Opens a thread with a running turn, ends the turn, and returns the calls. */
    async function endTurn(visibility: "visible" | "hidden") {
      const running: Thread = {
        id: "thread-1",
        projectId: "proj-1",
        repo: "owner/repo",
        projectName: null,
        title: "Fix the cache",
        harness: "claude-code",
        creatorUserId: alice.id,
        members: [alice],
        husk: null,
        activeTurnId: "turn-1",
        turnQueued: false,
        archivedAt: null,
        deletedAt: null,
        visibility: "private",
        member: true,
        parentThreadId: null,
        depth: 0,
        kind: "thread",
        huskThreadId: null,
        restoreFailed: null,
        notices: [],
        createdAt: "2026-12-10T00:00:00Z",
        updatedAt: "2026-12-10T00:00:00Z",
      };
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: visibility,
      });
      history.replaceState(null, "", "/threads/thread-1");
      net.answer("GET /api/session", {
        status: 200,
        body: { user: alice, stage: "active", csrfToken: "t" },
      });
      net.answer("GET /api/threads", {
        status: 200,
        body: { threads: [{ ...running, yourTurn: false }] },
      });
      net.answer("GET /api/threads/thread-1", {
        status: 200,
        body: { thread: running },
      });
      net.answer("GET /api/threads/thread-1/turns", {
        status: 200,
        body: { turns: [] },
      });
      net.answer("POST /api/threads/thread-1/seen", { status: 204 });
      net.answer("GET /api/threads", {
        status: 200,
        body: { threads: [{ ...running, yourTurn: false }] },
      });
      await render(<App />);
      await settle();
      await settle();
      // The page's own seen call when it opens.
      expect(net.sent("POST /api/threads/thread-1/seen")).toHaveLength(1);
      const socket = FakeSocket.all.at(-1);
      if (!socket) throw new Error("no socket");
      await step(() => socket.open());
      const ended = { ...running, activeTurnId: null };
      net.answer("POST /api/threads/thread-1/seen", { status: 204 });
      net.answer("GET /api/threads", {
        status: 200,
        body: { threads: [{ ...ended, yourTurn: visibility === "hidden" }] },
      });
      const before = net.calls.length;
      await step(() => socket.send({ type: "thread", thread: ended }));
      await settle();
      await settle();
      return net.calls
        .slice(before)
        .map((c) => `${c.method} ${c.path}`)
        .filter((c) => c.includes("/seen") || c === "GET /api/threads");
    }

    test("a visible page marks the thread seen, then loads the threads again", async () => {
      expect(await endTurn("visible")).toEqual([
        "POST /api/threads/thread-1/seen",
        "GET /api/threads",
      ]);
    });

    test("a hidden tab does not mark the thread seen", async () => {
      expect(await endTurn("hidden")).toEqual(["GET /api/threads"]);
    });
  });
});
