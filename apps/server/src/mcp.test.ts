import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client as McpClient,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  PerRequestHTTPServerTransport,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { sha256 } from "./crypto.ts";
import { HttpError } from "./http.ts";
import { type McpTool, mcpTools } from "./mcp-tools.ts";
import {
  type ActiveUser,
  activeUser,
  type Harness,
  reauth,
  startServer,
  WEB_ORIGIN,
} from "./test/harness.ts";

const HOST = new URL(WEB_ORIGIN).host;
const DAY_MS = 24 * 3_600_000;

let h: Harness;
afterEach(() => h?.close());

/** Calls of the test `send` tool, so a test can see that a refused call did not run. */
let sendCalls: string[] = [];

/** The real tools, plus test tools until #513 adds a real `send` tool. */
const withTestTools = (s: Parameters<typeof mcpTools>[0]): McpTool[] => [
  ...mcpTools(s),
  {
    name: "test_send",
    description: "A send tool for tests.",
    input: z.object({ text: z.string() }),
    scope: "send",
    handler: async (caller, args) => {
      sendCalls.push(`${caller.userId}:${args.text}`);
      return { ok: true };
    },
  },
  {
    name: "test_missing",
    description: "Throws a 404 as the web API does.",
    input: z.object({}),
    scope: "read",
    handler: async () => {
      throw new HttpError("not-found", "No such thing.");
    },
  },
  {
    name: "test_crash",
    description: "Throws a plain error.",
    input: z.object({}),
    scope: "read",
    handler: async () => {
      throw new Error("boom hd_mcp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    },
  },
];

async function start() {
  sendCalls = [];
  h = await startServer({ mcpTools: withTestTools });
}

/** Makes a token through the API, as a user does. */
async function token(user: ActiveUser, scope: "read" | "send" = "read") {
  await reauth(h, user);
  const reply = await user.client.req("POST", "/api/me/mcp-tokens", {
    name: `t-${scope}`,
    scope,
  });
  expect(reply.status).toBe(201);
  return reply.body as { value: string; token: { id: string } };
}

/** Connects the user's GitHub and makes a project for each repo. */
async function projects(user: ActiveUser, login: string, repos: string[]) {
  h.github.reach.set(
    login,
    repos.map((repo, i) => ({
      id: 9000 + i + login.length * 100,
      repo,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    })),
  );
  const start = await user.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state") as string;
  await user.client.req(
    "GET",
    `/api/github/callback?code=${login}-oauthcode&state=${state}`,
  );
  for (const repo of repos) {
    const made = await user.client.req("POST", "/api/projects", { repo });
    expect(made.status).toBe(201);
    h.advance(1000);
  }
}

const INIT_2025 = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "raw", version: "1" },
  },
};

