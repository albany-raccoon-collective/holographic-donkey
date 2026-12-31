import { afterEach, expect, test } from "bun:test";
import {
  type ClaudeCodeEvent,
  type FakeAgentRunnerOptions,
  HUSK_WAKE_HEADER,
  HUSK_WAKES_PER_HOUR,
  type HuskMcpResult,
  MAX_PENDING_WAKEUPS,
  PendingWakeupSchema,
  ThreadSubscriptionSchema,
  type TurnStart,
  timerWakeHeader,
  turnEndedWakeHeader,
  WAKE_MAX_LINES,
  WAKE_TEXT_MAX_CHARS,
  wakeDroppedLine,
} from "@holographic-donkey/protocol";
import {
  Client as McpClient,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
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
import { turnViews } from "./turns.ts";

// Wakes (#771): turn-end notify and thread subscriptions (W1), timers (W2),
// coalescing and the hop limit (W4), archived and deleted threads (W5), and
// `hd-wake` from a husk (W6). Timers run on the harness clock: a test moves
// it with h.advance() and runs the delivery with `tick`.

let h: Harness;
afterEach(() => h?.close());

const REPO = "scratch-org/scratch-repo";
const SECOND = 1000;
const HOUR = 60 * 60 * SECOND;

const assistant = (text: string): ClaudeCodeEvent =>
  ({
    type: "assistant",
    message: {
      id: "msg_1",
      model: "claude",
      role: "assistant",
      content: [{ type: "text", text }],
    },
    parent_tool_use_id: null,
    session_id: "session-1",
  }) as unknown as ClaudeCodeEvent;

/** The last assistant text of each turn that the fake runner runs. */
const answerOf = (turnId: string) => `The answer of ${turnId}.`;

/**
 * alice owns a project with threads N (the notify thread) and W (watched),
 * and bob has an Anthropic credential too. Turns keep running until a test
 * ends them, unless `runner` says otherwise. `starts` holds each
 * `turn.start`.
 */
async function fixture(
  options: Parameters<typeof startServer>[0] = {},
  runner: FakeAgentRunnerOptions = {},
) {
  h = await startServer(options);
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  for (const user of [alice, bob]) {
    await user.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: `sk-ant-api03-test-token-not-real-${user.id.slice(0, 4)}`,
    });
  }
  const projectId = await connectGithub(alice, "alice-gh", REPO);
  const n = await newThread(alice, projectId, "Notify");
  const w = await newThread(alice, projectId, "Watched\nsecond line");
  const starts: TurnStart[] = [];
  const host = await connectHost(h, "host-1", {
    runner: {
      autoComplete: false,
      events: (start) => {
        starts.push(start);
        return [assistant(answerOf(start.turnId))];
      },
      ...runner,
    },
    // Room for a husk for each thread of a test.
    host: {
      capacity: () => ({
        cpus: { total: 64, free: 64 },
        memoryMiB: { total: 1_000_000, free: 1_000_000 },
        diskGiB: { total: 10_000, free: 10_000 },
        gpus: [],
      }),
    },
  });
  return { alice, bob, projectId, n, w, starts, host };
}

