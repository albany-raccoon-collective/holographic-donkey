import { beforeEach, describe, expect, test } from "bun:test";
import { type ApiTurn, api, type Thread, type User } from "../api.ts";
import { ThreadView } from "../pages/threads.tsx";
import {
  button,
  type FakeFetch,
  FakeSocket,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
  typeInto,
} from "../test-dom.tsx";
import { aliceUser, bobUser, threadFixture } from "../test-fixtures.ts";
import { PUBLIC_READ_WARNING, PUBLIC_WRITE_WARNING } from "./Visibility.tsx";

setupDom();

let net: FakeFetch;
let reauths = 0;
beforeEach(() => {
  net = resetNetwork();
  reauths = 0;
  api.onReauthRequired = async () => {
    reauths++;
    return true;
  };
});

async function openThread(
  t: Thread,
  me: User = aliceUser,
  onChanged?: () => void,
  turns: ApiTurn[] = [],
) {
  net.answer(`GET /api/threads/${t.id}/portals`, {
    status: 200,
    body: { portals: [] },
  });
  net.answer(`GET /api/threads/${t.id}/github-subscriptions`, {
    status: 200,
    body: { subscriptions: [] },
  });
  const page = await render(
    <ThreadView
      thread={t}
      initialTurns={turns}
      me={me}
      onSessionEnded={() => {}}
      onChanged={onChanged}
    />,
  );
  const socket = FakeSocket.all.at(-1);
  if (!socket) throw new Error("no socket");
  await step(() => socket.open());
  await settle();
  return { page, socket };
}

const buttons = (page: Element) =>
  [...page.querySelectorAll("button")].map((b) => b.textContent);
const menu = (page: Element) =>
  page.querySelector<HTMLSelectElement>("[aria-label='Thread visibility']");
