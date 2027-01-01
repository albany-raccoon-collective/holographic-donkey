import { afterEach, expect, test } from "bun:test";
import {
  encodeLine,
  type HuskMcpResult,
  type Job,
  LineDecoder,
} from "@holographic-donkey/protocol";
import type { LifecycleSettings } from "./config.ts";
import { sha256 } from "./crypto.ts";
import { callTool, mcpTools } from "./mcp-tools.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  reauth,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";
import {
  MIXED_GITHUB_USERS_MESSAGE,
  WORKTREE_NOT_REMOVED_KIND,
} from "./turns.ts";

// Subthreads (#613, #608 stage 1): `start_subthread` makes a thread that runs
// in the caller's husk. The turns of one husk run one at a time, unless its
// runner accepts turnIdEnv (#617).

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
 * The runner does not accept `turnIdEnv`, so the husk runs one turn at a
 * time (#613), unless `together` is true (#617).
 */
async function fixture(
  options: Parameters<typeof startServer>[0] = {},
  together = false,
) {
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
    /** Each agent-events channel, oldest first. */
    channels: [] as { close: (reason: string) => void }[],
    /** Called with each job before it runs. */
    onJob: (_job: Job) => {},
    /** While true, the runner does not get runner.hello; `releaseHello` sends it. */
    holdHello: false,
    releaseHello: () => {},
  };
  const jobs: Job[] = [];
  /** Turn IDs whose `turn.stop` the runner never gets, as a runner that does not answer. */
  const dropStops = new Set<string>();
  const host = await connectHost(h, "host-1", {
    runner: {
      autoComplete: false,
      ...(together ? {} : { turnStartFields: ["effort"] }),
    },
    host: {
      onStream: (open, channel) => {
        if (open.kind !== "agent-events") return channel.close("no");
        fixtureState.channels.push(channel);
        host.runnerFor(open.huskId).attach(channel);
        const inner = channel.onData;
        const lines = new LineDecoder();
        channel.onData = (data) => {
          for (const line of lines.push(data)) {
            const message = JSON.parse(line);
            if (message.type === "turn.stop" && dropStops.has(message.turnId))
              continue;
            if (message.type === "runner.hello" && fixtureState.holdHello) {
              fixtureState.releaseHello = () => inner?.(encodeLine(message));
              continue;
            }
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
        fixtureState.onJob(job);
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
    turnIdFrom: "husk" | "host" = "host",
    // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
  ): Promise<any> => {
    const response = await host.agent.callMcp(
      huskId,
      turnId,
      {
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: { name, arguments: args },
      },
      turnIdFrom,
    );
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

/** Waits until the runner has the turn: the server sets `started_at` only on its `turn.started`. */
const inRunner = (turnId: string) =>
  until(
    async () =>
      (
        await h.db.query(
          "SELECT 1 FROM turns WHERE id = $1 AND started_at IS NOT NULL",
          [turnId],
        )
      ).length === 1,
    10_000,
  );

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

/** One tool call to /mcp with a send token of `user` (#788): the result or the tool error. */
async function viaMcp(
  user: ActiveUser,
  name: string,
  args: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
): Promise<any> {
  const result = await callTool(
    mcpTools(h.app.services),
    {
      userId: user.id,
      scope: "send",
      tokenId: "test-token-id",
      tokenName: "test-token",
    },
    name,
    args,
    () => {},
  );
  const content = result.structuredContent as { error?: unknown };
  return result.isError ? { error: content.error } : content;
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
  // A call to /mcp that names the parent is refused too (#788).
  const viaToken = await viaMcp(bob, "start_subthread", {
    parentThreadId: s,
    turnId: crypto.randomUUID(),
    text: "Not mine",
  });
  expect(viaToken.error.code).toBe("forbidden");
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

test("a delete of a subthread whose host never answers the exec job frees the owner's lock after the exec wait, and posts a notice on the owner (#654)", async () => {
  // The turn jobs wait 10 minutes (the default), the exec job only 300 ms.
  const { alice, s, host, tool } = await fixture({ worktreeExecWaitMs: 300 });
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "go",
  });
  await finish(host, caller.huskId, caller.turnId);
  await running(started.turn.id);
  await finish(host, caller.huskId, started.turn.id);
  // Jobs now wait for completeJobs(), so the host never answers.
  (
    host.agent as unknown as { options: { autoComplete?: boolean } }
  ).options.autoComplete = false;

  const at = performance.now();
  expect(
    (await alice.client.req("DELETE", `/api/threads/${started.thread.id}`))
      .status,
  ).toBe(204);
  await until(() =>
    host.agent.runningJobIds.some((id) => id.startsWith("exec:")),
  );
  // The owner's lock is free when the exec wait ends, not after 10 minutes.
  await h.app.services.turns.idle();
  expect(performance.now() - at).toBeLessThan(3_000);
  // The first job got no answer, so the remove job was not sent.
  expect(
    host.agent.runningJobIds.filter((id) => id.startsWith("exec:")),
  ).toHaveLength(1);
  const notices = (await threadOf(alice, s)).notices;
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ kind: WORKTREE_NOT_REMOVED_KIND });
  expect(notices[0].message).toContain("the host did not answer");
});

test("after the delete of a subthread and of its owner, Turns keeps no husk owner entry for them (#654)", async () => {
  const { alice, s, host, tool } = await fixture();
  const owners = (
    h.app.services.turns as unknown as { owners: Map<string, string> }
  ).owners;
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "go",
  });
  const sub = started.thread.id as string;
  await finish(host, caller.huskId, caller.turnId);
  await running(started.turn.id);
  expect(owners.get(sub)).toBe(s);
  expect(owners.get(s)).toBe(s);

  expect((await alice.client.req("DELETE", `/api/threads/${sub}`)).status).toBe(
    204,
  );
  await h.app.services.turns.idle();
  expect(owners.has(sub)).toBe(false);
  expect(owners.get(s)).toBe(s);
  // A later lock call for the deleted subthread does not add it again.
  h.app.services.turns.kick(sub);
  await h.app.services.turns.idle();
  expect(owners.has(sub)).toBe(false);

  expect((await alice.client.req("DELETE", `/api/threads/${s}`)).status).toBe(
    204,
  );
  await h.app.services.turns.idle();
  expect(owners.has(s)).toBe(false);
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

/** The turn whose token is `token`. */
const tokenTurn = async (token: string) =>
  (
    await h.db.query<{ turn_id: string }>(
      "SELECT turn_id FROM turn_tokens WHERE token_hash = $1",
      [sha256(token)],
    )
  )[0]?.turn_id;

const noTurn = {
  ok: false as const,
  error: expect.objectContaining({ code: "no-active-turn" }),
};

/**
 * In a husk whose runner accepts turnIdEnv: alice's turn A of the owner
 * and bob's turn B of a subthread run at the same time (#617). `prepare`
 * runs before the turns.
 */
async function twoSenders(
  prepare?: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
  const f = await fixture({}, true);
  await prepare?.(f);
  const { alice, bob, s, tool } = f;
  const a = await runningTurn(alice, s);
  const started = await tool(a.huskId, a.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "Sub",
  });
  const sub = started.thread.id as string;
  const first = started.turn.id as string;
  // The subthread's turn runs with the owner's turn, not after it.
  await running(first);
  const b = await send(bob, sub);
  // A second turn of one thread still waits for that thread.
  await h.app.services.turns.idle();
  expect(await turnRow(b)).toMatchObject({ status: "queued", waiting: null });
  // The runner must have the turn, or it ignores the turn.stop (#895).
  await inRunner(first);
  const cancelled = await alice.client.req(
    "POST",
    `/api/threads/${sub}/turns/${first}/cancel`,
  );
  expect(cancelled.status).toBeLessThan(300);
  await running(b);
  expect((await turnRow(b))?.husk_id).toBe(a.huskId);
  expect((await turnRow(a.turnId))?.status).toBe("running");
  return { ...f, a, b, sub, first, huskId: a.huskId };
}

test("two running turns of two senders in one husk: each named token request gets its turn's token, and each named husk.mcp runs as its turn's sender (#617)", async () => {
  const { alice, bob, s, host, tool, a, b, huskId } = await twoSenders();
  const tokenA = await host.agent.requestTurnToken(huskId, a.turnId);
  const tokenB = await host.agent.requestTurnToken(huskId, b);
  if (!tokenA.ok || !tokenB.ok) throw new Error("no token");
  expect(await tokenTurn(tokenA.token)).toBe(a.turnId);
  expect(await tokenTurn(tokenB.token)).toBe(b);

  // send_message runs as the caller: the new turn's sender is the sender of
  // the named turn.
  const fromA = await tool(
    huskId,
    a.turnId,
    "send_message",
    { threadId: s, turnId: crypto.randomUUID(), text: "from A" },
    "husk",
  );
  const fromB = await tool(
    huskId,
    b,
    "send_message",
    { threadId: s, turnId: crypto.randomUUID(), text: "from B" },
    "husk",
  );
  expect(fromA.turn.senderUserId).toBe(alice.id);
  expect(fromB.turn.senderUserId).toBe(bob.id);

  // A github request is served for a named running turn, and with no name.
  for (const turnId of [a.turnId, b, undefined]) {
    const git = await host.agent.requestGithubToken(
      huskId,
      { repo: REPO, permission: "read" },
      turnId,
    );
    expect(git.ok).toBe(true);
  }
});

/**
 * Two senders in one husk on a public-read-write owner (#755): bob has a
 * GitHub connection, and the project's identity is `identity`.
 */
const twoGithubUsers = (identity: "creator" | "bot") =>
  twoSenders(async ({ alice, bob, s, p }) => {
    h.github.reach.set("bob-gh", []);
    const connect = await bob.client.req("POST", "/api/github/connect", {});
    const state = new URL(connect.body.url).searchParams.get("state");
    await bob.client.req(
      "GET",
      `/api/github/callback?code=bob-gh-oauthcode&state=${state}`,
    );
    if (identity === "bot") {
      await h.db.query(
        "UPDATE projects SET github_identity = 'bot' WHERE id = $1",
        [p],
      );
    }
    await reauth(h, alice);
    const set = await alice.client.req(
      "PATCH",
      `/api/threads/${s}/visibility`,
      { visibility: "public-read-write" },
    );
    expect(set.status).toBe(200);
  });

test("two running turns of two GitHub users in one husk: each named git request gets its own user's token, each user keeps a cached token of their own that is not revoked, and an unnamed request is refused (#755, #765)", async () => {
  const { host, a, b, sub, s, huskId } = await twoGithubUsers("creator");
  const git = async (turnId: string | undefined) =>
    host.agent.requestGithubToken(
      huskId,
      { repo: REPO, permission: "write" },
      turnId,
    );
  const login = async (turnId: string) => {
    const reply = await git(turnId);
    if (!reply.ok || reply.kind !== "github") throw new Error("no token");
    const scoped = h.github.scoped.find((t) => t.token === reply.token);
    const user = await h.github.user(scoped?.from as string);
    expect(reply.identity).toEqual({ kind: "creator", login: user.login });
    return { login: user.login, token: reply.token };
  };
  // The gh token of each turn records its own user's login for its own
  // thread (#764). The server sets a turn to running before it makes that
  // token, so bob's row can come after `twoSenders` returns (#1152). Wait for
  // the rows, else bob's row can come after a DELETE below.
  const byKey = (rows: { thread_id: string; login: string }[]) =>
    rows.map((r) => `${r.thread_id} ${r.login}`).sort();
  const loginRows = async () =>
    byKey(
      await h.db.query<{ thread_id: string; login: string }>(
        "SELECT thread_id, login FROM thread_github_logins",
      ),
    );
  // alice's turns A and `first` record alice's login, bob's turn B records
  // bob's login, each only for its own thread.
  const ghLogins = byKey([
    { thread_id: s, login: "alice-gh" },
    { thread_id: sub, login: "alice-gh" },
    { thread_id: sub, login: "bob-gh" },
  ]);
  await until(async () => (await loginRows()).length >= 3, 10_000);
  expect(await loginRows()).toEqual(ghLogins);
  // See that git tokens record the logins too (#764).
  await h.db.query("DELETE FROM thread_github_logins");
  // A creator row with no user, from before #765, that no request can use:
  // the first mint revokes it.
  await h.db.query(
    `INSERT INTO husk_git_tokens (husk_id, permission, token_sealed, identity, login, repo, expires_at, user_id)
     VALUES ($1, 'write', $2, 'creator', 'old-gh', $3, $4, '')`,
    [
      huskId,
      await h.box.seal("old-token-not-real", `git:${huskId}:write`),
      REPO,
      new Date(h.clock.t + 3_600_000),
    ],
  );
  const a1 = await login(a.turnId);
  expect(a1.login).toBe("alice-gh");
  await until(() =>
    h.github.revoked.some((r) => r.token === "old-token-not-real"),
  );
  // A cached token also records its login (#764).
  await h.db.query("DELETE FROM thread_github_logins");
  expect(await login(a.turnId)).toEqual(a1);
  expect(
    await h.db.query("SELECT thread_id, login FROM thread_github_logins"),
  ).toEqual([{ thread_id: s, login: "alice-gh" }]);
  // alice's token is cached, but bob's turn gets a new token of his own.
  const b1 = await login(b);
  expect(b1.login).toBe("bob-gh");
  expect(b1.token).not.toBe(a1.token);
  // The users alternate: each gets their own cached token again, never the
  // other user's (#765).
  for (let i = 0; i < 3; i++) {
    expect(await login(a.turnId)).toEqual(a1);
    expect(await login(b)).toEqual(b1);
  }
  // No mint of one user revoked the token of the other.
  await h.app.services.turns.idle();
  expect(h.github.revoked.map((r) => r.token)).not.toContain(a1.token);
  expect(h.github.revoked.map((r) => r.token)).not.toContain(b1.token);
  const rows = await h.db.query(
    "SELECT login FROM husk_git_tokens WHERE husk_id = $1 AND permission = 'write' ORDER BY login",
    [huskId],
  );
  expect(rows).toEqual([{ login: "alice-gh" }, { login: "bob-gh" }]);
  // The thread of each turn records the login of its token (#764).
  const logins = await h.db.query(
    "SELECT thread_id, login FROM thread_github_logins WHERE login IN ('alice-gh', 'bob-gh') ORDER BY login",
  );
  expect(logins).toEqual([
    { thread_id: s, login: "alice-gh" },
    { thread_id: sub, login: "bob-gh" },
  ]);
  // With no turn named, the server cannot tell which user, so it refuses.
  expect(await git(undefined)).toEqual({
    ok: false,
    error: { code: "unavailable", message: MIXED_GITHUB_USERS_MESSAGE },
  });
  for (const permission of ["read", "write"] as const) {
    expect(
      await host.agent.requestGithubToken(huskId, { repo: REPO, permission }),
    ).toMatchObject({ ok: false, error: { code: "unavailable" } });
  }
  // A pause revokes the cached token of each user.
  await h.app.services.turns.huskState("host-1", {
    type: "husk.state",
    huskId,
    state: "paused",
    at: new Date(h.clock.t).toISOString(),
  });
  await until(() =>
    [a1.token, b1.token].every((t) =>
      h.github.revoked.some((r) => r.token === t),
    ),
  );
  expect(
    await h.db.query("SELECT 1 FROM husk_git_tokens WHERE husk_id = $1", [
      huskId,
    ]),
  ).toEqual([]);
});

test("two running turns of two senders in one husk of a bot project: an unnamed git request still gets the bot's token (#755)", async () => {
  const { host, huskId } = await twoGithubUsers("bot");
  expect(
    await host.agent.requestGithubToken(huskId, {
      repo: REPO,
      permission: "write",
    }),
  ).toMatchObject({
    ok: true,
    identity: { kind: "bot", login: h.github.botLogin },
  });
});

test("with two running turns, a turn token request or a husk.mcp that names no turn gets no-active-turn; with one, it works as before (#617)", async () => {
  const { alice, host, a, b, sub, huskId } = await twoSenders();
  expect(await host.agent.requestTurnToken(huskId)).toEqual(noTurn);
  const ping = { jsonrpc: "2.0" as const, id: 1, method: "tools/list" };
  // turnIdFrom host: the host agent chose the turn, and the husk named none.
  expect(await host.agent.callMcp(huskId, a.turnId, ping)).toEqual(noTurn);
  expect(await host.agent.callMcp(huskId, b, ping)).toEqual(noTurn);

  // The runner must have the turn, or it ignores the turn.stop (#895).
  await inRunner(b);
  const cancelled = await alice.client.req(
    "POST",
    `/api/threads/${sub}/turns/${b}/cancel`,
  );
  expect(cancelled.status).toBeLessThan(300);
  await until(async () => (await turnRow(b))?.status === "cancelled");
  const token = await host.agent.requestTurnToken(huskId);
  if (!token.ok) throw new Error("no token");
  expect(await tokenTurn(token.token)).toBe(a.turnId);
  const listed = await host.agent.callMcp(huskId, a.turnId, ping);
  expect(listed.ok).toBe(true);
  expect(await host.agent.callMcp(huskId, b, ping)).toEqual(noTurn);
});

test("a call that names a turn of another husk, or a turn that is not running, gets no-active-turn (#617)", async () => {
  const { p, host, tool, a, first, huskId } = await twoSenders();
  const other = await tool(
    huskId,
    a.turnId,
    "start_thread",
    { projectId: p, turnId: crypto.randomUUID(), text: "Own husk" },
    "husk",
  );
  const otherTurn = other.turn.id as string;
  await running(otherTurn);
  const otherHusk = (await turnRow(otherTurn))?.husk_id as string;
  expect(otherHusk).not.toBe(huskId);
  // `first` was cancelled: it ran in this husk, but runs no more.
  for (const turnId of [otherTurn, first, crypto.randomUUID()]) {
    expect(await host.agent.requestTurnToken(huskId, turnId)).toEqual(noTurn);
    expect(
      await host.agent.requestGithubToken(
        huskId,
        { repo: REPO, permission: "read" },
        turnId,
      ),
    ).toEqual(noTurn);
    expect(
      await host.agent.callMcp(
        huskId,
        turnId,
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        "husk",
      ),
    ).toEqual(noTurn);
  }
  // The other husk's own turn is served there.
  const own = await host.agent.requestTurnToken(otherHusk, otherTurn);
  expect(own.ok).toBe(true);
});

test("a turn that started without turnIdEnv, after a late runner report, runs alone in its husk (#617)", async () => {
  const f = await fixture({ runnerAcceptsTimeoutMs: 300 }, true);
  const { alice, s, host, tool, fixtureState } = f;
  fixtureState.holdHello = true;
  const a = await runningTurn(alice, s);
  // The report comes after the wait, so turn.start has no turnIdEnv.
  await until(() => host.runners.get(a.huskId)?.running.has(a.turnId) === true);
  expect(host.runners.get(a.huskId)?.refusedStarts).toEqual([]);
  fixtureState.holdHello = false;
  fixtureState.releaseHello();
  await until(() => (host.runners.get(a.huskId)?.hellos ?? 0) === 1);
  const started = await tool(a.huskId, a.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "Sub",
  });
  const subTurn = started.turn.id as string;
  await until(async () => (await turnRow(subTurn))?.waiting === "husk");
  await h.app.services.turns.idle();
  expect((await turnRow(subTurn))?.status).toBe("queued");

  // A's end lets the subthread's turn start, now with turnIdEnv.
  await finish(host, a.huskId, a.turnId);
  await running(subTurn);
  await until(() => host.runners.get(a.huskId)?.running.has(subTurn) === true);
  await h.app.services.turns.idle();
  const envs = await h.db.query<{ id: string; turn_id_env: boolean }>(
    "SELECT id, turn_id_env FROM turns WHERE id = ANY($1::text[])",
    [[a.turnId, subTurn]],
  );
  expect(Object.fromEntries(envs.map((r) => [r.id, r.turn_id_env]))).toEqual({
    [a.turnId]: false,
    [subTurn]: true,
  });
});

test("while a new husk clones, a github request that names a turn gets no-active-turn; the clone, which names none, gets its token (#617)", async () => {
  const { alice, s, host, fixtureState } = await fixture({}, true);
  const answers: Promise<unknown>[] = [];
  fixtureState.onJob = (job) => {
    if (job.kind !== "spawn") return;
    for (const turnId of [crypto.randomUUID(), undefined]) {
      answers.push(
        host.agent.requestGithubToken(
          job.huskId,
          { repo: REPO, permission: "read" },
          turnId,
        ),
      );
    }
  };
  const a = await runningTurn(alice, s);
  expect(answers).toHaveLength(2);
  const [named, unnamed] = await Promise.all(answers);
  expect(named).toEqual(noTurn);
  expect(unnamed).toMatchObject({ ok: true, kind: "github" });
  expect(a.huskId).toBeTruthy();
});

test("after a channel reopen, a turn of another thread waits with husk until the runner reports turnIdEnv, then runs beside the running turn (#617)", async () => {
  const { alice, s, host, tool, fixtureState } = await fixture({}, true);
  const a = await runningTurn(alice, s);
  await until(async () => {
    const row = await h.db.query<{ turn_id_env: boolean; started: boolean }>(
      "SELECT turn_id_env, started_at IS NOT NULL AS started FROM turns WHERE id = $1",
      [a.turnId],
    );
    return row[0]?.turn_id_env === true && row[0]?.started === true;
  });
  fixtureState.holdHello = true;
  fixtureState.channels[0]?.close("gone");
  await until(() => fixtureState.channels.length === 2, 10_000);
  const started = await tool(a.huskId, a.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "Sub",
  });
  const subTurn = started.turn.id as string;
  // The new channel's runner has not reported, so the husk runs one turn.
  await until(async () => (await turnRow(subTurn))?.waiting === "husk");
  fixtureState.holdHello = false;
  fixtureState.releaseHello();
  await running(subTurn);
  expect((await turnRow(a.turnId))?.status).toBe("running");
  expect(host.runners.get(a.huskId)?.running.has(a.turnId)).toBe(true);
}, 20_000);

test("in a turnIdEnv husk, two threads whose turns wait while a turn without turnIdEnv runs alone both run when it ends (#617)", async () => {
  const { alice, s, host, tool, fixtureState } = await fixture(
    { runnerAcceptsTimeoutMs: 300 },
    true,
  );
  fixtureState.holdHello = true;
  const a = await runningTurn(alice, s);
  // The report comes after the wait, so A has no turnIdEnv and runs alone.
  await until(() => host.runners.get(a.huskId)?.running.has(a.turnId) === true);
  fixtureState.holdHello = false;
  fixtureState.releaseHello();
  await until(() => (host.runners.get(a.huskId)?.hellos ?? 0) === 1);
  const queued: string[] = [];
  for (const text of ["B", "C"]) {
    const started = await tool(a.huskId, a.turnId, "start_subthread", {
      turnId: crypto.randomUUID(),
      text,
    });
    queued.push(started.turn.id as string);
  }
  for (const turnId of queued) {
    await until(async () => (await turnRow(turnId))?.waiting === "husk");
  }
  await finish(host, a.huskId, a.turnId);
  for (const turnId of queued) await running(turnId);
  expect((await turnRow(queued[0] as string))?.husk_id).toBe(a.huskId);
  expect((await turnRow(queued[1] as string))?.husk_id).toBe(a.huskId);
});

test("Delete husk of a subthread gives husk-is-shared, and of the owner turn-active while the subthread's turn runs; then it deletes the shared husk (#671)", async () => {
  const { alice, s, host, tool, jobs } = await fixture();
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "go",
  });
  const sub = started.thread.id as string;
  const subTurn = started.turn.id as string;
  // From the route and from the tool, also as the subthread's creator.
  const shared = await alice.client.req(
    "POST",
    `/api/threads/${sub}/delete-husk`,
    {},
  );
  expect(shared.status).toBe(409);
  expect(shared.body.error.code).toBe("husk-is-shared");
  const sharedTool = await tool(caller.huskId, caller.turnId, "delete_husk", {
    threadId: sub,
  });
  expect(sharedTool.error.code).toBe("husk-is-shared");

  await finish(host, caller.huskId, caller.turnId);
  await running(subTurn);
  // The owner has no turn, but the subthread's turn runs in its husk.
  const busy = await alice.client.req(
    "POST",
    `/api/threads/${s}/delete-husk`,
    {},
  );
  expect(busy.status).toBe(409);
  expect(busy.body.error.code).toBe("turn-active");
  const lifecycle = () =>
    jobs
      .filter((job) => "huskId" in job && job.huskId === caller.huskId)
      .map((job) => job.kind)
      .filter((kind) => kind !== "exec");
  expect(lifecycle()).toEqual(["spawn"]);

  await finish(host, caller.huskId, subTurn);
  expect(
    (await alice.client.req("POST", `/api/threads/${s}/delete-husk`, {}))
      .status,
  ).toBe(202);
  // The jobs run in the background (#780).
  await h.app.services.turns.idle();
  expect(lifecycle()).toEqual(["spawn", "stop", "delete"]);
  expect(jobs.find((job) => job.kind === "delete")).toEqual({
    kind: "delete",
    huskId: caller.huskId,
    keepBackup: true,
  });
  expect((await threadOf(alice, sub)).husk.state).toBe("deleted");
});

