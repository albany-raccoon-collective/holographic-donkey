import { afterEach, expect, test } from "bun:test";
import type {
  Capacity,
  ClaudeCodeEvent,
  HuskState,
  Job,
  JobError,
  TurnStart,
} from "@holographic-donkey/protocol";
import { JOB_ID_RETENTION_MS } from "@holographic-donkey/protocol";
import type { LifecycleSettings } from "./config.ts";
import { callTool, mcpTools } from "./mcp-tools.ts";
import {
  type ActiveUser,
  activeUser,
  addHost,
  connectHost,
  type Harness,
  readyTemplate,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";
import {
  HOST_TIMEOUT_REASON,
  RESTORE_MESSAGE_MAX,
  restoreFailedReason,
  Turns,
} from "./turns.ts";

/** A restore error longer than the server keeps. */
const RESTORE_ERROR = `test restore broke ${"x".repeat(600)}`;
const STORED_ERROR = RESTORE_ERROR.slice(0, RESTORE_MESSAGE_MAX);

// The husk lifecycle (#115) against FakeHostAgent, with short timers. The
// clock is the harness clock, so a test moves time with h.advance().

const REPO = "scratch-org/scratch-repo";
const SHORT: Partial<LifecycleSettings> = {
  pauseAfterWorkMs: 1_000,
  pauseAfterInteractionMs: 2_000,
  stopAfterMs: 30_000,
  deleteAfterMs: 60_000,
  evictionWindowMs: 5_000,
};

let h: Harness;
afterEach(() => h?.close());

async function setup(
  lifecycle: Partial<LifecycleSettings> = SHORT,
  options: { jobTimeoutMs?: number } = {},
) {
  h = await startServer({ lifecycle, ...options });
  const alice = await activeUser(h, "alice", { admin: true });
  h.github.reach.set("alice-gh", [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await alice.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state") as string;
  await alice.client.req(
    "GET",
    `/api/github/callback?code=alice-gh-oauthcode&state=${state}`,
  );
  await alice.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-test-token-not-real",
  });
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
  });
  expect(project.status).toBe(201);
  const newThread = async () => {
    const reply = await alice.client.req("POST", "/api/threads", {
      projectId: project.body.project.id,
    });
    return reply.body.thread.id as string;
  };
  return { alice, newThread };
}

const send = (user: ActiveUser, threadId: string) =>
  user.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId: crypto.randomUUID(),
    text: "Go",
  });

const turnsOf = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}/turns`)).body.turns;

const lastTurn = async (user: ActiveUser, threadId: string) =>
  (await turnsOf(user, threadId)).at(-1);

const threadOf = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}`)).body.thread;

const huskOf = async (threadId: string) =>
  (
    await h.db.query(
      "SELECT id, state FROM husks WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1",
      [threadId],
    )
  )[0] as { id: string; state: string };

const sweep = () => h.app.services.turns.husks.sweep();

/** A host with jobs recorded, whose capacity counts its husks' sizes. */
async function host(
  options: {
    memoryMiB?: number;
    /** The disk, where each husk that is not deleted uses 20 GiB (#668). Default 1000 GiB free. */
    diskGiB?: number | (() => number);
    /** When false, jobs wait for `agent.completeJobs()`. Default true. */
    autoComplete?: boolean;
    /** Fails a job, as FakeHostAgent's `fail` does. The job is still recorded. */
    fail?: (job: Job) => JobError | undefined;
    /** Fails a spawn's restore, as FakeHostAgent's `failRestore` does. */
    failRestore?: (job: Extract<Job, { kind: "spawn" }>) => string | undefined;
    /** Holds a job until `agent.completeJobs()`, as FakeHostAgent's `hold` does. */
    hold?: (job: Job) => boolean;
  } = {},
) {
  const jobs: Job[] = [];
  /** The resumeSessionId of each turn.start, in order. */
  const resumed: (string | null)[] = [];
  /** The seed of each turn.start, in order, or undefined with none (#1087). */
  const seeds: (TurnStart["seed"] | undefined)[] = [];
  /** The text of each turn.start, by turn ID (#670). */
  const prompts = new Map<string, string>();
  // Set after connect; register asks for capacity before that.
  let husks = new Map<string, HuskState>();
  const states = () => [...husks.values()];
  const disk = () => {
    const total =
      typeof options.diskGiB === "function"
        ? options.diskGiB()
        : options.diskGiB;
    if (total === undefined) return { total: 1000, free: 1000 };
    const used = 20 * states().filter((state) => state !== "deleted").length;
    return { total, free: Math.max(0, total - used) };
  };
  const capacity = (): Capacity => {
    const used = (state: HuskState) =>
      state === "stopped" ? 256 : state === "deleted" ? 0 : 4096;
    const free =
      (options.memoryMiB ?? 63_488) -
      states().reduce((sum, state) => sum + used(state), 0);
    return {
      cpus: { total: 64, free: 64 },
      memoryMiB: {
        total: options.memoryMiB ?? 63_488,
        free: Math.max(0, free),
      },
      diskGiB: disk(),
      gpus: [],
    };
  };
  const connected = await connectHost(h, "host-1", {
    runner: {
      autoComplete: false,
      events: (start) => {
        resumed.push(start.resumeSessionId);
        seeds.push(start.seed);
        prompts.set(start.turnId, start.text);
        return [
          {
            type: "system",
            subtype: "init",
            session_id: "session-abc",
            model: "claude",
          } satisfies ClaudeCodeEvent,
        ];
      },
    },
    host: {
      capacity,
      autoComplete: options.autoComplete,
      fail: (job) => {
        jobs.push(job);
        return options.fail?.(job);
      },
      failRestore: options.failRestore,
      hold: options.hold,
    },
  });
  husks = connected.agent.husks;
  // Turns end only when a test says so, or with finish(). A turn can be
  // running in the database before its runner has it, so tests call
  // finish() on each poll of a wait.
  const finish = () => {
    for (const runner of connected.runners.values()) runner.finishTurns();
  };
  return { ...connected, jobs, resumed, seeds, prompts, finish };
}

const kinds = (jobs: Job[], huskId: string) =>
  jobs
    .filter((job) => "huskId" in job && job.huskId === huskId)
    .map((job) => job.kind);

