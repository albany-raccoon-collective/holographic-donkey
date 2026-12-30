import { afterEach, beforeEach, expect, test } from "bun:test";
import { type Thread, ThreadSchema } from "@holographic-donkey/protocol";
import {
  type ActiveUser,
  activeUser,
  addHost,
  Client,
  connectHost,
  type Harness,
  hostSocket,
  reauth,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";

// The host status of the husk view (#761, option 2): `hostOnline` and
// `hostOfflineSince`, from the same away record as the host-away deadline
// (#763). The HTTP thread API, the MCP tool get_thread, and the thread
// stream give it, and the view never names the host.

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

/** A thread whose husk runs on host-1, after one completed turn. */
async function huskOnHost() {
  const { alice, threadId } = await ownThread();
  const host = await connectHost(h, "host-1");
  const turnId = crypto.randomUUID();
  const sent = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text: "Fix it" },
  );
  expect(sent.status).toBe(202);
  await until(async () => {
    const [row] = await h.db.query("SELECT status FROM turns WHERE id = $1", [
      turnId,
    ]);
    return row?.status === "completed";
  });
  return { alice, threadId, host };
}

/** The husk view of `GET /api/threads/:id`, checked with the contract. */
async function viewed(alice: ActiveUser, threadId: string) {
  const reply = await alice.client.req("GET", `/api/threads/${threadId}`);
  expect(reply.status).toBe(200);
  return ThreadSchema.parse(reply.body.thread).husk;
}

