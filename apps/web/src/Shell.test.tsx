import { beforeEach, describe, expect, test } from "bun:test";
import type { Thread, User } from "./api.ts";
import { navigate, useLocation } from "./router.tsx";
import { Shell } from "./Shell.tsx";
import {
  button,
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
} from "./test-dom.tsx";

setupDom();

const IMG = "<img src=x onerror=alert(1)>";
const hostile = (name: string) => `${IMG} ${name} javascript:alert(1)`;

const alice: User = {
  id: "user-alice",
  username: "alice",
  displayName: "Alice",
  isAdmin: false,
};
const bob: User = { ...alice, id: "user-bob", displayName: "Bob" };

function thread(id: string, change: Partial<Thread> = {}): Thread {
  return {
    id,
    projectId: "proj-1",
    repo: "owner/repo",
    title: `Title ${id}`,
    creatorUserId: alice.id,
    members: [alice],
    husk: null,
    activeTurnId: null,
    turnQueued: false,
    archivedAt: null,
    parentThreadId: null,
    restoreFailed: null,
    notices: [],
    createdAt: "2026-12-10T00:00:00Z",
    updatedAt: "2026-12-10T00:00:00Z",
    ...change,
  };
}

let net: FakeFetch;
let reload: () => void = () => {};
beforeEach(() => {
  net = resetNetwork();
  history.replaceState(null, "", "/");
});

function answerThreads(threads: Thread[]) {
  net.answer("GET /api/threads", { status: 200, body: { threads } });
}

function App({ user }: { user: User }) {
  const path = useLocation().split("?")[0] ?? "/";
  return (
    <Shell user={user} path={path} onLogout={() => {}}>
      {(reloadThreads) => {
        reload = reloadThreads;
        return <p>Page {path}</p>;
      }}
    </Shell>
  );
}

async function open(threads: Thread[], user = alice) {
  answerThreads(threads);
  const page = await render(<App user={user} />);
  await settle();
  return page;
}

/** The thread titles in each group, in the order the sidebar shows them. */
function groups(page: Element) {
  return [...page.querySelectorAll("[aria-label=Threads] section")].map(
    (section) => [
      section.querySelector("h2")?.textContent,
      [...section.querySelectorAll("strong")].map((s) => s.textContent),
    ],
  );
}

