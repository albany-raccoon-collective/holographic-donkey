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
  DISCORD_INVITE_PERMISSIONS,
  DISCORD_READ_TOOLS,
  DISCORD_SEND_TOOLS,
  NO_MESSAGE_CONTENT_NOTE,
  NOT_ON_ALLOWLIST,
} from "./discord.ts";
import {
  INTEGRATION_NOT_AVAILABLE,
  INTEGRATION_NOT_AVAILABLE_CODE,
  UPSTREAM_FAILED_CODE,
} from "./integrations.ts";
import {
  ANNOUNCE,
  BOT_ID,
  BOT_TOKEN,
  CATEGORY,
  DM,
  FakeDiscord,
  FORUM,
  GUILD_ID,
  HIDDEN,
  IN_CATEGORY,
  LISTED,
  THREAD_IN_LISTED,
  THREAD_IN_UNLISTED,
  UNLISTED,
  USER_ID,
  userMessage,
  VOICE,
} from "./test/fake-discord.ts";
import {
  type ActiveUser,
  activeUser,
  addHost,
  type Harness,
  hostSocket,
  reauth,
  startServer,
  until,
} from "./test/harness.ts";

// The Discord integration (#496): the admin's bot token, the project's
// channel allowlist, and HD's own Discord tools on the gateway path of #495,
// with a local fake of the Discord API (no network).

let h: Harness;
let discord: FakeDiscord;
afterEach(async () => {
  await h?.close();
  discord?.stop();
});

const REPO = "scratch-org/scratch-repo";
const PERMISSIONS = String(1024 + 2048 + 65536 + 2 ** 38);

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
 * admin sets the bot token (unless `bot` is false). alice owns project P
 * with thread S, shared with bob. P lists discord in read-only mode unless
 * `write` is set, and its allowlist is [LISTED] unless `channels` is false.
 */
