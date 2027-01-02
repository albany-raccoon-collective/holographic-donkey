import { describe, expect, test } from "bun:test";
import {
  DELETE_HUSK_STATUS,
  DeleteHuskRequestSchema,
  DeleteHuskResponseSchema,
  DeleteHuskToolResultSchema,
  HUSK_DELETE_FAILED_KIND,
  HuskViewSchema,
  HuskViewStateSchema,
  ListThreadsQuerySchema,
  ListThreadsToolInputSchema,
  MAX_PINS,
  PIN_THREAD_STATUS,
  RetryRestoreRequestSchema,
  SetThreadHarnessRequestSchema,
  SetThreadHarnessResponseSchema,
  SetThreadHarnessToolInputSchema,
  SetThreadHarnessToolResultSchema,
  SetThreadVisibilityRequestSchema,
  StartSubthreadToolInputSchema,
  SwitchCostEstimateSchema,
  type Thread,
  ThreadSchema,
  type ThreadVisibility,
  ThreadVisibilitySchema,
  TurnWaitingSchema,
  UNDELETE_THREAD_STATUS,
  UndeleteThreadRequestSchema,
} from "./browser-api.ts";
import {
  AdminThreadVisibilityResponseSchema,
  AUTO_UPDATE_STALE_MS,
  AutoUpdateAlertSchema,
  ErrorCodeSchema,
  SessionSchema,
  SetAdminThreadVisibilityRequestSchema,
  UsageResponseSchema,
  UsageThreadStateSchema,
} from "./browser-api-auth.ts";