test("an idle husk pauses on its timers, an open stream keeps it running, and a message wakes it", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  const { id: huskId } = await huskOf(threadId);

  // Past the agent-work timer only: the interaction timer still runs.
  h.advance(1_500);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("running");

  // An open thread page keeps the husk running past both timers.
  const ws = new WebSocket(
    `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
    {
      headers: {
        origin: WEB_ORIGIN,
        cookie: `__Host-hd_session=${alice.client.session}`,
      },
    } as never,
  );
  await new Promise((resolve) => {
    ws.onopen = resolve;
  });
  // The server counts the stream as soon as the socket is open (#139).
  expect(h.app.services.events.watched()).toEqual([threadId]);
  for (let i = 0; i < 3; i++) {
    h.advance(1_500);
    await sweep();
  }
  expect((await huskOf(threadId)).state).toBe("running");
  // The stream's own touch runs on another connection, so it can commit
  // after a sweep's refresh and move the interaction time back. The open
  // stream still keeps the husk running (#326).
  const query = h.db.query.bind(h.db);
  h.db.query = async (text, params) => {
    const rows = await query(text, params);
    if (text.includes("SET last_interaction_at") && text.includes("ANY(")) {
      await query("UPDATE husks SET last_interaction_at = $2 WHERE id = $1", [
        huskId,
        new Date(h.clock.t - 10_000),
      ]);
    }
    return rows as never;
  };
  h.advance(1_500);
  await sweep();
  h.db.query = query;
  expect((await huskOf(threadId)).state).toBe("running");
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);

  ws.close();
  await until(() => h.app.services.events.watched().length === 0);
  h.advance(2_500);
  // A stream that opens after the sweep picks the husk to pause, and before
  // its touch commits, still keeps the husk running (#326).
  let unsubscribe = () => {};
  h.db.query = async (text, params) => {
    // The sweep reads the husk again under the thread's lock.
    if (text.includes("WHERE h.id = $1 AND h.host_id IS NOT NULL")) {
      unsubscribe = h.app.services.events.subscribe(threadId, {
        userId: alice.id,
        member: true,
        sessionId: alice.client.session as string,
        send: () => {},
        close: () => {},
      });
    }
    return query(text, params) as never;
  };
  await sweep();
  h.db.query = query;
  expect((await huskOf(threadId)).state).toBe("running");
  unsubscribe();
  await sweep();
  expect((await huskOf(threadId)).state).toBe("paused");
  expect(fake.agent.husks.get(huskId)).toBe("paused");
  const view = await threadOf(alice, threadId);
  expect(view.husk.state).toBe("paused");
  expect(view.husk.stopsAt).toBe(
    new Date(Date.parse(view.husk.lastUsedAt) + 30_000).toISOString(),
  );

  // A message wakes the paused husk; no new husk.
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn", "pause", "wake"]);
  expect(fake.agent.husks.size).toBe(1);
});

test("a paused husk stops, a stopped one is deleted with its backup kept, and the next husk restores it", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  const { id: first } = await huskOf(threadId);

  h.advance(2_500);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("paused");
  h.advance(20_000);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("paused");
  h.advance(10_000);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");
  expect(fake.agent.backups.has(first)).toBe(true);
  h.advance(20_000);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");
  h.advance(10_000);
  await sweep();
  expect(fake.agent.husks.get(first)).toBe("deleted");
  expect(fake.jobs.filter((job) => job.kind === "delete")).toEqual([
    { kind: "delete", huskId: first, keepBackup: true },
  ]);
  expect(fake.agent.backups.has(first)).toBe(true);

  // The next message makes a new husk on the backup's host, restored.
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const { id: second } = await huskOf(threadId);
  expect(second).not.toBe(first);
  expect(
    fake.jobs.find((job) => job.kind === "spawn" && job.huskId === second),
  ).toMatchObject({ restoreFrom: first });
  expect((await threadOf(alice, threadId)).husk.restored).toBe(true);
  // The restored husk has the session files, so the turn resumes it. The
  // turn.start comes on the host socket after the turn shows running.
  await until(() => fake.resumed.length === 2);
  expect(fake.resumed).toEqual([null, "session-abc"]);
});

test("a message to a stopped husk wakes it and the turn resumes the session (#81)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  const { id: huskId } = await huskOf(threadId);

  // The husk pauses, then stops, on its timers.
  h.advance(2_500);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("paused");
  h.advance(30_000);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");
  expect(fake.agent.husks.get(huskId)).toBe("stopped");

  // A message wakes the same husk; no spawn.
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn", "pause", "stop", "wake"]);
  expect(fake.jobs.filter((job) => job.kind === "spawn")).toHaveLength(1);
  expect((await huskOf(threadId)).id).toBe(huskId);
  expect(fake.agent.husks.get(huskId)).toBe("running");
  // The turn.start comes on the host socket after the turn shows running.
  await until(() => fake.resumed.length === 2);
  expect(fake.resumed).toEqual([null, "session-abc"]);
});

test("a husk reuses its git token across turns, a sweeper pause revokes it, and the woken husk gets a new one (#43)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  /** Runs one turn, takes a write token in it, and ends the turn. */
  const turnWithToken = async () => {
    await send(alice, threadId);
    await until(
      async () => (await lastTurn(alice, threadId))?.status === "running",
    );
    const { id } = await huskOf(threadId);
    const reply = await fake.agent.requestGithubToken(id, {
      repo: REPO,
      permission: "write",
    });
    if (!reply.ok || reply.kind !== "github") throw new Error("no token");
    await until(async () => {
      fake.finish();
      return (await lastTurn(alice, threadId))?.status === "completed";
    });
    return reply.token;
  };
  const gitRevoked = () =>
    h.github.revoked.filter(
      (r) =>
        !h.github.scoped.some(
          (s) => s.permission === "gh" && s.token === r.token,
        ),
    );
  const first = await turnWithToken();
  expect(await turnWithToken()).toBe(first);
  expect(gitRevoked()).toEqual([]);

  h.advance(2_500);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("paused");
  // The pause also revokes the read token of the spawn's clone (#64).
  const clone = h.github.scoped.find((s) => s.permission === "read")?.token;
  expect(gitRevoked()).toHaveLength(2);
  expect(gitRevoked()).toEqual(
    expect.arrayContaining([
      { token: first, identity: "creator" },
      { token: clone, identity: "creator" },
    ]),
  );

  const next = await turnWithToken();
  expect(next).not.toBe(first);
  expect(gitRevoked()).toHaveLength(2);
});

test("a spawn that does not restore the backup clears the Claude Code session, and the thread says so", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  const { id: first } = await huskOf(threadId);
  for (const ms of [2_500, 30_000, 60_000]) {
    h.advance(ms);
    await sweep();
  }
  expect(fake.agent.husks.get(first)).toBe("deleted");
  // The host lost the backup, so the spawn reports restored: false.
  fake.agent.backups.delete(first);
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const { id: second } = await huskOf(threadId);
  expect(
    fake.jobs.find((job) => job.kind === "spawn" && job.huskId === second),
  ).toMatchObject({ restoreFrom: first });
  expect((await threadOf(alice, threadId)).husk.restored).toBe(false);
  // The session ID was cleared before the turn started, so the turn starts
  // a new session. (Its init event then records the new one.)
  await until(() => fake.resumed.length === 2);
  expect(fake.resumed).toEqual([null, null]);
  // The turn rebuilds the session from the transcript, in its own harness
  // (#1087).
  expect(fake.seeds).toEqual([
    undefined,
    {
      fromHarness: "claude-code",
      transcriptRef: expect.stringMatching(/^tr_/),
    },
  ]);
});

test("a spawn after a husk that failed before any turn ran does not say that the agent forgot turns", async () => {
  const { alice, newThread } = await setup();
  const fake = await host({
    fail: failOnce("internal", (job) => job.kind === "spawn"),
  });
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "failed",
  );
  expect((await huskOf(threadId)).state).toBe("failed");
  // No turn ran in the failed husk, so the new husk lost no memory.
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  expect(fake.jobs.filter((job) => job.kind === "spawn")).toHaveLength(2);
  expect((await threadOf(alice, threadId)).husk.restored).toBeNull();
});

test("the sweeper does not delete a husk whose thread has a pending wakeup or an active thread subscription (#771, W5)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  const watched = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  const { id: huskId } = await huskOf(threadId);
  const wakes = h.app.services.wakes;
  const wakeup = await wakes.schedule(
    { userId: alice.id },
    {
      threadId,
      wakeupId: crypto.randomUUID(),
      inSeconds: 30 * 24 * 60 * 60,
      text: "later",
    },
  );
  h.advance(2_500);
  await sweep();
  h.advance(30_000);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");
  expect((await threadOf(alice, threadId)).husk.deletesAt).toBeNull();
  h.advance(120_000);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");
  expect(kinds(fake.jobs, huskId)).not.toContain("delete");

  // A subscription holds it too, when the wakeup goes.
  await wakes.subscribe(
    { userId: alice.id },
    { threadId, watchThreadIds: [watched], expiresInDays: 1 },
  );
  await wakes.cancel({ userId: alice.id }, wakeup.id);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");

  // When the subscription expires, its end wakes the thread one time
  // (#1044). After that turn, nothing holds the husk, so the sweeper
  // deletes it.
  h.advance(24 * 60 * 60_000);
  await wakes.tick();
  await until(async () => {
    await wakes.tick();
    fake.finish();
    const last = await lastTurn(alice, threadId);
    return last?.source?.kind === "wake" && last.status === "completed";
  });
  for (const step of [2_500, 30_000]) {
    h.advance(step);
    await sweep();
  }
  expect((await huskOf(threadId)).state).toBe("stopped");
  expect((await threadOf(alice, threadId)).husk.deletesAt).not.toBeNull();
  h.advance(60_000);
  await sweep();
  expect(fake.agent.husks.get(huskId)).toBe("deleted");
});

test("a husk with a queued or running turn is never paused, stopped, or deleted", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  // A second turn is queued behind the first.
  await send(alice, threadId);
  const { id: huskId } = await huskOf(threadId);
  for (let i = 0; i < 5; i++) {
    h.advance(100_000);
    await sweep();
  }
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);
  await h.app.services.turns.husks.evict(["host-1"], "other");
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);
});

test("with room for two husks, eviction stops the oldest paused husk, then deletes the oldest stopped one, and skips recent interaction", async () => {
  const { alice, newThread } = await setup();
  // Room for two 4 GiB husks, plus 512 MiB.
  const fake = await host({ memoryMiB: 8_704 });
  const [a, b, c, d] = [
    await newThread(),
    await newThread(),
    await newThread(),
    await newThread(),
  ];
  for (const threadId of [a, b]) {
    await send(alice, threadId);
    await until(
      async () => (await lastTurn(alice, threadId))?.status === "running",
    );
    await until(async () => {
      fake.finish();
      return (await lastTurn(alice, threadId))?.status === "completed";
    });
    h.advance(100);
  }
  h.advance(10_000);
  await sweep();
  const huskA = (await huskOf(a)).id;
  const huskB = (await huskOf(b)).id;
  expect(fake.agent.husks.get(huskA)).toBe("paused");
  expect(fake.agent.husks.get(huskB)).toBe("paused");
  // A terminal or portal use of b, so b is in the eviction window.
  await h.app.services.turns.husks.touch(b);
  // So that c's later use is not at the same time as b's.
  h.advance(100);

  // c has no room: the oldest paused husk (a) stops, then c starts.
  await send(alice, c);
  await until(async () => (await lastTurn(alice, c))?.status === "running");
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, c))?.status === "completed";
  });
  expect(fake.agent.husks.get(huskA)).toBe("stopped");
  expect(fake.agent.husks.get(huskB)).toBe("paused");

  // d has no room: b is in the window and c was just used, so the stopped
  // a is deleted. That frees no memory, so d waits for room.
  await send(alice, d);
  await until(async () => fake.agent.husks.get(huskA) === "deleted");
  await until(async () => (await lastTurn(alice, d))?.waiting === "room");
  await h.app.services.turns.idle();
  expect(fake.jobs.find((job) => job.kind === "delete")).toEqual({
    kind: "delete",
    huskId: huskA,
    keepBackup: true,
  });
  expect(fake.agent.husks.get(huskB)).toBe("paused");
  expect((await lastTurn(alice, d)).status).toBe("queued");

  // After the window, the sweep tries again: b, the oldest paused husk,
  // stops, and d starts with no new message.
  h.advance(10_000);
  await sweep();
  await until(async () => (await lastTurn(alice, d))?.status === "running");
  expect(fake.agent.husks.get(huskB)).toBe("stopped");
  expect((await lastTurn(alice, d)).waiting).toBeNull();
});

/**
 * Holds each statement outside a transaction whose text has `match`, until
 * `release()`. A held statement shows what another connection sees while the
 * server's work waits for the database, as on a busy machine.
 */
function holdStatements(match: string) {
  const query = h.db.query.bind(h.db);
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = 0;
  h.db.query = (async (text: string, params?: unknown[]) => {
    if (text.includes(match)) {
      held++;
      await released;
    }
    return query(text, params);
  }) as typeof h.db.query;
  return { release, held: () => held };
}

test("a turn's end and its husk's work time commit together, so a sweep after the end does not pause the husk (#293)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await h.app.services.turns.idle();
  // Past both pause timers, counted from the send.
  h.advance(3_000);
  const hold = holdStatements("SET last_work_at");
  try {
    await until(async () => {
      fake.finish();
      return (await lastTurn(alice, threadId))?.status === "completed";
    });
    // The turn just ended, so its husk did agent work now.
    await sweep();
    expect((await huskOf(threadId)).state).toBe("running");
    expect(hold.held()).toBe(0);
  } finally {
    hold.release();
  }
});

test("a turn starts when its eviction makes room before the turn is marked as waiting for room (#293)", async () => {
  const { alice, newThread } = await setup();
  // Room for one 4 GiB husk, plus 512 MiB.
  const fake = await host({ memoryMiB: 4_608 });
  const [a, b] = [await newThread(), await newThread()];
  await pausedThread(alice, a, fake);
  h.advance(10_000);
  await sweep();
  const huskA = (await huskOf(a)).id;
  expect(fake.agent.husks.get(huskA)).toBe("paused");

  // b has no room, so its pump stops a. The pump marks b's turn as waiting
  // for room only after the stop and the capacity report kicked the
  // waiting turns.
  const query = h.db.query.bind(h.db);
  const roomReads: Promise<unknown>[] = [];
  const hold = holdStatements("UPDATE turns SET waiting");
  const held = h.db.query;
  h.db.query = ((text: string, params?: unknown[]) => {
    // The read of the turns that wait for room, in kickWaiting.
    const roomRead = text.includes("waiting = $1") && params?.[0] === "room";
    const result = roomRead ? query(text, params) : held(text, params);
    if (roomRead) roomReads.push(result);
    return result;
  }) as typeof h.db.query;
  try {
    await send(alice, b);
    // One kick from a's husk.state, one from the capacity report.
    await until(() => hold.held() === 1 && roomReads.length >= 2);
    await Promise.all(roomReads);
    expect(fake.agent.husks.get(huskA)).toBe("stopped");
  } finally {
    hold.release();
  }
  // With no sweep and no new capacity report, b starts.
  await until(async () => (await lastTurn(alice, b))?.status === "running");
});

test("a sender at the cap waits with cap, holds no room, and starts when the first turn ends", async () => {
  const { alice, newThread } = await setup();
  const set = await alice.client.req(
    "PUT",
    `/api/admin/users/${alice.id}/max-concurrent-turns`,
    { maxConcurrentTurns: 1 },
  );
  expect(set.status).toBe(200);
  const fake = await host();
  const [first, second] = [await newThread(), await newThread()];
  await send(alice, first);
  await until(async () => (await lastTurn(alice, first))?.status === "running");
  await send(alice, second);
  await until(async () => (await lastTurn(alice, second))?.waiting === "cap");
  await h.app.services.turns.idle();
  expect((await lastTurn(alice, second)).status).toBe("queued");
  // No husk for the second thread: the turn holds no host room.
  expect(fake.agent.husks.size).toBe(1);
  expect(
    await h.db.query("SELECT 1 FROM husks WHERE thread_id = $1", [second]),
  ).toHaveLength(0);

  // End only the first thread's turn, and only once. A repeated finish() of
  // every runner would also end the second turn after it starts, and the
  // test would never see it "running".
  const firstHusk = fake.runnerFor((await huskOf(first)).id);
  await until(async () => firstHusk.running.size === 1);
  firstHusk.finishTurns();
  await until(
    async () => (await lastTurn(alice, first))?.status === "completed",
  );
  await until(
    async () => (await lastTurn(alice, second))?.status === "running",
  );
  expect((await lastTurn(alice, second)).waiting).toBeNull();
  expect(fake.agent.husks.size).toBe(2);
});

test("a turn that waits for room starts when a capacity message shows room", async () => {
  const { alice, newThread } = await setup();
  let room = false;
  const full: Capacity = {
    cpus: { total: 8, free: 0 },
    memoryMiB: { total: 8192, free: 0 },
    diskGiB: { total: 100, free: 0 },
    gpus: [],
  };
  const fake = await connectHost(h, "host-1", {
    host: {
      capacity: () =>
        room
          ? {
              ...full,
              cpus: { total: 8, free: 8 },
              memoryMiB: { total: 8192, free: 8192 },
              diskGiB: { total: 100, free: 100 },
            }
          : full,
    },
  });
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.waiting === "room",
  );
  expect(fake.agent.husks.size).toBe(0);
  room = true;
  (fake.agent as unknown as { sendCapacity(): void }).sendCapacity();
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "completed",
  );
  expect(fake.agent.husks.size).toBe(1);
});

test("a thread delete sends delete without keepBackup, also for a husk the sweeper deleted", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  const { id: huskId } = await huskOf(threadId);
  for (const ms of [2_500, 30_000, 60_000]) {
    h.advance(ms);
    await sweep();
  }
  expect(fake.agent.husks.get(huskId)).toBe("deleted");
  expect(fake.agent.backups.has(huskId)).toBe(true);

  expect(
    (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
  ).toBe(204);
  await until(() => !fake.agent.backups.has(huskId));
  expect(fake.jobs.filter((job) => job.kind === "delete").at(-1)).toEqual({
    kind: "delete",
    huskId,
  });
});

/** Fails the first job that `match` accepts, with `code`. */
const failOnce = (code: JobError["code"], match: (job: Job) => boolean) => {
  let done = false;
  return (job: Job): JobError | undefined => {
    if (done || !match(job)) return undefined;
    done = true;
    return { code, message: `test ${code}` };
  };
};

/** Runs a turn to completion, then sweeps until the husk is paused. */
async function pausedThread(
  alice: ActiveUser,
  threadId: string,
  fake: Awaited<ReturnType<typeof host>>,
) {
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  await h.app.services.turns.idle();
}

test("a capped turn starts when the sender's other start fails", async () => {
  const { alice, newThread } = await setup();
  await alice.client.req(
    "PUT",
    `/api/admin/users/${alice.id}/max-concurrent-turns`,
    { maxConcurrentTurns: 1 },
  );
  const [first, second] = [await newThread(), await newThread()];
  const fake = await host({
    autoComplete: false,
    fail: failOnce("internal", (job) => job.kind === "spawn"),
  });
  // A ready template, so the first job is the spawn, not a template build.
  const [project] = await h.db.query<{ id: string }>("SELECT id FROM projects");
  await readyTemplate(h, project?.id as string, "host-1");
  // The first spawn waits on the host, so it holds the only slot.
  await send(alice, first);
  await until(() => fake.agent.runningJobIds.length === 1);
  await send(alice, second);
  await until(async () => (await lastTurn(alice, second))?.waiting === "cap");
  fake.agent.completeJobs();
  await until(async () => (await lastTurn(alice, first))?.status === "failed");
  // With no new message, the second turn gets the free slot and runs.
  await until(async () => {
    fake.agent.completeJobs();
    return (await lastTurn(alice, second))?.status === "running";
  });
  expect(fake.jobs.filter((job) => job.kind === "spawn")).toHaveLength(2);
});

test("a cap raised by an admin starts the turns that wait for it", async () => {
  const { alice, newThread } = await setup();
  await alice.client.req(
    "PUT",
    `/api/admin/users/${alice.id}/max-concurrent-turns`,
    { maxConcurrentTurns: 1 },
  );
  await host();
  const [first, second] = [await newThread(), await newThread()];
  await send(alice, first);
  await until(async () => (await lastTurn(alice, first))?.status === "running");
  await send(alice, second);
  await until(async () => (await lastTurn(alice, second))?.waiting === "cap");
  const set = await alice.client.req(
    "PUT",
    `/api/admin/users/${alice.id}/max-concurrent-turns`,
    { maxConcurrentTurns: 2 },
  );
  expect(set.body).toEqual({
    maxConcurrentTurns: 2,
    defaultMaxConcurrentTurns: 2,
  });
  // The first turn still runs; the second starts beside it.
  await until(
    async () => (await lastTurn(alice, second))?.status === "running",
  );
  expect((await lastTurn(alice, first)).status).toBe("running");
});

test("a failed spawn does not hide the thread's backup from the next spawn", async () => {
  const { alice, newThread } = await setup();
  let failNext: ((job: Job) => JobError | undefined) | undefined;
  const fake = await host({ fail: (job) => failNext?.(job) });
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: first } = await huskOf(threadId);
  for (const ms of [2_500, 30_000, 60_000]) {
    h.advance(ms);
    await sweep();
  }
  expect(fake.agent.husks.get(first)).toBe("deleted");

  // The next spawn fails, so the thread's newest husk is a failed one.
  failNext = failOnce("internal", (job) => job.kind === "spawn");
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "failed",
  );
  // The spawn after it still restores the first husk's backup.
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const spawns = fake.jobs.filter((job) => job.kind === "spawn");
  expect(spawns).toHaveLength(3);
  expect(spawns[1]).toMatchObject({ restoreFrom: first });
  expect(spawns[2]).toMatchObject({ restoreFrom: first });
  expect((await threadOf(alice, threadId)).husk.restored).toBe(true);
  await until(() => fake.resumed.length === 2);
  expect(fake.resumed).toEqual([null, "session-abc"]);
});

test("a spawn that fails with no-capacity drops its husk, evicts an idle husk, and starts", async () => {
  const { alice, newThread } = await setup();
  // The host reports room, but refuses the second spawn once.
  let spawns = 0;
  const fake = await host({
    fail: (job) =>
      job.kind === "spawn" && ++spawns === 2
        ? { code: "no-capacity", message: "test no-capacity" }
        : undefined,
  });
  const [a, b] = [await newThread(), await newThread()];
  await pausedThread(alice, a, fake);
  h.advance(10_000);
  await sweep();
  const huskA = (await huskOf(a)).id;
  expect(fake.agent.husks.get(huskA)).toBe("paused");

  await send(alice, b);
  // The stop of a sends a capacity report, which starts b again.
  await until(async () => (await lastTurn(alice, b))?.status === "running");
  expect(fake.agent.husks.get(huskA)).toBe("stopped");
  const rows = await h.db.query(
    "SELECT state FROM husks WHERE thread_id = $1 ORDER BY created_at",
    [b],
  );
  // The refused husk row is gone; only the husk that runs is left.
  expect(rows.map((row) => row.state)).toEqual(["running"]);
  expect(fake.jobs.filter((job) => job.kind === "spawn")).toHaveLength(3);
});

test("a spawn that fails with no-capacity gives back its room without a capacity report (#446)", async () => {
  const { alice, newThread } = await setup();
  // Room for one husk. The host refuses the first spawn before it makes
  // anything, as its awake-count guard does, and sends no capacity report.
  let spawns = 0;
  const fake = await host({
    memoryMiB: 6000,
    fail: (job) =>
      job.kind === "spawn" && ++spawns === 1
        ? { code: "no-capacity", message: "test no-capacity" }
        : undefined,
  });
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.waiting === "room",
  );
  // A kick without a capacity report, such as from another husk's state.
  h.app.services.turns.kickWaiting();
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status !== "queued";
  });
  expect(fake.jobs.filter((job) => job.kind === "spawn")).toHaveLength(2);
});

test("with a running count, a refused spawn or wake pauses the idle running husk with the oldest use, never one with a running turn (#408)", async () => {
  const { alice, newThread } = await setup();
  // Three turns at once, so the turn cap does not hold one back.
  await alice.client.req(
    "PUT",
    `/api/admin/users/${alice.id}/max-concurrent-turns`,
    { maxConcurrentTurns: 3 },
  );
  // The host agent's guard for a running count of 1: two husks can be awake.
  let awake = () => 0;
  const fake = await host({
    fail: (job) =>
      (job.kind === "spawn" || job.kind === "wake") && awake() >= 2
        ? {
            code: "no-capacity",
            message: "test awake limit",
            reason: "awake-limit",
          }
        : undefined,
  });
  awake = () =>
    [...fake.agent.husks.values()].filter((state) => state === "running")
      .length;
  const endTurn = async (threadId: string) => {
    const huskId = (await huskOf(threadId)).id;
    await until(async () => {
      fake.runners.get(huskId)?.finishTurns();
      return (await lastTurn(alice, threadId))?.status === "completed";
    });
  };
  const [busy, idle, next] = [
    await newThread(),
    await newThread(),
    await newThread(),
  ];
  // busy has the oldest use, but its turn runs.
  await send(alice, busy);
  await until(async () => (await lastTurn(alice, busy))?.status === "running");
  h.advance(100);
  await send(alice, idle);
  await until(async () => (await lastTurn(alice, idle))?.status === "running");
  await endTurn(idle);
  // Out of the eviction window, with no sweep.
  h.advance(10_000);
  const busyHusk = (await huskOf(busy)).id;
  const idleHusk = (await huskOf(idle)).id;

  // next's spawn is refused: idle pauses, and next starts.
  await send(alice, next);
  await until(async () => (await lastTurn(alice, next))?.status === "running");
  const nextHusk = (await huskOf(next)).id;
  expect(fake.agent.husks.get(idleHusk)).toBe("paused");
  expect(fake.agent.husks.get(busyHusk)).toBe("running");
  // A stop of a paused husk frees no awake slot, so none ran.
  expect(fake.jobs.some((job) => job.kind === "stop")).toBe(false);

  // idle's wake is refused while busy and next run turns: nothing can
  // pause, so the turn waits for room.
  await send(alice, idle);
  await until(async () => (await lastTurn(alice, idle))?.waiting === "room");
  expect(fake.agent.husks.get(idleHusk)).toBe("paused");
  expect(fake.agent.husks.get(nextHusk)).toBe("running");

  // next's turn ends. After the window, the next try of the waiting turn
  // pauses next, and idle wakes and runs its turn.
  await endTurn(next);
  h.advance(10_000);
  h.app.services.turns.capacityReported("host-1");
  await until(async () => (await lastTurn(alice, idle))?.status === "running");
  expect(fake.agent.husks.get(nextHusk)).toBe("paused");
  expect(fake.agent.husks.get(idleHusk)).toBe("running");
  expect(kinds(fake.jobs, busyHusk)).toEqual(["spawn"]);
  expect(fake.jobs.some((job) => job.kind === "stop")).toBe(false);
});

test("an eviction that picked an idle running husk does not pause it if a turn queued before the eviction got the thread's lock (#408)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: huskId } = await huskOf(threadId);
  expect(fake.agent.husks.get(huskId)).toBe("running");
  // Out of the eviction window, with no sweep.
  h.advance(10_000);
  const turns = h.app.services.turns as unknown as {
    withThread(threadId: string, fn: () => Promise<unknown>): Promise<unknown>;
  };
  let release!: () => void;
  const held = turns.withThread(
    threadId,
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  // The eviction picks the idle husk, then waits for the thread's lock.
  await h.app.services.turns.husks.evict(["host-1"], "other", true);
  // A turn queues while the lock is held.
  await send(alice, threadId);
  await until(async () => (await turnsOf(alice, threadId)).length === 2);
  // The message touched the husk. Past the window again, so only the
  // queued turn keeps the eviction from the pause.
  h.advance(10_000);
  release();
  await held;
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);
  expect(fake.agent.husks.get(huskId)).toBe("running");
});

test("ensureAwake wakes a paused husk, and a wake with no-capacity evicts and returns nothing", async () => {
  const { alice, newThread } = await setup();
  let failNext: ((job: Job) => JobError | undefined) | undefined;
  const fake = await host({ fail: (job) => failNext?.(job) });
  const [a, b] = [await newThread(), await newThread()];
  await pausedThread(alice, a, fake);
  h.advance(100);
  await pausedThread(alice, b, fake);
  h.advance(10_000);
  await sweep();
  const huskA = (await huskOf(a)).id;
  const huskB = (await huskOf(b)).id;
  expect(fake.agent.husks.get(huskA)).toBe("paused");
  expect(fake.agent.husks.get(huskB)).toBe("paused");
  const husks = h.app.services.turns.husks;

  // The host has no room to wake b: a, the other idle husk, stops.
  failNext = failOnce("no-capacity", (job) => job.kind === "wake");
  expect(await husks.ensureAwake(b)).toBeUndefined();
  await until(() => fake.agent.husks.get(huskA) === "stopped");
  expect(fake.agent.husks.get(huskB)).toBe("paused");

  // The next call wakes b, and touches it.
  h.advance(1_000);
  expect(await husks.ensureAwake(b)).toEqual({
    huskId: huskB,
    hostId: "host-1",
  });
  expect(fake.agent.husks.get(huskB)).toBe("running");
  const view = (await threadOf(alice, b)).husk;
  expect(view.state).toBe("running");
  expect(view.lastUsedAt).toBe(new Date(h.clock.t).toISOString());
  // A running husk comes back as it is, with no new job.
  const jobs = fake.jobs.length;
  expect(await husks.ensureAwake(b)).toEqual({
    huskId: huskB,
    hostId: "host-1",
  });
  expect(fake.jobs.length).toBe(jobs);
});

/**
 * A thread whose first husk was deleted with its backup kept, and whose next
 * turn failed to restore it twice.
 */
async function blockedThread(
  options: { fail?: (job: Job) => JobError | undefined } = {},
) {
  const { alice, newThread } = await setup();
  let restoreBroken = false;
  const fake = await host({
    fail: options.fail,
    failRestore: () => (restoreBroken ? RESTORE_ERROR : undefined),
  });
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: first } = await huskOf(threadId);
  for (const ms of [2_500, 30_000, 60_000]) {
    h.advance(ms);
    await sweep();
  }
  expect(fake.agent.husks.get(first)).toBe("deleted");
  restoreBroken = true;
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "failed",
  );
  const fixRestore = () => {
    restoreBroken = false;
  };
  return { alice, fake, threadId, first, fixRestore };
}

test("a failed restore spawns one more time with a new husk, then blocks the thread, and the next turn fails with no spawn", async () => {
  const { alice, fake, threadId, first } = await blockedThread();
  const reason = restoreFailedReason(STORED_ERROR);
  const spawns = fake.jobs.filter((job) => job.kind === "spawn");
  // The first husk's spawn, then the restore and its one retry.
  expect(spawns).toHaveLength(3);
  expect(spawns[1]).toMatchObject({ restoreFrom: first });
  expect(spawns[2]).toMatchObject({ restoreFrom: first });
  const [, retryA, retryB] = spawns as Extract<Job, { kind: "spawn" }>[];
  expect(retryA?.huskId).not.toBe(retryB?.huskId);
  // Each failed husk is deleted, so it holds no room; the backup stays.
  for (const spawn of [retryA, retryB]) {
    expect(fake.agent.husks.get(spawn?.huskId as string)).toBe("deleted");
    expect(fake.jobs).toContainEqual({
      kind: "delete",
      huskId: spawn?.huskId as string,
    });
  }
  expect(fake.agent.backups.has(first)).toBe(true);
  expect((await lastTurn(alice, threadId)).reason).toBe(reason);
  const thread = await threadOf(alice, threadId);
  expect(thread.restoreFailed).toEqual({
    message: STORED_ERROR,
    at: new Date(h.clock.t).toISOString(),
  });
  expect(thread.notices).toEqual([]);

  // The host remembers each husk ID, so a retry with the same husk ID could
  // not work: it fails with invalid-state, and the backup stays.
  const again = await h.app.services.hub.jobs.run(
    "host-1",
    `test-spawn-again:${retryA?.huskId}`,
    retryA as Job,
  );
  expect(again).toMatchObject({
    ok: false,
    error: { code: "invalid-state" },
  });
  expect(fake.agent.backups.has(first)).toBe(true);

  // While the thread is blocked, a turn fails at once and sends no spawn.
  const jobs = fake.jobs.length;
  await send(alice, threadId);
  await until(async () => {
    const turns = await turnsOf(alice, threadId);
    return turns.length === 3 && turns[2].status === "failed";
  });
  expect((await lastTurn(alice, threadId)).reason).toBe(reason);
  await h.app.services.turns.idle();
  expect(fake.jobs.length).toBe(jobs);
});

test("Start fresh by any member deletes the backup, clears the block and the session, and the next turn spawns with no restore", async () => {
  const { alice, fake, threadId, first } = await blockedThread();
  const bob = await activeUser(h, "bob");
  const carol = await activeUser(h, "carol");
  await alice.client.req("POST", `/api/threads/${threadId}/members`, {
    username: "bob",
  });
  const startFresh = (user: ActiveUser, options = {}) =>
    user.client.req(
      "POST",
      `/api/threads/${threadId}/start-fresh`,
      {},
      options,
    );

  // Not a member: 404, as on other thread routes. No CSRF token: 403.
  const outsider = await startFresh(carol);
  expect(outsider.status).toBe(404);
  expect((await startFresh(bob, { csrf: null })).body.error.code).toBe(
    "csrf-invalid",
  );
  expect(fake.agent.backups.has(first)).toBe(true);

  h.advance(1_000);
  expect((await startFresh(bob)).status).toBe(204);
  expect(fake.jobs.filter((job) => job.kind === "delete").at(-1)).toEqual({
    kind: "delete",
    huskId: first,
  });
  expect(fake.agent.backups.has(first)).toBe(false);
  const thread = await threadOf(alice, threadId);
  expect(thread.restoreFailed).toBeNull();
  expect(thread.notices).toEqual([
    {
      message: expect.stringContaining("bob chose Start fresh"),
      kind: null,
      at: new Date(h.clock.t).toISOString(),
    },
  ]);
  const [row] = await h.db.query(
    "SELECT claude_session_id FROM threads WHERE id = $1",
    [threadId],
  );
  expect(row?.claude_session_id).toBeNull();

  const second = await startFresh(alice);
  expect(second.status).toBe(409);
  expect(second.body.error.code).toBe("not-blocked");

  // The next turn spawns a new husk with no restore and a new session.
  const starts = fake.seeds.length;
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const spawn = fake.jobs.filter((job) => job.kind === "spawn").at(-1);
  expect(spawn).not.toHaveProperty("restoreFrom");
  // The person chose a new session: no seed from the transcript (#1087).
  await until(() => fake.seeds.length === starts + 1);
  expect(fake.resumed.at(-1)).toBeNull();
  expect(fake.seeds.at(-1)).toBeUndefined();
});

test("Start fresh keeps the block and returns 502 when the backup delete fails", async () => {
  let failNext: ((job: Job) => JobError | undefined) | undefined;
  const { alice, fake, threadId, first } = await blockedThread({
    fail: (job) => failNext?.(job),
  });
  failNext = failOnce("internal", (job) => job.kind === "delete");
  const reply = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/start-fresh`,
    {},
  );
  expect(reply.status).toBe(502);
  expect(reply.body.error.code).toBe("backup-delete-failed");
  expect(fake.agent.backups.has(first)).toBe(true);
  expect((await threadOf(alice, threadId)).restoreFailed).not.toBeNull();
  const [row] = await h.db.query(
    "SELECT backup_host_id FROM husks WHERE id = $1",
    [first],
  );
  expect(row?.backup_host_id).toBe("host-1");

  // A second try sends the delete again, and works.
  const retry = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/start-fresh`,
    {},
  );
  expect(retry.status).toBe(204);
  expect(fake.agent.backups.has(first)).toBe(false);
});

const retryRestore = (user: ActiveUser, threadId: string, options = {}) =>
  user.client.req(
    "POST",
    `/api/threads/${threadId}/retry-restore`,
    {},
    options,
  );

test("Retry restore by any member clears the block, keeps the backup and the session, and the next turn restores the backup (#739)", async () => {
  const { alice, fake, threadId, first, fixRestore } = await blockedThread();
  const bob = await activeUser(h, "bob");
  const carol = await activeUser(h, "carol");
  await alice.client.req("POST", `/api/threads/${threadId}/members`, {
    username: "bob",
  });
  const [before] = await h.db.query(
    "SELECT claude_session_id FROM threads WHERE id = $1",
    [threadId],
  );
  expect(before?.claude_session_id).toBe("session-abc");

  // Not a member: 404, as on other thread routes. No CSRF token: 403.
  expect((await retryRestore(carol, threadId)).status).toBe(404);
  expect(
    (await retryRestore(bob, threadId, { csrf: null })).body.error.code,
  ).toBe("csrf-invalid");
  expect((await threadOf(alice, threadId)).restoreFailed).not.toBeNull();

  h.advance(1_000);
  const deletes = fake.jobs.filter((job) => job.kind === "delete").length;
  expect((await retryRestore(bob, threadId)).status).toBe(204);
  // No delete job: the backup stays, and so does the session.
  expect(fake.jobs.filter((job) => job.kind === "delete")).toHaveLength(
    deletes,
  );
  expect(fake.agent.backups.has(first)).toBe(true);
  const thread = await threadOf(alice, threadId);
  expect(thread.restoreFailed).toBeNull();
  expect(thread.notices).toEqual([
    {
      message: "bob retried the restore.",
      kind: null,
      at: new Date(h.clock.t).toISOString(),
    },
  ]);
  const [row] = await h.db.query(
    "SELECT claude_session_id, restore_retried_at FROM threads WHERE id = $1",
    [threadId],
  );
  expect(row).toEqual({
    claude_session_id: "session-abc",
    restore_retried_at: null,
  });

  const second = await retryRestore(alice, threadId);
  expect(second.status).toBe(409);
  expect(second.body.error.code).toBe("not-blocked");

  // The cause is fixed: the next turn restores the backup and resumes.
  fixRestore();
  const spawns = fake.jobs.filter((job) => job.kind === "spawn").length;
  const starts = fake.resumed.length;
  await send(alice, threadId);
  // The turn.start comes on the host socket after the turn shows running.
  await until(() => fake.resumed.length === starts + 1);
  const spawned = fake.jobs.filter((job) => job.kind === "spawn");
  expect(spawned).toHaveLength(spawns + 1);
  expect(spawned.at(-1)).toMatchObject({ restoreFrom: first });
  expect(fake.resumed.at(-1)).toBe("session-abc");
  const restored = await threadOf(alice, threadId);
  expect(restored.restoreFailed).toBeNull();
  expect(restored.husk.restored).toBe(true);
});

test("Retry restore when the restore fails again blocks the thread again (#739)", async () => {
  const { alice, fake, threadId, first } = await blockedThread();
  const spawns = fake.jobs.filter((job) => job.kind === "spawn").length;
  expect((await retryRestore(alice, threadId)).status).toBe(204);
  h.advance(1_000);
  await send(alice, threadId);
  await until(async () => {
    const turns = await turnsOf(alice, threadId);
    return turns.length === 3 && turns[2].status === "failed";
  });
  // The restore and its one retry, both from the kept backup.
  const spawned = fake.jobs.filter((job) => job.kind === "spawn").slice(spawns);
  expect(spawned).toHaveLength(2);
  for (const spawn of spawned) {
    expect(spawn).toMatchObject({ restoreFrom: first });
  }
  expect((await lastTurn(alice, threadId)).reason).toBe(
    restoreFailedReason(STORED_ERROR),
  );
  expect((await threadOf(alice, threadId)).restoreFailed).toEqual({
    message: STORED_ERROR,
    at: new Date(h.clock.t).toISOString(),
  });
  expect(fake.agent.backups.has(first)).toBe(true);

  // The thread is blocked again: a retry works again.
  expect((await retryRestore(alice, threadId)).status).toBe(204);
});

test("a Retry restore and a Start fresh, or two retries, at the same time give one result (#739)", async () => {
  const { alice, fake, threadId, first } = await blockedThread();
  const notices = async () =>
    (await threadOf(alice, threadId)).notices.map(
      (n: { message: string }) => n.message,
    );

  const [a, b] = await Promise.all([
    retryRestore(alice, threadId),
    retryRestore(alice, threadId),
  ]);
  expect([a.status, b.status].sort()).toEqual([204, 409]);
  expect([a, b].find((r) => r.status === 409)?.body.error.code).toBe(
    "not-blocked",
  );
  expect(await notices()).toEqual(["alice retried the restore."]);

  // Block it again. Start fresh holds the lock while the host deletes the
  // backup; a retry in that time waits for it, then finds no block.
  await h.db.query(
    "UPDATE threads SET restore_failed_at = $2, restore_failed_message = 'x' WHERE id = $1",
    [threadId, new Date(h.clock.t)],
  );
  // The fake's jobs then wait for completeJobs().
  const agent = fake.agent as unknown as {
    options: { autoComplete?: boolean };
    running: Map<string, unknown>;
  };
  agent.options.autoComplete = false;
  const fresh = alice.client.req(
    "POST",
    `/api/threads/${threadId}/start-fresh`,
    {},
  );
  await until(() => agent.running.size > 0);
  let retried = false;
  const retry = retryRestore(alice, threadId).then((reply) => {
    retried = true;
    return reply;
  });
  // Time for the retry to run, if no lock held it.
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
  expect(retried).toBe(false);
  agent.options.autoComplete = true;
  fake.agent.completeJobs();
  expect((await fresh).status).toBe(204);
  const loser = await retry;
  expect(loser.status).toBe(409);
  expect(loser.body.error.code).toBe("not-blocked");
  expect((await threadOf(alice, threadId)).restoreFailed).toBeNull();
  expect(fake.agent.backups.has(first)).toBe(false);
  expect(await notices()).toEqual([
    "alice retried the restore.",
    expect.stringContaining("alice chose Start fresh"),
  ]);
});

test("the retry_restore tool has the rules of the route, and writes an audit row (#739)", async () => {
  const { alice, threadId } = await blockedThread();
  const carol = await activeUser(h, "carol");
  const tool = (userId: string, args: unknown) =>
    callTool(
      mcpTools(h.app.services),
      {
        userId,
        scope: "send",
        tokenId: "test-token-id",
        tokenName: "test-token",
      },
      "retry_restore",
      args,
      () => {},
    );
  expect((await tool(carol.id, { threadId })).structuredContent).toMatchObject({
    error: { code: "not-found" },
  });
  const done = await tool(alice.id, { threadId });
  expect(done.isError).toBeFalsy();
  expect(done.structuredContent).toMatchObject({
    thread: { id: threadId, restoreFailed: null },
  });
  expect((await tool(alice.id, { threadId })).structuredContent).toMatchObject({
    error: { code: "not-blocked" },
  });
  const audit = await h.db.query(
    "SELECT action, details FROM audit_log WHERE action = 'mcp.restore-retried'",
  );
  expect(audit).toEqual([
    {
      action: "mcp.restore-retried",
      details: { tokenId: "test-token-id", threadId },
    },
  ]);
  const notices = (await threadOf(alice, threadId)).notices;
  expect(notices.map((n: { message: string }) => n.message)).toEqual([
    "alice retried the restore.",
  ]);
});

/**
 * A thread whose first husk was deleted with its backup kept. Each restore
 * then fails, and the first `noRoom` restore spawns after the first failure
 * fail with no-capacity, so the retry waits for room.
 */
async function retryWaitsForRoom(noRoom: number) {
  const { alice, newThread } = await setup();
  const state = { broken: false, failures: 0, noRoom: 0 };
  const fake = await host({
    fail: (job) => {
      if (
        job.kind === "spawn" &&
        job.restoreFrom &&
        state.failures > 0 &&
        state.noRoom > 0
      ) {
        state.noRoom--;
        return { code: "no-capacity", message: "test no-capacity" };
      }
      return undefined;
    },
    failRestore: () => {
      if (!state.broken) return undefined;
      state.failures++;
      return "test restore broke";
    },
  });
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  for (const ms of [2_500, 30_000, 60_000]) {
    h.advance(ms);
    await sweep();
  }
  state.broken = true;
  state.noRoom = noRoom;
  await send(alice, threadId);
  return { alice, fake, threadId, state };
}

test("a retry that waits for room still counts as the one retry", async () => {
  const { alice, threadId, state } = await retryWaitsForRoom(1);
  await until(async () => {
    h.app.services.turns.kickWaiting();
    return (await lastTurn(alice, threadId))?.status === "failed";
  });
  await h.app.services.turns.idle();
  expect(state.noRoom).toBe(0);
  expect(state.failures).toBe(2);
  expect((await threadOf(alice, threadId)).restoreFailed).toMatchObject({
    message: "test restore broke",
  });
});

test("the first restore failure survives a server restart", async () => {
  const { alice, threadId, state } = await retryWaitsForRoom(1_000);
  await until(
    async () => (await lastTurn(alice, threadId))?.waiting === "room",
  );
  const old = h.app.services.turns;
  await old.idle();
  expect(state.failures).toBe(1);
  // The restart: the old server does no more work, and a new one with no
  // memory of the thread reads the same database.
  old.kick = () => {};
  const s = h.app.services;
  const restarted = new Turns({
    db: s.db,
    box: s.box,
    hub: s.hub,
    events: s.events,
    log: s.log,
    github: s.github,
    githubConnections: undefined as never,
    settings: s.config.lifecycle,
    agentLimits: s.config.agentLimits,
    templates: s.templates,
    secretValues: (threadId) => s.secrets.valuesFor(threadId),
    now: s.now,
  });
  try {
    state.noRoom = 0;
    restarted.kick(threadId);
    await until(
      async () => (await lastTurn(alice, threadId))?.status === "failed",
    );
    await restarted.idle();
    expect(state.failures).toBe(2);
    expect((await threadOf(alice, threadId)).restoreFailed).not.toBeNull();
  } finally {
    restarted.close();
  }
});

test("the sweeper skips a sweep while the previous sweep runs", async () => {
  await setup({ ...SHORT, sweepIntervalMs: 5 });
  const husks = h.app.services.turns.husks;
  let calls = 0;
  let release = () => {};
  // A slow sweep, as when a host is slow to answer a lifecycle job.
  husks.sweep = () => {
    calls++;
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  husks.startSweeper();
  await until(() => calls === 1);
  // About 20 intervals pass while the first sweep runs.
  await Bun.sleep(100);
  expect(calls).toBe(1);
  release();
  // The next interval after the first sweep ends starts a sweep again.
  await until(() => calls === 2);
  husks.close();
});

// #667: a husk whose threads are all archived is deleted after
// `archivedDeleteAfterMs`, not `deleteAfterMs`. With these timers, an
// archived husk stops at 30 s and is deleted at 35 s; any other husk is
// deleted at 60 s.
const ARCHIVED: Partial<LifecycleSettings> = {
  ...SHORT,
  archivedDeleteAfterMs: 35_000,
};

/** A thread with one completed turn and a running husk. */
async function workedThread(
  alice: ActiveUser,
  threadId: string,
  fake: Awaited<ReturnType<typeof host>>,
) {
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  return (await huskOf(threadId)).id;
}

async function archive(alice: ActiveUser, threadId: string) {
  const reply = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/archive`,
    {},
  );
  expect(reply.status).toBe(200);
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Waits until the work queued on the thread's lock, such as a pause, ends. */
const lockFree = (threadId: string) =>
  (
    h.app.services.turns as unknown as {
      withThread(
        threadId: string,
        fn: () => Promise<unknown>,
      ): Promise<unknown>;
    }
  ).withThread(threadId, async () => {});

