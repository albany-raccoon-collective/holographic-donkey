#!/usr/bin/env node
// The `amp` command in a husk (#154). A repo's AGENTS.md can tell the agent to
// run `amp orb services ensure`. A husk has no Amp CLI, so this shim maps the
// service commands to hd-services (husk/services/) and refuses every other
// command with exit code 2. The host agent installs it as /opt/holographic-donkey/amp.mjs with a
// /usr/local/bin/amp wrapper, as for hd-services.
//
//   amp orb service|services ensure|list|status|logs|stop|restart [args...]
//     runs `hd-services <command> [args...]`
//   amp --version
//     says that this is the Holographic Donkey shim
//
// Amp's CLI treats `service` and `services` as the same command, so the shim
// does too. Each run prints one line to stderr that starts with
// `holographic-donkey:`, so an agent or a person can tell this shim from the
// Amp CLI. The arguments go to hd-services unchanged. It finds hd-services
// on PATH, as the agent does.
import { spawnSync } from "node:child_process";

const PREFIX = "holographic-donkey:";
const MAPPED = ["ensure", "list", "status", "logs", "stop", "restart"];

/** Prints `message` on stderr and exits with `code`. */
function stop(message, code) {
  console.error(`${PREFIX} ${message}`);
  process.exit(code);
}

const args = process.argv.slice(2);
const [first, group, command] = args;

if (first === "--version" || first === "-V" || first === "-v") {
  console.log("amp shim of Holographic Donkey (not the Amp CLI)");
  stop("this amp is the Holographic Donkey shim, not the Amp CLI", 0);
}

if (first === "orb" && (group === "service" || group === "services")) {
  if (MAPPED.includes(command)) {
    const rest = args.slice(2);
    console.error(`${PREFIX} running hd-services ${rest.join(" ")}`);
    const result = spawnSync("hd-services", rest, { stdio: "inherit" });
    if (result.error) {
      stop(`cannot run hd-services: ${result.error.message}`, 1);
    }
    process.exit(result.status ?? 1);
  }
  if (command === "start") {
    stop(
      "amp orb service start does not run in a husk. Declare the service in .amp/services.yaml and run hd-services ensure.",
      2,
    );
  }
}
if (first === "orb" && group === "portal") {
  stop(
    "amp orb portal does not run in a husk. Declare the service in .amp/services.yaml with portal: true, and run hd-services list to see its portal.",
    2,
  );
}
stop(
  "this amp is the Holographic Donkey shim, not the Amp CLI. It runs only amp orb service ensure|list|status|logs|stop|restart. Run hd-services --help.",
  2,
);