async function fixture(
  options: {
    write?: boolean;
    bot?: boolean;
    project?: boolean;
    channels?: boolean;
  } = {},
) {
  hostFrames = [];
  discord = new FakeDiscord().start();
  h = await startServer({
    integrations: { discord: { apiUrl: discord.apiUrl } },
  });
  const admin = await activeUser(h, "admin", { admin: true });
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  for (const user of [alice, bob]) {
    await user.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: `sk-ant-api03-test-token-not-real-${user.id.slice(0, 4)}`,
    });
  }
  if (options.bot !== false) {
    const put = await admin.client.req(
      "PUT",
      "/api/admin/integrations/discord",
      { botToken: BOT_TOKEN },
    );
    expect(put.status).toBe(200);
  }
  const p = await connectGithub(alice, "alice-gh", REPO);
  if (options.project !== false) {
    const put = await alice.client.req(
      "PUT",
      `/api/projects/${p}/integrations`,
      { integrations: [{ name: "discord", write: options.write === true }] },
    );
    expect(put.status).toBe(200);
  }
  if (options.channels !== false && options.bot !== false) {
    const put = await alice.client.req(
      "PUT",
      `/api/projects/${p}/integrations/discord/channels`,
      { channelIds: [LISTED] },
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
      "discord",
    );
  const tool = (
    turn: { huskId: string; turnId: string },
    name: string,
    args: Record<string, unknown> = {},
  ) => rpc(turn.huskId, turn.turnId, "tools/call", { name, arguments: args });
  return { admin, alice, bob, p, s, host, rpc, tool };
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

// biome-ignore lint/suspicious/noExplicitAny: a tool result
const toolJson = (response: HuskMcpResult["response"]): any =>
  JSON.parse(toolText(response));

const refused = (response: HuskMcpResult["response"]) => {
  const answer = answerOf(response);
  expect(answer.result?.isError).toBe(true);
  return answer.result.content[0].text as string;
};

const audits = (action: string) =>
  h.db.query<{ actor_user_id: string; details: Record<string, unknown> }>(
    "SELECT actor_user_id, details FROM audit_log WHERE action = $1 ORDER BY id",
    [action],
  );

const posts = () =>
  discord.requests.filter(
    (r) => r.method === "POST" && /\/messages$/.test(r.path),
  );

const messageReads = () =>
  discord.requests.filter(
    (r) => r.method === "GET" && /\/messages(\?|$)/.test(r.path),
  );

test("the admin sets the bot token: one check with /users/@me, sealed at rest, and no answer gives it back", async () => {
  const { admin, alice } = await fixture({ bot: false, channels: false });
  // Not set yet.
  let list = await alice.client.req("GET", "/api/integrations");
  expect(list.body.integrations.at(-1)).toEqual({
    name: "discord",
    available: false,
  });
  expect(
    (await admin.client.req("GET", "/api/admin/integrations/discord")).body,
  ).toEqual({ configured: false });

  const put = await admin.client.req("PUT", "/api/admin/integrations/discord", {
    botToken: BOT_TOKEN,
  });
  expect(put.status).toBe(200);
  const expected = {
    configured: true,
    botUserId: BOT_ID,
    botName: "hd-test-bot",
    inviteUrl: `https://discord.com/oauth2/authorize?client_id=${BOT_ID}&scope=bot&permissions=${PERMISSIONS}`,
  };
  expect(put.body).toEqual(expected);
  expect(DISCORD_INVITE_PERMISSIONS).toBe(PERMISSIONS);
  expect(discord.to("GET", "/users/@me").map((r) => r.authorization)).toEqual([
    `Bot ${BOT_TOKEN}`,
  ]);
  expect(
    (await admin.client.req("GET", "/api/admin/integrations/discord")).body,
  ).toEqual(expected);
  list = await alice.client.req("GET", "/api/integrations");
  expect(list.body.integrations.at(-1)).toEqual({
    name: "discord",
    available: true,
  });
  const row = JSON.stringify(await h.db.query("SELECT * FROM discord_bot"));
  expect(row).toContain('"token_sealed":"v1.');
  expect(row).not.toContain(BOT_TOKEN);

  const del = await admin.client.req(
    "DELETE",
    "/api/admin/integrations/discord",
  );
  expect(del.status).toBe(204);
  expect(
    (await admin.client.req("GET", "/api/admin/integrations/discord")).body,
  ).toEqual({ configured: false });
  expect(await h.db.query("SELECT * FROM discord_bot")).toEqual([]);
  expect((await audits("integration.discord-token-set")).length).toBe(1);
  expect(
    (await audits("integration.discord-token-removed")).map((r) => [
      r.actor_user_id,
      r.details,
    ]),
  ).toEqual([[admin.id, { integration: "discord" }]]);
});

test("a token that Discord refuses, or that is not a bot's, gets 400 with no token in the answer, and nothing is stored", async () => {
  const { admin } = await fixture({ bot: false, channels: false });
  const wrong = "discord-wrong-test-token-not-real";
  const refusedPut = await admin.client.req(
    "PUT",
    "/api/admin/integrations/discord",
    { botToken: wrong },
  );
  expect(refusedPut.status).toBe(400);
  expect(refusedPut.body.error.message).toBe("Discord refused the bot token.");
  expect(JSON.stringify(refusedPut.body)).not.toContain(wrong);
  discord.isBot = false;
  const user = await admin.client.req(
    "PUT",
    "/api/admin/integrations/discord",
    {
      botToken: BOT_TOKEN,
    },
  );
  expect(user.status).toBe(400);
  expect(JSON.stringify(user.body)).not.toContain(BOT_TOKEN);
  expect(await h.db.query("SELECT * FROM discord_bot")).toEqual([]);
  expect(await audits("integration.discord-token-set")).toEqual([]);
  expect(h.lines.join("\n")).not.toContain(wrong);
});

test("the bot routes are admin only, and each write needs recent authentication", async () => {
  const { admin, alice } = await fixture({ bot: false, channels: false });
  for (const [method, body] of [
    ["GET", undefined],
    ["PUT", { botToken: BOT_TOKEN }],
    ["DELETE", undefined],
  ] as const) {
    const reply = await alice.client.req(
      method,
      "/api/admin/integrations/discord",
      body,
    );
    expect({ method, status: reply.status }).toEqual({ method, status: 403 });
  }
  h.advance(60 * 60_000);
  for (const [method, body] of [
    ["PUT", { botToken: BOT_TOKEN }],
    ["DELETE", undefined],
  ] as const) {
    const reply = await admin.client.req(
      method,
      "/api/admin/integrations/discord",
      body,
    );
    expect({ method, code: reply.body?.error?.code }).toEqual({
      method,
      code: "reauth-required",
    });
  }
  expect(
    (await admin.client.req("GET", "/api/admin/integrations/discord")).status,
  ).toBe(200);
  expect(discord.requests).toEqual([]);
  await reauth(h, admin);
  expect(
    (
      await admin.client.req("PUT", "/api/admin/integrations/discord", {
        botToken: BOT_TOKEN,
      })
    ).status,
  ).toBe(200);
});

test("the owner sets the allowlist with reauth; the server reads each channel one time and refuses an unknown channel, a DM, or a hidden one", async () => {
  const { alice, bob, p } = await fixture({ channels: false });
  const path = `/api/projects/${p}/integrations/discord/channels`;
  expect((await alice.client.req("GET", path)).body).toEqual({ channels: [] });
  // Only the owner, also for GET.
  await reauth(h, bob);
  expect((await bob.client.req("GET", path)).status).toBe(404);
  expect(
    (await bob.client.req("PUT", path, { channelIds: [LISTED] })).status,
  ).toBe(404);
  // Each write needs recent authentication.
  h.advance(60 * 60_000);
  expect(
    (await alice.client.req("PUT", path, { channelIds: [LISTED] })).body.error
      .code,
  ).toBe("reauth-required");
  await reauth(h, alice);
  discord.requests.length = 0;
  for (const [id, text] of [
    ["111111111111111111", "does not exist"],
    [HIDDEN, "cannot see"],
    [DM, "direct message"],
    [CATEGORY, "not a text or announcement channel"],
    [VOICE, "not a text or announcement channel"],
    [FORUM, "not a text or announcement channel"],
    [THREAD_IN_LISTED, "not a text or announcement channel"],
  ] as const) {
    const reply = await alice.client.req("PUT", path, {
      channelIds: [LISTED, id],
    });
    expect({ id, status: reply.status }).toEqual({ id, status: 400 });
    expect(reply.body.error.message).toContain(text);
  }
  for (const bad of [
    { channelIds: ["../guilds/1"] },
    { channelIds: [LISTED, LISTED] },
    {
      channelIds: Array.from(
        { length: 51 },
        (_, i) => `1${String(i).padStart(17, "0")}`,
      ),
    },
  ]) {
    expect((await alice.client.req("PUT", path, bad)).status).toBe(400);
  }
  expect((await alice.client.req("GET", path)).body).toEqual({ channels: [] });
  discord.requests.length = 0;
  const put = await alice.client.req("PUT", path, {
    channelIds: [LISTED, ANNOUNCE],
  });
  expect(put.status).toBe(200);
  const channels = [
    { id: LISTED, name: "general", guildId: GUILD_ID },
    { id: ANNOUNCE, name: "news", guildId: GUILD_ID },
  ];
  expect(put.body).toEqual({ channels });
  expect(discord.requests.map((r) => r.path)).toEqual([
    `/channels/${LISTED}`,
    `/channels/${ANNOUNCE}`,
  ]);
  expect((await alice.client.req("GET", path)).body).toEqual({ channels });
  expect(
    (await audits("integration.discord-channels-changed")).map(
      (r) => r.details,
    ),
  ).toEqual([
    {
      integration: "discord",
      projectId: p,
      channelIds: `${LISTED},${ANNOUNCE}`,
    },
  ]);
});

test("with no bot, the allowlist cannot get a channel", async () => {
  const { alice, p } = await fixture({ bot: false, channels: false });
  const reply = await alice.client.req(
    "PUT",
    `/api/projects/${p}/integrations/discord/channels`,
    { channelIds: [LISTED] },
  );
  expect(reply.status).toBe(409);
});

// One test for each option set, so that each gets its own timeout (#1101).
test.each(
  [{ bot: false }, { project: false }, { channels: false }, {}].map(
    (options) =>
      [
        Object.keys(options).length === 0
          ? "all on"
          : `${Object.keys(options)[0]} off`,
        options,
      ] as const,
  ),
)(
  "Discord is used only with the bot, the project's discord entry, and a non-empty allowlist; turn.start names it only then (%s)",
  async (_case, options) => {
    const { alice, s, host, rpc, tool } = await fixture(options);
    const a = await runningTurn(alice, s);
    await until(() => host.starts.some((x) => x.turnId === a.turnId));
    const start = host.starts.find((x) => x.turnId === a.turnId);
    const on = Object.keys(options).length === 0;
    if (on) {
      expect(start?.integrations).toEqual(["discord"]);
      expect(toolJson(await tool(a, "discord_list_channels")).channels).toEqual(
        [{ id: LISTED, name: "general", guildId: GUILD_ID }],
      );
    } else {
      expect({ options, has: "integrations" in (start ?? {}) }).toEqual({
        options,
        has: false,
      });
      for (const method of ["initialize", "tools/list"]) {
        expect(
          answerOf(await rpc(a.huskId, a.turnId, method, {})).error,
        ).toEqual({
          code: INTEGRATION_NOT_AVAILABLE_CODE,
          message: INTEGRATION_NOT_AVAILABLE,
        });
      }
      expect(
        answerOf(await tool(a, "discord_read_messages", { channelId: LISTED }))
          .error.message,
      ).toBe(INTEGRATION_NOT_AVAILABLE);
      expect(messageReads()).toEqual([]);
    }
    await h.close();
    discord.stop();
  },
);

test("a call with no running turn gets no-active-turn, and nothing reaches Discord", async () => {
  const { alice, s, host, rpc, tool } = await fixture({ write: true });
  const a = await runningTurn(alice, s);
  await finish(host, a.huskId, a.turnId);
  discord.requests.length = 0;
  const noTurn: HuskMcpResult["response"] = {
    ok: false,
    error: {
      code: "no-active-turn",
      message: "No turn is running in this husk.",
    },
  };
  expect(await tool(a, "discord_read_messages", { channelId: LISTED })).toEqual(
    noTurn,
  );
  expect(
    await tool(a, "discord_send_message", { channelId: LISTED, content: "hi" }),
  ).toEqual(noTurn);
  expect(await rpc(a.huskId, a.turnId, "initialize", {})).toEqual(noTurn);
  expect(discord.requests).toEqual([]);
});

test("a call for a channel that is not on the allowlist fails, also for a thread whose parent_id is not listed", async () => {
  const { alice, s, tool } = await fixture({ write: true });
  discord.messages.set(LISTED, [userMessage("700000000000000001", "hello")]);
  discord.messages.set(THREAD_IN_LISTED, [
    userMessage("700000000000000002", "in a thread"),
  ]);
  discord.messages.set(UNLISTED, [userMessage("700000000000000003", "plans")]);
  discord.messages.set(THREAD_IN_UNLISTED, [
    userMessage("700000000000000004", "more plans"),
  ]);
  const a = await runningTurn(alice, s);
  discord.requests.length = 0;

  for (const [name, args] of [
    ["discord_read_messages", { channelId: UNLISTED }],
    ["discord_read_messages", { channelId: THREAD_IN_UNLISTED }],
    ["discord_read_messages", { channelId: HIDDEN }],
    ["discord_read_thread", { threadId: THREAD_IN_UNLISTED }],
    ["discord_read_thread", { threadId: UNLISTED }],
    ["discord_send_message", { channelId: UNLISTED, content: "x" }],
    ["discord_send_message", { channelId: THREAD_IN_UNLISTED, content: "x" }],
    [
      "discord_reply",
      {
        channelId: THREAD_IN_UNLISTED,
        messageId: "700000000000000004",
        content: "x",
      },
    ],
  ] as const) {
    const response = await tool(a, name, args);
    expect({ name, args, text: refused(response) }).toEqual({
      name,
      args,
      text: NOT_ON_ALLOWLIST,
    });
    expect(JSON.stringify(response)).not.toContain("plans");
  }
  // The gateway read only the channels, to find each parent_id.
  expect(messageReads()).toEqual([]);
  expect(posts()).toEqual([]);
  expect(discord.requests.every((r) => /^\/channels\/\d+$/.test(r.path))).toBe(
    true,
  );

  // A listed channel, and a thread whose parent is listed, work.
  expect(
    toolJson(await tool(a, "discord_read_messages", { channelId: LISTED }))
      .messages[0].content,
  ).toBe("hello");
  expect(
    toolJson(
      await tool(a, "discord_read_thread", { threadId: THREAD_IN_LISTED }),
    ).messages[0].content,
  ).toBe("in a thread");
  expect(
    toolJson(
      await tool(a, "discord_send_message", {
        channelId: THREAD_IN_LISTED,
        content: "hi thread",
      }),
    ).sent,
  ).toBe(true);
  expect(posts().map((r) => r.path)).toEqual([
    `/channels/${THREAD_IN_LISTED}/messages`,
  ]);
  // An ID that is not a snowflake never goes into a path: the arguments
  // check refuses it before any request.
  const before = discord.requests.length;
  for (const [name, args] of [
    ["discord_read_messages", { channelId: "../users/@me" }],
    ["discord_read_messages", { channelId: `${LISTED}/messages` }],
    ["discord_read_messages", { channelId: LISTED, before: "../x" }],
    ["discord_read_thread", { threadId: "1234" }],
    ["discord_send_message", { channelId: "../users/@me", content: "x" }],
    [
      "discord_reply",
      { channelId: LISTED, messageId: "../../users/@me", content: "x" },
    ],
  ] as const) {
    expect({ name, args, text: refused(await tool(a, name, args)) }).toEqual({
      name,
      args,
      text: expect.stringMatching(/^The arguments are not valid/),
    });
  }
  expect(discord.requests.length).toBe(before);
});

test("a channel whose parent_id is an allowlisted category is no thread, so it is not allowed", async () => {
  const { alice, p, s, tool } = await fixture({ write: true });
  // The PUT refuses a category, so the row goes in directly: the gateway
  // must refuse also with such a row, such as one from before the PUT check.
  await h.db.query(
    "INSERT INTO project_discord_channels (project_id, channel_id, name, guild_id) VALUES ($1, $2, $3, $4)",
    [p, CATEGORY, "a category", GUILD_ID],
  );
  discord.messages.set(IN_CATEGORY, [
    userMessage("700000000000000009", "category words"),
  ]);
  const a = await runningTurn(alice, s);
  discord.requests.length = 0;
  for (const [name, args] of [
    ["discord_read_messages", { channelId: IN_CATEGORY }],
    ["discord_read_thread", { threadId: IN_CATEGORY }],
    ["discord_send_message", { channelId: IN_CATEGORY, content: "x" }],
  ] as const) {
    const response = await tool(a, name, args);
    expect({ name, text: refused(response) }).toEqual({
      name,
      text: NOT_ON_ALLOWLIST,
    });
    expect(JSON.stringify(response)).not.toContain("category words");
  }
  expect(messageReads()).toEqual([]);
  expect(posts()).toEqual([]);
});

test("in read-only mode, tools/list has no send tools, and a send tools/call fails with nothing sent", async () => {
  const { alice, s, rpc, tool } = await fixture();
  const a = await runningTurn(alice, s);
  const init = answerOf(
    await rpc(a.huskId, a.turnId, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    }),
  );
  expect(init.result.protocolVersion).toBe("2025-11-25");
  expect(init.result.capabilities.tools).toBeDefined();
  const list = answerOf(await rpc(a.huskId, a.turnId, "tools/list"));
  expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(
    DISCORD_READ_TOOLS,
  );
  for (const [name, args] of [
    ["discord_send_message", { channelId: LISTED, content: "hi" }],
    [
      "discord_reply",
      { channelId: LISTED, messageId: "700000000000000001", content: "hi" },
    ],
  ] as const) {
    expect(refused(await tool(a, name, args))).toBe(
      "The project uses discord in read-only mode, and this tool is not on the read list. The project owner can turn on writes.",
    );
  }
  expect(posts()).toEqual([]);
  expect(
    (await audits("integration.call")).map((r) => r.details.status),
  ).toEqual(["refused", "refused"]);
});

