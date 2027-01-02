import { afterEach, describe, expect, test } from "bun:test";
import {
  CLAUDE_CODE_CAPABILITIES,
  CreateProjectResponseSchema,
  type FakeAgentRunner,
  type FakeAgentRunnerOptions,
  harnessNeedsApiKeyMessage,
  type RunnerHarness,
  ThreadSchema,
  TURN_START_OPTIONAL_FIELDS,
  type TurnStart,
} from "@holographic-donkey/protocol";
import { createTestDb, type Db, MIGRATIONS, migrate } from "./db.ts";
import { harnessMissingReason } from "./harness.ts";
import { callTool, type McpCaller, mcpTools } from "./mcp-tools.ts";
import { PgModelProxyStore } from "./model-proxy-store.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
} from "./test/harness.ts";

// The harness of a thread in the control plane (#1067, part 6 of #1035).
// A thread has a harness, fixed at its start. An opencode or pi turn runs
// only with the Anthropic API key of the user that it bills, and only in a
// runner that lists the harness.

let h: Harness;
afterEach(() => h?.close());

const OPENCODE: RunnerHarness = {
  id: "opencode",
  capabilities: { ...CLAUDE_CODE_CAPABILITIES, subscriptionCredential: false },
};
const CLAUDE: RunnerHarness = {
  id: "claude-code",
  capabilities: CLAUDE_CODE_CAPABILITIES,
};

/** A user with a credential of `kind`, or with none. */
async function user(
  name: string,
  kind: "api-key" | "subscription" | "none" = "api-key",
): Promise<ActiveUser> {
  const made = await activeUser(h, name);
  if (kind !== "none") {
    const saved = await made.client.req("PUT", "/api/me/anthropic-credential", {
      kind,
      value:
        kind === "api-key"
          ? `sk-ant-api03-test-token-not-real-${name}`
          : `sk-ant-oat01-test-token-not-real-${name}`,
    });
    expect(saved.status).toBe(200);
  }
  return made;
}

/** A project with no repo, so that no GitHub step runs. */
async function project(owner: ActiveUser): Promise<string> {
  const reply = await owner.client.req("POST", "/api/projects", {
    name: "Notes",
  });
  expect(reply.status).toBe(201);
  return CreateProjectResponseSchema.parse(reply.body).project.id;
}

const caller = (owner: ActiveUser): McpCaller => ({
  userId: owner.id,
  scope: "send",
  tokenId: "test-token-id",
  tokenName: "test-token",
});

async function tool(
  owner: ActiveUser,
  name: string,
  args: unknown,
  // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
): Promise<any> {
  const result = await callTool(
    mcpTools(h.app.services),
    caller(owner),
    name,
    args,
    (error) => {
      throw error;
    },
  );
  return result.isError
    ? { error: (result.structuredContent as { error: unknown }).error }
    : result.structuredContent;
}

