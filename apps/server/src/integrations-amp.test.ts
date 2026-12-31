import { afterEach, expect, test } from "bun:test";
import {
  FakeAgentRunner,
  FakeHostAgent,
  type Frame,
  type HuskMcpResult,
  type JsonRpcCall,
  type Transport,
  type TurnStart,
} from "@holographic-donkey/protocol";
import {
  AMP_READ_TOOLS,
  NOT_CONNECTED_CODE,
  REFRESH_MARGIN_MS,
} from "./integrations.ts";
import { FakeAmp, TEST_CLIENT_ID_URL } from "./test/fake-amp.ts";
import { FakeNotion } from "./test/fake-notion.ts";
import {
  type ActiveUser,
  activeUser,
  addHost,
  type Harness,
  hostSocket,
  reauth,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";

// Amp connect for the integration gateway (#979): the CIMD client, the
// sign-in, the callback with `iss`, the refresh, and the husk calls, with a
// fake Amp. No test calls ampcode.com.

let h: Harness;
let amp: FakeAmp;
let notion: FakeNotion | undefined;
afterEach(async () => {
  await h?.close();
  amp?.stop();
  notion?.stop();
  notion = undefined;
});

const REPO = "scratch-org/scratch-repo";
const REDIRECT = `${WEB_ORIGIN}/api/integrations/amp/callback`;

let hostFrames: string[] = [];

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
 * alice owns project P with thread S, shared with bob. Amp is on for the
 * server, and on for P with writes unless `write` is false. With `notion`,
 * Notion is on too, for the server and for P.
 */
async function fixture(options: { write?: boolean; notion?: boolean } = {}) {
  hostFrames = [];
  amp = new FakeAmp(TEST_CLIENT_ID_URL, [REDIRECT]).start();
  if (options.notion) notion = new FakeNotion().start();
  h = await startServer({
    integrations: {
      amp: { mcpUrl: amp.mcpUrl, clientIdUrl: TEST_CLIENT_ID_URL },
      ...(notion && { notion: { mcpUrl: notion.mcpUrl } }),
    },
  });
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  for (const user of [alice, bob]) {
    await user.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: `sk-ant-api03-test-token-not-real-${user.id.slice(0, 4)}`,
    });
  }
  const p = await connectGithub(alice, "alice-gh", REPO);
  const write = options.write !== false;
  const put = await alice.client.req("PUT", `/api/projects/${p}/integrations`, {
    integrations: [
      { name: "amp", write },
      ...(options.notion ? [{ name: "notion", write }] : []),
    ],
  });
  expect(put.status).toBe(200);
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
    server: "amp" | "notion" = "amp",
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
  const toolCall = (
    huskId: string,
    turnId: string,
    name: string,
    server: "amp" | "notion" = "amp",
  ) =>
    rpc(huskId, turnId, "tools/call", { name, arguments: { q: "q" } }, server);
  return { alice, bob, p, s, host, rpc, toolCall };
}

/** Starts an Amp sign-in for `user`, and gives the authorize URL. */
async function startConnect(user: ActiveUser): Promise<string> {
  const connect = await user.client.req(
    "POST",
    "/api/me/integrations/amp/connect",
    {},
  );
  expect(connect.status).toBe(200);
  return connect.body.url as string;
}

const callback = (user: ActiveUser, q: URLSearchParams) =>
  user.client.req("GET", `/api/integrations/amp/callback?${q}`);

const resultOf = (reply: { headers: Headers }) =>
  new URL(reply.headers.get("location") ?? "", WEB_ORIGIN).searchParams.get(
    "result",
  );

/** Connects Amp for `user`, through the fake's sign-in. */
async function connectAmp(user: ActiveUser, label: string) {
  const url = await startConnect(user);
  const back = amp.approve(url, label);
  const reply = await callback(user, back);
  expect(reply.status).toBe(303);
  expect(resultOf(reply)).toBe("connected");
  return { url, back };
}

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
      "SELECT * FROM integration_grants WHERE user_id = $1 AND integration = 'amp'",
      [userId],
    )
    .then((rows) => rows[0]);

