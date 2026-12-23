import { describe, expect, test } from "bun:test";
import { type Thread, ThreadSchema, TurnWaitingSchema } from "./browser-api.ts";
import { ErrorCodeSchema } from "./browser-api-auth.ts";

const thread: Thread = {
  id: "thread-1",
  projectId: "proj-1",
  repo: "owner/repo",
  title: "A thread",
  creatorUserId: "user-alice",
  parentThreadId: null,
  depth: 0,
  kind: "thread",
  huskThreadId: null,
  members: [],
  husk: null,
  activeTurnId: null,
  turnQueued: false,
  archivedAt: null,
  restoreFailed: null,
  notices: [],
  createdAt: "2026-12-22T00:00:00.000Z",
  updatedAt: "2026-12-22T00:00:00.000Z",
};

const subthread: Thread = {
  ...thread,
  id: "thread-2",
  parentThreadId: "thread-1",
  depth: 1,
  kind: "subthread",
  huskThreadId: "thread-1",
};

describe("a thread's kind and the husk it shares (#611)", () => {
  test("a thread has no huskThreadId, and a subthread has one", () => {
    expect(ThreadSchema.parse(thread)).toEqual(thread);
    expect(ThreadSchema.parse(subthread)).toEqual(subthread);
  });

  test("a subthread without a huskThreadId is refused", () => {
    const result = ThreadSchema.safeParse({ ...subthread, huskThreadId: null });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path)).toEqual([["huskThreadId"]]);
  });

  test("a thread with a huskThreadId is refused", () => {
    const result = ThreadSchema.safeParse({
      ...thread,
      huskThreadId: "thread-0",
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path)).toEqual([["huskThreadId"]]);
  });

  test("an unknown kind, or a missing kind or huskThreadId, is refused", () => {
    expect(ThreadSchema.safeParse({ ...thread, kind: "husk" }).success).toBe(
      false,
    );
    const { kind: _, ...noKind } = thread;
    expect(ThreadSchema.safeParse(noKind).success).toBe(false);
    const { huskThreadId: __, ...noHusk } = thread;
    expect(ThreadSchema.safeParse(noHusk).success).toBe(false);
    const { huskThreadId: ___, ...noSharedHusk } = subthread;
    expect(ThreadSchema.safeParse(noSharedHusk).success).toBe(false);
  });

  test("a subthread without a parent is refused", () => {
    const personSubthread = { ...subthread, parentThreadId: null, depth: 0 };
    const result = ThreadSchema.safeParse(personSubthread);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path)).toEqual([
      ["parentThreadId"],
    ]);
  });

  test("a subthread's huskThreadId need not be its parent", () => {
    const grandchild = {
      ...subthread,
      id: "thread-3",
      parentThreadId: "thread-2",
      depth: 2,
    };
    expect(ThreadSchema.safeParse(grandchild).success).toBe(true);
  });

  test("a thread can have a parent and any depth", () => {
    const childThread = { ...thread, parentThreadId: "thread-1", depth: 3 };
    expect(ThreadSchema.safeParse(childThread).success).toBe(true);
  });

  test("the schema keeps its shape for the server's key check", () => {
    expect(Object.keys(ThreadSchema.shape)).toContain("kind");
    expect(Object.keys(ThreadSchema.shape)).toContain("huskThreadId");
  });
});

test("a turn can wait for the husk", () => {
  expect(TurnWaitingSchema.parse("husk")).toBe("husk");
  expect(TurnWaitingSchema.options).toEqual([
    "cap",
    "room",
    "template",
    "husk",
  ]);
});

test("thread-has-subthreads is an error code", () => {
  expect(ErrorCodeSchema.parse("thread-has-subthreads")).toBe(
    "thread-has-subthreads",
  );
});