test("Retry restore on a subthread clears the block of the husk's owner, and posts the notice there (#739)", async () => {
  const { alice, bob, s, host, tool } = await fixture();
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "go",
  });
  const sub = started.thread.id as string;
  await finish(host, caller.huskId, caller.turnId);
  await finish(host, caller.huskId, started.turn.id as string);
  await h.db.query(
    "UPDATE threads SET restore_failed_at = now(), restore_failed_message = 'broken' WHERE id = $1",
    [s],
  );
  expect((await threadOf(alice, s)).restoreFailed).not.toBeNull();
  const reply = await bob.client.req(
    "POST",
    `/api/threads/${sub}/retry-restore`,
    {},
  );
  expect(reply.status).toBe(204);
  const owner = await threadOf(alice, s);
  expect(owner.restoreFailed).toBeNull();
  expect(owner.notices.map((n: { message: string }) => n.message)).toEqual([
    "bob retried the restore.",
  ]);
  const again = await bob.client.req(
    "POST",
    `/api/threads/${sub}/retry-restore`,
    {},
  );
  expect(again.body.error.code).toBe("not-blocked");
});

// start_subthread from /mcp (#788): a caller outside HD names the parent.

const sweep = () => h.app.services.turns.husks.sweep();

test("start_subthread from /mcp makes a subthread in the husk of the parent's owner, with the parent's members and no source turn; its turn runs in that husk", async () => {
  const { alice, p, s, host, jobs } = await fixture();
  const owner = await runningTurn(alice, s);
  const started = await viaMcp(alice, "start_subthread", {
    parentThreadId: s,
    title: "From outside",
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
    creatorUserId: alice.id,
    title: "From outside",
  });
  expect(
    sub.members.map((m: { username: string }) => m.username).sort(),
  ).toEqual(["alice", "bob"]);
  // A message from /mcp has no source turn, as for start_thread from /mcp.
  // Its path is the MCP token (#939).
  expect(started.turn).toMatchObject({
    source: {
      kind: "person",
      via: "mcp",
      tokenId: "test-token-id",
      tokenName: "test-token",
    },
    hopCount: 0,
  });
  const row = (
    await h.db.query<{ parent_turn_id: string | null }>(
      "SELECT parent_turn_id FROM threads WHERE id = $1",
      [sub.id],
    )
  )[0];
  expect(row?.parent_turn_id).toBeNull();
  const audit = await h.db.query<{ details: unknown }>(
    "SELECT details FROM audit_log WHERE action = 'mcp.thread-started'",
  );
  expect(audit.map((r) => r.details)).toEqual([
    { tokenId: "test-token-id", threadId: sub.id, turnId: started.turn.id },
  ]);

  // The turn runs in the owner's husk, after the owner's turn: no new husk.
  await finish(host, owner.huskId, owner.turnId);
  await running(started.turn.id);
  expect((await turnRow(started.turn.id))?.husk_id).toBe(owner.huskId);
  expect(jobs.filter((job) => job.kind === "spawn")).toHaveLength(1);

  // A subthread as the parent: the husk is still the owner's.
  const nested = await viaMcp(alice, "start_subthread", {
    parentThreadId: sub.id,
    turnId: crypto.randomUUID(),
    text: "Deeper",
  });
  expect(nested.thread).toMatchObject({
    kind: "subthread",
    parentThreadId: sub.id,
    huskThreadId: s,
    depth: 2,
  });

  // The same turn ID again gives the same thread and turn.
  const again = await viaMcp(alice, "start_subthread", {
    parentThreadId: sub.id,
    turnId: nested.turn.id,
    text: "Deeper",
  });
  expect(again.thread.id).toBe(nested.thread.id);
  expect(
    await count("SELECT count(*) AS n FROM threads WHERE husk_thread_id = $1", [
      s,
    ]),
  ).toBe(2);
});