const count = async (table: string) =>
  Number(
    (await h.db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`))[0]
      ?.n,
  );

const turnRow = async (turnId: string) =>
  (
    await h.db.query<{ status: string; reason: string | null }>(
      "SELECT status, reason FROM turns WHERE id = $1",
      [turnId],
    )
  )[0];

/** A host whose runners record each `turn.start`. */
async function host(runner: FakeAgentRunnerOptions = {}) {
  const starts: TurnStart[] = [];
  const connected = await connectHost(h, "host-1", {
    runner: {
      ...runner,
      events: (start) => {
        starts.push(start);
        return [];
      },
    },
  });
  return { ...connected, starts };
}

const runners = (connected: { runners: Map<string, FakeAgentRunner> }) => [
  ...connected.runners.values(),
];

/** An opencode thread of `owner`, who has an API key now. */
async function opencodeThread(owner: ActiveUser, projectId: string) {
  const made = await owner.client.req("POST", "/api/threads", {
    projectId,
    harness: "opencode",
  });
  expect(made.status).toBe(201);
  return made.body.thread.id as string;
}

/** Sends a message and returns its turn ID. */
async function send(owner: ActiveUser, threadId: string): Promise<string> {
  const turnId = crypto.randomUUID();
  const sent = await owner.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text: "Do the work" },
  );
  expect(sent.status).toBe(202);
  return turnId;
}

const ended = (turnId: string) =>
  until(async () => {
    const row = await turnRow(turnId);
    return row?.status !== "queued" && row?.status !== "running";
  }, 10_000);

describe("the migration", () => {
  const dbs: Db[] = [];
  afterEach(async () => {
    for (const db of dbs.splice(0)) await db.close();
  });

  test("each thread that exists before it gets the harness claude-code", async () => {
    const db = await createTestDb({ migrate: false });
    dbs.push(db);
    // The migrations before this one only: a later one can need its column.
    const index = MIGRATIONS.findIndex((m) =>
      m.name.endsWith("-thread-harness.sql"),
    );
    expect(index).toBeGreaterThan(0);
    const before = MIGRATIONS.slice(0, index);
    await migrate(db, before);
    await db.query(
      `INSERT INTO users (id, username, display_name, password_hash)
       VALUES ('u1', 'alice', 'Alice', 'x')`,
    );
    await db.query(
      `INSERT INTO projects (id, owner_user_id, repo, base_branch, husk_size, github_identity)
       VALUES ('p1', 'u1', 'o/r', 'main', '{"cpus":2,"memoryMiB":4096,"diskGiB":20}', 'creator')`,
    );
    await db.query(
      `INSERT INTO threads (id, project_id, creator_user_id, title)
       VALUES ('t1', 'p1', 'u1', 'Old'), ('t2', 'p1', 'u1', 'Older')`,
    );
    await migrate(db);
    const rows = await db.query<{ id: string; harness: string }>(
      "SELECT id, harness FROM threads ORDER BY id",
    );
    expect(rows).toEqual([
      { id: "t1", harness: "claude-code" },
      { id: "t2", harness: "claude-code" },
    ]);
  });
});

describe("the harness of a new thread", () => {
  test("POST /api/threads and start_thread with no harness make a claude-code thread", async () => {
    h = await startServer();
    const alice = await user("alice", "subscription");
    const projectId = await project(alice);
    const made = await alice.client.req("POST", "/api/threads", { projectId });
    expect(made.status).toBe(201);
    expect(ThreadSchema.parse(made.body.thread).harness).toBe("claude-code");
    const started = await tool(alice, "start_thread", {
      projectId,
      turnId: crypto.randomUUID(),
      text: "Hello",
    });
    expect(started.error).toBeUndefined();
    expect(started.thread.harness).toBe("claude-code");
  });

  test("with harness opencode and an API key, the thread view and get_thread give opencode", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await opencodeThread(alice, projectId);
    const view = await alice.client.req("GET", `/api/threads/${threadId}`);
    expect(ThreadSchema.parse(view.body.thread).harness).toBe("opencode");
    const got = await tool(alice, "get_thread", { threadId });
    expect(got.thread.harness).toBe("opencode");

    const started = await tool(alice, "start_thread", {
      projectId,
      turnId: crypto.randomUUID(),
      text: "Hello",
      harness: "pi",
    });
    expect(started.error).toBeUndefined();
    expect(started.thread.harness).toBe("pi");
    const again = await tool(alice, "get_thread", {
      threadId: started.thread.id,
    });
    expect(again.thread.harness).toBe("pi");
  });

  for (const kind of ["subscription", "none"] as const) {
    test(`with opencode or pi and ${kind === "none" ? "no credential" : "a subscription credential"}, each start gets harness-needs-api-key and makes no thread and no turn`, async () => {
      h = await startServer();
      const alice = await user("alice", kind);
      const projectId = await project(alice);
      // A claude-code parent for start_subthread. It makes no turn.
      const [{ id: parentId }] = (await h.db.query<{ id: string }>(
        `INSERT INTO threads (id, project_id, creator_user_id, title)
         VALUES ($1, $2, $3, 'Parent') RETURNING id`,
        [crypto.randomUUID(), projectId, alice.id],
      )) as [{ id: string }];
      await h.db.query(
        "INSERT INTO thread_members (thread_id, user_id) VALUES ($1, $2)",
        [parentId, alice.id],
      );
      const threads = await count("threads");

      const made = await alice.client.req("POST", "/api/threads", {
        projectId,
        harness: "opencode",
      });
      expect(made.status).toBe(409);
      expect(made.body.error).toEqual({
        code: "harness-needs-api-key",
        message: harnessNeedsApiKeyMessage("opencode"),
      });

      const started = await tool(alice, "start_thread", {
        projectId,
        turnId: crypto.randomUUID(),
        text: "Hello",
        harness: "pi",
      });
      expect(started.error).toMatchObject({
        code: "harness-needs-api-key",
        message: harnessNeedsApiKeyMessage("pi"),
      });

      const sub = await tool(alice, "start_subthread", {
        parentThreadId: parentId,
        turnId: crypto.randomUUID(),
        text: "Hello",
        harness: "opencode",
      });
      expect(sub.error).toMatchObject({
        code: "harness-needs-api-key",
        message: harnessNeedsApiKeyMessage("opencode"),
      });

      expect(await count("threads")).toBe(threads);
      expect(await count("turns")).toBe(0);
      // The log of a refusal names the user and the harness, never a credential.
      const refusals = h.lines.filter((line) =>
        line.includes("harness refused"),
      );
      expect(refusals.length).toBe(3);
      for (const line of refusals) {
        expect(line).toContain(alice.id);
        expect(line).not.toContain("test-token-not-real");
      }
    });
  }

  test("start_subthread with no harness makes a claude-code subthread of an opencode parent", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const parentId = await opencodeThread(alice, projectId);
    const sub = await tool(alice, "start_subthread", {
      parentThreadId: parentId,
      turnId: crypto.randomUUID(),
      text: "Review it",
    });
    expect(sub.error).toBeUndefined();
    expect(sub.thread.harness).toBe("claude-code");
    const pi = await tool(alice, "start_subthread", {
      parentThreadId: parentId,
      turnId: crypto.randomUUID(),
      text: "Review it",
      harness: "pi",
    });
    expect(pi.thread.harness).toBe("pi");
  });
});

describe("the API key check of a send", () => {
  test("send_message and POST messages to an opencode thread by a sender with no API key get harness-needs-api-key and make no turn", async () => {
    h = await startServer();
    const alice = await user("alice");
    const bob = await user("bob", "subscription");
    const projectId = await project(alice);
    const threadId = await opencodeThread(alice, projectId);
    const added = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/members`,
      { username: "bob" },
    );
    expect(added.status).toBe(201);

    const posted = await bob.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      { turnId: crypto.randomUUID(), text: "Hi" },
    );
    expect(posted.status).toBe(409);
    expect(posted.body.error).toEqual({
      code: "harness-needs-api-key",
      message: harnessNeedsApiKeyMessage("opencode"),
    });
    const sent = await tool(bob, "send_message", {
      threadId,
      turnId: crypto.randomUUID(),
      text: "Hi",
    });
    expect(sent.error).toMatchObject({ code: "harness-needs-api-key" });
    expect(await count("turns")).toBe(0);

    // A claude-code thread works as before with a subscription credential.
    const made = await bob.client.req("POST", "/api/projects", { name: "B" });
    const plain = await bob.client.req("POST", "/api/threads", {
      projectId: made.body.project.id,
    });
    const ok = await bob.client.req(
      "POST",
      `/api/threads/${plain.body.thread.id}/messages`,
      { turnId: crypto.randomUUID(), text: "Hi" },
    );
    expect(ok.status).toBe(202);
  });
});