/** A raw POST to /mcp. Default: the right Host, no Origin, no token. */
async function post(
  payload: unknown,
  headers: Record<string, string> = {},
  path = "/mcp",
) {
  const response = await fetch(`${h.base}${path}`, {
    method: "POST",
    headers: {
      host: HOST,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  // A reply is JSON, or one SSE `data:` line.
  const data = text.startsWith("{")
    ? text
    : text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice(6);
  // biome-ignore lint/suspicious/noExplicitAny: test responses are read loosely
  let body: any;
  try {
    body = data ? JSON.parse(data) : undefined;
  } catch {}
  return { status: response.status, headers: response.headers, body, text };
}

const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

/** An SDK client on /mcp. `seen` gets the headers of each request it sends. */
async function sdkClient(value: string) {
  const seen: { headers: Headers; method?: string }[] = [];
  const transport = new StreamableHTTPClientTransport(
    new URL(`${h.base}/mcp`),
    {
      requestInit: { headers: { host: HOST, ...bearer(value) } },
      fetch: (input, init) => {
        seen.push({
          headers: new Headers(init?.headers),
          method: init?.body ? JSON.parse(String(init.body)).method : undefined,
        });
        return fetch(input, init);
      },
    },
  );
  // As Claude Code does: server/discover, then 2026-07-28 requests.
  const client = new McpClient(
    { name: "hd-test", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(transport);
  return { client, seen };
}

describe("the MCP protocol", () => {
  test("an SDK client lists the tools and calls list_projects over 2026-07-28", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    await projects(alice, "alice-gh", ["o/one", "o/two"]);
    await projects(bob, "bob-gh", ["o/bobs"]);
    const { value } = await token(alice);

    const { client, seen } = await sdkClient(value);
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual(
      [
        "get_thread",
        "list_discord_subscriptions",
        "list_github_subscriptions",
        "list_peers",
        "list_portals",
        "list_projects",
        "list_threads",
        "list_wakeups",
        "read_events",
        "store_get",
        "store_list",
        "test_crash",
        "test_missing",
        "wait_events",
      ].sort(),
    );
    const listProjects = listed.tools.find((t) => t.name === "list_projects");
    expect(listProjects?.inputSchema.type).toBe("object");

    const called = await client.callTool({
      name: "list_projects",
      arguments: {},
    });
    expect(called.isError).toBeFalsy();
    const api = await alice.client.req("GET", "/api/projects");
    expect(api.body.projects.map((p: { repo: string }) => p.repo)).toEqual([
      "o/one",
      "o/two",
    ]);
    // The same projects as GET /api/projects, in the same order.
    expect(called.structuredContent).toEqual({ projects: api.body.projects });
    expect(
      JSON.parse((called.content as { text: string }[])[0]?.text ?? ""),
    ).toEqual({ projects: api.body.projects });

    // The client sent server/discover and no initialize, and every request
    // was 2026-07-28, with no protocol session.
    expect(seen.map((r) => r.method)).toEqual([
      "server/discover",
      "tools/list",
      "tools/call",
    ]);
    for (const { headers } of seen) {
      expect(headers.get("mcp-protocol-version")).toBe("2026-07-28");
      expect(headers.get("mcp-session-id")).toBeNull();
    }
    await client.close();
  });

  test("a raw 2025-06-18 initialize and a stateless tools/call work", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    await projects(alice, "alice-gh", ["o/one"]);
    const { value } = await token(alice);

    const init = await post(INIT_2025, bearer(value));
    expect(init.status).toBe(200);
    expect(init.body.result.protocolVersion).toBe("2025-06-18");
    expect(init.body.result.serverInfo).toEqual({
      name: "holographic-donkey",
      version: "0.1.0",
    });
    expect(init.body.result.capabilities.tools).toBeDefined();

    const call = await post(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_projects", arguments: {} },
      },
      { ...bearer(value), "mcp-protocol-version": "2025-06-18" },
    );
    expect(call.status).toBe(200);
    const api = await alice.client.req("GET", "/api/projects");
    expect(call.body.result.structuredContent).toEqual({
      projects: api.body.projects,
    });
  });

  test("GET gets 405, as the stateless SDK answers it", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const { value } = await token(alice);
    const response = await fetch(`${h.base}/mcp`, {
      headers: { host: HOST, ...bearer(value), accept: "text/event-stream" },
    });
    expect(response.status).toBe(405);
  });
});

describe("the Bearer check", () => {
  test("a session cookie without a Bearer token gets 401", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const reply = await post(INIT_2025, {
      cookie: `__Host-hd_session=${alice.client.session}`,
      origin: WEB_ORIGIN,
      "x-csrf-token": alice.client.csrf as string,
    });
    expect(reply.status).toBe(401);
    expect(reply.headers.get("www-authenticate")).toBe("Bearer");
    expect(reply.body.error.code).toBe("unauthenticated");
    // A session token is not an MCP token either.
    const asBearer = await post(INIT_2025, bearer(alice.client.session ?? ""));
    expect(asBearer.status).toBe(401);
  });

  test("an unknown, revoked, or expired token gets 401 with WWW-Authenticate: Bearer", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const live = await token(alice);
    const revoked = await token(alice);
    const expired = await token(alice);
    const ok = await post(INIT_2025, bearer(live.value));
    expect(ok.status).toBe(200);

    await reauth(h, alice);
    const del = await alice.client.req(
      "DELETE",
      `/api/me/mcp-tokens/${revoked.token.id}`,
    );
    expect(del.status).toBe(204);
    await h.db.query("UPDATE mcp_tokens SET expires_at = $2 WHERE id = $1", [
      expired.token.id,
      new Date(h.clock.t + 1000),
    ]);
    h.advance(1001);

    const refused = [
      bearer("hd_mcp_test-token-not-real-aaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
      bearer(revoked.value),
      bearer(expired.value),
      {},
      { authorization: "Bearer" },
      { authorization: live.value },
      { authorization: `Basic ${btoa(`x:${live.value}`)}` },
      { authorization: `Bearer ${live.value} extra` },
    ];
    for (const headers of refused) {
      const reply = await post(INIT_2025, headers);
      expect([reply.status, reply.headers.get("www-authenticate")]).toEqual([
        401,
        "Bearer",
      ]);
      expect(reply.body.error.code).toBe("unauthenticated");
    }
    // The live token still works; the scheme is case-insensitive.
    expect(
      (await post(INIT_2025, { authorization: `bearer ${live.value}` })).status,
    ).toBe(200);
  });

  test("the server never takes a token from the query string or a cookie", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const { value } = await token(alice);
    for (const query of [
      `access_token=${value}`,
      `token=${value}`,
      `authorization=Bearer%20${value}`,
    ]) {
      const reply = await post(INIT_2025, {}, `/mcp?${query}`);
      expect(reply.status).toBe(401);
    }
    const cookie = await post(INIT_2025, {
      cookie: `__Host-hd_session=${value}; token=${value}`,
    });
    expect(cookie.status).toBe(401);
  });

  test("a token of one user runs as that user", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    await projects(bob, "bob-gh", ["o/bobs"]);
    const aliceToken = await token(alice);
    const bobToken = await token(bob, "send");
    const call = (value: string, name: string, args: unknown = {}) =>
      post(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name, arguments: args },
        },
        { ...bearer(value), "mcp-protocol-version": "2025-06-18" },
      );
    const aliceList = await call(aliceToken.value, "list_projects");
    expect(aliceList.body.result.structuredContent).toEqual({ projects: [] });
    const bobList = await call(bobToken.value, "list_projects");
    expect(
      bobList.body.result.structuredContent.projects.map(
        (p: { repo: string }) => p.repo,
      ),
    ).toEqual(["o/bobs"]);
    await call(bobToken.value, "test_send", { text: "hi" });
    expect(sendCalls).toEqual([`${bob.id}:hi`]);
  });
});

