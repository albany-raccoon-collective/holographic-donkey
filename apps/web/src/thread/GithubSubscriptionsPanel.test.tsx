import { beforeEach, describe, expect, test } from "bun:test";
import type { GithubSubscription, User } from "../api.ts";
import {
  button,
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
} from "../test-dom.tsx";
import { formatTime } from "../ui.tsx";
import { GithubSubscriptionsPanel } from "./GithubSubscriptionsPanel.tsx";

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
const base = "/api/threads/thread-1/github-subscriptions";
const HTML = '<img src="x" onerror="alert(1)"><b>main</b>';

const subscription = (
  id: string,
  change: Partial<GithubSubscription> = {},
): GithubSubscription => ({
  id,
  threadId: "thread-1",
  subscriberUserId: alice.id,
  repo: "alice-kim/notes",
  kinds: ["pr.review", "ci.completed"],
  filter: { type: "repo" },
  includeOutsideAuthors: false,
  createdAt: "2026-12-20T00:00:00Z",
  expiresAt: "2026-12-27T00:00:00Z",
  endedAt: null,
  endReason: null,
  ...change,
});

let net: FakeFetch;
beforeEach(() => {
  net = resetNetwork();
});

async function openPanel(first: GithubSubscription[]) {
  net.answer(`GET ${base}`, { status: 200, body: { subscriptions: first } });
  const page = await render(
    <GithubSubscriptionsPanel
      threadId="thread-1"
      members={[alice, bob]}
      me={alice}
    />,
  );
  await settle();
  return page;
}

function row(page: Element, id: string): Element {
  const found = page.querySelector(`li[data-subscription-id="${id}"]`);
  if (!found) throw new Error(`no row for ${id}`);
  return found;
}

describe("GitHub subscriptions panel", () => {
  test("lists the kinds, the filter, the subscriber, and the end of each", async () => {
    const page = await openPanel([
      subscription("sub-1"),
      subscription("sub-2", {
        subscriberUserId: bob.id,
        kinds: ["issue.comment"],
        filter: { type: "number", number: 42 },
        includeOutsideAuthors: true,
      }),
      subscription("sub-3", {
        subscriberUserId: "user-gone",
        kinds: ["pr.merged"],
        filter: { type: "branch", branch: HTML },
      }),
    ]);
    expect(page.textContent).toContain("GitHub subscriptions (3)");
    expect(page.textContent).not.toContain("no GitHub subscriptions");
    const end = formatTime("2026-12-27T00:00:00Z");
    expect(row(page, "sub-1").textContent).toBe(
      `PR review, CI resultAll of the repoSubscribed by you · ends on ${end}Remove`,
    );
    expect(row(page, "sub-2").textContent).toBe(
      `Issue or PR commentIssue or PR #42 · also from outside authorsSubscribed by Bob · ends on ${end}Remove`,
    );
    // A branch shows as text, and a user who left is "a former member".
    expect(
      row(page, "sub-3").querySelector(".subscription-filter")?.textContent,
    ).toBe(`Branch ${HTML}`);
    expect(row(page, "sub-3").textContent).toContain(
      "Subscribed by a former member",
    );
    expect(page.querySelector("img, b")).toBeNull();
  });

  test("shows the empty state", async () => {
    const page = await openPanel([]);
    expect(page.textContent).toContain("GitHub subscriptions (0)");
    expect(page.textContent).toContain(
      "This thread has no GitHub subscriptions.",
    );
    expect(page.querySelectorAll("li")).toHaveLength(0);
  });

  test("removes a subscription and loads the list again", async () => {
    const page = await openPanel([
      subscription("sub-1"),
      subscription("sub-2"),
    ]);
    net.answer(`DELETE ${base}/sub-2`, {
      status: 200,
      body: {
        subscription: subscription("sub-2", {
          endedAt: "2026-12-21T00:00:00Z",
          endReason: "unsubscribed",
        }),
      },
    });
    net.answer(`GET ${base}`, {
      status: 200,
      body: { subscriptions: [subscription("sub-1")] },
    });
    await step(() => button(row(page, "sub-2"), "Remove").click());
    await settle();
    expect(net.sent(`DELETE ${base}/sub-2`)).toHaveLength(1);
    expect(net.sent(`GET ${base}`)).toHaveLength(2);
    expect(page.querySelectorAll("li")).toHaveLength(1);
    expect(page.textContent).toContain("GitHub subscriptions (1)");
    expect(page.querySelector("[role=alert]")).toBeNull();
  });

  test("shows the error of a failed removal and loads the list again", async () => {
    const page = await openPanel([
      subscription("sub-1"),
      subscription("sub-2"),
    ]);
    net.answer(`DELETE ${base}/sub-2`, {
      status: 404,
      body: { error: { code: "not-found", message: "Not found." } },
    });
    // Another member already removed it.
    net.answer(`GET ${base}`, {
      status: 200,
      body: { subscriptions: [subscription("sub-1")] },
    });
    await step(() => button(row(page, "sub-2"), "Remove").click());
    await settle();
    expect(page.querySelector("[role=alert]")?.textContent).toBeTruthy();
    expect(net.sent(`GET ${base}`)).toHaveLength(2);
    expect(page.querySelectorAll("li")).toHaveLength(1);
    expect(button(row(page, "sub-1"), "Remove").disabled).toBe(false);
  });

  test("keeps a row that is still active after a failed removal", async () => {
    const page = await openPanel([
      subscription("sub-1"),
      subscription("sub-2"),
    ]);
    net.answer(`DELETE ${base}/sub-2`, {
      status: 500,
      body: { error: { code: "internal", message: "Server error." } },
    });
    // The removal failed, so the reload still has sub-2.
    net.answer(`GET ${base}`, {
      status: 200,
      body: { subscriptions: [subscription("sub-1"), subscription("sub-2")] },
    });
    await step(() => button(row(page, "sub-2"), "Remove").click());
    await settle();
    expect(net.sent(`DELETE ${base}/sub-2`)).toHaveLength(1);
    expect(net.sent(`GET ${base}`)).toHaveLength(2);
    expect(page.querySelector("[role=alert]")?.textContent).toBeTruthy();
    expect(page.textContent).toContain("GitHub subscriptions (2)");
    expect(button(row(page, "sub-2"), "Remove").disabled).toBe(false);
  });

  test("loads the list again when a person opens the panel", async () => {
    const page = await openPanel([]);
    net.answer(`GET ${base}`, {
      status: 200,
      body: { subscriptions: [subscription("sub-1")] },
    });
    const details = page.querySelector("details");
    if (!details) throw new Error("no panel");
    await step(() => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    await settle();
    expect(net.sent(`GET ${base}`)).toHaveLength(2);
    expect(page.textContent).toContain("GitHub subscriptions (1)");
  });

  test("shows an alert when the list does not load", async () => {
    net.answer(`GET ${base}`, {
      status: 500,
      body: { error: { code: "internal", message: "Server error." } },
    });
    const page = await render(
      <GithubSubscriptionsPanel
        threadId="thread-1"
        members={[alice]}
        me={alice}
      />,
    );
    await settle();
    expect(page.querySelector("[role=alert]")?.textContent).toBeTruthy();
    expect(page.textContent).toContain("GitHub subscriptions (…)");
    expect(page.textContent).not.toContain("no GitHub subscriptions");
  });
});