describe("the API key check at turn start", () => {
  test("a wake to an opencode thread whose creator has no API key fails with the reason and sends nothing to the husk", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await opencodeThread(alice, projectId);
    const connected = await host({ harnesses: [CLAUDE, OPENCODE] });
    // alice now has a subscription: the wake is billed to her.
    await h.db.query(
      "UPDATE anthropic_credentials SET kind = 'subscription' WHERE user_id = $1",
      [alice.id],
    );
    const queued = await h.db.transaction((tx) =>
      h.app.services.wakes.wakeIn(tx, threadId, [{ text: "go", hop: 0 }], {
        kind: "husk",
      }),
    );
    const turnId = (queued as { turnId: string }).turnId;
    await h.app.services.turns.wakeQueued(threadId, turnId, true);
    await ended(turnId);
    expect(await turnRow(turnId)).toEqual({
      status: "failed",
      reason: harnessNeedsApiKeyMessage("opencode"),
    });
    expect(await count("turn_tokens")).toBe(0);
    expect(await count("husks")).toBe(0);
    expect(connected.starts).toEqual([]);
    const refusal = h.lines.find((line) => line.includes("turn refused"));
    expect(refusal).toContain(alice.id);
    expect(refusal).toContain("opencode");
    expect(refusal).not.toContain(turnId);
  });

  test("a queued turn whose sender lost the API key before it started fails with the reason", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await opencodeThread(alice, projectId);
    // No host yet, so the turn stays queued.
    const turnId = await send(alice, threadId);
    await h.db.query(
      "UPDATE anthropic_credentials SET kind = 'subscription' WHERE user_id = $1",
      [alice.id],
    );
    const connected = await host({ harnesses: [CLAUDE, OPENCODE] });
    await ended(turnId);
    expect(await turnRow(turnId)).toEqual({
      status: "failed",
      reason: harnessNeedsApiKeyMessage("opencode"),
    });
    expect(connected.starts).toEqual([]);
  });
});

