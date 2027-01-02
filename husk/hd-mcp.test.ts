import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IntegrationNameSchema } from "../packages/protocol/src/host-protocol.ts";

// `hd-mcp --server <name>` (#494) against a fake relay on a Unix socket. The
// fake relay records each `POST /mcp` body as text, with its x-hd-turn-id
// header, and answers each request with its method. The host agent tests in apps/host-agent run hd-mcp against
// the real relay bridge.

const SCRIPT = join(import.meta.dir, "hd-mcp.mjs");
const dir = mkdtempSync(join(tmpdir(), "hd-mcp-test-"));
const socket = join(dir, "relay.sock");
const bodies: string[] = [];
// The x-hd-turn-id header of each body in `bodies`, or null.
const turns: (string | null)[] = [];
let server: Server;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      bodies.push(text);
      const turn = req.headers["x-hd-turn-id"];
      turns.push(typeof turn === "string" ? turn : null);
      const message = JSON.parse(text) as { id?: number; method: string };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          "id" in message
            ? {
                ok: true,
                answer: {
                  jsonrpc: "2.0",
                  id: message.id,
                  result: { method: message.method },
                },
              }
            : { ok: true },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Runs `hd-mcp` with `args`, `stdin`, and the extra `env`, and gives the
 * relay bodies it sent with their turn headers.
 */
async function hdMcp(
  args: string[],
  stdin = "",
  env: Record<string, string> = {},
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  bodies: string[];
  turns: (string | null)[];
}> {
  bodies.length = 0;
  turns.length = 0;
  const proc = Bun.spawn(["node", SCRIPT, ...args], {
    env: { PATH: process.env.PATH ?? "", HD_RELAY_SOCKET: socket, ...env },
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr, bodies: [...bodies], turns: [...turns] };
}

const initialize =
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}';
const initialized = '{"jsonrpc":"2.0","method":"notifications/initialized"}';

test("hd-mcp accepts hd and each IntegrationNameSchema name, and its list is the same list", async () => {
  const run = await hdMcp(["--server", "bogus"]);
  expect(run.code).toBe(2);
  expect(run.bodies).toEqual([]);
  const listed = /The servers are: ([^.]*)\./.exec(run.stderr)?.[1];
  expect(listed?.split(", ")).toEqual(["hd", ...IntegrationNameSchema.options]);
});

for (const name of IntegrationNameSchema.options) {
  test(`hd-mcp --server ${name} starts, and each message names the server ${name}`, async () => {
    const run = await hdMcp(
      ["--server", name],
      `${initialize}\n${initialized}\n`,
    );
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    expect(JSON.parse(run.stdout)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { method: "initialize" },
    });
    // The two messages run at the same time, so their order can differ.
    const sent = run.bodies.map((b) => JSON.parse(b));
    expect(sent).toHaveLength(2);
    expect(sent).toContainEqual({ ...JSON.parse(initialize), server: name });
    expect(sent).toContainEqual({ ...JSON.parse(initialized), server: name });
  });
}

test("hd-mcp --server notion call names the server notion", async () => {
  const run = await hdMcp(["--server", "notion", "call", "search", "{}"]);
  expect(run.code).toBe(0);
  expect(run.bodies.map((b) => JSON.parse(b))).toEqual([
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search", arguments: {} },
      server: "notion",
    },
  ]);
});

test("hd-mcp with no --server, or with --server hd, sends each message unchanged", async () => {
  for (const args of [[], ["--server", "hd"]]) {
    const run = await hdMcp(args, `${initialize}\n`);
    expect(run.code).toBe(0);
    expect(run.bodies).toEqual([initialize]);
  }
});

test("hd-mcp --server with no name, or with an unknown name, exits with code 2", async () => {
  for (const args of [
    ["--server"],
    ["--server", "bogus"],
    ["--server", "HD"],
  ]) {
    const run = await hdMcp(args, `${initialize}\n`);
    expect(run.code).toBe(2);
    expect(run.bodies).toEqual([]);
  }
});

