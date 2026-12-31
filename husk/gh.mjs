#!/usr/bin/env node
// The `gh` wrapper (#269), installed as /usr/local/bin/gh. For each `gh`
// command in a turn, it asks the relay for the turn's GitHub token and runs
// the real gh with that token in GH_TOKEN, only in the environment of that
// one process. So a turn that runs longer than its first token's life still
// has gh: the control plane gives a new token when the old one expires soon.
//
// The token is the turn's own gh token (#264, #755): the project's repo, the
// turn's GitHub user, and `repoPermissions("gh")`. The turn's environment
// has no GH_TOKEN (#1003), so this is the only path to it.
// The control plane serves it only for the running turn that HD_TURN_ID
// names. With no HD_TURN_ID, as in the shared terminal, the wrapper asks for
// nothing and runs gh as it is.
//
// If the relay gives no token, the wrapper writes one line to stderr and runs
// gh with the environment as it is. The agent runner gives the turn no
// GH_TOKEN (#1003), so gh then has no turn token. The wrapper never writes a
// token to stdout, stderr, or a file.
//
// A husk of a project with no repo (#1032) has the root file
// /opt/holographic-donkey/no-repo. Then the wrapper asks for nothing, and its
// one stderr line says that the project has no repo.
//
// HD_GH_PATH overrides the real gh, HD_RELAY_SOCKET the relay socket,
// HD_GH_REPO_DIR the clone whose `origin` names the project's repo, and
// HD_NO_REPO_MARKER the file of a husk with no repo.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { request } from "node:http";

const realGh = process.env.HD_GH_PATH ?? "/usr/bin/gh";
const socket =
  process.env.HD_RELAY_SOCKET ?? "/run/holographic-donkey/relay.sock";
const repoDir = process.env.HD_GH_REPO_DIR ?? "/workspace/repo";
const noRepoMarker =
  process.env.HD_NO_REPO_MARKER ?? "/opt/holographic-donkey/no-repo";
const turnId = process.env.HD_TURN_ID;
/** How long the wrapper waits for the relay before it uses the fallback. */
const RELAY_TIMEOUT_MS = 15_000;

/** The `owner/name` of the clone's `origin` on github.com, or undefined. */
function repoOf(url) {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return match?.[1];
}

function originRepo() {
  const result = spawnSync(
    "git",
    ["-C", repoDir, "remote", "get-url", "origin"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    },
  );
  return result.status === 0 ? repoOf(result.stdout) : undefined;
}

function askRelay(body) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: socket,
        path: "/token",
        method: "POST",
        timeout: RELAY_TIMEOUT_MS,
        headers: {
          "content-type": "application/json",
          // RELAY_TURN_ID_HEADER in packages/protocol/src/husk.ts.
          "x-hd-turn-id": turnId,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(new Error(`the relay answered ${res.statusCode}`));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("the relay did not answer")));
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

/**
 * The token for this command, or the reason why there is none. The reason
 * comes from the relay's error message or a socket error, never a token.
 */
async function turnToken() {
  if (!turnId) return { token: undefined };
  if (existsSync(noRepoMarker)) {
    return { reason: "this husk's project has no repo" };
  }
  const repo = originRepo();
  if (!repo) {
    return { reason: `${repoDir} has no github.com origin` };
  }
  let response;
  try {
    response = await askRelay({ kind: "github", repo, permission: "gh" });
  } catch (error) {
    return { reason: `cannot reach the token relay: ${error.message}` };
  }
  if (response?.ok === true && typeof response.token === "string") {
    return { token: response.token };
  }
  return {
    reason: String(response?.error?.message ?? "the relay refused").split(
      "\n",
    )[0],
  };
}

function run(env) {
  // Set the handlers before the spawn (#1011). If the handlers come after
  // it, a signal can come when gh already runs but the wrapper still has the
  // default action. The wrapper then ends before gh, and gh runs on with no
  // parent. A handler runs only from the event loop, so after `child` is set.
  let child;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) {
    process.on(signal, () => child.kill(signal));
  }
  child = spawn(realGh, process.argv.slice(2), { stdio: "inherit", env });
  child.on("error", (error) => {
    process.stderr.write(`gh: cannot run ${realGh}: ${error.message}\n`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

const got = await turnToken();
if (got.token) {
  run({ ...process.env, GH_TOKEN: got.token });
} else {
  if (got.reason) {
    process.stderr.write(
      `gh (holographic-donkey): no token from the relay (${got.reason}); gh runs with no turn token\n`,
    );
  }
  run(process.env);
}