async function choose(select: HTMLSelectElement, value: string) {
  await step(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const notes = (page: Element) =>
  [...page.querySelectorAll(".visibility-warning p")].map((p) => p.textContent);
const mark = (page: Element) =>
  page.querySelector(".thread-head .badge.public")?.textContent ?? null;

/** A turn of Bob on thread-1. */
const bobTurn = (id: string, status: ApiTurn["status"]): ApiTurn => ({
  id,
  threadId: "thread-1",
  senderUserId: bobUser.id,
  text: `Turn ${id}`,
  source: "person",
  hopCount: 0,
  model: null,
  effort: null,
  status,
  reason: null,
  waiting: null,
  createdAt: "2026-12-10T00:00:00Z",
  startedAt: status === "running" ? "2026-12-10T00:00:01Z" : null,
  endedAt: null,
  usage: {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  },
});
/** A running turn, and a queued turn behind it that "Send now" can send. */
const runningAndQueued = () => [
  bobTurn("turn-run", "running"),
  bobTurn("turn-next", "queued"),
];

/** Bob's thread, which Alice reads as a user who is not a member. */
const bobsThread = (visibility: Thread["visibility"]) =>
  threadFixture({
    creatorUserId: bobUser.id,
    members: [bobUser],
    visibility,
    member: false,
  });

describe("thread visibility control (#718)", () => {
  test("the creator sees the three levels, and each public level shows its warnings before Save", async () => {
    const { page } = await openThread(threadFixture());
    const select = menu(page);
    if (!select) throw new Error("no visibility menu");
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "Private",
      "Public (read)",
      "Public (read and write)",
    ]);
    expect(notes(page)).toEqual([]);
    expect(button(page, "Save").disabled).toBe(true);
    await choose(select, "public-read");
    expect(notes(page)).toEqual([PUBLIC_READ_WARNING]);
    await choose(select, "public-read-write");
    expect(notes(page)).toEqual([PUBLIC_READ_WARNING, PUBLIC_WRITE_WARNING]);
    expect(PUBLIC_WRITE_WARNING).toBe(
      "All users can send to this thread and use its husk, which holds your secrets and the project's secrets. Their turns act on GitHub as themselves.",
    );
    expect(PUBLIC_READ_WARNING).toBe(
      "All users of this HD can read this thread's history, including tool output.",
    );
    await choose(select, "private");
    expect(notes(page)).toEqual([]);
    // Nothing is sent until Save.
    expect(net.sent("PATCH /api/threads/thread-1/visibility")).toHaveLength(0);
  });

  test("Save asks for reauthentication, sends the level, and shows the new mark", async () => {
    const { page } = await openThread(threadFixture());
    const select = menu(page);
    if (!select) throw new Error("no visibility menu");
    await choose(select, "public-read-write");
    net.answer("PATCH /api/threads/thread-1/visibility", {
      status: 200,
      body: { thread: threadFixture({ visibility: "public-read-write" }) },
    });
    await step(() => button(page, "Save").click());
    await settle();
    expect(reauths).toBe(1);
    expect(net.sent("PATCH /api/threads/thread-1/visibility")).toEqual([
      {
        method: "PATCH",
        path: "/api/threads/thread-1/visibility",
        body: { visibility: "public-read-write" },
      },
    ]);
    expect(mark(page)).toBe("Public (write)");
    expect(page.querySelector(".visibility summary")?.textContent).toContain(
      "Visibility: Public (read and write)",
    );
  });

  test("a refused reauthentication sends nothing", async () => {
    api.onReauthRequired = async () => false;
    const { page } = await openThread(threadFixture());
    const select = menu(page);
    if (!select) throw new Error("no visibility menu");
    await choose(select, "public-read");
    await step(() => button(page, "Save").click());
    await settle();
    expect(net.sent("PATCH /api/threads/thread-1/visibility")).toHaveLength(0);
    expect(page.querySelector("[role=alert]")).not.toBeNull();
    expect(mark(page)).toBeNull();
  });

  test("only the creator gets the control; another member sees the level and its warnings", async () => {
    const { page } = await openThread(
      threadFixture({
        visibility: "public-read",
        members: [aliceUser, bobUser],
      }),
      bobUser,
    );
    expect(menu(page)).toBeNull();
    expect(page.textContent).toContain(
      "Only the creator of this thread can change its visibility.",
    );
    expect(notes(page)).toEqual([PUBLIC_READ_WARNING]);
  });

  test("a subthread and a deleted thread get no control", async () => {
    const sub = await openThread(
      threadFixture({
        kind: "subthread",
        huskThreadId: "thread-0",
        parentThreadId: "thread-0",
      }),
    );
    expect(menu(sub.page)).toBeNull();
    expect(sub.page.textContent).toContain(
      "A subthread takes the visibility of the thread that owns its husk.",
    );
    const gone = await openThread(
      threadFixture({ deletedAt: "2026-12-11T00:00:00Z" }),
    );
    expect(menu(gone.page)).toBeNull();
  });
});

describe("public marks (#718)", () => {
  test("the thread page marks each public level, and a private thread has no mark", async () => {
    for (const [visibility, expected] of [
      ["private", null],
      ["public-read", "Public"],
      ["public-read-write", "Public (write)"],
    ] as const) {
      const { page } = await openThread(threadFixture({ visibility }));
      expect(mark(page)).toBe(expected);
    }
  });
});