test("start_subthread from /mcp without parentThreadId gets invalid-request, and no thread is made", async () => {
  const { alice } = await fixture();
  const refused = await viaMcp(alice, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "Where?",
  });
  expect(refused.error.code).toBe("invalid-request");
  expect(refused.error.message).toContain("parentThreadId");
  expect(
    await count(
      "SELECT count(*) AS n FROM threads WHERE husk_thread_id IS NOT NULL",
    ),
  ).toBe(0);
});

test("start_subthread from /mcp: a parent the caller cannot send to gets 404 or forbidden; a member who is not the husk's creator gets forbidden; a missing parent gets 404", async () => {
  const { alice, bob, s } = await fixture();
  const carol = await activeUser(h, "carol");
  await carol.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-test-token-not-real-carol",
  });
  const start = (user: ActiveUser, parentThreadId: string) =>
    viaMcp(user, "start_subthread", {
      parentThreadId,
      turnId: crypto.randomUUID(),
      text: "go",
    });
  // A private thread that carol is not a member of.
  expect((await start(carol, s)).error.code).toBe("not-found");
  expect((await start(alice, "no-such-thread")).error.code).toBe("not-found");
  // bob is a member, but alice created the husk's owner (#608 2A).
  expect((await start(bob, s)).error.code).toBe("forbidden");
  // A public-read thread is read-only to carol.
  await h.db.query(
    "UPDATE threads SET visibility = 'public-read' WHERE id = $1",
    [s],
  );
  expect((await start(carol, s)).error.code).toBe("forbidden");
  // public-read-write: carol can send to it, but is not the husk's creator.
  await h.db.query(
    "UPDATE threads SET visibility = 'public-read-write' WHERE id = $1",
    [s],
  );
  const open = await start(carol, s);
  expect(open.error.code).toBe("forbidden");
  expect(open.error.message).toContain("creator");
  expect(
    await count(
      "SELECT count(*) AS n FROM threads WHERE husk_thread_id IS NOT NULL",
    ),
  ).toBe(0);
});