test("an archived thread's husk stops with a backup, is deleted with the backup kept after archivedDeleteAfterMs, and the thread stays (#667)", async () => {
  const { alice, newThread } = await setup(ARCHIVED);
  const fake = await host();
  const threadId = await newThread();
  const first = await workedThread(alice, threadId, fake);
  const start = h.app.services.now().getTime();
  await archive(alice, threadId);
  await until(async () => (await huskOf(threadId)).state === "paused");
  const view = await threadOf(alice, threadId);
  expect(view.husk.stopsAt).toBe(iso(start + 30_000));
  expect(view.husk.deletesAt).toBe(iso(start + 35_000));

  h.advance(30_000);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");
  expect(fake.agent.backups.has(first)).toBe(true);
  expect((await threadOf(alice, threadId)).husk.deletesAt).toBe(
    iso(start + 35_000),
  );
  h.advance(4_000);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");
  h.advance(1_000);
  await sweep();
  expect(fake.agent.husks.get(first)).toBe("deleted");
  expect(kinds(fake.jobs, first)).toEqual(["spawn", "pause", "stop", "delete"]);
  expect(fake.jobs.filter((job) => job.kind === "delete")).toEqual([
    { kind: "delete", huskId: first, keepBackup: true },
  ]);
  expect(fake.agent.backups.has(first)).toBe(true);
  // The thread row and its events stay.
  const after = await threadOf(alice, threadId);
  expect(after.archivedAt).not.toBeNull();
  expect(after.husk.state).toBe("deleted");
  expect(
    (await turnsOf(alice, threadId)).map((t: { status: string }) => t.status),
  ).toEqual(["completed"]);
  const events = await alice.client.req(
    "GET",
    `/api/threads/${threadId}/events`,
  );
  expect(events.status).toBe(200);
  expect(events.body.events.length).toBeGreaterThan(0);

  // A new message unarchives the thread and spawns a new husk from the backup.
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  expect((await threadOf(alice, threadId)).archivedAt).toBeNull();
  const { id: second } = await huskOf(threadId);
  expect(second).not.toBe(first);
  expect(
    fake.jobs.find((job) => job.kind === "spawn" && job.huskId === second),
  ).toMatchObject({ restoreFrom: first });
});

