import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IntegrationNameSchema } from "../packages/protocol/src/host-protocol.ts";

// `hd-mcp --server <name>` (#494) against a fake relay on a Unix socket. The
// fake relay records each `POST /mcp` body as text and answers each request
// with its method. The host agent tests in apps/host-agent run hd-mcp against
// the real relay bridge.

const SCRIPT = join(import.meta.dir, "hd-mcp.mjs");
const dir = mkdtempSync(join(tmpdir(), "hd-mcp-test-"));
const socket = join(dir, "relay.sock");
const bodies: string[] = [];
let server: Server;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      bodies.push(text);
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

/** Runs `hd-mcp` with `args` and `stdin`, and gives the relay bodies it sent. */
async function hdMcp(
  args: string[],
  stdin = "",
): Promise<{ code: number; stdout: string; stderr: string; bodies: string[] }> {
  bodies.length = 0;
  const proc = Bun.spawn(["node", SCRIPT, ...args], {
    env: { PATH: process.env.PATH ?? "", HD_RELAY_SOCKET: socket },
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr, bodies: [...bodies] };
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
