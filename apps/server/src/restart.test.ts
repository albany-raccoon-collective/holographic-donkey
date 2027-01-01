import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  AGENT_EVENTS_CLOSED_REASON,
  type AgentEvent,
  type ClaudeCodeEvent,
  encodeLine,
  type StreamChannel,
  turnTranscript,
} from "@holographic-donkey/protocol";
import {
  type ActiveUser,
  activeUser,
  Client,
  connectHost,
  type Harness,
  hostSocket,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";
import { TURN_EVENTS_DROPPED_KIND } from "./turns.ts";

// An hd-server restart while a turn runs (#305). The host connection drops,
// the runner keeps the running turn alive for up to 5 minutes and buffers its
// sequenced `turn.event` lines (and `turn.ended`) on disk up to a size cap.
// When the new server starts and the host registers again, the server sends
// `turn.resume` with its last stored sequence number, replays missed events,
// drops duplicates, surfaces any buffer overflow as a thread notice, and sends
// `turn.ack` for every stored outcome.

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

/**
 * The `status` of a test marker line (a Claude Code `system` line with an
 * unknown subtype, stored as `raw`), in either stored shape (#1084).
 */
const markerOf = (event: unknown): string | undefined => {
  const e = event as AgentEvent;
  if (e.type !== "turn.event") return undefined;
  const [first] = turnTranscript(e);
  return first?.kind === "raw"
    ? (first.value as { status?: string }).status
    : undefined;
};

const REPO = "scratch-org/scratch-repo";

async function ownThread(): Promise<{ alice: ActiveUser; threadId: string }> {
  const alice = await activeUser(h, "alice");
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
    value: "sk-ant-api03-alicesecret0001",
  });
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
    githubIdentity: "creator",
  });
  const thread = await alice.client.req("POST", "/api/threads", {
    projectId: project.body.project.id,
    title: "Fix the build",
  });
  expect(thread.status).toBe(201);
  return { alice, threadId: thread.body.thread.id as string };
}

type StreamEvent = {
  seq: number;
  event: {
    type: string;
    turnId: string;
    seq?: number;
    event?: Record<string, unknown>;
  };
};

/** Restarts `h` and returns a Client that keeps Alice's session cookie and CSRF token. */
async function restartWithSession(alice: ActiveUser): Promise<ActiveUser> {
  const old = h;
  h = await old.restart();
  const client = new Client(h);
  for (const [name, value] of alice.client.cookies) {
    client.cookies.set(name, value);
  }
  client.csrf = alice.client.csrf;
  return { ...alice, client };
}

/** A browser's thread stream from `afterSeq`, with the agent events it got. */
async function openStream(
  server: Harness,
  alice: ActiveUser,
  threadId: string,
  afterSeq: number,
) {
  const ws = new WebSocket(
    `${server.base.replace("http", "ws")}/api/threads/${threadId}/stream?afterSeq=${afterSeq}`,
    {
      headers: {
        origin: WEB_ORIGIN,
        cookie: `__Host-hd_session=${alice.client.session}`,
      },
    } as never,
  );
  const events: StreamEvent[] = [];
  ws.onmessage = (m) => {
    const frame = JSON.parse(String(m.data));
    if (frame.type === "agent-event") events.push(frame);
  };
  await new Promise((resolve) => {
    ws.onopen = resolve;
  });
  return { ws, events };
}