describe("the runner check", () => {
  test("an opencode turn in a runner with no harnesses does not go to the runner, and fails with a reason that names the harness", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await opencodeThread(alice, projectId);
    const connected = await host();
    const turnId = await send(alice, threadId);
    await ended(turnId);
    expect(await turnRow(turnId)).toEqual({
      status: "failed",
      reason: harnessMissingReason("opencode"),
    });
    expect(harnessMissingReason("opencode")).toBe(
      "opencode is not installed in this husk.",
    );
    expect(connected.starts).toEqual([]);
    expect(runners(connected).every((r) => !r.starts.has(turnId))).toBe(true);
  });

  test("an opencode turn goes to a runner that lists opencode, with harness on turn.start", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const threadId = await opencodeThread(alice, projectId);
    const connected = await host({ harnesses: [CLAUDE, OPENCODE] });
    const turnId = await send(alice, threadId);
    await until(() => connected.starts.some((s) => s.turnId === turnId));
    expect(connected.starts.find((s) => s.turnId === turnId)?.harness).toBe(
      "opencode",
    );
    expect(runners(connected)[0]?.harnesses.get(turnId)).toBe("opencode");
    await ended(turnId);
    expect((await turnRow(turnId))?.status).toBe("completed");
  });

  test("a runner that does not list harness in turnStartFields gets no harness field, and gets only claude-code turns", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const fields = TURN_START_OPTIONAL_FIELDS.filter((f) => f !== "harness");
    // It lists opencode, but cannot get the field, so it would run Claude Code.
    const connected = await host({
      turnStartFields: fields,
      harnesses: [CLAUDE, OPENCODE],
    });
    const plain = await alice.client.req("POST", "/api/threads", {
      projectId,
    });
    const plainTurn = await send(alice, plain.body.thread.id);
    await until(() => connected.starts.some((s) => s.turnId === plainTurn));
    const start = connected.starts.find((s) => s.turnId === plainTurn);
    expect(start).toBeDefined();
    expect("harness" in (start as TurnStart)).toBe(false);

    const threadId = await opencodeThread(alice, projectId);
    const turnId = await send(alice, threadId);
    await ended(turnId);
    expect(await turnRow(turnId)).toEqual({
      status: "failed",
      reason: harnessMissingReason("opencode"),
    });
    expect(connected.starts.some((s) => s.turnId === turnId)).toBe(false);
  });

  test("a runner that lists harness gets harness claude-code on a claude-code turn", async () => {
    h = await startServer();
    const alice = await user("alice", "subscription");
    const projectId = await project(alice);
    const connected = await host();
    const made = await alice.client.req("POST", "/api/threads", { projectId });
    const turnId = await send(alice, made.body.thread.id);
    await until(() => connected.starts.some((s) => s.turnId === turnId));
    expect(connected.starts.find((s) => s.turnId === turnId)?.harness).toBe(
      "claude-code",
    );
  });
});

describe("the turn token claims", () => {
  test("give the thread's harness, in Turns.lookupToken and in the model proxy store", async () => {
    h = await startServer();
    const alice = await user("alice");
    const projectId = await project(alice);
    const connected = await host({
      harnesses: [CLAUDE, OPENCODE],
      autoComplete: false,
    });
    const opencode = await opencodeThread(alice, projectId);
    const plain = (
      await alice.client.req("POST", "/api/threads", { projectId })
    ).body.thread.id as string;
    const store = new PgModelProxyStore(h.db, h.box);
    for (const [threadId, harness] of [
      [opencode, "opencode"],
      [plain, "claude-code"],
    ] as const) {
      const turnId = await send(alice, threadId);
      await until(() => connected.starts.some((s) => s.turnId === turnId));
      const [row] = await h.db.query<{ token_sealed: string }>(
        "SELECT token_sealed FROM turn_tokens WHERE turn_id = $1",
        [turnId],
      );
      const token = await h.box.open(
        row?.token_sealed as string,
        `turn:${turnId}`,
      );
      const claims = await h.app.services.turns.lookupToken(token);
      expect(claims).toMatchObject({ turnId, threadId, harness });
      const record = await store.findTurnToken(token);
      expect(record?.claims).toMatchObject({ turnId, threadId, harness });
      // The next turn of the husk waits for this one to end.
      await h.app.services.turns.cancel(threadId, turnId);
      await ended(turnId);
    }
  });
});
