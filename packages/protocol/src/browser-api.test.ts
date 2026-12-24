import { describe, expect, test } from "bun:test";
import {
  ListThreadsQuerySchema,
  ListThreadsToolInputSchema,
  RetryRestoreRequestSchema,
  type Thread,
  ThreadSchema,
  TurnWaitingSchema,
  UNDELETE_THREAD_STATUS,
  UndeleteThreadRequestSchema,
} from "./browser-api.ts";
import {
  ErrorCodeSchema,
  UsageResponseSchema,
  UsageThreadStateSchema,
} from "./browser-api-auth.ts";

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
  deletedAt: null,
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

describe("deleted threads (#717)", () => {
  test("a thread view has deletedAt, a timestamp or null", () => {
    expect(Object.keys(ThreadSchema.shape)).toContain("deletedAt");
    const deleted = { ...thread, deletedAt: "2026-12-24T00:00:00.000Z" };
    expect(ThreadSchema.parse(deleted)).toEqual(deleted);
    const live = { ...thread, deletedAt: null };
    expect(ThreadSchema.parse(live)).toEqual(live);
    expect(
      ThreadSchema.safeParse({ ...thread, deletedAt: "yesterday" }).success,
    ).toBe(false);
    const { deletedAt: _, ...noDeletedAt } = thread;
    expect(ThreadSchema.safeParse(noDeletedAt).success).toBe(false);
  });

  test("GET /api/threads lists no deleted thread by default", () => {
    expect(ListThreadsQuerySchema.parse({})).toEqual({ deleted: false });
    expect(ListThreadsQuerySchema.parse({ deleted: "false" })).toEqual({
      deleted: false,
    });
    expect(ListThreadsQuerySchema.parse({ deleted: "true" })).toEqual({
      deleted: true,
    });
  });

  test("GET /api/threads refuses a deleted value that is not true or false", () => {
    for (const deleted of ["1", "yes", "TRUE", ""]) {
      expect(ListThreadsQuerySchema.safeParse({ deleted }).success).toBe(false);
    }
  });

  test("list_threads lists no deleted thread by default", () => {
    expect(ListThreadsToolInputSchema.parse({})).toEqual({
      archived: false,
      deleted: false,
      offset: 0,
    });
    expect(ListThreadsToolInputSchema.parse({ deleted: true })).toEqual({
      archived: false,
      deleted: true,
      offset: 0,
    });
    expect(
      ListThreadsToolInputSchema.safeParse({ deleted: "true" }).success,
    ).toBe(false);
  });

  test("an undelete has an empty body and answers 204", () => {
    expect(UndeleteThreadRequestSchema.parse({})).toEqual({});
    expect(UNDELETE_THREAD_STATUS).toBe(204);
  });

  test("a retry restore has an empty body", () => {
    expect(RetryRestoreRequestSchema.parse({})).toEqual({});
  });

  test("thread-deleted is an error code", () => {
    expect(ErrorCodeSchema.parse("thread-deleted")).toBe("thread-deleted");
  });

  test("a usage row names its thread and its state", () => {
    expect(UsageThreadStateSchema.options).toEqual([
      "open",
      "archived",
      "deleted",
      "left",
    ]);
    const usage = {
      inputTokens: 1,
      outputTokens: 2,
      cacheCreationInputTokens: 3,
      cacheReadInputTokens: 4,
    };
    const body = {
      total: usage,
      byThread: [
        {
          threadId: "thread-1",
          title: "A thread",
          state: "deleted" as const,
          usage,
        },
      ],
    };
    expect(UsageResponseSchema.parse(body)).toEqual(body);
    expect(
      UsageResponseSchema.safeParse({
        total: usage,
        byThread: [{ threadId: "thread-1", title: "A", state: "gone", usage }],
      }).success,
    ).toBe(false);
  });
});
