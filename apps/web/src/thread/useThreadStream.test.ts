import { describe, expect, test } from "bun:test";
import type { Thread, Turn } from "@holographic-donkey/protocol";
import { parseFrame } from "./useThreadStream.tsx";

const at = "2026-12-10T00:00:00.000Z";
const user = {
  id: "user-alice",
  username: "alice",
  displayName: "Alice",
  isAdmin: false,
};
const thread: Thread = {
  id: "thread-1",
  projectId: "proj-1",
  repo: "owner/repo",
  title: "Title",
  creatorUserId: user.id,
  parentThreadId: null,
  depth: 2,
  members: [user],
  husk: {
    state: "running",
    lastUsedAt: at,
    stopsAt: null,
    deletesAt: null,
    restored: null,
  },
  activeTurnId: null,
  turnQueued: true,
  archivedAt: null,
  restoreFailed: null,
  notices: [{ message: "Note", kind: null, at }],
  createdAt: at,
  updatedAt: at,
};
const turn: Turn = {
  id: "turn-1",
  threadId: thread.id,
  senderUserId: user.id,
  text: "hello",
  source: { kind: "agent", threadId: "thread-0", turnId: "turn-0" },
  hopCount: 3,
  model: null,
  effort: null,
  status: "queued",
  reason: null,
  waiting: "room",
  createdAt: at,
  startedAt: null,
  endedAt: null,
  usage: {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  },
};

const text = (value: unknown) => JSON.stringify(value);

/** A copy of `value` with `path` set to `to`, or removed if `to` is undefined. */
function changed(value: object, path: (string | number)[], to?: unknown) {
  const copy = structuredClone(value) as Record<string | number, unknown>;
  let parent = copy;
  for (const key of path.slice(0, -1)) {
    parent = parent[key] as Record<string | number, unknown>;
  }
  const last = path.at(-1) as string | number;
  if (to === undefined) delete parent[last];
  else parent[last] = to;
  return copy;
}

describe("parseFrame (#38)", () => {
  test("reads a full thread frame and a full turn frame", () => {
    expect(parseFrame(text({ type: "thread", thread }))).toEqual({
      type: "thread",
      thread,
    });
    expect(parseFrame(text({ type: "turn", turn }))).toEqual({
      type: "turn",
      turn,
    });
  });

  test("accepts fields that a newer server adds, at every level", () => {
    const newer = changed(
      changed(changed(thread, ["husk", "zone"], "a"), ["members", 0, "x"], 1),
      ["notices", 0, "y"],
      true,
    );
    expect(parseFrame(text({ type: "thread", thread: newer }))).not.toBeNull();
    const newerTurn = changed(
      changed(turn, ["source", "extra"], 1),
      ["usage", "newTokens"],
      5,
    );
    expect(
      parseFrame(text({ type: "turn", turn: newerTurn, extra: 1 })),
    ).not.toBeNull();
  });

  test("skips a thread frame without a field that the UI reads, or with a bad value", () => {
    for (const [path, to] of [
      [["depth"], undefined],
      [["depth"], "2"],
      [["turnQueued"], undefined],
      [["husk", "state"], "sleeping"],
      [["husk", "lastUsedAt"], "yesterday"],
      [["members", 0, "username"], undefined],
      [["notices", 0, "kind"], undefined],
      [["restoreFailed"], { message: "x" }],
    ] as const) {
      const bad = changed(thread, [...path], to);
      expect(parseFrame(text({ type: "thread", thread: bad }))).toBeNull();
    }
  });

  test("skips a turn frame without a field that the UI reads, or with a bad value", () => {
    for (const [path, to] of [
      [["hopCount"], undefined],
      [["waiting"], undefined],
      [["waiting"], "later"],
      [["source"], undefined],
      [["source"], "robot"],
      [["source", "turnId"], undefined],
      [["model"], "gpt"],
      [["createdAt"], undefined],
      [["usage", "inputTokens"], undefined],
    ] as const) {
      const bad = changed(turn, [...path], to);
      expect(parseFrame(text({ type: "turn", turn: bad }))).toBeNull();
    }
  });

  test("skips text that is not a frame", () => {
    expect(parseFrame("not json")).toBeNull();
    expect(parseFrame(text({ type: "other" }))).toBeNull();
    expect(parseFrame(new ArrayBuffer(1))).toBeNull();
  });
});
