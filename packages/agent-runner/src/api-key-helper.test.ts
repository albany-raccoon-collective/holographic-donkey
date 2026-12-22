import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateTurnToken,
  RELAY_TURN_ID_HEADER,
} from "@holographic-donkey/protocol";

// husk/api-key-helper.sh against a fake token relay (issue #25's interface).
const helper = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "husk",
  "api-key-helper.sh",
);
const dir = mkdtempSync(join(tmpdir(), "hd-helper-"));
const socket = join(dir, "relay.sock");
const token = generateTurnToken();
let reply: { status: number; body: unknown } = { status: 200, body: {} };
const requests: {
  method: string;
  path: string;
  body: string;
  turnIds: string[];
}[] = [];

const relay = Bun.serve({
  unix: socket,
  async fetch(request) {
    requests.push({
      method: request.method,
      path: new URL(request.url).pathname,
      body: await request.text(),
      turnIds: [...request.headers.entries()]
        .filter(([name]) => name === RELAY_TURN_ID_HEADER)
        .map(([, value]) => value),
    });
    return Response.json(reply.body, { status: reply.status });
  },
});

afterAll(() => {
  relay.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function runHelper(env: Record<string, string> = {}) {
  const child = Bun.spawn([helper], {
    env: { PATH: process.env.PATH, HD_RELAY_SOCKET: socket, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

test("prints the turn token the relay sends, asking with POST /token and {kind: turn}", async () => {
  reply = {
    status: 200,
    body: {
      ok: true,
      kind: "turn",
      token,
      expiresAt: "2026-12-10T05:00:00.000Z",
    },
  };
  expect(await runHelper()).toEqual({
    stdout: `${token}\n`,
    stderr: "",
    code: 0,
  });
  expect(requests.at(-1)).toEqual({
    method: "POST",
    path: "/token",
    body: '{"kind":"turn"}',
    turnIds: [],
  });
});

const okReply = () => ({
  status: 200,
  body: {
    ok: true,
    kind: "turn",
    token,
    expiresAt: "2026-12-10T05:00:00.000Z",
  },
});

test("names the turn in x-hd-turn-id when HD_TURN_ID is set, and sends no header when it is empty", async () => {
  reply = okReply();
  expect((await runHelper({ HD_TURN_ID: "turn-a" })).stdout).toBe(`${token}\n`);
  expect(requests.at(-1)?.turnIds).toEqual(["turn-a"]);
  expect(requests.at(-1)?.body).toBe('{"kind":"turn"}');
  expect((await runHelper({ HD_TURN_ID: "" })).code).toBe(0);
  expect(requests.at(-1)?.turnIds).toEqual([]);
});

test("sends HD_TURN_ID as it is, with no shell expansion, and only in the header", async () => {
  reply = okReply();
  const marker = join(dir, "expanded");
  const turnId = `$(touch ${marker}) \`touch ${marker}\` $HOME * ' " ; -d {}`;
  expect((await runHelper({ HD_TURN_ID: turnId })).code).toBe(0);
  expect(requests.at(-1)).toEqual({
    method: "POST",
    path: "/token",
    body: '{"kind":"turn"}',
    turnIds: [turnId],
  });
  expect(await Bun.file(marker).exists()).toBe(false);
});

test("refuses an HD_TURN_ID with a control character, and sends no request", async () => {
  reply = okReply();
  const before = requests.length;
  for (const turnId of ["turn-a\r\nx-hd-turn-id: turn-b", "turn-a\n", "a\tb"]) {
    expect(await runHelper({ HD_TURN_ID: turnId })).toEqual({
      stdout: "",
      stderr: "apiKeyHelper: HD_TURN_ID has a control character\n",
      code: 1,
    });
  }
  expect(requests.length).toBe(before);
});

test("fails with no output on stdout when there is no turn or no valid token", async () => {
  const cases = [
    {
      status: 403,
      body: {
        ok: false,
        error: { code: "no-active-turn", message: "No turn is running." },
      },
      stderr:
        "apiKeyHelper: the token relay refused (HTTP 403, no-active-turn)\n",
    },
    {
      status: 503,
      body: {
        ok: false,
        error: { code: "unavailable", message: "No control plane." },
      },
      stderr: "apiKeyHelper: the token relay refused (HTTP 503, unavailable)\n",
    },
    {
      status: 200,
      body: {
        ok: true,
        kind: "turn",
        token: "not-a-turn-token",
        expiresAt: "x",
      },
      stderr: "apiKeyHelper: the token relay sent no turn token\n",
    },
  ];
  for (const { stderr, ...rest } of cases) {
    reply = rest;
    expect(await runHelper()).toEqual({ stdout: "", stderr, code: 1 });
  }
});

test("fails when the relay does not answer", async () => {
  const child = Bun.spawn([helper], {
    env: { PATH: process.env.PATH, HD_RELAY_SOCKET: join(dir, "missing.sock") },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stdout).text()).toBe("");
});
