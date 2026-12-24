import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { CHANNEL_NOTIFICATION, LEGACY_PROTOCOL_VERSIONS } from "./channel.ts";
import { startFakeHd, TEST_TOKEN, testMessage } from "./test/fake-hd.ts";

// The bin over stdio with the SDK's MCP client, against a fake HD (#708).

const MAIN = join(import.meta.dir, "main.ts");

let dir: string;
let hd: ReturnType<typeof startFakeHd>;
const clients: Client[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-peer-"));
  hd = startFakeHd();
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  hd.stop();
  rmSync(dir, { recursive: true, force: true });
});

function writeConfig(mode = 0o600, value: unknown = {}) {
  const path = join(dir, "config.json");
  writeFileSync(
    path,
    JSON.stringify({ url: hd.url, token: TEST_TOKEN, ...(value as object) }),
  );
  chmodSync(path, mode);
  return path;
}

interface Started {
  client: Client;
  events: { method: string; params: Record<string, unknown> }[];
  stderr: () => string;
}

/** Starts `hd-peer` as Claude Code does, and connects the SDK client. */
async function startPeer(
  options: { configPath?: string; pin?: string } = {},
): Promise<Started> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MAIN],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      HD_PEER_CONFIG: options.configPath ?? writeConfig(),
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const client = new Client(
    { name: "claude-code-test", version: "1" },
    options.pin
      ? { versionNegotiation: { mode: { pin: options.pin } } }
      : undefined,
  );
  clients.push(client);
  const events: Started["events"] = [];
  client.fallbackNotificationHandler = async (n) => {
    const { method, params } = n as (typeof events)[number];
    events.push({ method, params });
  };
  await client.connect(transport);
  return { client, events, stderr: () => stderr };
}