describe("sidebar", () => {
  test("puts threads with an active turn under Active and keeps the server's order", async () => {
    const page = await open([
      thread("a"),
      thread("b", { activeTurnId: "turn-b" }),
      thread("c"),
      thread("d", { activeTurnId: "turn-d" }),
    ]);
    expect(groups(page)).toEqual([
      ["Active", ["Title b", "Title d"]],
      ["Inactive", ["Title a", "Title c"]],
    ]);
  });

  test("puts each thread in one of four groups, in the order Your turn, Active, Inactive, Archived (#460)", async () => {
    const page = await open([
      thread("archived", { archivedAt: "2026-12-11T00:00:00Z" }),
      thread("queued", { turnQueued: true, yourTurn: false }),
      thread("idle", { yourTurn: false }),
      thread("mine", { yourTurn: true }),
      thread("running", { activeTurnId: "turn-r" }),
      thread("seen"),
    ]);
    expect(groups(page)).toEqual([
      ["Your turn", ["Title mine"]],
      ["Active", ["Title queued", "Title running"]],
      ["Inactive", ["Title idle", "Title seen"]],
      ["Archived", ["Title archived"]],
    ]);
  });

  test("an archived thread stays under Archived, also with Your turn set", async () => {
    const page = await open([
      thread("a", { archivedAt: "2026-12-11T00:00:00Z", yourTurn: true }),
    ]);
    expect(groups(page)).toEqual([["Archived", ["Title a"]]]);
  });

  test("shows the project, the husk state, and Shared, and marks the open thread", async () => {
    history.replaceState(null, "", "/threads/b");
    const page = await open([
      thread("a", { repo: "owner/one", members: [alice, bob] }),
      thread("b", {
        husk: {
          state: "paused",
          lastUsedAt: "2026-12-10T00:00:00Z",
          stopsAt: null,
          deletesAt: null,
          restored: null,
        },
      }),
    ]);
    const [a, b] = page.querySelectorAll(".sidebar-thread");
    expect(a?.textContent).toBe("Title aSharedowner/one· No husk yet");
    expect(b?.textContent).toBe("Title bowner/repo· Husk paused");
    expect(a?.getAttribute("aria-current")).toBeNull();
    expect(b?.getAttribute("aria-current")).toBe("page");
  });

  test("gives the full thread title as a tooltip, because a long title is cut with an ellipsis (#481)", async () => {
    const long = `${"Long title ".repeat(18)}end`;
    const page = await open([thread("a", { title: long })]);
    expect(page.querySelector(".sidebar-title")?.getAttribute("title")).toBe(
      long,
    );
  });

  test("hides an empty group", async () => {
    const page = await open([thread("a")]);
    expect(groups(page)).toEqual([["Inactive", ["Title a"]]]);
    expect(page.textContent).not.toContain("No threads yet.");
  });

  test("says when there are no threads", async () => {
    const page = await open([]);
    expect(groups(page)).toEqual([]);
    expect(page.textContent).toContain("No threads yet.");
  });

  const settings = [
    "/projects",
    "/settings/account",
    "/settings/security",
    "/settings/github",
  ];
  test.each([
    [false, settings],
    [true, [...settings, "/admin"]],
  ])("lists the other pages (admin: %p)", async (isAdmin, expected) => {
    const page = await open([], { ...alice, isAdmin });
    const links = [...page.querySelectorAll("[aria-label=Pages] a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(expected);
    expect(page.textContent).toContain("Log out");
  });

  test("loads the threads again on each new page and when the page asks", async () => {
    const page = await open([thread("a")]);
    answerThreads([thread("a", { activeTurnId: "turn-a" })]);
    await step(() => navigate("/projects"));
    await settle();
    expect(groups(page)).toEqual([["Active", ["Title a"]]]);
    answerThreads([thread("a")]);
    await step(() => reload());
    await settle();
    expect(groups(page)).toEqual([["Inactive", ["Title a"]]]);
    expect(net.sent("GET /api/threads")).toHaveLength(3);
  });

  test("renders hostile thread fields as text", async () => {
    const page = await open([
      thread("x", {
        title: hostile("title"),
        repo: hostile("repo"),
        members: [alice, { ...bob, displayName: hostile("name") }],
      }),
    ]);
    const text = page.textContent ?? "";
    expect(text).toContain(hostile("title"));
    expect(text).toContain(hostile("repo"));
    expect(page.querySelectorAll("img, script, iframe")).toHaveLength(0);
    for (const link of page.querySelectorAll("[href]"))
      expect(link.getAttribute("href")?.startsWith("/")).toBe(true);
  });
});

describe("phone menu", () => {
  const isOpen = (page: Element) =>
    page.querySelector(".shell")?.classList.contains("menu-open");

  test("opens from the menu button and closes after a choice", async () => {
    const page = await open([thread("a")]);
    const menu = button(page, "Menu");
    expect(isOpen(page)).toBe(false);
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    await step(() => menu.click());
    expect(isOpen(page)).toBe(true);
    expect(menu.getAttribute("aria-expanded")).toBe("true");

    answerThreads([thread("a")]);
    const link = page.querySelector<HTMLElement>(".sidebar-thread");
    await step(() => link?.click());
    expect(location.pathname).toBe("/threads/a");
    expect(isOpen(page)).toBe(false);

    // A choice of the page that is open now also closes it.
    await step(() => menu.click());
    await step(() => link?.click());
    expect(isOpen(page)).toBe(false);
  });

  test("closes with Escape and with a click beside it", async () => {
    const page = await open([]);
    await step(() => button(page, "Menu").click());
    await step(() =>
      dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
    );
    expect(isOpen(page)).toBe(false);
    await step(() => button(page, "Menu").click());
    await step(() =>
      page.querySelector<HTMLElement>("[aria-label='Close the menu']")?.click(),
    );
    expect(isOpen(page)).toBe(false);
  });
});
