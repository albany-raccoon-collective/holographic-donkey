import { afterEach, expect, test } from "bun:test";
import {
  type Job,
  STREAM_INITIAL_WINDOW,
  type StreamChannel,
  TERMINAL_SESSION,
  TerminalServerFrameSchema,
} from "@holographic-donkey/protocol";
import type { ServerWebSocket } from "bun";
import {
  MAX_BUFFERED,
  MAX_INPUT_FRAME,
  type TerminalData,
  Terminals,
} from "./terminals.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  readyTemplate,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";

// The thread terminal (#86) against FakeHostAgent. The fake host echoes
// each input byte back on the terminal channel.

const REPO = "scratch-org/scratch-repo";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

interface HostTerminal {
  huskId: string;
  session: string;
  channel: StreamChannel;
}

async function setup(options: { template?: boolean } = {}) {
  h = await startServer();
  const alice = await activeUser(h, "alice", { admin: true });
  const bob = await activeUser(h, "bob");
  h.github.reach.set("alice-gh", [
    {
      id: 1001,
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
  const jobs: Job[] = [];
  const terminals: HostTerminal[] = [];
  /** Each job the host finishes and each terminal open, in order. */
  const order: string[] = [];
  let connected: Awaited<ReturnType<typeof connectHost>> | undefined;
  connected = await connectHost(h, "host-1", {
    host: {
      fail: (job) => {
        jobs.push(job);
        order.push(`job:${job.kind}`);
        return undefined;
      },
      onStream: (open, channel) => {
        if (open.kind === "agent-events") {
          connected?.runnerFor(open.huskId).attach(channel);
          return;
        }
        if (open.kind !== "terminal") return channel.close("not supported");
        terminals.push({ huskId: open.huskId, session: open.session, channel });
        order.push("terminal.open");
        channel.onData = (data) => channel.write(data);
      },
    },
  });
  if (options.template !== false) {
    await readyTemplate(h, project.body.project.id, "host-1");
  }
  const thread = await alice.client.req("POST", "/api/threads", {
    projectId: project.body.project.id,
  });
  const threadId = thread.body.thread.id as string;
  await alice.client.req("POST", `/api/threads/${threadId}/members`, {
    username: "bob",
  });
  return {
    alice,
    bob,
    threadId,
    jobs,
    terminals,
    order,
    agent: (connected as NonNullable<typeof connected>).agent,
  };
}

/** Runs one turn to its end, so the thread has a running husk. */
async function runTurn(user: ActiveUser, threadId: string) {
  await user.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId: crypto.randomUUID(),
    text: "Go",
  });
  await until(async () => {
    const turns = (
      await user.client.req("GET", `/api/threads/${threadId}/turns`)
    ).body.turns;
    return turns.every((t: { status: string }) => t.status === "completed");
  });
}

const huskOf = async (threadId: string) =>
  (
    await h.db.query(
      "SELECT * FROM husks WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1",
      [threadId],
    )
  )[0] as { id: string; state: string };

/** A browser terminal socket. */
function openTerminal(
  user: ActiveUser,
  threadId: string,
  query = "cols=100&rows=30",
) {
  const ws = new WebSocket(
    `${h.base.replace("http", "ws")}/api/threads/${threadId}/terminal?${query}`,
    {
      headers: {
        origin: WEB_ORIGIN,
        cookie: `__Host-hd_session=${user.client.session}`,
      },
    } as never,
  );
  ws.binaryType = "arraybuffer";
  const texts: { type: string; reason?: string }[] = [];
  let output = "";
  const decoder = new TextDecoder();
  ws.onmessage = (event) => {
    // Every text frame has the shared shape (#38).
    if (typeof event.data === "string") {
      texts.push(TerminalServerFrameSchema.parse(JSON.parse(event.data)));
    } else output += decoder.decode(new Uint8Array(event.data as ArrayBuffer));
  };
  const opened = new Promise<void>((resolve) => {
    ws.onopen = () => resolve();
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.onclose = (event) => resolve({ code: event.code, reason: event.reason });
  });
  return {
    ws,
    texts,
    opened,
    closed,
    get output() {
      return output;
    },
    ready: () => until(() => texts.some((t) => t.type === "ready")),
  };
}

/** An upgrade request with fetch, for the checks before the upgrade. */
function upgrade(
  threadId: string,
  headers: Record<string, string>,
  query = "cols=80&rows=24",
) {
  return fetch(`${h.base}/api/threads/${threadId}/terminal?${query}`, {
    headers: {
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
      ...headers,
    },
  });
}

test("a member opens the terminal, gets the echo, and a resize reaches the host", async () => {
  const { alice, threadId, terminals, agent } = await setup();
  await runTurn(alice, threadId);
  const term = openTerminal(alice, threadId);
  await term.opened;
  // A resize and input before `ready` are kept and sent when the channel opens.
  term.ws.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
  term.ws.send(new TextEncoder().encode("early "));
  await term.ready();
  term.ws.send(new TextEncoder().encode("echo hello"));
  await until(() => term.output === "early echo hello");
  expect(terminals).toHaveLength(1);
  expect(terminals[0]?.session).toBe(TERMINAL_SESSION);
  const channelId = terminals[0]?.channel.channelId as number;
  await until(() => agent.terminalSizes.get(channelId)?.cols === 120);
  expect(agent.terminalSizes.get(channelId)).toEqual({ cols: 120, rows: 40 });
  term.ws.send(JSON.stringify({ type: "resize", cols: 1000, rows: 500 }));
  await until(() => agent.terminalSizes.get(channelId)?.cols === 1000);
  expect(term.texts).toEqual([{ type: "ready" }]);
  // The browser closes: the channel closes too.
  term.ws.close();
  await until(() => terminals[0]?.channel.closed === true);
});

test("a wrong Origin gets 403, no session 401, a non-member 404, and a bad size 400; no channel opens", async () => {
  const { alice, threadId, terminals } = await setup();
  await runTurn(alice, threadId);
  const eve = await activeUser(h, "eve");
  const cookie = (user: ActiveUser) =>
    `__Host-hd_session=${user.client.session}`;
  expect(
    (
      await upgrade(threadId, {
        origin: "https://evil.example",
        cookie: cookie(alice),
      })
    ).status,
  ).toBe(403);
  expect((await upgrade(threadId, { origin: WEB_ORIGIN })).status).toBe(401);
  expect(
    (await upgrade(threadId, { origin: WEB_ORIGIN, cookie: cookie(eve) }))
      .status,
  ).toBe(404);
  for (const query of [
    "cols=0&rows=24",
    "cols=80&rows=501",
    "cols=80",
    "cols=1e2&rows=2",
  ]) {
    expect(
      (
        await upgrade(
          threadId,
          { origin: WEB_ORIGIN, cookie: cookie(alice) },
          query,
        )
      ).status,
    ).toBe(400);
  }
  expect(terminals).toHaveLength(0);
});

test("a removed member gets 4403 within 1 s and a logout 4401; the channels close", async () => {
  const { alice, bob, threadId, terminals } = await setup();
  await runTurn(alice, threadId);
  const bobTerm = openTerminal(bob, threadId);
  await bobTerm.ready();
  const started = Date.now();
  await alice.client.req(
    "DELETE",
    `/api/threads/${threadId}/members/${bob.id}`,
  );
  expect((await bobTerm.closed).code).toBe(4403);
  expect(Date.now() - started).toBeLessThan(1000);
  await until(() => terminals[0]?.channel.closed === true);

  const first = openTerminal(alice, threadId);
  await first.ready();
  await alice.client.req("POST", "/api/auth/logout", {});
  expect((await first.closed).code).toBe(4401);
  await until(() => terminals[1]?.channel.closed === true);
});

test("a thread delete closes the terminal with 4404", async () => {
  const { alice, bob, threadId, terminals } = await setup();
  await runTurn(alice, threadId);
  const term = openTerminal(bob, threadId);
  await term.ready();
  await alice.client.req("DELETE", `/api/threads/${threadId}`);
  expect((await term.closed).code).toBe(4404);
  await until(() => terminals[0]?.channel.closed === true);
});

test("a host-side close closes the socket with 4410 and the reason, cut to 123 bytes", async () => {
  const { alice, threadId, terminals, agent } = await setup();
  await runTurn(alice, threadId);
  const term = openTerminal(alice, threadId);
  await term.ready();
  agent.closeStream(
    terminals[0]?.channel.channelId as number,
    "The husk paused.",
  );
  expect(await term.closed).toEqual({ code: 4410, reason: "The husk paused." });

  const long = openTerminal(alice, threadId);
  await long.ready();
  agent.closeStream(terminals[1]?.channel.channelId as number, "é".repeat(100));
  const closed = await long.closed;
  expect(closed.code).toBe(4410);
  expect(closed.reason).toBe("é".repeat(61));
});

test("a paused husk wakes once for a terminal and a turn that start together, and both succeed", async () => {
  const { alice, threadId, jobs, terminals, agent } = await setup();
  await runTurn(alice, threadId);
  const husk = await huskOf(threadId);
  agent.husks.set(husk.id, "paused");
  await h.db.query("UPDATE husks SET state = 'paused' WHERE id = $1", [
    husk.id,
  ]);
  const term = openTerminal(alice, threadId);
  await term.opened;
  const turn = runTurn(alice, threadId);
  await term.ready();
  await turn;
  expect(jobs.filter((job) => job.kind === "wake")).toHaveLength(1);
  expect(term.texts).toEqual([
    { type: "waiting", reason: "wake" },
    { type: "ready" },
  ]);
  term.ws.send(new TextEncoder().encode("x"));
  await until(() => term.output === "x");
  expect(terminals).toHaveLength(1);
});

test("a wake that fails because the husk already runs still opens the terminal", async () => {
  const { alice, threadId, jobs } = await setup();
  await runTurn(alice, threadId);
  const husk = await huskOf(threadId);
  // The control plane has not seen the other wake's result yet.
  await h.db.query("UPDATE husks SET state = 'paused' WHERE id = $1", [
    husk.id,
  ]);
  const term = openTerminal(alice, threadId);
  await term.ready();
  expect(jobs.filter((job) => job.kind === "wake")).toHaveLength(1);
});

test("a thread with no husk starts one with a waiting frame, and a blocked thread gets 4409", async () => {
  const { alice, threadId, jobs, terminals } = await setup();
  const term = openTerminal(alice, threadId);
  await term.ready();
  expect(term.texts).toEqual([
    { type: "waiting", reason: "start" },
    { type: "ready" },
  ]);
  expect(jobs.filter((job) => job.kind === "spawn")).toHaveLength(1);
  expect(terminals).toHaveLength(1);

  // A thread that a failed restore blocks starts no husk.
  const project = (
    await h.db.query("SELECT project_id FROM threads WHERE id = $1", [threadId])
  )[0];
  const other = await alice.client.req("POST", "/api/threads", {
    projectId: project?.project_id,
  });
  const blocked = other.body.thread.id as string;
  await h.db.query(
    `UPDATE threads SET restore_failed_message = 'disk full', restore_failed_at = now() WHERE id = $1`,
    [blocked],
  );
  const refused = openTerminal(alice, blocked);
  const closed = await refused.closed;
  expect(closed.code).toBe(4409);
  expect(closed.reason).toStartWith("The husk did not start:");
  expect(jobs.filter((job) => job.kind === "spawn")).toHaveLength(1);
});

test("a terminal waits with reason template while the setup template builds", async () => {
  const { alice, threadId } = await setup({ template: false });
  const term = openTerminal(alice, threadId);
  await until(() => term.texts.some((t) => t.reason === "template"));
  expect(term.texts[0]).toEqual({ type: "waiting", reason: "start" });
  term.ws.close();
});

test("a large binary frame and an unknown text frame get 1008, and the fifth socket gets 4429", async () => {
  const { alice, threadId } = await setup();
  await runTurn(alice, threadId);
  const big = openTerminal(alice, threadId);
  await big.ready();
  big.ws.send(new Uint8Array(MAX_INPUT_FRAME + 1));
  expect((await big.closed).code).toBe(1008);

  const exact = openTerminal(alice, threadId);
  await exact.ready();
  exact.ws.send(new Uint8Array(MAX_INPUT_FRAME).fill(97));
  await until(() => exact.output.length === MAX_INPUT_FRAME);

  for (const frame of [
    '{"type":"input","data":"x"}',
    "resize",
    '{"type":"resize","cols":0,"rows":1}',
  ]) {
    const text = openTerminal(alice, threadId);
    await text.ready();
    text.ws.send(frame);
    expect((await text.closed).code).toBe(1008);
  }

  const four = [exact];
  for (let i = 0; i < 3; i++) {
    const term = openTerminal(alice, threadId);
    await term.ready();
    four.push(term);
  }
  const fifth = openTerminal(alice, threadId);
  expect((await fifth.closed).code).toBe(4429);
  await until(
    async () =>
      (
        await h.db.query(
          "SELECT 1 FROM audit_log WHERE action = 'terminal.closed' AND details->>'code' = '4429'",
        )
      ).length === 1,
  );
  // The refused socket's open entry has no husk; every other socket's has one.
  expect(
    await h.db.query(
      "SELECT 1 FROM audit_log WHERE action = 'terminal.opened' AND details->>'huskId' IS NULL",
    ),
  ).toHaveLength(1);
  four[0]?.ws.close();
  await four[0]?.closed;
  const again = openTerminal(alice, threadId);
  await again.ready();
});

test("the audit log has terminal.opened and terminal.closed, and no log line holds terminal bytes", async () => {
  const { alice, threadId } = await setup();
  await runTurn(alice, threadId);
  const husk = await huskOf(threadId);
  const term = openTerminal(alice, threadId);
  await term.ready();
  const secret = "terminal-bytes-not-for-logs";
  term.ws.send(new TextEncoder().encode(secret));
  await until(() => term.output === secret);
  term.ws.close(1000);
  await term.closed;
  await until(
    async () =>
      (
        await h.db.query(
          "SELECT 1 FROM audit_log WHERE action = 'terminal.closed'",
        )
      ).length === 1,
  );
  const rows = await h.db.query(
    "SELECT action, actor_user_id, details FROM audit_log WHERE action LIKE 'terminal.%' ORDER BY id",
  );
  expect(rows.map((row) => row.action)).toEqual([
    "terminal.opened",
    "terminal.closed",
  ]);
  expect(rows[0]?.actor_user_id).toBe(alice.id);
  expect(rows[0]?.details).toEqual({ threadId, huskId: husk.id });
  expect(rows[1]?.details).toMatchObject({
    threadId,
    huskId: husk.id,
    code: 1000,
  });
  const closedDetails = rows[1]?.details as { durationMs?: unknown };
  expect(typeof closedDetails.durationMs).toBe("number");
  expect(h.lines.join("\n")).not.toContain(secret);
  expect(h.kvWrites.join("\n")).not.toContain(secret);
});

test("terminal input counts as an interaction, and an open terminal alone does not keep the husk running", async () => {
  const { alice, threadId } = await setup();
  await runTurn(alice, threadId);
  const term = openTerminal(alice, threadId);
  await term.ready();
  h.advance(10 * 60_000);
  const before = await h.db.query(
    "SELECT last_interaction_at FROM husks WHERE thread_id = $1",
    [threadId],
  );
  term.ws.send(new TextEncoder().encode("ls"));
  await until(async () => {
    const after = await h.db.query(
      "SELECT last_interaction_at FROM husks WHERE thread_id = $1",
      [threadId],
    );
    return (
      new Date(after[0]?.last_interaction_at as string).getTime() >
      new Date(before[0]?.last_interaction_at as string).getTime()
    );
  });
  expect(h.app.services.events.watched()).not.toContain(threadId);
});

test("a browser that reads nothing gets at most 1 MiB plus one credit window, and more after a drain", async () => {
  const { alice, threadId, terminals } = await setup();
  await runTurn(alice, threadId);
  const s = h.app.services;
  const service = new Terminals({
    db: s.db,
    hub: s.hub,
    turns: s.turns,
    events: s.events,
    audit: s.audit,
    log: s.log,
    now: s.now,
  });
  // A socket whose browser reads nothing: every sent byte stays buffered.
  let buffered = 0;
  let received = 0;
  const closes: number[] = [];
  const ws = {
    data: {
      kind: "terminal",
      threadId,
      userId: alice.id,
      sessionId: "test-session",
      ip: "",
      size: { cols: 80, rows: 24 },
    } as TerminalData,
    send(data: string | Uint8Array) {
      if (typeof data !== "string") {
        buffered += data.length;
        received += data.length;
      }
      return -1;
    },
    getBufferedAmount: () => buffered,
    close(code: number) {
      closes.push(code);
    },
  };
  service.opened(ws as unknown as ServerWebSocket<TerminalData>);
  await until(() => terminals.length === 1);
  const host = terminals[0]?.channel as StreamChannel;
  host.onData = undefined;
  const total = 4 * 1024 * 1024;
  for (let at = 0; at < total; at += 16 * 1024) {
    host.write(new Uint8Array(16 * 1024));
  }
  await until(() => received >= MAX_BUFFERED);
  await Bun.sleep(100);
  expect(received).toBeLessThanOrEqual(MAX_BUFFERED + STREAM_INITIAL_WINDOW);
  expect(host.bufferedBytes).toBe(total - received);
  const stalled = received;
  // The browser reads everything: the drain gives the host credit again.
  buffered = 0;
  ws.data.terminal?.drain();
  await until(() => received > stalled);
  expect(closes).toEqual([]);
});

test("input over 1 MiB that waits for the husk to run closes the socket with 1008", async () => {
  // Before ready: the terminal waits for the setup template, so it keeps input.
  const { alice, threadId, terminals } = await setup({ template: false });
  const waiting = openTerminal(alice, threadId);
  await until(() => waiting.texts.some((t) => t.reason === "template"));
  const frame = new Uint8Array(MAX_INPUT_FRAME);
  for (let i = 0; i < MAX_BUFFERED / MAX_INPUT_FRAME; i++)
    waiting.ws.send(frame);
  // Exactly 1 MiB is kept: a resize after it still gets through to the server.
  waiting.ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 20 }));
  await Bun.sleep(200);
  expect(waiting.ws.readyState).toBe(WebSocket.OPEN);
  waiting.ws.send(new Uint8Array(1));
  expect(await waiting.closed).toEqual({
    code: 1008,
    reason: "Too much terminal input waits for the husk.",
  });
  expect(terminals).toHaveLength(0);
});

