#!/usr/bin/env node
// Connects stdin and stdout to a socket in the husk, and exits when either
// side closes. The host agent runs this with `incus exec` for each channel:
//
//   connect.mjs [socket]     a Unix socket, for each `agent-events` channel
//                            (default: /run/holographic-donkey/agent-runner.sock)
//   connect.mjs --tcp <port> 127.0.0.1:<port>, then [::1]:<port> if nothing
//                            listens on IPv4, for each `portal` channel
//
// Exit codes: 0 when the socket closes, 1 for another error, and
// NOTHING_LISTENS (2) when the TCP connection is refused on both addresses.
// The host agent reads code 2 as "nothing listens on this port".

import { connect } from "node:net";

const NOTHING_LISTENS = 2;

function fail(target, error, code = 1) {
  process.stderr.write(`connect.mjs: ${target}: ${error.message}\n`);
  process.exit(code);
}

function join(socket) {
  // Exit once everything read from the socket has reached stdout.
  socket.on("close", () => process.stdout.end());
  process.stdout.on("finish", () => process.exit(0));
  // The reader went away, so nothing more can reach it.
  process.stdout.on("error", () => process.exit(0));
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
}

if (process.argv[2] === "--tcp") {
  const text = process.argv[3] ?? "";
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) {
    fail("--tcp", new Error(`not a port: ${JSON.stringify(text)}`));
  }
  const hosts = ["127.0.0.1", "::1"];
  const attempt = (index) => {
    const host = hosts[index];
    const target = `${host.includes(":") ? `[${host}]` : host}:${port}`;
    const socket = connect({ host, port });
    const refused = (error) => {
      if (index + 1 < hosts.length) attempt(index + 1);
      else fail(target, error, NOTHING_LISTENS);
    };
    socket.once("error", refused);
    socket.once("connect", () => {
      socket.off("error", refused);
      socket.on("error", (error) => fail(target, error));
      join(socket);
    });
  };
  attempt(0);
} else {
  const path = process.argv[2] ?? "/run/holographic-donkey/agent-runner.sock";
  const socket = connect(path);
  socket.on("error", (error) => fail(path, error));
  join(socket);
}