test("a thread that is not archived keeps the deleteAfterMs deadline (#667)", async () => {
  const { alice, newThread } = await setup(ARCHIVED);
  const fake = await host();
  const threadId = await newThread();
  const first = await workedThread(alice, threadId, fake);
  const start = h.app.services.now().getTime();
  h.advance(2_500);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("paused");
  expect((await threadOf(alice, threadId)).husk.deletesAt).toBe(
    iso(start + 60_000),
  );
  h.advance(40_000);
  await sweep();
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");
  h.advance(17_500);
  await sweep();
  expect(fake.agent.husks.get(first)).toBe("deleted");
});

test("an archived owner with a subthread that is not archived keeps the deleteAfterMs deadline; a deleted subthread does not count (#667)", async () => {
  const { alice, newThread } = await setup(ARCHIVED);
  const fake = await host();
  const owner = await newThread();
  const first = await workedThread(alice, owner, fake);
  const sub = await newThread();
  const gone = await newThread();
  // Subthreads of the owner (#613). `gone` is archived and then deleted.
  await h.db.query(
    "UPDATE threads SET husk_thread_id = $1 WHERE id = ANY($2::text[])",
    [owner, [sub, gone]],
  );
  const start = h.app.services.now().getTime();
  await archive(alice, owner);
  await until(async () => (await huskOf(owner)).state === "paused");
  expect((await threadOf(alice, owner)).husk.deletesAt).toBe(
    iso(start + 60_000),
  );
  expect((await threadOf(alice, sub)).husk.deletesAt).toBe(iso(start + 60_000));
  h.advance(30_000);
  await sweep();
  expect((await huskOf(owner)).state).toBe("stopped");
  h.advance(10_000);
  await sweep();
  expect((await huskOf(owner)).state).toBe("stopped");

  // With all live threads archived, the shorter deadline counts from the
  // last archive. A thread that is not deleted but not archived blocks it.
  await h.db.query("UPDATE threads SET deleted_at = $2 WHERE id = $1", [
    gone,
    h.app.services.now(),
  ]);
  await archive(alice, sub);
  expect((await threadOf(alice, owner)).husk.deletesAt).toBe(
    iso(start + 60_000),
  );
  // The owner is archived last, so a view that keys the archive on the
  // subthread alone shows 35 s, not 40 s.
  await h.db.query("UPDATE threads SET archived_at = $2 WHERE id = $1", [
    owner,
    new Date(start + 5_000),
  ]);
  await h.db.query("UPDATE threads SET archived_at = $2 WHERE id = $1", [
    sub,
    new Date(start),
  ]);
  expect((await threadOf(alice, owner)).husk.deletesAt).toBe(
    iso(start + 40_000),
  );
  expect((await threadOf(alice, sub)).husk.deletesAt).toBe(iso(start + 40_000));
  await sweep();
  expect(fake.agent.husks.get(first)).toBe("deleted");
  expect(fake.jobs.filter((job) => job.kind === "delete")).toEqual([
    { kind: "delete", huskId: first, keepBackup: true },
  ]);
});