test("input over 1 MiB that waits for the host's credit closes the socket with 1008", async () => {
  const { alice, threadId, terminals } = await setup();
  await runTurn(alice, threadId);
  const term = openTerminal(alice, threadId);
  await term.ready();
  // The host reads input but never credits it, and echoes nothing.
  const host = terminals[0]?.channel as StreamChannel;
  host.onData = undefined;
  host.credit = () => {};
  const frame = new Uint8Array(MAX_INPUT_FRAME);
  const frames = (STREAM_INITIAL_WINDOW + MAX_BUFFERED) / MAX_INPUT_FRAME;
  for (let i = 0; i < frames; i++) term.ws.send(frame);
  await Bun.sleep(300);
  // One credit window reached the host, and exactly 1 MiB waits: still open.
  expect(term.ws.readyState).toBe(WebSocket.OPEN);
  term.ws.send(new Uint8Array(1));
  expect(await term.closed).toEqual({
    code: 1008,
    reason: "Too much terminal input waits for the husk.",
  });
  await until(() => host.closed);
});

test("no terminal opens while a pause runs for the husk; it opens after a wake", async () => {
  const { alice, threadId, terminals, order, agent } = await setup();
  await runTurn(alice, threadId);
  // Jobs now wait for completeJobs(), so the pause holds the thread's lock.
  (
    agent as unknown as { options: { autoComplete?: boolean } }
  ).options.autoComplete = false;
  h.advance(30 * 60_000);
  void h.app.services.turns.husks.sweep();
  await until(() => agent.runningJobIds.some((id) => id.startsWith("pause:")));
  const term = openTerminal(alice, threadId);
  await term.opened;
  await Bun.sleep(300);
  expect(term.texts).toEqual([]);
  expect(terminals).toHaveLength(0);
  // The pause finishes; the terminal then wakes the husk and opens.
  await until(() => {
    agent.completeJobs();
    return term.texts.some((t) => t.type === "ready");
  });
  expect(order.slice(order.lastIndexOf("job:pause"))).toEqual([
    "job:pause",
    "job:wake",
    "terminal.open",
  ]);
  expect(term.texts).toEqual([{ type: "ready" }]);
});