test("a turn continues and completes across an hd-server restart with no gap and no duplicate event", async () => {
  const initialEvents: ClaudeCodeEvent[] = [
    { type: "system", subtype: "init", session_id: "s-1", model: "claude" },
    { type: "system", subtype: "hd_marker", status: "before-1" },
  ];
  let { alice, threadId } = await ownThread();
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false, events: () => initialEvents },
  });
  const before = await openStream(h, alice, threadId, 0);
  const turnId = crypto.randomUUID();
  await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId,
    text: "Fix it",
  });
  // turn.started and both initial turn.event lines (seq 1 and 2) reached the browser.
  await until(() => before.events.length === 3);
  const lastSeq = before.events.at(-1)?.seq as number;
  before.ws.close();

  const [runner] = [...host.runners.values()];
  expect(runner?.running.has(turnId)).toBe(true);

  // Restart hd-server while the turn keeps running on the husk.
  alice = await restartWithSession(alice);
  await until(() => !host.agent.connected);
  expect((await turns(alice, threadId))[0]).toMatchObject({
    id: turnId,
    status: "running",
  });
  expect(runner?.running.has(turnId)).toBe(true);

  // Events produced while hd-server is down are buffered by the runner.
  runner?.pushEvent(turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "while-away-3",
  });
  runner?.pushEvent(turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "while-away-4",
  });

  // Host reconnects to the new server and registers again.
  await host.agent.connect(await hostSocket(h, host.token));
  const after = await openStream(h, alice, threadId, lastSeq);
  // Missed events 3 and 4 replay in order while the turn is still running.
  await until(() => after.events.length === 2);
  expect(runner?.resumes.at(-1)).toEqual({
    type: "turn.resume",
    turns: [{ turnId, afterSeq: 2 }],
  });
  expect((await turns(alice, threadId))[0]).toMatchObject({
    id: turnId,
    status: "running",
  });

  // Live event 5 and completion arrive after reconnect.
  runner?.pushEvent(turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "after-5",
  });
  runner?.finishTurns();
  await until(
    async () => (await turns(alice, threadId))[0]?.status === "completed",
  );
  await until(() => after.events.at(-1)?.event.type === "turn.ended");
  // Server must ack the outcome so the runner cleans up.
  await until(() => runner?.acks.includes(turnId) === true);
  expect(runner?.unackedTurnIds).toEqual([]);
  expect(runner?.bufferedEventCount(turnId)).toBe(0);
  after.ws.close();

  // The browser's stream, before and after the restart, has no gap and no
  // duplicate, and matches the stored event log byte for byte.
  const stream = [...before.events, ...after.events].map(({ seq, event }) => ({
    seq,
    event,
  }));
  const stored = (
    await alice.client.req("GET", `/api/threads/${threadId}/events?afterSeq=0`)
  ).body.events as StreamEvent[];
  expect(stream).toEqual(stored);
  const seqs = stream.map((e) => e.seq);
  expect(seqs).toEqual(seqs.map((_, i) => (seqs[0] as number) + i));
  expect(
    stream.map((e) =>
      e.event.type === "turn.event"
        ? [e.event.type, e.event.seq, markerOf(e.event) ?? "init"]
        : [e.event.type],
    ),
  ).toEqual([
    ["turn.started"],
    ["turn.event", 1, "init"],
    ["turn.event", 2, "before-1"],
    ["turn.event", 3, "while-away-3"],
    ["turn.event", 4, "while-away-4"],
    ["turn.event", 5, "after-5"],
    ["turn.ended"],
  ]);
  expect(runner?.starts.get(turnId)).toBe(1);
});

