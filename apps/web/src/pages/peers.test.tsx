import { beforeEach, describe, expect, test } from "bun:test";
import type {
  PeerMessageView,
  PeerView,
  User,
} from "@holographic-donkey/protocol";
import { api, type Thread } from "../api.ts";
import { forgetPeerNames, loadPeerNames } from "../peerNames.ts";
import {
  button,
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
  typeInto,
} from "../test-dom.tsx";
import { PeersPage } from "./peers.tsx";

setupDom();

const alice: User = {
  id: "user-alice",
  username: "alice",
  displayName: "Alice",
  isAdmin: false,
};
const bob: User = {
  id: "user-bob",
  username: "bob",
  displayName: "Bob",
  isAdmin: false,
};
const value = "hd_peer_test-token-not-real";

const thread = (
  id: string,
  title: string,
  members = [alice],
  createdAt = "2026-12-01T10:00:00Z",
): Thread =>
  ({
    id,
    title,
    repo: "alice-kim/notes",
    members,
    deletedAt: null,
    createdAt,
  }) as Thread;
const threads = [
  thread("thread-1", "Orchestrator", [alice, bob], "2026-12-02T10:00:00Z"),
  thread("thread-2", "Smoke test", [alice], "2026-12-03T10:00:00Z"),
  { ...thread("thread-3", "Deleted one"), deletedAt: "2026-12-20T10:00:00Z" },
];

const deploy: PeerView = {
  id: "peer-1",
  name: "chocolate-deploy",
  description: "The deploy agent.",
  mode: "reply-only",
  allowedSenderUserIds: ["user-alice"],
  threadIds: ["thread-1"],
  createdAt: "2026-12-01T10:00:00Z",
  token: {
    expiresAt: "2026-12-31T10:00:00Z",
    lastUsedAt: "2026-12-23T10:00:00Z",
    expired: false,
  },
};
const listOf = (...peers: PeerView[]) => ({ status: 200, body: { peers } });
const tokenAnswer = {
  status: 201,
  body: {
    value,
    token: {
      expiresAt: "2027-01-23T10:00:00Z",
      lastUsedAt: null,
      expired: false,
    },
  },
};

let net: FakeFetch;
let prompts = 0;
/** The number of requests that went out before each reauth prompt. */
let sentAtPrompt: number[] = [];
beforeEach(() => {
  net = resetNetwork();
  api.forgetSession();
  forgetPeerNames();
  prompts = 0;
  sentAtPrompt = [];
  // As the reauth dialog does: the server gives a new `reauthUntil`.
  api.onReauthRequired = async () => {
    prompts++;
    sentAtPrompt.push(changesSent());
    await reauthenticated();
    return true;
  };
});

/** The requests that change something, not counting the reauth. */
const changesSent = () =>
  net.calls.filter(
    (c) => c.method !== "GET" && !c.path.endsWith("/api/auth/reauth"),
  ).length;

/** Makes the client's recent authentication fresh, so no prompt comes. */
async function reauthenticated() {
  net.answer("POST /api/auth/reauth", {
    status: 200,
    body: { reauthUntil: new Date(Date.now() + 600_000).toISOString() },
  });
  await api.post("/api/auth/reauth", { password: "not-a-real-password" });
}

async function openPage(...peers: PeerView[]) {
  net.answer("GET /api/peers", listOf(...peers));
  const page = await render(<PeersPage me={alice} threads={threads} />);
  await settle();
  return page;
}

const card = (page: Element, name: string) => {
  const found = page.querySelector(`li[aria-label="Peer ${name}"]`);
  if (!found) throw new Error(`no peer card ${name}`);
  return found;
};
const newPanel = (page: Element) => {
  const found = [...page.querySelectorAll("section")].find(
    (s) => s.querySelector("h2")?.textContent === "New peer",
  );
  if (!found) throw new Error("no New peer panel");
  return found;
};
const field = <T extends Element>(scope: Element, label: string) => {
  const found = [...scope.querySelectorAll("label")].find(
    (l) => l.querySelector(".field-label")?.textContent === label,
  );
  const control = found?.querySelector<T & Element>("input, select");
  if (!control) throw new Error(`no field ${label}`);
  return control as T;
};
/** The thread search field of a peer form (#884). */
const threadSearch = (scope: Element) => {
  const found = scope.querySelector<HTMLInputElement>(
    'input[role="combobox"][aria-label="Search threads to link"]',
  );
  if (!found) throw new Error("no thread search");
  return found;
};
/** The texts of the thread options that show now. */
const threadOptions = (scope: Element) =>
  [...scope.querySelectorAll('[role="option"]')].map((o) => o.textContent);