test("with writes on, tools/list has the send tools too", async () => {
  const { alice, s, rpc } = await fixture({ write: true });
  const a = await runningTurn(alice, s);
  const list = answerOf(await rpc(a.huskId, a.turnId, "tools/list"));
  expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([
    ...DISCORD_READ_TOOLS,
    ...DISCORD_SEND_TOOLS,
  ]);
});

test("a sent message and a reply have allowed_mentions.parse empty, so no one gets a ping", async () => {
  const { alice, s, tool } = await fixture({ write: true });
  const a = await runningTurn(alice, s);
  const content = "@everyone <@&123456789012345678> <@500000000000000001> look";
  toolJson(
    await tool(a, "discord_send_message", { channelId: LISTED, content }),
  );
  toolJson(
    await tool(a, "discord_reply", {
      channelId: LISTED,
      messageId: "700000000000000001",
      content,
    }),
  );
  const bodies = posts().map((r) => r.body);
  expect(bodies).toEqual([
    { content, allowed_mentions: { parse: [] } },
    {
      content,
      allowed_mentions: { parse: [], replied_user: false },
      message_reference: {
        message_id: "700000000000000001",
        channel_id: LISTED,
        fail_if_not_exists: true,
      },
    },
  ]);
});

test("on 429 the gateway waits retry_after and sends one time again; a second 429 or a long wait gives the upstream-failed error", async () => {
  const { alice, s, tool } = await fixture({ write: true });
  discord.messages.set(LISTED, [userMessage("700000000000000001", "hello")]);
  const a = await runningTurn(alice, s);
  const read = () => tool(a, "discord_read_messages", { channelId: LISTED });

  discord.requests.length = 0;
  discord.rateLimited = 1;
  expect(toolJson(await read()).messages.length).toBe(1);
  expect(messageReads().length).toBe(2);

  discord.requests.length = 0;
  discord.rateLimited = 2;
  let answer = answerOf(await read());
  expect(answer.error.code).toBe(UPSTREAM_FAILED_CODE);
  expect(answer.error.message).toContain("HTTP 429");
  expect(messageReads().length).toBe(2);
  discord.rateLimited = 0;

  // A wait over 5 s is not taken: no second request.
  discord.requests.length = 0;
  discord.rateLimited = 1;
  discord.retryAfter = 30;
  const started = Date.now();
  answer = answerOf(await read());
  expect(answer.error.code).toBe(UPSTREAM_FAILED_CODE);
  expect(messageReads().length).toBe(1);
  expect(Date.now() - started).toBeLessThan(5_000);

  // A send is also sent one time again, and only one time.
  discord.requests.length = 0;
  discord.retryAfter = 0.01;
  discord.rateLimited = 2;
  expect(
    answerOf(
      await tool(a, "discord_send_message", {
        channelId: LISTED,
        content: "x",
      }),
    ).error.code,
  ).toBe(UPSTREAM_FAILED_CODE);
  expect(posts().length).toBe(2);
});