test("an unarchive after the sweep reads the husks and before the lock stops the delete (#667)", async () => {
  const { alice, newThread } = await setup(ARCHIVED);
  const fake = await host();
  const threadId = await newThread();
  const first = await workedThread(alice, threadId, fake);
  await archive(alice, threadId);
  await until(async () => (await huskOf(threadId)).state === "paused");
  h.advance(30_000);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");
  h.advance(5_000);

  const turns = h.app.services.turns as unknown as {
    withThread(threadId: string, fn: () => Promise<unknown>): Promise<unknown>;
  };
  let release!: () => void;
  let holding!: () => void;
  const locked = new Promise<void>((resolve) => (holding = resolve));
  const held = turns.withThread(
    threadId,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        holding();
      }),
  );
  // The lock runs `fn` after the work already queued for the thread.
  await locked;
  // The sweep asks for the lock only after its query found the husk due.
  const original = turns.withThread.bind(turns);
  let asked!: () => void;
  const lockAsked = new Promise<void>((resolve) => (asked = resolve));
  turns.withThread = (id, fn) => {
    if (id === threadId) asked();
    return original(id, fn);
  };
  const sweeping = sweep();
  await lockAsked;
  turns.withThread = original;
  // The same update as the unarchive that a new message makes (turns.ts),
  // through the unarchive route, which queues no turn.
  const reply = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/unarchive`,
    {},
  );
  expect(reply.status).toBe(200);
  release();
  await held;
  await sweeping;
  expect(kinds(fake.jobs, first)).toEqual(["spawn", "pause", "stop"]);
  expect((await huskOf(threadId)).state).toBe("stopped");
  expect(fake.agent.husks.get(first)).toBe("stopped");
});

test("an archived husk that a host reports as stopped, with no stop job, keeps the deleteAfterMs deadline (#667)", async () => {
  const { alice, newThread } = await setup(ARCHIVED);
  const fake = await host();
  const threadId = await newThread();
  const first = await workedThread(alice, threadId, fake);
  const start = h.app.services.now().getTime();
  await archive(alice, threadId);
  await until(async () => (await huskOf(threadId)).state === "paused");
  // The archive's pause runs under the lock. Wait for its end, so it does
  // not record `paused` after the host report below.
  await lockFree(threadId);
  // The host reports the VM as stopped, as its reconcile after a restart
  // does. No stop job ran, so no backup was written.
  (
    fake.agent as unknown as {
      setState(huskId: string, state: string): void;
    }
  ).setState(first, "stopped");
  await until(async () => (await huskOf(threadId)).state === "stopped");
  expect(fake.agent.backups.has(first)).toBe(false);
  expect((await threadOf(alice, threadId)).husk.deletesAt).toBe(
    iso(start + 60_000),
  );
  h.advance(35_000);
  await sweep();
  h.advance(24_000);
  await sweep();
  expect(kinds(fake.jobs, first)).toEqual(["spawn", "pause"]);
  expect((await huskOf(threadId)).state).toBe("stopped");
  h.advance(1_000);
  await sweep();
  expect(kinds(fake.jobs, first)).toEqual(["spawn", "pause", "delete"]);
});

// #778: a stopped husk with a backup newer than its last use is deleted
// after `stoppedDeleteAfterMs`, archived or not. With these timers, such a
// husk stops at 30 s and is deleted at 45 s; a husk with no current backup
// is deleted at 60 s.
const STOPPED: Partial<LifecycleSettings> = {
  ...SHORT,
  stoppedDeleteAfterMs: 45_000,
};

test("a stopped husk with a current backup is deleted after stoppedDeleteAfterMs with its backup kept (#778)", async () => {
  const { alice, newThread } = await setup(STOPPED);
  const fake = await host();
  const threadId = await newThread();
  const first = await workedThread(alice, threadId, fake);
  const start = h.app.services.now().getTime();
  h.advance(2_500);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("paused");
  // A paused husk shows the early time: its stop writes the backup first.
  const paused = (await threadOf(alice, threadId)).husk;
  expect(paused.stopsAt).toBe(iso(start + 30_000));
  expect(paused.deletesAt).toBe(iso(start + 45_000));
  h.advance(27_500);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");
  expect(fake.agent.backups.has(first)).toBe(true);
  expect((await threadOf(alice, threadId)).husk.deletesAt).toBe(
    iso(start + 45_000),
  );
  h.advance(14_999);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");
  h.advance(1);
  await sweep();
  expect(fake.agent.husks.get(first)).toBe("deleted");
  expect(fake.jobs.filter((job) => job.kind === "delete")).toEqual([
    { kind: "delete", huskId: first, keepBackup: true },
  ]);
  expect(fake.agent.backups.has(first)).toBe(true);

  // The next message spawns a new husk from the backup.
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const { id: second } = await huskOf(threadId);
  expect(second).not.toBe(first);
  expect(
    fake.jobs.find((job) => job.kind === "spawn" && job.huskId === second),
  ).toMatchObject({ restoreFrom: first });
});

test("a stopped husk with no current backup keeps the deleteAfterMs deadline (#778)", async () => {
  const { alice, newThread } = await setup(STOPPED);
  const fake = await host();
  const threadId = await newThread();
  const first = await workedThread(alice, threadId, fake);
  const start = h.app.services.now().getTime();
  h.advance(2_500);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("paused");
  await lockFree(threadId);
  // The host reports the VM as stopped, as its reconcile after a restart
  // does. No stop job ran, so no backup was written.
  (
    fake.agent as unknown as {
      setState(huskId: string, state: string): void;
    }
  ).setState(first, "stopped");
  await until(async () => (await huskOf(threadId)).state === "stopped");
  expect(fake.agent.backups.has(first)).toBe(false);
  expect((await threadOf(alice, threadId)).husk.deletesAt).toBe(
    iso(start + 60_000),
  );
  h.advance(57_499);
  await sweep();
  expect(kinds(fake.jobs, first)).toEqual(["spawn", "pause"]);
  expect((await huskOf(threadId)).state).toBe("stopped");
  h.advance(1);
  await sweep();
  expect(kinds(fake.jobs, first)).toEqual(["spawn", "pause", "delete"]);
});

// #668: a spawn that has no disk room deletes an idle husk, archived first.
// Each husk uses 20 GiB, so a 50 GiB host has room for two.
const SPAWN_NEED = {
  size: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
  gpus: 0,
};

test("with disk short, eviction stops and then deletes the paused husk of an archived thread before an older stopped husk, and the spawn starts (#668)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host({ diskGiB: 50 });
  const [active, archived, next] = [
    await newThread(),
    await newThread(),
    await newThread(),
  ];
  const activeHusk = await workedThread(alice, active, fake);
  h.advance(2_500);
  await sweep();
  h.advance(30_000);
  await sweep();
  expect(fake.agent.husks.get(activeHusk)).toBe("stopped");
  const archivedHusk = await workedThread(alice, archived, fake);
  await archive(alice, archived);
  await until(async () => (await huskOf(archived)).state === "paused");
  // Out of the eviction window, with no sweep.
  h.advance(6_000);

  await send(alice, next);
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, next))?.status === "completed";
  });
  expect(kinds(fake.jobs, archivedHusk)).toEqual([
    "spawn",
    "pause",
    "stop",
    "delete",
  ]);
  expect(fake.jobs.filter((job) => job.kind === "delete")).toEqual([
    { kind: "delete", huskId: archivedHusk, keepBackup: true },
  ]);
  expect(fake.agent.backups.has(archivedHusk)).toBe(true);
  expect(kinds(fake.jobs, activeHusk)).toEqual(["spawn", "pause", "stop"]);
  expect(fake.agent.husks.get(activeHusk)).toBe("stopped");
});

test("with disk short, eviction skips a stopped husk with no current backup, and deletes one with a backup (#668)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host({ diskGiB: 50 });
  const [noBackup, backedUp, next] = [
    await newThread(),
    await newThread(),
    await newThread(),
  ];
  // The oldest husk, and archived, but stopped by a host report with no
  // stop job, as after a host restart: it has no backup.
  const noBackupHusk = await workedThread(alice, noBackup, fake);
  await archive(alice, noBackup);
  await until(async () => (await huskOf(noBackup)).state === "paused");
  // The archive's pause runs under the lock. Wait for its end, so it does
  // not record `paused` after the host report below.
  await lockFree(noBackup);
  (
    fake.agent as unknown as {
      setState(huskId: string, state: string): void;
    }
  ).setState(noBackupHusk, "stopped");
  await until(async () => (await huskOf(noBackup)).state === "stopped");
  // Alone, the husk is never picked: not in the disk order, and the host
  // does not fall back to the memory order, which would delete it.
  h.advance(6_000);
  const husks = h.app.services.turns.husks as unknown as {
    evict: typeof h.app.services.turns.husks.evict;
    evicting: Map<string, unknown>;
  };
  await husks.evict(["host-1"], "other", false, {
    ...SPAWN_NEED,
    size: { ...SPAWN_NEED.size, diskGiB: 40 },
  });
  expect(husks.evicting.size).toBe(0);
  h.advance(100);
  const backedUpHusk = await workedThread(alice, backedUp, fake);
  h.advance(2_500);
  await sweep();
  h.advance(30_000);
  await sweep();
  expect(fake.agent.husks.get(backedUpHusk)).toBe("stopped");
  expect(fake.agent.backups.has(backedUpHusk)).toBe(true);
  h.advance(6_000);

  await send(alice, next);
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, next))?.status === "completed";
  });
  expect(fake.jobs.filter((job) => job.kind === "delete")).toEqual([
    { kind: "delete", huskId: backedUpHusk, keepBackup: true },
  ]);
  expect(fake.agent.husks.get(noBackupHusk)).toBe("stopped");
  expect(kinds(fake.jobs, noBackupHusk)).toEqual(["spawn", "pause"]);
});

test("with disk short, eviction skips a paused husk with an interaction in the window and one with a queued turn (#668)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host({ diskGiB: 50 });
  const [touched, queued] = [await newThread(), await newThread()];
  const touchedHusk = await workedThread(alice, touched, fake);
  const queuedHusk = await workedThread(alice, queued, fake);
  await archive(alice, touched);
  await archive(alice, queued);
  // Paused: a stopped husk with a use after its backup is skipped anyway.
  await until(async () => (await huskOf(touched)).state === "paused");
  await until(async () => (await huskOf(queued)).state === "paused");
  h.advance(6_000);
  // A turn of `queued` queues while its thread's lock is held, so it does
  // not start.
  const turns = h.app.services.turns as unknown as {
    withThread(threadId: string, fn: () => Promise<unknown>): Promise<unknown>;
  };
  let release!: () => void;
  let holding!: () => void;
  const locked = new Promise<void>((resolve) => (holding = resolve));
  const held = turns.withThread(
    queued,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        holding();
      }),
  );
  await locked;
  await send(alice, queued);
  await until(async () => (await turnsOf(alice, queued)).length === 2);
  // Past the window for `queued`, which the message touched, so only its
  // queued turn keeps it.
  h.advance(6_000);
  // A terminal or portal use puts `touched` in the eviction window.
  await h.app.services.turns.husks.touch(touched);
  const before = fake.jobs.length;
  await h.app.services.turns.husks.evict(
    ["host-1"],
    "other",
    false,
    SPAWN_NEED,
  );
  // Nothing can go, so the eviction picked no husk: it marks a host only
  // when it picks one.
  const husks = h.app.services.turns.husks as unknown as {
    evicting: Map<string, unknown>;
  };
  expect(husks.evicting.size).toBe(0);
  expect(fake.jobs.slice(before)).toEqual([]);
  expect(fake.agent.husks.get(touchedHusk)).toBe("paused");
  expect(fake.agent.husks.get(queuedHusk)).toBe("paused");
  release();
  await held;
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, queued))?.status === "completed";
  });
  expect(
    fake.jobs.filter((job) => job.kind === "stop" || job.kind === "delete"),
  ).toEqual([]);
  expect(fake.agent.husks.get(touchedHusk)).toBe("paused");
});

// #668 review: the guards of a disk eviction under the lock, its `chain`
// mark, the need at the `no-capacity` path, and the exact-disk boundary.

/** The private parts of Husks that these tests read and wrap. */
const husksOf = () =>
  h.app.services.turns.husks as unknown as {
    evict: typeof h.app.services.turns.husks.evict;
    evicting: Map<string, { since: number; chain: boolean }>;
    capacityReported(hostId: string): void;
  };

/** Holds the thread's lock until `release()`. Resolves when it holds it. */
async function holdLock(threadId: string) {
  const turns = h.app.services.turns as unknown as {
    withThread(threadId: string, fn: () => Promise<unknown>): Promise<unknown>;
  };
  let release!: () => void;
  let holding!: () => void;
  const locked = new Promise<void>((resolve) => (holding = resolve));
  const held = turns.withThread(
    threadId,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        holding();
      }),
  );
  await locked;
  return async () => {
    release();
    await held;
  };
}

/** A thread with a stopped husk that has a current backup, out of the window. */
async function stoppedThreads(
  alice: ActiveUser,
  threadIds: string[],
  fake: Awaited<ReturnType<typeof host>>,
) {
  const husks: string[] = [];
  for (const threadId of threadIds) {
    husks.push(await workedThread(alice, threadId, fake));
    h.advance(100);
  }
  h.advance(2_500);
  await sweep();
  h.advance(30_000);
  await sweep();
  for (const huskId of husks) {
    expect(fake.agent.husks.get(huskId)).toBe("stopped");
  }
  h.advance(6_000);
  return husks;
}

for (const variant of ["window", "backup"] as const) {
  test(`a disk eviction does not delete a stopped husk whose ${variant} check fails under the lock, after the query picked it (#668)`, async () => {
    const { alice, newThread } = await setup();
    // One husk of 20 GiB leaves 10 GiB free: short of disk.
    const fake = await host({ diskGiB: 30 });
    const threadId = await newThread();
    const huskId = (await stoppedThreads(alice, [threadId], fake))[0] as string;
    const release = await holdLock(threadId);
    const before = fake.jobs.length;
    await husksOf().evict(["host-1"], "other", false, SPAWN_NEED);
    // The query picked the husk; the delete waits for the lock.
    expect(husksOf().evicting.get("host-1")?.chain).toBe(true);
    const now = h.app.services.now();
    if (variant === "window") {
      // A use in the window, with a backup as new as it.
      await h.db.query(
        "UPDATE husks SET last_interaction_at = $2, backup_at = $2 WHERE id = $1",
        [huskId, now],
      );
    } else {
      // Out of the window, but the backup is older than the last use.
      await h.db.query("UPDATE husks SET backup_at = $2 WHERE id = $1", [
        huskId,
        new Date(now.getTime() - 24 * 60 * 60_000),
      ]);
    }
    await release();
    await until(() => husksOf().evicting.size === 0);
    expect(fake.jobs.slice(before)).toEqual([]);
    expect(fake.agent.husks.get(huskId)).toBe("stopped");
  });
}

test("a disk eviction's mark stays until the capacity report after its delete, and then a later eviction runs (#668)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host({ diskGiB: 50 });
  const [first, second] = [await newThread(), await newThread()];
  const firstHusk = await workedThread(alice, first, fake);
  h.advance(100);
  const secondHusk = await workedThread(alice, second, fake);
  h.advance(2_500);
  await sweep();
  expect(fake.agent.husks.get(firstHusk)).toBe("paused");
  h.advance(6_000);
  // The capacity report of the delete comes after its result: hold the
  // reports that the server gets once the host deleted the husk.
  const husks = husksOf();
  const report = husks.capacityReported.bind(husks);
  const held: string[] = [];
  husks.capacityReported = (hostId) => {
    if (fake.agent.husks.get(firstHusk) === "deleted") held.push(hostId);
    else report(hostId);
  };
  await husks.evict(["host-1"], "other", false, SPAWN_NEED);
  await until(() => husks.evicting.get("host-1")?.chain === false);
  expect(kinds(fake.jobs, firstHusk)).toEqual([
    "spawn",
    "pause",
    "stop",
    "delete",
  ]);
  // The report after the stop does not count for the delete.
  expect(husks.evicting.size).toBe(1);
  await husks.evict(["host-1"], "other", false, SPAWN_NEED);
  expect(kinds(fake.jobs, secondHusk)).toEqual(["spawn", "pause"]);
  husks.capacityReported = report;
  expect(held.length).toBeGreaterThan(0);
  for (const hostId of held) report(hostId);
  expect(husks.evicting.size).toBe(0);
  // With one husk left, 30 GiB is free: a 40 GiB need is short of disk.
  await husks.evict(["host-1"], "other", false, {
    ...SPAWN_NEED,
    size: { ...SPAWN_NEED.size, diskGiB: 40 },
  });
  await until(() => fake.agent.husks.get(secondHusk) === "deleted");
});

test("a disk eviction whose stop runs past the settle time blocks a second eviction, and after 5 minutes it stops blocking, with a warning (#668)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host({ diskGiB: 50 });
  const [first, second] = [await newThread(), await newThread()];
  const firstHusk = await workedThread(alice, first, fake);
  h.advance(100);
  const secondHusk = await workedThread(alice, second, fake);
  h.advance(2_500);
  await sweep();
  h.advance(6_000);
  // The stop does not answer until completeJobs().
  (
    fake.agent as unknown as { options: { autoComplete: boolean } }
  ).options.autoComplete = false;
  const husks = husksOf();
  await husks.evict(["host-1"], "other", false, SPAWN_NEED);
  const running = (huskId: string) =>
    fake.agent.runningJobIds.some((id) => id.startsWith(`stop:${huskId}:`));
  await until(() => running(firstHusk));
  // Past the 60 s settle time: the chain still blocks. The next tries name
  // `first` as the thread that needs room, so they can only pick `second`.
  h.advance(61_000);
  await husks.evict(["host-1"], first, false, SPAWN_NEED);
  expect(running(secondHusk)).toBe(false);
  expect(husks.evicting.get("host-1")?.chain).toBe(true);
  // At 5 minutes, the mark goes, with a warning, and the next eviction runs.
  h.advance(5 * 60_000 - 61_000);
  await husks.evict(["host-1"], first, false, SPAWN_NEED);
  expect(
    h.lines.some((line) =>
      line.includes("a disk eviction ran past its time limit"),
    ),
  ).toBe(true);
  await until(() => running(secondHusk));
  // Both chains end: each stop, then each delete.
  (
    fake.agent as unknown as { options: { autoComplete: boolean } }
  ).options.autoComplete = true;
  fake.agent.completeJobs();
  await until(
    () =>
      fake.agent.husks.get(firstHusk) === "deleted" &&
      fake.agent.husks.get(secondHusk) === "deleted",
  );
});