test("start_subthread from /mcp with an archived parent gets thread-archived, and no thread is made", async () => {
  const { alice, s } = await fixture();
  const archived = await alice.client.req(
    "POST",
    `/api/threads/${s}/archive`,
    {},
  );
  expect(archived.status).toBeLessThan(300);
  const refused = await viaMcp(alice, "start_subthread", {
    parentThreadId: s,
    turnId: crypto.randomUUID(),
    text: "go",
  });
  expect(refused.error.code).toBe("thread-archived");
  expect(
    await count(
      "SELECT count(*) AS n FROM threads WHERE husk_thread_id IS NOT NULL",
    ),
  ).toBe(0);
  // The parent stays archived.
  expect((await threadOf(alice, s)).archivedAt).not.toBeNull();
});

test("start_subthread from /mcp into a stopped husk: the subthread's first turn wakes the same husk", async () => {
  const { alice, s, host, jobs } = await fixture();
  const owner = await runningTurn(alice, s);
  await finish(host, owner.huskId, owner.turnId);
  h.advance(2_500);
  await sweep();
  h.advance(30_000);
  await sweep();
  const state = async () =>
    (
      await h.db.query<{ state: string }>(
        "SELECT state FROM husks WHERE id = $1",
        [owner.huskId],
      )
    )[0]?.state;
  await until(async () => (await state()) === "stopped");
  const started = await viaMcp(alice, "start_subthread", {
    parentThreadId: s,
    turnId: crypto.randomUUID(),
    text: "Wake up",
  });
  // The start kicks the pump before it reads its view, so the view's husk
  // state can be stopped or already waking: the test does not check it.
  await running(started.turn.id);
  expect((await turnRow(started.turn.id))?.husk_id).toBe(owner.huskId);
  expect(await state()).toBe("running");
  expect((await threadOf(alice, started.thread.id)).husk.state).toBe("running");
  // No new husk: the owner's one husk woke.
  expect(await count("SELECT count(*) AS n FROM husks")).toBe(1);
  expect(
    jobs
      .filter((job) => "huskId" in job && job.huskId === owner.huskId)
      .map((job) => job.kind),
  ).toEqual(["spawn", "pause", "stop", "wake"]);
});

