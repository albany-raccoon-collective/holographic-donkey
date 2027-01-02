import { beforeEach, describe, expect, test } from "bun:test";
import type { Thread, User } from "./api.ts";
import { guideUrl } from "./guide.tsx";
import { navigate, useLocation } from "./router.tsx";
import { COLLAPSED_PREF, Shell } from "./Shell.tsx";
import {
  button,
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
  unmount,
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
    projectName: null,
    title: `Title ${id}`,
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
    ...change,
  };
}

let net: FakeFetch;
let reload: () => void = () => {};
beforeEach(() => {
  net = resetNetwork();
  history.replaceState(null, "", "/");
  globalThis.localStorage.clear();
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

/** The thread groups, without the Public and Deleted sections, which load apart (#717, #718). */
const GROUPS = "[aria-label=Threads] section:not(.sidebar-lazy)";

/** The thread titles in each group, in the order the sidebar shows them. */
function groups(page: Element) {
  return [...page.querySelectorAll(GROUPS)].map((section) => [
    section.querySelector(".sidebar-group-name")?.textContent,
    [...section.querySelectorAll("strong")].map((s) => s.textContent),
  ]);
}

describe("sidebar", () => {
  test("shows a small harness badge for an opencode thread, and none for claude-code (#1068)", async () => {
    const page = await open([
      thread("cc"),
      thread("oc", { harness: "opencode" }),
    ]);
    const badges = [...page.querySelectorAll(".sidebar-thread .badge.harness")];
    expect(badges.map((b) => b.textContent)).toEqual(["opencode"]);
    expect(badges[0]?.closest(".sidebar-thread")?.textContent).toContain(
      "Title oc",
    );
  });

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
          kind: "vm",
        },
      }),
    ]);
    const [a, b] = page.querySelectorAll(".sidebar-thread");
    expect(a?.textContent).toBe("Title aSharedowner/one· No husk yet");
    expect(b?.textContent).toBe("Title bowner/repo· Husk paused");
    expect(a?.getAttribute("aria-current")).toBeNull();
    expect(b?.getAttribute("aria-current")).toBe("page");
  });

  test("a thread of a project with no repo shows No repo (#1032)", async () => {
    const page = await open([
      thread("a", { repo: null }),
      thread("b", { repo: "owner/repo" }),
    ]);
    const [a, b] = page.querySelectorAll(".sidebar-thread");
    expect(a?.textContent).toBe("Title aNo repo· No husk yet");
    expect(b?.textContent).toBe("Title bowner/repo· No husk yet");
  });

  test("a thread shows its project name, else its repo (#1077)", async () => {
    const page = await open([
      thread("a", { repo: null, projectName: "Notes" }),
      thread("b", { repo: "owner/repo", projectName: "HD" }),
      thread("c", { repo: "owner/repo", projectName: null }),
    ]);
    const [a, b, c] = page.querySelectorAll(".sidebar-thread");
    expect(a?.textContent).toBe("Title aNotes· No husk yet");
    expect(b?.textContent).toBe("Title bHD· No husk yet");
    expect(c?.textContent).toBe("Title cowner/repo· No husk yet");
  });

  test("marks a child subthread with Subthread, and a child thread has no mark (#615)", async () => {
    const page = await open([
      thread("owner"),
      thread("child", { parentThreadId: "owner", depth: 1 }),
      thread("sub", {
        parentThreadId: "owner",
        depth: 1,
        kind: "subthread",
        huskThreadId: "owner",
      }),
    ]);
    const [owner, child, sub] = page.querySelectorAll(".sidebar-thread");
    expect(owner?.textContent).toBe("Title ownerowner/repo· No husk yet");
    expect(child?.textContent).toBe("Title childowner/repo· No husk yet");
    expect(child?.querySelector(".badge")).toBeNull();
    // A text mark, so the two kinds differ also without color.
    expect(sub?.textContent).toBe("Title subSubthreadowner/repo· No husk yet");
    expect(sub?.querySelector(".badge.subthread")?.textContent).toBe(
      "Subthread",
    );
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
    "/settings/integrations",
    "/settings/peers",
  ];
  test.each([
    [false, [...settings, guideUrl("README.md")]],
    [true, [...settings, "/admin", guideUrl("README.md")]],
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
    // The links are the app's own paths, and the Help link to the guide, which
    // opens in a new tab with noopener.
    for (const link of page.querySelectorAll("[href]")) {
      const href = link.getAttribute("href") ?? "";
      if (href === guideUrl("README.md")) {
        expect(link.getAttribute("target")).toBe("_blank");
        expect(link.getAttribute("rel")).toBe("noopener");
      } else expect(href.startsWith("/")).toBe(true);
    }
  });
});