describe("a user who is not a member (#718)", () => {
  test("reads a public-read thread with no composer, husk actions, terminal, or portals", async () => {
    // A queued turn waits behind a running turn, so a member gets "Send now"
    // and "Cancel" on it.
    const { page } = await openThread(
      {
        ...bobsThread("public-read"),
        activeTurnId: "turn-run",
        turnQueued: true,
      },
      aliceUser,
      undefined,
      runningAndQueued(),
    );
    expect(page.textContent).toContain("Turn turn-next");
    expect(page.querySelector("[aria-label=Message]")).toBeNull();
    expect(page.querySelector("[role=tablist]")).toBeNull();
    expect(page.querySelector(".read-only-banner")?.textContent).toContain(
      "Only its members can send messages",
    );
    for (const absent of [
      "Archive",
      "Delete thread",
      "Delete husk",
      "Terminal",
      "Rename",
      "Leave",
      "Send now",
      "Cancel",
      "Cancel turn",
    ])
      expect(buttons(page)).not.toContain(absent);
    expect(
      net.calls.filter(
        (c) =>
          c.path.endsWith("/portals") ||
          c.path.endsWith("/github-subscriptions"),
      ),
    ).toHaveLength(0);
    expect(mark(page)).toBe("Public");
  });

  test("on a public-read-write thread gets Send now and Cancel on a queued turn", async () => {
    const { page } = await openThread(
      {
        ...bobsThread("public-read-write"),
        activeTurnId: "turn-run",
        turnQueued: true,
      },
      aliceUser,
      undefined,
      runningAndQueued(),
    );
    expect(page.textContent).toContain("Turn turn-next");
    expect(buttons(page)).toContain("Send now");
    expect(buttons(page)).toContain("Cancel");
    expect(buttons(page)).toContain("Cancel turn");
  });

  test("a reader of a public-read thread gets no note that a message wakes the husk", async () => {
    const paused = bobsThread("public-read");
    const { page } = await openThread({
      ...paused,
      husk: paused.husk && { ...paused.husk, state: "paused" },
    });
    expect(page.textContent).not.toContain("A message wakes it");
  });

  test("a level that the page does not know is read-only too", async () => {
    const { page } = await openThread(bobsThread("public-everything"));
    expect(page.querySelector("[aria-label=Message]")).toBeNull();
    expect(mark(page)).toBe("Public");
  });

  test("on a public-read-write thread gets the composer, and after a send is a member", async () => {
    const { page, socket } = await openThread(bobsThread("public-read-write"));
    const box = page.querySelector("textarea");
    if (!box) throw new Error("no reply box");
    expect(buttons(page)).toContain("Terminal");
    expect(buttons(page)).toContain("Archive");
    expect(page.textContent).toContain("You are not a member of this thread.");
    net.answer("POST /api/threads/thread-1/messages", {
      status: 202,
      body: {
        turn: {
          id: "turn-1",
          threadId: "thread-1",
          senderUserId: aliceUser.id,
          text: "An idea",
          source: "person",
          hopCount: 0,
          model: null,
          effort: null,
          status: "queued",
          reason: null,
          waiting: null,
          createdAt: "2026-12-10T00:00:00Z",
          startedAt: null,
          endedAt: null,
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
          },
        },
      },
    });
    await step(() => typeInto(box, "An idea"));
    await step(() => button(page, "Send").click());
    await settle();
    expect(net.sent("POST /api/threads/thread-1/messages")).toHaveLength(1);
    // The server's thread frame makes the sender a member.
    await step(() =>
      socket.send({
        type: "thread",
        thread: {
          ...bobsThread("public-read-write"),
          members: [bobUser, aliceUser],
          member: true,
        },
      }),
    );
    expect(page.textContent).not.toContain(
      "You are not a member of this thread.",
    );
    expect(page.querySelector("textarea")).not.toBeNull();
  });

  test("a change to public-read from the stream takes the composer away", async () => {
    const { page, socket } = await openThread(bobsThread("public-read-write"));
    expect(page.querySelector("textarea")).not.toBeNull();
    await step(() =>
      socket.send({ type: "thread", thread: bobsThread("public-read") }),
    );
    expect(page.querySelector("textarea")).toBeNull();
    expect(page.querySelector(".read-only-banner")).not.toBeNull();
  });

  test("a thread frame that makes the user a member, or changes the level, loads the sidebar again", async () => {
    let changed = 0;
    const { socket } = await openThread(
      bobsThread("public-read-write"),
      aliceUser,
      () => changed++,
    );
    await settle();
    const before = changed;
    await step(() =>
      socket.send({
        type: "thread",
        thread: { ...bobsThread("public-read-write"), member: true },
      }),
    );
    expect(changed).toBe(before + 1);
    await step(() =>
      socket.send({
        type: "thread",
        thread: { ...bobsThread("public-read"), member: true },
      }),
    );
    expect(changed).toBe(before + 2);
  });
});