test("a turn that completes while hd-server is away replays its missed events and outcome with no gap", async () => {
  let { alice, threadId } = await ownThread();
  const host = await connectHost(h, "host-1", {
    runner: {
      autoComplete: false,
      events: () => [
        { type: "system", subtype: "init", session_id: "s-2", model: "claude" },
      ],
    },
  });
  const before = await openStream(h, alice, threadId, 0);
  const turnId = crypto.randomUUID();
  await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId,
    text: "Finish while away",
  });
  await until(() => before.events.length === 2);
  const lastSeq = before.events.at(-1)?.seq as number;
  before.ws.close();
  const [runner] = [...host.runners.values()];

  alice = await restartWithSession(alice);
  await until(() => !host.agent.connected);

  // Produce two more events and finish the turn while the server is down.
  runner?.pushEvent(turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "away-2",
  });
  runner?.pushEvent(turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "away-3",
  });
  runner?.finishTurns();
  expect(runner?.running.size).toBe(0);

  await host.agent.connect(await hostSocket(h, host.token));
  const after = await openStream(h, alice, threadId, lastSeq);
  await until(
    async () => (await turns(alice, threadId))[0]?.status === "completed",
  );
  await until(() => after.events.at(-1)?.event.type === "turn.ended");
  await until(() => runner?.acks.includes(turnId) === true);
  after.ws.close();

  const stream = [...before.events, ...after.events];
  expect(
    stream.map((e) =>
      e.event.type === "turn.event"
        ? `${e.event.type}:${e.event.seq}`
        : e.event.type,
    ),
  ).toEqual([
    "turn.started",
    "turn.event:1",
    "turn.event:2",
    "turn.event:3",
    "turn.ended",
  ]);
});

test("a turn fails with AGENT_EVENTS_CLOSED_REASON when no channel reopens within the detach timeout", async () => {
  let { alice, threadId } = await ownThread();
  const host = await connectHost(h, "host-1", {
    runner: {
      autoComplete: false,
      detachTimeoutMs: 120,
      events: () => [
        { type: "system", subtype: "init", session_id: "s-3", model: "claude" },
      ],
    },
  });
  const turnId = crypto.randomUUID();
  await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId,
    text: "Long outage",
  });
  await until(
    async () =>
      (
        await alice.client.req(
          "GET",
          `/api/threads/${threadId}/events?afterSeq=0`,
        )
      ).body.events.length === 2,
  );
  const [runner] = [...host.runners.values()];
  expect(runner?.running.has(turnId)).toBe(true);

  alice = await restartWithSession(alice);
  await until(() => !host.agent.connected);
  // Emit one event before the detach timer expires.
  runner?.pushEvent(turnId, {
    type: "system",
    subtype: "hd_marker",
    status: "before-timeout",
  });
  // Wait past detachTimeoutMs: the runner stops the turn and fails it.
  await until(() => runner?.running.size === 0, 2000);

  await host.agent.connect(await hostSocket(h, host.token));
  await until(async () => (await turns(alice, threadId))[0]?.endedAt !== null);
  expect((await turns(alice, threadId))[0]).toMatchObject({
    id: turnId,
    status: "failed",
    reason: AGENT_EVENTS_CLOSED_REASON,
  });
  await until(() => runner?.acks.includes(turnId) === true);

  // The pre-timeout event arrived before turn.ended.
  const stored = (
    await alice.client.req("GET", `/api/threads/${threadId}/events?afterSeq=0`)
  ).body.events as StreamEvent[];
  expect(
    stored.map((e) =>
      e.event.type === "turn.event"
        ? `${e.event.type}:${e.event.seq}`
        : e.event.type,
    ),
  ).toEqual(["turn.started", "turn.event:1", "turn.event:2", "turn.ended"]);
});

