#!/usr/bin/env node
// `hd-mcp` (#369): the Holographic Donkey tools in a husk. It sends each
// JSON-RPC message to the relay's `POST /mcp`, and the host agent sends it on
// to the control plane with the husk's ID and the running turn's ID. It holds
// no tool list and no rule (#367 U1): the control plane answers every
// message, also `initialize` and `tools/list`.
//
//   hd-mcp [--server hd]
//     A stdio MCP server: each line on stdin is one JSON-RPC message, which
//     goes to the relay unchanged. Each answer is one line on stdout. A
//     notification gets no line.
//   hd-mcp [--server hd] call <tool> [<json arguments>]
//     Sends one `tools/call`, for a harness without MCP and for the
//     terminal. It prints the result as JSON. A tool error, a JSON-RPC error,
//     or a relay error exits with code 1.
//
// `--server` accepts only `hd` for now; #493 adds the integration names
// (#491 I1 A1). Another name, or a bad command, exits with code 2.
// HD_RELAY_SOCKET overrides the relay socket. When HD_TURN_ID is set, each
// call names that turn in the header x-hd-turn-id (#618), and the host agent
// sends it on in place of the turn that it knows. Without it, as in the shared
// terminal, a call names no turn.
import { request } from "node:http";
import { createInterface } from "node:readline";

const SOCKET =
  process.env.HD_RELAY_SOCKET ?? "/run/holographic-donkey/relay.sock";
const TURN_ID = process.env.HD_TURN_ID;
const SERVERS = ["hd"];
const USAGE = "usage: hd-mcp [--server hd] [call <tool> [<json arguments>]]";
// A JSON-RPC server error, for a message that the relay did not answer.
const RELAY_ERROR_CODE = -32000;

/** Prints `message` on stderr and exits with `code`. */
function fail(message, code) {
  console.error(`hd-mcp: ${message}`);
  process.exit(code);
}

/**
 * Sends one message, as text, to `POST /mcp`. Resolves with the HTTP status
 * and the parsed body, or rejects if the relay cannot be reached.
 */
function post(text) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: SOCKET,
        method: "POST",
        path: "/mcp",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(text),
          // RELAY_TURN_ID_HEADER in packages/protocol/src/husk.ts.
          ...(TURN_ID ? { "x-hd-turn-id": TURN_ID } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode, body: JSON.parse(raw) });
          } catch {
            reject(new Error(`the relay answered ${res.statusCode}: ${raw}`));
          }
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(text);
  });
}

/**
 * The JSON-RPC answer for one message: the control plane's answer, or an
 * error answer that says why the call did not run. Null for a notification.
 */
async function answer(text) {
  let id = null;
  let isRequest = true;
  try {
    const message = JSON.parse(text);
    if (message && typeof message === "object" && !Array.isArray(message)) {
      isRequest = "id" in message;
      if (typeof message.id === "string" || typeof message.id === "number") {
        id = message.id;
      }
    }
  } catch {
    // The relay refuses it too, and the error answer has a null ID.
  }
  let reason;
  try {
    const { status, body } = await post(text);
    if (status === 200 && body?.ok === true) {
      return "answer" in body ? body.answer : null;
    }
    reason = body?.error?.message ?? `the relay answered ${status}`;
    if (body?.error?.code) reason = `${body.error.code}: ${reason}`;
  } catch (error) {
    reason = `cannot reach the relay at ${SOCKET}: ${error.message}`;
  }
  if (!isRequest) {
    console.error(`hd-mcp: a notification did not run: ${reason}`);
    return null;
  }
  return {
    jsonrpc: "2.0",
    id,
    error: { code: RELAY_ERROR_CODE, message: reason },
  };
}

/**
 * The stdio MCP server: one message per line, in and out. The process ends
 * when stdin ends and every answer is written.
 */
function serve() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    // Each message runs on its own, so a long tool call does not hold the
    // others. The client matches answers by ID.
    void answer(line).then((reply) => {
      if (reply !== null) process.stdout.write(`${JSON.stringify(reply)}\n`);
    });
  });
}

/** `hd-mcp call <tool> [<json>]`: one `tools/call`. */
async function call(tool, json) {
  let args = {};
  if (json !== undefined) {
    try {
      args = JSON.parse(json);
    } catch (error) {
      fail(`the arguments are not JSON: ${error.message}`, 2);
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      fail("the arguments must be a JSON object", 2);
    }
  }
  const reply = await answer(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  );
  if (reply?.error) fail(reply.error.message, 1);
  console.log(JSON.stringify(reply?.result, null, 2));
  process.exitCode = reply?.result?.isError === true ? 1 : 0;
}

const args = process.argv.slice(2);
if (args[0] === "--server") {
  const name = args[1];
  if (name === undefined) fail(`--server needs a name. ${USAGE}`, 2);
  if (!SERVERS.includes(name)) {
    fail(
      `no server ${name}. The servers are: ${SERVERS.join(", ")}. ${USAGE}`,
      2,
    );
  }
  args.splice(0, 2);
}
if (args.length === 0) serve();
else if (args[0] === "call" && args[1] && args.length <= 3) {
  await call(args[1], args[2]);
} else if (args[0] === "--help" || args[0] === "-h") {
  console.log(USAGE);
} else fail(USAGE, 2);