async function connectGithub(user: ActiveUser, login: string, repo: string) {
  h.github.reach.set(login, [
    {
      id: repo.length,
      repo,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const connect = await user.client.req("POST", "/api/github/connect", {});
  const state = new URL(connect.body.url).searchParams.get("state") as string;
  await user.client.req(
    "GET",
    `/api/github/callback?code=${login}-oauthcode&state=${state}`,
  );
  const project = await user.client.req("POST", "/api/projects", { repo });
  expect(project.status).toBe(201);
  return project.body.project.id as string;
}

async function newThread(user: ActiveUser, projectId: string, title: string) {
  const made = await user.client.req("POST", "/api/threads", {
    projectId,
    title,
  });
  expect(made.status).toBe(201);
  return made.body.thread.id as string;
}

/** A send token of the user, and its tool calls on /mcp. */
async function mcp(user: ActiveUser) {
  await reauth(h, user);
  const made = await user.client.req("POST", "/api/me/mcp-tokens", {
    name: "t-send",
    scope: "send",
  });
  expect(made.status).toBe(201);
  const transport = new StreamableHTTPClientTransport(
    new URL(`${h.base}/mcp`),
    {
      requestInit: {
        headers: {
          host: new URL(WEB_ORIGIN).host,
          authorization: `Bearer ${made.body.value}`,
        },
      },
    },
  );
  const client = new McpClient(
    { name: "hd-test", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(transport);
  // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
  return async (name: string, args: Record<string, unknown>): Promise<any> => {
    const result = await client.callTool({ name, arguments: args });
    return result.isError
      ? { error: (result.structuredContent as { error: unknown }).error }
      : result.structuredContent;
  };
}

let nextRpc = 1;
/** One tool call from a husk, in its running turn `turnId`. */
async function huskTool(
  host: Awaited<ReturnType<typeof connectHost>>,
  huskId: string,
  turnId: string,
  name: string,
  args: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
): Promise<any> {
  const response: HuskMcpResult["response"] = await host.agent.callMcp(
    huskId,
    turnId,
    {
      jsonrpc: "2.0",
      id: nextRpc++,
      method: "tools/call",
      params: { name, arguments: args },
    },
  );
  if (!response.ok || !("answer" in response)) {
    throw new Error(`no answer: ${JSON.stringify(response)}`);
  }
  const result = (response.answer as { result: unknown }).result as {
    isError?: boolean;
    structuredContent: { error?: unknown };
  };
  return result.isError
    ? { error: result.structuredContent.error }
    : result.structuredContent;
}

interface TurnRow {
  id: string;
  threadId: string;
  status: string;
  senderUserId: string;
  // biome-ignore lint/suspicious/noExplicitAny: the API's TurnSource
  source: any;
  hopCount: number;
  text: string;
}

const turnsOf = async (threadId: string): Promise<TurnRow[]> =>
  (await turnViews(h.db, "t.thread_id = $1", [threadId])) as TurnRow[];

const wakeTurns = async (threadId: string) =>
  (await turnsOf(threadId)).filter((t) => t.source?.kind === "wake");

const statusOf = async (turnId: string) =>
  (
    await h.db.query<{ status: string; husk_id: string | null }>(
      "SELECT status, husk_id FROM turns WHERE id = $1",
      [turnId],
    )
  )[0];

/** Sends a message as `user`, and returns its turn ID. */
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

/** Waits until the turn runs in a husk, and returns the husk. */
async function running(turnId: string) {
  await until(async () => (await statusOf(turnId))?.status === "running");
  return (await statusOf(turnId))?.husk_id as string;
}

/** Ends a running turn in its runner, and waits until the server ends it. */
async function finish(
  host: Awaited<ReturnType<typeof connectHost>>,
  turnId: string,
) {
  const huskId = await running(turnId);
  await until(() => host.runners.get(huskId)?.running.has(turnId) === true);
  host.runners.get(huskId)?.finishTurns();
  await until(async () => (await statusOf(turnId))?.status === "completed");
}

/** Runs the wake delivery until the outbox is empty. */
async function delivered() {
  await until(async () => {
    await h.app.services.wakes.tick();
    const rows = await h.db.query("SELECT 1 FROM wake_outbox");
    return rows.length === 0;
  });
}

test("a turn with notify wakes the notify thread when it completes, fails, or is cancelled, with the header and the last assistant text", async () => {
  const { alice, projectId, n, w, host } = await fixture();
  const call = await mcp(alice);
  const notify = { threadId: n, on: ["ended"] };

  // Completed: a thread that start_thread made.
  const first = crypto.randomUUID();
  const started = await call("start_thread", {
    projectId,
    title: "Child",
    turnId: first,
    text: "Do it",
    notify,
  });
  expect(started.error).toBeUndefined();
  const child = started.thread.id as string;
  await finish(host, first);
  await delivered();
  const [wake] = await wakeTurns(n);
  expect(wake).toMatchObject({
    source: {
      kind: "wake",
      wake: "turn-ended",
      threadId: child,
      turnId: first,
    },
    senderUserId: alice.id,
    // The MCP token's message has hop count 0.
    hopCount: 1,
    text: `${turnEndedWakeHeader({ turnId: first, title: "Child", threadId: child, outcome: "completed" })}\n${answerOf(first)}`,
  });
  // The wake turn runs in N, as a message does.
  const nHusk = await running(wake?.id as string);
  expect(nHusk).toBeString();

  // Cancelled, then failed: N's wake turn runs, so both join one queued turn.
  const failing = crypto.randomUUID();
  await call("send_message", {
    threadId: w,
    turnId: failing,
    text: "Fail",
    notify,
  });
  await running(failing);
  // Queued behind the running turn, and cancelled before it starts.
  const queued = crypto.randomUUID();
  await call("send_message", {
    threadId: w,
    turnId: queued,
    text: "Wait",
    notify,
  });
  const cancelled = await call("cancel_turn", { threadId: w, turnId: queued });
  expect(cancelled.turn.status).toBe("cancelled");
  await delivered();
  // The runner printed its assistant text before the turn fails.
  await until(
    async () =>
      (
        await h.db.query(
          `SELECT 1 FROM turn_events WHERE turn_id = $1 AND event->'events' @> '[{"kind": "text"}]'`,
          [failing],
        )
      ).length === 1,
  );
  await h.app.services.turns.failForCredential(failing, "test failure");
  await until(async () => (await statusOf(failing))?.status === "failed");
  await delivered();
  const wakes = await wakeTurns(n);
  expect(wakes).toHaveLength(2);
  const joined = wakes[1] as TurnRow;
  expect(joined.status).toBe("queued");
  // The source of the first wake.
  expect(joined.source).toEqual({
    kind: "wake",
    wake: "turn-ended",
    threadId: w,
    turnId: queued,
  });
  // The title is on one line in the header.
  const title = "Watched\nsecond line";
  const failedHeader = turnEndedWakeHeader({
    turnId: failing,
    title,
    threadId: w,
    outcome: "failed",
  });
  expect(failedHeader).toContain("Watched second line");
  expect(joined.text.split("\n\n")).toEqual([
    // A turn that never started has no assistant text.
    turnEndedWakeHeader({
      turnId: queued,
      title,
      threadId: w,
      outcome: "cancelled",
    }),
    `${failedHeader}\n${answerOf(failing)}`,
  ]);
});

test("a husk call's notify defaults to its own thread; an MCP token must name a thread that its user is a member of and can write", async () => {
  const { alice, bob, projectId, n, w, host } = await fixture();
  const inN = await send(alice, n);
  const huskId = await running(inN);
  const turnId = crypto.randomUUID();
  const sent = await huskTool(host, huskId, inN, "send_message", {
    threadId: w,
    turnId,
    text: "Work",
    notify: { on: ["ended"] },
  });
  expect(sent.error).toBeUndefined();
  // A notify thread that the caller is not a member of is refused.
  const bobProject = await connectGithub(bob, "bob-gh", "scratch-org/bobs");
  const bobs = await newThread(bob, bobProject, "Bob's");
  expect(
    (
      await huskTool(host, huskId, inN, "send_message", {
        threadId: w,
        turnId: crypto.randomUUID(),
        text: "Work",
        notify: { threadId: bobs, on: ["ended"] },
      })
    ).error.code,
  ).toBe("not-found");
  await finish(host, inN);
  await finish(host, turnId);
  await delivered();
  const [wake] = await wakeTurns(n);
  // N's turn has hop count 0, the message 1, and the wake 2.
  expect(wake).toMatchObject({
    source: { kind: "wake", wake: "turn-ended", threadId: w, turnId },
    hopCount: 2,
  });

  const call = await mcp(alice);
  const start = (notify: Record<string, unknown>) =>
    call("start_thread", {
      projectId,
      turnId: crypto.randomUUID(),
      text: "x",
      notify,
    });
  expect((await start({ on: ["ended"] })).error.code).toBe("invalid-request");
  expect((await start({ threadId: bobs, on: ["ended"] })).error.code).toBe(
    "not-found",
  );
  // A public thread that alice can read, and even write, is not a notify
  // thread for her: she is not a member.
  await reauth(h, bob);
  await bob.client.req("PATCH", `/api/threads/${bobs}/visibility`, {
    visibility: "public-read-write",
  });
  expect((await start({ threadId: bobs, on: ["ended"] })).error.code).toBe(
    "forbidden",
  );
  const gone = await newThread(alice, projectId, "Gone");
  expect(
    (await alice.client.req("DELETE", `/api/threads/${gone}`)).status,
  ).toBeLessThan(300);
  expect((await start({ threadId: gone, on: ["ended"] })).error.code).toBe(
    "thread-deleted",
  );
  expect(
    (await start({ threadId: n, on: ["ended", "ended"] })).error.code,
  ).toBe("invalid-request");
});

test("subscribe_threads wakes at each turn end of a watched thread, renews a pair, shows in get_thread, and ends with unsubscribe_threads", async () => {
  const { alice, bob, projectId, n, w, host } = await fixture();
  const call = await mcp(alice);
  const made = await call("subscribe_threads", {
    threadId: n,
    watchThreadIds: [w],
  });
  expect(made.error).toBeUndefined();
  const [sub] = made.subscriptions;
  ThreadSubscriptionSchema.parse(sub);
  expect(sub).toMatchObject({
    threadId: n,
    watchThreadId: w,
    subscriberUserId: alice.id,
    expiresAt: new Date(h.clock.t + 7 * 24 * HOUR).toISOString(),
  });
  h.advance(SECOND);
  const renewed = await call("subscribe_threads", {
    threadId: n,
    watchThreadIds: [w],
    expiresInDays: 30,
  });
  expect(renewed.subscriptions).toEqual([
    {
      ...sub,
      expiresAt: new Date(h.clock.t + 30 * 24 * HOUR).toISOString(),
    },
  ]);
  const read = await call("get_thread", { threadId: n });
  expect(read.thread.threadSubscriptions).toEqual(renewed.subscriptions);
  // Only the notify side lists it.
  expect(
    (await call("get_thread", { threadId: w })).thread.threadSubscriptions,
  ).toEqual([]);

  const first = await send(alice, w);
  await finish(host, first);
  await delivered();
  expect((await wakeTurns(n)).map((t) => t.source.turnId)).toEqual([first]);

  // The checks: a thread that alice cannot read, and a thread itself.
  const bobProject = await connectGithub(bob, "bob-gh", "scratch-org/bobs");
  const bobs = await newThread(bob, bobProject, "Bob's");
  expect(
    (
      await call("subscribe_threads", {
        threadId: n,
        watchThreadIds: [bobs],
      })
    ).error.code,
  ).toBe("not-found");
  expect(
    (await call("subscribe_threads", { threadId: n, watchThreadIds: [n] }))
      .error.code,
  ).toBe("invalid-request");
  // bob cannot subscribe alice's thread.
  const bobCall = await mcp(bob);
  expect(
    (
      await bobCall("subscribe_threads", {
        threadId: n,
        watchThreadIds: [bobs],
      })
    ).error.code,
  ).toBe("not-found");

  expect(
    await call("unsubscribe_threads", { threadId: n, watchThreadIds: [w] }),
  ).toEqual({ watchThreadIds: [w] });
  expect(
    await call("unsubscribe_threads", { threadId: n, watchThreadIds: [w] }),
  ).toEqual({ watchThreadIds: [] });
  const second = await send(alice, w);
  await finish(host, second);
  await delivered();
  expect((await wakeTurns(n)).map((t) => t.source.turnId)).toEqual([first]);

  // A wake from a thread that the notify thread's creator can no longer
  // read is dropped.
  await reauth(h, bob);
  await bob.client.req("PATCH", `/api/threads/${bobs}/visibility`, {
    visibility: "public-read",
  });
  expect(
    (
      await call("subscribe_threads", {
        threadId: n,
        watchThreadIds: [bobs],
      })
    ).error,
  ).toBeUndefined();
  await bob.client.req("PATCH", `/api/threads/${bobs}/visibility`, {
    visibility: "private",
  });
  const hidden = await send(bob, bobs);
  await finish(host, hidden);
  await delivered();
  expect((await wakeTurns(n)).map((t) => t.source.turnId)).toEqual([first]);
  void projectId;
});

/**
 * Ends each turn in `turnIds`: ends the running turns of each husk until
 * each one completed. Other turns, such as wake turns, can end too.
 */
async function finishAll(
  host: Awaited<ReturnType<typeof connectHost>>,
  turnIds: string[],
) {
  await until(async () => {
    let done = true;
    for (const turnId of turnIds) {
      const status = await statusOf(turnId);
      if (status?.status === "completed") continue;
      done = false;
    }
    // A queued turn can wait for a running turn of its husk, such as a
    // wake turn, so end the running turns of each husk.
    if (!done) for (const runner of host.runners.values()) runner.finishTurns();
    return done;
  }, 10_000);
}

/** The text of all wake turns of a thread, joined. */
const wakeText = async (threadId: string) =>
  (await wakeTurns(threadId)).map((t) => t.text).join("\n\n");

// The #924 tests are in two parts, each with its own server, so that the
// wake turns of the first part do not wait in the husk of W in the second
// part (#977).
test("subscribe_threads with includeSubthreads wakes at each turn end of each subthread of a watched thread, at each depth, also a later one (#924)", async () => {
  const { alice, projectId, n, w, host } = await fixture();
  const call = await mcp(alice);
  // The subscription comes before the subthreads exist.
  const made = await call("subscribe_threads", {
    threadId: n,
    watchThreadIds: [w],
    includeSubthreads: true,
  });
  expect(made.error).toBeUndefined();
  ThreadSubscriptionSchema.parse(made.subscriptions[0]);
  expect(made.subscriptions[0].includeSubthreads).toBe(true);
  expect(
    (await call("get_thread", { threadId: n })).thread.threadSubscriptions,
  ).toEqual(made.subscriptions);

  const first = await send(alice, w);
  const huskId = await running(first);
  // A thread that start_thread makes has its own husk: not a subthread.
  const child = await huskTool(host, huskId, first, "start_thread", {
    projectId,
    title: "Child",
    turnId: crypto.randomUUID(),
    text: "Child",
  });
  expect(child.error).toBeUndefined();
  const s1 = await call("start_subthread", {
    parentThreadId: w,
    title: "Sub one",
    turnId: crypto.randomUUID(),
    text: "Sub one",
  });
  expect(s1.error).toBeUndefined();
  const s2 = await call("start_subthread", {
    parentThreadId: s1.thread.id,
    title: "Sub two",
    turnId: crypto.randomUUID(),
    text: "Sub two",
  });
  expect(s2.error).toBeUndefined();
  expect(s2.thread.kind).toBe("subthread");
  // S1 watches its own parent with includeSubthreads: its own turns do not
  // wake it, but the turns of S2 below it do.
  expect(
    (
      await call("subscribe_threads", {
        threadId: s1.thread.id,
        watchThreadIds: [w],
        includeSubthreads: true,
      })
    ).error,
  ).toBeUndefined();

  await finishAll(host, [first, child.turn.id, s1.turn.id, s2.turn.id]);
  await delivered();
  const nText = await wakeText(n);
  expect(nText).toContain(answerOf(first));
  expect(nText).toContain(answerOf(s1.turn.id));
  expect(nText).toContain(answerOf(s2.turn.id));
  expect(nText).not.toContain(answerOf(child.turn.id));
  // The header names the subthread.
  expect(nText).toContain(
    turnEndedWakeHeader({
      turnId: s2.turn.id,
      title: "Sub two",
      threadId: s2.thread.id,
      outcome: "completed",
    }),
  );
  const s1Text = await wakeText(s1.thread.id);
  expect(s1Text).toContain(answerOf(s2.turn.id));
  expect(s1Text).not.toContain(answerOf(s1.turn.id));
  expect(s1Text).toContain(answerOf(first));
});

test("subscribe_threads without includeSubthreads covers only the watched thread, also after a call with it (#924)", async () => {
  const { alice, projectId, n, w, host } = await fixture();
  const call = await mcp(alice);
  const plain = await newThread(alice, projectId, "Plain");
  const made = await call("subscribe_threads", {
    threadId: n,
    watchThreadIds: [w],
    includeSubthreads: true,
  });
  expect(made.subscriptions[0].includeSubthreads).toBe(true);
  const def = await call("subscribe_threads", {
    threadId: plain,
    watchThreadIds: [w],
  });
  expect(def.subscriptions[0].includeSubthreads).toBe(false);
  // A second call without includeSubthreads gives the pair false.
  const renewed = await call("subscribe_threads", {
    threadId: n,
    watchThreadIds: [w],
  });
  expect(renewed.subscriptions).toEqual([
    { ...made.subscriptions[0], includeSubthreads: false },
  ]);

  // A turn of a subthread wakes neither N nor plain, and a turn of W wakes
  // both.
  const sub = await call("start_subthread", {
    parentThreadId: w,
    title: "Sub",
    turnId: crypto.randomUUID(),
    text: "Sub",
  });
  expect(sub.error).toBeUndefined();
  expect(sub.thread.kind).toBe("subthread");
  const again = await send(alice, w);
  await finishAll(host, [sub.turn.id, again]);
  await delivered();
  for (const threadId of [n, plain]) {
    const text = await wakeText(threadId);
    expect(text).not.toContain(answerOf(sub.turn.id));
    expect(text).toContain(answerOf(again));
  }
});

test("includeSubthreads: a subthread that the subscriber cannot read when its turn ends gives no wake (#924)", async () => {
  const { alice, bob, n, host } = await fixture();
  const bobProject = await connectGithub(bob, "bob-gh", "scratch-org/bobs");
  const bobs = await newThread(bob, bobProject, "Bob's");
  const bobCall = await mcp(bob);
  expect(
    (
      await bob.client.req("PATCH", `/api/threads/${bobs}/visibility`, {
        visibility: "public-read-write",
      })
    ).status,
  ).toBeLessThan(300);
  // The subthread gets the members of its parent now: only bob.
  const sub = await bobCall("start_subthread", {
    parentThreadId: bobs,
    title: "Bob's sub",
    turnId: crypto.randomUUID(),
    text: "Sub",
  });
  expect(sub.error).toBeUndefined();
  const call = await mcp(alice);
  expect(
    (
      await call("subscribe_threads", {
        threadId: n,
        watchThreadIds: [bobs],
        includeSubthreads: true,
      })
    ).error,
  ).toBeUndefined();
  // alice becomes a member of bob's thread, but not of its subthread.
  const aliceTurn = await send(alice, bobs);
  await reauth(h, bob);
  expect(
    (
      await bob.client.req("PATCH", `/api/threads/${bobs}/visibility`, {
        visibility: "private",
      })
    ).status,
  ).toBeLessThan(300);
  expect((await alice.client.req("GET", `/api/threads/${bobs}`)).status).toBe(
    200,
  );
  expect(
    (await alice.client.req("GET", `/api/threads/${sub.thread.id}`)).status,
  ).toBe(404);

  await finishAll(host, [sub.turn.id, aliceTurn]);
  await delivered();
  const text = await wakeText(n);
  expect(text).toContain(answerOf(aliceTurn));
  expect(text).not.toContain(answerOf(sub.turn.id));
  expect(text).not.toContain("Bob's sub");
});

test("a subscription ends at its expiry", async () => {
  const { alice, n, w, host } = await fixture();
  await h.app.services.wakes.subscribe(
    { userId: alice.id },
    { threadId: n, watchThreadIds: [w], expiresInDays: 1 },
  );
  h.advance(24 * HOUR);
  const turnId = await send(alice, w);
  await finish(host, turnId);
  await delivered();
  // No turn-end wake: only the end of the subscription wakes N (#1044).
  expect((await wakeTurns(n)).map((t) => t.source)).toEqual([
    expect.objectContaining({ wake: "event", eventKind: "subscription.ended" }),
  ]);
  expect(await h.db.query("SELECT 1 FROM thread_subscriptions")).toEqual([]);
});

test("an includeSubthreads subscription ends at its expiry for the subthreads too (#924)", async () => {
  const { alice, n, w, host } = await fixture();
  await h.app.services.wakes.subscribe(
    { userId: alice.id },
    {
      threadId: n,
      watchThreadIds: [w],
      expiresInDays: 1,
      includeSubthreads: true,
    },
  );
  const call = await mcp(alice);
  const sub = await call("start_subthread", {
    parentThreadId: w,
    title: "Sub",
    turnId: crypto.randomUUID(),
    text: "Sub",
  });
  expect(sub.error).toBeUndefined();
  await running(sub.turn.id);
  h.advance(24 * HOUR);
  await finishAll(host, [sub.turn.id]);
  await delivered();
  // No turn-end wake: only the end of the subscription wakes N (#1044).
  expect((await wakeTurns(n)).map((t) => t.source)).toEqual([
    expect.objectContaining({ wake: "event", eventKind: "subscription.ended" }),
  ]);
});

test("a wakeup fires once at its time with its header; a retry, list_wakeups, get_thread, cancel_wakeup, and the limits", async () => {
  const { alice, n } = await fixture();
  const call = await mcp(alice);
  const wakeupId = crypto.randomUUID();
  const scheduled = await call("schedule_wakeup", {
    threadId: n,
    wakeupId,
    inSeconds: 60,
    text: "Check CI.",
  });
  expect(scheduled.error).toBeUndefined();
  PendingWakeupSchema.parse(scheduled.wakeup);
  expect(scheduled.wakeup).toMatchObject({
    id: wakeupId,
    threadId: n,
    creatorUserId: alice.id,
    text: "Check CI.",
    fireAt: new Date(h.clock.t + 60 * SECOND).toISOString(),
  });
  // A retry gets the first wakeup.
  h.advance(SECOND);
  expect(
    await call("schedule_wakeup", {
      threadId: n,
      wakeupId,
      inSeconds: 600,
      text: "Check CI.",
    }),
  ).toEqual(scheduled);
  expect(await call("list_wakeups", { threadId: n })).toEqual({
    wakeups: [scheduled.wakeup],
  });
  expect(
    (await call("get_thread", { threadId: n })).thread.pendingWakeups,
  ).toEqual([scheduled.wakeup]);
  expect(
    (await alice.client.req("GET", `/api/threads/${n}`)).body.thread
      .pendingWakeups,
  ).toEqual([scheduled.wakeup]);

  h.advance(58 * SECOND);
  await h.app.services.wakes.tick();
  expect(await wakeTurns(n)).toEqual([]);
  h.advance(SECOND);
  await h.app.services.wakes.tick();
  await h.app.services.wakes.tick();
  const wakes = await wakeTurns(n);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toMatchObject({
    source: { kind: "wake", wake: "timer", wakeupId },
    senderUserId: alice.id,
    hopCount: 0,
    text: `${timerWakeHeader(wakeupId)}\nCheck CI.`,
  });
  expect(await call("list_wakeups", { threadId: n })).toEqual({ wakeups: [] });
  expect((await call("cancel_wakeup", { wakeupId })).error.code).toBe(
    "conflict",
  );

  // Cancel.
  const other = crypto.randomUUID();
  await call("schedule_wakeup", {
    threadId: n,
    wakeupId: other,
    at: new Date(h.clock.t + 120 * SECOND).toISOString(),
    text: "Later.",
  });
  expect((await call("cancel_wakeup", { wakeupId: other })).wakeup.id).toBe(
    other,
  );
  expect(await call("list_wakeups", { threadId: n })).toEqual({ wakeups: [] });
  h.advance(10 * 60 * SECOND);
  await h.app.services.wakes.tick();
  expect(await wakeTurns(n)).toHaveLength(1);

  // The checks.
  const schedule = (args: Record<string, unknown>) =>
    call("schedule_wakeup", {
      threadId: n,
      wakeupId: crypto.randomUUID(),
      text: "x",
      ...args,
    });
  expect((await schedule({ inSeconds: 59 })).error.code).toBe(
    "invalid-request",
  );
  expect(
    (await schedule({ at: new Date(h.clock.t + 30 * SECOND).toISOString() }))
      .error.code,
  ).toBe("invalid-request");
  expect(
    (
      await schedule({
        at: new Date(h.clock.t + 31 * 24 * HOUR).toISOString(),
      })
    ).error.code,
  ).toBe("invalid-request");
  expect(
    (await schedule({ inSeconds: 60, at: new Date().toISOString() })).error
      .code,
  ).toBe("invalid-request");
  expect(
    (
      await call("schedule_wakeup", {
        wakeupId: crypto.randomUUID(),
        inSeconds: 60,
        text: "x",
      })
    ).error.code,
  ).toBe("invalid-request");
  for (let i = 0; i < MAX_PENDING_WAKEUPS; i++) {
    expect((await schedule({ inSeconds: 3600 })).error).toBeUndefined();
  }
  expect((await schedule({ inSeconds: 3600 })).error.code).toBe(
    "subscription-limit",
  );
});

test("a wakeup whose time passed while the server was down fires at once at start", async () => {
  const { alice, n } = await fixture();
  const wakeupId = crypto.randomUUID();
  await h.app.services.wakes.schedule(
    { userId: alice.id },
    { threadId: n, wakeupId, inSeconds: 3600, text: "After the restart." },
  );
  h.advance(2 * HOUR);
  h = await h.restart();
  h.app.services.wakes.start();
  await until(async () => (await wakeTurns(n)).length === 1);
  expect((await wakeTurns(n))[0]?.source).toEqual({
    kind: "wake",
    wake: "timer",
    wakeupId,
  });
});

test("10 wakes while a turn runs give one queued wake turn with 10 lines, and its turn.start has all of them", async () => {
  const { alice, n, host, starts } = await fixture();
  const turnId = await send(alice, n);
  const huskId = await running(turnId);
  const answers = [];
  for (let i = 0; i < 10; i++) {
    answers.push(await host.agent.sendWake(huskId, { text: `done ${i}` }));
  }
  const wakes = await wakeTurns(n);
  expect(wakes).toHaveLength(1);
  const wake = wakes[0] as TurnRow;
  expect(answers).toEqual(
    Array.from({ length: 10 }, () => ({ ok: true, turnId: wake.id })),
  );
  expect(wake.status).toBe("queued");
  const lines = Array.from(
    { length: 10 },
    (_, i) => `${HUSK_WAKE_HEADER}\ndone ${i}`,
  );
  expect(wake.text).toBe(lines.join("\n\n"));
  await finish(host, turnId);
  await until(() => starts.some((start) => start.turnId === wake.id));
  expect(starts.find((start) => start.turnId === wake.id)?.text).toBe(
    lines.join("\n\n"),
  );
  // A wake after the wake turn started queues a new one.
  await running(wake.id);
  const next = await host.agent.sendWake(huskId, { text: "later" });
  expect(next.ok && next.turnId).not.toBe(wake.id);
});

test("a wake turn keeps at most 50 lines, and one last line counts the dropped wakes", async () => {
  const { n } = await fixture();
  const wakes = h.app.services.wakes;
  const line = (i: number) => ({ text: `line ${i}`, hop: 1 });
  const first = await h.db.transaction((tx) =>
    wakes.wakeIn(
      tx,
      n,
      Array.from({ length: WAKE_MAX_LINES + 5 }, (_, i) => line(i)),
      { kind: "husk" },
    ),
  );
  const again = await h.db.transaction((tx) =>
    wakes.wakeIn(tx, n, [line(100), line(101)], { kind: "husk" }),
  );
  expect(again).toEqual({
    turnId: (first as { turnId: string }).turnId,
    created: false,
  });
  const [wake] = await wakeTurns(n);
  const parts = wake?.text.split("\n\n") ?? [];
  expect(parts).toHaveLength(WAKE_MAX_LINES + 1);
  expect(parts[WAKE_MAX_LINES - 1]).toBe(`line ${WAKE_MAX_LINES - 1}`);
  expect(parts.at(-1)).toBe(wakeDroppedLine(7));
});

test("two threads that watch each other stop at the hop limit", async () => {
  const { alice, n, w } = await fixture(
    { agentLimits: { maxHopCount: 3 } },
    { autoComplete: true },
  );
  const wakes = h.app.services.wakes;
  await wakes.subscribe(
    { userId: alice.id },
    { threadId: n, watchThreadIds: [w], expiresInDays: 1 },
  );
  await wakes.subscribe(
    { userId: alice.id },
    { threadId: w, watchThreadIds: [n], expiresInDays: 1 },
  );
  await send(alice, n);
  const settled = async () => {
    await wakes.tick();
    const busy = await h.db.query(
      "SELECT 1 FROM turns WHERE status IN ('queued', 'running')",
    );
    const outbox = await h.db.query("SELECT 1 FROM wake_outbox");
    return busy.length === 0 && outbox.length === 0;
  };
  await until(async () => (await settled()) && (await settled()), 10_000);
  const all = [...(await wakeTurns(n)), ...(await wakeTurns(w))];
  // N's message (0) wakes W (1), W wakes N (2), N wakes W (3). W's end
  // would wake N with 4, over the limit.
  expect(all.map((t) => t.hopCount).sort()).toEqual([1, 2, 3]);
  expect(all.every((t) => t.status === "completed")).toBe(true);
});

test("a wake unarchives an archived thread, and a wake to a deleted thread is dropped", async () => {
  const { alice, projectId, n, w, host } = await fixture();
  const wakes = h.app.services.wakes;
  expect(
    (await alice.client.req("POST", `/api/threads/${n}/archive`, {})).status,
  ).toBeLessThan(300);
  await wakes.schedule(
    { userId: alice.id },
    { threadId: n, wakeupId: crypto.randomUUID(), inSeconds: 60, text: "x" },
  );
  const doomed = await newThread(alice, projectId, "Doomed");
  const dropped = crypto.randomUUID();
  await wakes.schedule(
    { userId: alice.id },
    { threadId: doomed, wakeupId: dropped, inSeconds: 60, text: "x" },
  );
  await wakes.subscribe(
    { userId: alice.id },
    { threadId: doomed, watchThreadIds: [w], expiresInDays: 1 },
  );
  expect(
    (await alice.client.req("DELETE", `/api/threads/${doomed}`)).status,
  ).toBeLessThan(300);
  h.advance(60 * SECOND);
  await wakes.tick();
  expect(await wakeTurns(n)).toHaveLength(1);
  expect(
    (await alice.client.req("GET", `/api/threads/${n}`)).body.thread.archivedAt,
  ).toBeNull();
  const [row] = await h.db.query<{ state: string }>(
    "SELECT state FROM wakeups WHERE id = $1",
    [dropped],
  );
  expect(row?.state).toBe("dropped");
  const turnId = await send(alice, w);
  await finish(host, turnId);
  await delivered();
  expect(await wakeTurns(doomed)).toEqual([]);
});

test("hd-wake queues a wake turn in the husk's thread after its turn ended; --thread takes only a subthread of the same husk", async () => {
  const { alice, n, w, host } = await fixture();
  const first = await send(alice, n);
  const huskId = await running(first);
  // A subthread of N's husk.
  const made = await huskTool(host, huskId, first, "start_subthread", {
    turnId: crypto.randomUUID(),
    text: "Sub",
  });
  expect(made.error).toBeUndefined();
  const sub = made.thread.id as string;
  // `finishTurns` ends each turn that runs in the husk, so let both run
  // first, and then end them together.
  await until(
    () => host.runners.get(huskId)?.running.has(made.turn.id) === true,
  );
  await finish(host, first);
  await until(
    async () => (await statusOf(made.turn.id))?.status === "completed",
  );
  expect(await wakeTurns(n)).toEqual([]);

  const long = "y".repeat(WAKE_TEXT_MAX_CHARS + 100);
  const woke = await host.agent.sendWake(huskId, { text: long });
  expect(woke.ok).toBe(true);
  const [wake] = await wakeTurns(n);
  expect(wake).toMatchObject({
    id: woke.ok ? woke.turnId : "",
    source: { kind: "wake", wake: "husk" },
    senderUserId: alice.id,
    // N's last turn has hop count 0.
    hopCount: 1,
    text: `${HUSK_WAKE_HEADER}\n${"y".repeat(WAKE_TEXT_MAX_CHARS)}`,
  });
  const toSub = await host.agent.sendWake(huskId, {
    text: "to sub",
    threadId: sub,
  });
  expect(toSub.ok).toBe(true);
  expect((await wakeTurns(sub)).map((t) => t.text)).toEqual([
    `${HUSK_WAKE_HEADER}\nto sub`,
  ]);
  expect(
    await host.agent.sendWake(huskId, { text: "x", threadId: w }),
  ).toMatchObject({ ok: false, error: { code: "not-allowed" } });
  expect(
    await host.agent.sendWake("no-such-husk", { text: "x" }),
  ).toMatchObject({ ok: false, error: { code: "not-allowed" } });
  // A deleted subthread drops the wake.
  await alice.client.req("DELETE", `/api/threads/${sub}`);
  expect(
    await host.agent.sendWake(huskId, { text: "x", threadId: sub }),
  ).toMatchObject({ ok: false, error: { code: "dropped" } });
});

test("hd-wake: at most 30 queued wakes of a husk in an hour, and a repeat of a wakeId gets the first answer", async () => {
  const { alice, n, host } = await fixture();
  const turnId = await send(alice, n);
  const huskId = await running(turnId);
  for (let i = 0; i < HUSK_WAKES_PER_HOUR; i++) {
    expect((await host.agent.sendWake(huskId, { text: `w${i}` })).ok).toBe(
      true,
    );
  }
  expect(await host.agent.sendWake(huskId, { text: "over" })).toMatchObject({
    ok: false,
    error: { code: "rate-limited" },
  });
  h.advance(HOUR + SECOND);
  expect((await host.agent.sendWake(huskId, { text: "again" })).ok).toBe(true);

  const message = {
    type: "husk.wake" as const,
    requestId: "r1",
    huskId,
    wakeId: crypto.randomUUID(),
    threadId: null,
    text: "once",
  };
  const once = await h.app.services.wakes.huskWake("host-1", message);
  const twice = await h.app.services.wakes.huskWake("host-1", {
    ...message,
    requestId: "r2",
  });
  expect(twice).toEqual(once);
  const [wake] = (await wakeTurns(n)).filter((t) => t.status === "queued");
  expect(wake?.text.split("\n\n").filter((l) => l.endsWith("\nonce"))).toEqual([
    `${HUSK_WAKE_HEADER}\nonce`,
  ]);
  // The husk must be on the calling host.
  expect(
    await h.app.services.wakes.huskWake("host-2", {
      ...message,
      wakeId: crypto.randomUUID(),
    }),
  ).toMatchObject({ ok: false, error: { code: "not-allowed" } });
});

test("a wakeup from a husk turn has the turn's hop count plus 1, and a turn at the hop limit gets hop-limit", async () => {
  const { n, host } = await fixture({ agentLimits: { maxHopCount: 3 } });
  const wakes = h.app.services.wakes;
  // A wake turn with hop count 2 runs in N's husk.
  const queued = await h.db.transaction((tx) =>
    wakes.wakeIn(tx, n, [{ text: "go", hop: 2 }], { kind: "husk" }),
  );
  const cause = (queued as { turnId: string }).turnId;
  await h.app.services.turns.wakeQueued(n, cause, true);
  const huskId = await running(cause);
  const wakeupId = crypto.randomUUID();
  const scheduled = await huskTool(host, huskId, cause, "schedule_wakeup", {
    wakeupId,
    inSeconds: 60,
    text: "Again.",
  });
  expect(scheduled.error).toBeUndefined();
  await finish(host, cause);

  h.advance(61 * SECOND);
  await wakes.tick();
  const fired = (await wakeTurns(n)).find((t) => t.source.wake === "timer");
  expect(fired).toMatchObject({
    source: { kind: "wake", wake: "timer", wakeupId },
    hopCount: 3,
  });
  // The fired turn is at the limit, so its own wakeup would be over it.
  await running(fired?.id as string);
  expect(
    await huskTool(host, huskId, fired?.id as string, "schedule_wakeup", {
      wakeupId: crypto.randomUUID(),
      inSeconds: 60,
      text: "Again.",
    }),
  ).toMatchObject({ error: { code: "hop-limit" } });
  expect(
    await h.db.query("SELECT 1 FROM wakeups WHERE state = 'pending'"),
  ).toEqual([]);
});

test("a joined wake turn has the highest hop count of its wakes", async () => {
  const { n } = await fixture();
  const wakes = h.app.services.wakes;
  const wake = (hop: number) =>
    h.db.transaction((tx) =>
      wakes.wakeIn(tx, n, [{ text: `hop ${hop}`, hop }], { kind: "husk" }),
    );
  const first = (await wake(1)) as { turnId: string };
  expect(await wake(4)).toEqual({ turnId: first.turnId, created: false });
  expect(await wake(2)).toEqual({ turnId: first.turnId, created: false });
  const [turn] = await wakeTurns(n);
  expect(turn).toMatchObject({ id: first.turnId, hopCount: 4 });
  expect(turn?.text).toBe("hop 1\n\nhop 4\n\nhop 2");
});

test("cancel_wakeup needs a member: a user who cannot read the thread gets not-found, and one who can only read it gets forbidden", async () => {
  const { alice, bob, n } = await fixture();
  const asAlice = await mcp(alice);
  const asBob = await mcp(bob);
  const wakeupId = crypto.randomUUID();
  const scheduled = await asAlice("schedule_wakeup", {
    threadId: n,
    wakeupId,
    inSeconds: 60,
    text: "Check CI.",
  });
  expect(scheduled.error).toBeUndefined();

  // N is private: bob cannot read it.
  expect(await asBob("cancel_wakeup", { wakeupId })).toMatchObject({
    error: { code: "not-found" },
  });
  // N is public-read: bob reads its wakeups, but cannot cancel one.
  const shared = await asAlice("set_thread_visibility", {
    threadId: n,
    visibility: "public-read",
  });
  expect(shared.error).toBeUndefined();
  expect(await asBob("list_wakeups", { threadId: n })).toEqual({
    wakeups: [scheduled.wakeup],
  });
  expect(await asBob("cancel_wakeup", { wakeupId })).toMatchObject({
    error: { code: "forbidden" },
  });
  // The same rule for the other wake calls.
  expect(
    await asBob("schedule_wakeup", {
      threadId: n,
      wakeupId: crypto.randomUUID(),
      inSeconds: 60,
      text: "x",
    }),
  ).toMatchObject({ error: { code: "forbidden" } });
  expect(await asAlice("list_wakeups", { threadId: n })).toEqual({
    wakeups: [scheduled.wakeup],
  });
  expect((await asAlice("cancel_wakeup", { wakeupId })).wakeup).toMatchObject({
    id: wakeupId,
  });
});

test("a turn with notify to a thread that also watches its thread gives one wake", async () => {
  const { alice, n, w, host } = await fixture();
  const call = await mcp(alice);
  const subscribed = await call("subscribe_threads", {
    threadId: n,
    watchThreadIds: [w],
  });
  expect(subscribed.error).toBeUndefined();
  const turnId = crypto.randomUUID();
  const sent = await call("send_message", {
    threadId: w,
    turnId,
    text: "Do it",
    notify: { threadId: n, on: ["ended"] },
  });
  expect(sent.error).toBeUndefined();
  await finish(host, turnId);
  await delivered();
  const wakes = await wakeTurns(n);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]?.text).toBe(
    `${turnEndedWakeHeader({ turnId, title: "Watched\nsecond line", threadId: w, outcome: "completed" })}\n${answerOf(turnId)}`,
  );
});

// Idle wakeups (#942): `schedule_wakeup` with `idleFor`.

const MINUTE = 60 * SECOND;

/** The fire time and state of a wakeup, from the database. */
const wakeupRow = async (wakeupId: string) =>
  (
    await h.db.query<{ fire_at: string; state: string }>(
      "SELECT fire_at, state FROM wakeups WHERE id = $1",
      [wakeupId],
    )
  ).map((row) => ({
    fireAt: new Date(row.fire_at).toISOString(),
    state: row.state,
  }))[0];

/** The time `ms` after the harness clock, as `fireAt` gives it. */
const after = (ms: number) => new Date(h.clock.t + ms).toISOString();

test("an idle wakeup shows its idleFor in schedule_wakeup, list_wakeups, and get_thread, and a fixed wakeup has none (#942)", async () => {
  const { alice, n } = await fixture();
  const call = await mcp(alice);
  const idleId = crypto.randomUUID();
  const idle = await call("schedule_wakeup", {
    threadId: n,
    wakeupId: idleId,
    idleFor: 30 * 60,
    text: "No wake for 30 minutes.",
  });
  expect(idle.error).toBeUndefined();
  PendingWakeupSchema.parse(idle.wakeup);
  expect(idle.wakeup).toMatchObject({
    id: idleId,
    threadId: n,
    creatorUserId: alice.id,
    fireAt: after(30 * MINUTE),
    idleFor: 30 * 60,
  });
  const fixed = await call("schedule_wakeup", {
    threadId: n,
    wakeupId: crypto.randomUUID(),
    inSeconds: 3600,
    text: "Fixed.",
  });
  expect(fixed.wakeup).not.toHaveProperty("idleFor");
  expect(await call("list_wakeups", { threadId: n })).toEqual({
    wakeups: [idle.wakeup, fixed.wakeup],
  });
  expect(
    (await call("get_thread", { threadId: n })).thread.pendingWakeups,
  ).toEqual([idle.wakeup, fixed.wakeup]);
  // idleFor with inSeconds is refused.
  expect(
    (
      await call("schedule_wakeup", {
        threadId: n,
        wakeupId: crypto.randomUUID(),
        idleFor: 60,
        inSeconds: 60,
        text: "x",
      })
    ).error.code,
  ).toBe("invalid-request");
});

test("an idle wakeup moves forward on each turn start and each other wake, also one that joins a queued turn; a queued message, a turn end, and a fixed wakeup do not move (#942)", async () => {
  const { alice, n, host } = await fixture();
  const wakes = h.app.services.wakes;
  const first = await send(alice, n);
  const huskId = await running(first);
  const idleId = crypto.randomUUID();
  const fixedId = crypto.randomUUID();
  await wakes.schedule(
    { userId: alice.id },
    { threadId: n, wakeupId: idleId, idleFor: 600, text: "Idle." },
  );
  await wakes.schedule(
    { userId: alice.id },
    { threadId: n, wakeupId: fixedId, inSeconds: 3600, text: "Fixed." },
  );
  const fixedAt = after(3600 * SECOND);
  expect(await wakeupRow(idleId)).toEqual({
    fireAt: after(600 * SECOND),
    state: "pending",
  });

  // A message while a turn runs is queued: no move.
  h.advance(100 * SECOND);
  const second = await send(alice, n);
  expect((await statusOf(second))?.status).toBe("queued");
  expect((await wakeupRow(idleId))?.fireAt).toBe(after(500 * SECOND));

  // The end of the first turn does not move it, the start of the second does.
  h.advance(100 * SECOND);
  const startAt = after(600 * SECOND);
  await finish(host, first);
  await running(second);
  expect((await wakeupRow(idleId))?.fireAt).toBe(startAt);

  // A wake that queues a new wake turn moves it.
  h.advance(100 * SECOND);
  const woke = await host.agent.sendWake(huskId, { text: "one" });
  expect(woke.ok).toBe(true);
  expect((await wakeupRow(idleId))?.fireAt).toBe(after(600 * SECOND));
  // A wake that joins the queued wake turn moves it too.
  h.advance(100 * SECOND);
  const joined = await host.agent.sendWake(huskId, { text: "two" });
  expect(joined).toEqual(woke);
  expect((await wakeupRow(idleId))?.fireAt).toBe(after(600 * SECOND));

  // The fixed wakeup did not move.
  expect(await wakeupRow(fixedId)).toEqual({
    fireAt: fixedAt,
    state: "pending",
  });
  // No fire in the time that moved.
  await wakes.tick();
  expect((await wakeupRow(idleId))?.state).toBe("pending");
});

test("an idle wakeup moves on the fire of another wakeup; it fires once when no other wake comes, and then is gone (#942)", async () => {
  const { alice, n } = await fixture();
  const wakes = h.app.services.wakes;
  const idleId = crypto.randomUUID();
  const fixedId = crypto.randomUUID();
  await wakes.schedule(
    { userId: alice.id },
    { threadId: n, wakeupId: idleId, idleFor: 600, text: "Idle." },
  );
  await wakes.schedule(
    { userId: alice.id },
    { threadId: n, wakeupId: fixedId, inSeconds: 60, text: "Fixed." },
  );
  h.advance(60 * SECOND);
  await wakes.tick();
  expect((await wakeupRow(fixedId))?.state).toBe("fired");
  const movedTo = after(600 * SECOND);
  expect((await wakeupRow(idleId))?.fireAt).toBe(movedTo);
  // The fixed wakeup's wake turn starts and moves it again, at the same time.
  const [fixedTurn] = await wakeTurns(n);
  await running(fixedTurn?.id as string);
  expect((await wakeupRow(idleId))?.fireAt).toBe(movedTo);

  // No other wake comes: it fires at its time, once.
  h.advance(599 * SECOND);
  await wakes.tick();
  expect((await wakeupRow(idleId))?.state).toBe("pending");
  h.advance(SECOND);
  const firedAt = after(0);
  await wakes.tick();
  expect(await wakeupRow(idleId)).toEqual({
    fireAt: firedAt,
    state: "fired",
  });
  const timerLines = async () =>
    (await wakeTurns(n)).filter((t) =>
      t.text.includes(timerWakeHeader(idleId)),
    );
  expect(await timerLines()).toHaveLength(1);
  expect(await wakes.list({ userId: alice.id }, n)).toEqual([]);
  // Later wakes, turn starts, and ticks do not bring it back.
  await h.db.transaction((tx) =>
    wakes.wakeIn(tx, n, [{ text: "later", hop: 0 }], { kind: "husk" }),
  );
  for (let i = 0; i < 3; i++) {
    h.advance(20 * MINUTE);
    await wakes.tick();
  }
  expect(await timerLines()).toHaveLength(1);
  // A fired wakeup does not move: its row keeps the time it fired.
  expect(await wakeupRow(idleId)).toEqual({
    fireAt: firedAt,
    state: "fired",
  });
});

test("an idle wakeup that moved after the due query does not fire (#942)", async () => {
  const { alice, n } = await fixture();
  const wakes = h.app.services.wakes;
  const idleId = crypto.randomUUID();
  await wakes.schedule(
    { userId: alice.id },
    { threadId: n, wakeupId: idleId, idleFor: 600, text: "Idle." },
  );
  h.advance(600 * SECOND);
  // The due query of a tick read the row; then a wake moves it.
  const [due] = await h.db.query(
    "SELECT * FROM wakeups WHERE id = $1 AND fire_at <= $2",
    [idleId, new Date(h.clock.t)],
  );
  expect(due).toBeDefined();
  await h.db.transaction((tx) =>
    wakes.wakeIn(tx, n, [{ text: "other", hop: 0 }], { kind: "husk" }),
  );
  // The fire of the stale row does nothing.
  await (wakes as unknown as { fire(row: unknown): Promise<void> }).fire(due);
  expect(await wakeupRow(idleId)).toEqual({
    fireAt: after(600 * SECOND),
    state: "pending",
  });
  expect(
    (await wakeTurns(n)).some((t) => t.text.includes(timerWakeHeader(idleId))),
  ).toBe(false);
});

test("an idle wakeup keeps its idleFor and fireAt after a server restart, moves, and fires (#942)", async () => {
  const { alice, n } = await fixture();
  const idleId = crypto.randomUUID();
  const scheduled = await h.app.services.wakes.schedule(
    { userId: alice.id },
    { threadId: n, wakeupId: idleId, idleFor: 600, text: "After restart." },
  );
  h.advance(100 * SECOND);
  h = await h.restart();
  expect(await h.app.services.wakes.list({ userId: alice.id }, n)).toEqual([
    scheduled,
  ]);
  // A wake after the restart moves it, from the stored idleFor.
  await h.db.transaction((tx) =>
    h.app.services.wakes.wakeIn(tx, n, [{ text: "other", hop: 0 }], {
      kind: "husk",
    }),
  );
  const moved = after(600 * SECOND);
  expect((await h.app.services.wakes.list({ userId: alice.id }, n))[0]).toEqual(
    { ...scheduled, fireAt: moved },
  );
  h.advance(600 * SECOND);
  h.app.services.wakes.start();
  await until(async () => (await wakeupRow(idleId))?.state === "fired");
  expect(
    (await wakeTurns(n)).filter((t) =>
      t.text.includes(timerWakeHeader(idleId)),
    ),
  ).toHaveLength(1);
});

test("a dropped wake and a turn end do not move an idle wakeup (#942)", async () => {
  const { alice, n, host } = await fixture({
    agentLimits: { maxHopCount: 3 },
  });
  const wakes = h.app.services.wakes;
  const turnId = await send(alice, n);
  await running(turnId);
  const idleId = crypto.randomUUID();
  await wakes.schedule(
    { userId: alice.id },
    { threadId: n, wakeupId: idleId, idleFor: 600, text: "Idle." },
  );
  const fireAt = after(600 * SECOND);
  // A wake over the hop limit is dropped: no move.
  h.advance(100 * SECOND);
  expect(
    await h.db.transaction((tx) =>
      wakes.wakeIn(tx, n, [{ text: "too far", hop: 4 }], {
        kind: "husk",
      }),
    ),
  ).toEqual({ dropped: "hop-limit" });
  expect((await wakeupRow(idleId))?.fireAt).toBe(fireAt);
  // The end of the turn, with no turn after it: no move.
  h.advance(100 * SECOND);
  await finish(host, turnId);
  expect((await turnsOf(n)).every((t) => t.status === "completed")).toBe(true);
  expect(await wakeupRow(idleId)).toEqual({ fireAt, state: "pending" });
});
