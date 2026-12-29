import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `hd-wake` (#771, #918) against a fake relay on a Unix socket. The fake
// relay records each `POST /wake` body and gives the answer of `reply`.

const SCRIPT = join(import.meta.dir, "hd-wake.mjs");
const dir = mkdtempSync(join(tmpdir(), "hd-wake-test-"));
const socket = join(dir, "relay.sock");
const bodies: unknown[] = [];
let reply: { status: number; body: string } = {
  status: 200,
  body: JSON.stringify({ ok: true, turnId: "turn-1" }),
};
let server: Server;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

/** Runs `hd-wake` with `args` and `HD_THREAD_ID` set to `threadId`. */
async function hdWake(
  args: string[],
  threadId?: string,
): Promise<{ code: number; stdout: string; stderr: string; body: unknown }> {
  bodies.length = 0;
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HD_RELAY_SOCKET: socket,
  };
  if (threadId !== undefined) env.HD_THREAD_ID = threadId;
  const proc = Bun.spawn(["node", SCRIPT, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr, body: bodies[0] };
}

function answerOk(): void {
  reply = {
    status: 200,
    body: JSON.stringify({ ok: true, turnId: "turn-1" }),
  };
}

test("hd-wake prints the turn ID of the queued wake", async () => {
  answerOk();
  const run = await hdWake(["done:", "tests", "passed"]);
  expect(run).toMatchObject({ code: 0, stdout: "turn-1\n" });
  expect(run.body).toEqual({ text: "done: tests passed" });
});

test("hd-wake accepts --thread after the text (#918)", async () => {
  answerOk();
  const run = await hdWake(["done", "--thread", "thread-2", "now"], "thread-1");
  expect(run.code).toBe(0);
  expect(run.body).toEqual({ text: "done now", threadId: "thread-2" });
});

test("hd-wake sends the words after -- as text, also --thread (#918)", async () => {
  answerOk();
  const run = await hdWake(["--", "--thread"]);
  expect(run.code).toBe(0);
  expect(run.body).toEqual({ text: "--thread" });
  const mixed = await hdWake([
    "--thread",
    "thread-2",
    "a",
    "--",
    "--thread",
    "b",
  ]);
  expect(mixed.code).toBe(0);
  expect(mixed.body).toEqual({ text: "a --thread b", threadId: "thread-2" });
});

test("hd-wake exits with code 2 when --thread has no thread ID", async () => {
  answerOk();
  for (const args of [
    ["text", "--thread"],
    ["--thread", "--", "text"],
  ]) {
    const run = await hdWake(args);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("--thread needs a thread ID.");
    expect(run.body).toBeUndefined();
  }
});

test('hd-wake sends no thread ID when HD_THREAD_ID is "" (#918)', async () => {
  answerOk();
  const run = await hdWake(["done"], "");
  expect(run.code).toBe(0);
  expect(run.body).toEqual({ text: "done" });
});

test("hd-wake sends the thread of HD_THREAD_ID when it is set", async () => {
  answerOk();
  const run = await hdWake(["done"], "thread-1");
  expect(run.code).toBe(0);
  expect(run.body).toEqual({ text: "done", threadId: "thread-1" });
});

test("hd-wake says that an answer that is not JSON is not JSON, and exits with code 1 (#918)", async () => {
  reply = { status: 502, body: "<html>Bad Gateway</html>" };
  const run = await hdWake(["done"]);
  expect(run.code).toBe(1);
  expect(run.stderr).toContain("the relay gave an answer that is not JSON");
  expect(run.stderr).not.toContain("cannot reach the relay");
});

test("hd-wake says that it cannot reach a relay that does not listen, and exits with code 1", async () => {
  const proc = Bun.spawn(["node", SCRIPT, "done"], {
    env: {
      PATH: process.env.PATH ?? "",
      HD_RELAY_SOCKET: join(dir, "missing.sock"),
    },
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stderr).text(),
  ]);
  expect(code).toBe(1);
  expect(stderr).toContain("cannot reach the relay");
});

test("hd-wake gives the code and message of a refusal, and exits with code 1", async () => {
  reply = {
    status: 429,
    body: JSON.stringify({
      ok: false,
      error: { code: "rate-limited", message: "Too many wakes." },
    }),
  };
  const run = await hdWake(["done"]);
  expect(run.code).toBe(1);
  expect(run.stderr).toContain("rate-limited: Too many wakes.");
});
