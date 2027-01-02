import { afterEach, expect, test } from "bun:test";
import {
  FakeAgentRunner,
  FakeHostAgent,
  type Frame,
  type HuskMcpResult,
  type IntegrationName,
  type JsonRpcCall,
  type Transport,
  type TurnStart,
} from "@holographic-donkey/protocol";
import { type IntegrationsConfig, loadConfig } from "./config.ts";
import {
  INTEGRATION_NOT_AVAILABLE,
  INTEGRATION_NOT_AVAILABLE_CODE,
  NOT_CONNECTED_CODE,
  NOTION_READ_TOOLS,
  REFRESH_MARGIN_MS,
  SIGN_IN_LIFE_MS,
  UPSTREAM_FAILED_CODE,
} from "./integrations.ts";
import { FAKE_TOOLS, FakeNotion } from "./test/fake-notion.ts";
import {
  type ActiveUser,
  activeUser,
  addHost,
  Client,
  type Harness,
  hostSocket,
  reauth,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";

// The integration gateway (#495): Notion connect, grants, refresh, the
// read-only filter, and the husk calls, with a fake Notion.

let h: Harness;
let notion: FakeNotion;
afterEach(async () => {
  await h?.close();
  notion?.stop();
});

const REPO = "scratch-org/scratch-repo";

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

/** Each frame that the control plane sent to the host agent, as text. */
let hostFrames: string[] = [];

/** A fake host agent over a real WebSocket that keeps each frame it gets. */
async function connectRecordingHost() {
  const token = await addHost(h, "host-1");
  const socket = await hostSocket(h, token);
  const runners = new Map<string, FakeAgentRunner>();
  const starts: TurnStart[] = [];
  const agent = new FakeHostAgent({
    hostId: "host-1",
    onStream: (open, channel) => {
      if (open.kind !== "agent-events") return channel.close("not supported");
      let runner = runners.get(open.huskId);
      if (!runner) {
        runner = new FakeAgentRunner({
          autoComplete: false,
          events: (start) => {
            starts.push(start);
            return [];
          },
        });
        runners.set(open.huskId, runner);
      }
      runner.attach(channel);
    },
  });
  const wrapped: Transport = {
    get closed() {
      return (socket as { closed?: boolean }).closed === true;
    },
    send: (frame: Frame) => socket.send(frame),
    close: () => socket.close(),
  };
  socket.onFrame = (frame) => {
    hostFrames.push(
      typeof frame === "string" ? frame : Buffer.from(frame).toString("latin1"),
    );
    wrapped.onFrame?.(frame);
  };
  socket.onClose = () => wrapped.onClose?.();
  await agent.connect(wrapped);
  return { agent, runners, starts };
}

const turnRow = (turnId: string) =>
  h.db
    .query<{ status: string; husk_id: string | null }>(
      "SELECT status, husk_id FROM turns WHERE id = $1",
      [turnId],
    )
    .then((rows) => rows[0]);

/**
 * alice owns project P with thread S, shared with bob. Notion is on for
 * the server, and on for P in read-only mode unless `write` is set.
 */
async function fixture(
  options: {
    write?: boolean;
    project?: boolean;
    server?: boolean;
    /** The server's integrations, in place of Notion at the fake. */
    integrations?: (notionUrl: string) => IntegrationsConfig;
    /** The project's integrations, in place of `notion` only. */
    projectIntegrations?: IntegrationName[];
    agentLimits?: Parameters<typeof startServer>[0] extends infer O
      ? O extends { agentLimits?: infer L }
        ? L
        : never
      : never;
  } = {},
) {
  hostFrames = [];
  notion = new FakeNotion().start();
  h = await startServer({
    integrations: options.integrations
      ? options.integrations(notion.mcpUrl)
      : options.server === false
        ? {}
        : { notion: { mcpUrl: notion.mcpUrl } },
    agentLimits: options.agentLimits,
  });
  // The gateway's requests go to the fake through the app's own fetch.
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  for (const user of [alice, bob]) {
    await user.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: `sk-ant-api03-test-token-not-real-${user.id.slice(0, 4)}`,
    });
  }
  const p = await connectGithub(alice, "alice-gh", REPO);
  if (options.project !== false) {
    const put = await alice.client.req(
      "PUT",
      `/api/projects/${p}/integrations`,
      {
        integrations: (options.projectIntegrations ?? ["notion"]).map(
          (name) => ({ name, write: options.write === true }),
        ),
      },
    );
    expect(put.status).toBe(200);
  }
  const made = await alice.client.req("POST", "/api/threads", {
    projectId: p,
    title: "Shared",
  });
  expect(made.status).toBe(201);
  const s = made.body.thread.id as string;
  const added = await alice.client.req("POST", `/api/threads/${s}/members`, {
    username: "bob",
  });
  expect(added.status).toBeLessThan(300);
  const host = await connectRecordingHost();

  let nextId = 1;
  const rpc = (
    huskId: string,
    turnId: string,
    method: string,
    params?: Record<string, unknown>,
    server: "notion" | "amp" | "discord" | "hd" = "notion",
  ) =>
    host.agent.callMcp(
      huskId,
      turnId,
      {
        jsonrpc: "2.0",
        id: nextId++,
        method,
        ...(params && { params }),
      } as JsonRpcCall,
      "husk",
      server,
    );
  const toolCall = (huskId: string, turnId: string, name: string) =>
    rpc(huskId, turnId, "tools/call", { name, arguments: { query: "q" } });
  return { alice, bob, p, s, host, rpc, toolCall };
}

