#!/usr/bin/env bun
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createChannelServer, deliverer } from "./channel.ts";
import { ConfigError, defaultConfigPath, loadConfig } from "./config.ts";
import { connectHd } from "./hd.ts";
import { stderrLog } from "./log.ts";
import { abortableSleep, Claims, runReceiver } from "./receiver.ts";

// `hd-peer`: the channel server for a Claude Code session outside HD
// (#708). Claude Code starts it on stdio. See README.md.

const log = stderrLog();
const path = process.env.HD_PEER_CONFIG || defaultConfigPath();

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(path);
} catch (error) {
  const message =
    error instanceof ConfigError ? error.message : "cannot read the config";
  process.stderr.write(`hd-peer: ${message}\n`);
  process.exit(1);
}

const hd = connectHd(config);
const claims = new Claims();
const server = createChannelServer({ hd, claims, log });
const stop = new AbortController();

let started = false;
server.oninitialized = () => {
  // Start pulling only after the session is ready for notifications.
  if (started || !config.channel) return;
  started = true;
  void runReceiver(
    { hd, claims, log, deliver: deliverer(server), sleep: abortableSleep },
    stop.signal,
  );
};

const shutdown = async () => {
  if (stop.signal.aborted) return;
  stop.abort();
  await hd.close();
  process.exit(0);
};
server.onclose = shutdown;
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("end", shutdown);

await server.connect(new StdioServerTransport());
log.info("started", { url: config.url, channel: config.channel });