describe("the Host and Origin checks", () => {
  test("a wrong Host gets 403, before the token check", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const { value } = await token(alice);
    for (const host of [
      "evil.example",
      "127.0.0.1",
      `${HOST}.evil.example`,
      `${HOST}:8443`,
      `x${HOST}`,
    ]) {
      const reply = await post(INIT_2025, { ...bearer(value), host });
      expect([reply.status, reply.body.error.code]).toEqual([
        403,
        "host-mismatch",
      ]);
      // A wrong Host with no token is 403 too, not 401.
      const anon = await post(INIT_2025, { host });
      expect(anon.status).toBe(403);
    }
    // The Host name is case-insensitive.
    const upper = await post(INIT_2025, {
      ...bearer(value),
      host: HOST.toUpperCase(),
    });
    expect(upper.status).toBe(200);
  });

  test("the Host check runs before the Origin check", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const { value } = await token(alice);
    const reply = await post(INIT_2025, {
      ...bearer(value),
      host: "evil.example",
      origin: "https://evil.example",
    });
    expect([reply.status, reply.body.error.code]).toEqual([
      403,
      "host-mismatch",
    ]);
  });

  test("a wrong Origin gets 403, before the token check; no Origin passes", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const { value } = await token(alice);
    for (const origin of [
      "https://evil.example",
      "null",
      "",
      `http://${HOST}`,
      `${WEB_ORIGIN}:8443`,
      `${WEB_ORIGIN}/`,
      `https://${HOST}.evil.example`,
    ]) {
      const reply = await post(INIT_2025, { ...bearer(value), origin });
      expect([reply.status, reply.body.error.code]).toEqual([
        403,
        "origin-mismatch",
      ]);
      const anon = await post(INIT_2025, { origin });
      expect(anon.status).toBe(403);
    }
    expect((await post(INIT_2025, bearer(value))).status).toBe(200);
    expect(
      (await post(INIT_2025, { ...bearer(value), origin: WEB_ORIGIN })).status,
    ).toBe(200);
  });
});