/** The texts of the chosen threads, without their Remove buttons. */
const linked = (scope: Element) =>
  [...scope.querySelectorAll(".picker-chosen li")].map(
    (li) => li.querySelector(".grow")?.textContent,
  );
/** Types `text` in the thread search and clicks the first option. */
async function link(scope: Element, text: string) {
  await step(() => {
    threadSearch(scope).focus();
    typeInto(threadSearch(scope), text);
  });
  const option = scope.querySelector<HTMLElement>('[role="option"]');
  if (!option) throw new Error(`no option for ${text}`);
  await step(() => option.click());
}

/** The checkbox or radio whose label holds `text`. */
const check = (scope: Element, text: string) => {
  const found = [...scope.querySelectorAll("label.check")].find((l) =>
    l.textContent?.includes(text),
  );
  const input = found?.querySelector("input");
  if (!input) throw new Error(`no check ${text}`);
  return input;
};
const choose = (select: HTMLSelectElement, choice: string) => {
  select.value = choice;
  select.dispatchEvent(new Event("change", { bubbles: true }));
};
const tokenShown = (scope: Element) =>
  scope.querySelector<HTMLInputElement>('input[aria-label="New peer token"]')
    ?.value;
const OPEN_WARNING = "the threads of every allowed sender can push text";

