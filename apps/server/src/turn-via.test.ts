import { afterEach, expect, test } from "bun:test";
import type { TurnStart } from "@holographic-donkey/protocol";
import {
  Client as McpClient,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { sha256 } from "./crypto.ts";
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

// The path of a person's turn (#939): the server sets `source.via` from the
// auth of the request. A browser session gives via "web", and an MCP token
// gives via "mcp" with the token's ID and name, never its value. The header
// of the message to the husk names the path.

let h: Harness;
afterEach(() => h?.close());

const REPO = "scratch-org/scratch-repo";
const TOKEN_NAME = "hd-orch";

/** A send token of the user with its value, and a tool caller on /mcp. */
async function mcp(user: ActiveUser, name = TOKEN_NAME) {
  await reauth(h, user);
  const made = await user.client.req("POST", "/api/me/mcp-tokens", {
    name,
    scope: "send",
  });
  expect(made.status).toBe(201);
  const value = made.body.value as string;
  const transport = new StreamableHTTPClientTransport(
    new URL(`${h.base}/mcp`),
    {
      requestInit: {
        headers: {
          host: new URL(WEB_ORIGIN).host,
          authorization: `Bearer ${value}`,
        },
      },
    },
  );
  const client = new McpClient(
    { name: "hd-test", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(transport);
  const call = async (
    tool: string,
    args: Record<string, unknown>,
    // biome-ignore lint/suspicious/noExplicitAny: a JSON tool result
  ): Promise<any> => {
    const result = await client.callTool({ name: tool, arguments: args });
    return result.isError
      ? { error: (result.structuredContent as { error: unknown }).error }
      : result.structuredContent;
  };
  return { client, call, value, tokenId: made.body.token.id as string };
}

/**
 * alice owns a project with a thread. A host with a fake runner serves the
 * husk, and `starts` holds each `turn.start`.
 */
async function fixture() {
  h = await startServer();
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
  const connect = await alice.client.req("POST", "/api/github/connect", {});
  const state = new URL(connect.body.url).searchParams.get("state") as string;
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
  const projectId = project.body.project.id as string;
  const made = await alice.client.req("POST", "/api/threads", {
    projectId,
    title: "Via",
  });
  const threadId = made.body.thread.id as string;
  const starts: TurnStart[] = [];
  const host = await connectHost(h, "host-1", {
    runner: {
      events: (start) => {
        starts.push(start);
        return [];
      },
    },
  });
  return { alice, projectId, threadId, starts, host };
}

const turnsOf = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}/turns`)).body
    .turns as { id: string; source: unknown; status: string }[];

/** The `turn.start` text of the turn, when the runner got it. */
async function startText(starts: TurnStart[], turnId: string) {
  await until(() => starts.some((s) => s.turnId === turnId), 10_000);
  return starts.find((s) => s.turnId === turnId)?.text;
}

/** Waits until each turn of the thread ended. */
const allEnded = (user: ActiveUser, threadId: string) =>
  until(
    async () =>
      (await turnsOf(user, threadId)).every(
        (t) => t.status !== "queued" && t.status !== "running",
      ),
    10_000,
  );

test("a web turn has via web, and its husk message says via the web UI", async () => {
  const { alice, threadId, starts } = await fixture();
  const turnId = crypto.randomUUID();
  const sent = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId, text: "From the browser" },
  );
  expect(sent.status).toBe(202);
  expect(sent.body.turn.source).toEqual({ kind: "person", via: "web" });
  expect(await startText(starts, turnId)).toBe(
    "[Message from alice via the web UI.]\nFrom the browser",
  );
  expect((await turnsOf(alice, threadId))[0]?.source).toEqual({
    kind: "person",
    via: "web",
  });
  const row = await h.db.query(
    "SELECT via, via_token_id, via_token_name FROM messages WHERE turn_id = $1",
    [turnId],
  );
  expect(row).toEqual([
    { via: "web", via_token_id: null, via_token_name: null },
  ]);
});

test("an MCP turn has via mcp with its token, and get_thread and read_events return it", async () => {
  const { alice, projectId, threadId, starts } = await fixture();
  const { call, tokenId } = await mcp(alice);
  const viaMcp = { kind: "person", via: "mcp", tokenId, tokenName: TOKEN_NAME };
  const header = `[Message from alice via MCP token "${TOKEN_NAME}". An agent can send with this token, so the text can be from an agent.]\n`;

  // send_message
  const sendId = crypto.randomUUID();
  const sent = await call("send_message", {
    threadId,
    turnId: sendId,
    text: "From a token",
  });
  expect(sent.turn.source).toEqual(viaMcp);
  expect(await startText(starts, sendId)).toBe(`${header}From a token`);
  await allEnded(alice, threadId);

  // get_thread
  const got = await call("get_thread", { threadId });
  expect(got.turns.map((t: { source: unknown }) => t.source)).toEqual([viaMcp]);
  // read_events: the turn start has the source, in both views, and the
  // stored event does not change.
  for (const view of ["full", "text"]) {
    const read = await call("read_events", { threadId, view });
    const started = read.events.filter(
      (e: { type?: string; event?: { type: string } }) =>
        (e.event?.type ?? e.type) === "turn.started",
    );
    expect(started).toHaveLength(1);
    expect(started[0].source).toEqual(viaMcp);
    if (view === "full") expect(started[0].event.source).toBeUndefined();
  }

  // start_thread
  const startId = crypto.randomUUID();
  const made = await call("start_thread", {
    projectId,
    title: "From a token",
    turnId: startId,
    text: "Start",
  });
  expect(made.turn.source).toEqual(viaMcp);
  expect(await startText(starts, startId)).toBe(`${header}Start`);
  const madeTurns = await turnsOf(alice, made.thread.id);
  expect(madeTurns[0]?.source).toEqual(viaMcp);

  // start_subthread
  const subId = crypto.randomUUID();
  const sub = await call("start_subthread", {
    parentThreadId: threadId,
    title: "Sub from a token",
    turnId: subId,
    text: "Sub",
  });
  expect(sub.turn.source).toEqual(viaMcp);
  expect(await startText(starts, subId)).toBe(`${header}Sub`);

  // A web turn and an MCP turn of one user have a different via.
  const webId = crypto.randomUUID();
  await allEnded(alice, threadId);
  await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId: webId,
    text: "Web",
  });
  const sources = (await turnsOf(alice, threadId)).map((t) => t.source);
  expect(sources).toEqual([viaMcp, { kind: "person", via: "web" }]);
});

test("the request body cannot set the path", async () => {
  const { alice, threadId, starts } = await fixture();
  const { call, tokenId } = await mcp(alice);
  const fake = {
    via: "mcp",
    tokenId: "fake-token-id",
    tokenName: "fake-name",
    source: { kind: "person", via: "mcp", tokenId: "fake", tokenName: "x" },
  };
  // A browser session with a fake path in the body is still the web UI.
  const webId = crypto.randomUUID();
  const sent = await alice.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId: webId, text: "Web", ...fake },
  );
  expect(sent.status).toBe(202);
  expect(sent.body.turn.source).toEqual({ kind: "person", via: "web" });
  await startText(starts, webId);
  await allEnded(alice, threadId);
  // An MCP call with a fake path in the arguments has its own token.
  const mcpId = crypto.randomUUID();
  const viaMcp = await call("send_message", {
    threadId,
    turnId: mcpId,
    text: "Token",
    ...fake,
    via: "web",
  });
  expect(viaMcp.turn.source).toEqual({
    kind: "person",
    via: "mcp",
    tokenId,
    tokenName: TOKEN_NAME,
  });
});

test("the token value and its hash never show", async () => {
  const { alice, projectId, threadId, starts } = await fixture();
  const { call, value } = await mcp(alice);
  expect(value.startsWith("hd_mcp_")).toBe(true);
  const hash = sha256(value);
  const sendId = crypto.randomUUID();
  const sent = await call("send_message", {
    threadId,
    turnId: sendId,
    text: "Hello",
  });
  const startId = crypto.randomUUID();
  const made = await call("start_thread", {
    projectId,
    turnId: startId,
    text: "Hello",
  });
  const text = await startText(starts, sendId);
  await startText(starts, startId);
  await allEnded(alice, threadId);
  const shown = JSON.stringify([
    sent,
    made,
    text,
    starts,
    await call("get_thread", { threadId }),
    await call("read_events", { threadId }),
    await call("read_events", { threadId, view: "text" }),
    await turnsOf(alice, threadId),
    await turnsOf(alice, made.thread.id),
    await h.db.query("SELECT * FROM messages"),
    h.lines,
  ]);
  expect(shown).toContain(TOKEN_NAME);
  expect(shown).not.toContain(value);
  expect(shown).not.toContain(value.slice("hd_mcp_".length));
  expect(shown).not.toContain(hash);
});

test("an old person turn with no path stays unknown, with no header", async () => {
  const { alice, threadId, starts } = await fixture();
  // A turn of the store's API with no path, as the rows before #939.
  const turnId = crypto.randomUUID();
  await h.app.services.turns.send(
    threadId,
    alice.id,
    turnId,
    "Old",
    null,
    null,
  );
  expect(await startText(starts, turnId)).toBe("Old");
  expect((await turnsOf(alice, threadId))[0]?.source).toBe("person");
  const row = await h.db.query(
    "SELECT source, via FROM messages WHERE turn_id = $1",
    [turnId],
  );
  expect(row).toEqual([{ source: "person", via: null }]);
});

test("a stored token name with the token prefix shows the token ID", async () => {
  const { alice, threadId, starts } = await fixture();
  const { call, tokenId } = await mcp(alice);
  const turnId = crypto.randomUUID();
  await call("send_message", { threadId, turnId, text: "Hi" });
  await startText(starts, turnId);
  await allEnded(alice, threadId);
  // A name from before #939 could hold the prefix.
  await h.db.query(
    "UPDATE messages SET via_token_name = $2 WHERE turn_id = $1",
    [turnId, "hd_mcp_test-token-not-real"],
  );
  expect((await turnsOf(alice, threadId))[0]?.source).toEqual({
    kind: "person",
    via: "mcp",
    tokenId,
    tokenName: `token ${tokenId}`,
  });
});

test("the database refuses a path with the wrong token columns", async () => {
  const { alice, threadId } = await fixture();
  const insert = (via: unknown, id: unknown, name: unknown) =>
    h.db.query(
      `INSERT INTO messages (turn_id, thread_id, sender_user_id, text, source, via, via_token_id, via_token_name)
       VALUES ($1, $2, $3, 'x', 'person', $4, $5, $6)`,
      [crypto.randomUUID(), threadId, alice.id, via, id, name],
    );
  // The good rows go in.
  await insert("web", null, null);
  await insert("mcp", "t", "n");
  await insert(null, null, null);
  for (const [via, id, name] of [
    ["mcp", null, null],
    ["mcp", "t", null],
    ["mcp", null, "n"],
    ["web", "t", "n"],
    [null, "t", "n"],
    ["other", null, null],
  ]) {
    await expect(insert(via, id, name)).rejects.toThrow();
  }
});