/** Connects Notion for `user`, through the fake's sign-in. */
async function connectNotion(user: ActiveUser, label: string) {
  const connect = await user.client.req(
    "POST",
    "/api/me/integrations/notion/connect",
    {},
  );
  expect(connect.status).toBe(200);
  const back = notion.approve(connect.body.url, label);
  const callback = await user.client.req(
    "GET",
    `/api/integrations/notion/callback?${back}`,
  );
  expect(callback.status).toBe(303);
  return { url: connect.body.url as string, back, callback };
}

/** Sends a message as `user` and waits until its turn runs in a husk. */
async function runningTurn(user: ActiveUser, threadId: string) {
  const turnId = crypto.randomUUID();
  const sent = await user.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text: "Go" },
  );
  expect(sent.status).toBeLessThan(300);
  await until(async () => (await turnRow(turnId))?.status === "running");
  return { turnId, huskId: (await turnRow(turnId))?.husk_id as string };
}

async function finish(
  host: Awaited<ReturnType<typeof connectRecordingHost>>,
  huskId: string,
  turnId: string,
) {
  await until(() => host.runners.get(huskId)?.running.has(turnId) === true);
  host.runners.get(huskId)?.finishTurns();
  await until(async () => {
    const status = (await turnRow(turnId))?.status;
    return status !== "running" && status !== "queued";
  });
}

// biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC answer
const answerOf = (response: HuskMcpResult["response"]): any => {
  if (!response.ok || !("answer" in response)) {
    throw new Error(`no answer: ${JSON.stringify(response)}`);
  }
  return response.answer;
};

const toolText = (response: HuskMcpResult["response"]) =>
  answerOf(response).result.content[0].text as string;

const grantRow = (userId: string) =>
  h.db
    .query<Record<string, unknown>>(
      "SELECT * FROM integration_grants WHERE user_id = $1",
      [userId],
    )
    .then((rows) => rows[0]);

const callAudits = () =>
  h.db.query<{ actor_user_id: string; details: Record<string, unknown> }>(
    "SELECT actor_user_id, details FROM audit_log WHERE action = 'integration.call' ORDER BY id",
  );

/** Moves the clock past the access token's life, less the refresh margin. */
const expireAccess = () => h.advance(3600_000 - REFRESH_MARGIN_MS + 1000);