test("start_subthread from /mcp counts against the limit of open agent threads", async () => {
  const { alice, s } = await fixture({
    agentLimits: { openThreadsPerSender: 1 },
  });
  const start = () =>
    viaMcp(alice, "start_subthread", {
      parentThreadId: s,
      turnId: crypto.randomUUID(),
      text: "go",
    });
  const turnId = crypto.randomUUID();
  const first = await viaMcp(alice, "start_subthread", {
    parentThreadId: s,
    turnId,
    text: "go",
  });
  expect(first.thread.kind).toBe("subthread");
  expect((await start()).error.code).toBe("open-thread-limit");
  // A retry of the first start gets its first result, not the limit.
  const again = await viaMcp(alice, "start_subthread", {
    parentThreadId: s,
    turnId,
    text: "go",
  });
  expect(again.thread?.id).toBe(first.thread.id);
  expect(again.turn?.id).toBe(turnId);
});

test("start_subthread from a husk call that names another parent puts the subthread in that parent's husk, as an agent message of the calling turn; a parent it cannot send to gets 404, and an archived one thread-archived", async () => {
  const { alice, bob, p, s, tool } = await fixture();
  const other = await alice.client.req("POST", "/api/threads", {
    projectId: p,
    title: "Other",
  });
  const t = other.body.thread.id as string;
  const caller = await runningTurn(alice, s);
  const started = await tool(caller.huskId, caller.turnId, "start_subthread", {
    parentThreadId: t,
    turnId: crypto.randomUUID(),
    text: "go",
  });
  expect(started.thread).toMatchObject({
    kind: "subthread",
    parentThreadId: t,
    huskThreadId: t,
    depth: 1,
  });
  expect(started.turn.source).toMatchObject({
    kind: "agent",
    threadId: s,
    turnId: caller.turnId,
  });
  expect(started.turn.hopCount).toBe(1);

  // A private thread of bob, which alice is not a member of: 404. bob has
  // no project, so the test gives him a thread of P.
  const bobs = await alice.client.req("POST", "/api/threads", {
    projectId: p,
    title: "Bob's",
  });
  await h.db.query("UPDATE threads SET creator_user_id = $2 WHERE id = $1", [
    bobs.body.thread.id,
    bob.id,
  ]);
  await h.db.query(
    "UPDATE thread_members SET user_id = $2 WHERE thread_id = $1",
    [bobs.body.thread.id, bob.id],
  );
  expect((await threadOf(bob, bobs.body.thread.id)).visibility).toBe("private");
  expect(
    (await alice.client.req("GET", `/api/threads/${bobs.body.thread.id}`))
      .status,
  ).toBe(404);
  const hidden = await tool(caller.huskId, caller.turnId, "start_subthread", {
    parentThreadId: bobs.body.thread.id,
    turnId: crypto.randomUUID(),
    text: "go",
  });
  expect(hidden.error.code).toBe("not-found");

  // An archived thread of alice: thread-archived.
  const archivedThread = await alice.client.req("POST", "/api/threads", {
    projectId: p,
    title: "Archived",
  });
  const a = archivedThread.body.thread.id as string;
  expect(
    (await alice.client.req("POST", `/api/threads/${a}/archive`, {})).status,
  ).toBeLessThan(300);
  const archived = await tool(caller.huskId, caller.turnId, "start_subthread", {
    parentThreadId: a,
    turnId: crypto.randomUUID(),
    text: "go",
  });
  expect(archived.error.code).toBe("thread-archived");
  expect(
    await count(
      "SELECT count(*) AS n FROM threads WHERE husk_thread_id = ANY($1::text[])",
      [[bobs.body.thread.id, a]],
    ),
  ).toBe(0);
});