test("buffer overflow while away keeps newest events and outcome and surfaces a thread notice", async () => {
  let { alice, threadId } = await ownThread();
  const host = await connectHost(h, "host-1", {
    runner: {
      autoComplete: false,
      // Small cap: holds only the newest ~2 padded events.
      eventBufferMaxBytes: 600,
      events: () => [
        { type: "system", subtype: "init", session_id: "s-4", model: "claude" },
      ],
    },
  });
  const turnId = crypto.randomUUID();
  await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId,
    text: "Overflow",
  });
  await until(
    async () =>
      (
        await alice.client.req(
          "GET",
          `/api/threads/${threadId}/events?afterSeq=0`,
        )
      ).body.events.length === 2,
  );
  const [runner] = [...host.runners.values()];

  alice = await restartWithSession(alice);
  await until(() => !host.agent.connected);

  // Push 8 padded events while the server is away so older ones overflow the cap.
  const pad = "x".repeat(180);
  for (let i = 2; i <= 9; i++) {
    runner?.pushEvent(turnId, {
      type: "system",
      subtype: "hd_marker",
      status: `e-${i}`,
      pad,
    });
  }

  await host.agent.connect(await hostSocket(h, host.token));
  // Wait for the notice and newest kept event (seq 9) to be stored while still running.
  await until(async () => {
    const thread = (await alice.client.req("GET", `/api/threads/${threadId}`))
      .body.thread;
    return thread.notices.length === 1;
  });
  const threadAfterOverflow = (
    await alice.client.req("GET", `/api/threads/${threadId}`)
  ).body.thread;
  expect(threadAfterOverflow.notices).toHaveLength(1);
  expect(threadAfterOverflow.notices[0]).toMatchObject({
    kind: TURN_EVENTS_DROPPED_KIND,
  });
  expect(threadAfterOverflow.notices[0].message).toContain(
    "lost while the server was away",
  );

  // A second restart before completion must NOT duplicate the notice.
  alice = await restartWithSession(alice);
  await until(() => !host.agent.connected);
  await host.agent.connect(await hostSocket(h, host.token));
  runner?.finishTurns();
  await until(
    async () => (await turns(alice, threadId))[0]?.status === "completed",
  );
  await until(() => runner?.acks.includes(turnId) === true);

  const finalThread = (
    await alice.client.req("GET", `/api/threads/${threadId}`)
  ).body.thread;
  expect(finalThread.notices).toHaveLength(1);
  const stored = (
    await alice.client.req("GET", `/api/threads/${threadId}/events?afterSeq=0`)
  ).body.events as StreamEvent[];
  const turnEventSeqs = stored
    .filter((e) => e.event.type === "turn.event")
    .map((e) => e.event.seq as number);
  // Event 1 (before restart) and the newest event 9 (after overflow) are kept.
  expect(turnEventSeqs[0]).toBe(1);
  expect(turnEventSeqs.at(-1)).toBe(9);
  expect(turnEventSeqs.length).toBeLessThan(9);
  expect(stored.at(-1)?.event.type).toBe("turn.ended");
});

test("the server drops duplicate turn.started and turn.event messages and sends turn.ack for each stored outcome", async () => {
  let { alice, threadId } = await ownThread();
  let activeChannel: StreamChannel | undefined;
  const host = await connectHost(h, "host-1", {
    runner: {
      autoComplete: false,
      events: () => [
        { type: "system", subtype: "init", session_id: "s-5", model: "claude" },
      ],
    },
    host: {
      onStream: (open, channel) => {
        if (open.kind !== "agent-events") return channel.close("no");
        activeChannel = channel;
        host.runnerFor(open.huskId).attach(channel);
      },
    },
  });

  const firstId = crypto.randomUUID();
  await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId: firstId,
    text: "First",
  });
  await until(
    async () =>
      (
        await alice.client.req(
          "GET",
          `/api/threads/${threadId}/events?afterSeq=0`,
        )
      ).body.events.length === 2,
  );
  const [runner] = [...host.runners.values()];

  // Inject duplicate turn.started and duplicate turn.event(seq=1), then new seq=2.
  activeChannel?.write(
    encodeLine({
      type: "turn.started",
      turnId: firstId,
      threadId,
      senderUserId: alice.id,
    }),
  );
  activeChannel?.write(
    encodeLine({
      type: "turn.event",
      turnId: firstId,
      seq: 1,
      event: { type: "system", subtype: "hd_marker", status: "dup-1" },
    }),
  );
  runner?.pushEvent(firstId, {
    type: "system",
    subtype: "hd_marker",
    status: "real-2",
  });
  runner?.finishTurns();
  await until(
    async () => (await turns(alice, threadId))[0]?.status === "completed",
  );
  await until(() => runner?.acks.includes(firstId) === true);

  // Second turn also gets acked after storing its outcome.
  const secondId = crypto.randomUUID();
  await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId: secondId,
    text: "Second",
  });
  await until(() => runner?.running.has(secondId) === true);
  runner?.finishTurns();
  await until(
    async () => (await turns(alice, threadId))[1]?.status === "completed",
  );
  await until(() => runner?.acks.includes(secondId) === true);

  // Every stored outcome was acked, so no unacked outcomes leak across a restart.
  expect(runner?.acks).toEqual([firstId, secondId]);
  expect(runner?.unackedTurnIds).toEqual([]);

  // After a restart, opening a new channel receives zero resent outcomes.
  alice = await restartWithSession(alice);
  await until(() => !host.agent.connected);
  await host.agent.connect(await hostSocket(h, host.token));
  expect(runner?.unackedTurnIds).toEqual([]);

  // Verify the first turn has zero duplicates in the stored event log.
  const stored = (
    await alice.client.req("GET", `/api/threads/${threadId}/events?afterSeq=0`)
  ).body.events as StreamEvent[];
  const firstEvents = stored.filter((e) => e.event.turnId === firstId);
  expect(
    firstEvents.map((e) =>
      e.event.type === "turn.event"
        ? `${e.event.type}:${e.event.seq}`
        : e.event.type,
    ),
  ).toEqual(["turn.started", "turn.event:1", "turn.event:2", "turn.ended"]);
});