test("a spawn refused with no-capacity, while the host's report shows too little disk, evicts in the disk order (#668)", async () => {
  const { alice, newThread } = await setup();
  let diskGiB = 1000;
  let refused = false;
  const fake = await host({
    diskGiB: () => diskGiB,
    fail: (job) => {
      if (job.kind !== "spawn" || refused || diskGiB !== 60) return undefined;
      // The quota is smaller than the host said: the host refuses, and its
      // next report shows it, before the job result.
      refused = true;
      diskGiB = 30;
      (fake.agent as unknown as { sendCapacity(): void }).sendCapacity();
      return {
        code: "no-capacity",
        message: "Reached maximum aggregate value",
      };
    },
  });
  const [archived, next] = [await newThread(), await newThread()];
  const archivedHusk = await workedThread(alice, archived, fake);
  await archive(alice, archived);
  await until(async () => (await huskOf(archived)).state === "paused");
  await lockFree(archived);
  h.advance(6_000);
  // Room in the report for `next`, until the refusal.
  diskGiB = 60;
  await send(alice, next);
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, next))?.status === "completed";
  });
  expect(refused).toBe(true);
  // The first eviction comes from the refusal, and is in the disk order.
  // A later one from `place` would also delete the husk, so this is the
  // check of the refusal path.
  const evictions = h.lines
    .map((line) => JSON.parse(line))
    .filter((line) => line.message === "evicting an idle husk to make room");
  expect(evictions[0]).toMatchObject({ huskId: archivedHusk, disk: true });
  // The memory order would only stop it.
  expect(kinds(fake.jobs, archivedHusk)).toEqual([
    "spawn",
    "pause",
    "stop",
    "delete",
  ]);
});

test("with exactly the disk a husk needs free, eviction keeps the memory order and only stops a paused husk (#668)", async () => {
  const { alice, newThread } = await setup();
  // One husk of 20 GiB: 20 GiB free, as much as a spawn needs.
  const fake = await host({ diskGiB: 40 });
  const threadId = await newThread();
  const huskId = await workedThread(alice, threadId, fake);
  h.advance(2_500);
  await sweep();
  h.advance(6_000);
  const husks = husksOf();
  await husks.evict(["host-1"], "other", false, SPAWN_NEED);
  expect(husks.evicting.get("host-1")?.chain).toBe(false);
  await until(() => husks.evicting.size === 0);
  await lockFree(threadId);
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn", "pause", "stop"]);
});

// Delete husk (#671): the creator deletes the thread's husk and keeps the
// thread and the backup. The jobs run in the background (#780): the route
// answers 202 with the thread at once, and `turns.idle()` waits for the jobs.

const deleteHusk = (
  user: ActiveUser,
  threadId: string,
  options: { csrf?: null } = {},
) =>
  user.client.req("POST", `/api/threads/${threadId}/delete-husk`, {}, options);

/** Reports the husk as stopped with no stop job, as after a host restart. */
async function reportStopped(
  fake: Awaited<ReturnType<typeof host>>,
  huskId: string,
) {
  await h.app.services.turns.huskState("host-1", {
    type: "husk.state",
    huskId,
    state: "stopped",
    at: new Date(h.clock.t).toISOString(),
  });
  fake.agent.husks.set(huskId, "stopped");
}

/** The husk states of the `thread` frames that the thread's stream sends. */
function watchThread(threadId: string, userId: string, session: string) {
  const frames: {
    husk: { state: string } | null;
    notices: { kind: string | null; message: string }[];
  }[] = [];
  const unsubscribe = h.app.services.events.subscribe(threadId, {
    userId,
    member: true,
    sessionId: session,
    send: (message) => {
      if (message.type === "thread") frames.push(message.thread);
    },
    close: () => {},
  });
  return { frames, unsubscribe };
}

const noticesOf = async (threadId: string) =>
  h.db.query<{ message: string; kind: string | null }>(
    "SELECT message, kind FROM thread_notices WHERE thread_id = $1 ORDER BY id",
    [threadId],
  );

test("Delete husk of a running husk answers 202, then sends stop and delete with keepBackup, keeps the thread, and the next message restores the work", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  const bob = await activeUser(h, "bob");
  await alice.client.req("POST", `/api/threads/${threadId}/members`, {
    username: "bob",
  });
  await pausedThread(alice, threadId, fake);
  const { id: first } = await huskOf(threadId);
  const eventCount = async () =>
    Number(
      (
        await h.db.query<{ n: string }>(
          "SELECT count(*) AS n FROM turn_events WHERE thread_id = $1",
          [threadId],
        )
      )[0]?.n,
    );
  const eventsBefore = await eventCount();
  expect(eventsBefore).toBeGreaterThan(0);

  const reply = await deleteHusk(alice, threadId);
  expect(reply.status).toBe(202);
  expect(reply.body.thread.id).toBe(threadId);
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, first)).toEqual(["spawn", "stop", "delete"]);
  expect(fake.jobs.filter((job) => job.kind === "delete")).toEqual([
    { kind: "delete", huskId: first, keepBackup: true },
  ]);
  expect(fake.agent.husks.get(first)).toBe("deleted");
  expect(fake.agent.backups.has(first)).toBe(true);
  const thread = await threadOf(alice, threadId);
  expect(thread.husk.state).toBe("deleted");
  expect(thread.notices).toEqual([]);
  expect(thread.members.map((m: { id: string }) => m.id).sort()).toEqual(
    [alice.id, bob.id].sort(),
  );
  expect(await eventCount()).toBe(eventsBefore);
  const [row] = await h.db.query(
    "SELECT backup_host_id FROM husks WHERE id = $1",
    [first],
  );
  expect(row?.backup_host_id).toBe("host-1");

  // A second Delete husk has nothing to delete: 202, and no job.
  const jobs = fake.jobs.length;
  const again = await deleteHusk(alice, threadId);
  expect(again.status).toBe(202);
  expect(again.body.thread.husk.state).toBe("deleted");
  await h.app.services.turns.idle();
  expect(fake.jobs.length).toBe(jobs);

  // The next message makes a new husk, restored from the backup.
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const { id: second } = await huskOf(threadId);
  expect(second).not.toBe(first);
  expect(
    fake.jobs.find((job) => job.kind === "spawn" && job.huskId === second),
  ).toMatchObject({ restoreFrom: first });
  expect((await threadOf(alice, threadId)).husk.restored).toBe(true);
  await until(() => fake.resumed.length === 2);
  expect(fake.resumed).toEqual([null, "session-abc"]);
});

test("Delete husk answers 202 while its stop is held, shows deleting on the stream, starts no second delete, and a message sent meanwhile starts after it on a restored husk (#780)", async () => {
  const { alice, newThread } = await setup();
  let holding = true;
  const held: Job[] = [];
  const fake = await host({
    hold: (job) => {
      if (!holding || job.kind !== "stop") return false;
      held.push(job);
      return true;
    },
  });
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: first } = await huskOf(threadId);
  const states: string[] = [];
  const unsubscribe = h.app.services.events.subscribe(threadId, {
    userId: alice.id,
    member: true,
    sessionId: alice.client.session as string,
    send: (message) => {
      if (message.type === "thread") {
        states.push(message.thread.husk?.state ?? "none");
      }
    },
    close: () => {},
  });

  const reply = await deleteHusk(alice, threadId);
  expect(reply.status).toBe(202);
  expect(reply.body.thread.husk.state).toBe("deleting");
  await until(() => held.length === 1);
  expect(held).toEqual([{ kind: "stop", huskId: first }]);
  expect((await threadOf(alice, threadId)).husk.state).toBe("deleting");
  expect(fake.agent.husks.get(first)).toBe("running");
  await until(() => states.includes("deleting"));

  // A second request while the delete runs: 202, and nothing more starts.
  const second = await deleteHusk(alice, threadId);
  expect(second.status).toBe(202);
  expect(second.body.thread.husk.state).toBe("deleting");

  // A message during the delete waits for it.
  await send(alice, threadId);
  const waiting = await lastTurn(alice, threadId);
  expect(waiting.status).toBe("queued");
  // Also with a turn queued, a request during the delete gets 202.
  expect((await deleteHusk(alice, threadId)).status).toBe(202);
  expect(held).toHaveLength(1);
  expect(kinds(fake.jobs, first)).toEqual(["spawn"]);

  holding = false;
  fake.agent.completeJobs();
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  expect(kinds(fake.jobs, first)).toEqual(["spawn", "stop", "delete"]);
  expect(fake.agent.husks.get(first)).toBe("deleted");
  const { id: next } = await huskOf(threadId);
  expect(next).not.toBe(first);
  expect(
    fake.jobs.find((job) => job.kind === "spawn" && job.huskId === next),
  ).toMatchObject({ restoreFrom: first });
  // The stream showed the delete, then its end, with no reload. The view
  // shows the thread's current husk, and a view whose read started before
  // a newer published one is dropped (#847). The "deleted" view of the old
  // husk is read when the host reports the delete. A view read that starts
  // later, at the end of the delete or in the queued turn's pump, can see
  // the new husk and be published first. Then no "deleted" view comes, and
  // the end of the delete shows as the state of the new husk (#1114).
  // The new husk runs the turn, and nothing shows it as "deleting".
  await until(() => states.at(-1) === "running");
  expect(states.indexOf("deleting")).toBeGreaterThanOrEqual(0);
  expect(states.indexOf("deleting")).toBeLessThan(
    states.lastIndexOf("running"),
  );
  unsubscribe();
});

test("Delete husk of a paused husk sends stop then delete; of a stopped husk, only delete, with no wake (#780)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const paused = await newThread();
  await pausedThread(alice, paused, fake);
  h.advance(2_500);
  await sweep();
  const { id: pausedHusk, state } = await huskOf(paused);
  expect(state).toBe("paused");
  expect((await deleteHusk(alice, paused)).status).toBe(202);
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, pausedHusk)).toEqual([
    "spawn",
    "pause",
    "stop",
    "delete",
  ]);
  expect(fake.agent.backups.has(pausedHusk)).toBe(true);

  // A stopped husk wrote its backup at its stop, and its disk does not
  // change while it is stopped.
  const stopped = await newThread();
  await pausedThread(alice, stopped, fake);
  const { id: stoppedHusk } = await huskOf(stopped);
  h.advance(2_500);
  await sweep();
  h.advance(30_000);
  await sweep();
  expect((await huskOf(stopped)).state).toBe("stopped");
  expect((await deleteHusk(alice, stopped)).status).toBe(202);
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, stoppedHusk)).toEqual([
    "spawn",
    "pause",
    "stop",
    "delete",
  ]);
  expect(fake.jobs.filter((job) => job.kind === "delete").at(-1)).toEqual({
    kind: "delete",
    huskId: stoppedHusk,
    keepBackup: true,
  });
  expect(fake.agent.husks.get(stoppedHusk)).toBe("deleted");
  expect(fake.agent.backups.has(stoppedHusk)).toBe(true);
  expect((await threadOf(alice, stopped)).husk.state).toBe("deleted");
});

test("Delete husk with a queued or running turn gives 409 turn-active and sends no job", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const { id: huskId } = await huskOf(threadId);
  const running = await deleteHusk(alice, threadId);
  expect(running.status).toBe(409);
  expect(running.body.error.code).toBe("turn-active");
  // A second turn waits behind the first: still refused.
  await send(alice, threadId);
  expect((await lastTurn(alice, threadId)).status).toBe("queued");
  const queued = await deleteHusk(alice, threadId);
  expect(queued.body.error.code).toBe("turn-active");
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);
  expect((await huskOf(threadId)).state).toBe("running");
});

test("Delete husk is for the creator only: 404 for a non-member, 403 for a member or an admin who is not the creator, and 403 with no CSRF token", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: huskId } = await huskOf(threadId);
  const bob = await activeUser(h, "bob");
  const dave = await activeUser(h, "dave", { admin: true });
  const carol = await activeUser(h, "carol", { admin: true });
  for (const username of ["bob", "dave"]) {
    await alice.client.req("POST", `/api/threads/${threadId}/members`, {
      username,
    });
  }
  const outsider = await deleteHusk(carol, threadId);
  expect(outsider.status).toBe(404);
  for (const member of [bob, dave]) {
    const refused = await deleteHusk(member, threadId);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("forbidden");
  }
  const noCsrf = await deleteHusk(alice, threadId, { csrf: null });
  expect(noCsrf.body.error.code).toBe("csrf-invalid");
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);
  expect((await huskOf(threadId)).state).toBe("running");
});

test("Delete husk of a thread with no husk gives 202 with the thread and sends no job", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  const reply = await deleteHusk(alice, threadId);
  expect(reply.status).toBe(202);
  expect(reply.body.thread.husk).toBeNull();
  await h.app.services.turns.idle();
  expect(fake.jobs).toEqual([]);
});

test("Delete husk whose stop fails leaves the husk running, adds a husk-delete-failed notice, and a retry works (#780)", async () => {
  const { alice, newThread } = await setup();
  let failNext: ((job: Job) => JobError | undefined) | undefined;
  const fake = await host({ fail: (job) => failNext?.(job) });
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: huskId } = await huskOf(threadId);
  failNext = failOnce("internal", (job) => job.kind === "stop");
  const stream = watchThread(
    threadId,
    alice.id,
    alice.client.session as string,
  );
  const reply = await deleteHusk(alice, threadId);
  expect(reply.status).toBe(202);
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn", "stop"]);
  // The stream sends the end state: the husk again, with the notice, so the
  // page leaves "Deleting husk…" with no reload.
  // Each publish reads the notices, then the deleting state, so the frame of
  // the start can show "running" with no notice yet. Wait for the frame
  // with the notice, not only for "running" (#811). The delete ends before
  // the notice is written, so a frame with the notice has "running" (#932).
  // The held-stop test checks "deleting".
  await until(() =>
    (stream.frames.at(-1)?.notices ?? []).some(
      (notice) => notice.kind === "husk-delete-failed",
    ),
  );
  expect(stream.frames.at(-1)?.husk?.state).toBe("running");
  expect(stream.frames.at(-1)?.notices).toMatchObject([
    {
      kind: "husk-delete-failed",
      message:
        "The host did not delete the husk. The husk did not stop: test internal",
    },
  ]);
  stream.unsubscribe();
  expect((await huskOf(threadId)).state).toBe("running");
  const view = await threadOf(alice, threadId);
  expect(view.husk.state).toBe("running");
  expect(view.notices).toMatchObject([
    {
      kind: "husk-delete-failed",
      message:
        "The host did not delete the husk. The husk did not stop: test internal",
    },
  ]);

  expect((await deleteHusk(alice, threadId)).status).toBe(202);
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn", "stop", "stop", "delete"]);
  expect(fake.agent.husks.get(huskId)).toBe("deleted");
  expect(await noticesOf(threadId)).toHaveLength(1);
});