test("a retry of a start_subthread from /mcp after the parent's archive gets its first result", async () => {
  const { alice, s } = await fixture();
  const turnId = crypto.randomUUID();
  const args = { parentThreadId: s, turnId, text: "go" };
  const first = await viaMcp(alice, "start_subthread", args);
  expect(first.thread.kind).toBe("subthread");
  expect(
    (await alice.client.req("POST", `/api/threads/${s}/archive`, {})).status,
  ).toBeLessThan(300);
  const again = await viaMcp(alice, "start_subthread", args);
  expect(again.thread?.id).toBe(first.thread.id);
  expect(again.turn?.id).toBe(turnId);
  // A new start under the archived parent is still refused.
  const fresh = await viaMcp(alice, "start_subthread", {
    ...args,
    turnId: crypto.randomUUID(),
  });
  expect(fresh.error.code).toBe("thread-archived");
});

// The limit on running turns in one husk (#786): `MAX_TURNS_PER_HUSK`, else
// max(2, huskSize.cpus). The fixture's project has 2 CPUs.

/** A fixture whose runner accepts turnIdEnv, with `lifecycle` settings. */
const limitFixture = (lifecycle: Partial<LifecycleSettings> = {}) =>
  fixture(
    { lifecycle: { ...SHORT, maxConcurrentTurns: 10, ...lifecycle } },
    true,
  );