test("a call in a turn of alice uses alice's grant, and a call in a turn of bob on the same thread uses bob's grant", async () => {
  const { alice, bob, s, host, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  await connectNotion(bob, "bob");

  const a = await runningTurn(alice, s);
  expect(toolText(await toolCall(a.huskId, a.turnId, "notion-search"))).toBe(
    "ran notion-search for alice",
  );
  expect(notion.mcpCalls.at(-1)?.authorization).toBe(
    `Bearer ${notion.access("alice")}`,
  );
  await finish(host, a.huskId, a.turnId);

  const b = await runningTurn(bob, s);
  expect(b.huskId).toBe(a.huskId);
  expect(toolText(await toolCall(b.huskId, b.turnId, "notion-search"))).toBe(
    "ran notion-search for bob",
  );
  expect(notion.mcpCalls.at(-1)?.authorization).toBe(
    `Bearer ${notion.access("bob")}`,
  );
  expect(notion.mcpCalls.length).toBe(2);
});

test("a sender with no grant gets not connected, and the gateway never uses another user's grant", async () => {
  const { alice, bob, s, host, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  await finish(host, a.huskId, a.turnId);

  const b = await runningTurn(bob, s);
  const answer = answerOf(await toolCall(b.huskId, b.turnId, "notion-search"));
  expect(answer.error.code).toBe(NOT_CONNECTED_CODE);
  expect(answer.error.message).toContain("has not connected notion");
  // Nothing reached Notion: no fallback to alice's grant.
  expect(notion.mcpCalls).toEqual([]);
  expect((await callAudits()).map((r) => r.details.status)).toEqual([
    "not-connected",
  ]);
});

test("a call with no running turn gets no-active-turn, and nothing reaches Notion", async () => {
  const { alice, s, host, rpc, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  await finish(host, a.huskId, a.turnId);
  const noTurn: HuskMcpResult["response"] = {
    ok: false,
    error: {
      code: "no-active-turn",
      message: "No turn is running in this husk.",
    },
  };
  expect(await toolCall(a.huskId, a.turnId, "notion-search")).toEqual(noTurn);
  expect(await rpc(a.huskId, a.turnId, "initialize", {})).toEqual(noTurn);
  expect(await rpc(a.huskId, "no-such-turn", "tools/list")).toEqual(noTurn);
  expect(notion.requests.filter((r) => r.path === "/mcp")).toEqual([]);
});

test("in read-only mode, tools/list shows only the read list and tools/call refuses each other tool", async () => {
  const { alice, s, rpc, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  const listed = answerOf(await rpc(a.huskId, a.turnId, "tools/list"));
  expect(listed.result.tools.map((t: { name: string }) => t.name)).toEqual(
    FAKE_TOOLS.filter((name) => NOTION_READ_TOOLS.includes(name)),
  );
  expect(listed.result.tools.length).toBe(2);

  for (const name of ["notion-create-pages", "notion-new-write-tool", "x"]) {
    const refused = answerOf(await toolCall(a.huskId, a.turnId, name));
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain("read-only mode");
  }
  // A method that is not on the read-only list.
  const other = answerOf(
    await rpc(a.huskId, a.turnId, "sampling/createMessage"),
  );
  expect(other.error.code).toBe(-32601);
  // Only tools/list reached Notion; the refused calls did not.
  expect(notion.mcpCalls.map((r) => r.fields.method)).toEqual(["tools/list"]);
  expect(toolText(await toolCall(a.huskId, a.turnId, "notion-fetch"))).toBe(
    "ran notion-fetch for alice",
  );
  expect((await callAudits()).map((r) => r.details.status)).toEqual([
    "refused",
    "refused",
    "refused",
    "ok",
  ]);
});

test("with writes on, tools/list shows every tool and tools/call runs a write tool", async () => {
  const { alice, s, rpc, toolCall } = await fixture({ write: true });
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  const listed = answerOf(await rpc(a.huskId, a.turnId, "tools/list"));
  expect(listed.result.tools.map((t: { name: string }) => t.name)).toEqual(
    FAKE_TOOLS,
  );
  expect(
    toolText(await toolCall(a.huskId, a.turnId, "notion-create-pages")),
  ).toBe("ran notion-create-pages for alice");
});

test("two calls at the same time with an expired access token send one refresh to Notion", async () => {
  const { alice, s, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  const first = notion.access("alice");
  expireAccess();
  notion.refreshDelayMs = 200;
  const [one, two] = await Promise.all([
    toolCall(a.huskId, a.turnId, "notion-search"),
    toolCall(a.huskId, a.turnId, "notion-fetch"),
  ]);
  expect(toolText(one)).toBe("ran notion-search for alice");
  expect(toolText(two)).toBe("ran notion-fetch for alice");
  expect(notion.refreshes).toBe(1);
  expect(notion.ended("alice")).toBe(false);
  const fresh = notion.access("alice");
  expect(fresh).not.toBe(first);
  expect(notion.mcpCalls.map((r) => r.authorization)).toEqual([
    `Bearer ${fresh}`,
    `Bearer ${fresh}`,
  ]);
});

test("a refresh stores the rotated refresh token, so the next refresh works", async () => {
  const { alice, s, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  for (const round of [1, 2, 3]) {
    expireAccess();
    expect(toolText(await toolCall(a.huskId, a.turnId, "notion-search"))).toBe(
      "ran notion-search for alice",
    );
    expect(notion.refreshes).toBe(round);
  }
  // A reuse of an old refresh token would have ended the grant.
  expect(notion.ended("alice")).toBe(false);
  expect((await grantRow(alice.id))?.state).toBe("connected");
});

test("invalid_grant ends the grant: the tokens go, the state is needs-sign-in, and no refresh is tried again", async () => {
  const { alice, s, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  expireAccess();
  notion.failRefresh = true;
  const answer = answerOf(await toolCall(a.huskId, a.turnId, "notion-search"));
  expect(answer.error.code).toBe(NOT_CONNECTED_CODE);
  expect(answer.error.message).toContain("sign in to notion again");
  expect(notion.refreshes).toBe(1);
  const row = await grantRow(alice.id);
  expect(row?.state).toBe("needs-sign-in");
  expect(row?.access_sealed).toBeNull();
  expect(row?.refresh_sealed).toBeNull();
  // The next calls send no refresh and no MCP request.
  for (const _ of [1, 2]) {
    expect(
      answerOf(await toolCall(a.huskId, a.turnId, "notion-search")).error.code,
    ).toBe(NOT_CONNECTED_CODE);
  }
  expect(notion.refreshes).toBe(1);
  expect(notion.mcpCalls).toEqual([]);
  const list = await alice.client.req("GET", "/api/integrations");
  expect(list.body.integrations[0].state).toBe("needs-sign-in");
  // A new sign-in connects again.
  await reauth(h, alice);
  await connectNotion(alice, "alice");
  expect(toolText(await toolCall(a.huskId, a.turnId, "notion-search"))).toBe(
    "ran notion-search for alice",
  );
});

test("a 401 from Notion refreshes one time and sends the call again", async () => {
  const { alice, s, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  notion.refused.add(notion.access("alice"));
  expect(toolText(await toolCall(a.huskId, a.turnId, "notion-search"))).toBe(
    "ran notion-search for alice",
  );
  expect(notion.refreshes).toBe(1);
  expect(notion.mcpCalls.length).toBe(2);
});

test("no grant or client value reaches the host agent, a log, a turn event, an audit row, Redis, or an API answer, and the grant is sealed at rest", async () => {
  const { alice, bob, s, host, rpc, toolCall } = await fixture();
  const signIn = await connectNotion(alice, "alice");
  notion.sse = true;
  const a = await runningTurn(alice, s);
  expect(
    answerOf(await rpc(a.huskId, a.turnId, "initialize", {})).result,
  ).toMatchObject({ protocolVersion: "2025-11-25" });
  await rpc(a.huskId, a.turnId, "tools/list");
  expect(toolText(await toolCall(a.huskId, a.turnId, "notion-search"))).toBe(
    "ran notion-search for alice",
  );
  // The MCP session of initialize goes with the next calls.
  expect(notion.mcpCalls.at(-1)?.sessionId).toMatch(/^session-alice-/);
  expireAccess();
  await toolCall(a.huskId, a.turnId, "notion-fetch");
  expect(notion.refreshes).toBe(1);
  await toolCall(a.huskId, a.turnId, "notion-create-pages");
  await finish(host, a.huskId, a.turnId);
  // bob is not connected, and an error path runs too.
  const b = await runningTurn(bob, s);
  await toolCall(b.huskId, b.turnId, "notion-search");
  await alice.client.req("GET", "/api/integrations");

  const values = [
    ...notion.values,
    notion.registrations.length > 0 ? "client-1-test-token-not-real" : "",
    signIn.back.get("code") as string,
  ].filter(Boolean);
  expect(values.length).toBeGreaterThan(4);
  const events = JSON.stringify(await h.db.query("SELECT * FROM turn_events"));
  const audit = JSON.stringify(await h.db.query("SELECT * FROM audit_log"));
  const grants = JSON.stringify(
    await h.db.query(
      "SELECT * FROM integration_grants UNION ALL SELECT * FROM integration_grants",
    ),
  );
  const clients = JSON.stringify(
    await h.db.query("SELECT * FROM integration_clients"),
  );
  const apiAnswer = JSON.stringify(
    (await alice.client.req("GET", "/api/integrations")).body,
  );
  const places = {
    hostFrames: hostFrames.join("\n"),
    logs: h.lines.join("\n"),
    events,
    audit,
    kv: h.kvWrites.join("\n"),
    grants,
    clients,
    apiAnswer,
  };
  expect(hostFrames.length).toBeGreaterThan(5);
  expect(h.lines.length).toBeGreaterThan(5);
  for (const value of values) {
    for (const [place, text] of Object.entries(places)) {
      expect({ place, found: text.includes(value) }).toEqual({
        place,
        found: false,
      });
    }
  }
  // The rows hold sealed values.
  expect(grants).toContain('"access_sealed":"v1.');
  expect(clients).toContain('"client_sealed":"v1.');
});

test("an upstream answer that holds the grant's access token is dropped", async () => {
  const { alice, s, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  notion.echoToken = true;
  const response = await toolCall(a.huskId, a.turnId, "notion-search");
  expect(JSON.stringify(response)).not.toContain(notion.access("alice"));
  expect(answerOf(response).error.message).toContain("dropped");
  expect(hostFrames.join("\n")).not.toContain(notion.access("alice"));
});

test("an upstream answer that holds the grant's refresh token, or the new access token after a 401 retry, is dropped", async () => {
  const { alice, s, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  const dropped = (response: HuskMcpResult["response"]) => {
    expect(answerOf(response).error.code).toBe(UPSTREAM_FAILED_CODE);
    expect(answerOf(response).error.message).toContain("dropped");
    for (const value of notion.values) {
      expect(JSON.stringify(response)).not.toContain(value);
    }
  };
  notion.echoRefresh = true;
  dropped(await toolCall(a.huskId, a.turnId, "notion-search"));
  notion.echoRefresh = false;
  // A 401 on the current token: the gateway refreshes, sends the call
  // again, and that answer echoes the new access token.
  notion.refused.add(notion.access("alice"));
  notion.echoToken = true;
  dropped(await toolCall(a.huskId, a.turnId, "notion-search"));
  expect(notion.refreshes).toBe(1);
  expect(notion.mcpCalls.length).toBe(3);
  for (const value of notion.values) {
    expect(hostFrames.join("\n")).not.toContain(value);
  }
});

test("after a 401 retry, an upstream answer that holds the new refresh token is dropped", async () => {
  const { alice, s, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  // A 401 on the current token: the gateway refreshes, which rotates the
  // refresh token, and sends the call again. That answer echoes the NEW
  // refresh token.
  const old = new Set(notion.values);
  notion.refused.add(notion.access("alice"));
  notion.echoRefresh = true;
  const response = await toolCall(a.huskId, a.turnId, "notion-search");
  expect(notion.refreshes).toBe(1);
  expect(notion.mcpCalls.length).toBe(2);
  const fresh = notion.values.filter((value) => !old.has(value));
  expect(fresh.some((value) => value.startsWith("notion-refresh-"))).toBe(true);
  expect(answerOf(response).error.code).toBe(UPSTREAM_FAILED_CODE);
  expect(answerOf(response).error.message).toContain("dropped");
  for (const value of notion.values) {
    expect(JSON.stringify(response)).not.toContain(value);
    expect(hostFrames.join("\n")).not.toContain(value);
  }
});

test("the MCP session of one sender's turn never goes with another sender's call", async () => {
  const { alice, bob, s, host, rpc, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  await connectNotion(bob, "bob");
  const a = await runningTurn(alice, s);
  await rpc(a.huskId, a.turnId, "initialize", {});
  expect(toolText(await toolCall(a.huskId, a.turnId, "notion-search"))).toBe(
    "ran notion-search for alice",
  );
  const aliceSession = notion.mcpCalls.at(-1)?.sessionId;
  expect(aliceSession).toMatch(/^session-alice-/);
  await finish(host, a.huskId, a.turnId);
  // bob's turn on the same thread calls before its own initialize.
  const b = await runningTurn(bob, s);
  expect(toolText(await toolCall(b.huskId, b.turnId, "notion-search"))).toBe(
    "ran notion-search for bob",
  );
  expect(notion.mcpCalls.at(-1)?.sessionId).toBeNull();
  await rpc(b.huskId, b.turnId, "initialize", {});
  await toolCall(b.huskId, b.turnId, "notion-fetch");
  expect(notion.mcpCalls.at(-1)?.sessionId).toMatch(/^session-bob-/);
  expect(notion.crossSessions).toBe(0);
});

test("the callback refuses a sign-in whose issuer is not the issuer of the integration now, with no token request", async () => {
  const { alice } = await fixture();
  // Connect one time, so the server knows the issuer and has a client.
  await connectNotion(alice, "alice");
  await reauth(h, alice);
  const connect = await alice.client.req(
    "POST",
    "/api/me/integrations/notion/connect",
    {},
  );
  const back = notion.approve(connect.body.url, "alice");
  // The pending sign-in names another issuer, which has a client too.
  const other = "https://other-issuer.example";
  const redirect = `${WEB_ORIGIN}/api/integrations/notion/callback`;
  await h.db.query("UPDATE integration_oauth_states SET issuer = $1", [other]);
  await h.db.query(
    "INSERT INTO integration_clients (issuer, redirect_uri, client_sealed, created_at) VALUES ($1, $2, $3, now())",
    [
      other,
      redirect,
      await h.box.seal(
        JSON.stringify({ client_id: "client-other-test-token-not-real" }),
        `integration-client:${other}|${redirect}`,
      ),
    ],
  );
  const before = notion.requests.filter((r) => r.path === "/token").length;
  const reply = await alice.client.req(
    "GET",
    `/api/integrations/notion/callback?${back}`,
  );
  expect(
    new URL(reply.headers.get("location") ?? "", WEB_ORIGIN).searchParams.get(
      "result",
    ),
  ).toBe("failed");
  expect(notion.requests.filter((r) => r.path === "/token").length).toBe(
    before,
  );
});

test("connect registers one client for each issuer and redirect URI, with PKCE S256, state, and resource", async () => {
  const { alice, bob } = await fixture();
  const { url } = await connectNotion(alice, "alice");
  await connectNotion(bob, "bob");
  expect(notion.registrations.length).toBe(1);
  const redirect = `${WEB_ORIGIN}/api/integrations/notion/callback`;
  expect(notion.registrations[0]).toMatchObject({
    redirect_uris: [redirect],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  const q = new URL(url).searchParams;
  expect(q.get("redirect_uri")).toBe(redirect);
  expect(q.get("code_challenge_method")).toBe("S256");
  expect(q.get("resource")).toBe(notion.mcpUrl);
  expect(q.get("client_id")).toBe("client-1-test-token-not-real");
  expect((q.get("state") ?? "").length).toBeGreaterThan(40);
  const token = notion.requests.filter(
    (r) => r.path === "/token" && r.fields.grant_type === "authorization_code",
  );
  expect(token.map((r) => r.fields.resource)).toEqual([
    notion.mcpUrl,
    notion.mcpUrl,
  ]);
  const list = await alice.client.req("GET", "/api/integrations");
  expect(list.body.integrations).toMatchObject([
    { name: "notion", available: true, state: "connected" },
    { name: "amp", available: false, state: "not-connected" },
    { name: "discord", available: false },
  ]);
  const audits = await h.db.query<{ action: string; actor_user_id: string }>(
    "SELECT action, actor_user_id FROM audit_log WHERE action = 'integration.connected' ORDER BY id",
  );
  expect(audits.map((r) => r.actor_user_id)).toEqual([alice.id, bob.id]);
});

test("the callback refuses a wrong, reused, expired, or other-session state, and a wrong or missing iss, with no token request", async () => {
  const { alice, bob } = await fixture();
  const start = async (user: ActiveUser) => {
    const connect = await user.client.req(
      "POST",
      "/api/me/integrations/notion/connect",
      {},
    );
    return notion.approve(connect.body.url, "x");
  };
  const callback = (user: ActiveUser, q: URLSearchParams) =>
    user.client.req("GET", `/api/integrations/notion/callback?${q}`);
  const result = (reply: { headers: Headers }) =>
    new URL(reply.headers.get("location") ?? "", WEB_ORIGIN).searchParams.get(
      "result",
    );
  const tokenRequests = () =>
    notion.requests.filter((r) => r.path === "/token").length;

  const cases: [string, (q: URLSearchParams) => void, ActiveUser?][] = [
    ["wrong state", (q) => q.set("state", "not-the-state")],
    ["no state", (q) => q.delete("state")],
    ["wrong iss", (q) => q.set("iss", "https://evil.example")],
    ["no iss", (q) => q.delete("iss")],
    ["other user", () => {}, bob],
  ];
  for (const [name, change, other] of cases) {
    const q = await start(alice);
    change(q);
    const reply = await callback(other ?? alice, q);
    expect({ name, status: reply.status, result: result(reply) }).toEqual({
      name,
      status: 303,
      result: "failed",
    });
  }
  expect(tokenRequests()).toBe(0);

  // Another session of the same user.
  const q = await start(alice);
  const second = await h.app.services.sessions.create(
    alice.id,
    "active",
    { userAgent: "hd-test", ip: "127.0.0.1" },
    true,
  );
  const other = new Client(h);
  other.cookies.set("__Host-hd_session", second.token);
  other.csrf = second.session.csrfToken;
  expect(
    result(await other.req("GET", `/api/integrations/notion/callback?${q}`)),
  ).toBe("failed");

  // Expired.
  const late = await start(alice);
  h.advance(SIGN_IN_LIFE_MS + 1000);
  expect(result(await callback(alice, late))).toBe("failed");
  expect(tokenRequests()).toBe(0);

  // The right state works one time only.
  await reauth(h, alice);
  const good = await start(alice);
  expect(result(await callback(alice, good))).toBe("connected");
  expect(result(await callback(alice, good))).toBe("failed");
  expect(tokenRequests()).toBe(1);

  // A denied sign-in.
  const denied = await start(alice);
  denied.delete("code");
  denied.set("error", "access_denied");
  expect(result(await callback(alice, denied))).toBe("denied");
  expect(tokenRequests()).toBe(1);
});

test("connect, disconnect, and the project route need recent authentication; only the owner sets the project's integrations", async () => {
  const { alice, bob, p } = await fixture();
  h.advance(60 * 60_000);
  for (const [method, path, body] of [
    ["POST", "/api/me/integrations/notion/connect", {}],
    ["DELETE", "/api/me/integrations/notion", undefined],
    ["PUT", `/api/projects/${p}/integrations`, { integrations: [] }],
  ] as const) {
    const reply = await alice.client.req(method, path, body);
    expect({ path, code: reply.body?.error?.code }).toEqual({
      path,
      code: "reauth-required",
    });
  }
  await reauth(h, bob);
  const reply = await bob.client.req("PUT", `/api/projects/${p}/integrations`, {
    integrations: [{ name: "notion", write: true }],
  });
  expect(reply.status).toBe(404);
  const read = await alice.client.req("GET", `/api/projects/${p}/integrations`);
  expect(read.body.integrations).toEqual([{ name: "notion", write: false }]);
});

test("disconnect removes the grant, records integration.removed, and the next call is not connected", async () => {
  const { alice, s, toolCall } = await fixture();
  await connectNotion(alice, "alice");
  const removed = await alice.client.req(
    "DELETE",
    "/api/me/integrations/notion",
  );
  expect(removed.status).toBe(204);
  expect(await grantRow(alice.id)).toBeUndefined();
  const audits = await h.db.query<{ action: string }>(
    "SELECT action FROM audit_log WHERE action = 'integration.removed'",
  );
  expect(audits.length).toBe(1);
  const a = await runningTurn(alice, s);
  expect(
    answerOf(await toolCall(a.huskId, a.turnId, "notion-search")).error.code,
  ).toBe(NOT_CONNECTED_CODE);
  expect(notion.mcpCalls).toEqual([]);
  expect(
    (await alice.client.req("DELETE", "/api/me/integrations/notion")).status,
  ).toBe(404);
});

test("turn.start names notion only for a sender with a grant in a project that turned it on", async () => {
  const { alice, bob, s, host } = await fixture();
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  await until(() => host.starts.some((x) => x.turnId === a.turnId));
  expect(host.starts.find((x) => x.turnId === a.turnId)?.integrations).toEqual([
    "notion",
  ]);
  await finish(host, a.huskId, a.turnId);
  const b = await runningTurn(bob, s);
  await until(() => host.starts.some((x) => x.turnId === b.turnId));
  expect(
    "integrations" in (host.starts.find((x) => x.turnId === b.turnId) ?? {}),
  ).toBe(false);
});

async function expectNotAvailable(options: {
  project?: false;
  server?: false;
}) {
  const { alice, s, toolCall, rpc } = await fixture(options);
  if (options.server !== false) await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  const answer = answerOf(await toolCall(a.huskId, a.turnId, "notion-search"));
  expect(answer.error).toEqual({
    code: INTEGRATION_NOT_AVAILABLE_CODE,
    message: INTEGRATION_NOT_AVAILABLE,
  });
  for (const server of ["amp", "discord"] as const) {
    expect(
      answerOf(await rpc(a.huskId, a.turnId, "tools/list", undefined, server))
        .error.message,
    ).toBe(INTEGRATION_NOT_AVAILABLE);
  }
  expect(notion.mcpCalls).toEqual([]);
  await h.close();
  notion.stop();
}

test("a project without notion, and amp and discord, get integration not available", async () => {
  await expectNotAvailable({ project: false });
});

test("a server without notion, and amp and discord, get integration not available", async () => {
  await expectNotAvailable({ server: false });
});

test("each integration tools/call gets one integration.call audit row with no arguments or result, and counts against the husk call rate", async () => {
  const { alice, s, toolCall } = await fixture({
    agentLimits: { huskCallsPerMinute: 2 },
  });
  await connectNotion(alice, "alice");
  const a = await runningTurn(alice, s);
  await toolCall(a.huskId, a.turnId, "notion-search");
  await toolCall(a.huskId, a.turnId, "notion-create-pages");
  const limited = answerOf(await toolCall(a.huskId, a.turnId, "notion-fetch"));
  expect(limited.result.isError).toBe(true);
  expect(limited.result.structuredContent.error.code).toBe("husk-call-rate");
  expect(notion.mcpCalls.length).toBe(1);
  const rows = await callAudits();
  expect(rows.map((r) => r.actor_user_id)).toEqual([alice.id, alice.id]);
  expect(rows.map((r) => r.details)).toEqual([
    {
      integration: "notion",
      tool: "notion-search",
      threadId: s,
      turnId: a.turnId,
      huskId: a.huskId,
      status: "ok",
    },
    {
      integration: "notion",
      tool: "notion-create-pages",
      threadId: s,
      turnId: a.turnId,
      huskId: a.huskId,
      status: "refused",
    },
  ]);
  expect(JSON.stringify(rows)).not.toContain('"q"');
  expect(JSON.stringify(rows)).not.toContain("ran notion");
});

test("a refresh that finds a fresh token from another refresh, after it takes the row lock, sends no refresh and uses that token", async () => {
  const { alice } = await fixture();
  await connectNotion(alice, "alice");
  const stale = (await grantRow(alice.id))?.access_sealed as string;
  expireAccess();
  // Two refreshes that both saw the stale token, one after the other, as
  // two calls do when the second waits for the first one's row lock.
  const refresh = (
    h.app.services.integrations as unknown as {
      refresh(
        userId: string,
        name: string,
        seen: string,
      ): Promise<{ kind: string; token?: string }>;
    }
  ).refresh.bind(h.app.services.integrations);
  const first = await refresh(alice.id, "notion", stale);
  expect(first.kind).toBe("ok");
  expect(notion.refreshes).toBe(1);
  const second = await refresh(alice.id, "notion", stale);
  expect(second).toMatchObject({ kind: "ok", token: first.token });
  expect(notion.refreshes).toBe(1);
  // A refresh that saw the current token (a 401 on it) sends one.
  const current = (await grantRow(alice.id))?.access_sealed as string;
  await refresh(alice.id, "notion", current);
  expect(notion.refreshes).toBe(2);
});

// #1024: each bad integration setting, with a value that the test can look
// for. The value must not be in a log line, a `problem`, or an API answer.
const BAD_SETTINGS: {
  env: Record<string, string>;
  name: "notion" | "amp";
  setting: string;
  value?: string;
}[] = [
  {
    env: { AMP_INTEGRATION: "on" },
    name: "amp",
    setting: "OAUTH_CLIENT_ID_URL",
  },
  {
    env: {
      AMP_INTEGRATION: "on",
      OAUTH_CLIENT_ID_URL: "http://leak-cimd-7f3a.example/a.json",
    },
    name: "amp",
    setting: "OAUTH_CLIENT_ID_URL",
    value: "leak-cimd-7f3a",
  },
  {
    env: { AMP_INTEGRATION: "leak-amp-9c1e" },
    name: "amp",
    setting: "AMP_INTEGRATION",
    value: "leak-amp-9c1e",
  },
  {
    env: { NOTION_INTEGRATION: "leak-notion-4b2d" },
    name: "notion",
    setting: "NOTION_INTEGRATION",
    value: "leak-notion-4b2d",
  },
  {
    env: {
      NOTION_INTEGRATION: "on",
      NOTION_MCP_URL: "http://leak-mcp-8e5f.example/mcp",
    },
    name: "notion",
    setting: "NOTION_MCP_URL",
    value: "leak-mcp-8e5f",
  },
];

// One test for each case, so that each case gets its own timeout (#1101).
test.each(
  BAD_SETTINGS.map(
    (bad) => [`${bad.setting} ${bad.value ? "bad" : "missing"}`, bad] as const,
  ),
)(
  "#1024: a bad integration setting turns only that integration off: a warn line and a problem that name the setting and never its value, no connect, and no calls (%s)",
  async (_case, bad) => {
    const loaded = (
      await loadConfig({
        WEB_ORIGIN: "https://hd.example.lan",
        PORTAL_DOMAIN: "husks.example-portals.lan",
        ...bad.env,
      })
    ).integrations;
    const problem = loaded?.problems?.[bad.name];
    expect(problem).toContain(bad.setting);
    expect(loaded?.[bad.name]).toBeUndefined();
    // Notion at the fake when Notion is not the bad one, as a good setting.
    const other = bad.name === "notion" ? "amp" : "notion";
    const { alice, s, host, rpc, toolCall } = await fixture({
      integrations: (notionUrl) => ({
        ...loaded,
        ...(bad.name === "amp" && { notion: { mcpUrl: notionUrl } }),
      }),
      projectIntegrations: ["notion", "amp"],
    });

    const warns = h.lines
      .map((line) => JSON.parse(line))
      .filter((line) => line.message === "integration not available");
    expect(warns).toEqual([
      expect.objectContaining({
        level: "warn",
        integration: bad.name,
        problem,
      }),
    ]);

    const list = await alice.client.req("GET", "/api/integrations");
    expect(list.status).toBe(200);
    const views = list.body.integrations as Record<string, unknown>[];
    expect(views.find((v) => v.name === bad.name)).toMatchObject({
      available: false,
      problem,
    });
    expect("problem" in (views.find((v) => v.name === other) ?? {})).toBe(
      false,
    );
    expect("problem" in (views.find((v) => v.name === "discord") ?? {})).toBe(
      false,
    );

    const connect = await alice.client.req(
      "POST",
      `/api/me/integrations/${bad.name}/connect`,
      {},
    );
    expect(connect.status).toBe(409);

    if (bad.name === "amp") {
      // Notion still works: connect, and a call in a turn.
      await connectNotion(alice, "alice");
      expect(
        (await alice.client.req("GET", "/api/integrations")).body
          .integrations[0],
      ).toMatchObject({
        name: "notion",
        available: true,
        state: "connected",
      });
    }
    const a = await runningTurn(alice, s);
    expect(
      answerOf(await rpc(a.huskId, a.turnId, "tools/list", undefined, bad.name))
        .error,
    ).toEqual({
      code: INTEGRATION_NOT_AVAILABLE_CODE,
      message: INTEGRATION_NOT_AVAILABLE,
    });
    if (bad.name === "amp") {
      expect(
        toolText(await toolCall(a.huskId, a.turnId, "notion-search")),
      ).toBe("ran notion-search for alice");
    } else {
      expect(notion.mcpCalls).toEqual([]);
    }
    await finish(host, a.huskId, a.turnId);

    if (bad.value) {
      const answers = JSON.stringify([list.body, connect.body]);
      for (const text of [...h.lines, problem, answers]) {
        expect(text).not.toContain(bad.value);
      }
    }
    await h.close();
    notion.stop();
  },
);
