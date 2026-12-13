import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  AGENT_EVENTS_CLOSED_REASON,
  type ClaudeCodeEvent,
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

// An hd-server restart while a turn runs (#68). The host connection drops,
// so the agent runner fails the turn with AGENT_EVENTS_CLOSED_REASON and
// keeps the outcome until the control plane acks it. The new server must
// catch up the turn from the database when the host registers again. A turn
// that continues through a restart needs a protocol change (#68 follow-up).

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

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

type StreamEvent = { seq: number; event: { type: string; turnId: string } };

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

test("a turn that runs during a server restart ends failed once, and the thread goes on", async () => {
  const events: ClaudeCodeEvent[] = [
    { type: "system", subtype: "init", session_id: "s-1", model: "claude" },
    { type: "system", subtype: "status" },
  ];
  let { alice, threadId } = await ownThread();
  const host = await connectHost(h, "host-1", {
    runner: { autoComplete: false, events: () => events },
  });
  const before = await openStream(h, alice, threadId, 0);
  const turnId = crypto.randomUUID();
  await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId,
    text: "Fix it",
  });
  // The turn runs: turn.started and both turn.event lines reached the browser.
  await until(() => before.events.length === 3);

  // The restart. The browser keeps the last seq it saw, as the web UI does.
  const lastSeq = before.events.at(-1)?.seq as number;
  before.ws.close();
  const old = h;
  h = await old.restart();
  // The browser keeps its session cookie and CSRF token.
  const client = new Client(h);
  for (const [name, value] of alice.client.cookies) {
    client.cookies.set(name, value);
  }
  client.csrf = alice.client.csrf;
  alice = { ...alice, client };
  await until(() => !host.agent.connected);
  expect((await turns(alice, threadId))[0]).toMatchObject({
    id: turnId,
    status: "running",
  });

  // The host agent connects to the new server and registers again.
  await host.agent.connect(await hostSocket(h, host.token));
  const after = await openStream(h, alice, threadId, lastSeq);
  await until(async () => (await turns(alice, threadId))[0]?.endedAt !== null);
  expect((await turns(alice, threadId))[0]).toMatchObject({
    id: turnId,
    status: "failed",
    reason: AGENT_EVENTS_CLOSED_REASON,
  });

  // No stuck turn: the sender's next turn runs and ends on the same husk.
  // Its channel is the one that carried both copies of the first turn's
  // turn.ended (the replay on attach and the answer to the resent
  // turn.start), so every copy was handled before this turn ends.
  const nextId = crypto.randomUUID();
  await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId: nextId,
    text: "Again",
  });
  const [runner] = [...host.runners.values()];
  await until(() => runner?.running.has(nextId) === true);
  runner?.finishTurns();
  await until(
    async () => (await turns(alice, threadId))[1]?.status === "completed",
  );
  await until(() => after.events.some((e) => e.event.turnId === nextId));
  await until(() => after.events.at(-1)?.event.type === "turn.ended");
  after.ws.close();

  // The browser's stream, before and after the restart, has no gap and no
  // duplicate, and the stored log is the same.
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
  expect(stream.map((e) => [e.event.turnId === turnId, e.event.type])).toEqual([
    [true, "turn.started"],
    [true, "turn.event"],
    [true, "turn.event"],
    [true, "turn.ended"],
    [false, "turn.started"],
    [false, "turn.event"],
    [false, "turn.event"],
    [false, "turn.ended"],
  ]);
});

const turns = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}/turns`)).body.turns;