test("a turn.event sequence jump without turn.dropped records a lost-events notice", async () => {
  const { alice, threadId } = await ownThread();
  let activeChannel: StreamChannel | undefined;
  const host = await connectHost(h, "host-1", {
    runner: {
      autoComplete: false,
      events: () => [
        { type: "system", subtype: "init", session_id: "s-6", model: "claude" },
      ],
    },
    host: {
      onStream: (open, channel) => {
        if (open.kind !== "agent-events") return channel.close("no");
        activeChannel = channel;
        host.runnerFor(open.huskId).attach(channel);
      },
    },
  });

  const turnId = crypto.randomUUID();
  await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId,
    text: "Jump",
  });
  await until(
    async () =>
      (
        await alice.client.req(
          "GET",
          `/api/threads/${threadId}/events?afterSeq=0`,
        )
      ).body.events.length === 2,
  );
  const [runner] = [...host.runners.values()];

  // Send seq=4 directly with no prior turn.dropped (events 2 and 3 missing), then seq=5.
  activeChannel?.write(
    encodeLine({
      type: "turn.event",
      turnId,
      seq: 4,
      event: { type: "system", subtype: "hd_marker", status: "after-jump" },
    }),
  );
  activeChannel?.write(
    encodeLine({
      type: "turn.event",
      turnId,
      seq: 5,
      event: {
        type: "system",
        subtype: "hd_marker",
        status: "next-after-jump",
      },
    }),
  );
  await until(
    async () =>
      (
        await alice.client.req(
          "GET",
          `/api/threads/${threadId}/events?afterSeq=0`,
        )
      ).body.events.length === 4,
  );

  const threadAfterJump = (
    await alice.client.req("GET", `/api/threads/${threadId}`)
  ).body.thread;
  expect(threadAfterJump.notices).toHaveLength(1);
  expect(threadAfterJump.notices[0]).toMatchObject({
    kind: TURN_EVENTS_DROPPED_KIND,
    message:
      "2 turn events were lost while the server was away because the husk's event buffer reached its size limit.",
  });

  runner?.finishTurns();
  await until(
    async () => (await turns(alice, threadId))[0]?.status === "completed",
  );
  await until(() => runner?.acks.includes(turnId) === true);

  const stored = (
    await alice.client.req("GET", `/api/threads/${threadId}/events?afterSeq=0`)
  ).body.events as StreamEvent[];
  expect(
    stored.filter((e) => e.event.type === "turn.event").map((e) => e.event.seq),
  ).toEqual([1, 4, 5]);
});

const turns = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}/turns`)).body.turns;