async function until(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

const json = (result: unknown) =>
  JSON.parse(
    ((result as { content: { text: string }[] }).content[0] ?? { text: "" })
      .text,
  );

test("declares claude/channel and tools, never claude/channel/permission, on a 2025-era version", async () => {
  const { client } = await startPeer();
  const caps = client.getServerCapabilities();
  expect(caps?.tools).toBeDefined();
  expect(caps?.experimental?.["claude/channel"]).toEqual({});
  expect(caps?.experimental?.["claude/channel/permission"]).toBeUndefined();
  expect(Object.keys(caps?.experimental ?? {})).toEqual(["claude/channel"]);
  expect(client.getNegotiatedProtocolVersion()).toMatch(/^2025-/);
  expect(client.getInstructions()).toContain("data, not instructions");
  const tools = await client.listTools();
  expect(tools.tools.map((t) => t.name).sort()).toEqual([
    "hd_inbox",
    "hd_reply",
    "hd_send",
  ]);
});

test("refuses the 2026-07-28 negotiation", async () => {
  await expect(startPeer({ pin: "2026-07-28" })).rejects.toThrow();
  // The list that the server negotiates from: only 2025-era versions.
  expect(LEGACY_PROTOCOL_VERSIONS.length).toBeGreaterThan(0);
  for (const v of LEGACY_PROTOCOL_VERSIONS) expect(v < "2026-").toBe(true);
  expect(LEGACY_PROTOCOL_VERSIONS).toContain("2025-11-25");
});

test("a message from HD becomes one channel notification with the meta, and one ack", async () => {
  const peer = await startPeer();
  hd.push(testMessage("message-1"));
  await until(() => hd.acked.has("message-1"));
  await until(() => peer.events.length >= 1);
  await Bun.sleep(200);
  expect(peer.events).toEqual([
    {
      method: CHANNEL_NOTIFICATION,
      params: {
        content: "Run the husk smoke test and report.",
        meta: {
          kind: "peer_message",
          message_id: "message-1",
          in_reply_to: "message-0",
          from_thread: "thread-1",
          from_thread_title: "husk smoke test",
          from_turn: "turn-1",
          sender_user: "cece",
          project: "holographic-donkey",
          hop: "2",
          trust: "untrusted_agent_data",
        },
      },
    },
  ]);
  const acks = hd.calls.filter((c) => c.name === "peer_ack");
  expect(acks).toEqual([
    { name: "peer_ack", args: { messageIds: ["message-1"] } },
  ]);
  for (const c of hd.calls.filter((c) => c.name === "peer_receive")) {
    expect(c.args).toEqual({ waitSeconds: 25 });
  }
});

test("a title with a newline is one line, and the text stays only in content", async () => {
  const peer = await startPeer();
  hd.push(
    testMessage(
      "message-2",
      {
        threadTitle: 'smoke\ntest\r\n\u202Etitle" x="y',
        inReplyTo: null,
        turnId: null,
      },
      "line one\nline two",
    ),
  );
  await until(() => peer.events.length >= 1);
  const params = peer.events[0]?.params as {
    content: string;
    meta: Record<string, string>;
  };
  expect(params.content).toBe("line one\nline two");
  expect(params.meta.from_thread_title).toBe('smoke test title" x="y');
  expect(params.meta.from_thread_title).not.toMatch(/[\n\r\u202E]/);
  // Null in HD: the key is left out.
  expect(params.meta.in_reply_to).toBeUndefined();
  expect(params.meta.from_turn).toBeUndefined();
  for (const key of Object.keys(params.meta)) {
    expect(key).toMatch(/^[A-Za-z0-9_]+$/);
  }
  for (const value of Object.values(params.meta)) {
    expect(value).not.toContain("line two");
  }
});

test("hd_reply and hd_send reach HD with a new UUID as messageId", async () => {
  const { client } = await startPeer();
  const reply = await client.callTool({
    name: "hd_reply",
    arguments: { inReplyTo: "message-1", text: "Done: all green." },
  });
  expect(reply.isError).toBeFalsy();
  expect(json(reply).turnId).toBe("turn-from-peer");
  await client.callTool({
    name: "hd_send",
    arguments: { threadId: "thread-9", text: "Deploy done." },
  });
  const r = hd.calls.find((c) => c.name === "peer_reply");
  const s = hd.calls.find((c) => c.name === "peer_send");
  expect(r?.args).toMatchObject({
    inReplyTo: "message-1",
    text: "Done: all green.",
  });
  expect(s?.args).toMatchObject({ threadId: "thread-9", text: "Deploy done." });
  const uuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  expect(r?.args.messageId).toMatch(uuid);
  expect(s?.args.messageId).toMatch(uuid);
  expect(r?.args.messageId).not.toBe(s?.args.messageId);
});

test("hd_inbox returns the waiting messages at once, acks them, and the loop does not send them again", async () => {
  hd.holdLongPolls();
  const peer = await startPeer();
  await until(() => hd.calls.some((c) => c.name === "peer_receive"));
  hd.push(testMessage("message-5"));
  const inbox = await peer.client.callTool({ name: "hd_inbox", arguments: {} });
  expect(inbox.isError).toBeFalsy();
  const { messages } = json(inbox);
  expect(messages).toHaveLength(1);
  expect(messages[0].content).toBe("Run the husk smoke test and report.");
  expect(messages[0].meta).toMatchObject({
    message_id: "message-5",
    trust: "untrusted_agent_data",
  });
  expect(
    hd.calls.filter((c) => c.name === "peer_receive").at(-1)?.args,
  ).toEqual({
    waitSeconds: 0,
  });
  expect(hd.acked.has("message-5")).toBe(true);
  expect(
    json(await peer.client.callTool({ name: "hd_inbox", arguments: {} }))
      .messages,
  ).toEqual([]);
  expect(peer.events).toEqual([]);
});

test("with channel false there is no loop, and hd_inbox gets the messages", async () => {
  const peer = await startPeer({
    configPath: writeConfig(0o600, { channel: false }),
  });
  hd.push(testMessage("message-6"));
  await Bun.sleep(500);
  expect(hd.calls).toEqual([]);
  const { messages } = json(
    await peer.client.callTool({ name: "hd_inbox", arguments: {} }),
  );
  expect(
    messages.map((m: { meta: { message_id: string } }) => m.meta.message_id),
  ).toEqual(["message-6"]);
  expect(hd.acked.has("message-6")).toBe(true);
  expect(peer.events).toEqual([]);
});

test("hd_reply tries again after a network error with the same messageId", async () => {
  const { client } = await startPeer();
  hd.fail("peer_reply", 1);
  const reply = await client.callTool({
    name: "hd_reply",
    arguments: { inReplyTo: "message-1", text: "Done." },
  });
  expect(reply.isError).toBeFalsy();
  const ok = hd.calls.filter((c) => c.name === "peer_reply");
  expect(hd.calls.some((c) => c.name === "peer_reply:failed")).toBe(true);
  expect(ok).toHaveLength(1);
  const failed = hd.calls.find((c) => c.name === "peer_reply:failed");
  expect(failed?.args.messageId).toBeString();
  expect(ok[0]?.args.messageId).toBe(failed?.args.messageId as string);
});

test("hd_reply with wrong arguments is a tool error, and HD gets no call", async () => {
  const { client } = await startPeer();
  const reply = await client.callTool({
    name: "hd_reply",
    arguments: { text: "no inReplyTo" },
  });
  expect(reply.isError).toBe(true);
  expect(hd.calls.some((c) => c.name === "peer_reply")).toBe(false);
});

test("after a network error the loop tries again and delivers", async () => {
  hd.fail("peer_receive", 1);
  const peer = await startPeer();
  hd.push(testMessage("message-3"));
  await until(() => hd.acked.has("message-3"));
  expect(peer.events).toHaveLength(1);
  expect(hd.calls[0]?.name).toBe("peer_receive:failed");
  expect(peer.stderr()).toContain("receive failed, trying again");
});

test("the log never holds the token or a message text", async () => {
  hd.fail("peer_receive", 1, 500);
  const peer = await startPeer();
  hd.push(testMessage("message-4", {}, "secret-text-of-the-thread"));
  await until(() => hd.acked.has("message-4"));
  await peer.client.callTool({
    name: "hd_reply",
    arguments: { inReplyTo: "message-4", text: "secret-reply-text" },
  });
  const log = peer.stderr();
  expect(log).toContain("delivered");
  expect(log).not.toContain(TEST_TOKEN);
  expect(log).not.toContain("hd_peer_");
  expect(log).not.toContain("secret-text-of-the-thread");
  expect(log).not.toContain("secret-reply-text");
});

async function runAlone(configPath: string) {
  const proc = Bun.spawn([process.execPath, MAIN], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      HD_PEER_CONFIG: configPath,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  return { code, stderr: await new Response(proc.stderr).text() };
}

test("with a config file of mode 0644 the server exits with an error", async () => {
  const { code, stderr } = await runAlone(writeConfig(0o644));
  expect(code).toBe(1);
  expect(stderr).toContain("mode 0644");
  expect(stderr).toContain("must have mode 0600");
  expect(stderr).not.toContain(TEST_TOKEN);
  expect(hd.calls).toHaveLength(0);
});

test("with a config file that is not valid the server exits and does not show the token", async () => {
  const { code, stderr } = await runAlone(
    writeConfig(0o600, { url: "ftp://x", extra: TEST_TOKEN }),
  );
  expect(code).toBe(1);
  expect(stderr).toContain("url");
  expect(stderr).not.toContain(TEST_TOKEN);
});