test("Delete husk whose stop fails sends no frame with the husk-delete-failed notice and the state deleting (#932)", async () => {
  const { alice, newThread } = await setup();
  let failNext: ((job: Job) => JobError | undefined) | undefined;
  const fake = await host({ fail: (job) => failNext?.(job) });
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  failNext = failOnce("internal", (job) => job.kind === "stop");
  const stream = watchThread(
    threadId,
    alice.id,
    alice.client.session as string,
  );
  // A view reads the notices, then the deleting state. Make the slow case
  // of #932 every time: a notices read waits for the notice insert, and the
  // insert returns only after a notices read saw the notice. Before the
  // fix, that read showed the notice with "deleting". A publish of the
  // start can also get to its notices read only after the insert.
  const query = h.db.query.bind(h.db);
  let inserted = () => {};
  const insert = new Promise<void>((resolve) => {
    inserted = resolve;
  });
  let read = () => {};
  const noticeRead = new Promise<void>((resolve) => {
    read = resolve;
  });
  let done = false;
  h.db.query = (async (text: string, params?: unknown[]) => {
    if (
      text.startsWith("SELECT message, kind, created_at FROM thread_notices")
    ) {
      await insert;
      const rows = await query(text, params);
      read();
      return rows;
    }
    const rows = await query(text, params);
    if (!done && text.startsWith("INSERT INTO thread_notices")) {
      done = true;
      inserted();
      await noticeRead;
      // The view of that read takes the deleting state now.
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return rows;
  }) as typeof h.db.query;
  try {
    expect((await deleteHusk(alice, threadId)).status).toBe(202);
    await h.app.services.turns.idle();
  } finally {
    h.db.query = query;
  }
  await until(() =>
    stream.frames.some((frame) =>
      frame.notices.some((notice) => notice.kind === "husk-delete-failed"),
    ),
  );
  stream.unsubscribe();
  const withNotice = stream.frames.filter((frame) =>
    frame.notices.some((notice) => notice.kind === "husk-delete-failed"),
  );
  expect(withNotice.map((frame) => frame.husk?.state)).toEqual(
    withNotice.map(() => "running"),
  );
  expect((await huskOf(threadId)).state).toBe("running");
});

test("Delete husk that a retry starts before the failed delete ends stays deleting until the retry ends (#932)", async () => {
  const { alice, newThread } = await setup();
  let failNext: ((job: Job) => JobError | undefined) | undefined;
  let holding = false;
  const held: Job[] = [];
  const fake = await host({
    fail: (job) => failNext?.(job),
    hold: (job) => {
      if (!holding || job.kind !== "stop") return false;
      held.push(job);
      return true;
    },
  });
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: huskId } = await huskOf(threadId);
  failNext = failOnce("internal", (job) => job.kind === "stop");
  // The failed delete ends before its notice is written. A retry in that
  // gap starts a new delete, which the end of the first must not end.
  const query = h.db.query.bind(h.db);
  let retry: Promise<{ status: number }> | undefined;
  h.db.query = (async (text: string, params?: unknown[]) => {
    if (!retry && text.startsWith("INSERT INTO thread_notices")) {
      holding = true;
      retry = deleteHusk(alice, threadId);
      await retry;
    }
    return query(text, params);
  }) as typeof h.db.query;
  try {
    expect((await deleteHusk(alice, threadId)).status).toBe(202);
    await until(() => retry !== undefined);
    expect((await retry)?.status).toBe(202);
  } finally {
    h.db.query = query;
  }
  await until(() => held.length === 1);
  // The first delete ended (its notice is there), and the retry still runs.
  await until(async () => (await noticesOf(threadId)).length === 1);
  expect((await threadOf(alice, threadId)).husk.state).toBe("deleting");
  holding = false;
  fake.agent.completeJobs();
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn", "stop", "stop", "delete"]);
  expect((await threadOf(alice, threadId)).husk.state).toBe("deleted");
});

test("Delete husk of a stopped husk whose delete fails leaves it stopped and adds the notice (#780)", async () => {
  const { alice, newThread } = await setup();
  let failNext: ((job: Job) => JobError | undefined) | undefined;
  const fake = await host({ fail: (job) => failNext?.(job) });
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: huskId } = await huskOf(threadId);
  await reportStopped(fake, huskId);
  failNext = failOnce("internal", (job) => job.kind === "delete");
  expect((await deleteHusk(alice, threadId)).status).toBe(202);
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn", "delete"]);
  expect((await huskOf(threadId)).state).toBe("stopped");
  expect(fake.agent.husks.get(huskId)).toBe("stopped");
  const view = await threadOf(alice, threadId);
  expect(view.husk.state).toBe("stopped");
  expect(await noticesOf(threadId)).toEqual([
    {
      kind: "husk-delete-failed",
      message:
        "The host did not delete the husk. The husk did not delete: test internal",
    },
  ]);
});

test("Delete husk whose jobs find a running turn under the lock sends no job, leaves the husk, and adds the notice (#780)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: huskId } = await huskOf(threadId);
  const [last] = await h.db.query<{ id: string }>(
    "SELECT id FROM turns WHERE thread_id = $1",
    [threadId],
  );
  const release = await holdLock(threadId);
  const stream = watchThread(
    threadId,
    alice.id,
    alice.client.session as string,
  );
  const reply = await deleteHusk(alice, threadId);
  expect(reply.status).toBe(202);
  expect(reply.body.thread.husk.state).toBe("deleting");
  // A pump that got the lock before the delete's jobs starts a turn. The
  // test marks the earlier turn running under the held lock, in its place.
  await h.db.query("UPDATE turns SET status = 'running' WHERE id = $1", [
    last?.id,
  ]);
  await release();
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);
  expect(fake.agent.husks.get(huskId)).toBe("running");
  expect(await noticesOf(threadId)).toEqual([
    {
      kind: "husk-delete-failed",
      message:
        "The host did not delete the husk. A turn started in this husk before the delete. Wait for it to end, or cancel it, then delete the husk.",
    },
  ]);
  await until(() => stream.frames.at(-1)?.husk?.state === "running");
  stream.unsubscribe();
});

test("Delete husk whose husk moved to another host under the lock sends no job and adds the notice (#780)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: huskId } = await huskOf(threadId);
  await addHost(h, "host-2");
  const release = await holdLock(threadId);
  expect((await deleteHusk(alice, threadId)).status).toBe(202);
  // The husk moves while the delete waits for the lock.
  await h.db.query("UPDATE husks SET host_id = 'host-2' WHERE id = $1", [
    huskId,
  ]);
  await release();
  await h.app.services.turns.idle();
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);
  expect(await noticesOf(threadId)).toEqual([
    {
      kind: "husk-delete-failed",
      message:
        "The host did not delete the husk. The husk moved to another host. Try again.",
    },
  ]);
  expect((await threadOf(alice, threadId)).husk.state).toBe("running");
});

test("Delete husk of a husk whose host is not connected gives 502 husk-job-failed and sends no job", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: huskId } = await huskOf(threadId);
  fake.agent.disconnect();
  await until(() => !h.app.services.hub.isConnected("host-1"));
  const reply = await deleteHusk(alice, threadId);
  expect(reply.status).toBe(502);
  expect(reply.body.error.code).toBe("husk-job-failed");
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);
  expect(await noticesOf(threadId)).toEqual([]);
});

// #670: a turn that fails before its husk starts never reached the agent, so
// the next turns send its text first, in the prompt only.
const NO_START = "Incus exec fault";
const sendText = (user: ActiveUser, threadId: string, text: string) => {
  const turnId = crypto.randomUUID();
  return user.client
    .req("POST", `/api/threads/${threadId}/messages`, { turnId, text })
    .then(() => turnId);
};
const turnStatus = async (user: ActiveUser, threadId: string, turnId: string) =>
  (await turnsOf(user, threadId)).find((t: { id: string }) => t.id === turnId)
    ?.status;
const EARLIER = "An earlier message did not reach you:";
const LATEST = "The latest message:";
// The header of a message from the web UI (#939).
const WEB = "[Message from alice via the web UI.]\n";

test("a turn that fails at spawn is sent first in the next turn's prompt, and each stored text stays the same (#670)", async () => {
  const { alice, newThread } = await setup();
  let spawns = 0;
  const fake = await host({
    autoComplete: true,
    fail: (job) =>
      job.kind === "spawn" && ++spawns === 1
        ? { code: "internal", message: NO_START }
        : undefined,
  });
  const threadId = await newThread();
  const first = await sendText(alice, threadId, "Do the task");
  await until(
    async () => (await turnStatus(alice, threadId, first)) === "failed",
  );
  expect(fake.prompts.has(first)).toBe(false);
  const second = await sendText(
    alice,
    threadId,
    "Do the task of the first message",
  );
  await until(
    async () => (await turnStatus(alice, threadId, second)) === "running",
  );
  await until(() => fake.prompts.has(second));
  expect(fake.prompts.get(second)).toBe(
    `${EARLIER}\n${WEB}Do the task\n\n${LATEST}\n${WEB}Do the task of the first message`,
  );
  // The stored texts do not change.
  const stored = await h.db.query<{ turn_id: string; text: string }>(
    "SELECT turn_id, text FROM messages WHERE thread_id = $1",
    [threadId],
  );
  expect(Object.fromEntries(stored.map((r) => [r.turn_id, r.text]))).toEqual({
    [first]: "Do the task",
    [second]: "Do the task of the first message",
  });
  // The second turn reached the runner: the third sends only its own text.
  await until(async () => {
    fake.finish();
    return (await turnStatus(alice, threadId, second)) === "completed";
  });
  const third = await sendText(alice, threadId, "Next");
  await until(() => fake.prompts.has(third));
  expect(fake.prompts.get(third)).toBe(`${WEB}Next`);
});

test("a turn that reached the runner and then failed is not sent again (#670)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  const first = await sendText(alice, threadId, "Lost in the run");
  await until(
    async () => (await turnStatus(alice, threadId, first)) === "running",
  );
  await until(() => fake.prompts.has(first));
  await h.app.services.turns.failForCredential(first, "The credential broke.");
  await until(
    async () => (await turnStatus(alice, threadId, first)) === "failed",
  );
  const second = await sendText(alice, threadId, "Go on");
  await until(() => fake.prompts.has(second));
  expect(fake.prompts.get(second)).toBe(`${WEB}Go on`);
});

test("two turns that fail at spawn are sent oldest first in the next prompt (#670)", async () => {
  const { alice, newThread } = await setup();
  let spawns = 0;
  const fake = await host({
    fail: (job) =>
      job.kind === "spawn" && ++spawns <= 2
        ? { code: "internal", message: NO_START }
        : undefined,
  });
  const threadId = await newThread();
  const a = await sendText(alice, threadId, "Part one");
  await until(async () => (await turnStatus(alice, threadId, a)) === "failed");
  h.advance(10);
  const b = await sendText(alice, threadId, "Part two");
  await until(async () => (await turnStatus(alice, threadId, b)) === "failed");
  h.advance(10);
  const c = await sendText(alice, threadId, "Part three");
  await until(() => fake.prompts.has(c));
  expect(fake.prompts.get(c)).toBe(
    `${EARLIER}\n${WEB}Part one\n\n${EARLIER}\n${WEB}Part two\n\n${LATEST}\n${WEB}Part three`,
  );
});

test("a failed turn that is newer than the starting turn (a later queued_at) is not in its prompt (#670)", async () => {
  const { alice, newThread } = await setup();
  let spawns = 0;
  const fake = await host({
    fail: (job) =>
      job.kind === "spawn" && ++spawns <= 2
        ? { code: "internal", message: NO_START }
        : undefined,
  });
  const threadId = await newThread();
  const older = await sendText(alice, threadId, "Older lost");
  await until(
    async () => (await turnStatus(alice, threadId, older)) === "failed",
  );
  h.advance(10);
  const newer = await sendText(alice, threadId, "Newer lost");
  await until(
    async () => (await turnStatus(alice, threadId, newer)) === "failed",
  );
  // As after a send-now: this turn is newer than the turn that starts next.
  await h.db.query(
    "UPDATE turns SET queued_at = queued_at + interval '1 day' WHERE id = $1",
    [newer],
  );
  h.advance(10);
  const b = await sendText(alice, threadId, "B");
  await until(() => fake.prompts.has(b));
  expect(fake.prompts.get(b)).toBe(
    `${EARLIER}\n${WEB}Older lost\n\n${LATEST}\n${WEB}B`,
  );
});

test("a cancelled turn with no husk is not in the next prompt (#670)", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  const running = await sendText(alice, threadId, "Running");
  await until(() => fake.prompts.has(running));
  h.advance(10);
  // Queued behind the running turn, then cancelled with no husk.
  const queued = await sendText(alice, threadId, "Cancelled");
  await until(
    async () => (await turnStatus(alice, threadId, queued)) === "queued",
  );
  const cancel = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/turns/${queued}/cancel`,
    {},
  );
  expect(cancel.status).toBe(202);
  expect(await turnStatus(alice, threadId, queued)).toBe("cancelled");
  await until(async () => {
    fake.finish();
    return (await turnStatus(alice, threadId, running)) === "completed";
  });
  h.advance(10);
  const next = await sendText(alice, threadId, "Next");
  await until(() => fake.prompts.has(next));
  expect(fake.prompts.get(next)).toBe(`${WEB}Next`);
});

for (const lostCount of [6, 7]) {
  test(`with ${lostCount} lost texts the prompt has the 5 newest, oldest first, after one line for the rest (#670)`, async () => {
    const { alice, newThread } = await setup();
    let spawns = 0;
    const fake = await host({
      fail: (job) =>
        job.kind === "spawn" && ++spawns <= lostCount
          ? { code: "internal", message: NO_START }
          : undefined,
    });
    const threadId = await newThread();
    for (let i = 1; i <= lostCount; i++) {
      const id = await sendText(alice, threadId, `Lost ${i}`);
      await until(
        async () => (await turnStatus(alice, threadId, id)) === "failed",
      );
      h.advance(10);
    }
    const last = await sendText(alice, threadId, "Last");
    await until(() => fake.prompts.has(last));
    const omitted = lostCount - 5;
    const note =
      omitted === 1
        ? "1 earlier message did not reach you and is not repeated here."
        : `${omitted} earlier messages did not reach you and are not repeated here.`;
    const kept = [];
    for (let i = omitted + 1; i <= lostCount; i++) {
      kept.push(`${EARLIER}\n${WEB}Lost ${i}`);
    }
    expect(fake.prompts.get(last)).toBe(
      [note, ...kept, `${LATEST}\n${WEB}Last`].join("\n\n"),
    );
  });
}

test("exactly 5 lost texts are all sent, with no line about omitted ones (#670)", async () => {
  const { alice, newThread } = await setup();
  let spawns = 0;
  const fake = await host({
    fail: (job) =>
      job.kind === "spawn" && ++spawns <= 5
        ? { code: "internal", message: NO_START }
        : undefined,
  });
  const threadId = await newThread();
  for (let i = 1; i <= 5; i++) {
    const id = await sendText(alice, threadId, `Lost ${i}`);
    await until(
      async () => (await turnStatus(alice, threadId, id)) === "failed",
    );
    h.advance(10);
  }
  const last = await sendText(alice, threadId, "Last");
  await until(() => fake.prompts.has(last));
  expect(fake.prompts.get(last)).toBe(
    [
      ...[1, 2, 3, 4, 5].map((i) => `${EARLIER}\n${WEB}Lost ${i}`),
      `${LATEST}\n${WEB}Last`,
    ].join("\n\n"),
  );
});

/** The server's job timeout in the late spawn tests (#902, #930). */
const LATE_JOB_TIMEOUT_MS = 1_000;

/**
 * A thread whose first husk was deleted with its backup kept, and whose next
 * spawn (the restore) answered after the server's job timeout (#902). The
 * turn failed with HOST_TIMEOUT_REASON, and then the host finished the spawn.
 */
