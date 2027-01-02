#!/usr/bin/env node
// `hd-mcp` (#369): the Holographic Donkey tools in a husk. It sends each
// JSON-RPC message to the relay's `POST /mcp`, and the host agent sends it on
// to the control plane with the husk's ID and the running turn's ID. It holds
// no tool list and no rule (#367 U1): the control plane answers every
// message, also `initialize` and `tools/list`.
//
//   hd-mcp [--server <name>]
//     A stdio MCP server: each line on stdin is one JSON-RPC message, which
//     goes to the relay. Each answer is one line on stdout. A notification
//     gets no line.
//   hd-mcp [--server <name>] call <tool> [<json arguments>]
//     Sends one `tools/call`, for a harness without MCP and for the
//     terminal. It prints the result as JSON. A tool error, a JSON-RPC error,
//     or a relay error exits with code 1.
//
// `--server` accepts `hd` (the default) and the integration names of
// `IntegrationNameSchema` (#491 I1 A1, #493, #494). Another name, or a bad
// command, exits with code 2. For `hd`, each message goes to the relay
// unchanged. For an integration, each JSON object message gets the key
// `server` with that name (`RelayMcpBodySchema`), so the control plane sends
// it to that integration and not to the HD tools.
// HD_RELAY_SOCKET overrides the relay socket. When HD_TURN_ID is set, each
// call names that turn in the header x-hd-turn-id (#618), and the host agent
// sends it on in place of the turn that it knows. Without it, as in the shared
// terminal, a call names no turn.
// opencode starts one `hd-mcp` for all its sessions, with no HD_TURN_ID, so
// the runner's opencode plugin adds the reserved argument `_hdTurnId` to each
// `tools/call` (#1177). `hd-mcp` removes it from `params.arguments` of each
// `tools/call` before the message goes to the relay. When HD_TURN_ID is not
// set, a `_hdTurnId` that is a string of 1 to 64 characters names the turn in
// x-hd-turn-id. HD_TURN_ID wins over it. Another value is removed and ignored.
import { request } from "node:http";
import { createInterface } from "node:readline";

const SOCKET =
  process.env.HD_RELAY_SOCKET ?? "/run/holographic-donkey/relay.sock";
const TURN_ID = process.env.HD_TURN_ID;
// The reserved argument of a `tools/call` that names the call's turn (#1177).
const TURN_ARG = "_hdTurnId";
const MAX_TURN_ARG_LENGTH = 64;
// `hd`, then `IntegrationNameSchema` in packages/protocol/src/host-protocol.ts.
// A husk script does not import the protocol package, so this is a copy, and
// husk/hd-mcp.test.ts checks that both lists are equal.
const SERVERS = ["hd", "amp", "notion", "discord"];
const USAGE = `usage: hd-mcp [--server <${SERVERS.join("|")}>] [call <tool> [<json arguments>]]`;
// The server of this process: `hd`, or the name after `--server`.
let server = "hd";
// A JSON-RPC server error, for a message that the relay did not answer.
const RELAY_ERROR_CODE = -32000;

/** Prints `message` on stderr and exits with `code`. */
function fail(message, code) {
  console.error(`hd-mcp: ${message}`);
  process.exit(code);
}

/**
 * Sends one message, as text, to `POST /mcp`, with `turnId` in the header
 * x-hd-turn-id if it is set. Resolves with the HTTP status and the parsed
 * body, or rejects if the relay cannot be reached.
 */
function post(text, turnId) {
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
          ...(turnId ? { "x-hd-turn-id": turnId } : {}),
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

/** True if `value` is a JSON object, not an array or null. */
function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * The relay body and the turn for one message. For a `tools/call` with the
 * argument `_hdTurnId`, the body is the message without it. For an
 * integration, the body is the message with `server` set to its name.
 * Other text goes unchanged: also text that is not a JSON object, which the
 * relay refuses. The turn is HD_TURN_ID, else a valid `_hdTurnId`, else none.
 */
function relayRequest(text) {
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return { body: text, turnId: TURN_ID };
  }
  if (!isObject(message)) return { body: text, turnId: TURN_ID };
  let turnId = TURN_ID;
  let changed = false;
  const args = message.params?.arguments;
  if (
    message.method === "tools/call" &&
    isObject(message.params) &&
    isObject(args) &&
    Object.hasOwn(args, TURN_ARG)
  ) {
    const { [TURN_ARG]: named, ...rest } = args;
    message = { ...message, params: { ...message.params, arguments: rest } };
    changed = true;
    if (
      !turnId &&
      typeof named === "string" &&
      named.length > 0 &&
      named.length <= MAX_TURN_ARG_LENGTH
    ) {
      turnId = named;
    }
  }
  if (server !== "hd") {
    message = { ...message, server };
    changed = true;
  }
  return { body: changed ? JSON.stringify(message) : text, turnId };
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
    const relay = relayRequest(text);
    const { status, body } = await post(relay.body, relay.turnId);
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
  server = name;
  args.splice(0, 2);
}
if (args.length === 0) serve();
else if (args[0] === "call" && args[1] && args.length <= 3) {
  await call(args[1], args[2]);
} else if (args[0] === "--help" || args[0] === "-h") {
  console.log(USAGE);
} else fail(USAGE, 2);