type Tool = Awaited<ReturnType<typeof fixture>>["tool"];

/** Starts one subthread from the running turn `from`. Returns its first turn. */
async function subTurn(
  tool: Tool,
  from: { turnId: string; huskId: string },
  text = "Sub",
) {
  // The call names its turn, as a husk with more than one running turn needs.
  const started = await tool(
    from.huskId,
    from.turnId,
    "start_subthread",
    { turnId: crypto.randomUUID(), text },
    "husk",
  );
  return {
    sub: started.thread.id as string,
    turnId: started.turn.id as string,
  };
}

const waitsForHusk = (turnId: string) =>
  until(async () => (await turnRow(turnId))?.waiting === "husk", 10_000);

/**
 * Cancels a turn as `user`, and waits until it is cancelled. For a running
 * turn, it first waits for `started_at`, which the server sets only on the
 * runner's `turn.started`. The server sets a turn to `running` before
 * `turn.start` reaches the runner, and the runner ignores a `turn.stop` for a
 * turn that it does not have (#895).
 */
async function cancel(user: ActiveUser, threadId: string, turnId: string) {
  if ((await turnRow(turnId))?.status === "running") await inRunner(turnId);
  const cancelled = await user.client.req(
    "POST",
    `/api/threads/${threadId}/turns/${turnId}/cancel`,
  );
  expect(cancelled.status).toBeLessThan(300);
  await until(async () => (await turnRow(turnId))?.status === "cancelled");
}

const runningInHusk = (huskId: string) =>
  count(
    "SELECT count(*) AS n FROM turns WHERE husk_id = $1 AND status = 'running'",
    [huskId],
  );

test("a husk of 2 CPUs runs 2 turns: a third turn waits with husk, and the first waiting turn starts when one ends (#786)", async () => {
  const { alice, s, host, tool } = await limitFixture();
  const a = await runningTurn(alice, s);
  const b = await subTurn(tool, a, "B");
  await running(b.turnId);
  const c = await subTurn(tool, a, "C");
  const d = await subTurn(tool, a, "D");
  await waitsForHusk(c.turnId);
  await waitsForHusk(d.turnId);
  await h.app.services.turns.idle();
  expect((await turnRow(c.turnId))?.status).toBe("queued");
  expect((await turnRow(d.turnId))?.status).toBe("queued");
  expect(await runningInHusk(a.huskId)).toBe(2);
  const view = (
    await alice.client.req("GET", `/api/threads/${c.sub}/turns`)
  ).body.turns.find((t: { id: string }) => t.id === c.turnId);
  expect(view.waiting).toBe("husk");

  // B ends: C, the oldest waiting turn, starts. D still waits.
  await cancel(alice, b.sub, b.turnId);
  await running(c.turnId);
  expect((await turnRow(c.turnId))?.waiting).toBeNull();
  await h.app.services.turns.idle();
  expect(await turnRow(d.turnId)).toMatchObject({
    status: "queued",
    waiting: "husk",
  });
  expect(host.runners.get(a.huskId)?.running.has(d.turnId)).toBe(false);
  expect(await runningInHusk(a.huskId)).toBe(2);

  // A ends: D starts.
  await cancel(alice, s, a.turnId);
  await running(d.turnId);
  expect(await runningInHusk(a.huskId)).toBe(2);
});