describe("collapsible groups (#609)", () => {
  const all = () => [
    thread("mine", { yourTurn: true }),
    thread("running", { activeTurnId: "turn-r" }),
    thread("idle"),
    thread("old", { archivedAt: "2026-12-11T00:00:00Z" }),
    thread("older", { archivedAt: "2026-12-10T00:00:00Z" }),
  ];
  const heading = (page: Element, name: string) => {
    const found = page
      .querySelector(`[aria-label="${name}"]`)
      ?.querySelector<HTMLButtonElement>("h2 > button");
    if (!found) throw new Error(`no group "${name}"`);
    return found;
  };
  /** The groups that show their list, by the button and by the list. */
  const shown = (page: Element) =>
    [...page.querySelectorAll(GROUPS)]
      .filter((section) => {
        const expanded =
          section
            .querySelector("h2 > button")
            ?.getAttribute("aria-expanded") === "true";
        const list = section.querySelector("ul");
        expect(list?.hidden).toBe(!expanded);
        return expanded;
      })
      .map((section) => section.getAttribute("aria-label"));
  const key = `hd.prefs.${COLLAPSED_PREF}`;
  const stored = () => globalThis.localStorage.getItem(key);

  test("collapses Archived and opens the other groups by default", async () => {
    const page = await open(all());
    expect(shown(page)).toEqual(["Your turn", "Active", "Inactive"]);
    expect(stored()).toBeNull();
  });

  test("each heading shows the number of threads and points at its list", async () => {
    const page = await open(all());
    const counts = [...page.querySelectorAll(".sidebar-group")].map((b) => [
      b.querySelector(".sidebar-group-name")?.textContent,
      b.querySelector(".sidebar-count")?.textContent,
    ]);
    expect(counts).toEqual([
      ["Your turn", "1"],
      ["Active", "1"],
      ["Inactive", "1"],
      ["Archived", "2"],
      // Public and Deleted have no number until they open and load (#717,
      // #718).
      ["Public", undefined],
      ["Deleted", undefined],
    ]);
    const archived = heading(page, "Archived");
    const id = archived.getAttribute("aria-controls") ?? "";
    expect(page.querySelector(`#${id}`)?.textContent).toContain("Title old");
  });

  test("a heading is a focusable button that opens and closes its list", async () => {
    const page = await open(all());
    const archived = heading(page, "Archived");
    // A native button: focusable, and Enter or Space gives a click.
    expect(archived.tagName).toBe("BUTTON");
    expect(archived.getAttribute("type")).toBe("button");
    archived.focus();
    expect(document.activeElement).toBe(archived);
    await step(() => archived.click());
    expect(shown(page)).toEqual([
      "Your turn",
      "Active",
      "Inactive",
      "Archived",
    ]);
    await step(() => heading(page, "Active").click());
    expect(shown(page)).toEqual(["Your turn", "Inactive", "Archived"]);
    await step(() => heading(page, "Active").click());
    expect(shown(page)).toEqual([
      "Your turn",
      "Active",
      "Inactive",
      "Archived",
    ]);
  });

  test("keeps the choice after a reload", async () => {
    let page = await open(all());
    await step(() => heading(page, "Archived").click());
    await step(() => heading(page, "Inactive").click());
    expect(JSON.parse(stored() ?? "null")).toEqual({
      Archived: false,
      Inactive: true,
    });
    await unmount();
    page = await open(all());
    expect(shown(page)).toEqual(["Your turn", "Active", "Archived"]);
  });

  test.each([
    ["not JSON", "{not json"],
    ["not an object", "[true]"],
    ["a value that is not true or false", '{"Archived":"no","Active":true}'],
    ["null", "null"],
  ])("uses the defaults when the stored value is %s", async (_, raw) => {
    globalThis.localStorage.setItem(key, raw);
    const page = await open(all());
    expect(shown(page)).toEqual(["Your turn", "Active", "Inactive"]);
    // A choice after that replaces the bad value.
    await step(() => heading(page, "Active").click());
    expect(JSON.parse(stored() ?? "null")).toEqual({ Active: true });
  });

  test("uses the defaults and does not throw when storage is not available", async () => {
    const was = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    expect(was).toBeDefined();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
    try {
      const page = await open(all());
      expect(shown(page)).toEqual(["Your turn", "Active", "Inactive"]);
      // The choice still works for this page.
      await step(() => heading(page, "Archived").click());
      await step(() => heading(page, "Active").click());
      expect(shown(page)).toEqual(["Your turn", "Inactive", "Archived"]);
    } finally {
      if (was) Object.defineProperty(globalThis, "localStorage", was);
    }
    expect(stored()).toBeNull();
  });

  test("opens the collapsed group of the open thread, and does not store that", async () => {
    history.replaceState(null, "", "/threads/old");
    let page = await open(all());
    expect(shown(page)).toEqual([
      "Your turn",
      "Active",
      "Inactive",
      "Archived",
    ]);
    expect(stored()).toBeNull();
    // The user can still close it.
    await step(() => heading(page, "Archived").click());
    expect(shown(page)).toEqual(["Your turn", "Active", "Inactive"]);

    // A stored choice to collapse a group also gives way to the open thread.
    await step(() => heading(page, "Active").click());
    await unmount();
    history.replaceState(null, "", "/threads/running");
    page = await open(all());
    expect(shown(page)).toEqual(["Your turn", "Active", "Inactive"]);

    // On another page, the stored choices apply again.
    await unmount();
    history.replaceState(null, "", "/projects");
    page = await open(all());
    expect(shown(page)).toEqual(["Your turn", "Inactive"]);
  });

  test("opens the group when the user goes to a thread in it", async () => {
    const page = await open(all());
    expect(shown(page)).toEqual(["Your turn", "Active", "Inactive"]);
    answerThreads(all());
    await step(() => navigate("/threads/older"));
    await settle();
    expect(shown(page)).toEqual([
      "Your turn",
      "Active",
      "Inactive",
      "Archived",
    ]);
  });
});