test("a read with empty text from other users says one time that the bot has no Message Content intent", async () => {
  const { alice, s, tool } = await fixture();
  const a = await runningTurn(alice, s);
  const read = () => tool(a, "discord_read_messages", { channelId: LISTED });
  discord.messages.set(LISTED, [
    userMessage("700000000000000001", ""),
    userMessage("700000000000000002", ""),
  ]);
  const hidden = toolText(await read());
  expect(hidden.split(NO_MESSAGE_CONTENT_NOTE).length).toBe(2);
  // The bot's own empty message, or a file with no text, is no sign.
  discord.messages.set(LISTED, [
    userMessage("700000000000000003", "", {
      author: { id: BOT_ID, username: "hd-test-bot", bot: true },
    }),
    userMessage("700000000000000004", "", { attachments: [{ id: "1" }] }),
    userMessage("700000000000000005", "text"),
  ]);
  expect(toolText(await read())).not.toContain(NO_MESSAGE_CONTENT_NOTE);
});

test("each tools/call gets one integration.call audit row with the tool, channel, turn, and sender, and never the message text", async () => {
  const { alice, bob, s, host, tool } = await fixture({ write: true });
  discord.messages.set(THREAD_IN_LISTED, [
    userMessage("700000000000000002", "thread words"),
  ]);
  const a = await runningTurn(alice, s);
  await tool(a, "discord_send_message", {
    channelId: LISTED,
    content: "secret words",
  });
  await finish(host, a.huskId, a.turnId);
  const b = await runningTurn(bob, s);
  await tool(b, "discord_read_thread", { threadId: THREAD_IN_LISTED });
  await tool(b, "discord_read_messages", { channelId: UNLISTED });
  const rows = await audits("integration.call");
  expect(rows.map((r) => [r.actor_user_id, r.details])).toEqual([
    [
      alice.id,
      {
        integration: "discord",
        tool: "discord_send_message",
        channelId: LISTED,
        discordThreadId: null,
        threadId: s,
        turnId: a.turnId,
        huskId: a.huskId,
        status: "ok",
      },
    ],
    [
      bob.id,
      {
        integration: "discord",
        tool: "discord_read_thread",
        channelId: LISTED,
        discordThreadId: THREAD_IN_LISTED,
        threadId: s,
        turnId: b.turnId,
        huskId: b.huskId,
        status: "ok",
      },
    ],
    [
      bob.id,
      {
        integration: "discord",
        tool: "discord_read_messages",
        channelId: UNLISTED,
        discordThreadId: null,
        threadId: s,
        turnId: b.turnId,
        huskId: b.huskId,
        status: "refused",
      },
    ],
  ]);
  const text = JSON.stringify(await h.db.query("SELECT * FROM audit_log"));
  expect(text).not.toContain("secret words");
  expect(text).not.toContain("thread words");
});

