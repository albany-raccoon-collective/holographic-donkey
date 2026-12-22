import { afterEach, expect, test } from "bun:test";
import {
  encodeLine,
  type HuskMcpResult,
  type Job,
  LineDecoder,
} from "@holographic-donkey/protocol";
import type { LifecycleSettings } from "./config.ts";
import { callTool, mcpTools } from "./mcp-tools.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";
import { WORKTREE_NOT_REMOVED_KIND } from "./turns.ts";

// Subthreads (#613, #608 stage 1): `start_subthread` makes a thread that runs
// in the caller's husk. The turns of one husk run one at a time.

let h: Harness;
afterEach(() => h?.close());

const REPO = "scratch-org/scratch-repo";

const SHORT: Partial<LifecycleSettings> = {
  pauseAfterWorkMs: 1_000,
  pauseAfterInteractionMs: 2_000,
  stopAfterMs: 30_000,
  deleteAfterMs: 60_000,
  evictionWindowMs: 5_000,
};

type Exec = Extract<Job, { kind: "exec" }>;

/**
 * alice owns project P and thread S, shared with bob. Turns run until a
 * test ends them. `execs` holds each `exec` job; `execAnswer` answers it.
 */
async function fixture(options: Parameters<typeof startServer>[0] = {}) {
  h = await startServer({ lifecycle: SHORT, ...options });
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  for (const user of [alice, bob]) {
    await user.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: `sk-ant-api03-test-token-not-real-${user.id.slice(0, 4)}`,
    });
  }
  h.github.reach.set("alice-gh", [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const connect = await alice.client.req("POST", "/api/github/connect", {});
  const state = new URL(connect.body.url).searchParams.get("state") as string;
  await alice.client.req(
    "GET",
    `/api/github/callback?code=alice-gh-oauthcode&state=${state}`,
  );
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
  });
  expect(project.status).toBe(201);
  const p = project.body.project.id as string;
  const made = await alice.client.req("POST", "/api/threads", {
    projectId: p,
    title: "Owner",
  });
  const s = made.body.thread.id as string;
  await alice.client.req("POST", `/api/threads/${s}/members`, {
    username: "bob",
  });
  const execs: Exec[] = [];
  const fixtureState = {
    execAnswer: (_job: Exec) => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const jobs: Job[] = [];
  /** Turn IDs whose `turn.stop` the runner never gets, as a runner that does not answer. */
  const dropStops = new Set<string>();
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false },
    host: {
      onStream: (open, channel) => {
        if (open.kind !== "agent-events") return channel.close("no");
        host.runnerFor(open.huskId).attach(channel);
        const inner = channel.onData;
        const lines = new LineDecoder();
        channel.onData = (data) => {
          for (const line of lines.push(data)) {
            const message = JSON.parse(line);
            if (message.type === "turn.stop" && dropStops.has(message.turnId))
              continue;
            inner?.(encodeLine(message));
          }
        };
      },
      exec: (job) => {
        execs.push(job);
        return fixtureState.execAnswer(job);
      },
      fail: (job) => {
        jobs.push(job);
        return undefined;
      },
    },
  });
  let nextId = 1;
  /** One tool call from the husk, as its running turn: the result or the tool error. */
  const tool = async (
    huskId: string,
    turnId: string,
    name: string,
    args: Record<string, unknown>,
    // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
  ): Promise<any> => {
    const response = await host.agent.callMcp(huskId, turnId, {
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const answer = answerOf(response);
    return answer.result.isError
      ? { error: answer.result.structuredContent.error }
      : answer.result.structuredContent;
  };
  return {
    alice,
    bob,
    p,
    s,
    host,
    execs,
    jobs,
    fixtureState,
    dropStops,
    tool,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC answer
const answerOf = (response: HuskMcpResult["response"]): any => {
  if (!response.ok || !("answer" in response)) {
    throw new Error(`no answer: ${JSON.stringify(response)}`);
  }
  return response.answer;
};

const turnRow = async (turnId: string) =>
  (
    await h.db.query<{
      status: string;
      husk_id: string | null;
      waiting: string | null;
      thread_id: string;
    }>("SELECT status, husk_id, waiting, thread_id FROM turns WHERE id = $1", [
      turnId,
    ])
  )[0];

const running = (turnId: string) =>
  until(async () => (await turnRow(turnId))?.status === "running", 10_000);

/** Sends a message as `user`. Returns its turn ID. */
async function send(user: ActiveUser, threadId: string, text = "Go") {
  const turnId = crypto.randomUUID();
  const sent = await user.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text },
  );
  expect(sent.status).toBeLessThan(300);
  return turnId;
}

/** Sends a message and waits until its turn runs. Returns the turn and its husk. */
async function runningTurn(user: ActiveUser, threadId: string) {
  const turnId = await send(user, threadId);
  await running(turnId);
  return { turnId, huskId: (await turnRow(turnId))?.husk_id as string };
}

type Host = Awaited<ReturnType<typeof fixture>>["host"];

/** Ends a running turn in its runner, and waits until the server ends it. */
async function finish(host: Host, huskId: string, turnId: string) {
  await until(() => host.runners.get(huskId)?.running.has(turnId) === true);
  host.runners.get(huskId)?.finishTurns();
  await until(async () => (await turnRow(turnId))?.status === "completed");
}

const threadOf = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}`)).body.thread;

const count = async (sql: string, params: unknown[] = []) =>
  Number((await h.db.query<{ n: string }>(sql, params))[0]?.n ?? 0);

test("start_subthread makes a subthread in the caller's husk with no new husk; a nested one keeps the owner; start_thread and a person's thread keep kind thread", async () => {
  const { alice, bob, p, s, host, tool } = await fixture();
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    title: "Sub",
    turnId: crypto.randomUUID(),
    text: "Make a worktree, then work",
  });
  const sub = started.thread;
  expect(sub).toMatchObject({
    kind: "subthread",
    parentThreadId: s,
    huskThreadId: s,
    depth: 1,
    projectId: p,
    repo: REPO,
    creatorUserId: alice.id,
    title: "Sub",
  });
  // The parent's members are copied.
  expect(
    sub.members.map((m: { username: string }) => m.username).sort(),
  ).toEqual(["alice", "bob"]);
  expect((await threadOf(bob, sub.id)).kind).toBe("subthread");
  // No husk is made for it, and the subthread shows its owner's husk.
  expect(
    await count("SELECT count(*) AS n FROM husks WHERE thread_id = $1", [
      sub.id,
    ]),
  ).toBe(0);
  expect(sub.husk?.state).toBe("running");
  expect(await count("SELECT count(*) AS n FROM husks")).toBe(1);

  // The subthread's turn runs in the owner's husk after the owner's turn.
  await finish(host, caller.huskId, caller.turnId);
  const subTurn = started.turn.id as string;
  await running(subTurn);
  expect((await turnRow(subTurn))?.husk_id).toBe(caller.huskId);
  expect(await count("SELECT count(*) AS n FROM husks")).toBe(1);

  // A subthread of the subthread: the parent is the subthread, the husk is S's.
  const nested = await tool(caller.huskId, subTurn, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "Deeper",
  });
  expect(nested.thread).toMatchObject({
    kind: "subthread",
    parentThreadId: sub.id,
    huskThreadId: s,
    depth: 2,
  });

  // start_thread makes a thread with its own husk, and kind thread.
  const other = await tool(caller.huskId, subTurn, "start_thread", {
    projectId: p,
    turnId: crypto.randomUUID(),
    text: "Own husk",
  });
  expect(other.thread).toMatchObject({
    kind: "thread",
    huskThreadId: null,
    parentThreadId: sub.id,
  });
  await running(other.turn.id);
  expect((await turnRow(other.turn.id))?.husk_id).not.toBe(caller.huskId);
  expect(await threadOf(alice, s)).toMatchObject({
    kind: "thread",
    huskThreadId: null,
    parentThreadId: null,
  });

  // list_threads and get_thread show the kind and the husk's owner.
  const listed = await tool(caller.huskId, subTurn, "list_threads", {});
  expect(
    listed.threads.find((t: { id: string }) => t.id === sub.id),
  ).toMatchObject({ kind: "subthread", huskThreadId: s, parentThreadId: s });
  const got = await tool(caller.huskId, subTurn, "get_thread", {
    threadId: nested.thread.id,
  });
  expect(got.thread).toMatchObject({ kind: "subthread", huskThreadId: s });
});

test("start_subthread from a turn whose sender is not the owner's creator is refused, and no thread is made", async () => {
  const { bob, s, tool } = await fixture();
  const caller = await runningTurn(bob, s);
  const refused = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "Not mine",
  });
  expect(refused.error.code).toBe("forbidden");
  // A call to /mcp is no husk call: it is refused too.
  const viaToken = await callTool(
    mcpTools(h.app.services),
    { userId: bob.id, scope: "send", tokenId: "test-token-id" },
    "start_subthread",
    { turnId: crypto.randomUUID(), text: "No husk" },
    () => {},
  );
  expect(viaToken.structuredContent).toMatchObject({
    error: { code: "forbidden" },
  });
  expect(
    await count(
      "SELECT count(*) AS n FROM threads WHERE parent_thread_id = $1",
      [s],
    ),
  ).toBe(0);
});

test("a subthread counts against the limit of open agent threads", async () => {
  const { alice, s, tool } = await fixture({
    agentLimits: { openThreadsPerSender: 1 },
  });
  const caller = await runningTurn(alice, s);
  const start = () =>
    tool(caller.huskId, caller.turnId, "start_subthread", {
      turnId: crypto.randomUUID(),
      text: "go",
    });
  expect((await start()).thread.kind).toBe("subthread");
  expect((await start()).error.code).toBe("open-thread-limit");
  expect(
    await count("SELECT count(*) AS n FROM threads WHERE husk_thread_id = $1", [
      s,
    ]),
  ).toBe(1);
});

test("a turn of one thread in a husk waits with husk while a turn of another runs, and starts when it ends", async () => {
  const { alice, s, host, tool } = await fixture();
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "Wait for the owner",
  });
  const subTurn = started.turn.id as string;
  await until(async () => (await turnRow(subTurn))?.waiting === "husk");
  expect((await turnRow(subTurn))?.status).toBe("queued");
  // A second turn of the owner waits for its own thread, not for the husk.
  const ownerNext = await send(alice, s);
  await h.app.services.turns.idle();
  expect(await turnRow(ownerNext)).toMatchObject({
    status: "queued",
    waiting: null,
  });

  // The owner's turn ends: the oldest queued turn of the husk, the
  // subthread's, starts. The owner's next turn now waits for the husk.
  await finish(host, caller.huskId, caller.turnId);
  await running(subTurn);
  expect((await turnRow(subTurn))?.waiting).toBeNull();
  await until(async () => (await turnRow(ownerNext))?.waiting === "husk");
  const view = (
    await alice.client.req("GET", `/api/threads/${s}/turns`)
  ).body.turns.find((t: { id: string }) => t.id === ownerNext);
  expect(view.waiting).toBe("husk");
  expect(host.runners.get(caller.huskId)?.running.has(ownerNext)).toBe(false);

  await finish(host, caller.huskId, subTurn);
  await running(ownerNext);
  expect((await turnRow(ownerNext))?.waiting).toBeNull();
});

test("the husk does not pause while any of its threads has a queued or running turn, and pauses when all are idle", async () => {
  const { alice, s, host, tool, jobs } = await fixture();
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "go",
  });
  const subTurn = started.turn.id as string;
  await finish(host, caller.huskId, caller.turnId);
  await running(subTurn);
  const sweep = () => h.app.services.turns.husks.sweep();
  const pauses = () =>
    jobs.filter((job) => job.kind === "pause" && job.huskId === caller.huskId);
  // The owner has no turn, but the subthread's turn runs.
  for (let i = 0; i < 3; i++) {
    h.advance(100_000);
    await sweep();
  }
  expect(pauses()).toHaveLength(0);
  await finish(host, caller.huskId, subTurn);
  h.advance(100_000);
  await sweep();
  expect(pauses()).toHaveLength(1);
});

test("an open stream of a subthread keeps the husk awake", async () => {
  const { alice, s, host, tool, jobs } = await fixture();
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "go",
  });
  await finish(host, caller.huskId, caller.turnId);
  await running(started.turn.id);
  await finish(host, caller.huskId, started.turn.id);
  const stream = new WebSocket(
    `${h.base.replace("http", "ws")}/api/threads/${started.thread.id}/stream`,
    {
      headers: {
        origin: WEB_ORIGIN,
        cookie: `__Host-hd_session=${alice.client.session}`,
      },
    } as never,
  );
  await new Promise((resolve) => {
    stream.onopen = resolve;
  });
  await until(() =>
    h.app.services.events.watched().includes(started.thread.id),
  );
  h.advance(100_000);
  await h.app.services.turns.husks.sweep();
  expect(jobs.filter((job) => job.kind === "pause")).toHaveLength(0);
  stream.close();
  await until(
    () => !h.app.services.events.watched().includes(started.thread.id),
  );
  h.advance(100_000);
  await h.app.services.turns.husks.sweep();
  expect(jobs.filter((job) => job.kind === "pause")).toHaveLength(1);
});

test("a channel reopen lists every running turn of the husk", async () => {
  const { alice, s, host, tool } = await fixture();
  const caller = await runningTurn(alice, s);
  await until(
    () => host.runners.get(caller.huskId)?.running.has(caller.turnId) === true,
  );
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "go",
  });
  const subTurn = started.turn.id as string;
  // Stage 1 runs one turn at a time. Mark the subthread's turn as running
  // in the same husk, as stage 2 will, to see the reopen list both.
  await h.db.query(
    `UPDATE turns SET status = 'running', husk_id = $2, started_at = now(), waiting = NULL
     WHERE id = $1`,
    [subTurn, caller.huskId],
  );
  const runner = host.runners.get(caller.huskId);
  const before = runner?.resumes.length ?? 0;
  host.agent.disconnect();
  await until(() => !h.app.services.hub.isConnected("host-1"));
  await host.connect();
  await until(() => (runner?.resumes.length ?? 0) > before, 10_000);
  const listed = runner?.resumes.at(-1)?.turns.map((t) => t.turnId);
  expect(listed?.sort()).toEqual([caller.turnId, subTurn].sort());
});

test("a delete of the owner with a subthread gives 409 thread-has-subthreads; after the subthread's delete sends its exec jobs, the owner's delete works", async () => {
  const { alice, s, host, tool, execs } = await fixture();
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "go",
  });
  const sub = started.thread.id as string;
  await finish(host, caller.huskId, caller.turnId);
  await running(started.turn.id);

  const refused = await alice.client.req("DELETE", `/api/threads/${s}`);
  expect(refused.status).toBe(409);
  expect(refused.body.error.code).toBe("thread-has-subthreads");
  expect((await threadOf(alice, s)).id).toBe(s);

  // The subthread's delete stops its turn in the shared husk, and removes
  // its worktree with exec jobs. The husk stays.
  expect((await alice.client.req("DELETE", `/api/threads/${sub}`)).status).toBe(
    204,
  );
  expect((await turnRow(started.turn.id))?.status).toBe("failed");
  // The runner got turn.stop, so the turn does not run on in the husk.
  await until(
    () =>
      host.runners.get(caller.huskId)?.running.has(started.turn.id) === false,
  );
  await h.app.services.turns.idle();
  const path = `/workspace/worktrees/${sub}`;
  expect(execs.map((job) => job.command)).toEqual([
    ["test", "-e", path],
    ["git", "-C", "/workspace/repo", "worktree", "remove", "--force", path],
  ]);
  expect(execs.every((job) => job.huskId === caller.huskId)).toBe(true);
  expect(host.agent.husks.get(caller.huskId)).toBe("running");
  expect((await threadOf(alice, s)).notices).toEqual([]);

  expect((await alice.client.req("DELETE", `/api/threads/${s}`)).status).toBe(
    204,
  );
});

test("a delete of a subthread whose worktree is not there sends no remove; a failed remove posts a notice on the owner", async () => {
  const { alice, s, host, tool, execs, fixtureState } = await fixture();
  const caller = await runningTurn(alice, s);
  const start = () =>
    tool(caller.huskId, caller.turnId, "start_subthread", {
      turnId: crypto.randomUUID(),
      text: "go",
    });
  const first = (await start()).thread.id as string;
  const second = (await start()).thread.id as string;
  await finish(host, caller.huskId, caller.turnId);

  fixtureState.execAnswer = () => ({ exitCode: 1, stdout: "", stderr: "" });
  expect(
    (await alice.client.req("DELETE", `/api/threads/${first}`)).status,
  ).toBe(204);
  await h.app.services.turns.idle();
  expect(execs.map((job) => job.command[0])).toEqual(["test"]);
  expect((await threadOf(alice, s)).notices).toEqual([]);

  fixtureState.execAnswer = (job) =>
    job.command[0] === "test"
      ? { exitCode: 0, stdout: "", stderr: "" }
      : { exitCode: 128, stdout: "", stderr: "fatal: worktree is locked\n" };
  expect(
    (await alice.client.req("DELETE", `/api/threads/${second}`)).status,
  ).toBe(204);
  await h.app.services.turns.idle();
  const notices = (await threadOf(alice, s)).notices;
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ kind: WORKTREE_NOT_REMOVED_KIND });
  expect(notices[0].message).toContain(`/workspace/worktrees/${second}`);
  expect(notices[0].message).toContain("fatal: worktree is locked");
});

test("a delete of a subthread succeeds when the husk is paused, sends no exec job, and posts a notice on the owner", async () => {
  const { alice, s, host, tool, execs, jobs } = await fixture();
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "go",
  });
  await finish(host, caller.huskId, caller.turnId);
  await running(started.turn.id);
  await finish(host, caller.huskId, started.turn.id);
  h.advance(100_000);
  await h.app.services.turns.husks.sweep();
  expect(jobs.filter((job) => job.kind === "pause")).toHaveLength(1);
  await until(() => host.agent.husks.get(caller.huskId) === "paused");

  expect(
    (await alice.client.req("DELETE", `/api/threads/${started.thread.id}`))
      .status,
  ).toBe(204);
  await h.app.services.turns.idle();
  expect(execs).toEqual([]);
  // The delete does not wake the husk.
  expect(jobs.filter((job) => job.kind === "wake")).toHaveLength(0);
  const notices = (await threadOf(alice, s)).notices;
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ kind: WORKTREE_NOT_REMOVED_KIND });
  expect(notices[0].message).toContain("the husk is not running");
});

test("a spawn without the backup clears the session of every thread in the husk", async () => {
  const { alice, s, host, tool, jobs } = await fixture();
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "go",
  });
  const sub = started.thread.id as string;
  await finish(host, caller.huskId, caller.turnId);
  await running(started.turn.id);
  await finish(host, caller.huskId, started.turn.id);
  await h.db.query(
    "UPDATE threads SET claude_session_id = 'session-' || id WHERE id = ANY($1::text[])",
    [[s, sub]],
  );
  // The husk is gone with no backup, so the next spawn restores nothing.
  await h.app.services.turns.huskState("host-1", {
    type: "husk.state",
    huskId: caller.huskId,
    state: "deleted",
    at: new Date(h.clock.t).toISOString(),
  });
  const next = await send(alice, sub);
  await running(next);
  const huskId = (await turnRow(next))?.husk_id as string;
  expect(huskId).not.toBe(caller.huskId);
  expect(
    jobs.filter((job) => job.kind === "spawn").map((job) => job.huskId),
  ).toEqual([caller.huskId, huskId]);
  const sessions = await h.db.query<{ claude_session_id: string | null }>(
    "SELECT claude_session_id FROM threads WHERE id = ANY($1::text[])",
    [[s, sub]],
  );
  expect(sessions.map((row) => row.claude_session_id)).toEqual([null, null]);
  // The new husk belongs to the owner.
  expect(
    await count(
      "SELECT count(*) AS n FROM husks WHERE id = $1 AND thread_id = $2",
      [huskId, s],
    ),
  ).toBe(1);
});

test("an archive of a subthread only hides it; an archive of the owner keeps its subthreads", async () => {
  const { alice, s, host, tool, jobs } = await fixture();
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "go",
  });
  const sub = started.thread.id as string;
  await finish(host, caller.huskId, caller.turnId);
  await running(started.turn.id);
  await finish(host, caller.huskId, started.turn.id);

  const archived = await alice.client.req(
    "POST",
    `/api/threads/${sub}/archive`,
    {},
  );
  expect(archived.status).toBe(200);
  expect(archived.body.thread.archivedAt).not.toBeNull();
  await h.app.services.turns.idle();
  expect(jobs.filter((job) => job.kind === "pause")).toHaveLength(0);

  // The owner's archive pauses the husk, and the subthread stays as it is.
  await alice.client.req("POST", `/api/threads/${sub}/unarchive`, {});
  expect(
    (await alice.client.req("POST", `/api/threads/${s}/archive`, {})).status,
  ).toBe(200);
  await until(() => jobs.some((job) => job.kind === "pause"));
  expect((await threadOf(alice, sub)).archivedAt).toBeNull();
});

test("a delete of a subthread starts the owner's waiting turn, also when the runner does not answer turn.stop", async () => {
  const { alice, s, host, tool, dropStops } = await fixture();
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "go",
  });
  const subTurn = started.turn.id as string;
  await finish(host, caller.huskId, caller.turnId);
  await running(subTurn);
  await until(
    () => host.runners.get(caller.huskId)?.running.has(subTurn) === true,
  );
  const ownerNext = await send(alice, s);
  await until(async () => (await turnRow(ownerNext))?.waiting === "husk");
  // The runner never gets the stop, so it sends no turn.ended to kick the pump.
  dropStops.add(subTurn);
  expect(
    (await alice.client.req("DELETE", `/api/threads/${started.thread.id}`))
      .status,
  ).toBe(204);
  await running(ownerNext);
  expect((await turnRow(ownerNext))?.waiting).toBeNull();
  expect(host.runners.get(caller.huskId)?.running.has(subTurn)).toBe(true);
});