describe("Deleted section (#717)", () => {
  const DELETED_PATH = "/api/threads?deleted=true";
  const deletedThread = (id: string) =>
    thread(id, { deletedAt: "2026-12-12T00:00:00Z" });
  const answerDeleted = (threads: Thread[]) =>
    net.answer(`GET ${DELETED_PATH}`, { status: 200, body: { threads } });
  const section = (page: Element) => {
    const found = page.querySelector(".sidebar-deleted");
    if (!found) throw new Error("no Deleted section");
    return found;
  };
  const headingOf = (page: Element) => {
    const found = section(page).querySelector<HTMLButtonElement>("h2 > button");
    if (!found) throw new Error("no Deleted heading");
    return found;
  };
  const titles = (page: Element) =>
    [...section(page).querySelectorAll("strong")].map((s) => s.textContent);

  test("is collapsed by default and asks for nothing until it opens", async () => {
    const page = await open([thread("a")]);
    const heading = headingOf(page);
    expect(heading.textContent).toBe("Deleted");
    expect(heading.getAttribute("aria-expanded")).toBe("false");
    expect(
      page.querySelector<HTMLElement>(
        `#${heading.getAttribute("aria-controls")}`,
      )?.hidden,
    ).toBe(true);
    expect(net.sent(`GET ${DELETED_PATH}`)).toHaveLength(0);
    // A new page does not load it either while it is collapsed.
    answerThreads([thread("a")]);
    await step(() => navigate("/projects"));
    await settle();
    expect(net.sent(`GET ${DELETED_PATH}`)).toHaveLength(0);
  });

  test("loads the deleted threads when it opens, and shows them with the mark Deleted", async () => {
    const page = await open([thread("a")]);
    answerDeleted([deletedThread("gone"), deletedThread("older")]);
    await step(() => headingOf(page).click());
    await settle();
    expect(net.sent(`GET ${DELETED_PATH}`)).toHaveLength(1);
    expect(headingOf(page).getAttribute("aria-expanded")).toBe("true");
    expect(headingOf(page).querySelector(".sidebar-count")?.textContent).toBe(
      "2",
    );
    expect(titles(page)).toEqual(["Title gone", "Title older"]);
    const link = section(page).querySelector(".sidebar-thread");
    expect(link?.getAttribute("href")).toBe("/threads/gone");
    expect(link?.textContent).toBe("Title goneowner/repo· Deleted");
    // The other groups do not show the deleted threads.
    expect(groups(page)).toEqual([["Inactive", ["Title a"]]]);
    // Closed again, it hides the list.
    await step(() => headingOf(page).click());
    expect(titles(page)).toEqual([]);
  });

  test("keeps the open choice, and loads again on a new page and when the page asks", async () => {
    let page = await open([thread("a")]);
    answerDeleted([deletedThread("gone")]);
    await step(() => headingOf(page).click());
    await settle();
    await unmount();
    answerDeleted([deletedThread("gone")]);
    page = await open([thread("a")]);
    expect(titles(page)).toEqual(["Title gone"]);
    expect(net.sent(`GET ${DELETED_PATH}`)).toHaveLength(2);

    answerThreads([thread("a")]);
    answerDeleted([deletedThread("gone"), deletedThread("new")]);
    await step(() => navigate("/projects"));
    await settle();
    expect(titles(page)).toEqual(["Title gone", "Title new"]);

    // After an undelete, the page asks for a reload: both lists load again.
    answerThreads([thread("a"), thread("gone")]);
    answerDeleted([deletedThread("new")]);
    await step(() => reload());
    await settle();
    expect(titles(page)).toEqual(["Title new"]);
    expect(groups(page)).toEqual([["Inactive", ["Title a", "Title gone"]]]);
    expect(net.sent(`GET ${DELETED_PATH}`)).toHaveLength(4);
  });

  test("says when there are no deleted threads, and shows a failed load", async () => {
    const page = await open([]);
    answerDeleted([]);
    await step(() => headingOf(page).click());
    await settle();
    expect(section(page).textContent).toContain("No deleted threads.");
    expect(headingOf(page).querySelector(".sidebar-count")?.textContent).toBe(
      "0",
    );

    answerThreads([]);
    net.answer(`GET ${DELETED_PATH}`, {
      status: 500,
      body: { error: { code: "internal", message: "Database is down." } },
    });
    await step(() => navigate("/projects"));
    await settle();
    expect(section(page).querySelector("[role=alert]")?.textContent).toBe(
      "Database is down.",
    );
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

describe("Public section (#718)", () => {
  const PUBLIC_PATH = "/api/threads?public=true";
  const publicThread = (id: string, visibility: Thread["visibility"]) =>
    thread(id, {
      creatorUserId: bob.id,
      members: [bob],
      visibility,
      member: false,
    });
  const section = (page: Element) => {
    const found = page.querySelector(".sidebar-public");
    if (!found) throw new Error("no Public section");
    return found;
  };
  const headingOf = (page: Element) => {
    const found = section(page).querySelector<HTMLButtonElement>("h2 > button");
    if (!found) throw new Error("no Public heading");
    return found;
  };

  test("is collapsed by default and asks for nothing until it opens", async () => {
    const page = await open([thread("a")]);
    expect(headingOf(page).textContent).toBe("Public");
    expect(headingOf(page).getAttribute("aria-expanded")).toBe("false");
    expect(net.sent(`GET ${PUBLIC_PATH}`)).toHaveLength(0);
    answerThreads([thread("a")]);
    await step(() => navigate("/projects"));
    await settle();
    expect(net.sent(`GET ${PUBLIC_PATH}`)).toHaveLength(0);
  });

  test("loads the public threads when it opens, with a mark for each level", async () => {
    const page = await open([thread("a")]);
    net.answer(`GET ${PUBLIC_PATH}`, {
      status: 200,
      body: {
        threads: [
          publicThread("read", "public-read"),
          publicThread("write", "public-read-write"),
        ],
      },
    });
    await step(() => headingOf(page).click());
    await settle();
    expect(net.sent(`GET ${PUBLIC_PATH}`)).toHaveLength(1);
    expect(headingOf(page).querySelector(".sidebar-count")?.textContent).toBe(
      "2",
    );
    const links = [...section(page).querySelectorAll(".sidebar-thread")];
    expect(links.map((l) => l.getAttribute("href"))).toEqual([
      "/threads/read",
      "/threads/write",
    ]);
    expect(
      links.map((l) => l.querySelector(".badge.public")?.textContent),
    ).toEqual(["Public", "Public (write)"]);
    // A public thread of another user is not shared with the reader.
    expect(section(page).querySelector(".badge.shared")).toBeNull();
    // The choice is stored, so the section stays open on the next load.
    expect(
      JSON.parse(
        globalThis.localStorage.getItem(`hd.prefs.${COLLAPSED_PREF}`) ?? "{}",
      ),
    ).toEqual(expect.objectContaining({ Public: false }));
  });

  test("an empty list says so", async () => {
    const page = await open([thread("a")]);
    net.answer(`GET ${PUBLIC_PATH}`, { status: 200, body: { threads: [] } });
    await step(() => headingOf(page).click());
    await settle();
    expect(section(page).textContent).toContain(
      "No public threads of other users.",
    );
  });

  test("the user's own public thread has the mark in its group, and a private one has none", async () => {
    const page = await open([
      thread("mine", { visibility: "public-read" }),
      thread("closed"),
    ]);
    const marks = [...page.querySelectorAll(".sidebar-thread")].map(
      (l) => l.querySelector(".badge.public")?.textContent ?? null,
    );
    expect(marks).toEqual(["Public", null]);
  });
});

describe("subthread groups (#782)", () => {
  const sub = (id: string, parent: string, change: Partial<Thread> = {}) =>
    thread(id, {
      parentThreadId: parent,
      depth: 1,
      kind: "subthread",
      huskThreadId: parent,
      ...change,
    });
  const family = () => [
    thread("other", { activeTurnId: "turn-o" }),
    sub("review", "owner", { yourTurn: true }),
    sub("deep", "review", { depth: 2, archivedAt: "2026-12-11T00:00:00Z" }),
    thread("owner", { activeTurnId: "turn-1" }),
    sub("idle", "owner"),
  ];

  test("puts one group in one section only: the parent first, the subthreads indented under it, each row with its own mark", async () => {
    const page = await open(family());
    expect(groups(page)).toEqual([
      [
        "Your turn",
        ["Title owner", "Title review", "Title deep", "Title idle"],
      ],
      ["Active", ["Title other"]],
    ]);
    const section = page.querySelector("section[aria-label='Your turn']");
    expect(section?.querySelector(".sidebar-count")?.textContent).toBe("4");
    // Each level is one more list, which the CSS indents.
    const level = (id: string) => {
      let n = 0;
      let at = section
        ?.querySelector(`a[href='/threads/${id}']`)
        ?.closest("ul") as Element | null;
      while (at && at !== section) {
        if (at.tagName === "UL") n++;
        at = at.parentElement;
      }
      return n;
    };
    expect(["owner", "review", "deep", "idle"].map(level)).toEqual([
      1, 2, 3, 2,
    ]);
    expect(section?.querySelectorAll("ul.sidebar-subthreads")).toHaveLength(2);
    const marks = [...(section?.querySelectorAll(".sidebar-thread") ?? [])].map(
      (row) => [
        row.querySelector(".badge.state")?.textContent ?? null,
        row.querySelector(".badge.subthread") !== null,
      ],
    );
    expect(marks).toEqual([
      ["Active", false],
      ["Your turn", true],
      ["Archived", true],
      [null, true],
    ]);
    // A thread alone is in the section of its state, so it has no state mark.
    const other = page.querySelector("a[href='/threads/other']");
    expect(other?.querySelector(".badge.state")).toBeNull();
  });

  test("an archived group with a live subthread is under Inactive, not Archived", async () => {
    const page = await open([
      sub("live", "old"),
      thread("old", { archivedAt: "2026-12-11T00:00:00Z" }),
    ]);
    expect(groups(page)).toEqual([["Inactive", ["Title old", "Title live"]]]);
  });

  test("opens the collapsed section of the open thread's group", async () => {
    globalThis.localStorage.setItem(
      `hd.prefs.${COLLAPSED_PREF}`,
      JSON.stringify({ "Your turn": true }),
    );
    history.replaceState(null, "", "/threads/idle");
    const page = await open(family());
    const list = page.querySelector("#sidebar-group-your-turn");
    expect(list?.hasAttribute("hidden")).toBe(false);
  });
});

describe("Pinned section (#784)", () => {
  const pinned = (id: string, at: string, change: Partial<Thread> = {}) =>
    thread(id, { pinned: true, pinnedAt: at, ...change });
  const pinnedSection = (page: Element) => {
    const found = page.querySelector<HTMLElement>("section.sidebar-pinned");
    if (!found) throw new Error("no Pinned section");
    return found;
  };
  const pinControl = (page: Element, label: string) => {
    const found = page.querySelector<HTMLButtonElement>(
      `button.pin-button[aria-label="${label}"]`,
    );
    if (!found) throw new Error(`no control "${label}"`);
    return found;
  };

  test("is first, in pin order, newest pin first, and no pinned thread shows again", async () => {
    const page = await open([
      thread("a", { yourTurn: true }),
      pinned("b", "2026-12-20T00:00:00Z"),
      pinned("c", "2026-12-22T00:00:00Z", { activeTurnId: "turn-c" }),
      pinned("d", "2026-12-21T00:00:00Z", {
        archivedAt: "2026-12-11T00:00:00Z",
      }),
      thread("e", { archivedAt: "2026-12-11T00:00:00Z" }),
      thread("f", { pinned: false, pinnedAt: null }),
    ]);
    expect(groups(page)).toEqual([
      ["Pinned", ["Title c", "Title d", "Title b"]],
      ["Your turn", ["Title a"]],
      ["Inactive", ["Title f"]],
      ["Archived", ["Title e"]],
    ]);
    // Each row is in the sidebar one time only.
    const hrefs = [...page.querySelectorAll(".sidebar-thread")].map((l) =>
      l.getAttribute("href"),
    );
    expect(new Set(hrefs).size).toBe(hrefs.length);
    // Pinned is not a state, so each row there has the mark of its own
    // state (#782): the archived pinned thread has Archived. The other
    // sections keep a thread alone without a mark.
    const marks = [...page.querySelectorAll(".sidebar-thread")].map(
      (l) => l.querySelector(".badge.state")?.textContent ?? null,
    );
    expect(marks).toEqual(["Active", "Archived", null, null, null, null]);
    // The section is a labelled region, and it is open.
    const section = pinnedSection(page);
    expect(section.getAttribute("aria-label")).toBe("Pinned");
    expect(section.querySelector("ul")?.hidden).toBe(false);
  });

  const sub = (id: string, parent: string, change: Partial<Thread> = {}) =>
    thread(id, {
      parentThreadId: parent,
      depth: 1,
      kind: "subthread",
      huskThreadId: parent,
      ...change,
    });

  test("a pinned subthread brings its whole group into Pinned, and the group is in no other section (#782)", async () => {
    const page = await open([
      sub("review", "owner", {
        yourTurn: true,
        pinned: true,
        pinnedAt: "2026-12-20T00:00:00Z",
      }),
      thread("owner", { activeTurnId: "turn-1" }),
      sub("idle", "owner"),
      thread("other", { activeTurnId: "turn-o" }),
    ]);
    expect(groups(page)).toEqual([
      ["Pinned", ["Title owner", "Title review", "Title idle"]],
      ["Active", ["Title other"]],
    ]);
    const section = pinnedSection(page);
    // The parent first, and its subthreads indented under it.
    expect(section.querySelectorAll("ul.sidebar-subthreads")).toHaveLength(1);
    expect(section.querySelector(".sidebar-count")?.textContent).toBe("3");
    // Each row keeps its own state mark and its own pin control.
    expect(
      [...section.querySelectorAll(".sidebar-thread")].map(
        (l) => l.querySelector(".badge.state")?.textContent ?? null,
      ),
    ).toEqual(["Active", "Your turn", null]);
    expect(pinControl(page, "Unpin Title review")).toBeTruthy();
    expect(pinControl(page, "Pin Title owner")).toBeTruthy();
  });

  test("a pinned parent brings its subthreads, and groups go by their newest pin", async () => {
    const page = await open([
      sub("child", "parent"),
      thread("parent", { pinned: true, pinnedAt: "2026-12-20T00:00:00Z" }),
      thread("alone", { pinned: true, pinnedAt: "2026-12-21T00:00:00Z" }),
      sub("late", "old", { pinned: true, pinnedAt: "2026-12-23T00:00:00Z" }),
      thread("old", { pinned: true, pinnedAt: "2026-12-01T00:00:00Z" }),
    ]);
    expect(groups(page)).toEqual([
      [
        "Pinned",
        [
          "Title old",
          "Title late",
          "Title alone",
          "Title parent",
          "Title child",
        ],
      ],
    ]);
  });

  test("opens the collapsed Pinned section when the open thread is a subthread in a pinned group", async () => {
    globalThis.localStorage.setItem(
      `hd.prefs.${COLLAPSED_PREF}`,
      JSON.stringify({ Pinned: true }),
    );
    history.replaceState(null, "", "/threads/child");
    const page = await open([
      sub("child", "parent"),
      thread("parent", { pinned: true, pinnedAt: "2026-12-20T00:00:00Z" }),
    ]);
    expect(pinnedSection(page).querySelector("ul")?.hidden).toBe(false);
  });

  test("has no section when no thread is pinned", async () => {
    const page = await open([thread("a")]);
    expect(page.querySelector("section.sidebar-pinned")).toBeNull();
    expect(groups(page)).toEqual([["Inactive", ["Title a"]]]);
  });

  test("the section and its rows are sticky at the top of the list, and scroll inside at 40% of the list height", async () => {
    const page = await open([pinned("a", "2026-12-20T00:00:00Z")]);
    // The section is in the list's scroll area, so it sticks to its top.
    expect(pinnedSection(page).parentElement?.className).toBe(
      "sidebar-threads",
    );
    const css = await Bun.file(
      new URL("./styles.css", import.meta.url).pathname,
    ).text();
    const rule = css.match(/\n\.sidebar-pinned \{([^}]*)\}/)?.[1] ?? "";
    const props = Object.fromEntries(
      rule
        .split(";")
        .map((p) => p.trim().split(/:\s*/))
        .filter((p) => p.length === 2),
    );
    expect(props).toMatchObject({
      position: "sticky",
      top: "0",
      "max-height": "40%",
      "overflow-y": "auto",
      background: "var(--panel)",
    });
    expect(Number(props["z-index"])).toBeGreaterThan(0);
    const list = css.match(/\n\.sidebar-threads \{([^}]*)\}/)?.[1] ?? "";
    expect(list).toContain("overflow-y: auto");
  });

  test("a row's control pins the thread and loads the list again", async () => {
    const page = await open([thread("a"), thread("b")]);
    const control = pinControl(page, "Pin Title a");
    expect(control.title).toBe("Pin Title a");
    net.answer("PUT /api/threads/a/pin", { status: 204 });
    answerThreads([pinned("a", "2026-12-25T00:00:00Z"), thread("b")]);
    await step(() => control.click());
    await settle();
    expect(net.sent("PUT /api/threads/a/pin")).toHaveLength(1);
    expect(net.sent("GET /api/threads")).toHaveLength(2);
    expect(groups(page)).toEqual([
      ["Pinned", ["Title a"]],
      ["Inactive", ["Title b"]],
    ]);
    expect(pinControl(page, "Unpin Title a").className).toContain("pinned");
  });

  test("a pinned row's control unpins the thread, and the thread goes back to its group", async () => {
    const page = await open([pinned("a", "2026-12-20T00:00:00Z")]);
    net.answer("DELETE /api/threads/a/pin", { status: 204 });
    answerThreads([thread("a", { pinned: false, pinnedAt: null })]);
    await step(() => pinControl(page, "Unpin Title a").click());
    await settle();
    expect(net.sent("DELETE /api/threads/a/pin")).toHaveLength(1);
    expect(groups(page)).toEqual([["Inactive", ["Title a"]]]);
  });

  test("shows the limit error at the row, and the thread stays unpinned", async () => {
    const page = await open([thread("a")]);
    net.answer("PUT /api/threads/a/pin", {
      status: 409,
      body: { error: { code: "pin-limit", message: "limit" } },
    });
    await step(() => pinControl(page, "Pin Title a").click());
    await settle();
    expect(page.querySelector(".pin-error")?.textContent).toBe(
      "You have 20 pinned threads, the maximum. Unpin one first.",
    );
    expect(pinControl(page, "Pin Title a")).toBeTruthy();
    expect(net.sent("GET /api/threads")).toHaveLength(1);
  });

  test("opens the collapsed Pinned section of the open thread", async () => {
    globalThis.localStorage.setItem(
      `hd.prefs.${COLLAPSED_PREF}`,
      JSON.stringify({ Pinned: true }),
    );
    history.replaceState(null, "", "/threads/a");
    const page = await open([pinned("a", "2026-12-20T00:00:00Z")]);
    expect(pinnedSection(page).querySelector("ul")?.hidden).toBe(false);
  });

  test("a pinned public thread is in Pinned and not in Public, and a public row has a control", async () => {
    const other = { creatorUserId: bob.id, members: [bob], member: false };
    const page = await open([
      pinned("pub", "2026-12-20T00:00:00Z", {
        ...other,
        visibility: "public-read",
      }),
    ]);
    net.answer("GET /api/threads?public=true", {
      status: 200,
      body: {
        threads: [
          thread("pub", {
            ...other,
            visibility: "public-read",
            pinned: true,
            pinnedAt: "2026-12-20T00:00:00Z",
          }),
          thread("open", { ...other, visibility: "public-read" }),
        ],
      },
    });
    const publicHeading = page.querySelector<HTMLButtonElement>(
      ".sidebar-public h2 > button",
    );
    await step(() => publicHeading?.click());
    await settle();
    const publicSection = page.querySelector(".sidebar-public");
    expect(
      [...(publicSection?.querySelectorAll(".sidebar-thread") ?? [])].map((l) =>
        l.getAttribute("href"),
      ),
    ).toEqual(["/threads/open"]);
    expect(publicSection?.querySelector(".sidebar-count")?.textContent).toBe(
      "1",
    );
    expect(pinControl(page, "Pin Title open")).toBeTruthy();
    expect(
      pinnedSection(page).querySelector(".sidebar-thread")?.textContent,
    ).toContain("Title pub");
  });

  test("a deleted row has no control", async () => {
    const page = await open([thread("a")]);
    net.answer("GET /api/threads?deleted=true", {
      status: 200,
      body: {
        threads: [
          thread("gone", {
            deletedAt: "2026-12-12T00:00:00Z",
            pinned: true,
            pinnedAt: "2026-12-11T00:00:00Z",
          }),
        ],
      },
    });
    const heading = page.querySelector<HTMLButtonElement>(
      ".sidebar-deleted h2 > button",
    );
    await step(() => heading?.click());
    await settle();
    const deletedSection = page.querySelector(".sidebar-deleted");
    expect(deletedSection?.querySelector(".sidebar-thread")).toBeTruthy();
    expect(deletedSection?.querySelector(".pin-button")).toBeNull();
    expect(page.querySelector("section.sidebar-pinned")).toBeNull();
  });
});

describe("auto-update banner (#770)", () => {
  const admin: User = { ...alice, isAdmin: true };
  const good = { on: true, failed: false, stale: false, failedHostIds: [] };
  const session = (autoUpdate?: Record<string, unknown>) => ({
    status: 200,
    body: {
      user: admin,
      stage: "active",
      csrfToken: "test-csrf",
      expiresAt: "2026-12-11T00:00:00Z",
      reauthUntil: null,
      ...(autoUpdate ? { autoUpdate } : {}),
    },
  });
  const banner = (page: Element) =>
    page.querySelector(".auto-update-banner") as HTMLElement | null;

  test("an admin sees the banner for each state, with a link to the Admin page", async () => {
    const cases: [Record<string, unknown>, string | null][] = [
      [good, null],
      [{ ...good, failed: true }, "Auto-update failed"],
      [
        { ...good, on: false, failed: true },
        "Auto-update is off after a failure",
      ],
      [{ ...good, stale: true }, "Auto-update has not run for 30 minutes"],
      [{ ...good, failedHostIds: ["host-b"] }, "Auto-update failed"],
    ];
    for (const [alert, text] of cases) {
      net.answer("GET /api/session", session(alert));
      const page = await open([], admin);
      expect(banner(page)?.querySelector("span")?.textContent ?? null).toBe(
        text,
      );
      if (text) {
        const link = banner(page)?.querySelector("a");
        expect(link?.textContent).toBe("Open Admin");
        expect(link?.getAttribute("href")).toBe("/admin");
      }
      await unmount();
    }
  });

  test("the banner reads the session again on each new path", async () => {
    net.answer("GET /api/session", session(good));
    const page = await open([], admin);
    expect(banner(page)).toBeNull();
    net.answer("GET /api/session", session({ ...good, stale: true }));
    answerThreads([]);
    await step(() => navigate("/projects"));
    await settle();
    expect(banner(page)?.textContent).toContain(
      "Auto-update has not run for 30 minutes",
    );
    expect(net.sent("GET /api/session")).toHaveLength(2);
  });

  test("the banner shows the text as text", async () => {
    net.answer("GET /api/session", session({ ...good, failed: true }));
    const page = await open([], admin);
    expect(banner(page)?.querySelector("img")).toBeNull();
    expect(banner(page)?.textContent).toBe("Auto-update failed Open Admin");
  });

  test("a user who is not an admin sees no banner and does not read the alert", async () => {
    net.answer("GET /api/session", session({ ...good, failed: true }));
    const page = await open([]);
    expect(banner(page)).toBeNull();
    expect(page.textContent).not.toContain("Auto-update");
    expect(net.sent("GET /api/session")).toHaveLength(0);
  });

  test("an admin with no alert in the session, as from an older server, sees no banner", async () => {
    net.answer("GET /api/session", session());
    const page = await open([], admin);
    expect(banner(page)).toBeNull();
  });
});