async function lateSpawnThread(
  options: {
    /** Fails the late restore. */
    failRestore?: boolean;
    /** Removes the backup before the late spawn, so it restores nothing. */
    dropBackup?: boolean;
    /** Keeps the late result back, for the test to give with `release`. */
    keepHeld?: boolean;
    /** Fails the late spawn with an `internal` error. */
    failSpawn?: boolean;
  } = {},
) {
  // The setup jobs use the default job timeout, so that a setup job that is
  // slow under the load of a parallel run does not fail the setup (#930,
  // #1103). Only the held spawn gets LATE_JOB_TIMEOUT_MS, below.
  const { alice, newThread } = await setup(SHORT);
  let restoreBroken = false;
  let spawnBroken = false;
  const fake = await host({
    failRestore: () => (restoreBroken ? RESTORE_ERROR : undefined),
    fail: (job) =>
      spawnBroken && job.kind === "spawn"
        ? { code: "internal", message: "test clone broke" }
        : undefined,
  });
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: first } = await huskOf(threadId);
  for (const ms of [2_500, 30_000, 60_000]) {
    h.advance(ms);
    await sweep();
  }
  expect(fake.agent.husks.get(first)).toBe("deleted");
  expect(fake.agent.backups.has(first)).toBe(true);
  if (options.dropBackup) fake.agent.backups.delete(first);
  restoreBroken = options.failRestore === true;
  spawnBroken = options.failSpawn === true;
  // The host sends husk.state before the job result, as the real host agent
  // does. The server gets the spawn result only after its job timeout.
  const jobs = h.app.services.hub.jobs;
  const complete = jobs.complete.bind(jobs);
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held: string | undefined;
  jobs.complete = async (jobId, result) => {
    if (held === undefined && jobId.startsWith("spawn:")) {
      held = jobId;
      await released;
    }
    return complete(jobId, result);
  };
  h.app.services.turns.setJobTimeoutMs(LATE_JOB_TIMEOUT_MS);
  await send(alice, threadId);
  // The held spawn fails the turn after LATE_JOB_TIMEOUT_MS.
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "failed",
    LATE_JOB_TIMEOUT_MS + 5_000,
  );
  // The jobs after the held spawn use the default job timeout again, so the
  // wait of the next turn does not time out when the result is held.
  h.app.services.turns.setJobTimeoutMs(undefined);
  expect((await lastTurn(alice, threadId)).reason).toBe(HOST_TIMEOUT_REASON);
  const { id: late } = await huskOf(threadId);
  expect(late).not.toBe(first);
  expect(held).toBe(`spawn:${late}`);
  const [marked] = await h.db.query(
    "SELECT state, spawn_timed_out_at FROM husks WHERE id = $1",
    [late],
  );
  expect(marked?.spawn_timed_out_at).not.toBeNull();
  // The fake host sends no state for a job that `fail` fails.
  expect(marked?.state).toBe(
    options.failRestore ? "failed" : options.failSpawn ? "creating" : "running",
  );
  if (options.failSpawn) {
    // As the real host agent does, it reports the failed husk first.
    await h.db.query("UPDATE husks SET state = 'failed' WHERE id = $1", [late]);
  }
  if (!options.keepHeld) {
    // The late result comes.
    release();
    await until(
      async () => (await jobs.stored(`spawn:${late}`))?.result !== undefined,
    );
  }
  restoreBroken = false;
  spawnBroken = false;
  const breakRestore = () => {
    restoreBroken = true;
  };
  return { alice, fake, threadId, first, late, release, breakRestore };
}

/** Sends a message and waits for its turn.start on the host. */
async function started(
  user: ActiveUser,
  fake: Awaited<ReturnType<typeof host>>,
  threadId: string,
) {
  const starts = fake.resumed.length;
  await send(user, threadId);
  // The turn.start comes on the host socket after the turn shows running.
  // A turn that failed gets no turn.start, so stop the wait and show why
  // (#930).
  let failed: { status: string; reason: string | null } | undefined;
  await until(async () => {
    if (fake.resumed.length === starts + 1) return true;
    const turn = await lastTurn(user, threadId);
    if (turn?.status === "failed") failed = turn;
    return failed !== undefined;
  });
  expect(failed?.reason).toBeUndefined();
  expect(fake.resumed).toHaveLength(starts + 1);
}

const huskRow = async (huskId: string) =>
  (
    await h.db.query(
      "SELECT state, restored, backup_host_id, spawn_timed_out_at FROM husks WHERE id = $1",
      [huskId],
    )
  )[0];

const sessionOf = async (threadId: string) =>
  (
    await h.db.query("SELECT claude_session_id FROM threads WHERE id = $1", [
      threadId,
    ])
  )[0]?.claude_session_id;

test("a spawn that answers after the job timeout gets the spawn steps on the next turn: restored, the session, and the backup host (#902)", async () => {
  const { alice, fake, threadId, first, late } = await lateSpawnThread();
  // Before the next turn, the late result is not applied.
  expect(await huskRow(late)).toMatchObject({ restored: null });
  expect((await huskRow(first))?.backup_host_id).toBe("host-1");
  expect(await sessionOf(threadId)).toBe("session-abc");

  const spawns = fake.jobs.filter((job) => job.kind === "spawn").length;
  await started(alice, fake, threadId);
  // The turn runs in the late husk, with no new spawn.
  expect(fake.jobs.filter((job) => job.kind === "spawn")).toHaveLength(spawns);
  expect(await huskRow(late)).toMatchObject({
    state: "running",
    restored: true,
    spawn_timed_out_at: null,
  });
  expect((await huskRow(first))?.backup_host_id).toBeNull();
  // The restore was done, so the turn resumes the Claude Code session.
  expect(fake.resumed.at(-1)).toBe("session-abc");
});

test("a late spawn that restored nothing clears the session on the next turn (#902)", async () => {
  const { alice, fake, threadId, first, late } = await lateSpawnThread({
    dropBackup: true,
  });
  await started(alice, fake, threadId);
  expect(await huskRow(late)).toMatchObject({
    restored: false,
    spawn_timed_out_at: null,
  });
  expect((await huskRow(first))?.backup_host_id).toBeNull();
  expect(fake.resumed.at(-1)).toBeNull();
  expect(fake.seeds.at(-1)).toMatchObject({ fromHarness: "claude-code" });
  // The next turn resumes the new session, so the result is applied once.
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  expect(await sessionOf(threadId)).toBe("session-abc");
  await started(alice, fake, threadId);
  expect(fake.resumed.at(-1)).toBe("session-abc");
  expect(fake.seeds.at(-1)).toBeUndefined();
});

test("a late restore-failed result deletes the failed husk and spawns one more time, as an in-time one does (#902)", async () => {
  const { alice, fake, threadId, first, late } = await lateSpawnThread({
    failRestore: true,
  });
  // The late husk failed, but nothing deleted it yet: it holds room.
  expect(fake.agent.husks.get(late)).toBe("failed");
  expect(fake.jobs).not.toContainEqual({ kind: "delete", huskId: late });

  await started(alice, fake, threadId);
  expect(fake.jobs).toContainEqual({ kind: "delete", huskId: late });
  expect(fake.agent.husks.get(late)).toBe("deleted");
  expect(await huskRow(late)).toMatchObject({
    state: "deleted",
    spawn_timed_out_at: null,
  });
  // The one retry restores the same backup in a new husk.
  const retry = fake.jobs.filter((job) => job.kind === "spawn").at(-1) as
    | Extract<Job, { kind: "spawn" }>
    | undefined;
  expect(retry).toMatchObject({ restoreFrom: first });
  expect(retry?.huskId).not.toBe(late);
  expect(await huskRow(retry?.huskId as string)).toMatchObject({
    state: "running",
    restored: true,
  });
  expect((await huskRow(first))?.backup_host_id).toBeNull();
  const [row] = await h.db.query(
    "SELECT restore_retried_at, restore_failed_at FROM threads WHERE id = $1",
    [threadId],
  );
  expect(row).toEqual({ restore_retried_at: null, restore_failed_at: null });
  expect(fake.resumed.at(-1)).toBe("session-abc");
});

test("a late spawn with no stored result counts as no restore: the session is cleared and a warning names the husk (#902)", async () => {
  const { alice, fake, threadId, late } = await lateSpawnThread();
  // The result expires after JOB_ID_RETENTION_MS.
  h.advance(JOB_ID_RETENTION_MS + 1_000);
  expect(await h.app.services.hub.jobs.stored(`spawn:${late}`)).toBeUndefined();
  const spawns = fake.jobs.filter((job) => job.kind === "spawn").length;
  await started(alice, fake, threadId);
  expect(fake.jobs.filter((job) => job.kind === "spawn")).toHaveLength(spawns);
  expect(await huskRow(late)).toMatchObject({
    state: "running",
    restored: false,
    spawn_timed_out_at: null,
  });
  expect(fake.resumed.at(-1)).toBeNull();
  // The turn rebuilds the session from the transcript (#1087).
  expect(fake.seeds.at(-1)).toMatchObject({ fromHarness: "claude-code" });
  expect(
    h.lines.some(
      (line) =>
        line.includes("no stored result of a late spawn") &&
        line.includes(late),
    ),
  ).toBe(true);
});

test("a turn that comes while the late spawn result is still away waits for it, then gets the spawn steps (#902)", async () => {
  const { alice, fake, threadId, first, late, release } = await lateSpawnThread(
    { keepHeld: true },
  );
  const starts = fake.resumed.length;
  await send(alice, threadId);
  await Bun.sleep(100);
  // The husk reports running, but the turn waits for the job result.
  expect((await lastTurn(alice, threadId)).status).toBe("queued");
  expect(fake.resumed).toHaveLength(starts);
  release();
  await until(() => fake.resumed.length === starts + 1);
  expect(await huskRow(late)).toMatchObject({
    restored: true,
    spawn_timed_out_at: null,
  });
  expect((await huskRow(first))?.backup_host_id).toBeNull();
  expect(fake.resumed.at(-1)).toBe("session-abc");
});

test("a turn on a husk that is still creating after a spawn timeout joins the same spawn, gets the spawn steps, and clears the mark (#902)", async () => {
  const { alice, newThread } = await setup(SHORT, { jobTimeoutMs: 1_000 });
  let holdSpawn = false;
  const fake = await host({
    hold: (job) => holdSpawn && job.kind === "spawn",
  });
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: first } = await huskOf(threadId);
  for (const ms of [2_500, 30_000, 60_000]) {
    h.advance(ms);
    await sweep();
  }
  holdSpawn = true;
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "failed",
  );
  expect((await lastTurn(alice, threadId)).reason).toBe(HOST_TIMEOUT_REASON);
  const { id: late, state } = await huskOf(threadId);
  expect(state).toBe("creating");
  expect((await huskRow(late))?.spawn_timed_out_at).not.toBeNull();

  // The next turn joins the spawn that still runs on the host.
  holdSpawn = false;
  const starts = fake.resumed.length;
  await send(alice, threadId);
  await until(async () => (await turnsOf(alice, threadId)).length === 3);
  // The queued turn lets the clone of the late spawn get its token.
  fake.agent.completeJobs();
  await until(() => fake.resumed.length === starts + 1);
  expect(fake.jobs.filter((job) => job.kind === "spawn")).toHaveLength(2);
  expect(await huskRow(late)).toMatchObject({
    state: "running",
    restored: true,
    spawn_timed_out_at: null,
  });
  expect((await huskRow(first))?.backup_host_id).toBeNull();
  expect(fake.resumed.at(-1)).toBe("session-abc");
});

test("a husk that reports running after the late spawn check saw it creating still gets the spawn steps before the turn starts (#1018)", async () => {
  const { alice, newThread } = await setup(SHORT, { jobTimeoutMs: 1_000 });
  let holdSpawn = false;
  const fake = await host({
    hold: (job) => holdSpawn && job.kind === "spawn",
  });
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: first } = await huskOf(threadId);
  for (const ms of [2_500, 30_000, 60_000]) {
    h.advance(ms);
    await sweep();
  }
  holdSpawn = true;
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "failed",
  );
  const { id: late, state } = await huskOf(threadId);
  expect(state).toBe("creating");
  holdSpawn = false;

  // The host reports the husk running right after the late spawn check of
  // the next turn read it as creating, and before the job result comes.
  const query = h.db.query;
  let reported = false;
  h.db.query = (async (text: string, params?: unknown[]) => {
    const rows = await query(text, params);
    if (
      !reported &&
      text.includes("spawn_timed_out_at IS NOT NULL") &&
      rows[0]?.state === "creating"
    ) {
      reported = true;
      await h.app.services.turns.huskState("host-1", {
        type: "husk.state",
        huskId: late,
        state: "running",
        at: h.app.services.now().toISOString(),
      });
    }
    return rows;
  }) as typeof query;
  const starts = fake.resumed.length;
  try {
    await send(alice, threadId);
    await until(async () => (await turnsOf(alice, threadId)).length === 3);
    await until(() => reported);
  } finally {
    h.db.query = query;
  }
  // The turn waits for the spawn result, so it gets no turn.start yet.
  await Bun.sleep(100);
  expect(fake.resumed).toHaveLength(starts);
  fake.agent.completeJobs();
  await until(() => fake.resumed.length === starts + 1);
  expect(await huskRow(late)).toMatchObject({
    state: "running",
    restored: true,
    spawn_timed_out_at: null,
  });
  expect((await huskRow(first))?.backup_host_id).toBeNull();
  expect(fake.resumed.at(-1)).toBe("session-abc");
});

test("a late spawn that failed with another error fails its husk, and the next turn spawns a new husk (#902)", async () => {
  const { alice, fake, threadId, first, late } = await lateSpawnThread({
    failSpawn: true,
  });
  const spawns = fake.jobs.filter((job) => job.kind === "spawn").length;
  await started(alice, fake, threadId);
  const spawned = fake.jobs.filter((job) => job.kind === "spawn");
  expect(spawned).toHaveLength(spawns + 1);
  const retry = spawned.at(-1) as Extract<Job, { kind: "spawn" }>;
  expect(retry.huskId).not.toBe(late);
  expect(retry).toMatchObject({ restoreFrom: first });
  expect(await huskRow(late)).toMatchObject({
    state: "failed",
    spawn_timed_out_at: null,
  });
  expect(await huskRow(retry.huskId)).toMatchObject({
    state: "running",
    restored: true,
  });
  expect(fake.resumed.at(-1)).toBe("session-abc");
});

test("a turn on a late spawn whose host is away waits for the host, not for the job timeout (#902)", async () => {
  const { alice, fake, threadId, late } = await lateSpawnThread({
    keepHeld: true,
  });
  fake.agent.disconnect();
  await until(() => !h.app.services.hub.isConnected("host-1"));
  await send(alice, threadId);
  // Longer than the job timeout of 1 s.
  await Bun.sleep(1_500);
  const turn = await lastTurn(alice, threadId);
  expect(turn.status).toBe("queued");
  expect(turn.waiting).toBeNull();
  expect((await huskRow(late))?.spawn_timed_out_at).not.toBeNull();
});

test("a first husk whose late spawn has no stored result keeps restored null (#902)", async () => {
  const { alice, newThread } = await setup(SHORT, { jobTimeoutMs: 300 });
  const fake = await host();
  const threadId = await newThread();
  const jobs = h.app.services.hub.jobs;
  const complete = jobs.complete.bind(jobs);
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  jobs.complete = async (jobId, result) => {
    if (jobId.startsWith("spawn:")) await released;
    return complete(jobId, result);
  };
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "failed",
  );
  const { id: husk } = await huskOf(threadId);
  release();
  await until(
    async () => (await jobs.stored(`spawn:${husk}`))?.result !== undefined,
  );
  h.advance(JOB_ID_RETENTION_MS + 1_000);
  await started(alice, fake, threadId);
  expect(await huskRow(husk)).toMatchObject({
    state: "running",
    restored: null,
    spawn_timed_out_at: null,
  });
});

test("a late restore-failed result whose one retry also fails blocks the thread, with no third spawn (#902)", async () => {
  const { alice, fake, threadId, late, breakRestore } = await lateSpawnThread({
    failRestore: true,
  });
  breakRestore();
  const spawns = fake.jobs.filter((job) => job.kind === "spawn").length;
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "failed",
  );
  expect((await lastTurn(alice, threadId)).reason).toBe(
    restoreFailedReason(STORED_ERROR),
  );
  // Only the one retry: the late failure was the first try.
  expect(fake.jobs.filter((job) => job.kind === "spawn")).toHaveLength(
    spawns + 1,
  );
  expect(fake.jobs).toContainEqual({ kind: "delete", huskId: late });
  expect((await threadOf(alice, threadId)).restoreFailed).toMatchObject({
    message: STORED_ERROR,
  });
});