describe("Peers page (#709)", () => {
  test("with no peers, it says so, and a new peer starts in mode Off", async () => {
    const page = await openPage();
    expect(page.textContent).toContain("No peers yet.");
    const form = newPanel(page);
    expect(check(form, "Off").checked).toBe(true);
    expect(check(form, "Reply only").checked).toBe(false);
    expect(form.textContent).not.toContain(OPEN_WARNING);
    // A deleted thread is not a choice for a link. The newest is first.
    expect(form.textContent).toContain("No linked threads.");
    await step(() => threadSearch(form).focus());
    expect(threadOptions(form)).toEqual([
      "Smoke test alice-kim/notes",
      "Orchestrator alice-kim/notes",
    ]);
    // The owner is an allowed sender by default, and Bob is a choice.
    expect(check(form, "Alice (you)").checked).toBe(true);
    expect(check(form, "Bob (bob)").checked).toBe(false);
  });

  test("a create asks for reauth before it sends, then shows the token one time", async () => {
    const page = await openPage();
    const form = newPanel(page);
    await step(() => {
      typeInto(field(form, "Name"), "chocolate-deploy");
      typeInto(field(form, "Description"), "  The deploy agent.  ");
      check(form, "Reply only").click();
      choose(field(form, "Token expires after"), "7");
    });
    await link(form, "orch");
    net.answer("POST /api/peers", { status: 201, body: { peer: deploy } });
    net.answer("POST /api/peers/peer-1/token", tokenAnswer);
    net.answer("GET /api/peers", listOf({ ...deploy, token: null }));
    net.answer("GET /api/peers", listOf(deploy));
    await step(() => button(form, "Create peer").click());
    await settle();

    // One prompt, before any change went out; the token call reuses it.
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(net.sent("POST /api/peers").map((c) => c.body)).toEqual([
      {
        name: "chocolate-deploy",
        description: "The deploy agent.",
        mode: "reply-only",
        allowedSenderUserIds: ["user-alice"],
        threadIds: ["thread-1"],
      },
    ]);
    expect(net.sent("POST /api/peers/peer-1/token").map((c) => c.body)).toEqual(
      [{ expiresInDays: 7 }],
    );
    expect(tokenShown(newPanel(page))).toBe(value);
    expect(newPanel(page).textContent).toContain(
      "The page cannot show it again.",
    );
    expect(field<HTMLInputElement>(form, "Name").value).toBe("");
    expect(card(page, "chocolate-deploy").textContent).toContain("Reply only");

    await step(() => button(newPanel(page), "Done").click());
    expect(tokenShown(page)).toBeUndefined();
    expect(page.textContent).not.toContain(value);
  });

  test("Enter in the thread search links the active thread, and Create sends it (#884)", async () => {
    await reauthenticated();
    const page = await openPage();
    const form = newPanel(page);
    await step(() => typeInto(field(form, "Name"), "notes-helper"));
    await step(() => {
      threadSearch(form).focus();
      typeInto(threadSearch(form), "notes");
    });
    // Both threads match the repo; the newest is first, so Down picks the older.
    await step(() =>
      threadSearch(form).dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      ),
    );
    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    await step(() => threadSearch(form).dispatchEvent(enter));
    // Enter added the thread, and the field took the default, so a browser
    // does not submit the form.
    expect(enter.defaultPrevented).toBe(true);
    expect(changesSent()).toBe(0);
    expect(linked(form)).toEqual(["Orchestrator alice-kim/notes"]);
    expect(threadSearch(form).value).toBe("");
    expect(threadOptions(form)).toEqual(["Smoke test alice-kim/notes"]);
    net.answer("POST /api/peers", { status: 201, body: { peer: deploy } });
    net.answer("POST /api/peers/peer-1/token", tokenAnswer);
    net.answer("GET /api/peers", listOf(deploy));
    net.answer("GET /api/peers", listOf(deploy));
    await step(() => button(form, "Create peer").click());
    await settle();
    expect(
      net
        .sent("POST /api/peers")
        .map((c) => (c.body as { threadIds: string[] }).threadIds),
    ).toEqual([["thread-1"]]);
  });

  test("the thread search matches a thread ID (#884)", async () => {
    const form = newPanel(await openPage());
    await step(() => {
      threadSearch(form).focus();
      typeInto(threadSearch(form), "THREAD-2");
    });
    expect(threadOptions(form)).toEqual(["Smoke test alice-kim/notes"]);
    await step(() => typeInto(threadSearch(form), "thread-3"));
    // thread-3 is deleted, so it is not a choice.
    expect(threadOptions(form)).toEqual([]);
  });

  test("a thread shows its project name, and the search matches it (#1077)", async () => {
    net.answer("GET /api/peers", listOf());
    const page = await render(
      <PeersPage
        me={alice}
        threads={[
          ...threads,
          {
            ...thread("thread-4", "Scratch", [alice], "2026-12-04T10:00:00Z"),
            repo: null,
            projectName: "Scratch notes",
          },
        ]}
      />,
    );
    await settle();
    const form = newPanel(page);
    await step(() => {
      threadSearch(form).focus();
      typeInto(threadSearch(form), "scratch notes");
    });
    expect(threadOptions(form)).toEqual(["Scratch Scratch notes"]);
  });

  test("with no threads, the form shows one empty state (#884)", async () => {
    net.answer("GET /api/peers", listOf());
    const page = await render(<PeersPage me={alice} threads={[]} />);
    await settle();
    const form = newPanel(page);
    expect(form.textContent).toContain("You have no threads.");
    expect(form.textContent).not.toContain("No linked threads.");
  });

  test("a cancelled reauth sends nothing", async () => {
    const page = await openPage();
    api.onReauthRequired = async () => false;
    const form = newPanel(page);
    await step(() => typeInto(field(form, "Name"), "notes-helper"));
    await step(() => button(form, "Create peer").click());
    await settle();
    expect(changesSent()).toBe(0);
    expect(form.textContent).toContain(
      "You must confirm your identity to do this.",
    );
  });

  test("a second peer with one name gets its own message", async () => {
    await reauthenticated();
    const page = await openPage(deploy);
    const form = newPanel(page);
    net.answer("POST /api/peers", {
      status: 409,
      body: { error: { code: "conflict", message: "A peer has that name." } },
    });
    await step(() => typeInto(field(form, "Name"), "chocolate-deploy"));
    await step(() => button(form, "Create peer").click());
    await settle();
    expect(form.textContent).toContain(
      "You already have a peer with that name.",
    );
    expect(net.sent("POST /api/peers/peer-1/token")).toHaveLength(0);
  });

  test("a rotate asks for reauth, then shows the new token one time", async () => {
    const page = await openPage(deploy);
    const peer = card(page, "chocolate-deploy");
    expect(() => button(peer, "New token")).toThrow();
    net.answer("POST /api/peers/peer-1/token", tokenAnswer);
    net.answer("GET /api/peers", listOf(deploy));
    await step(() =>
      choose(peer.querySelector("select") as HTMLSelectElement, "90"),
    );
    await step(() => button(peer, "Rotate token").click());
    await settle();
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(net.sent("POST /api/peers/peer-1/token").map((c) => c.body)).toEqual(
      [{ expiresInDays: 90 }],
    );
    expect(tokenShown(card(page, "chocolate-deploy"))).toBe(value);
    await step(() => button(card(page, "chocolate-deploy"), "Done").click());
    expect(tokenShown(page)).toBeUndefined();
    expect(page.textContent).not.toContain(value);
  });

  test("a peer with no token or an expired token offers New token", async () => {
    const page = await openPage(
      { ...deploy, token: null },
      {
        ...deploy,
        id: "peer-2",
        name: "old",
        token: {
          expiresAt: "2026-12-20T10:00:00Z",
          lastUsedAt: null,
          expired: true,
        },
      },
    );
    const none = card(page, "chocolate-deploy");
    expect(none.textContent).toContain("No token");
    expect(button(none, "New token")).toBeDefined();
    const old = card(page, "old");
    expect(old.textContent).toContain("Token expired");
    expect(button(old, "New token")).toBeDefined();
  });

  test("each mode shows its name, and only open mode shows the warning", async () => {
    const page = await openPage(
      { ...deploy, id: "p-off", name: "off-peer", mode: "off" },
      { ...deploy, id: "p-reply", name: "reply-peer", mode: "reply-only" },
      { ...deploy, id: "p-open", name: "open-peer", mode: "open" },
    );
    expect(card(page, "off-peer").querySelector(".badge")?.textContent).toBe(
      "Off",
    );
    expect(card(page, "reply-peer").querySelector(".badge")?.textContent).toBe(
      "Reply only",
    );
    expect(card(page, "open-peer").querySelector(".badge")?.textContent).toBe(
      "Open",
    );
    expect(card(page, "off-peer").textContent).not.toContain(OPEN_WARNING);
    expect(card(page, "reply-peer").textContent).not.toContain(OPEN_WARNING);
    expect(card(page, "open-peer").textContent).toContain(OPEN_WARNING);
  });

  test("a mode change shows the open warning, asks for reauth, and sends only the mode", async () => {
    const page = await openPage(deploy);
    await step(() => button(card(page, "chocolate-deploy"), "Edit").click());
    const peer = card(page, "chocolate-deploy");
    expect(peer.textContent).not.toContain(OPEN_WARNING);
    await step(() => check(peer, "Open").click());
    expect(peer.textContent).toContain(OPEN_WARNING);
    net.answer("PATCH /api/peers/peer-1", {
      status: 200,
      body: { peer: { ...deploy, mode: "open" } },
    });
    net.answer("GET /api/peers", listOf({ ...deploy, mode: "open" }));
    await step(() => button(peer, "Save").click());
    await settle();
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(net.sent("PATCH /api/peers/peer-1").map((c) => c.body)).toEqual([
      { mode: "open" },
    ]);
    expect(
      card(page, "chocolate-deploy").querySelector(".badge")?.textContent,
    ).toBe("Open");
  });

  test("Edit drops linked threads that are not choices, and says so", async () => {
    await reauthenticated();
    // thread-3 is deleted, and the owner left thread-gone.
    const stale = {
      ...deploy,
      threadIds: ["thread-1", "thread-3", "thread-gone"],
    };
    const page = await openPage(stale);
    const notice =
      "2 linked threads are no longer available and will be removed when you save.";
    expect(card(page, "chocolate-deploy").textContent).not.toContain(notice);
    await step(() => button(card(page, "chocolate-deploy"), "Edit").click());
    const peer = card(page, "chocolate-deploy");
    expect(peer.textContent).toContain(notice);
    expect(peer.querySelector("form")?.textContent).not.toContain(
      "Deleted one",
    );
    expect(linked(peer)).toEqual(["Orchestrator alice-kim/notes"]);
    await step(() =>
      typeInto(field(peer, "Description"), "The deploy agent on chocolate."),
    );
    net.answer("PATCH /api/peers/peer-1", {
      status: 200,
      body: {
        peer: { ...deploy, description: "The deploy agent on chocolate." },
      },
    });
    net.answer("GET /api/peers", listOf(deploy));
    await step(() => button(peer, "Save").click());
    await settle();
    expect(net.sent("PATCH /api/peers/peer-1").map((c) => c.body)).toEqual([
      {
        description: "The deploy agent on chocolate.",
        threadIds: ["thread-1"],
      },
    ]);
  });

  test("Edit says when 1 linked thread is no longer available", async () => {
    const page = await openPage({
      ...deploy,
      threadIds: ["thread-1", "thread-3"],
    });
    await step(() => button(card(page, "chocolate-deploy"), "Edit").click());
    expect(card(page, "chocolate-deploy").textContent).toContain(
      "1 linked thread is no longer available and will be removed when you save.",
    );
  });

  test("with no thread list, Edit keeps the linked threads and shows no notice", async () => {
    await reauthenticated();
    net.answer("GET /api/peers", listOf(deploy));
    const page = await render(<PeersPage me={alice} threads={undefined} />);
    await settle();
    await step(() => button(card(page, "chocolate-deploy"), "Edit").click());
    const peer = card(page, "chocolate-deploy");
    expect(peer.textContent).not.toContain("no longer available");
    expect(peer.textContent).toContain("You have no threads.");
    expect(linked(peer)).toEqual(["A thread you cannot see"]);
    // The Remove button of a thread that the reader cannot see is named by its ID.
    expect(
      peer.querySelector('button[aria-label="Remove thread-1"]')?.textContent,
    ).toBe("Remove");
    await step(() => typeInto(field(peer, "Description"), "The deploy agent."));
    await step(() => check(peer, "Open").click());
    net.answer("PATCH /api/peers/peer-1", {
      status: 200,
      body: { peer: { ...deploy, mode: "open" } },
    });
    net.answer("GET /api/peers", listOf({ ...deploy, mode: "open" }));
    await step(() => button(peer, "Save").click());
    await settle();
    // The links do not change, so the body has no threadIds.
    expect(net.sent("PATCH /api/peers/peer-1").map((c) => c.body)).toEqual([
      { mode: "open" },
    ]);
  });

  test("the owner edits the linked threads and the allowed senders", async () => {
    await reauthenticated();
    const page = await openPage(deploy);
    expect(card(page, "chocolate-deploy").textContent).toContain(
      "Linked threads: Orchestrator",
    );
    expect(card(page, "chocolate-deploy").textContent).toContain(
      "Allowed senders: you",
    );
    await step(() => button(card(page, "chocolate-deploy"), "Edit").click());
    const peer = card(page, "chocolate-deploy");
    await step(() => button(peer, "Remove").click());
    expect(linked(peer)).toEqual([]);
    expect(peer.textContent).toContain("No linked threads.");
    await link(peer, "smoke");
    expect(linked(peer)).toEqual(["Smoke test alice-kim/notes"]);
    await step(() => check(peer, "Bob (bob)").click());
    const next = {
      ...deploy,
      threadIds: ["thread-2"],
      allowedSenderUserIds: ["user-alice", "user-bob"],
    };
    net.answer("PATCH /api/peers/peer-1", {
      status: 200,
      body: { peer: next },
    });
    net.answer("GET /api/peers", listOf(next));
    await step(() => button(peer, "Save").click());
    await settle();
    expect(net.sent("PATCH /api/peers/peer-1").map((c) => c.body)).toEqual([
      {
        threadIds: ["thread-2"],
        allowedSenderUserIds: ["user-alice", "user-bob"],
      },
    ]);
    const after = card(page, "chocolate-deploy").textContent;
    expect(after).toContain("Linked threads: Smoke test");
    expect(after).toContain("Allowed senders: you, Bob (bob)");
  });

  test("a save with no change sends nothing", async () => {
    const page = await openPage(deploy);
    await step(() => button(card(page, "chocolate-deploy"), "Edit").click());
    await step(() => button(card(page, "chocolate-deploy"), "Save").click());
    await settle();
    expect(changesSent()).toBe(0);
    expect(prompts).toBe(0);
    expect(button(card(page, "chocolate-deploy"), "Edit")).toBeDefined();
  });

  test("a delete asks for confirmation and reauth, then removes the card", async () => {
    const page = await openPage(deploy);
    const questions: string[] = [];
    let answer = false;
    const realConfirm = globalThis.confirm;
    globalThis.confirm = (question?: string) => {
      questions.push(String(question));
      return answer;
    };
    try {
      await step(() =>
        button(card(page, "chocolate-deploy"), "Delete").click(),
      );
      await settle();
      expect(questions[0]).toContain('"chocolate-deploy"');
      expect(net.sent("DELETE /api/peers/peer-1")).toHaveLength(0);
      expect(prompts).toBe(0);

      answer = true;
      net.answer("DELETE /api/peers/peer-1", { status: 204 });
      net.answer("GET /api/peers", listOf());
      await step(() =>
        button(card(page, "chocolate-deploy"), "Delete").click(),
      );
      await settle();
    } finally {
      globalThis.confirm = realConfirm;
    }
    expect(prompts).toBe(1);
    expect(sentAtPrompt).toEqual([0]);
    expect(net.sent("DELETE /api/peers/peer-1")).toHaveLength(1);
    expect(page.textContent).toContain("No peers yet.");
  });

  test("a change drops the stored peer names, so a mark reads the new name", async () => {
    await reauthenticated();
    net.answer("GET /api/peers", listOf(deploy));
    expect((await loadPeerNames()).get("peer-1")).toBe("chocolate-deploy");
    const page = await openPage(deploy);
    const renamed = { ...deploy, name: "deploy-agent" };
    await step(() => button(card(page, "chocolate-deploy"), "Edit").click());
    await step(() =>
      typeInto(field(card(page, "chocolate-deploy"), "Name"), "deploy-agent"),
    );
    net.answer("PATCH /api/peers/peer-1", {
      status: 200,
      body: { peer: renamed },
    });
    net.answer("GET /api/peers", listOf(renamed));
    await step(() => button(card(page, "chocolate-deploy"), "Save").click());
    await settle();
    net.answer("GET /api/peers", listOf(renamed));
    expect((await loadPeerNames()).get("peer-1")).toBe("deploy-agent");
  });

  test("the message log shows states, directions, and threads, and no text", async () => {
    const message = (
      id: string,
      rest: Partial<PeerMessageView>,
    ): PeerMessageView => ({
      id,
      peerId: "peer-1",
      direction: "to-peer",
      threadId: "thread-1",
      turnId: null,
      inReplyTo: null,
      hopCount: 1,
      state: "queued",
      createdAt: "2026-12-23T10:00:00Z",
      expiresAt: "2026-12-24T10:00:00Z",
      ...rest,
    });
    const page = await openPage(deploy);
    net.answer("GET /api/peers/peer-1/messages", {
      status: 200,
      body: {
        messages: [
          message("m-3", { state: "delivered", inReplyTo: "m-2", hopCount: 2 }),
          message("m-2", {
            direction: "from-peer",
            threadId: "thread-2",
            state: "acked",
          }),
          message("m-1", { threadId: "thread-9", state: "expired" }),
        ],
      },
    });
    await step(() =>
      button(card(page, "chocolate-deploy"), "Messages").click(),
    );
    await settle();
    const rows = [
      ...card(page, "chocolate-deploy").querySelectorAll("tbody tr"),
    ];
    const cells = rows.map((row) =>
      [...row.querySelectorAll("td")].slice(1).map((td) => td.textContent),
    );
    expect(cells).toEqual([
      ["To the peer (a reply)", "Orchestrator", "2", "delivered"],
      ["From the peer", "Smoke test", "1", "acked"],
      ["To the peer", "A thread you cannot see", "1", "expired"],
    ]);
    expect(
      card(page, "chocolate-deploy").querySelector(
        'a[href="/threads/thread-2"]',
      ),
    ).not.toBeNull();
  });

  test("an empty message log says so", async () => {
    const page = await openPage(deploy);
    net.answer("GET /api/peers/peer-1/messages", {
      status: 200,
      body: { messages: [] },
    });
    await step(() =>
      button(card(page, "chocolate-deploy"), "Messages").click(),
    );
    await settle();
    expect(card(page, "chocolate-deploy").textContent).toContain(
      "No messages yet.",
    );
  });
});