describe("tools and scopes", () => {
  const list = async (value: string) =>
    (
      await post(
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { ...bearer(value), "mcp-protocol-version": "2025-06-18" },
      )
    ).body.result.tools.map((t: { name: string }) => t.name);
  const call = async (value: string, name: string, args: unknown = {}) =>
    (
      await post(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name, arguments: args },
        },
        { ...bearer(value), "mcp-protocol-version": "2025-06-18" },
      )
    ).body.result;

  test("a read token lists no send tool, and a call to one fails without running it", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const read = await token(alice, "read");
    const send = await token(alice, "send");
    expect(await list(read.value)).not.toContain("test_send");
    for (const name of [
      "list_projects",
      "list_threads",
      "get_thread",
      "read_events",
      "list_portals",
    ]) {
      expect(await list(read.value)).toContain(name);
    }
    expect(await list(send.value)).toContain("test_send");
    expect(await list(send.value)).toContain("list_projects");

    const refused = await call(read.value, "test_send", { text: "hi" });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent.error.code).toBe("forbidden");
    expect(sendCalls).toEqual([]);

    const sent = await call(send.value, "test_send", { text: "hi" });
    expect(sent.isError).toBeFalsy();
    expect(sent.structuredContent).toEqual({ ok: true });
    expect(sendCalls).toEqual([`${alice.id}:hi`]);
  });

  test("the SDK client sees the same scope filter over 2026-07-28", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const { client } = await sdkClient((await token(alice, "read")).value);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain(
      "test_send",
    );
    const refused = await client.callTool({
      name: "test_send",
      arguments: { text: "hi" },
    });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toEqual({
      error: {
        code: "forbidden",
        message: "This tool needs a token with scope send.",
      },
    });
    expect(sendCalls).toEqual([]);
    await client.close();
  });

  test("errors become one tool error shape with the web API's code", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const send = await token(alice, "send");
    const missing = await call(send.value, "test_missing");
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toEqual({
      error: { code: "not-found", message: "No such thing." },
    });
    expect(JSON.parse(missing.content[0].text)).toEqual(
      missing.structuredContent,
    );

    const unknown = await call(send.value, "no_such_tool");
    expect([unknown.isError, unknown.structuredContent.error.code]).toEqual([
      true,
      "not-found",
    ]);

    const bad = await call(send.value, "test_send", { text: 7 });
    expect([bad.isError, bad.structuredContent.error.code]).toEqual([
      true,
      "invalid-request",
    ]);
    expect(sendCalls).toEqual([]);

    const crash = await call(send.value, "test_crash");
    expect(crash.structuredContent).toEqual({
      error: { code: "internal", message: "Something went wrong." },
    });
    expect(h.lines.some((line) => line.includes('"mcp tool failed"'))).toBe(
      true,
    );
  });
});