test("a husk of 4 CPUs runs 4 turns at the same time, and the fifth waits with husk (#786)", async () => {
  const f = await limitFixture();
  const { alice, s, p, tool } = f;
  await h.db.query(
    `UPDATE projects SET husk_size = '{"cpus":4,"memoryMiB":4096,"diskGiB":20}' WHERE id = $1`,
    [p],
  );
  const a = await runningTurn(alice, s);
  for (const text of ["B", "C", "D"]) {
    await running((await subTurn(tool, a, text)).turnId);
  }
  const e = await subTurn(tool, a, "E");
  await waitsForHusk(e.turnId);
  await h.app.services.turns.idle();
  expect((await turnRow(e.turnId))?.status).toBe("queued");
  expect(await runningInHusk(a.huskId)).toBe(4);
});

test("a husk of 1 CPU still runs 2 turns at the same time (#786)", async () => {
  const { alice, s, p, tool } = await limitFixture();
  await h.db.query(
    `UPDATE projects SET husk_size = '{"cpus":1,"memoryMiB":4096,"diskGiB":20}' WHERE id = $1`,
    [p],
  );
  const a = await runningTurn(alice, s);
  await running((await subTurn(tool, a, "B")).turnId);
  const c = await subTurn(tool, a, "C");
  await waitsForHusk(c.turnId);
  expect(await runningInHusk(a.huskId)).toBe(2);
});

test("MAX_TURNS_PER_HUSK overrides the husk size: with 3, a husk of 2 CPUs runs 3 turns (#786)", async () => {
  const { alice, s, tool } = await limitFixture({ maxTurnsPerHusk: 3 });
  const a = await runningTurn(alice, s);
  for (const text of ["B", "C"]) {
    await running((await subTurn(tool, a, text)).turnId);
  }
  const d = await subTurn(tool, a, "D");
  await waitsForHusk(d.turnId);
  await h.app.services.turns.idle();
  expect((await turnRow(d.turnId))?.status).toBe("queued");
  expect(await runningInHusk(a.huskId)).toBe(3);
});

test("MAX_TURNS_PER_HUSK=1 runs the turns of a turnIdEnv husk one at a time, as an old runner does (#786)", async () => {
  const { alice, s, host, tool } = await limitFixture({ maxTurnsPerHusk: 1 });
  const a = await runningTurn(alice, s);
  const b = await subTurn(tool, a, "B");
  await waitsForHusk(b.turnId);
  // A second turn of the owner waits for its own thread, not for the husk.
  const ownerNext = await send(alice, s);
  await h.app.services.turns.idle();
  expect(await turnRow(ownerNext)).toMatchObject({
    status: "queued",
    waiting: null,
  });
  expect((await turnRow(b.turnId))?.status).toBe("queued");

  // A ends: B, the oldest queued turn of the husk, starts. The owner's next
  // turn now waits for the husk.
  await finish(host, a.huskId, a.turnId);
  await running(b.turnId);
  await waitsForHusk(ownerNext);
  expect(host.runners.get(a.huskId)?.running.has(ownerNext)).toBe(false);
  expect(await runningInHusk(a.huskId)).toBe(1);

  await finish(host, a.huskId, b.turnId);
  await running(ownerNext);
});

test("a cancel of a turn that waits with husk: it never reaches the runner, and the next waiting turn starts when a turn ends (#786)", async () => {
  const { alice, s, host, tool } = await limitFixture();
  const a = await runningTurn(alice, s);
  const b = await subTurn(tool, a, "B");
  await running(b.turnId);
  const c = await subTurn(tool, a, "C");
  const d = await subTurn(tool, a, "D");
  await waitsForHusk(c.turnId);
  await waitsForHusk(d.turnId);

  await cancel(alice, c.sub, c.turnId);
  await h.app.services.turns.idle();
  // The cancel frees no running slot, so D still waits.
  expect(await turnRow(d.turnId)).toMatchObject({
    status: "queued",
    waiting: "husk",
  });
  expect(await runningInHusk(a.huskId)).toBe(2);

  await cancel(alice, b.sub, b.turnId);
  await running(d.turnId);
  await h.app.services.turns.idle();
  expect((await turnRow(c.turnId))?.status).toBe("cancelled");
  expect(host.runners.get(a.huskId)?.running.has(c.turnId)).toBe(false);
  expect(await runningInHusk(a.huskId)).toBe(2);
});

test("the sender's cap and the husk limit together: a turn under the husk limit waits with cap; a turn over it waits with husk and holds no cap slot (#786)", async () => {
  // alice and bob each have a cap of 2 running turns; the husk runs 2.
  const { alice, bob, s, p, tool } = await limitFixture({
    maxConcurrentTurns: 2,
  });
  const a = await runningTurn(alice, s);
  const x = await subTurn(tool, a, "X");
  await running(x.turnId);
  await cancel(alice, x.sub, x.turnId);
  // bob's turn in X runs beside alice's turn A: the husk is full.
  const b = await send(bob, x.sub);
  await running(b);
  const y = await subTurn(tool, a, "Y");
  await waitsForHusk(y.turnId);

  // Y holds no cap slot of alice: her turn in a thread of another husk runs.
  const other = await alice.client.req("POST", "/api/threads", {
    projectId: p,
    title: "Other husk",
  });
  const t = other.body.thread.id as string;
  const tTurn = await runningTurn(alice, t);
  expect(tTurn.huskId).not.toBe(a.huskId);
  expect((await turnRow(y.turnId))?.waiting).toBe("husk");

  // bob's turn ends: the husk has room, but alice runs A and T, her cap, so
  // Y now waits for the cap.
  await cancel(bob, x.sub, b);
  await until(async () => (await turnRow(y.turnId))?.waiting === "cap");
  await h.app.services.turns.idle();
  expect((await turnRow(y.turnId))?.status).toBe("queued");
  expect(await runningInHusk(a.huskId)).toBe(1);

  // T ends: Y starts on alice's free cap slot.
  await cancel(alice, t, tTurn.turnId);
  await running(y.turnId);
  expect((await turnRow(y.turnId))?.husk_id).toBe(a.huskId);
});
