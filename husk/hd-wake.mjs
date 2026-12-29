#!/usr/bin/env node
// `hd-wake` (#771, W6): queues one wake turn in a thread of this husk, from
// any process, also from a process that outlives its turn. It sends the text
// to the relay's `POST /wake`, and the host agent sends it on to the control
// plane as `husk.wake` with the husk's ID. The process needs no token, and
// this command reads none and sends none.
//
//   hd-wake [--thread <id>] [--] <text>...
//     Sends the text (the arguments, joined with spaces). On success, it
//     prints the ID of the queued wake turn and exits with code 0. A refusal
//     (`not-allowed`, `rate-limited`, `dropped`, `unavailable`), a relay
//     that cannot be reached, or a relay answer that is not JSON exits with
//     code 1. A bad command exits with code 2.
//
// `--thread <id>` can come in any position before `--`. `--` ends the
// options, so `hd-wake -- --thread` sends the text "--thread" (#918).
//
// The thread is `--thread <id>`, else HD_THREAD_ID, else none. The agent
// runner sets HD_THREAD_ID for each turn, so a background process of a
// subthread's turn wakes that subthread. With no thread, as in the shared
// terminal, the control plane wakes the husk's own thread. The control plane
// accepts only the husk's own thread or one of its subthreads.
// HD_RELAY_SOCKET overrides the relay socket.
import { request } from "node:http";

const SOCKET =
  process.env.HD_RELAY_SOCKET ?? "/run/holographic-donkey/relay.sock";
const USAGE = "usage: hd-wake [--thread <id>] [--] <text>";

/** Prints `message` on stderr and exits with `code`. */
function fail(message, code) {
  console.error(`hd-wake: ${message}`);
  process.exit(code);
}

/** The error of `post` for a relay answer that is not JSON (#918). */
class NotJsonError extends Error {}

/**
 * Sends the body to `POST /wake`. Resolves with the HTTP status and the
 * parsed body. Rejects with a `NotJsonError` if the answer is not JSON, and
 * with another error if the relay cannot be reached.
 */
function post(text) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: SOCKET,
        method: "POST",
        path: "/wake",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(text),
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
            reject(new NotJsonError(`status ${res.statusCode}: ${raw}`));
          }
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(text);
  });
}

const args = process.argv.slice(2);
if (args[0] === "--help" || args[0] === "-h") {
  console.log(USAGE);
  process.exit(0);
}
let threadId = process.env.HD_THREAD_ID || undefined;
const words = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--") {
    words.push(...args.slice(i + 1));
    break;
  }
  if (arg === "--thread") {
    const id = args[i + 1];
    if (!id || id.startsWith("-")) {
      fail(`--thread needs a thread ID. ${USAGE}`, 2);
    }
    threadId = id;
    i++;
    continue;
  }
  words.push(arg);
}
const text = words.join(" ");
if (text === "") fail(`give the text of the wake. ${USAGE}`, 2);

let answer;
try {
  answer = await post(JSON.stringify(threadId ? { text, threadId } : { text }));
} catch (error) {
  if (error instanceof NotJsonError) {
    fail(`the relay gave an answer that is not JSON: ${error.message}`, 1);
  }
  fail(`cannot reach the relay at ${SOCKET}: ${error.message}`, 1);
}
const { status, body } = answer;
if (status === 200 && body?.ok === true) {
  console.log(body.turnId);
} else {
  const reason = body?.error?.message ?? `the relay answered ${status}`;
  fail(body?.error?.code ? `${body.error.code}: ${reason}` : reason, 1);
}
