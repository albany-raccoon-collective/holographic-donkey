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
  projectName: null,
  title: "Title",
  harness: "claude-code",
  creatorUserId: user.id,
  parentThreadId: null,
  depth: 2,
  kind: "thread",
  huskThreadId: null,
  members: [user],
  husk: {
    state: "running",
    lastUsedAt: at,
    stopsAt: null,
    deletesAt: null,
    restored: null,
    kind: "vm",
  },
  activeTurnId: null,
  turnQueued: true,
  archivedAt: null,
  deletedAt: null,
  visibility: "private",
  member: true,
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

  test("keeps the path of a person turn, with the token name (#939)", () => {
    for (const source of [
      { kind: "person", via: "web" },
      {
        kind: "person",
        via: "mcp",
        tokenId: "mcp-token-1",
        tokenName: "hd-orch",
      },
      "person",
    ]) {
      expect(
        parseFrame(text({ type: "turn", turn: { ...turn, source } })),
      ).toEqual({ type: "turn", turn: { ...turn, source } as Turn });
    }
  });

  test("skips a thread frame without a field that the UI reads, or with a bad value", () => {
    for (const [path, to] of [
      [["depth"], undefined],
      [["depth"], "2"],
      [["turnQueued"], undefined],
      [["husk", "lastUsedAt"], "yesterday"],
      [["husk", "state"], 3],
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
      [["source"], undefined],
      [["source", "turnId"], undefined],
      [["createdAt"], undefined],
      [["status"], "paused"],
      [["model"], 5],
      [["waiting"], 1],
      [["usage", "inputTokens"], undefined],
    ] as const) {
      const bad = changed(turn, [...path], to);
      expect(parseFrame(text({ type: "turn", turn: bad }))).toBeNull();
    }
  });

  test("keeps a value that a newer server adds to an enum, but not a new turn status", () => {
    const newerTurn = {
      ...turn,
      model: "next-model",
      effort: "extreme",
      waiting: "later",
      source: { kind: "robot", threadId: "thread-0", turnId: "turn-0" },
    };
    expect(parseFrame(text({ type: "turn", turn: newerTurn }))).toEqual({
      type: "turn",
      turn: newerTurn,
    });
    const robot = { ...turn, source: "robot" };
    expect(parseFrame(text({ type: "turn", turn: robot }))).not.toBeNull();
    const newerThread = changed(thread, ["husk", "state"], "hibernating");
    expect(parseFrame(text({ type: "thread", thread: newerThread }))).toEqual({
      type: "thread",
      thread: newerThread,
    } as never);
    const paused = { ...turn, status: "paused" };
    expect(parseFrame(text({ type: "turn", turn: paused }))).toBeNull();
  });

  test("keeps the host status of the husk, and drops the husk refines (#761)", () => {
    for (const status of [
      { hostOnline: true, hostOfflineSince: null },
      { hostOnline: false, hostOfflineSince: at },
      { hostOnline: false, hostOfflineSince: null },
      // The strict schema refuses these, but the loose parser has no refines.
      { hostOnline: true, hostOfflineSince: at },
      { hostOnline: false },
    ]) {
      const withStatus = {
        ...thread,
        husk: { ...(thread.husk as object), ...status },
      };
      expect(parseFrame(text({ type: "thread", thread: withStatus }))).toEqual({
        type: "thread",
        thread: withStatus,
      } as never);
    }
    for (const [path, to] of [
      [["husk", "hostOnline"], "no"],
      [["husk", "hostOfflineSince"], "yesterday"],
    ] as const) {
      const bad = changed(
        { ...thread, husk: { ...thread.husk, hostOnline: false } },
        [...path],
        to,
      );
      expect(parseFrame(text({ type: "thread", thread: bad }))).toBeNull();
    }
  });

  test("skips text that is not a frame", () => {
    expect(parseFrame("not json")).toBeNull();
    expect(parseFrame(text({ type: "other" }))).toBeNull();
    expect(parseFrame(new ArrayBuffer(1))).toBeNull();
  });
});