test("the bot token never reaches the host agent, a husk, a log, a turn event, an audit row, Redis, an error text, or an API answer", async () => {
  const { admin, alice, p, s, rpc, tool } = await fixture({ write: true });
  discord.messages.set(LISTED, [
    userMessage("700000000000000001", ""),
    userMessage("700000000000000002", "hello"),
  ]);
  const a = await runningTurn(alice, s);
  const answers: unknown[] = [];
  const keep = async (response: Promise<HuskMcpResult["response"]>) => {
    answers.push(await response);
  };
  await keep(rpc(a.huskId, a.turnId, "initialize", {}));
  await keep(rpc(a.huskId, a.turnId, "tools/list"));
  await keep(tool(a, "discord_list_channels"));
  await keep(tool(a, "discord_read_messages", { channelId: LISTED }));
  await keep(tool(a, "discord_read_thread", { threadId: THREAD_IN_LISTED }));
  await keep(tool(a, "discord_read_messages", { channelId: UNLISTED }));
  await keep(
    tool(a, "discord_send_message", { channelId: LISTED, content: "x" }),
  );
  await keep(
    tool(a, "discord_reply", {
      channelId: LISTED,
      messageId: USER_ID,
      content: "x",
    }),
  );
  await keep(tool(a, "discord_send_message", { channelId: LISTED }));
  await keep(tool(a, "no_such_tool"));
  // Error paths: a 429, an echo of the token, and a revoked token.
  discord.rateLimited = 2;
  await keep(tool(a, "discord_read_messages", { channelId: LISTED }));
  discord.echoToken = true;
  const echoed = answerOf(
    await tool(a, "discord_read_messages", { channelId: LISTED }),
  );
  answers.push(echoed);
  expect(echoed.error.code).toBe(UPSTREAM_FAILED_CODE);
  expect(echoed.error.message).toContain("dropped");
  await keep(tool(a, "discord_read_thread", { threadId: THREAD_IN_UNLISTED }));
  discord.echoToken = false;
  discord.tokens.clear();
  await keep(tool(a, "discord_read_messages", { channelId: LISTED }));
  // The routes, also their errors.
  const api: unknown[] = [];
  api.push(
    (await admin.client.req("GET", "/api/admin/integrations/discord")).body,
  );
  api.push((await alice.client.req("GET", "/api/integrations")).body);
  api.push(
    (
      await alice.client.req(
        "GET",
        `/api/projects/${p}/integrations/discord/channels`,
      )
    ).body,
  );
  api.push(
    (
      await alice.client.req(
        "PUT",
        `/api/projects/${p}/integrations/discord/channels`,
        {
          channelIds: [LISTED],
        },
      )
    ).body,
  );
  discord.tokens.add(BOT_TOKEN);
  discord.rateLimited = 2;
  api.push(
    (
      await admin.client.req("PUT", "/api/admin/integrations/discord", {
        botToken: BOT_TOKEN,
      })
    ).body,
  );
  api.push(
    (
      await admin.client.req("PUT", "/api/admin/integrations/discord", {
        botToken: BOT_TOKEN,
        extra: 1,
      })
    ).body,
  );

  // The calls reached Discord with the token, so the checks mean something.
  expect(
    discord.requests.filter((r) => r.authorization === `Bot ${BOT_TOKEN}`)
      .length,
  ).toBeGreaterThan(8);
  expect(posts().length).toBe(2);
  const places = {
    hostFrames: hostFrames.join("\n"),
    answers: JSON.stringify(answers),
    api: JSON.stringify(api),
    logs: h.lines.join("\n"),
    events: JSON.stringify(await h.db.query("SELECT * FROM turn_events")),
    audit: JSON.stringify(await h.db.query("SELECT * FROM audit_log")),
    kv: h.kvWrites.join("\n"),
    bot: JSON.stringify(await h.db.query("SELECT * FROM discord_bot")),
  };
  expect(hostFrames.length).toBeGreaterThan(10);
  expect(h.lines.length).toBeGreaterThan(5);
  for (const [place, text] of Object.entries(places)) {
    expect({ place, found: text.includes(BOT_TOKEN) }).toEqual({
      place,
      found: false,
    });
  }
  expect(places.bot).toContain('"token_sealed":"v1.');
});