const tokenRequests = (grantType: string) =>
  amp.requests.filter(
    (r) => r.path === "/token" && r.fields.grant_type === grantType,
  );

const expireAccess = () => h.advance(3600_000 - REFRESH_MARGIN_MS + 1000);

test("connect uses the CIMD client: client_id is OAUTH_CLIENT_ID_URL, PKCE S256, state, resource, and scope openid offline_access; no registration and no stored client", async () => {
  const { alice } = await fixture();
  const url = await startConnect(alice);
  const q = new URL(url).searchParams;
  expect(new URL(url).origin).toBe(amp.origin);
  expect(q.get("response_type")).toBe("code");
  expect(q.get("client_id")).toBe(TEST_CLIENT_ID_URL);
  expect(q.get("redirect_uri")).toBe(REDIRECT);
  expect(q.get("code_challenge_method")).toBe("S256");
  expect(q.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect((q.get("state") ?? "").length).toBeGreaterThan(40);
  expect(q.get("resource")).toBe(amp.mcpUrl);
  expect(q.get("scope")).toBe("openid offline_access");

  const reply = await callback(alice, amp.approve(url, "alice"));
  expect(resultOf(reply)).toBe("connected");
  // No registration endpoint is called, and no client is stored.
  expect(amp.requests.some((r) => r.path === "/register")).toBe(false);
  expect(amp.registrations).toEqual([]);
  expect(await h.db.query("SELECT * FROM integration_clients")).toEqual([]);
  // The code goes for tokens as a public client, with the PKCE verifier.
  const [token] = tokenRequests("authorization_code");
  expect(token?.fields).toMatchObject({
    client_id: TEST_CLIENT_ID_URL,
    redirect_uri: REDIRECT,
    resource: amp.mcpUrl,
  });
  expect(token?.fields.client_secret).toBeUndefined();
  expect(String(token?.fields.code_verifier).length).toBeGreaterThan(40);

  const list = await alice.client.req("GET", "/api/integrations");
  expect(list.body.integrations).toMatchObject([
    { name: "notion", available: false, state: "not-connected" },
    { name: "amp", available: true, state: "connected" },
    { name: "discord", available: false },
  ]);
  const audits = await h.db.query<{
    actor_user_id: string;
    details: Record<string, unknown>;
  }>(
    "SELECT actor_user_id, details FROM audit_log WHERE action = 'integration.connected'",
  );
  expect(audits).toEqual([
    { actor_user_id: alice.id, details: { integration: "amp" } },
  ]);
});

test("a call in a turn of alice uses alice's Amp grant, and a call in a turn of bob on the same thread uses bob's", async () => {
  const { alice, bob, s, host, toolCall } = await fixture();
  await connectAmp(alice, "alice");
  await connectAmp(bob, "bob");
  const a = await runningTurn(alice, s);
  await until(() => host.starts.some((x) => x.turnId === a.turnId));
  expect(host.starts.find((x) => x.turnId === a.turnId)?.integrations).toEqual([
    "amp",
  ]);
  expect(toolText(await toolCall(a.huskId, a.turnId, "amp-tool"))).toBe(
    "ran amp-tool for alice",
  );
  expect(amp.mcpCalls.at(-1)?.authorization).toBe(
    `Bearer ${amp.access("alice")}`,
  );
  await finish(host, a.huskId, a.turnId);
  const b = await runningTurn(bob, s);
  expect(toolText(await toolCall(b.huskId, b.turnId, "amp-tool"))).toBe(
    "ran amp-tool for bob",
  );
  expect(amp.mcpCalls.at(-1)?.authorization).toBe(
    `Bearer ${amp.access("bob")}`,
  );
});

test("a sender with no Amp grant gets not connected, and nothing reaches Amp", async () => {
  const { alice, bob, s, host, toolCall } = await fixture();
  await connectAmp(alice, "alice");
  const a = await runningTurn(alice, s);
  await finish(host, a.huskId, a.turnId);
  const b = await runningTurn(bob, s);
  const answer = answerOf(await toolCall(b.huskId, b.turnId, "amp-tool"));
  expect(answer.error.code).toBe(NOT_CONNECTED_CODE);
  expect(answer.error.message).toContain("has not connected amp");
  expect(amp.mcpCalls).toEqual([]);
});

test("the Amp callback refuses a missing iss also when the metadata does not say that it sends iss, a wrong iss, a wrong state, and another user, with no token request", async () => {
  const { alice, bob } = await fixture();
  // Amp sets authorization_response_iss_parameter_supported. The CIMD
  // client needs iss also without it.
  amp.issParameter = false;
  const cases: [string, (q: URLSearchParams) => void, ActiveUser?][] = [
    ["no iss", (q) => q.delete("iss")],
    ["wrong iss", (q) => q.set("iss", "https://evil.example")],
    ["wrong state", (q) => q.set("state", "not-the-state")],
    ["no state", (q) => q.delete("state")],
    ["no code", (q) => q.delete("code")],
    ["other user", () => {}, bob],
  ];
  for (const [name, change, other] of cases) {
    const q = amp.approve(await startConnect(alice), "x");
    change(q);
    const reply = await callback(other ?? alice, q);
    expect({ name, status: reply.status, result: resultOf(reply) }).toEqual({
      name,
      status: 303,
      result: "failed",
    });
  }
  expect(tokenRequests("authorization_code")).toEqual([]);
  expect(await grantRow(alice.id)).toBeUndefined();

  // The state of a sign-in is bound to its PKCE verifier: a code of one
  // sign-in with the state of another fails at the token endpoint.
  await reauth(h, alice);
  const first = amp.approve(await startConnect(alice), "x");
  await reauth(h, bob);
  const second = amp.approve(await startConnect(bob), "y");
  const swapped = new URLSearchParams(second);
  swapped.set("code", first.get("code") as string);
  expect(resultOf(await callback(bob, swapped))).toBe("failed");
  expect(await grantRow(bob.id)).toBeUndefined();

  // The right sign-in works one time only.
  await reauth(h, alice);
  const good = amp.approve(await startConnect(alice), "alice");
  expect(resultOf(await callback(alice, good))).toBe("connected");
  expect(resultOf(await callback(alice, good))).toBe("failed");
  expect((await grantRow(alice.id))?.state).toBe("connected");
});

test("connect refuses an Amp authorization server that does not take a CIMD client, and sends nothing to it", async () => {
  const { alice } = await fixture();
  amp.cimd = false;
  const connect = await alice.client.req(
    "POST",
    "/api/me/integrations/amp/connect",
    {},
  );
  expect(connect.status).toBe(409);
  expect(connect.body.error.message).toContain(
    "does not take a client ID metadata document",
  );
  expect(
    amp.requests.filter((r) => r.path === "/register" || r.path === "/token"),
  ).toEqual([]);
  expect(await h.db.query("SELECT * FROM integration_oauth_states")).toEqual(
    [],
  );
});

test("two Amp calls at the same time with an expired access token send one refresh, with the CIMD client and the resource", async () => {
  const { alice, s, toolCall } = await fixture();
  await connectAmp(alice, "alice");
  const a = await runningTurn(alice, s);
  const first = amp.access("alice");
  expireAccess();
  amp.refreshDelayMs = 200;
  const [one, two] = await Promise.all([
    toolCall(a.huskId, a.turnId, "amp-one"),
    toolCall(a.huskId, a.turnId, "amp-two"),
  ]);
  expect(toolText(one)).toBe("ran amp-one for alice");
  expect(toolText(two)).toBe("ran amp-two for alice");
  expect(amp.refreshes).toBe(1);
  expect(amp.access("alice")).not.toBe(first);
  expect(tokenRequests("refresh_token")[0]?.fields).toMatchObject({
    client_id: TEST_CLIENT_ID_URL,
    resource: amp.mcpUrl,
  });
  // The rotated refresh token is stored: the next refresh works.
  expireAccess();
  expect(toolText(await toolCall(a.huskId, a.turnId, "amp-one"))).toBe(
    "ran amp-one for alice",
  );
  expect(amp.refreshes).toBe(2);
  expect(amp.ended("alice")).toBe(false);
});

test("invalid_grant ends the Amp grant, and no refresh is tried again", async () => {
  const { alice, s, toolCall } = await fixture();
  await connectAmp(alice, "alice");
  const a = await runningTurn(alice, s);
  expireAccess();
  amp.failRefresh = true;
  const answer = answerOf(await toolCall(a.huskId, a.turnId, "amp-tool"));
  expect(answer.error.code).toBe(NOT_CONNECTED_CODE);
  expect(answer.error.message).toContain("sign in to amp again");
  const row = await grantRow(alice.id);
  expect(row).toMatchObject({
    state: "needs-sign-in",
    access_sealed: null,
    refresh_sealed: null,
  });
  await toolCall(a.huskId, a.turnId, "amp-tool");
  expect(amp.refreshes).toBe(1);
  expect(amp.mcpCalls).toEqual([]);
});

test("in read-only mode, Amp's tools/list keeps only orbs, orbs runs, and puck and an unknown tool are refused before they reach Amp", async () => {
  expect(AMP_READ_TOOLS).toEqual(["orbs"]);
  const { alice, s, rpc, toolCall } = await fixture({ write: false });
  await connectAmp(alice, "alice");
  const a = await runningTurn(alice, s);
  const listed = answerOf(await rpc(a.huskId, a.turnId, "tools/list"));
  expect(listed.result.tools.map((t: { name: string }) => t.name)).toEqual([
    "orbs",
  ]);
  expect(toolText(await toolCall(a.huskId, a.turnId, "orbs"))).toBe(
    "ran orbs for alice",
  );
  for (const name of ["puck", "new_puck_conversation", "amp-new-tool"]) {
    const refused = answerOf(await toolCall(a.huskId, a.turnId, name));
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain("read-only mode");
  }
  expect(amp.mcpCalls.map((r) => r.fields.method)).toEqual([
    "tools/list",
    "tools/call",
  ]);
});

test("disconnect removes the Amp grant and records integration.removed", async () => {
  const { alice, s, toolCall } = await fixture();
  await connectAmp(alice, "alice");
  const removed = await alice.client.req("DELETE", "/api/me/integrations/amp");
  expect(removed.status).toBe(204);
  expect(await grantRow(alice.id)).toBeUndefined();
  const audits = await h.db.query<{ details: Record<string, unknown> }>(
    "SELECT details FROM audit_log WHERE action = 'integration.removed'",
  );
  expect(audits).toEqual([{ details: { integration: "amp" } }]);
  const a = await runningTurn(alice, s);
  expect(
    answerOf(await toolCall(a.huskId, a.turnId, "amp-tool")).error.code,
  ).toBe(NOT_CONNECTED_CODE);
  expect(amp.mcpCalls).toEqual([]);
});

test("with Notion and Amp on, Notion still registers its client with DCR, Amp does not, and each call uses its own integration's grant", async () => {
  const { alice, s, host, toolCall } = await fixture({ notion: true });
  const fakeNotion = notion as FakeNotion;
  const n = await alice.client.req(
    "POST",
    "/api/me/integrations/notion/connect",
    {},
  );
  expect(n.status).toBe(200);
  const nq = new URL(n.body.url).searchParams;
  expect(nq.get("client_id")).toBe("client-1-test-token-not-real");
  expect(nq.has("scope")).toBe(false);
  await alice.client.req(
    "GET",
    `/api/integrations/notion/callback?${fakeNotion.approve(n.body.url, "alice")}`,
  );
  await connectAmp(alice, "alice");
  expect(fakeNotion.registrations.length).toBe(1);
  expect(amp.registrations).toEqual([]);
  const clients = await h.db.query<{ issuer: string }>(
    "SELECT issuer FROM integration_clients",
  );
  expect(clients.map((c) => c.issuer)).toEqual([fakeNotion.origin]);

  const a = await runningTurn(alice, s);
  await until(() => host.starts.some((x) => x.turnId === a.turnId));
  expect(host.starts.find((x) => x.turnId === a.turnId)?.integrations).toEqual([
    "amp",
    "notion",
  ]);
  await toolCall(a.huskId, a.turnId, "notion-search", "notion");
  await toolCall(a.huskId, a.turnId, "amp-tool", "amp");
  expect(fakeNotion.mcpCalls.at(-1)?.authorization).toBe(
    `Bearer ${fakeNotion.access("alice")}`,
  );
  expect(amp.mcpCalls.at(-1)?.authorization).toBe(
    `Bearer ${amp.access("alice")}`,
  );
});

test("no Amp grant value, code, verifier, or state reaches the host agent, a log, a turn event, an audit row, Redis, an API answer, or an error text, and the grant is sealed at rest", async () => {
  const { alice, bob, s, host, rpc, toolCall } = await fixture();
  const signIn = await connectAmp(alice, "alice");
  // The grant is sealed at rest.
  expect(await grantRow(alice.id)).toMatchObject({
    access_sealed: expect.stringMatching(/^v1\./),
    refresh_sealed: expect.stringMatching(/^v1\./),
  });
  amp.sse = true;
  const a = await runningTurn(alice, s);
  await rpc(a.huskId, a.turnId, "initialize", {});
  await rpc(a.huskId, a.turnId, "tools/list");
  expect(toolText(await toolCall(a.huskId, a.turnId, "amp-tool"))).toBe(
    "ran amp-tool for alice",
  );
  expireAccess();
  await toolCall(a.huskId, a.turnId, "amp-tool");
  expect(amp.refreshes).toBe(1);
  // A 401 retry, and answers that echo a token: error paths.
  amp.refused.add(amp.access("alice"));
  await toolCall(a.huskId, a.turnId, "amp-tool");
  amp.echoToken = true;
  const echoed = answerOf(await toolCall(a.huskId, a.turnId, "amp-tool"));
  expect(echoed.error.message).toContain("not safe to send on");
  amp.echoToken = false;
  amp.echoRefresh = true;
  await toolCall(a.huskId, a.turnId, "amp-tool");
  amp.echoRefresh = false;
  await finish(host, a.huskId, a.turnId);
  // bob is not connected; his failed sign-ins run the error paths too.
  const b = await runningTurn(bob, s);
  await toolCall(b.huskId, b.turnId, "amp-tool");
  await reauth(h, bob);
  const failed = amp.approve(await startConnect(bob), "bob");
  failed.delete("iss");
  await callback(bob, failed);
  const refusedCode = amp.approve(await startConnect(bob), "bob");
  refusedCode.set("code", "code-not-known-test-token-not-real");
  await callback(bob, refusedCode);
  await finish(host, b.huskId, b.turnId);
  // alice's grant ends with invalid_grant: the end path runs too.
  const c = await runningTurn(alice, s);
  expireAccess();
  amp.failRefresh = true;
  expect(
    answerOf(await toolCall(c.huskId, c.turnId, "amp-tool")).error.code,
  ).toBe(NOT_CONNECTED_CODE);

  const verifiers = amp.requests
    .filter((r) => r.path === "/token" && r.fields.code_verifier)
    .map((r) => String(r.fields.code_verifier));
  const states = [signIn.back, failed, refusedCode].map(
    (q) => q.get("state") as string,
  );
  const values = [
    ...amp.values,
    signIn.back.get("code") as string,
    "code-not-known-test-token-not-real",
    ...verifiers,
    ...states,
  ];
  expect(verifiers.length).toBe(2);
  expect(amp.values.length).toBeGreaterThan(5);
  const places = {
    hostFrames: hostFrames.join("\n"),
    logs: h.lines.join("\n"),
    events: JSON.stringify(await h.db.query("SELECT * FROM turn_events")),
    audit: JSON.stringify(await h.db.query("SELECT * FROM audit_log")),
    kv: h.kvWrites.join("\n"),
    grants: JSON.stringify(
      await h.db.query("SELECT * FROM integration_grants"),
    ),
    states: JSON.stringify(
      await h.db.query("SELECT * FROM integration_oauth_states"),
    ),
    apiAnswer: JSON.stringify(
      (await alice.client.req("GET", "/api/integrations")).body,
    ),
  };
  expect(hostFrames.length).toBeGreaterThan(5);
  expect(h.lines.length).toBeGreaterThan(5);
  for (const value of values) {
    for (const [place, text] of Object.entries(places)) {
      expect({ place, value, found: text.includes(value) }).toEqual({
        place,
        value,
        found: false,
      });
    }
  }
});
