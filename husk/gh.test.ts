import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The gh wrapper (#269) against a fake relay on a Unix socket and a fake
// real gh. The fake relay acts as the control plane: it gives the token of
// the running turn, and a new one when the test expires the old one. The
// fake gh acts as GitHub: it accepts only a token that has not expired, and
// writes the GH_TOKEN that it got to a file, never to its output.

const SCRIPT = join(import.meta.dir, "gh.mjs");
const dir = mkdtempSync(join(tmpdir(), "hd-gh-test-"));
const socket = join(dir, "relay.sock");
const fakeGh = join(dir, "gh");
const seenFile = join(dir, "seen");
const validFile = join(dir, "valid");
const repoDir = join(dir, "repo");
const TURN = "turn-1";

/** The requests that the fake relay got, with their turn header. */
const asked: { turn: string | undefined; body: unknown }[] = [];
/** The fake control plane: the running turn and its current token. */
const relay = {
  running: TURN as string | null,
  generation: 1,
  refuse: null as null | { status: number; code: string; message: string },
};
const tokenOf = (generation: number) => `test-token-not-real-${generation}`;
let server: Server;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const turn = req.headers["x-hd-turn-id"] as string | undefined;
      asked.push({
        turn,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
      const answer = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (relay.refuse) {
        const { status, code, message } = relay.refuse;
        return answer(status, { ok: false, error: { code, message } });
      }
      if (!turn || turn !== relay.running) {
        return answer(403, {
          ok: false,
          error: {
            code: "no-active-turn",
            message: "No turn is running in this husk.",
          },
        });
      }
      answer(200, {
        ok: true,
        kind: "github",
        token: tokenOf(relay.generation),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        identity: { kind: "creator", login: "alice-gh" },
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  // GitHub: only the tokens in the valid file work.
  writeFileSync(
    fakeGh,
    `#!/bin/sh
printf '%s' "\${GH_TOKEN-<unset>}" > "${seenFile}"
if [ -n "\${GH_TOKEN-}" ] && grep -qxF -- "$GH_TOKEN" "${validFile}"; then
  echo "ok: $*"
  exit "\${FAKE_GH_EXIT:-0}"
fi
echo "HTTP 401: Bad credentials" >&2
exit 1
`,
  );
  chmodSync(fakeGh, 0o755);
  mkdirSync(repoDir);
  Bun.spawnSync(["git", "init", "-q", repoDir]);
  Bun.spawnSync([
    "git",
    "-C",
    repoDir,
    "remote",
    "add",
    "origin",
    "https://github.com/scratch-org/scratch-repo.git",
  ]);
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  asked.length = 0;
  relay.running = TURN;
  relay.generation = 1;
  relay.refuse = null;
  setValid([1]);
  rmSync(seenFile, { force: true });
});

function setValid(generations: number[]) {
  writeFileSync(validFile, `${generations.map(tokenOf).join("\n")}\n`);
}

/** Runs the wrapper with `args`, the turn's env, and the fake gh. */
async function gh(
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ code: number; stdout: string; stderr: string; seen: string }> {
  const base: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HD_RELAY_SOCKET: socket,
    HD_GH_PATH: fakeGh,
    HD_GH_REPO_DIR: repoDir,
    HD_TURN_ID: TURN,
    // The turn's GH_TOKEN from the agent runner: the first token.
    GH_TOKEN: tokenOf(1),
  };
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete base[name];
    else base[name] = value;
  }
  const proc = Bun.spawn(["node", SCRIPT, ...args], {
    env: base,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  let seen = "";
  try {
    seen = readFileSync(seenFile, "utf8");
  } catch {}
  return { code, stdout, stderr, seen };
}

const noToken = (text: string) => expect(text).not.toContain("test-token");

test("a turn that runs longer than its first token's life still runs gh", async () => {
  const first = await gh(["pr", "list"]);
  expect(first).toMatchObject({ code: 0, stdout: "ok: pr list\n" });
  expect(first.seen).toBe(tokenOf(1));
  // The first token expires on GitHub, and the control plane has a new one.
  relay.generation = 2;
  setValid([2]);
  // Without the wrapper, the turn's GH_TOKEN now fails.
  expect(
    Bun.spawnSync([fakeGh, "pr", "list"], {
      env: { PATH: process.env.PATH ?? "", GH_TOKEN: tokenOf(1) },
    }).exitCode,
  ).toBe(1);
  const later = await gh(["pr", "create", "--fill"]);
  expect(later).toMatchObject({ code: 0, stdout: "ok: pr create --fill\n" });
  expect(later.seen).toBe(tokenOf(2));
  for (const run of [first, later]) {
    expect(run.stderr).toBe("");
    noToken(run.stdout);
  }
});

test("each command asks for the gh token of the turn that HD_TURN_ID names, for the clone's repo", async () => {
  await gh(["issue", "view", "1"]);
  await gh(["api", "user"]);
  expect(asked).toEqual([
    {
      turn: TURN,
      body: {
        kind: "github",
        repo: "scratch-org/scratch-repo",
        permission: "gh",
      },
    },
    {
      turn: TURN,
      body: {
        kind: "github",
        repo: "scratch-org/scratch-repo",
        permission: "gh",
      },
    },
  ]);
});

test("with no turn, the wrapper asks for no token and runs gh as it is", async () => {
  const run = await gh(["pr", "list"], {
    HD_TURN_ID: undefined,
    GH_TOKEN: undefined,
  });
  expect(asked).toEqual([]);
  expect(run.seen).toBe("<unset>");
  expect(run.code).toBe(1);
  expect(run.stderr).toBe("HTTP 401: Bad credentials\n");
});

test("a turn that is not running gets no token: the fallback is the turn's GH_TOKEN, with one line on stderr", async () => {
  relay.running = null;
  relay.generation = 2;
  setValid([1, 2]);
  const run = await gh(["pr", "list"]);
  expect(asked).toHaveLength(1);
  // Not the relay's token: the environment's.
  expect(run.seen).toBe(tokenOf(1));
  expect(run.code).toBe(0);
  expect(run.stderr).toBe(
    "gh (holographic-donkey): no token from the relay (No turn is running in this husk.); using the turn's GH_TOKEN\n",
  );
});

test("a relay that cannot be reached or that refuses falls back to the turn's GH_TOKEN, with one line on stderr and no token in it", async () => {
  const unreachable = await gh(["pr", "list"], {
    HD_RELAY_SOCKET: join(dir, "missing.sock"),
  });
  relay.refuse = {
    status: 503,
    code: "unavailable",
    message: "The turn's sender has no GitHub connection.\nsecond line",
  };
  const refused = await gh(["pr", "list"]);
  for (const run of [unreachable, refused]) {
    expect(run).toMatchObject({ code: 0, stdout: "ok: pr list\n" });
    expect(run.seen).toBe(tokenOf(1));
    expect(run.stderr.split("\n")).toHaveLength(2);
    expect(run.stderr).toStartWith(
      "gh (holographic-donkey): no token from the relay (",
    );
    expect(run.stderr).toEndWith("); using the turn's GH_TOKEN\n");
    noToken(run.stderr);
  }
  expect(unreachable.stderr).toContain("cannot reach the token relay");
  expect(refused.stderr).toContain(
    "(The turn's sender has no GitHub connection.)",
  );
});

test("a clone with no github.com origin gets no token and falls back", async () => {
  const run = await gh(["pr", "list"], { HD_GH_REPO_DIR: dir });
  expect(asked).toEqual([]);
  expect(run.seen).toBe(tokenOf(1));
  expect(run.stderr).toContain("has no github.com origin");
});

test("the wrapper gives gh its arguments and its exit code", async () => {
  const run = await gh(["run", "view", "--log", "a b"], { FAKE_GH_EXIT: "3" });
  expect(run).toMatchObject({ code: 3, stdout: "ok: run view --log a b\n" });
});

test("a signal to the wrapper goes to gh, and the wrapper ends by the same signal", async () => {
  // A gh that waits, and on SIGTERM records it and ends by SIGTERM.
  const waitingGh = join(dir, "gh-waits");
  const ready = join(dir, "gh-ready");
  const sent = join(dir, "gh-sent");
  const got = join(dir, "gh-signal");
  for (const file of [ready, sent, got]) rmSync(file, { force: true });
  writeFileSync(
    waitingGh,
    `#!/bin/sh
trap 'echo TERM > "${got}"; trap - TERM; kill -TERM $$' TERM
echo ready > "${ready}"
while :; do sleep 0.05; done
`,
  );
  chmodSync(waitingGh, 0o755);
  // The signal must come in the worst place (#1011): gh runs, and the
  // wrapper's spawn() has just returned. This hook holds the wrapper there
  // until gh is ready and the test has sent the signal. A wrapper that sets
  // its handlers only after the spawn ends by the default action there, and
  // gh runs on with no parent. Under load this happened without the hook.
  const hook = join(dir, "gh-spawn-hook.mjs");
  writeFileSync(
    hook,
    `import childProcess from "node:child_process";
import { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const spawn = childProcess.spawn;
const pause = new Int32Array(new SharedArrayBuffer(4));
childProcess.spawn = (...args) => {
  const child = spawn(...args);
  const deadline = Date.now() + 5000;
  while (!existsSync(${JSON.stringify(sent)}) && Date.now() < deadline) {
    Atomics.wait(pause, 0, 0, 10);
  }
  return child;
};
syncBuiltinESMExports();
`,
  );
  const proc = Bun.spawn(["node", "--import", hook, SCRIPT, "run", "watch"], {
    env: {
      PATH: process.env.PATH ?? "",
      HD_RELAY_SOCKET: socket,
      HD_GH_PATH: waitingGh,
      HD_GH_REPO_DIR: repoDir,
      HD_TURN_ID: TURN,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = Date.now() + 5000;
  while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(20);
  expect(existsSync(ready)).toBe(true);
  proc.kill("SIGTERM");
  writeFileSync(sent, "sent\n");
  await proc.exited;
  // gh got the signal and ended before the wrapper ended.
  expect(existsSync(got) && readFileSync(got, "utf8")).toBe("TERM\n");
  expect(proc.signalCode).toBe("SIGTERM");
}, 10_000);
