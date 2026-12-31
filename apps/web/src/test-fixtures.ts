import type { Thread, User } from "./api.ts";

// Shared test data for the web tests. A new field of `Thread` needs a value
// here only.

export const aliceUser: User = {
  id: "user-alice",
  username: "alice",
  displayName: "Alice",
  isAdmin: false,
};
export const bobUser: User = {
  id: "user-bob",
  username: "bob",
  displayName: "Bob",
  isAdmin: false,
};

/** A private thread of Alice, with a running husk, and `change` over it. */
export function threadFixture(change: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    projectId: "proj-1",
    repo: "owner/repo",
    projectName: null,
    title: "Thread one",
    harness: "claude-code",
    creatorUserId: aliceUser.id,
    members: [aliceUser],
    husk: {
      state: "running",
      lastUsedAt: "2026-12-10T00:00:00Z",
      stopsAt: null,
      deletesAt: null,
      restored: null,
      kind: "vm",
    },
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