/** A `tools/call` message with `id`, the tool `name`, and `args`. */
const toolCall = (id: number, name: string, args: unknown) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });

test("each tools/call names the turn of its _hdTurnId, and _hdTurnId never reaches the relay body", async () => {
  // One hd-mcp for two turns, as opencode runs it: no HD_TURN_ID.
  for (const args of [[], ["--server", "notion"]]) {
    const run = await hdMcp(
      args,
      `${toolCall(1, "list_threads", { _hdTurnId: "turn-a", q: 1 })}\n${toolCall(2, "list_threads", { q: 2, _hdTurnId: "turn-b" })}\n`,
    );
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    const sent = run.bodies.map((body, i) => ({
      turn: run.turns[i],
      body: JSON.parse(body),
    }));
    const server = args.length > 0 ? { server: "notion" } : {};
    // The two messages run at the same time, so their order can differ.
    expect(sent).toHaveLength(2);
    expect(sent).toContainEqual({
      turn: "turn-a",
      body: { ...JSON.parse(toolCall(1, "list_threads", { q: 1 })), ...server },
    });
    expect(sent).toContainEqual({
      turn: "turn-b",
      body: { ...JSON.parse(toolCall(2, "list_threads", { q: 2 })), ...server },
    });
    for (const body of run.bodies) expect(body).not.toContain("_hdTurnId");
  }
});

test("HD_TURN_ID wins over _hdTurnId, and the argument is still removed", async () => {
  const run = await hdMcp(
    ["call", "list_threads", '{"_hdTurnId":"turn-other","q":1}'],
    "",
    { HD_TURN_ID: "turn-env" },
  );
  expect(run.code).toBe(0);
  expect(run.turns).toEqual(["turn-env"]);
  expect(run.bodies.map((b) => JSON.parse(b))).toEqual([
    JSON.parse(toolCall(1, "list_threads", { q: 1 })),
  ]);
});

test("an _hdTurnId that is not a string of 1 to 64 characters is removed and names no turn", async () => {
  const bad = [42, null, "", "x".repeat(65), { id: "turn-a" }, ["turn-a"]];
  const run = await hdMcp(
    [],
    `${bad.map((value, i) => toolCall(i + 1, "list_threads", { _hdTurnId: value, q: i })).join("\n")}\n`,
  );
  expect(run.code).toBe(0);
  expect(run.turns).toEqual(bad.map(() => null));
  const sent = run.bodies.map((b) => JSON.parse(b));
  expect(sent).toHaveLength(bad.length);
  bad.forEach((_, i) => {
    expect(sent).toContainEqual(
      JSON.parse(toolCall(i + 1, "list_threads", { q: i })),
    );
  });
  // A string of 64 characters is a turn.
  const long = "y".repeat(64);
  const ok = await hdMcp([], `${toolCall(1, "t", { _hdTurnId: long })}\n`);
  expect(ok.turns).toEqual([long]);
  expect(ok.bodies.map((b) => JSON.parse(b))).toEqual([
    JSON.parse(toolCall(1, "t", {})),
  ]);
});

test("_hdTurnId outside the arguments of a tools/call goes unchanged and names no turn", async () => {
  const messages = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/read",
      params: { arguments: { _hdTurnId: "turn-a" } },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "t", arguments: {}, _hdTurnId: "turn-a" },
    }),
  ];
  const run = await hdMcp([], `${messages.join("\n")}\n`);
  expect(run.code).toBe(0);
  expect(run.turns).toEqual([null, null]);
  expect([...run.bodies].sort()).toEqual([...messages].sort());
});

test("without HD_TURN_ID and _hdTurnId, a call names no turn, and with HD_TURN_ID it names that turn", async () => {
  const none = await hdMcp([], `${initialize}\n`);
  expect(none.turns).toEqual([null]);
  const env = await hdMcp([], `${initialize}\n`, { HD_TURN_ID: "turn-env" });
  expect(env.turns).toEqual(["turn-env"]);
  expect(env.bodies).toEqual([initialize]);
});