/** The husk view of the MCP tool get_thread, checked with the contract. */
async function mcpViewed(alice: ActiveUser, threadId: string) {
  await reauth(h, alice);
  const made = await alice.client.req("POST", "/api/me/mcp-tokens", {
    name: "t",
    scope: "read",
  });
  expect(made.status).toBe(201);
  const res = await fetch(`${h.base}/mcp`, {
    method: "POST",
    headers: {
      host: new URL(WEB_ORIGIN).host,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      authorization: `Bearer ${made.body.value}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_thread", arguments: { threadId } },
    }),
  });
  const text = await res.text();
  const json = JSON.parse(
    text.startsWith("{") ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? ""),
  );
  expect(json.result.isError).toBeFalsy();
  return ThreadSchema.parse(json.result.structuredContent.thread).husk;
}

const away = async (host: { agent: { disconnect(): void } }) => {
  host.agent.disconnect();
  await until(() => !h.app.services.hub.isConnected("host-1"));
};

/** The husk views of the `thread` frames that the thread's stream sends. */
function watch(threadId: string, userId: string) {
  const frames: NonNullable<Thread["husk"]>[] = [];
  const unsubscribe = h.app.services.events.subscribe(threadId, {
    userId,
    member: true,
    sessionId: "session-1",
    send: (message) => {
      if (message.type === "thread" && message.thread.husk) {
        frames.push(message.thread.husk);
      }
    },
    close: () => {},
  });
  return { frames, unsubscribe };
}

const ONLINE = { hostOnline: true, hostOfflineSince: null };

test("a husk on a connected host shows the host online, in the HTTP API and in get_thread, with no host name", async () => {
  const { alice, threadId } = await huskOnHost();
  const husk = await viewed(alice, threadId);
  expect(husk).toMatchObject(ONLINE);
  // The view has only the contract's keys: no host ID, name, or address.
  expect(Object.keys(husk ?? {}).sort()).toEqual([
    "deletesAt",
    "hostOfflineSince",
    "hostOnline",
    "kind",
    "lastUsedAt",
    "restored",
    "state",
    "stopsAt",
  ]);
  expect(JSON.stringify(husk)).not.toContain("host-1");
  expect(await mcpViewed(alice, threadId)).toMatchObject(ONLINE);
});

test("a husk on a host that disconnected shows the host offline since the disconnect, and a reconnect clears the time", async () => {
  const { alice, threadId, host } = await huskOnHost();
  h.advance(60_000);
  const gone = new Date(h.clock.t).toISOString();
  await away(host);
  // The time stays the disconnect, also later and also past the deadline.
  h.advance(10 * 60_000);
  await h.app.services.turns.sweepAwayHosts();
  const offline = { hostOnline: false, hostOfflineSince: gone };
  expect(await viewed(alice, threadId)).toMatchObject(offline);
  expect(await mcpViewed(alice, threadId)).toMatchObject(offline);

  await host.connect();
  await until(() => h.app.services.hub.isConnected("host-1"));
  expect(await viewed(alice, threadId)).toMatchObject(ONLINE);
  expect(await mcpViewed(alice, threadId)).toMatchObject(ONLINE);

  // A second disconnect gets its own time, not the time of the first.
  h.advance(60_000);
  const again = new Date(h.clock.t).toISOString();
  await away(host);
  expect(await viewed(alice, threadId)).toMatchObject({
    hostOnline: false,
    hostOfflineSince: again,
  });
});

test("after a server restart, a host that is away is offline since the start, the time the deadline counts from", async () => {
  const { alice: before, threadId, host } = await huskOnHost();
  h.advance(60_000);
  const started = new Date(h.clock.t).toISOString();
  h = await h.restart();
  await until(() => !host.agent.connected);
  // The same session, on the new server.
  const client = new Client(h);
  for (const [name, value] of before.client.cookies) {
    client.cookies.set(name, value);
  }
  client.csrf = before.client.csrf;
  const alice = { ...before, client };
  // The start of the deadlines is idempotent: this waits for it.
  await h.app.services.turns.startAwayDeadlines();
  h.advance(60_000);
  // A second start keeps the time, as the deadline does.
  await h.app.services.turns.startAwayDeadlines();
  const offline = { hostOnline: false, hostOfflineSince: started };
  expect(await viewed(alice, threadId)).toMatchObject(offline);
  expect(await mcpViewed(alice, threadId)).toMatchObject(offline);

  await host.agent.connect(await hostSocket(h, host.token));
  await until(() => h.app.services.hub.isConnected("host-1"));
  expect(await viewed(alice, threadId)).toMatchObject(ONLINE);
});

test("the thread stream sends a new view at a disconnect and at a register of the husk's host", async () => {
  const { alice, threadId, host } = await huskOnHost();
  await h.app.services.turns.idle();
  const stream = watch(threadId, alice.id);
  try {
    h.advance(60_000);
    const gone = new Date(h.clock.t).toISOString();
    await away(host);
    await until(() =>
      stream.frames.some((husk) => husk.hostOfflineSince === gone),
    );
    expect(stream.frames.at(-1)).toMatchObject({
      hostOnline: false,
      hostOfflineSince: gone,
    });

    const before = stream.frames.length;
    await host.connect();
    await until(() =>
      stream.frames.slice(before).some((husk) => husk.hostOnline),
    );
    expect(stream.frames.at(-1)).toMatchObject(ONLINE);
  } finally {
    stream.unsubscribe();
  }
});

test("a host with no away record, such as before the deadlines start, is offline with no time", async () => {
  const { alice, threadId } = await huskOnHost();
  // The husk moves to a host that never connected to this server, and that
  // had no live husk at its start.
  await addHost(h, "host-2");
  await h.db.query("UPDATE husks SET host_id = 'host-2'");
  expect(await viewed(alice, threadId)).toMatchObject({
    hostOnline: false,
    hostOfflineSince: null,
  });
});

test("a subthread shows the host status of its owner's husk, and its stream gets the change", async () => {
  const { alice, threadId, host } = await huskOnHost();
  const project = await h.db.query<{ project_id: string }>(
    "SELECT project_id FROM threads WHERE id = $1",
    [threadId],
  );
  const made = await alice.client.req("POST", "/api/threads", {
    projectId: project[0]?.project_id,
    title: "A subthread",
  });
  expect(made.status).toBe(201);
  const subId = made.body.thread.id as string;
  // The subthread runs in the husk of the thread (#613).
  await h.db.query(
    "UPDATE threads SET husk_thread_id = $1, parent_thread_id = $1, depth = 1 WHERE id = $2",
    [threadId, subId],
  );
  expect(await viewed(alice, subId)).toMatchObject(ONLINE);
  await h.app.services.turns.idle();
  const stream = watch(subId, alice.id);
  const gone = new Date(h.clock.t).toISOString();
  try {
    await away(host);
    await until(() =>
      stream.frames.some((husk) => husk.hostOfflineSince === gone),
    );
  } finally {
    stream.unsubscribe();
  }
  expect(await viewed(alice, subId)).toMatchObject({
    hostOnline: false,
    hostOfflineSince: gone,
  });
});