test("the SDK gets the token's ID and scope, never its value", async () => {
  await start();
  const alice = await activeUser(h, "alice");
  const made = await token(alice, "read");
  // The modern leg gets authInfo in handleMessage, the legacy leg in handleRequest.
  const modern = spyOn(
    PerRequestHTTPServerTransport.prototype,
    "handleMessage",
  );
  const legacy = spyOn(
    WebStandardStreamableHTTPServerTransport.prototype,
    "handleRequest",
  );
  try {
    const { client } = await sdkClient(made.value);
    await client.listTools();
    await client.close();
    await post(INIT_2025, bearer(made.value));
    const seen = [
      ...modern.mock.calls.map((call) => call[1]?.authInfo),
      ...legacy.mock.calls.map((call) => call[1]?.authInfo),
    ];
    expect(modern.mock.calls.length).toBeGreaterThan(0);
    expect(legacy.mock.calls.length).toBeGreaterThan(0);
    for (const authInfo of seen) {
      expect(authInfo).toMatchObject({
        token: made.token.id,
        clientId: made.token.id,
        scopes: ["read"],
      });
      const text = JSON.stringify(authInfo);
      expect(text).not.toContain("hd_mcp_");
      expect(text).not.toContain(made.value.slice(7));
    }
  } finally {
    modern.mockRestore();
    legacy.mockRestore();
  }
});

describe("the web listener", () => {
  test("the OAuth metadata paths get 404, not index.html", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hd-mcp-"));
    await Bun.write(join(dir, "index.html"), "INDEX");
    h = await startServer({ webDistDir: dir });
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
    ]) {
      const response = await fetch(`${h.base}${path}`);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("INDEX");
    }
    // Other paths still get the web UI.
    expect(await (await fetch(`${h.base}/threads/1`)).text()).toBe("INDEX");
    await rm(dir, { recursive: true });
  });

  test("no log line or audit row holds a token value; the log names /mcp and the tool", async () => {
    await start();
    const alice = await activeUser(h, "alice");
    const { value } = await token(alice);
    const revokedValue = (await token(alice)).value;
    await post(INIT_2025, bearer(value));
    await post(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_projects", arguments: {} },
      },
      { ...bearer(value), "mcp-protocol-version": "2025-06-18" },
    );
    await post(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "test_crash", arguments: {} },
      },
      { ...bearer(value), "mcp-protocol-version": "2025-06-18" },
    );
    await post(INIT_2025, bearer(`${value}x`));
    await post(INIT_2025, { ...bearer(value), host: "evil.example" });
    await post(INIT_2025, {}, `/mcp?access_token=${revokedValue}`);

    const requests = h.lines
      .map((line) => JSON.parse(line))
      .filter((line) => line.message === "request" && line.route === "/mcp");
    expect(requests.map((r) => [r.status, r.tool])).toEqual([
      [200, undefined],
      [200, "list_projects"],
      [200, "test_crash"],
      [401, undefined],
      [403, undefined],
      [401, undefined],
    ]);
    const logs = h.lines.join("\n");
    const audit = JSON.stringify(await h.db.query("SELECT * FROM audit_log"));
    for (const secret of [value, revokedValue]) {
      for (const text of [logs, audit]) {
        expect(text).not.toContain(secret);
        expect(text).not.toContain(secret.slice(7));
        // A part of the value, as the logger's hd_mcp_ mask does not hide it.
        expect(text).not.toContain(secret.slice(-16));
        expect(text).not.toContain(sha256(secret));
      }
    }
  });
});

test("a token works only until its expiry", async () => {
  await start();
  const alice = await activeUser(h, "alice");
  const { value } = await token(alice);
  expect((await post(INIT_2025, bearer(value))).status).toBe(200);
  h.advance(30 * DAY_MS + 1);
  expect((await post(INIT_2025, bearer(value))).status).toBe(401);
});