const thread: Thread = {
  id: "thread-1",
  projectId: "proj-1",
  repo: "owner/repo",
  projectName: null,
  title: "A thread",
  harness: "claude-code",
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
  visibility: "private",
  member: true,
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

  test("a thread with and without a url parses (#1135)", () => {
    const linked = {
      ...thread,
      url: "https://hd.example.lan/threads/thread-1",
    };
    expect(ThreadSchema.parse(linked)).toEqual(linked);
    expect(ThreadSchema.parse(thread).url).toBeUndefined();
    expect(
      ThreadSchema.safeParse({ ...thread, url: "not a url" }).success,
    ).toBe(false);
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

test("a thread of a project with no repo has a null repo (#1032)", () => {
  const plain = { ...thread, repo: null };
  expect(ThreadSchema.parse(plain)).toEqual(plain);
  expect(ThreadSchema.parse(thread)).toEqual(thread);
  const { repo: _, ...noRepoKey } = thread;
  expect(ThreadSchema.safeParse(noRepoKey).success).toBe(false);
  expect(ThreadSchema.safeParse({ ...thread, repo: 1 }).success).toBe(false);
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
    expect(ListThreadsQuerySchema.parse({})).toEqual({
      deleted: false,
      public: false,
    });
    expect(ListThreadsQuerySchema.parse({ deleted: "false" })).toEqual({
      deleted: false,
      public: false,
    });
    expect(ListThreadsQuerySchema.parse({ deleted: "true" })).toEqual({
      deleted: true,
      public: false,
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
      public: false,
      offset: 0,
    });
    expect(ListThreadsToolInputSchema.parse({ deleted: true })).toEqual({
      archived: false,
      deleted: true,
      public: false,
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

  test("a Delete husk has an empty body and answers 202 with the thread (#780)", () => {
    expect(DeleteHuskRequestSchema.parse({})).toEqual({});
    expect(DELETE_HUSK_STATUS).toBe(202);
    const deleting: Thread = {
      ...thread,
      husk: {
        state: "deleting",
        lastUsedAt: "2026-12-25T00:00:00.000Z",
        stopsAt: null,
        deletesAt: null,
        restored: null,
        kind: "vm",
      },
    };
    expect(DeleteHuskResponseSchema.parse({ thread: deleting })).toEqual({
      thread: deleting,
    });
    expect(
      DeleteHuskResponseSchema.safeParse({ thread: deleting, extra: 1 })
        .success,
    ).toBe(false);
  });

  test("a husk view has the kind of its host, and needs it (#56 D8, #814)", () => {
    const husk = {
      state: "running",
      lastUsedAt: "2026-12-25T00:00:00.000Z",
      stopsAt: null,
      deletesAt: null,
      restored: null,
    } as const;
    for (const kind of ["vm", "container"] as const) {
      expect(HuskViewSchema.parse({ ...husk, kind }).kind).toBe(kind);
      expect(
        ThreadSchema.parse({ ...thread, husk: { ...husk, kind } }).husk?.kind,
      ).toBe(kind);
    }
    expect(HuskViewSchema.safeParse(husk).success).toBe(false);
    for (const kind of ["lxc", "VM", "", null, 1]) {
      expect(HuskViewSchema.safeParse({ ...husk, kind }).success).toBe(false);
      expect(
        ThreadSchema.safeParse({ ...thread, husk: { ...husk, kind } }).success,
      ).toBe(false);
    }
  });

  test("a husk view can say if its host is online, and since when it is offline (#761)", () => {
    const husk = {
      state: "running",
      lastUsedAt: "2026-12-25T00:00:00.000Z",
      stopsAt: null,
      deletesAt: null,
      restored: null,
      kind: "vm",
    } as const;
    const online = { ...husk, hostOnline: true, hostOfflineSince: null };
    const offline = {
      ...husk,
      hostOnline: false,
      hostOfflineSince: "2026-12-30T08:00:00.000Z",
    };
    const offlineNoTime = {
      ...husk,
      hostOnline: false,
      hostOfflineSince: null,
    };
    for (const view of [husk, online, offline, offlineNoTime]) {
      expect(HuskViewSchema.parse(view)).toEqual(view);
      expect(ThreadSchema.parse({ ...thread, husk: view }).husk).toEqual(view);
    }
    // An older server sends neither field, and its view has no host status.
    const old = HuskViewSchema.parse(husk);
    expect("hostOnline" in old).toBe(false);
    expect("hostOfflineSince" in old).toBe(false);
    // A thread with no husk has no host status.
    expect(ThreadSchema.parse(thread).husk).toBeNull();
    for (const bad of [
      { ...husk, hostOnline: true },
      { ...husk, hostOnline: false },
      { ...husk, hostOfflineSince: null },
      { ...husk, hostOfflineSince: "2026-12-30T08:00:00.000Z" },
      { ...online, hostOfflineSince: "2026-12-30T08:00:00.000Z" },
      { ...offline, hostOfflineSince: "yesterday" },
      { ...offline, hostOnline: "false" },
      { ...offline, hostOnline: null },
      // The view never names the host or gives its address.
      { ...offline, hostId: "host-1" },
      { ...offline, hostName: "mac-mini" },
      { ...offline, hostAddress: "192.0.2.10" },
    ]) {
      expect(HuskViewSchema.safeParse(bad).success).toBe(false);
      expect(ThreadSchema.safeParse({ ...thread, husk: bad }).success).toBe(
        false,
      );
    }
  });

  test("deleting is a husk view state, and not a host state (#780)", () => {
    expect(HuskViewStateSchema.parse("deleting")).toBe("deleting");
    expect(HuskViewStateSchema.safeParse("deletin").success).toBe(false);
  });

  test("delete_husk returns started, and a failed delete has a notice kind (#780)", () => {
    expect(DeleteHuskToolResultSchema.parse({ started: false })).toEqual({
      started: false,
    });
    expect(DeleteHuskToolResultSchema.safeParse({}).success).toBe(false);
    expect(HUSK_DELETE_FAILED_KIND).toBe("husk-delete-failed");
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

describe("thread visibility (#718)", () => {
  const levels: ThreadVisibility[] = [
    "private",
    "public-read",
    "public-read-write",
  ];

  test("a visibility is one of the three levels", () => {
    expect(ThreadVisibilitySchema.options).toEqual(levels);
    for (const level of levels) {
      expect(ThreadVisibilitySchema.parse(level)).toBe(level);
    }
    for (const bad of ["public", "Private", "read", "", null]) {
      expect(ThreadVisibilitySchema.safeParse(bad).success).toBe(false);
    }
  });

  test("a thread view always has visibility and member", () => {
    for (const visibility of levels) {
      const view = { ...thread, visibility };
      expect(ThreadSchema.parse(view)).toEqual(view);
    }
    const reader: Thread = {
      ...thread,
      visibility: "public-read",
      member: false,
    };
    expect(ThreadSchema.parse(reader)).toEqual(reader);
    const { visibility: _v, ...noVisibility } = thread;
    expect(ThreadSchema.safeParse(noVisibility).success).toBe(false);
    const { member: _m, ...noMember } = thread;
    expect(ThreadSchema.safeParse(noMember).success).toBe(false);
    expect(
      ThreadSchema.safeParse({ ...thread, visibility: "public" }).success,
    ).toBe(false);
    expect(ThreadSchema.safeParse({ ...thread, member: "true" }).success).toBe(
      false,
    );
  });

  test("PATCH /api/threads/:id/visibility takes one level", () => {
    for (const visibility of levels) {
      expect(SetThreadVisibilityRequestSchema.parse({ visibility })).toEqual({
        visibility,
      });
    }
    expect(SetThreadVisibilityRequestSchema.safeParse({}).success).toBe(false);
    expect(
      SetThreadVisibilityRequestSchema.safeParse({ visibility: "public" })
        .success,
    ).toBe(false);
  });

  test("the admin default takes one level, in GET and PUT", () => {
    for (const defaultVisibility of levels) {
      expect(
        SetAdminThreadVisibilityRequestSchema.parse({ defaultVisibility }),
      ).toEqual({ defaultVisibility });
      expect(
        AdminThreadVisibilityResponseSchema.parse({ defaultVisibility }),
      ).toEqual({ defaultVisibility });
    }
    expect(SetAdminThreadVisibilityRequestSchema.safeParse({}).success).toBe(
      false,
    );
    expect(
      SetAdminThreadVisibilityRequestSchema.safeParse({
        defaultVisibility: "open",
      }).success,
    ).toBe(false);
    expect(
      AdminThreadVisibilityResponseSchema.safeParse({
        defaultVisibility: "private",
        extra: 1,
      }).success,
    ).toBe(false);
  });

  test("GET /api/threads lists public threads only with public=true", () => {
    expect(ListThreadsQuerySchema.parse({}).public).toBe(false);
    expect(ListThreadsQuerySchema.parse({ public: "false" }).public).toBe(
      false,
    );
    expect(ListThreadsQuerySchema.parse({ public: "true" })).toEqual({
      deleted: false,
      public: true,
    });
    for (const value of ["1", "yes", "TRUE", ""]) {
      expect(ListThreadsQuerySchema.safeParse({ public: value }).success).toBe(
        false,
      );
    }
  });

  test("list_threads lists public threads only with public: true", () => {
    expect(ListThreadsToolInputSchema.parse({}).public).toBe(false);
    expect(ListThreadsToolInputSchema.parse({ public: true })).toEqual({
      archived: false,
      deleted: false,
      public: true,
      offset: 0,
    });
    expect(
      ListThreadsToolInputSchema.safeParse({ public: "true" }).success,
    ).toBe(false);
  });
});

describe("StartSubthreadToolInputSchema (#788)", () => {
  const base = { turnId: "6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b", text: "go" };

  test("parentThreadId is optional, and is kept when given", () => {
    expect(StartSubthreadToolInputSchema.parse(base)).toEqual(base);
    expect(
      StartSubthreadToolInputSchema.parse({
        ...base,
        parentThreadId: "thread-1",
        title: "Sub",
      }),
    ).toEqual({ ...base, parentThreadId: "thread-1", title: "Sub" });
  });

  test("an empty parentThreadId, or one with a control character, is refused", () => {
    for (const parentThreadId of ["", "thread\n1", 7]) {
      expect(
        StartSubthreadToolInputSchema.safeParse({ ...base, parentThreadId })
          .success,
      ).toBe(false);
    }
  });
});

describe("thread pins (#784)", () => {
  test("a list item has pinned and pinnedAt, and a thread without them parses", () => {
    expect(ThreadSchema.parse(thread)).toEqual(thread);
    const pinned = {
      ...thread,
      yourTurn: false,
      pinned: true,
      pinnedAt: "2026-12-25T00:00:00.000Z",
    };
    expect(ThreadSchema.parse(pinned)).toEqual(pinned);
    const unpinned = { ...thread, pinned: false, pinnedAt: null };
    expect(ThreadSchema.parse(unpinned)).toEqual(unpinned);
    expect(ThreadSchema.safeParse({ ...thread, pinned: "yes" }).success).toBe(
      false,
    );
    expect(
      ThreadSchema.safeParse({ ...thread, pinned: true, pinnedAt: "soon" })
        .success,
    ).toBe(false);
  });

  test("the limit, the status, and the error code stay as decided", () => {
    expect(MAX_PINS).toBe(20);
    expect(PIN_THREAD_STATUS).toBe(204);
    expect(ErrorCodeSchema.parse("pin-limit")).toBe("pin-limit");
  });
});

describe("the auto-update alert in the session (#770)", () => {
  const base = {
    user: {
      id: "user-1",
      username: "admin",
      displayName: "Admin",
      isAdmin: true,
    },
    stage: "active",
    csrfToken: "test-csrf",
    expiresAt: "2026-12-10T12:00:00.000Z",
    reauthUntil: null,
  };
  const alert = {
    on: true,
    failed: false,
    stale: false,
    failedHostIds: ["host-a"],
  };

  test("a session parses with and without the alert", () => {
    expect(SessionSchema.parse(base).autoUpdate).toBeUndefined();
    expect(
      SessionSchema.parse({ ...base, autoUpdate: alert }).autoUpdate,
    ).toEqual(alert);
    expect(AUTO_UPDATE_STALE_MS).toBe(30 * 60_000);
  });

  test("the alert is strict and holds no failure details", () => {
    for (const bad of [
      { ...alert, reason: "the install failed" },
      { ...alert, lastCheck: "2026-12-10T12:00:00.000Z" },
      { ...alert, on: "yes" },
      { on: true, failed: false, stale: false },
      { ...alert, failedHostIds: [""] },
      null,
    ]) {
      expect(AutoUpdateAlertSchema.safeParse(bad).success).toBe(false);
      expect(
        SessionSchema.safeParse({ ...base, autoUpdate: bad }).success,
      ).toBe(false);
    }
  });
});

describe("the harness change call (#1131)", () => {
  const estimate = { inputTokens: 12_000, billedToUserId: "user-1" };
  const response = { thread, estimate, changed: true };

  test("PATCH /api/threads/:id/harness takes a harness, and dryRun is false when absent", () => {
    expect(SetThreadHarnessRequestSchema.parse({ harness: "pi" })).toEqual({
      harness: "pi",
      dryRun: false,
    });
    expect(
      SetThreadHarnessRequestSchema.parse({
        harness: "opencode",
        dryRun: true,
      }),
    ).toEqual({ harness: "opencode", dryRun: true });
    expect(
      SetThreadHarnessRequestSchema.safeParse({ harness: "codex" }).success,
    ).toBe(false);
    expect(SetThreadHarnessRequestSchema.safeParse({}).success).toBe(false);
    expect(
      SetThreadHarnessRequestSchema.safeParse({
        harness: "pi",
        dryRun: "true",
      }).success,
    ).toBe(false);
  });

  test("the estimate has whole input tokens of 0 or more, or null", () => {
    expect(SwitchCostEstimateSchema.parse(estimate)).toEqual(estimate);
    const none = { inputTokens: null, billedToUserId: "user-1" };
    expect(SwitchCostEstimateSchema.parse(none)).toEqual(none);
    expect(
      SwitchCostEstimateSchema.parse({ ...estimate, inputTokens: 0 }),
    ).toEqual({ ...estimate, inputTokens: 0 });
    for (const inputTokens of [-1, 1.5, "12"]) {
      expect(
        SwitchCostEstimateSchema.safeParse({ ...estimate, inputTokens })
          .success,
      ).toBe(false);
    }
    expect(SwitchCostEstimateSchema.safeParse({ inputTokens: 1 }).success).toBe(
      false,
    );
    expect(
      SwitchCostEstimateSchema.safeParse({ ...estimate, costUsd: 1 }).success,
    ).toBe(false);
  });

  test("the response is strict", () => {
    expect(SetThreadHarnessResponseSchema.parse(response)).toEqual(response);
    const dry = { thread, estimate, changed: false };
    expect(SetThreadHarnessResponseSchema.parse(dry)).toEqual(dry);
    expect(
      SetThreadHarnessResponseSchema.safeParse({ ...response, extra: 1 })
        .success,
    ).toBe(false);
    expect(
      SetThreadHarnessResponseSchema.safeParse({ thread, changed: true })
        .success,
    ).toBe(false);
    expect(
      SetThreadHarnessResponseSchema.safeParse({
        ...response,
        estimate: { ...estimate, inputTokens: -5 },
      }).success,
    ).toBe(false);
  });

  test("the MCP tool set_thread_harness takes threadId and the route's fields, and gives the route's answer", () => {
    expect(
      SetThreadHarnessToolInputSchema.parse({
        threadId: "thread-1",
        harness: "claude-code",
      }),
    ).toEqual({ threadId: "thread-1", harness: "claude-code", dryRun: false });
    expect(
      SetThreadHarnessToolInputSchema.parse({
        threadId: "thread-1",
        harness: "pi",
        dryRun: true,
      }),
    ).toEqual({ threadId: "thread-1", harness: "pi", dryRun: true });
    expect(
      SetThreadHarnessToolInputSchema.safeParse({ harness: "pi" }).success,
    ).toBe(false);
    expect(
      SetThreadHarnessToolInputSchema.safeParse({
        threadId: "thread-1",
        harness: "codex",
      }).success,
    ).toBe(false);
    expect(SetThreadHarnessToolResultSchema.parse(response)).toEqual(response);
    expect(
      SetThreadHarnessToolResultSchema.safeParse({ ...response, extra: 1 })
        .success,
    ).toBe(false);
  });

  test("its errors are error codes", () => {
    expect(ErrorCodeSchema.parse("turn-active")).toBe("turn-active");
    expect(ErrorCodeSchema.parse("harness-needs-api-key")).toBe(
      "harness-needs-api-key",
    );
  });
});
