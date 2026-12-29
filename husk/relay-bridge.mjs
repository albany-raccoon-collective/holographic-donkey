#!/usr/bin/env node
// The relay endpoint inside a husk. The host agent runs this with
// `incus exec` and keeps it running while the husk runs. It serves, on a Unix
// socket, `POST /token` for the git credential helper and `apiKeyHelper`,
// `POST /mcp` for `hd-mcp` (#369), and `POST /wake` for `hd-wake` (#771). It passes each request to the host agent
// as one JSON line on stdout. The host agent answers with one JSON line on
// stdin. Because the host agent started this process in one husk, it knows
// which husk asks, so requests never name a husk.
//
// Usage: relay-bridge.mjs [socket] [owner]
//   socket: default /run/holographic-donkey/relay.sock
//   owner:  the user who may connect, default husk. When this runs as root,
//           it gives the socket to that user with mode 0600.
// stdout lines: {"id": 1, "request": <body of POST /token, parsed>}
//               {"id": 2, "mcp": "<body of POST /mcp, as text>"}
//               {"id": 3, "wake": "<body of POST /wake, as text>"}
//               Each line also has "turnIdHeader": [<value>, ...] when the
//               request had the header x-hd-turn-id (#618).
// stdin lines:  {"id": 1, "status": 200, "body": <response>}
//
// The header x-hd-turn-id names the caller's turn (#616). This file imports
// only `node:` modules, so it cannot use parseRelayTurnIdHeader. It sends each
// value of the header, as Node got it, and the host agent checks them. Two
// headers, or a value that is not an Id, get 400 from the host agent.
//
// A `POST /mcp` body goes to the host agent as text, unchanged, so the host
// agent checks it with the schema and sends on the same bytes (#585 review).
// A body over 1 MiB gets 413 here and does not go on. A `POST /wake` body goes
// on as text in the same way, with the same limit.

import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

const socket = process.argv[2] ?? "/run/holographic-donkey/relay.sock";
const owner = process.argv[3] ?? "husk";
const MAX_BODY_BYTES = 64 * 1024;
// RELAY_MCP_MAX_BODY_BYTES, RELAY_WAKE_MAX_BODY_BYTES, and
// RELAY_PAYLOAD_TOO_LARGE_STATUS in packages/protocol/src/husk.ts.
const TEXT_MAX_BODY_BYTES = 1024 * 1024;
const PAYLOAD_TOO_LARGE = 413;

// RELAY_TURN_ID_HEADER in packages/protocol/src/husk.ts.
const TURN_ID_HEADER = "x-hd-turn-id";

const pending = new Map();
let nextId = 1;

function reply(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Sends one request of `req` to the host agent, and answers `res` when it
 * answers. Each value of the turn ID header goes on separately, not joined
 * with commas, because an Id can hold a comma.
 */
function forward(req, res, fields) {
  const id = nextId++;
  pending.set(id, res);
  res.on("close", () => pending.delete(id));
  const turnIdHeader = req.headersDistinct[TURN_ID_HEADER];
  const line = turnIdHeader
    ? { id, ...fields, turnIdHeader }
    : { id, ...fields };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

function serveToken(req, res) {
  const chunks = [];
  let size = 0;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) req.destroy();
    else chunks.push(chunk);
  });
  req.on("end", () => {
    let request;
    try {
      request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      reply(res, 400, {
        ok: false,
        error: { code: "unavailable", message: "The body is not JSON." },
      });
      return;
    }
    forward(req, res, { request });
  });
}

function tooLarge(res) {
  res.setHeader("connection", "close");
  reply(res, PAYLOAD_TOO_LARGE, {
    ok: false,
    error: {
      code: "unavailable",
      message: `The body is over ${TEXT_MAX_BODY_BYTES} bytes.`,
    },
  });
}

/**
 * Reads a body of at most `TEXT_MAX_BODY_BYTES` and sends it on as text in
 * the field `field`: `mcp` for `POST /mcp`, `wake` for `POST /wake`.
 */
function serveText(req, res, field) {
  if (Number(req.headers["content-length"]) > TEXT_MAX_BODY_BYTES) {
    tooLarge(res);
    req.resume();
    return;
  }
  const chunks = [];
  let size = 0;
  let refused = false;
  req.on("data", (chunk) => {
    if (refused) return;
    size += chunk.length;
    if (size > TEXT_MAX_BODY_BYTES) {
      // Answer now, and read the rest of the body without keeping it.
      refused = true;
      chunks.length = 0;
      tooLarge(res);
    } else chunks.push(chunk);
  });
  req.on("end", () => {
    if (refused) return;
    forward(req, res, { [field]: Buffer.concat(chunks).toString("utf8") });
  });
}

const server = createServer((req, res) => {
  if (req.method === "POST" && req.url === "/token") serveToken(req, res);
  else if (req.method === "POST" && req.url === "/mcp") {
    serveText(req, res, "mcp");
  } else if (req.method === "POST" && req.url === "/wake") {
    serveText(req, res, "wake");
  } else {
    reply(res, 404, {
      ok: false,
      error: {
        code: "unavailable",
        message: "Use POST /token, POST /mcp, or POST /wake.",
      },
    });
  }
});

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, status, body } = JSON.parse(line);
  const res = pending.get(id);
  pending.delete(id);
  if (res) reply(res, status, body);
});

// The `dev` and `ino` of the socket that this process made, once it listens.
let own;

// The host agent closes stdin when it stops serving this husk. A newer bridge
// can have made its own socket at the same path by then (#801), so remove the
// path only if it is still this bridge's socket. `server.close()` would
// remove the path in all cases, so this exits without it.
process.stdin.on("end", () => {
  if (own) {
    try {
      const now = lstatSync(socket);
      if (now.dev === own.dev && now.ino === own.ino) rmSync(socket);
    } catch {
      // The path is gone already.
    }
  }
  process.exit(0);
});

/** The UID and GID of `name`, from /etc/passwd. */
function lookUp(name) {
  for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
    const fields = line.split(":");
    if (fields[0] === name) return [Number(fields[2]), Number(fields[3])];
  }
  throw new Error(`no user ${name}`);
}

mkdirSync(dirname(socket), { recursive: true, mode: 0o755 });
rmSync(socket, { force: true });
// The socket starts as 0600 and owned by this process, so nobody else can
// connect before it belongs to the owner.
process.umask(0o177);
server.listen(socket, () => {
  const made = lstatSync(socket);
  own = { dev: made.dev, ino: made.ino };
  chmodSync(socket, 0o600);
  if (process.getuid?.() === 0) chownSync(socket, ...lookUp(owner));
});