/**
 * Runs `change` once, in the gap between the upgrade's access check of the
 * user's next terminal and its subscribe (#753).
 */
function inTheGap(userId: string, change: () => Promise<unknown>) {
  h.socketHooks.afterCheck = async (kind, _threadId, checked) => {
    if (kind !== "terminal" || checked !== userId) return;
    h.socketHooks.afterCheck = undefined;
    await change();
  };
}

const setVisibility = (
  user: ActiveUser,
  threadId: string,
  visibility: string,
) =>
  user.client.req("PATCH", `/api/threads/${threadId}/visibility`, {
    visibility,
  });

test("a change to private or a member removal between the upgrade's check and the subscribe closes the terminal with 4403 (#753)", async () => {
  const { alice, bob, threadId, terminals } = await setup();
  await runTurn(alice, threadId);
  const eve = await activeUser(h, "eve");
  expect(
    (await setVisibility(alice, threadId, "public-read-write")).status,
  ).toBe(200);
  inTheGap(eve.id, () => setVisibility(alice, threadId, "private"));
  const eveTerm = openTerminal(eve, threadId);
  expect((await eveTerm.closed).code).toBe(4403);

  inTheGap(bob.id, () =>
    alice.client.req("DELETE", `/api/threads/${threadId}/members/${bob.id}`),
  );
  const bobTerm = openTerminal(bob, threadId);
  expect((await bobTerm.closed).code).toBe(4403);
  // Neither socket opened a channel to the husk.
  expect(terminals).toHaveLength(0);
});

test("a member removed in the gap of a public-read-write thread keeps the terminal as a non-member, and a change to public-read closes it (#753)", async () => {
  const { alice, bob, threadId } = await setup();
  await runTurn(alice, threadId);
  expect(
    (await setVisibility(alice, threadId, "public-read-write")).status,
  ).toBe(200);
  inTheGap(bob.id, () =>
    alice.client.req("DELETE", `/api/threads/${threadId}/members/${bob.id}`),
  );
  const bobTerm = openTerminal(bob, threadId);
  await bobTerm.ready();
  expect((await setVisibility(alice, threadId, "public-read")).status).toBe(
    200,
  );
  expect((await bobTerm.closed).code).toBe(4403);
});

test("a thread delete between the upgrade's check and the subscribe closes the terminal with 4404 (#753)", async () => {
  const { alice, bob, threadId, terminals } = await setup();
  await runTurn(alice, threadId);
  inTheGap(bob.id, () =>
    alice.client.req("DELETE", `/api/threads/${threadId}`),
  );
  const bobTerm = openTerminal(bob, threadId);
  expect((await bobTerm.closed).code).toBe(4404);
  expect(terminals).toHaveLength(0);
});
