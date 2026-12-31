import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createTransportPair,
  decodeControlPlaneMessage,
  decodeHostMessage,
  decodeStreamFrame,
  ENV_FILE_HEADER,
  type EnvAnswer,
  type EnvEntry,
  FakeControlPlane,
  type Frame,
  formatEnvFile,
  HD_WAKE_PATH,
  HUSK_ENV_PATH,
  HUSK_PAUSED_REASON,
  HUSK_STOPPED_REASON,
  HUSK_WAKE_MAX_TEXT,
  HUSK_WAKES_PER_HOUR,
  type HuskMcp,
  type HuskMcpResult,
  type HuskState,
  type HuskWake,
  type HuskWakeResult,
  IntegrationNameSchema,
  type Job,
  type JobResult,
  type McpServerName,
  PORTAL_URL_PATH,
  RELAY_MCP_MAX_BODY_BYTES,
  RELAY_WAKE_MAX_BODY_BYTES,
  STREAM_INITIAL_WINDOW,
  type StreamChannel,
  servicesReportExamples,
  THREAD_ID_PATH,
  type TokenRequest,
  type TokenResponse,
  type Transport,
} from "@holographic-donkey/protocol";
import { AGENT_PATH_FILE } from "../../../packages/agent-runner/src/agent-path.ts";
import {
  AWAKE_LIMIT_MESSAGE,
  DEFAULT_STOP_PROBE_TIMEOUT_MS,
  DEFAULT_STOP_WAKE_TIMEOUT_MS,
  type HeartbeatClock,
  HostAgent,
  HUSK_DELETED_CHANNEL_REASON,
  HUSK_WAKE_FAILED_CHANNEL_REASON,
  MCP_TIMEOUT_MS,
  NO_TERMINAL_REASON,
  nestedIncusMessage,
  type RestartClock,
  TERMINAL_DOWN_REASON,
  TERMINAL_STALLED_REASON,
  TOO_MANY_CHANNELS_REASON,
  WAKE_TIMEOUT_MS,
} from "./agent.ts";
import { keepConnected } from "./connection.ts";
import {
  type ExecOutput,
  INCUS_LOST_REASON,
  IncusLostError,
  JobFailure,
  spawnProcess,
} from "./driver.ts";
import { FakeDriver, FakeProcess } from "./fake-driver.ts";
import {
  cloneRepo,
  HUSK_FILES,
  installHuskFiles,
  REPO_DIR,
  WORKSPACE_DIR,
  WORKSPACE_SCRIPT,
  WORKTREES_DIR,
} from "./husk-files.ts";
import { backupLimitBytes } from "./index.ts";
import { JobStore } from "./job-store.ts";
import {
  backupFile,
  RESTORE_REASON_MAX,
  RESUME_LOG,
  RESUME_WAIT_SECONDS,
  restoreLogReason,
  unbackedFile,
} from "./lifecycle.ts";
import {
  AGENT_PATH_TIMEOUT_MS,
  CHECKED_FILES,
  INSTALL_INCUS_SCRIPT,
  RUNNER_HARDENING_PATH,
  RUNNER_PROPERTIES,
  SETUP_ENV_PATH,
  type TemplateState,
  templateName,
} from "./template.ts";

const HUSK_DIR = join(import.meta.dir, "../../../husk");

/** Lets every queued frame and job step run. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

const project = {
  id: "project-1",
  repo: "ceceradio/holographic-donkey",
  baseBranch: "main",
  huskSize: { cpus: 2, memoryMiB: 2048, diskGiB: 10 },
  githubIdentity: "creator" as const,
  nestedIncus: false,
};
const spawn: Job = {
  kind: "spawn",
  huskId: "husk-1",
  project,
  template: "template-project-1",
  size: project.huskSize,
  gpus: 0,
};

/** Grants GitHub tokens only for the project's repo, as the control plane does. */
function projectTokens(request: TokenRequest): TokenResponse["response"] {
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  if (request.request.kind === "turn") {
    return {
      ok: true,
      kind: "turn",
      token: `hdt_${"a".repeat(43)}`,
      expiresAt,
    };
  }
  if (request.request.repo !== project.repo) {
    return {
      ok: false,
      error: { code: "repo-not-allowed", message: "not this project's repo" },
    };
  }
  return {
    ok: true,
    kind: "github",
    token: `ghs_for_${request.huskId}`,
    expiresAt,
    identity: { kind: "creator", login: "cece" },
  };
}

/**
 * Connects the host agent to the control plane through a middle link that
 * checks every frame in both directions with the protocol's validators. The
 * link can hold back `stream.credit` messages, to test the credit window.
 */
function link(cp: FakeControlPlane) {
  const [hostEnd, toHost] = createTransportPair();
  const [toCp, cpEnd] = createTransportPair();
  cp.accept(cpEnd);
  const invalid: string[] = [];
  const held: Frame[] = [];
  const heldMcp: Frame[] = [];
  const state = {
    holdCredit: false,
    holdMcpResults: false,
    dropAcks: false,
    framesFromHost: [] as Frame[],
  };
  const check = (frame: Frame, decode: (text: string) => unknown) => {
    try {
      if (typeof frame === "string") decode(frame);
      else decodeStreamFrame(frame);
    } catch (error) {
      invalid.push(String(error));
    }
  };
  toHost.onFrame = (frame) => {
    check(frame, decodeHostMessage);
    state.framesFromHost.push(frame);
    if (!toCp.closed) toCp.send(frame);
  };
  toCp.onFrame = (frame) => {
    check(frame, decodeControlPlaneMessage);
    if (
      state.dropAcks &&
      typeof frame === "string" &&
      frame.includes('"job.ack"')
    ) {
      return;
    }
    if (
      state.holdCredit &&
      typeof frame === "string" &&
      frame.includes('"stream.credit"')
    ) {
      held.push(frame);
      return;
    }
    if (
      state.holdMcpResults &&
      typeof frame === "string" &&
      frame.includes('"husk.mcp.result"')
    ) {
      heldMcp.push(frame);
      return;
    }
    if (!toHost.closed) toHost.send(frame);
  };
  toHost.onClose = () => toCp.close();
  toCp.onClose = () => toHost.close();
  return {
    hostEnd,
    invalid,
    state,
    drop: () => toHost.close(),
    releaseCredit: () => {
      state.holdCredit = false;
      for (const frame of held.splice(0)) toHost.send(frame);
    },
    releaseMcpResults: () => {
      state.holdMcpResults = false;
      for (const frame of heldMcp.splice(0)) toHost.send(frame);
    },
  };
}

const agents: HostAgent[] = [];
const tempDirs: string[] = [];
afterEach(() => {
  for (const agent of agents.splice(0)) agent.stop();
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

async function setup(
  options: {
    driver?: FakeDriver;
    store?: JobStore;
    cp?: FakeControlPlane;
    log?: (message: string) => void;
    tokenTimeoutMs?: number;
    mcpTimeoutMs?: number;
    wakeTimeoutMs?: number;
    runningHusks?: number;
    capacityIntervalMs?: number;
    instanceKind?: "vm" | "container";
    restartClock?: RestartClock;
    heartbeatClock?: HeartbeatClock;
    backupDir?: string;
    stopWakeTimeoutMs?: number;
    stopProbeTimeoutMs?: number;
  } = {},
) {
  const driver = options.driver ?? new FakeDriver();
  const agent = new HostAgent({
    hostId: "chocolate",
    hostAgentVersion: "test",
    driver,
    instanceKind: options.instanceKind,
    store: options.store,
    log: options.log ?? (() => {}),
    tokenTimeoutMs: options.tokenTimeoutMs,
    mcpTimeoutMs: options.mcpTimeoutMs,
    wakeTimeoutMs: options.wakeTimeoutMs,
    runningHusks: options.runningHusks,
    capacityIntervalMs: options.capacityIntervalMs,
    restartClock: options.restartClock,
    heartbeatClock: options.heartbeatClock,
    backupDir: options.backupDir,
    stopWakeTimeoutMs: options.stopWakeTimeoutMs,
    stopProbeTimeoutMs: options.stopProbeTimeoutMs,
  });
  agents.push(agent);
  await agent.init();
  const cp = options.cp ?? new FakeControlPlane({ tokens: projectTokens });
  const wire = link(cp);
  expect((await agent.connect(wire.hostEnd)).type).toBe("register.accepted");
  await settle();
  return { driver, agent, cp, wire };
}

test("a husk goes through spawn, exec, pause, wake, and delete", async () => {
  const driver = new FakeDriver({
    exec: (_husk, command) => ({
      exitCode: 0,
      stdout: `${command.join(" ")}\n`,
      stderr: "",
    }),
  });
  const { cp, wire } = await setup({ driver });
  expect(cp.capacity.get("chocolate")?.memoryMiB.free).toBe(32768);

  expect(await cp.sendJob("chocolate", spawn)).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  // The clone used a token the control plane gave for this husk's repo.
  const clone = driver.execs.find((e) => e.command.includes(project.repo));
  expect(clone?.command).toContain(REPO_DIR);
  // It reaches the clone on stdin, never in the command's arguments.
  expect(clone?.options.stdin).toBe(
    `${btoa("x-access-token:ghs_for_husk-1")}\n`,
  );
  expect(JSON.stringify(clone?.command)).not.toContain("ghs_for_husk-1");
  // The token relay runs in the new husk.
  expect(
    driver.processes.some((p) =>
      (p as FakeProcess).command.includes(HUSK_FILES.relayBridge),
    ),
  ).toBe(true);

  const exec = await cp.sendJob("chocolate", {
    kind: "exec",
    huskId: "husk-1",
    command: ["echo", "hi"],
  });
  expect(exec).toEqual({
    ok: true,
    output: {
      kind: "exec",
      huskId: "husk-1",
      exitCode: 0,
      stdout: "echo hi\n",
      stderr: "",
    },
  });
  expect(driver.execs.at(-1)?.options).toMatchObject({
    user: "husk",
    cwd: REPO_DIR,
  });

  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  await settle();
  // A paused husk still holds its memory.
  expect(cp.capacity.get("chocolate")?.memoryMiB.free).toBe(32768 - 2048);
  const execPaused = await cp.sendJob("chocolate", {
    kind: "exec",
    huskId: "husk-1",
    command: ["true"],
  });
  expect(execPaused.ok ? undefined : execPaused.error.code).toBe(
    "invalid-state",
  );

  await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" });
  await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" });
  await settle();
  expect(cp.capacity.get("chocolate")?.memoryMiB.free).toBe(32768);
  expect(cp.stateReports.map((r) => r.state)).toEqual([
    "creating",
    "running",
    "paused",
    "running",
    "deleted",
  ]);
  const missing = await cp.sendJob("chocolate", {
    kind: "wake",
    huskId: "husk-1",
  });
  expect(missing.ok ? undefined : missing.error.code).toBe("husk-not-found");
  expect(wire.invalid).toEqual([]);
});

/**
 * A fake host whose husks have a real git repo and home on this machine.
 * The backup script, the backup reads, and `.agents/resume` run here; the
 * other steps only pass. The "clone" clones a local origin repo.
 */
function localHusks() {
  const root = mkdtempSync(join(tmpdir(), "husks-"));
  tempDirs.push(root);
  const origin = join(root, "origin.git");
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(root, "init", "-q", "-b", "main", "--bare", origin);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "README"), "base\n");
  git(seed, "add", "README");
  git(seed, "commit", "-qm", "base");
  git(seed, "push", "-q", origin, "main");
  const repo = (huskId: string) => join(root, huskId, "repo");
  const home = (huskId: string) => join(root, huskId, "home");
  const worktrees = (huskId: string) => join(root, huskId, "worktrees");
  const marker = (huskId: string) => join(root, huskId, "no-repo");
  const map = (huskId: string, arg: string) =>
    arg === HUSK_FILES.noRepoMarker
      ? marker(huskId)
      : arg === REPO_DIR
        ? repo(huskId)
        : arg === WORKTREES_DIR
          ? worktrees(huskId)
          : arg === "/home/husk"
            ? home(huskId)
            : arg === RESUME_LOG
              ? join(home(huskId), "resume.log")
              : arg;
  const runs: { huskId: string; command: string[] }[] = [];
  const hooks: { beforeRestore?: (huskId: string) => void } = {};
  // A git that plays a private repo: a fetch without the clone's auth
  // header fails. It logs each fetch's header and arguments.
  const bin = join(root, "bin");
  const fetches = join(root, "fetches.log");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
if [ "$1" = fetch ]; then
  printf '%s|%s\\n' "\${GIT_CONFIG_VALUE_1:-}" "$*" >> '${fetches}'
  case "\${GIT_CONFIG_VALUE_1:-}" in
    "Authorization: Basic "?*) ;;
    *) echo "fatal: Authentication failed" >&2; exit 128 ;;
  esac
fi
exec '${Bun.which("git")}' "$@"
`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const driver = new FakeDriver({
    exec: async (huskId, command, options) => {
      const local =
        (command[0] === "node" && command.includes("--input-type=module")) ||
        (command[0] === "bash" && command.includes(RESUME_LOG)) ||
        (command[0] === "rm" && command.some((a) => a.includes("hd-backup-")));
      if (command[0] === "sh" && command.includes(HUSK_FILES.noRepoMarker)) {
        // A husk with no repo (#1032): a new VM from the base image, with
        // an empty /workspace/repo, and the marker that the spawn installs.
        rmSync(join(root, huskId), { recursive: true, force: true });
        mkdirSync(home(huskId), { recursive: true });
        mkdirSync(repo(huskId), { recursive: true });
        writeFileSync(marker(huskId), "");
        hooks.beforeRestore?.(huskId);
      }
      if (command[0] === "bash" && command.includes(project.repo)) {
        // A new VM starts empty.
        rmSync(join(root, huskId), { recursive: true, force: true });
        mkdirSync(home(huskId), { recursive: true });
        // A template's clone has only the base branch.
        git(
          root,
          "clone",
          "-q",
          "--no-local",
          "--single-branch",
          "-b",
          "main",
          origin,
          repo(huskId),
        );
        hooks.beforeRestore?.(huskId);
      }
      if (!local) return { exitCode: 0, stdout: "", stderr: "" };
      runs.push({ huskId, command });
      const child = Bun.spawn(
        command.map((arg) => map(huskId, arg)),
        {
          cwd: options.cwd ? map(huskId, options.cwd) : root,
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
          stdin: Buffer.from(options.stdin ?? ""),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
    open: (huskId, command) =>
      command[0] === "head"
        ? spawnProcess(command)
        : new FakeProcess(huskId, command),
  });
  return {
    root,
    origin,
    repo,
    home,
    worktrees,
    git,
    driver,
    runs,
    fetches,
    hooks,
    backupDir: join(root, "backups"),
  };
}

/** Stops a husk, which writes its backup, and deletes it with keepBackup. */
async function stopAndKeepBackup(
  cp: FakeControlPlane,
  huskId: string,
): Promise<void> {
  await cp.sendJob("chocolate", { kind: "stop", huskId });
  await cp.sendJob("chocolate", { kind: "delete", huskId, keepBackup: true });
}

async function setupLocal(
  options: {
    backupLimitBytes?: number;
    env?: ConstructorParameters<typeof FakeControlPlane>[0] extends infer O
      ? O extends { env?: infer E }
        ? E
        : never
      : never;
  } = {},
) {
  const host = localHusks();
  const logs: string[] = [];
  const agent = new HostAgent({
    hostId: "chocolate",
    hostAgentVersion: "test",
    driver: host.driver,
    backupDir: host.backupDir,
    backupLimitBytes: options.backupLimitBytes,
    log: (message) => logs.push(message),
  });
  agents.push(agent);
  await agent.init();
  const cp = new FakeControlPlane({ tokens: projectTokens, env: options.env });
  const wire = link(cp);
  expect((await agent.connect(wire.hostEnd)).type).toBe("register.accepted");
  await settle();
  return { ...host, agent, cp, wire, logs };
}

/** Leaves the five kinds of work that a backup keeps in husk-1. */
function makeWork(host: ReturnType<typeof localHusks>) {
  const repo = host.repo("husk-1");
  host.git(repo, "checkout", "-qb", "feature");
  writeFileSync(join(repo, "feature.txt"), "unpushed\n");
  host.git(repo, "add", "feature.txt");
  host.git(repo, "commit", "-qm", "unpushed");
  writeFileSync(join(repo, "README"), "base\nchanged\n");
  writeFileSync(join(repo, "untracked.txt"), "untracked\n");
  mkdirSync(join(repo, ".amp/in/orb-backup"), { recursive: true });
  writeFileSync(join(repo, ".amp/in/orb-backup/kept.txt"), "orb\n");
  const session = join(host.home("husk-1"), ".claude/projects/-workspace-repo");
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, "session.jsonl"), '{"turn":1}\n');
}

test("stop backs up and shrinks a husk, and a spawn with restoreFrom restores all of its work", async () => {
  const host = await setupLocal();
  const { cp, driver, wire } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  // A symlink out of the repo is kept only as a link, and one in
  // orb-backup is not backed up, so nothing outside is read or written.
  symlinkSync("/etc", join(host.repo("husk-1"), "escape"));
  symlinkSync(
    "/etc/passwd",
    join(host.repo("husk-1"), ".amp/in/orb-backup/passwd"),
  );

  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  // A paused husk is resumed for the backup.
  const stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  if (!stopped.ok || stopped.output.kind !== "stop")
    throw new Error("stop failed");
  expect(stopped.output.backup?.dropped).toEqual([]);
  const file = backupFile(host.backupDir, "husk-1");
  expect(stopped.output.backup?.bytes).toBe(statSync(file).size);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file).includes("root:x:0:0")).toBe(false);
  expect(driver.husks.get("husk-1")).toMatchObject({
    state: "stopped",
    shrunk: true,
  });
  // The relay stopped with the VM.
  expect(
    driver.processes.every((p) => (p as FakeProcess).killed !== false),
  ).toBe(true);

  // A stop of a stopped husk only makes sure of the shrink.
  const again = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  expect(again).toEqual({
    ok: true,
    output: { kind: "stop", huskId: "husk-1", backup: null },
  });
  expect(driver.calls.get("stop:husk-1")).toBe(2);

  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  expect(statSync(file).isFile()).toBe(true);

  expect(
    await cp.sendJob("chocolate", {
      ...spawn,
      huskId: "husk-2",
      restoreFrom: "husk-1",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-2", restored: true },
  });
  const repo = host.repo("husk-2");
  expect(host.git(repo, "branch", "--show-current")).toBe("feature");
  expect(host.git(repo, "log", "-1", "--format=%s")).toBe("unpushed");
  expect(readFileSync(join(repo, "README"), "utf8")).toBe("base\nchanged\n");
  expect(readFileSync(join(repo, "untracked.txt"), "utf8")).toBe("untracked\n");
  expect(readFileSync(join(repo, ".amp/in/orb-backup/kept.txt"), "utf8")).toBe(
    "orb\n",
  );
  expect(existsSync(join(repo, ".amp/in/orb-backup/passwd"))).toBe(false);
  expect(readlinkSync(join(repo, "escape"))).toBe("/etc");
  expect(
    readFileSync(
      join(
        host.home("husk-2"),
        ".claude/projects/-workspace-repo/session.jsonl",
      ),
      "utf8",
    ),
  ).toBe('{"turn":1}\n');
  // The restore deletes the backup.
  expect(existsSync(file)).toBe(false);
  // Every step in the husk ran as husk.
  expect(
    driver.execs
      .filter((e) => host.runs.some((r) => r.command === e.command))
      .every((e) => e.options.user === "husk"),
  ).toBe(true);

  // Without a backup, a restoreFrom spawn still succeeds.
  expect(
    await cp.sendJob("chocolate", {
      ...spawn,
      huskId: "husk-3",
      restoreFrom: "husk-9",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-3", restored: false },
  });
  expect(wire.invalid).toEqual([]);
});

test("a backup over the configured limit drops untracked files, then orb-backup, and keeps git and the session", async () => {
  // HD_BACKUP_LIMIT_MIB=1, as hd-setup install --backup-limit-mib 1 writes it.
  const host = await setupLocal({ backupLimitBytes: backupLimitBytes("1") });
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  // Under the default limit of 100 MiB, but over 1 MiB. getRandomValues
  // fills at most 64 KiB at a time.
  const big = Buffer.concat(
    Array.from({ length: 17 }, () =>
      crypto.getRandomValues(new Uint8Array(64 * 1024)),
    ),
  );
  writeFileSync(join(host.repo("husk-1"), "big-untracked.bin"), big);
  let stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  if (!stopped.ok || stopped.output.kind !== "stop")
    throw new Error("stop failed");
  expect(stopped.output.backup?.dropped).toEqual(["untracked"]);
  expect(stopped.output.backup?.bytes).toBeLessThanOrEqual(1024 * 1024);

  await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" });
  writeFileSync(join(host.repo("husk-1"), ".amp/in/orb-backup/big.bin"), big);
  stopped = await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  if (!stopped.ok || stopped.output.kind !== "stop")
    throw new Error("stop failed");
  expect(stopped.output.backup?.dropped).toEqual(["untracked", "orb-backup"]);

  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  const repo = host.repo("husk-2");
  expect(host.git(repo, "log", "-1", "--format=%s")).toBe("unpushed");
  expect(readFileSync(join(repo, "README"), "utf8")).toBe("base\nchanged\n");
  expect(existsSync(join(repo, "untracked.txt"))).toBe(false);
  expect(existsSync(join(repo, ".amp/in/orb-backup"))).toBe(false);
  expect(
    existsSync(
      join(
        host.home("husk-2"),
        ".claude/projects/-workspace-repo/session.jsonl",
      ),
    ),
  ).toBe(true);
});

test("a restore fetches a pushed branch that the template clone lacks, with the clone token and no relay", async () => {
  const host = await setupLocal();
  const { cp, driver } = host;
  await cp.sendJob("chocolate", spawn);
  const repo1 = host.repo("husk-1");
  host.git(repo1, "checkout", "-qb", "feature");
  writeFileSync(join(repo1, "pushed.txt"), "pushed\n");
  host.git(repo1, "add", "pushed.txt");
  host.git(repo1, "commit", "-qm", "pushed");
  host.git(repo1, "push", "-q", "origin", "feature");
  // As after a push from a husk, origin/feature now names the commit, so
  // the bundle leaves it out and needs it as a prerequisite.
  host.git(
    repo1,
    "fetch",
    "-q",
    "origin",
    "feature:refs/remotes/origin/feature",
  );
  writeFileSync(join(repo1, "unpushed.txt"), "unpushed\n");
  host.git(repo1, "add", "unpushed.txt");
  host.git(repo1, "commit", "-qm", "unpushed");
  await stopAndKeepBackup(cp, "husk-1");

  const restoreExec = driver.execs.length;
  expect(
    await cp.sendJob("chocolate", {
      ...spawn,
      huskId: "husk-2",
      restoreFrom: "husk-1",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-2", restored: true },
  });
  const repo2 = host.repo("husk-2");
  expect(host.git(repo2, "log", "--format=%s", "-2")).toBe("unpushed\npushed");
  expect(host.git(repo2, "branch", "--show-current")).toBe("feature");
  // The fetch had the clone's token as a header, not in its arguments.
  expect(readFileSync(host.fetches, "utf8")).toBe(
    `Authorization: Basic ${btoa("x-access-token:ghs_for_husk-2")}|fetch --quiet origin +refs/heads/*:refs/remotes/origin/*\n`,
  );
  const restore = driver.execs
    .slice(restoreExec)
    .find((e) => e.command.includes("restore"));
  expect(JSON.stringify(restore?.command)).not.toContain("ghs_for_husk-2");
});

/**
 * Pushes a new commit on `branch` from `path` in husk-1, as a thread does
 * before its pull request, so the backup has no bundle for it. Then, as a
 * squash merge does, deletes the branch on origin. If `keepPullRef`, origin
 * keeps the commit as refs/pull/1/head, as GitHub does; if not, origin
 * deletes the commit. Origin serves any commit that it has by its SHA, as
 * GitHub does. Returns the commit.
 */
function pushThenDeleteBranch(
  host: ReturnType<typeof localHusks>,
  path: string,
  branch: string,
  keepPullRef: boolean,
): string {
  writeFileSync(join(path, `${branch}.txt`), `${branch}\n`);
  host.git(path, "add", `${branch}.txt`);
  host.git(path, "commit", "-qm", `${branch} pushed`);
  const commit = host.git(path, "rev-parse", "HEAD");
  host.git(path, "push", "-q", "origin", branch);
  host.git(
    path,
    "fetch",
    "-q",
    "origin",
    `${branch}:refs/remotes/origin/${branch}`,
  );
  const { origin } = host;
  host.git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  if (keepPullRef) host.git(origin, "update-ref", "refs/pull/1/head", commit);
  host.git(origin, "update-ref", "-d", `refs/heads/${branch}`);
  if (!keepPullRef) {
    host.git(origin, "reflog", "expire", "--expire=now", "--all");
    host.git(origin, "gc", "-q", "--prune=now");
    expect(() =>
      host.git(origin, "cat-file", "-e", `${commit}^{commit}`),
    ).toThrow();
  }
  return commit;
}

test("a restore fetches by its SHA a pushed head whose branch was deleted, and restores the changes", async () => {
  const host = await setupLocal();
  const { cp, driver } = host;
  await cp.sendJob("chocolate", spawn);
  const repo1 = host.repo("husk-1");
  host.git(repo1, "checkout", "-qb", "feature");
  const head = pushThenDeleteBranch(host, repo1, "feature", true);
  writeFileSync(join(repo1, "README"), "base\nchanged\n");
  writeFileSync(join(repo1, "untracked.txt"), "untracked\n");
  await stopAndKeepBackup(cp, "husk-1");
  // The bundle leaves out a pushed commit.
  expect(backupPartNames(backupFile(host.backupDir, "husk-1"))).not.toContain(
    "git",
  );

  const restoreExec = driver.execs.length;
  expect(
    await cp.sendJob("chocolate", {
      ...spawn,
      huskId: "husk-2",
      restoreFrom: "husk-1",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-2", restored: true },
  });
  const repo2 = host.repo("husk-2");
  expect(host.git(repo2, "rev-parse", "HEAD")).toBe(head);
  expect(host.git(repo2, "branch", "--show-current")).toBe("feature");
  expect(readFileSync(join(repo2, "README"), "utf8")).toBe("base\nchanged\n");
  expect(readFileSync(join(repo2, "untracked.txt"), "utf8")).toBe(
    "untracked\n",
  );
  // Both fetches had the clone's token as a header, not in their arguments.
  const header = `Authorization: Basic ${btoa("x-access-token:ghs_for_husk-2")}`;
  expect(readFileSync(host.fetches, "utf8")).toBe(
    `${header}|fetch --quiet origin +refs/heads/*:refs/remotes/origin/*\n` +
      `${header}|fetch --quiet origin ${head}\n`,
  );
  const restore = driver.execs
    .slice(restoreExec)
    .find((e) => e.command.includes("restore"));
  expect(JSON.stringify(restore?.command)).not.toContain("ghs_for_husk-2");
});

test("a restore fetches by its SHA a pushed worktree head whose branch was deleted", async () => {
  const host = await setupLocal();
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  const worktrees = host.worktrees("husk-1");
  mkdirSync(worktrees, { recursive: true });
  const a = join(worktrees, "aaaa");
  host.git(host.repo("husk-1"), "worktree", "add", "-q", "-b", "sub-a", a);
  const head = pushThenDeleteBranch(host, a, "sub-a", true);
  writeFileSync(join(a, "README"), "base\na changed\n");
  await stopAndKeepBackup(cp, "husk-1");
  expect(backupPartNames(backupFile(host.backupDir, "husk-1"))).not.toContain(
    "git",
  );

  expect(
    await cp.sendJob("chocolate", {
      ...spawn,
      huskId: "husk-2",
      restoreFrom: "husk-1",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-2", restored: true },
  });
  const a2 = join(host.worktrees("husk-2"), "aaaa");
  expect(host.git(a2, "rev-parse", "HEAD")).toBe(head);
  expect(host.git(a2, "branch", "--show-current")).toBe("sub-a");
  expect(readFileSync(join(a2, "README"), "utf8")).toBe("base\na changed\n");
  expect(readFileSync(host.fetches, "utf8")).toContain(
    `|fetch --quiet origin ${head}\n`,
  );
});

test("a restore whose pushed head is no longer on origin gives restore-failed and keeps the backup", async () => {
  const host = await setupLocal();
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  const repo1 = host.repo("husk-1");
  host.git(repo1, "checkout", "-qb", "feature");
  const head = pushThenDeleteBranch(host, repo1, "feature", false);
  await stopAndKeepBackup(cp, "husk-1");
  const file = backupFile(host.backupDir, "husk-1");
  const backup = readFileSync(file);

  const result = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  if (result.ok) throw new Error("the spawn did not fail");
  expect(result.error.code).toBe("restore-failed");
  expect(result.error.message).toContain(`commit ${head} is not in the repo`);
  expect(readFileSync(file)).toEqual(backup);
  expect(readFileSync(host.fetches, "utf8")).toContain(
    `|fetch --quiet origin ${head}\n`,
  );
  // The log line gives the reason (#1008).
  expect(host.logs.filter((l) => l.startsWith("restore of "))).toEqual([
    expect.stringMatching(
      new RegExp(
        `^restore of husk husk-2 from husk husk-1: failed in \\d+ ms: the restore failed in the husk: commit ${head} is not in the repo$`,
      ),
    ),
  ]);
});

/** The log lines of restores. */
const restoreLines = (logs: string[]) =>
  logs.filter((line) => line.startsWith("restore of "));

test("each restore logs one line with ok and its duration, and no token or file content (#1008)", async () => {
  const host = await setupLocal();
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  await stopAndKeepBackup(cp, "husk-1");
  expect(restoreLines(host.logs)).toEqual([]);

  expect(
    await cp.sendJob("chocolate", {
      ...spawn,
      huskId: "husk-2",
      restoreFrom: "husk-1",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-2", restored: true },
  });
  // husk-1 has no backup now, so this restore has nothing to restore.
  expect(
    await cp.sendJob("chocolate", {
      ...spawn,
      huskId: "husk-3",
      restoreFrom: "husk-1",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-3", restored: false },
  });
  // A spawn with no restoreFrom logs no restore line.
  expect(
    (await cp.sendJob("chocolate", { ...spawn, huskId: "husk-4" })).ok,
  ).toBe(true);
  expect(restoreLines(host.logs)).toEqual([
    expect.stringMatching(
      /^restore of husk husk-2 from husk husk-1: ok in \d+ ms$/,
    ),
    expect.stringMatching(
      /^restore of husk husk-3 from husk husk-1: ok in \d+ ms \(no backup\)$/,
    ),
  ]);
  const all = host.logs.join("\n");
  for (const secret of [
    "ghs_for_",
    btoa("x-access-token:ghs_for_husk-2"),
    "unpushed",
    "untracked",
    '{"turn":1}',
  ]) {
    expect(all).not.toContain(secret);
  }
});

test("a failed restore logs one line with its reason, with no token, URL credentials, or file content (#1008)", async () => {
  const host = await setupLocal();
  const { cp, driver } = host;
  await cp.sendJob("chocolate", spawn);
  await stopAndKeepBackup(cp, "husk-1");
  const basic = btoa("x-access-token:ghs_for_husk-2");
  // A husk is untrusted, so its error can hold anything. Dummy values only.
  const error =
    "git fetch failed: fatal: unable to access " +
    "'https://x-access-token:ghs_for_husk-2@github.com/o/r/': " +
    `Authorization: Basic ${basic} auth=${basic} ghp_${"x".repeat(36)} ` +
    "https://user:pass-not-real@example.com/x\n" +
    "file content line 1\nfile content line 2";
  const exec = driver.exec.bind(driver);
  driver.exec = (huskId, command, options) =>
    command.includes("restore")
      ? Promise.resolve({
          exitCode: 1,
          stdout: `${JSON.stringify({ error })}\n`,
          stderr: "",
        })
      : exec(huskId, command, options);

  const result = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  if (result.ok) throw new Error("the spawn did not fail");
  expect(result.error.code).toBe("restore-failed");
  const lines = restoreLines(host.logs);
  expect(lines).toEqual([
    expect.stringMatching(
      /^restore of husk husk-2 from husk husk-1: failed in \d+ ms: the restore failed in the husk: git fetch failed: fatal: unable to access 'https:\/\/\[redacted\]@github\.com\/o\/r\/': /,
    ),
  ]);
  for (const secret of [
    "ghs_for_",
    basic,
    "ghp_",
    "pass-not-real",
    "file content",
  ]) {
    expect(lines[0]).not.toContain(secret);
  }
});

test("restoreLogReason keeps one line of at most RESTORE_REASON_MAX characters, and removes tokens", () => {
  expect(restoreLogReason("a\nb")).toBe("a");
  const long = restoreLogReason("x".repeat(RESTORE_REASON_MAX + 50));
  expect(long).toBe(`${"x".repeat(RESTORE_REASON_MAX)}...`);
  expect(
    restoreLogReason(
      `t=plain-token-not-real b=${btoa("x-access-token:plain-token-not-real")}`,
      "plain-token-not-real",
    ),
  ).toBe("t=[redacted] b=[redacted]");
  expect(
    restoreLogReason(
      `hdt_${"a".repeat(43)} hdh_${"b".repeat(43)} hd_mcp_${"c".repeat(30)} ghs_${"d".repeat(36)} github_pat_${"e".repeat(40)} sk-ant-${"f".repeat(20)} Bearer abc.def token xyz`,
    ),
  ).toBe(
    "[redacted] [redacted] [redacted] [redacted] [redacted] [redacted] Bearer [redacted] token [redacted]",
  );
  expect(restoreLogReason("see https://a:b@host/x and ssh://git@host/y")).toBe(
    "see https://[redacted]@host/x and ssh://[redacted]@host/y",
  );
});

/**
 * Leaves work in two worktrees of husk-1 under its worktrees directory:
 * `aaaa` on branch `sub-a` with an unpushed commit, and `bbbb` detached on
 * a commit that no branch has. Each has changes, a staged new file, and an
 * untracked file.
 */
function makeWorktreeWork(host: ReturnType<typeof localHusks>) {
  const repo = host.repo("husk-1");
  const worktrees = host.worktrees("husk-1");
  mkdirSync(worktrees, { recursive: true });
  const a = join(worktrees, "aaaa");
  const b = join(worktrees, "bbbb");
  host.git(repo, "worktree", "add", "-q", "-b", "sub-a", a);
  host.git(repo, "worktree", "add", "-q", "--detach", b);
  for (const [path, name] of [
    [a, "a"],
    [b, "b"],
  ] as const) {
    writeFileSync(join(path, `${name}-commit.txt`), `${name} commit\n`);
    host.git(path, "add", `${name}-commit.txt`);
    host.git(path, "commit", "-qm", `${name} unpushed`);
    writeFileSync(join(path, "README"), `base\n${name} changed\n`);
    writeFileSync(join(path, `${name}-staged.txt`), `${name} staged\n`);
    host.git(path, "add", `${name}-staged.txt`);
    writeFileSync(join(path, `${name}-untracked.txt`), `${name} untracked\n`);
  }
  return { a, b, bHead: host.git(b, "rev-parse", "HEAD") };
}

/** The part names in the header of a backup file. */
function backupPartNames(file: string): string[] {
  const data = readFileSync(file);
  const header = JSON.parse(data.subarray(0, data.indexOf(10)).toString());
  return header.parts.map((part: { name: string }) => part.name);
}

test("a stop and a restore keep the commits, changes, and untracked files of the repo and of each worktree, and follow no symlink", async () => {
  const host = await setupLocal();
  const { cp, wire } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  const { a, bHead } = makeWorktreeWork(host);
  // A symlink in a worktree is kept only as a link.
  symlinkSync("/etc", join(a, "escape"));
  // A worktree outside the worktrees directory is not backed up: not
  // through a symlink to it there, and not for a plain directory there
  // with its name.
  const outside = join(host.root, "elsewhere", "eeee");
  host.git(host.repo("husk-1"), "worktree", "add", "-q", "-b", "out", outside);
  writeFileSync(join(outside, "outside-secret.txt"), "outside secret\n");
  symlinkSync(outside, join(host.worktrees("husk-1"), "cccc"));
  mkdirSync(join(host.worktrees("husk-1"), "eeee"));
  // A worktree whose directory became a symlink is not backed up.
  const swapped = join(host.worktrees("husk-1"), "dddd");
  host.git(host.repo("husk-1"), "worktree", "add", "-q", "-b", "sw", swapped);
  rmSync(swapped, { recursive: true, force: true });
  symlinkSync(outside, swapped);

  await stopAndKeepBackup(cp, "husk-1");
  const file = backupFile(host.backupDir, "husk-1");
  expect(backupPartNames(file)).toEqual([
    "git",
    "changes",
    "untracked",
    "session",
    "orb-backup",
    "worktrees",
    "worktree-changes",
    "worktree-untracked",
  ]);
  expect(readFileSync(file).includes("outside secret")).toBe(false);

  expect(
    await cp.sendJob("chocolate", {
      ...spawn,
      huskId: "husk-2",
      restoreFrom: "husk-1",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-2", restored: true },
  });
  const repo = host.repo("husk-2");
  expect(host.git(repo, "branch", "--show-current")).toBe("feature");
  expect(host.git(repo, "log", "-1", "--format=%s")).toBe("unpushed");
  expect(readFileSync(join(repo, "README"), "utf8")).toBe("base\nchanged\n");
  expect(readFileSync(join(repo, "untracked.txt"), "utf8")).toBe("untracked\n");

  const worktrees = host.worktrees("husk-2");
  const a2 = join(worktrees, "aaaa");
  const b2 = join(worktrees, "bbbb");
  expect(host.git(a2, "branch", "--show-current")).toBe("sub-a");
  expect(host.git(b2, "branch", "--show-current")).toBe("");
  expect(host.git(b2, "rev-parse", "HEAD")).toBe(bHead);
  for (const [path, name] of [
    [a2, "a"],
    [b2, "b"],
  ] as const) {
    expect(host.git(path, "log", "-1", "--format=%s")).toBe(`${name} unpushed`);
    expect(readFileSync(join(path, "README"), "utf8")).toBe(
      `base\n${name} changed\n`,
    );
    expect(readFileSync(join(path, `${name}-staged.txt`), "utf8")).toBe(
      `${name} staged\n`,
    );
    expect(readFileSync(join(path, `${name}-untracked.txt`), "utf8")).toBe(
      `${name} untracked\n`,
    );
  }
  expect(readlinkSync(join(a2, "escape"))).toBe("/etc");
  expect(existsSync(join(worktrees, "cccc"))).toBe(false);
  expect(existsSync(join(worktrees, "dddd"))).toBe(false);
  expect(existsSync(join(worktrees, "eeee"))).toBe(false);
  // The worktrees are worktrees of the restored repo.
  expect(host.git(repo, "worktree", "list", "--porcelain")).toContain(
    `worktree ${a2}\n`,
  );
  expect(wire.invalid).toEqual([]);
});

test("a backup over the limit drops the untracked files of the repo and of every worktree together, and keeps the worktree changes", async () => {
  const host = await setupLocal({ backupLimitBytes: backupLimitBytes("1") });
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  const { a } = makeWorktreeWork(host);
  // Each worktree is under the limit alone; with the repo it is over.
  const half = () =>
    Buffer.concat(
      Array.from({ length: 9 }, () =>
        crypto.getRandomValues(new Uint8Array(64 * 1024)),
      ),
    );
  writeFileSync(join(host.repo("husk-1"), "big-untracked.bin"), half());
  writeFileSync(join(a, "big-untracked.bin"), half());
  const stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  if (!stopped.ok || stopped.output.kind !== "stop")
    throw new Error("stop failed");
  expect(stopped.output.backup?.dropped).toEqual(["untracked"]);
  expect(stopped.output.backup?.bytes).toBeLessThanOrEqual(1024 * 1024);
  const file = backupFile(host.backupDir, "husk-1");
  expect(backupPartNames(file)).toEqual([
    "git",
    "changes",
    "session",
    "orb-backup",
    "worktrees",
    "worktree-changes",
  ]);

  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  const a2 = join(host.worktrees("husk-2"), "aaaa");
  expect(readFileSync(join(a2, "README"), "utf8")).toBe("base\na changed\n");
  expect(existsSync(join(a2, "a-untracked.txt"))).toBe(false);
  expect(existsSync(join(host.repo("husk-2"), "untracked.txt"))).toBe(false);
});

test("a backup from a husk with no worktrees has only the parts of an older host agent, and restores no worktree", async () => {
  const host = await setupLocal();
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  // An empty worktrees directory is the same as none.
  mkdirSync(host.worktrees("husk-1"));
  await stopAndKeepBackup(cp, "husk-1");
  expect(backupPartNames(backupFile(host.backupDir, "husk-1"))).toEqual([
    "git",
    "changes",
    "untracked",
    "session",
    "orb-backup",
  ]);
  await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  const repo = host.repo("husk-2");
  expect(host.git(repo, "log", "-1", "--format=%s")).toBe("unpushed");
  expect(readFileSync(join(repo, "untracked.txt"), "utf8")).toBe("untracked\n");
  expect(existsSync(host.worktrees("husk-2"))).toBe(false);
  expect(host.git(repo, "worktree", "list", "--porcelain")).not.toContain(
    "worktrees",
  );
});

test("a backup file that an older host agent wrote restores", async () => {
  const host = await setupLocal();
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  const head = host.git(host.repo("husk-1"), "rev-parse", "HEAD");
  // The form of husk/backup.mjs before worktrees: version 1, with the
  // parts git, changes, untracked, session, and orb-backup only.
  const changes = Buffer.from(
    [
      "diff --git a/README b/README",
      "--- a/README",
      "+++ b/README",
      "@@ -1 +1,2 @@",
      " base",
      "+old agent",
      "",
    ].join("\n"),
  );
  const session = Buffer.concat([
    Buffer.from(
      `${JSON.stringify({ path: "s.jsonl", mode: 0o600, bytes: 4 })}\n`,
    ),
    Buffer.from("old\n"),
  ]);
  const header = `${JSON.stringify({
    version: 1,
    branch: "main",
    head,
    parts: [
      { name: "changes", bytes: changes.length },
      { name: "session", bytes: session.length },
    ],
  })}\n`;
  mkdirSync(host.backupDir, { recursive: true });
  writeFileSync(
    backupFile(host.backupDir, "husk-1"),
    Buffer.concat([Buffer.from(header), changes, session]),
  );
  expect(
    await cp.sendJob("chocolate", {
      ...spawn,
      huskId: "husk-2",
      restoreFrom: "husk-1",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-2", restored: true },
  });
  expect(readFileSync(join(host.repo("husk-2"), "README"), "utf8")).toBe(
    "base\nold agent\n",
  );
  expect(
    readFileSync(
      join(host.home("husk-2"), ".claude/projects/-workspace-repo/s.jsonl"),
      "utf8",
    ),
  ).toBe("old\n");
});

test("a restore refuses a worktrees directory that is a symlink, and writes nothing through it", async () => {
  const host = await setupLocal();
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  makeWorktreeWork(host);
  await stopAndKeepBackup(cp, "husk-1");
  // The new husk's worktrees directory is a symlink. The clone step makes
  // a new husk directory, so put the link in place from the clone's exec.
  const target = join(host.root, "target");
  mkdirSync(target);
  host.hooks.beforeRestore = (huskId) =>
    symlinkSync(target, host.worktrees(huskId));
  const result = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  if (result.ok) throw new Error("the spawn did not fail");
  expect(result.error.code).toBe("restore-failed");
  expect(result.error.message).toContain("is not a directory");
  expect(readdirSync(target)).toEqual([]);
});

test("a restore refuses a worktree ID that is not one plain name, and makes no directory", async () => {
  const host = await setupLocal();
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  const head = host.git(host.repo("husk-1"), "rev-parse", "HEAD");
  for (const [n, id] of ["../x", "a/b", ".x"].entries()) {
    const worktrees = Buffer.from(JSON.stringify([{ id, branch: null, head }]));
    const header = `${JSON.stringify({
      version: 1,
      branch: "main",
      head,
      parts: [{ name: "worktrees", bytes: worktrees.length }],
    })}\n`;
    const from = `old-${n}`;
    mkdirSync(host.backupDir, { recursive: true });
    writeFileSync(
      backupFile(host.backupDir, from),
      Buffer.concat([Buffer.from(header), worktrees]),
    );
    const huskId = `husk-${n + 2}`;
    const result = await cp.sendJob("chocolate", {
      ...spawn,
      huskId,
      restoreFrom: from,
    });
    if (result.ok) throw new Error(`the spawn with ${id} did not fail`);
    expect(result.error.code).toBe("restore-failed");
    expect(result.error.message).toContain("bad worktree");
    // The clone made only the repo and the home.
    expect(readdirSync(join(host.root, huskId)).sort()).toEqual([
      "home",
      "repo",
    ]);
  }
});

test("a worktree's changes over the limit give worktree-changes -1 and fail the stop", async () => {
  const limit = backupLimitBytes("1");
  const host = await setupLocal({ backupLimitBytes: limit });
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  const { a } = makeWorktreeWork(host);
  writeFileSync(join(a, "big.bin"), "");
  host.git(a, "add", "big.bin");
  host.git(a, "commit", "-qm", "big");
  // A tracked change over 1 MiB: its binary diff is larger still.
  writeFileSync(
    join(a, "big.bin"),
    Buffer.concat(
      Array.from({ length: 17 }, () =>
        crypto.getRandomValues(new Uint8Array(64 * 1024)),
      ),
    ),
  );
  // As the host agent runs it.
  const prepare = Bun.spawnSync([
    "node",
    "--input-type=module",
    "-e",
    readFileSync(join(HUSK_DIR, "backup.mjs"), "utf8"),
    "--",
    "prepare",
    host.repo("husk-1"),
    host.home("husk-1"),
    String(limit),
    host.worktrees("husk-1"),
  ]);
  const output = JSON.parse(prepare.stdout.toString());
  rmSync(output.dir, { recursive: true, force: true });
  expect(output.parts["worktree-changes"]).toBe(-1);

  const stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  if (stopped.ok) throw new Error("the stop did not fail");
  expect(stopped.error.message).toContain(
    `the worktree-changes part of the backup is larger than ${limit} bytes`,
  );
  expect(existsSync(backupFile(host.backupDir, "husk-1"))).toBe(false);
});

test("a restore refuses a worktree path that exists, also a symlink to an empty directory", async () => {
  const host = await setupLocal();
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  makeWorktreeWork(host);
  await stopAndKeepBackup(cp, "husk-1");
  const target = join(host.root, "target");
  mkdirSync(target);
  host.hooks.beforeRestore = (huskId) => {
    mkdirSync(host.worktrees(huskId));
    symlinkSync(target, join(host.worktrees(huskId), "aaaa"));
  };
  const result = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  if (result.ok) throw new Error("the spawn did not fail");
  expect(result.error.code).toBe("restore-failed");
  expect(result.error.message).toContain("aaaa exists");
  expect(readdirSync(target)).toEqual([]);
});

test("a backup does not follow a worktrees directory that is a symlink", async () => {
  const host = await setupLocal();
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  // git records the real path of a worktree, so the directory becomes a
  // symlink after the worktree is made there.
  const linked = join(host.worktrees("husk-1"), "ffff");
  mkdirSync(host.worktrees("husk-1"));
  host.git(host.repo("husk-1"), "worktree", "add", "-q", "-b", "f", linked);
  writeFileSync(join(linked, "linked-secret.txt"), "linked secret\n");
  const real = join(host.root, "real-worktrees");
  renameSync(host.worktrees("husk-1"), real);
  symlinkSync(real, host.worktrees("husk-1"));
  await stopAndKeepBackup(cp, "husk-1");
  const file = backupFile(host.backupDir, "husk-1");
  expect(backupPartNames(file)).not.toContain("worktrees");
  expect(readFileSync(file).includes("linked secret")).toBe(false);
});

test("a restore that fails gives restore-failed and keeps the backup", async () => {
  const host = await setupLocal();
  const { cp, wire } = host;
  await cp.sendJob("chocolate", spawn);
  await stopAndKeepBackup(cp, "husk-1");
  const file = backupFile(host.backupDir, "husk-1");
  writeFileSync(file, "not a backup\n");

  const result = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("the spawn did not fail");
  expect(result.error.code).toBe("restore-failed");
  expect(result.error.message).toContain("the restore failed in the husk");
  expect(readFileSync(file, "utf8")).toBe("not a backup\n");
  expect(cp.stateReports.at(-1)).toMatchObject({
    huskId: "husk-2",
    state: "failed",
  });
  expect(wire.invalid).toEqual([]);
});

const noRepoProject = { ...project, repo: null, baseBranch: null };
const noRepoSpawn: Job = { ...spawn, project: noRepoProject };

/** The header line of a backup file. */
function backupHeader(file: string): Record<string, unknown> {
  const data = readFileSync(file);
  return JSON.parse(data.subarray(0, data.indexOf(10)).toString());
}

test("a spawn of a project with no repo asks for no token, clones nothing, sets no git author, and installs the managed CLAUDE.md with no repo (#1032)", async () => {
  const driver = new FakeDriver();
  const asked: TokenRequest[] = [];
  const cp = new FakeControlPlane({
    tokens: (request) => {
      asked.push(request);
      return projectTokens(request);
    },
  });
  const { wire } = await setup({ driver, cp });
  expect(await cp.sendJob("chocolate", noRepoSpawn)).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  expect(asked.filter((r) => r.request.kind === "github")).toEqual([]);
  const commands = driver.execs.map((e) => e.command);
  expect(commands.some((c) => c[0] === "git" && c.includes("clone"))).toBe(
    false,
  );
  expect(
    commands.some(
      (c) => c.includes("--global") && c.some((a) => a.startsWith("user.")),
    ),
  ).toBe(false);
  expect(
    commands.some((c) => c.join(" ").includes("git clone --quiet --branch")),
  ).toBe(false);
  const installed = (path: string) =>
    driver.execs.find((e) => e.command[0] === "sh" && e.command[4] === path);
  expect(installed(HUSK_FILES.managedClaudeMd)?.options.stdin).toBe(
    await Bun.file(join(HUSK_DIR, "managed-claude-no-repo.md")).text(),
  );
  expect(installed(HUSK_FILES.noRepoMarker)?.options).toMatchObject({
    user: "root",
    stdin: "",
  });
  // The relay runs, so the hd tools work.
  expect(
    driver.processes.some((p) =>
      (p as FakeProcess).command.includes(HUSK_FILES.relayBridge),
    ),
  ).toBe(true);
  expect(driver.husks.get("husk-1")?.state).toBe("running");
  expect(wire.invalid).toEqual([]);
});

test("a spawn of a project with a repo installs the managed CLAUDE.md with the repo and no marker (#1032)", async () => {
  const driver = new FakeDriver();
  await setup({ driver }).then(({ cp }) => cp.sendJob("chocolate", spawn));
  const installed = (path: string) =>
    driver.execs.find((e) => e.command[0] === "sh" && e.command[4] === path);
  expect(installed(HUSK_FILES.managedClaudeMd)?.options.stdin).toBe(
    await Bun.file(join(HUSK_DIR, "managed-claude.md")).text(),
  );
  expect(installed(HUSK_FILES.noRepoMarker)).toBeUndefined();
  expect(
    driver.execs.some((e) => e.command.includes(HUSK_FILES.noRepoMarker)),
  ).toBe(false);
});

/** Leaves files, a git repo with no origin, a worktree, and a session in a husk with no repo. */
function makeNoRepoWork(host: ReturnType<typeof localHusks>) {
  const repo = host.repo("husk-1");
  writeFileSync(join(repo, "notes.md"), "notes\n");
  mkdirSync(join(repo, "src/deep"), { recursive: true });
  writeFileSync(join(repo, "src/deep/run.sh"), "#!/bin/sh\n");
  chmodSync(join(repo, "src/deep/run.sh"), 0o755);
  // The agent made a git repo of its own, with no origin.
  host.git(repo, "init", "-q", "-b", "work");
  host.git(repo, "add", "notes.md");
  host.git(repo, "commit", "-qm", "local commit");
  mkdirSync(join(repo, ".amp/in/orb-backup"), { recursive: true });
  writeFileSync(join(repo, ".amp/in/orb-backup/kept.txt"), "orb\n");
  const sub = join(host.worktrees("husk-1"), "thread-2");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "draft.txt"), "draft\n");
  const session = join(host.home("husk-1"), ".claude/projects/-workspace-repo");
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, "session.jsonl"), '{"turn":1}\n');
  // Symlinks out of the husk's directories: none is followed.
  writeFileSync(join(host.root, "outside.txt"), "outside secret\n");
  symlinkSync(join(host.root, "outside.txt"), join(repo, "escape"));
  symlinkSync(host.root, join(sub, "escape-dir"));
}

test("a stop and a restore of a husk with no repo keep the session, the files, its own git repo, and the worktree files, and follow no symlink (#1032)", async () => {
  const host = await setupLocal();
  const { cp, wire } = host;
  expect((await cp.sendJob("chocolate", noRepoSpawn)).ok).toBe(true);
  makeNoRepoWork(host);

  const stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  if (!stopped.ok || stopped.output.kind !== "stop")
    throw new Error("stop failed");
  const file = backupFile(host.backupDir, "husk-1");
  expect(stopped.output.backup).toEqual({
    bytes: statSync(file).size,
    dropped: [],
  });
  expect(backupHeader(file)).toMatchObject({
    version: 1,
    mode: "files",
    branch: null,
    head: null,
  });
  expect(backupPartNames(file)).toEqual([
    "untracked",
    "session",
    "orb-backup",
    "worktree-untracked",
  ]);
  expect(readFileSync(file).includes("outside secret")).toBe(false);
  // The orb-backup files are only in their own part, not also in untracked.
  expect(readFileSync(file).toString().split('"path":"kept.txt"').length).toBe(
    2,
  );
  expect(readFileSync(file).includes("orb-backup/kept.txt")).toBe(false);
  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });

  expect(
    await cp.sendJob("chocolate", {
      ...noRepoSpawn,
      huskId: "husk-2",
      restoreFrom: "husk-1",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-2", restored: true },
  });
  const repo = host.repo("husk-2");
  expect(readFileSync(join(repo, "notes.md"), "utf8")).toBe("notes\n");
  expect(statSync(join(repo, "src/deep/run.sh")).mode & 0o100).toBe(0o100);
  expect(host.git(repo, "log", "-1", "--format=%s")).toBe("local commit");
  expect(host.git(repo, "branch", "--show-current")).toBe("work");
  expect(readFileSync(join(repo, ".amp/in/orb-backup/kept.txt"), "utf8")).toBe(
    "orb\n",
  );
  expect(
    readFileSync(join(host.worktrees("husk-2"), "thread-2/draft.txt"), "utf8"),
  ).toBe("draft\n");
  expect(
    readFileSync(
      join(
        host.home("husk-2"),
        ".claude/projects/-workspace-repo/session.jsonl",
      ),
      "utf8",
    ),
  ).toBe('{"turn":1}\n');
  // Symlinks are not kept, and no staging directory stays.
  expect(existsSync(join(repo, "escape"))).toBe(false);
  expect(
    existsSync(join(host.worktrees("husk-2"), "thread-2/escape-dir")),
  ).toBe(false);
  expect(readdirSync(repo).filter((n) => n.startsWith(".hd-restore-"))).toEqual(
    [],
  );
  expect(existsSync(file)).toBe(false);
  // No token request and no fetch: the restore needs no origin.
  expect(existsSync(host.fetches)).toBe(false);
  expect(wire.invalid).toEqual([]);
});

test("a backup of a husk with no repo over the limit drops the files of the work directories first, and keeps the session (#1032)", async () => {
  const host = await setupLocal({ backupLimitBytes: backupLimitBytes("1") });
  const { cp } = host;
  expect((await cp.sendJob("chocolate", noRepoSpawn)).ok).toBe(true);
  makeNoRepoWork(host);
  const big = Buffer.alloc(2 * 1024 * 1024, 7);
  writeFileSync(join(host.repo("husk-1"), "big.bin"), big);
  const stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  if (!stopped.ok || stopped.output.kind !== "stop")
    throw new Error("stop failed");
  expect(stopped.output.backup?.dropped).toEqual(["untracked"]);
  const file = backupFile(host.backupDir, "husk-1");
  expect(backupPartNames(file)).toEqual(["session", "orb-backup"]);
});

test("a restore refuses a backup of the other mode and a file name that exists, gives restore-failed, and keeps the backup (#1032)", async () => {
  const host = await setupLocal();
  const { cp } = host;
  // A backup of a husk with a repo does not go into a husk with no repo.
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  await stopAndKeepBackup(cp, "husk-1");
  const withRepo = backupFile(host.backupDir, "husk-1");
  const withRepoData = readFileSync(withRepo);
  const intoNoRepo = await cp.sendJob("chocolate", {
    ...noRepoSpawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  expect(intoNoRepo.ok).toBe(false);
  if (intoNoRepo.ok) throw new Error("the spawn did not fail");
  expect(intoNoRepo.error).toEqual({
    code: "restore-failed",
    message:
      "the restore failed in the husk: the backup is of a husk with a repo, and this husk has no repo",
  });
  expect(readFileSync(withRepo)).toEqual(withRepoData);

  // A backup of a husk with no repo does not go into a husk with a repo.
  expect(
    (await cp.sendJob("chocolate", { ...noRepoSpawn, huskId: "husk-3" })).ok,
  ).toBe(true);
  writeFileSync(join(host.repo("husk-3"), "notes.md"), "notes\n");
  await stopAndKeepBackup(cp, "husk-3");
  const noRepo = backupFile(host.backupDir, "husk-3");
  const noRepoData = readFileSync(noRepo);
  const intoRepo = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-4",
    restoreFrom: "husk-3",
  });
  if (intoRepo.ok) throw new Error("the spawn did not fail");
  expect(intoRepo.error).toEqual({
    code: "restore-failed",
    message:
      "the restore failed in the husk: the backup is of a husk with no repo, and this husk has a repo",
  });

  // A name that exists in the work directory is not replaced.
  host.hooks.beforeRestore = (huskId) => {
    if (huskId === "husk-5") {
      writeFileSync(join(host.repo(huskId), "notes.md"), "newer\n");
    }
  };
  const collides = await cp.sendJob("chocolate", {
    ...noRepoSpawn,
    huskId: "husk-5",
    restoreFrom: "husk-3",
  });
  if (collides.ok) throw new Error("the spawn did not fail");
  expect(collides.error.code).toBe("restore-failed");
  expect(collides.error.message).toContain("notes.md exists");
  expect(readFileSync(join(host.repo("husk-5"), "notes.md"), "utf8")).toBe(
    "newer\n",
  );
  expect(readFileSync(noRepo)).toEqual(noRepoData);
});

/** opencode's data folder and pi's session folder under the home (#1065). */
const OPENCODE_DATA = ".local/share/opencode";
const PI_SESSIONS = ".pi/agent/sessions";

/** Leaves opencode and pi data in husk-1, with a symlink out of each folder (#1065). */
function makeHarnessWork(host: ReturnType<typeof localHusks>) {
  const home = host.home("husk-1");
  const opencode = join(home, OPENCODE_DATA);
  mkdirSync(join(opencode, "storage/session"), { recursive: true });
  writeFileSync(join(opencode, "opencode.db"), "opencode db\n");
  writeFileSync(join(opencode, "opencode.db-wal"), "opencode wal\n");
  writeFileSync(join(opencode, "opencode.db-shm"), "opencode shm\n");
  writeFileSync(join(opencode, "storage/session/s1.json"), '{"id":"s1"}\n');
  mkdirSync(join(opencode, "repos/r1"), { recursive: true });
  writeFileSync(join(opencode, "repos/r1/HEAD"), "ref: main\n");
  // Never in a backup (#1112): credentials, folders that opencode makes
  // again, and a file that the allowlist does not name.
  writeFileSync(
    join(opencode, "auth.json"),
    '{"anthropic":{"type":"api","key":"test-token-not-real"}}\n',
  );
  writeFileSync(
    join(opencode, "mcp-auth.json"),
    '{"srv":{"tokens":{"accessToken":"test-mcp-token-not-real"}}}\n',
  );
  for (const skipped of ["snapshot/p1", "log", "tool-output"]) {
    mkdirSync(join(opencode, skipped), { recursive: true });
    writeFileSync(join(opencode, skipped, "x"), `skipped ${skipped}\n`);
  }
  writeFileSync(join(opencode, "x.json"), "skipped unknown file\n");
  // A name of the allowlist deeper in a folder that is not on it.
  mkdirSync(join(opencode, "plans/storage"), { recursive: true });
  writeFileSync(join(opencode, "plans/storage/p"), "skipped deep\n");
  const pi = join(home, PI_SESSIONS, "--workspace-repo--");
  mkdirSync(pi, { recursive: true });
  writeFileSync(join(pi, "s1.jsonl"), '{"type":"session"}\n');
  writeFileSync(join(host.root, "outside.txt"), "outside secret\n");
  symlinkSync(join(host.root, "outside.txt"), join(opencode, "escape"));
  symlinkSync(join(host.root, "outside.txt"), join(pi, "escape"));
}

test("a stop and a restore keep the opencode and pi-session parts, with a repo and with no repo, and follow no symlink in them (#1065)", async () => {
  for (const [job, work] of [
    [spawn, makeWork],
    [noRepoSpawn, makeNoRepoWork],
  ] as const) {
    const host = await setupLocal();
    const { cp } = host;
    expect((await cp.sendJob("chocolate", job)).ok).toBe(true);
    work(host);
    makeHarnessWork(host);
    await stopAndKeepBackup(cp, "husk-1");
    const file = backupFile(host.backupDir, "husk-1");
    expect(backupPartNames(file).slice(-2)).toEqual(["opencode", "pi-session"]);
    expect(readFileSync(file).includes("outside secret")).toBe(false);
    expect(readFileSync(file).includes("test-token-not-real")).toBe(false);
    expect(readFileSync(file).includes("test-mcp-token-not-real")).toBe(false);
    expect(readFileSync(file).includes("auth.json")).toBe(false);
    expect(readFileSync(file).includes("skipped ")).toBe(false);
    expect(
      await cp.sendJob("chocolate", {
        ...job,
        huskId: "husk-2",
        restoreFrom: "husk-1",
      }),
    ).toEqual({
      ok: true,
      output: { kind: "spawn", huskId: "husk-2", restored: true },
    });
    const home = host.home("husk-2");
    const pi = join(home, PI_SESSIONS, "--workspace-repo--");
    expect(readFileSync(join(home, OPENCODE_DATA, "opencode.db"), "utf8")).toBe(
      "opencode db\n",
    );
    expect(
      readFileSync(
        join(home, OPENCODE_DATA, "storage/session/s1.json"),
        "utf8",
      ),
    ).toBe('{"id":"s1"}\n');
    for (const [name, text] of [
      ["opencode.db-wal", "opencode wal\n"],
      ["opencode.db-shm", "opencode shm\n"],
      ["repos/r1/HEAD", "ref: main\n"],
    ] as const) {
      expect(readFileSync(join(home, OPENCODE_DATA, name), "utf8")).toBe(text);
    }
    // Only the names of the allowlist come back (#1112).
    expect(readdirSync(join(home, OPENCODE_DATA)).sort()).toEqual([
      "opencode.db",
      "opencode.db-shm",
      "opencode.db-wal",
      "repos",
      "storage",
    ]);
    expect(readFileSync(join(pi, "s1.jsonl"), "utf8")).toBe(
      '{"type":"session"}\n',
    );
    expect(existsSync(join(home, OPENCODE_DATA, "escape"))).toBe(false);
    expect(existsSync(join(pi, "escape"))).toBe(false);
    // The Claude Code session is kept next to them.
    expect(
      readFileSync(
        join(home, ".claude/projects/-workspace-repo/session.jsonl"),
        "utf8",
      ),
    ).toBe('{"turn":1}\n');
  }
});

test("an opencode or pi-session part over the limit fails the stop, as a session over the limit does (#1065)", async () => {
  const limit = backupLimitBytes("1");
  for (const [name, path] of [
    // In storage/: the opencode part keeps only its allowlist (#1112).
    ["opencode", `${OPENCODE_DATA}/storage`],
    ["pi-session", PI_SESSIONS],
    ["session", ".claude/projects/-workspace-repo"],
  ] as const) {
    const host = await setupLocal({ backupLimitBytes: limit });
    const { cp } = host;
    await cp.sendJob("chocolate", spawn);
    makeWork(host);
    const dir = join(host.home("husk-1"), path);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "big.bin"), Buffer.alloc(2 * 1024 * 1024, 7));
    const stopped = await cp.sendJob("chocolate", {
      kind: "stop",
      huskId: "husk-1",
    });
    if (stopped.ok) throw new Error(`the stop with a big ${name} did not fail`);
    expect(stopped.error.message).toContain(
      `the ${name} part of the backup is larger than ${limit} bytes`,
    );
    expect(existsSync(backupFile(host.backupDir, "husk-1"))).toBe(false);
  }
});

test("a backup does not follow a symlink on the way to the opencode or pi folder, and a restore writes nothing through one (#1065)", async () => {
  const host = await setupLocal();
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  // ~/.local and ~/.pi/agent are links to folders that hold data of the
  // same form.
  const outside = join(host.root, "outside");
  mkdirSync(join(outside, "local/share/opencode"), { recursive: true });
  writeFileSync(
    join(outside, "local/share/opencode/opencode.db"),
    "outside secret\n",
  );
  mkdirSync(join(outside, "agent/sessions"), { recursive: true });
  writeFileSync(join(outside, "agent/sessions/s.jsonl"), "outside secret\n");
  const home = host.home("husk-1");
  symlinkSync(join(outside, "local"), join(home, ".local"));
  mkdirSync(join(home, ".pi"));
  symlinkSync(join(outside, "agent"), join(home, ".pi/agent"));
  await stopAndKeepBackup(cp, "husk-1");
  const file = backupFile(host.backupDir, "husk-1");
  expect(backupPartNames(file)).not.toContain("opencode");
  expect(backupPartNames(file)).not.toContain("pi-session");
  expect(readFileSync(file).includes("outside secret")).toBe(false);

  // A backup with both parts, restored into a husk whose ~/.pi is a link.
  await cp.sendJob("chocolate", { ...spawn, huskId: "husk-1" });
  makeWork(host);
  makeHarnessWork(host);
  await stopAndKeepBackup(cp, "husk-1");
  const target = join(host.root, "target");
  mkdirSync(target);
  host.hooks.beforeRestore = (huskId) =>
    symlinkSync(target, join(host.home(huskId), ".pi"));
  const result = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  if (result.ok) throw new Error("the spawn did not fail");
  expect(result.error.code).toBe("restore-failed");
  expect(result.error.message).toContain("is not a directory");
  expect(readdirSync(target)).toEqual([]);
});

test("a spawn installs the managed opencode config and the opencode and pi instructions as root, mode 0644, with the text of the managed CLAUDE.md (#1065)", async () => {
  for (const [job, text] of [
    [spawn, "managed-claude.md"],
    [noRepoSpawn, "managed-claude-no-repo.md"],
  ] as const) {
    const driver = new FakeDriver();
    const { cp } = await setup({ driver });
    expect((await cp.sendJob("chocolate", job)).ok).toBe(true);
    const installed = (path: string) =>
      driver.execs.find((e) => e.command[0] === "sh" && e.command[4] === path);
    const instructions = await Bun.file(join(HUSK_DIR, text)).text();
    for (const path of [
      HUSK_FILES.managedClaudeMd,
      HUSK_FILES.managedOpencodeAgentsMd,
      HUSK_FILES.managedPiAgentsMd,
    ]) {
      const exec = installed(path);
      expect([path, exec?.options.user, exec?.options.stdin]).toEqual([
        path,
        "root",
        instructions,
      ]);
      expect(exec?.command[5]).toBe("644");
    }
    const config = installed(HUSK_FILES.managedOpencodeConfig);
    expect(config?.options.user).toBe("root");
    expect(config?.command[5]).toBe("644");
    expect(JSON.parse(String(config?.options.stdin))).toEqual({
      $schema: "https://opencode.ai/config.json",
      autoupdate: false,
      share: "disabled",
      // opencode 1.19.6 has no title key: a disabled title agent stops the
      // title request.
      agent: { title: { disable: true } },
      instructions: ["/etc/opencode/AGENTS.md"],
    });
  }
  expect(HUSK_FILES.managedOpencodeConfig).toBe("/etc/opencode/opencode.json");
  expect(HUSK_FILES.managedOpencodeAgentsMd).toBe("/etc/opencode/AGENTS.md");
  expect(HUSK_FILES.managedPiAgentsMd).toBe("/etc/pi/AGENTS.md");
});

test("a restore into a husk with no repo refuses a backup header with a head, a git part, or an unknown mode (#1032)", async () => {
  const host = await setupLocal();
  const { cp } = host;
  const file = backupFile(host.backupDir, "husk-1");
  const cases: [Record<string, unknown>, string][] = [
    [
      { mode: "files", branch: null, head: "a".repeat(40), parts: [] },
      "a backup with no repo has a head or a branch",
    ],
    [
      {
        mode: "files",
        branch: null,
        head: null,
        parts: [{ name: "git", bytes: 0 }],
      },
      "a backup with no repo has the part git",
    ],
    [
      { mode: "other", branch: null, head: null, parts: [] },
      "unknown backup mode",
    ],
  ];
  let n = 2;
  for (const [header, reason] of cases) {
    mkdirSync(host.backupDir, { recursive: true });
    writeFileSync(file, `${JSON.stringify({ version: 1, ...header })}\n`);
    const result = await cp.sendJob("chocolate", {
      ...noRepoSpawn,
      huskId: `husk-${n++}`,
      restoreFrom: "husk-1",
    });
    if (result.ok) throw new Error("the spawn did not fail");
    expect(result.error).toEqual({
      code: "restore-failed",
      message: `the restore failed in the husk: ${reason}`,
    });
    expect(existsSync(file)).toBe(true);
  }
});

test("a build-template job of a project with no repo fails with project-has-no-repo before the build VM is made (#1032)", async () => {
  const actions: string[] = [];
  const driver = buildDriver({ before: (action) => void actions.push(action) });
  const asked: TokenRequest[] = [];
  const cp = new FakeControlPlane({
    tokens: (request) => {
      asked.push(request);
      return projectTokens(request);
    },
  });
  await setup({ driver, cp });
  const result = await cp.sendJob(
    "chocolate",
    { ...build(COMMIT_A), project: noRepoProject },
    "b1",
  );
  expect(result).toEqual({
    ok: false,
    error: {
      code: "internal",
      message:
        "project-has-no-repo: project project-1 has no repo, so it has no clone and no template build",
    },
  });
  expect(actions).toEqual([]);
  expect(driver.execs).toEqual([]);
  expect(asked).toEqual([]);
});

test("the nested Incus refusal of a project with no repo names the project ID (#1032)", async () => {
  const container = buildDriver();
  const { cp } = await setup({ driver: container, instanceKind: "container" });
  const result = await cp.sendJob("chocolate", {
    ...noRepoSpawn,
    project: { ...noRepoProject, nestedIncus: true },
  });
  expect(result).toEqual({
    ok: false,
    error: { code: "internal", message: nestedIncusMessage("project-1") },
  });
  expect(nestedIncusMessage("project-1")).toStartWith(
    "Project project-1 has nested Incus on,",
  );
});

test("a spawn that fails after its restore ended stops the VM and keeps it, because the restore removed the backup file (#1029)", async () => {
  const host = await setupLocal({
    env: (request) =>
      request.huskId === "husk-2"
        ? { ok: false, error: { code: "unavailable", message: "env broke" } }
        : { ok: true, entries: [], portalUrl: null, threadId: null },
  });
  const { cp, driver, agent } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  await stopAndKeepBackup(cp, "husk-1");
  const file = backupFile(host.backupDir, "husk-1");
  expect(existsSync(file)).toBe(true);

  const result = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  expect(result.ok).toBe(false);
  // The restore ended, so the backup file is gone, and the VM holds the
  // work: it is stopped, not removed.
  expect(existsSync(file)).toBe(false);
  expect(driver.husks.get("husk-2")?.state).toBe("stopped");
  expect(driver.calls.get("remove:husk-2")).toBeUndefined();
  expect(agent.huskState("husk-2")).toBe("failed");
  expect(readFileSync(join(host.repo("husk-2"), "feature.txt"), "utf8")).toBe(
    "unpushed\n",
  );
});

/** Makes each `wake` of husk-1 fail as a guest that does not answer. */
function deadGuest(driver: FakeDriver): void {
  const wake = driver.wake.bind(driver);
  driver.wake = async (huskId, options) => {
    if (huskId !== "husk-1") return wake(huskId, options);
    driver.wakes.push({ huskId, options: options ?? {} });
    // As `incus start` that unfroze the VM, then a guest that did not answer.
    const husk = driver.husks.get(huskId);
    if (husk) husk.state = "running";
    throw new JobFailure(
      "timeout",
      `VM husk-1 did not answer incus exec within ${options?.guestTimeoutMs} ms`,
    );
  };
}

test("a stop of a paused husk whose guest does not answer stops the VM with no new backup, and keeps the old backup (#1052)", async () => {
  const host = await setupLocal();
  const { cp, driver, agent, logs } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  // A stop and a wake leave an old backup file.
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  const file = backupFile(host.backupDir, "husk-1");
  const old = readFileSync(file);
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  const stops = driver.calls.get("stop:husk-1") ?? 0;
  deadGuest(driver);
  const stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  expect(stopped).toEqual({
    ok: true,
    output: { kind: "stop", huskId: "husk-1", backup: null },
  });
  // The driver's stop force-stops the VM and sets the stopped limits.
  expect(driver.calls.get("stop:husk-1")).toBe(stops + 1);
  expect(driver.husks.get("husk-1")).toMatchObject({
    state: "stopped",
    shrunk: true,
  });
  expect(agent.huskState("husk-1")).toBe("stopped");
  expect(readFileSync(file).equals(old)).toBe(true);
  expect(
    logs.filter((line) => line.startsWith("husk husk-1 stops with no backup")),
  ).toEqual([
    "husk husk-1 stops with no backup, because its wake for the stop failed: VM husk-1 did not answer incus exec within 120000 ms",
  ]);
  expect(driver.calls.get("pause:husk-1")).toBe(1);
});

test("a delete with keepBackup of a husk that stopped with no backup fails with invalid-state, and a delete without keepBackup removes it (#1052)", async () => {
  const host = await setupLocal();
  const { cp, driver } = host;
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  deadGuest(driver);
  expect(
    (await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" })).ok,
  ).toBe(true);
  // A second stop of the stopped husk keeps the marker.
  expect(
    (await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" })).ok,
  ).toBe(true);
  const kept = await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  expect(kept).toEqual({
    ok: false,
    error: {
      code: "invalid-state",
      message:
        "husk husk-1 stopped while its guest did not answer, so no backup has its work",
    },
  });
  expect(driver.husks.get("husk-1")?.state).toBe("stopped");
  expect(driver.calls.get("remove:husk-1")).toBeUndefined();
  const deleted = await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
  });
  expect(deleted.ok).toBe(true);
  expect(driver.husks.has("husk-1")).toBe(false);
  expect(existsSync(unbackedFile(host.backupDir, "husk-1"))).toBe(false);
});

test("a stop whose guest answers again removes the marker, so a delete with keepBackup works (#1052)", async () => {
  const host = await setupLocal();
  const { cp, driver } = host;
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  const wake = driver.wake.bind(driver);
  deadGuest(driver);
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  expect(existsSync(unbackedFile(host.backupDir, "husk-1"))).toBe(true);
  driver.wake = wake;
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  // A wake alone does not prove that a backup has the work.
  expect(existsSync(unbackedFile(host.backupDir, "husk-1"))).toBe(true);
  expect(
    (await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(existsSync(unbackedFile(host.backupDir, "husk-1"))).toBe(false);
  const deleted = await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  expect(deleted.ok).toBe(true);
});

test("a stop whose wake and force-stop fail pauses the VM again, so it does not run while the husk is paused (#1029, #1052)", async () => {
  let fail = false;
  const driver = new FakeDriver({
    before: (action) => {
      if (!fail) return;
      if (action === "wake") {
        // As `incus start` that unfroze the VM, then a guest that did not answer.
        const husk = driver.husks.get("husk-1");
        if (husk) husk.state = "running";
        throw new JobFailure("timeout", "VM husk-1 did not answer");
      }
      if (action === "stop") throw new Error("incus stop failed");
    },
  });
  const backupDir = mkdtempSync(join(tmpdir(), "hd-unbacked-"));
  const { cp, agent } = await setup({ driver, backupDir });
  expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
  expect(
    (await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" })).ok,
  ).toBe(true);
  fail = true;
  const stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  expect(stopped).toMatchObject({
    ok: false,
    error: { message: "incus stop failed" },
  });
  expect(driver.husks.get("husk-1")?.state).toBe("paused");
  expect(agent.huskState("husk-1")).toBe("paused");
});

test("the wake in a stop waits for the guest for the stop limit, and a wake for a turn uses the driver's boot limit (#1052)", async () => {
  const driver = new FakeDriver();
  const backupDir = mkdtempSync(join(tmpdir(), "hd-stop-wake-"));
  const { cp } = await setup({ driver, backupDir });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" });
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  expect(driver.wakes).toEqual([
    { huskId: "husk-1", options: {} },
    { huskId: "husk-1", options: { guestTimeoutMs: 120_000 } },
  ]);
  expect(DEFAULT_STOP_WAKE_TIMEOUT_MS).toBe(120_000);

  const other = new FakeDriver();
  const short = await setup({
    driver: other,
    backupDir,
    stopWakeTimeoutMs: 5_000,
  });
  await short.cp.sendJob("chocolate", spawn);
  await short.cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  await short.cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  expect(other.wakes).toEqual([
    { huskId: "husk-1", options: { guestTimeoutMs: 5_000 } },
  ]);
});

/**
 * Makes the backup exec of husk-1 fail as in a guest that does not answer,
 * and answers the probe `true` with `probe` (#1057).
 */
function deadBackup(
  driver: FakeDriver,
  probe: () => Promise<ExecOutput>,
): void {
  const exec = driver.exec.bind(driver);
  driver.exec = async (huskId, command, options) => {
    if (huskId !== "husk-1") return exec(huskId, command, options);
    if (command.length === 1 && command[0] === "true") {
      driver.execs.push({ huskId, command, options });
      return probe();
    }
    if (command[0] === "node") {
      driver.execs.push({ huskId, command, options });
      throw new JobFailure(
        "timeout",
        "the command in husk-1 did not end within 600000 ms",
      );
    }
    return exec(huskId, command, options);
  };
}

const probeTimeout = () =>
  Promise.reject(
    new JobFailure("timeout", "the command in husk-1 did not end in time"),
  );

test("a stop of a running husk whose backup fails and whose guest does not answer the probe stops the VM with no new backup, writes the marker, and keeps the old backup (#1057)", async () => {
  const host = await setupLocal();
  const { cp, driver, agent, logs } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  // A stop and a wake leave an old backup file.
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  const file = backupFile(host.backupDir, "husk-1");
  const old = readFileSync(file);
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(agent.huskState("husk-1")).toBe("running");
  const stops = driver.calls.get("stop:husk-1") ?? 0;
  deadBackup(driver, probeTimeout);
  const stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  expect(stopped).toEqual({
    ok: true,
    output: { kind: "stop", huskId: "husk-1", backup: null },
  });
  // The driver's stop force-stops the VM and sets the stopped limits.
  expect(driver.calls.get("stop:husk-1")).toBe(stops + 1);
  expect(driver.husks.get("husk-1")).toMatchObject({
    state: "stopped",
    shrunk: true,
  });
  expect(agent.huskState("husk-1")).toBe("stopped");
  expect(readFileSync(file).equals(old)).toBe(true);
  expect(existsSync(unbackedFile(host.backupDir, "husk-1"))).toBe(true);
  // One probe as root, with the default limit of 30 s.
  const probes = driver.execs.filter(
    (e) => e.command.length === 1 && e.command[0] === "true",
  );
  expect(probes).toEqual([
    {
      huskId: "husk-1",
      command: ["true"],
      options: { user: "root", timeoutMs: 30_000 },
    },
  ]);
  expect(DEFAULT_STOP_PROBE_TIMEOUT_MS).toBe(30_000);
  expect(
    logs.filter((line) => line.startsWith("husk husk-1 stops with no backup")),
  ).toEqual([
    "husk husk-1 stops with no backup, because its guest does not answer after its backup failed: the command in husk-1 did not end within 600000 ms",
  ]);
  // A running husk is not paused again.
  expect(driver.calls.get("pause:husk-1")).toBeUndefined();
  // The marker makes a delete with keepBackup fail, as in #1052.
  const kept = await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  expect(kept).toMatchObject({ ok: false, error: { code: "invalid-state" } });
  expect(driver.calls.get("remove:husk-1")).toBeUndefined();
});

test("a stop of a running husk whose backup fails and whose guest answers the probe fails with the backup error, and the VM keeps running (#1057)", async () => {
  const host = await setupLocal();
  const { cp, driver, agent, logs } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  const file = backupFile(host.backupDir, "husk-1");
  const old = readFileSync(file);
  await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" });
  const stops = driver.calls.get("stop:husk-1") ?? 0;
  deadBackup(driver, async () => ({ exitCode: 0, stdout: "", stderr: "" }));
  const stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  expect(stopped).toEqual({
    ok: false,
    error: {
      code: "timeout",
      message: "the command in husk-1 did not end within 600000 ms",
    },
  });
  expect(driver.calls.get("stop:husk-1")).toBe(stops);
  expect(driver.husks.get("husk-1")?.state).toBe("running");
  expect(agent.huskState("husk-1")).toBe("running");
  expect(readFileSync(file).equals(old)).toBe(true);
  expect(existsSync(unbackedFile(host.backupDir, "husk-1"))).toBe(false);
  expect(
    driver.execs.filter(
      (e) => e.command.length === 1 && e.command[0] === "true",
    ),
  ).toHaveLength(1);
  expect(
    logs.filter((line) => line.startsWith("husk husk-1 stops with no backup")),
  ).toEqual([]);
});

test("a probe that exits with an error counts as a guest that does not answer, and the probe uses stopProbeTimeoutMs (#1057)", async () => {
  const driver = new FakeDriver();
  const backupDir = mkdtempSync(join(tmpdir(), "hd-stop-probe-"));
  const { cp, agent } = await setup({
    driver,
    backupDir,
    stopProbeTimeoutMs: 5_000,
  });
  expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
  deadBackup(driver, async () => ({
    exitCode: 255,
    stdout: "",
    stderr: "Error: VM agent isn't currently running",
  }));
  const stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  expect(stopped).toEqual({
    ok: true,
    output: { kind: "stop", huskId: "husk-1", backup: null },
  });
  expect(driver.husks.get("husk-1")?.state).toBe("stopped");
  expect(agent.huskState("husk-1")).toBe("stopped");
  expect(existsSync(unbackedFile(backupDir, "husk-1"))).toBe(true);
  expect(
    driver.execs
      .filter((e) => e.command.length === 1 && e.command[0] === "true")
      .map((e) => e.options.timeoutMs),
  ).toEqual([5_000]);
});

test("a lost Incus connection in the backup or the probe of a stop fails the job, and the VM keeps running with no marker (#1057)", async () => {
  for (const where of ["backup", "probe"] as const) {
    const driver = new FakeDriver();
    const backupDir = mkdtempSync(join(tmpdir(), "hd-stop-probe-"));
    const { cp, agent } = await setup({ driver, backupDir });
    expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
    const lost = new IncusLostError("husk-1", "Error: connection refused");
    deadBackup(driver, () => Promise.reject(lost));
    if (where === "backup") {
      const exec = driver.exec.bind(driver);
      driver.exec = async (huskId, command, options) => {
        if (command[0] === "node") {
          driver.execs.push({ huskId, command, options });
          throw lost;
        }
        return exec(huskId, command, options);
      };
    }
    const stopped = await cp.sendJob("chocolate", {
      kind: "stop",
      huskId: "husk-1",
    });
    expect(stopped).toMatchObject({
      ok: false,
      error: { message: lost.message },
    });
    expect(driver.calls.get("stop:husk-1")).toBeUndefined();
    expect(driver.husks.get("husk-1")?.state).toBe("running");
    expect(agent.huskState("husk-1")).toBe("running");
    expect(existsSync(unbackedFile(backupDir, "husk-1"))).toBe(false);
    expect(
      driver.execs.filter(
        (e) => e.command.length === 1 && e.command[0] === "true",
      ),
    ).toHaveLength(where === "probe" ? 1 : 0);
  }
});

test("a stop of a running husk whose guest does not answer and whose force-stop fails does not pause the VM, and the husk stays running (#1057)", async () => {
  const driver = new FakeDriver({
    before: (action) => {
      if (action === "stop") throw new Error("incus stop failed");
    },
  });
  const backupDir = mkdtempSync(join(tmpdir(), "hd-stop-probe-"));
  const { cp, agent } = await setup({ driver, backupDir });
  expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
  deadBackup(driver, probeTimeout);
  const stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  expect(stopped).toMatchObject({
    ok: false,
    error: { message: "incus stop failed" },
  });
  expect(driver.calls.get("pause:husk-1")).toBeUndefined();
  expect(driver.husks.get("husk-1")?.state).toBe("running");
  expect(agent.huskState("husk-1")).toBe("running");
});

test("a restore exec that times out gives restore-failed and keeps the backup", async () => {
  const host = await setupLocal();
  const { cp, driver } = host;
  await cp.sendJob("chocolate", spawn);
  await stopAndKeepBackup(cp, "husk-1");
  const file = backupFile(host.backupDir, "husk-1");
  const backup = readFileSync(file);
  // As the Incus driver does when the restore runs longer than its timeout.
  const exec = driver.exec.bind(driver);
  driver.exec = (huskId, command, options) =>
    command.includes("restore")
      ? Promise.reject(
          new JobFailure("timeout", "node ran longer than 600000 ms"),
        )
      : exec(huskId, command, options);

  const result = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  expect(result).toEqual({
    ok: false,
    error: {
      code: "restore-failed",
      message: "node ran longer than 600000 ms",
    },
  });
  expect(readFileSync(file)).toEqual(backup);
});

test("a clone that fails in a spawn with restoreFrom does not give restore-failed", async () => {
  const driver = new FakeDriver({
    exec: (_husk, command) =>
      command.includes(project.repo)
        ? { exitCode: 128, stdout: "", stderr: "fatal: clone failed" }
        : { exitCode: 0, stdout: "", stderr: "" },
  });
  const { cp } = await setup({ driver });
  const result = await cp.sendJob("chocolate", {
    ...spawn,
    restoreFrom: "husk-0",
  });
  expect(result).toEqual({
    ok: false,
    error: {
      code: "internal",
      message: expect.stringContaining("fatal: clone failed"),
    },
  });
});

test.each([
  ["bot", "holographic-donkey-chocolate[bot]"],
  ["creator", "cece"],
] as const)(
  "a spawn sets the git author from a %s identity, as arguments",
  async (kind, login) => {
    const driver = new FakeDriver();
    const cp = new FakeControlPlane({
      tokens: (request) => {
        const answer = projectTokens(request);
        return answer.ok && answer.kind === "github"
          ? { ...answer, identity: { kind, login } }
          : answer;
      },
    });
    await setup({ driver, cp });
    expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
    const configs = driver.execs.filter(
      (e) => e.command[1] === "config" && e.command[3]?.startsWith("user."),
    );
    expect(configs.map((e) => e.command)).toEqual([
      ["git", "config", "--global", "user.name", login],
      [
        "git",
        "config",
        "--global",
        "user.email",
        `${login}@users.noreply.github.com`,
      ],
    ]);
    for (const e of configs) expect(e.options.user).toBe("husk");
    // It runs after the clone.
    const all = driver.execs.map((e) => e.command);
    const cloneAt = all.findIndex((c) => c.includes(project.repo));
    expect(all.indexOf(configs[0]?.command ?? [])).toBeGreaterThan(cloneAt);
  },
);

test("a git config that fails fails the spawn with a clear error", async () => {
  const driver = new FakeDriver({
    exec: (_husk, command) =>
      command[1] === "config" && command[3] === "user.name"
        ? { exitCode: 1, stdout: "", stderr: "error: could not lock config" }
        : { exitCode: 0, stdout: "", stderr: "" },
  });
  const { cp } = await setup({ driver });
  expect(await cp.sendJob("chocolate", spawn)).toEqual({
    ok: false,
    error: {
      code: "internal",
      message: expect.stringContaining("git user.name"),
    },
  });
});

test("delete without keepBackup removes the backup, also for a husk that is gone", async () => {
  const host = await setupLocal();
  const { cp } = host;
  const file = backupFile(host.backupDir, "husk-1");
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  expect(existsSync(file)).toBe(true);
  await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" });
  expect(existsSync(file)).toBe(false);

  // A thread delete after a lifecycle delete removes the kept backup.
  await cp.sendJob("chocolate", spawn);
  await stopAndKeepBackup(cp, "husk-1");
  expect(existsSync(file)).toBe(true);
  expect(
    await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" }),
  ).toEqual({
    ok: true,
    output: { kind: "delete", huskId: "husk-1" },
  });
  expect(existsSync(file)).toBe(false);
  // With keepBackup, a husk that does not exist fails.
  const missing = await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  expect(missing.ok ? undefined : missing.error.code).toBe("husk-not-found");
});

test("a wake that Incus refuses for its size fails with no-capacity and leaves the husk stopped", async () => {
  let refuse = false;
  const driver = new FakeDriver({
    // The husk has no repo, so the stop writes no backup.
    exec: (_husk, command) => ({
      exitCode: 0,
      stdout: command[0] === "node" ? '{"repo":false}\n' : "",
      stderr: "",
    }),
    before: (action) => {
      if (refuse && action === "wake") {
        throw new JobFailure("no-capacity", "the project has no room");
      }
    },
  });
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  refuse = true;
  const woken = await cp.sendJob("chocolate", {
    kind: "wake",
    huskId: "husk-1",
  });
  // Only the awake limit has a reason: this is a plain no-capacity.
  expect(woken.ok ? undefined : woken.error).toStrictEqual({
    code: "no-capacity",
    message: "the project has no room",
  });
  expect(cp.stateReports.at(-1)?.state).toBe("stopped");
  expect(driver.husks.get("husk-1")).toMatchObject({
    state: "stopped",
    shrunk: true,
  });
  // The VM never ran, so no env file was removed.
  expect(driver.execs.some((e) => e.command[0] === "rm")).toBe(false);
  expect(wire.invalid).toEqual([]);
});

test("a spawn that Incus refuses for the quota fails with no-capacity, forgets the husk, and sends the capacity (#669)", async () => {
  let refuse = true;
  const driver = new FakeDriver({
    before: (action) => {
      if (refuse && action === "spawn") {
        throw new JobFailure("no-capacity", "the project has no disk room");
      }
    },
  });
  const { cp, wire } = await setup({ driver });
  const reports = capacityReports(wire);
  const result = await cp.sendJob("chocolate", spawn);
  expect(result.ok ? undefined : result.error).toStrictEqual({
    code: "no-capacity",
    message: "the project has no disk room",
  });
  // The husk is not reported failed: the control plane deletes it while
  // it is creating, and waits for room.
  expect(cp.stateReports.map((r) => r.state)).toEqual(["creating"]);
  // The capacity goes also though it did not change.
  await until(() => capacityReports(wire) > reports);
  // The host agent forgot the husk, so the same spawn can run again.
  refuse = false;
  expect(await cp.sendJob("chocolate", spawn)).toMatchObject({ ok: true });
  expect(cp.stateReports.at(-1)?.state).toBe("running");
  expect(wire.invalid).toEqual([]);
});

/** A spawn job for another husk of the project. */
const spawnOf = (huskId: string): Job => ({ ...spawn, huskId });
/** The error code and the start of the message of a failed job, or "ok". */
/** "ok", or the error as `code: message`, with ` [reason]` after the code if it has one. */
const outcome = (result: JobResult) =>
  result.ok
    ? "ok"
    : `${result.error.code}${result.error.reason ? ` [${result.error.reason}]` : ""}: ${result.error.message}`;
/** How many `capacity` messages the host agent sent. */
const capacityReports = (wire: ReturnType<typeof link>) =>
  wire.state.framesFromHost.filter(
    (frame) => typeof frame === "string" && frame.includes('"capacity"'),
  ).length;

/**
 * A fake driver whose memory total the test can change with no husk event,
 * as a change of the Incus project limits does, and that counts its reads.
 */
function limitsDriver() {
  const driver = new FakeDriver();
  const base = driver.capacity.bind(driver);
  const limits = { memoryMiB: 32768, reads: 0 };
  driver.capacity = async () => {
    limits.reads++;
    const capacity = await base();
    return {
      ...capacity,
      memoryMiB: { total: limits.memoryMiB, free: limits.memoryMiB },
    };
  };
  return { driver, limits };
}

const CAPACITY_PERIOD_MS = 20;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a change of the project limits with no husk event sends one capacity report within one period (#593)", async () => {
  const { driver, limits } = limitsDriver();
  const { cp, wire } = await setup({
    driver,
    capacityIntervalMs: CAPACITY_PERIOD_MS,
  });
  const before = capacityReports(wire);
  limits.memoryMiB = 49152;
  await sleep(CAPACITY_PERIOD_MS * 1.5);
  await settle();
  expect(capacityReports(wire)).toBe(before + 1);
  expect(cp.capacity.get("chocolate")?.memoryMiB.total).toBe(49152);
  // The numbers stay the same from now on, so no more reports go.
  await sleep(CAPACITY_PERIOD_MS * 3);
  await settle();
  expect(capacityReports(wire)).toBe(before + 1);
});

test("with the same capacity, the capacity timer reads it but sends no report (#593)", async () => {
  const { driver, limits } = limitsDriver();
  const { wire } = await setup({
    driver,
    capacityIntervalMs: CAPACITY_PERIOD_MS,
  });
  const before = capacityReports(wire);
  const reads = limits.reads;
  await sleep(CAPACITY_PERIOD_MS * 4);
  await settle();
  expect(limits.reads).toBeGreaterThan(reads);
  expect(capacityReports(wire)).toBe(before);
});

test("after the connection closes, the capacity timer reads nothing more (#593)", async () => {
  const { driver, limits } = limitsDriver();
  const { wire, agent } = await setup({
    driver,
    capacityIntervalMs: CAPACITY_PERIOD_MS,
  });
  await sleep(CAPACITY_PERIOD_MS * 2);
  wire.hostEnd.close();
  await settle();
  expect(agent.connected).toBe(false);
  const reads = limits.reads;
  await sleep(CAPACITY_PERIOD_MS * 4);
  await settle();
  expect(limits.reads).toBe(reads);
});

/** The `husk.state` reports for `huskId`, in order. */
const statesOf = (cp: FakeControlPlane, huskId = "husk-1") =>
  cp.stateReports.filter((r) => r.huskId === huskId).map((r) => r.state);

test("a paused husk whose VM is Running in Incus is reported as running within one period, and the control plane row becomes running (#1038)", async () => {
  const logs: string[] = [];
  const { cp, wire, agent, driver } = await setup({
    capacityIntervalMs: CAPACITY_PERIOD_MS,
    log: (line) => logs.push(line),
  });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  await settle();
  expect(statesOf(cp).at(-1)).toBe("paused");
  const reports = cp.stateReports.length;
  // An incusd restart starts the frozen VM again, with no job.
  const husk = driver.husks.get("husk-1");
  if (!husk) throw new Error("no husk-1");
  husk.state = "running";
  await sleep(CAPACITY_PERIOD_MS * 1.5);
  await settle();
  expect(cp.stateReports.length).toBe(reports + 1);
  expect(cp.stateReports.at(-1)).toMatchObject({
    huskId: "husk-1",
    state: "running",
  });
  expect(agent.huskState("husk-1")).toBe("running");
  expect(logs.filter((line) => line.includes("in Incus but was"))).toEqual([
    "husk husk-1 is running in Incus but was paused in the host agent; it is running now",
  ]);
  // With no drift, the next periods send no husk.state.
  await sleep(CAPACITY_PERIOD_MS * 3);
  await settle();
  expect(cp.stateReports.length).toBe(reports + 1);
  expect(wire.invalid).toEqual([]);
});

test("a drift read changes no husk with a running job, and no husk whose Incus state is not running, paused, or stopped (#1038)", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  let hold = false;
  const driver = new FakeDriver({
    before: async (action) => {
      if (hold && action === "reclaim") await held;
    },
  });
  const { cp, wire, agent } = await setup({
    driver,
    capacityIntervalMs: CAPACITY_PERIOD_MS,
  });
  await cp.sendJob("chocolate", spawn);
  await settle();
  const husk = driver.husks.get("husk-1");
  if (!husk) throw new Error("no husk-1");
  // A VM that Incus shows in a transition maps to "creating": no change.
  husk.state = "creating";
  await sleep(CAPACITY_PERIOD_MS * 3);
  await settle();
  expect(agent.huskState("husk-1")).toBe("running");
  husk.state = "running";

  // A pause job holds the lock while the VM is Stopped in Incus.
  hold = true;
  const reports = cp.stateReports.length;
  const pause = cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  await settle();
  husk.state = "stopped";
  await sleep(CAPACITY_PERIOD_MS * 3);
  await settle();
  expect(agent.huskState("husk-1")).toBe("running");
  expect(cp.stateReports.length).toBe(reports);
  release();
  expect(outcome(await pause)).toBe("ok");
  expect(statesOf(cp).slice(reports - cp.stateReports.length)).toEqual([
    "paused",
  ]);
  expect(statesOf(cp)).not.toContain("stopped");
  expect(wire.invalid).toEqual([]);
});

test("a drift read changes no husk that took a lock while the list was read (#1038)", async () => {
  const driver = new FakeDriver();
  const { cp, wire, agent } = await setup({
    driver,
    capacityIntervalMs: CAPACITY_PERIOD_MS,
  });
  await cp.sendJob("chocolate", spawn);
  await settle();
  // Incus answers "Running" before a pause freezes the VM, and the answer
  // comes after the pause is done.
  let gate!: () => void;
  let gated = false;
  const list = driver.list.bind(driver);
  driver.list = async () => {
    const listed = await list();
    if (!gated) {
      gated = true;
      await new Promise<void>((r) => {
        gate = r;
      });
    }
    return listed;
  };
  await until(() => gated);
  expect(
    outcome(await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" })),
  ).toBe("ok");
  gate();
  await sleep(CAPACITY_PERIOD_MS * 3);
  await settle();
  expect(agent.huskState("husk-1")).toBe("paused");
  expect(statesOf(cp).at(-1)).toBe("paused");
  expect(statesOf(cp).filter((s) => s === "running")).toHaveLength(1);
  expect(wire.invalid).toEqual([]);
});

test("a drift read changes no husk whose job held the lock when the read started and ended during it (#1038)", async () => {
  let releasePause!: () => void;
  const pauseHeld = new Promise<void>((r) => {
    releasePause = r;
  });
  let hold = false;
  const driver = new FakeDriver({
    before: async (action) => {
      if (hold && action === "reclaim") await pauseHeld;
    },
  });
  const { cp, wire, agent } = await setup({
    driver,
    capacityIntervalMs: CAPACITY_PERIOD_MS,
  });
  await cp.sendJob("chocolate", spawn);
  await settle();
  // The pause holds the lock while the VM still runs.
  hold = true;
  const pause = cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  await settle();
  // The next read gets "Running", and its answer comes after the pause ends.
  let gate!: () => void;
  let gated = false;
  const list = driver.list.bind(driver);
  driver.list = async () => {
    const listed = await list();
    if (!gated) {
      gated = true;
      await new Promise<void>((r) => {
        gate = r;
      });
    }
    return listed;
  };
  await until(() => gated);
  releasePause();
  expect(outcome(await pause)).toBe("ok");
  gate();
  await sleep(CAPACITY_PERIOD_MS * 3);
  await settle();
  expect(agent.huskState("husk-1")).toBe("paused");
  expect(statesOf(cp)).toEqual(["creating", "running", "paused"]);
  expect(wire.invalid).toEqual([]);
});

test("a drift read that cannot read the Incus list changes nothing (#1038)", async () => {
  const logs: string[] = [];
  const driver = new FakeDriver();
  const { cp, wire, agent } = await setup({
    driver,
    capacityIntervalMs: CAPACITY_PERIOD_MS,
    log: (line) => logs.push(line),
  });
  await cp.sendJob("chocolate", spawn);
  await settle();
  const reports = cp.stateReports.length;
  driver.list = async () => {
    throw new Error("Error: The incus daemon doesn't appear to be started");
  };
  await sleep(CAPACITY_PERIOD_MS * 3);
  await settle();
  expect(agent.huskState("husk-1")).toBe("running");
  expect(cp.stateReports.length).toBe(reports);
  expect(logs).toContain(
    "cannot read the husk states: Error: The incus daemon doesn't appear to be started",
  );
  expect(wire.invalid).toEqual([]);
});

test("after a reconnect, the host agent reads the Incus states and sends the drift before the first capacity report (#1038)", async () => {
  // The default period is 60 s, so only the reconnect reads the list.
  const { cp, wire, agent, driver } = await setup();
  await cp.sendJob("chocolate", spawn);
  await settle();
  expect(agent.huskState("husk-1")).toBe("running");
  const processes = (driver.processes as FakeProcess[]).filter(
    (p) => !p.killed,
  );
  expect(processes.length).toBeGreaterThan(0);
  // The VM stops with no job, such as after a crash of the guest.
  const husk = driver.husks.get("husk-1");
  if (!husk) throw new Error("no husk-1");
  husk.state = "stopped";
  await settle();
  expect(agent.huskState("husk-1")).toBe("running");

  wire.drop();
  await settle();
  const cp2 = new FakeControlPlane({ tokens: projectTokens });
  const wire2 = link(cp2);
  expect((await agent.connect(wire2.hostEnd)).type).toBe("register.accepted");
  await settle();
  expect(agent.huskState("husk-1")).toBe("stopped");
  expect(statesOf(cp2)).toEqual(["stopped"]);
  const frames = wire2.state.framesFromHost.filter(
    (frame): frame is string => typeof frame === "string",
  );
  const stateAt = frames.findIndex((frame) => frame.includes('"husk.state"'));
  const capacityAt = frames.findIndex((frame) => frame.includes('"capacity"'));
  expect(stateAt).toBeGreaterThan(-1);
  expect(stateAt).toBeLessThan(capacityAt);
  // A stopped husk keeps no token relay and no services watcher.
  expect(processes.every((p) => p.killed)).toBe(true);
  expect([...wire.invalid, ...wire2.invalid]).toEqual([]);
});

test("with a running count, a host allows the count and one more awake husk while no build runs, and a pause frees a slot", async () => {
  const { cp, wire, driver } = await setup({ runningHusks: 1 });
  expect(outcome(await cp.sendJob("chocolate", spawnOf("a")))).toBe("ok");
  // The second husk takes the room that the plan keeps for a build.
  expect(outcome(await cp.sendJob("chocolate", spawnOf("b")))).toBe("ok");
  const third = await cp.sendJob("chocolate", spawnOf("c"));
  expect(outcome(third)).toBe(
    `no-capacity [awake-limit]: ${AWAKE_LIMIT_MESSAGE} (2). Another husk must pause first.`,
  );
  // The refused spawn made no VM and no husk.
  expect(driver.husks.has("c")).toBe(false);
  expect(cp.stateReports.some((r) => r.huskId === "c")).toBe(false);

  await settle();
  const before = capacityReports(wire);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "a" });
  await settle();
  // Incus counts a paused husk's memory, so the numbers do not change, but
  // the report goes all the same: it starts the turns that wait for room.
  expect(capacityReports(wire)).toBe(before + 1);
  expect(outcome(await cp.sendJob("chocolate", spawnOf("c")))).toBe("ok");
  // A paused husk does not count, but its wake needs a slot.
  const woken = await cp.sendJob("chocolate", { kind: "wake", huskId: "a" });
  expect(outcome(woken)).toStartWith(
    `no-capacity [awake-limit]: ${AWAKE_LIMIT_MESSAGE}`,
  );
  expect(driver.husks.get("a")?.state).toBe("paused");
  expect(cp.stateReports.at(-1)).toMatchObject({ huskId: "c" });

  // A stop and a delete free a slot too.
  await cp.sendJob("chocolate", { kind: "delete", huskId: "b" });
  expect(
    outcome(await cp.sendJob("chocolate", { kind: "wake", huskId: "a" })),
  ).toBe("ok");
  expect(wire.invalid).toEqual([]);
});

test("with a running count, two wakes at once for the last slot let only one husk wake", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  let hold = false;
  let broken = false;
  const driver = new FakeDriver({
    before: async (action) => {
      if (broken && action === "wake") throw new Error("incus start broke");
      if (hold && action === "wake") await held;
    },
  });
  const { cp } = await setup({ driver, runningHusks: 1 });
  for (const id of ["a", "b"]) {
    await cp.sendJob("chocolate", spawnOf(id));
    await cp.sendJob("chocolate", { kind: "pause", huskId: id });
  }
  await cp.sendJob("chocolate", spawnOf("c"));
  hold = true;
  // "a" holds the last slot while its VM starts, so "b" gets no slot.
  const first = cp.sendJob("chocolate", { kind: "wake", huskId: "a" });
  await settle();
  const second = await cp.sendJob("chocolate", { kind: "wake", huskId: "b" });
  expect(outcome(second)).toStartWith(
    `no-capacity [awake-limit]: ${AWAKE_LIMIT_MESSAGE}`,
  );
  release();
  expect(outcome(await first)).toBe("ok");
  // A failed wake gives its slot back.
  hold = false;
  await cp.sendJob("chocolate", { kind: "pause", huskId: "a" });
  broken = true;
  const failed = await cp.sendJob("chocolate", { kind: "wake", huskId: "a" });
  expect(outcome(failed)).toBe("internal: incus start broke");
  broken = false;
  expect(
    outcome(await cp.sendJob("chocolate", { kind: "wake", huskId: "b" })),
  ).toBe("ok");
});

test("without a running count, the host agent limits no awake husks", async () => {
  const { cp } = await setup();
  for (const id of ["a", "b", "c", "d"]) {
    expect(outcome(await cp.sendJob("chocolate", spawnOf(id)))).toBe("ok");
  }
  await cp.sendJob("chocolate", { kind: "pause", huskId: "a" });
  expect(outcome(await cp.sendJob("chocolate", spawnOf("e")))).toBe("ok");
  expect(
    outcome(await cp.sendJob("chocolate", { kind: "wake", huskId: "a" })),
  ).toBe("ok");
});

test(".agents/resume runs as husk from the repo after the spawn steps and after a wake, and is not waited for", async () => {
  const host = await setupLocal();
  const { cp, driver } = host;
  // The resume script comes with the clone; add it as the clone runs.
  const resumeRuns = () =>
    driver.execs.filter(
      (e) => e.command[0] === "bash" && e.command.includes(RESUME_LOG),
    );
  await cp.sendJob("chocolate", spawn);
  const steps = driver.execs.map((e) =>
    e.command.includes(RESUME_LOG)
      ? "resume"
      : e.command.includes(HUSK_ENV_PATH)
        ? "env"
        : e.command.includes(project.repo)
          ? "clone"
          : "other",
  );
  expect(steps.filter((s) => s !== "other")).toEqual([
    "clone",
    "env",
    "resume",
  ]);
  expect(resumeRuns()[0]?.options).toMatchObject({
    user: "husk",
    cwd: REPO_DIR,
  });

  const repo = host.repo("husk-1");
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(
    join(repo, ".agents/resume"),
    "#!/bin/sh\necho resumed as $(id -un)\nsleep 60\n",
  );
  chmodSync(join(repo, ".agents/resume"), 0o755);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  const started = Date.now();
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  const took = Date.now() - started;
  expect(took).toBeGreaterThanOrEqual(RESUME_WAIT_SECONDS * 1000 - 500);
  expect(took).toBeLessThan(RESUME_WAIT_SECONDS * 1000 + 5000);
  expect(resumeRuns().length).toBe(2);
  expect(
    readFileSync(join(host.home("husk-1"), "resume.log"), "utf8"),
  ).toContain("resumed as");
  // Stop the sleep that runs on.
  Bun.spawnSync(["pkill", "-f", join(repo, ".agents/resume")]);
}, 30_000);

test("an .agents/resume that does not start is logged, and the spawn and the wake succeed", async () => {
  const driver = new FakeDriver({
    exec: (_husk, command) => {
      if (command.includes(RESUME_LOG)) throw new Error("incus exec broke");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const log: string[] = [];
  const { cp, wire } = await setup({ driver, log: (m) => log.push(m) });
  expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(
    log.filter((m) => m.startsWith(".agents/resume in husk husk-1:")),
  ).toEqual([
    ".agents/resume in husk husk-1: incus exec broke",
    ".agents/resume in husk husk-1: incus exec broke",
  ]);
  expect(cp.stateReports.at(-1)).toMatchObject({
    huskId: "husk-1",
    state: "running",
  });
  expect(wire.invalid).toEqual([]);
});

const build = (
  baseCommit: string,
): Extract<Job, { kind: "build-template" }> => ({
  kind: "build-template",
  project,
  baseCommit,
  secretsVersion: 0,
});
const COMMIT_A = "0123456789abcdef0123456789abcdef01234567";
const COMMIT_B = "fedcba9876543210fedcba9876543210fedcba98";
const sha256 = (text: string) =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

/**
 * A fake host whose `sha256sum` sees the husk files as the host agent has
 * them. `changed` names a file that `.agents/setup` changes, and `setup` is
 * the output of the setup command.
 */
function buildDriver(
  options: {
    /** A file that differs after setup. */
    changed?: string;
    /** A file that differs in the base VM, before setup. */
    changedInBase?: string;
    before?: FakeDriverBefore;
    setup?: { exitCode: number; stdout: string; stderr: string };
    /** Answers the login shell that prints husk's PATH. */
    loginShell?: () => { exitCode: number; stdout: string; stderr: string };
    /** Answers the Incus install of a nested Incus build. */
    installIncus?: { exitCode: number; stdout: string; stderr: string };
    /**
     * The `systemctl show agent-runner.service` output, before and after
     * setup. Default: `runnerShow("vm")` both times.
     */
    runnerUnit?: (afterSetup: boolean) => string;
  } = {},
) {
  const setupRan = new Set<string>();
  return new FakeDriver({
    before: options.before,
    exec: (huskId, command) => {
      if (command[0] === "systemctl" && command[1] === "show") {
        const show = options.runnerUnit ?? (() => runnerShow("vm"));
        return { exitCode: 0, stdout: show(setupRan.has(huskId)), stderr: "" };
      }
      if (command[1] === "-ilc" && options.loginShell) {
        return options.loginShell();
      }
      if (command[2] === INSTALL_INCUS_SCRIPT && options.installIncus) {
        return options.installIncus;
      }
      if (command[0] === "bash" && command[2]?.includes(".agents/setup")) {
        setupRan.add(huskId);
        if (options.setup) return options.setup;
      }
      if (command[0] !== "sha256sum") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      const stdout = CHECKED_FILES.map(([path, text]) => {
        const changed =
          path === options.changedInBase ||
          (setupRan.has(huskId) && path === options.changed);
        return `${sha256(changed ? `${text}# changed\n` : text)}  ${path}\n`;
      }).join("");
      return { exitCode: 0, stdout, stderr: "" };
    },
  });
}
/** The LXC generator's drop-in in a container husk (#56 D3). */
const LXC_DROP_IN = "/run/systemd/system/service.d/zzz-lxc-service.conf";

/**
 * What `systemctl show agent-runner.service` prints in a good husk of the
 * kind: in a container, the LXC drop-in comes before the hardening drop-in.
 * `changes` replaces properties, and `dropIns` replaces the drop-in list.
 */
function runnerShow(
  kind: "vm" | "container",
  changes: Record<string, string> = {},
  dropIns?: string[],
): string {
  const paths =
    dropIns ??
    (kind === "container"
      ? [LXC_DROP_IN, RUNNER_HARDENING_PATH]
      : [RUNNER_HARDENING_PATH]);
  const properties = {
    ...RUNNER_PROPERTIES,
    DropInPaths: paths.join(" "),
    ...changes,
  };
  return Object.entries(properties)
    .map(([name, value]) => `${name}=${value}\n`)
    .join("");
}

type FakeDriverBefore = (
  action: string,
  huskId: string,
) => void | Promise<void>;

test("a build-template job builds a template with a read token for the build job's ID", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-agent-build-"));
  tempDirs.push(dir);
  const storePath = join(dir, "jobs.json");
  const log: string[] = [];
  const driver = buildDriver();
  const asked: TokenRequest[] = [];
  const cp = new FakeControlPlane({
    tokens: (request) => {
      asked.push(request);
      return projectTokens(request);
    },
  });
  const { wire } = await setup({
    driver,
    cp,
    store: new JobStore(storePath),
    log: (message) => log.push(message),
  });
  // Job IDs can contain `:`.
  const jobId = "build:project-1:1";
  const template = templateName(build(COMMIT_A));
  expect(template).toMatch(/^tpl-[0-9a-f]{8}-0123456789ab-s0$/);
  const built: JobResult = {
    ok: true,
    output: { kind: "build-template", template },
  };
  expect(await cp.sendJob("chocolate", build(COMMIT_A), jobId)).toEqual(built);
  // A retried job ID gets the stored result and builds nothing.
  expect(await cp.sendJob("chocolate", build(COMMIT_A), jobId)).toEqual(built);
  expect(driver.calls.get(`startBuild:build-${jobId}`)).toBe(1);

  expect(asked).toEqual([
    {
      type: "token.request",
      requestId: expect.any(String),
      huskId: jobId,
      request: { kind: "github", repo: project.repo, permission: "read" },
    },
  ]);
  expect(driver.templates.get(template)).toEqual({
    projectId: project.id,
    baseUuid: driver.baseUuid,
  });
  // The build VM is gone, and no husk was reported.
  expect(driver.husks.size).toBe(0);
  expect(cp.stateReports).toEqual([]);

  // Setup ran as root in the repo at the commit, and its file check ran.
  const commands = driver.execs.map((e) => e.command);
  expect(commands).toContainEqual([
    "git",
    "checkout",
    "--quiet",
    "--force",
    "-B",
    project.baseBranch,
    COMMIT_A,
  ]);
  const setupExec = driver.execs.find((e) =>
    e.command[2]?.includes(".agents/setup"),
  );
  expect(setupExec?.options).toMatchObject({ user: "root", cwd: REPO_DIR });
  // Nested Incus is off, so the build installs no Incus.
  expect(commands.some((c) => c[2] === INSTALL_INCUS_SCRIPT)).toBe(false);

  // The token went to the clone on stdin only: not in any command, the
  // job store file, or the log.
  const token = `ghs_for_${jobId}`;
  const clone = driver.execs.find((e) => e.command[2]?.includes("git clone"));
  expect(atob(String(clone?.options.stdin ?? "").trim())).toBe(
    `x-access-token:${token}`,
  );
  expect(JSON.stringify(commands).includes(token)).toBe(false);
  expect(readFileSync(storePath, "utf8").includes(token)).toBe(false);
  expect(log.join("\n").includes(token)).toBe(false);
  expect(wire.invalid).toEqual([]);
});

test("a container host refuses a build-template and a spawn of a nested Incus project before the copy, and a VM host takes them (#809 part 2)", async () => {
  const nestedProject = { ...project, nestedIncus: true };
  const nestedBuild = { ...build(COMMIT_A), project: nestedProject };
  const nestedSpawn: Job = { ...spawn, project: nestedProject };
  const message = nestedIncusMessage(project.repo);
  expect(message).toContain("nested Incus");
  expect(message).toContain("container husks");
  expect(message).toContain("VM host");

  // A container host: both jobs fail at once, and the driver does nothing.
  const actions: string[] = [];
  const container = buildDriver({
    before: (action) => void actions.push(action),
  });
  const onContainer = await setup({
    driver: container,
    instanceKind: "container",
  });
  const refused: JobResult = {
    ok: false,
    error: { code: "internal", message },
  };
  expect(await onContainer.cp.sendJob("chocolate", nestedBuild, "b1")).toEqual(
    refused,
  );
  expect(await onContainer.cp.sendJob("chocolate", nestedSpawn)).toEqual(
    refused,
  );
  expect(actions).toEqual([]);
  expect(container.execs).toEqual([]);
  expect(container.husks.size).toBe(0);
  // The same jobs without nested Incus run on the container host.
  expect(
    (await onContainer.cp.sendJob("chocolate", build(COMMIT_A), "b2")).ok,
  ).toBe(true);
  expect((await onContainer.cp.sendJob("chocolate", spawn)).ok).toBe(true);

  // A VM host takes both jobs.
  const vm = buildDriver();
  const onVm = await setup({ driver: vm, instanceKind: "vm" });
  expect(await onVm.cp.sendJob("chocolate", nestedBuild, "b3")).toEqual({
    ok: true,
    output: { kind: "build-template", template: templateName(nestedBuild) },
  });
  expect((await onVm.cp.sendJob("chocolate", nestedSpawn)).ok).toBe(true);
  expect(vm.husks.get("husk-1")?.state).toBe("running");
});

test("a build with nested Incus on installs Incus as root before setup, and a failed install fails the build", async () => {
  const nested = (baseCommit: string) => ({
    ...build(baseCommit),
    project: { ...project, nestedIncus: true },
  });
  // The setting is in the name, so a template without Incus is never reused.
  const template = templateName(nested(COMMIT_A));
  expect(template).toBe(`${templateName(build(COMMIT_A))}-n`);
  const driver = buildDriver();
  const { cp } = await setup({ driver });
  expect(await cp.sendJob("chocolate", nested(COMMIT_A), "b1")).toEqual({
    ok: true,
    output: { kind: "build-template", template },
  });
  const commands = driver.execs.map((e) => e.command);
  const install = commands.findIndex((c) => c[2] === INSTALL_INCUS_SCRIPT);
  const setupAt = commands.findIndex((c) => c[2]?.includes(".agents/setup"));
  expect(install).toBeGreaterThan(-1);
  expect(install).toBeLessThan(setupAt);
  expect(driver.execs[install]?.options).toMatchObject({ user: "root" });
  // The script checks the Zabbly key with deploy/lib.sh, then gives husk the
  // incus-user socket.
  expect(INSTALL_INCUS_SCRIPT).toContain("ZABBLY_FINGERPRINT=");
  expect(INSTALL_INCUS_SCRIPT).toContain("SocketGroup=husk");

  const failing = buildDriver({
    installIncus: { exitCode: 100, stdout: "", stderr: "E: no incus\n" },
  });
  const second = await setup({ driver: failing });
  expect(await second.cp.sendJob("chocolate", nested(COMMIT_A), "b2")).toEqual({
    ok: false,
    error: {
      code: "internal",
      message:
        "installing Incus for nested Incus failed with exit code 100: E: no incus",
    },
  });
  const after = failing.execs.map((e) => e.command);
  expect(after.some((c) => c[2]?.includes(".agents/setup"))).toBe(false);
  expect(failing.templates.size).toBe(0);
  expect(failing.calls.get("remove:build-b2")).toBe(1);
});

test("a second build saves the new template, then deletes the older one", async () => {
  const order: string[] = [];
  const driver = buildDriver({
    before: (action, id) => {
      order.push(`${action}:${id}`);
    },
  });
  const { cp } = await setup({ driver });
  const first = templateName(build(COMMIT_A));
  const second = templateName(build(COMMIT_B));
  expect(first).not.toBe(second);
  // A rebuild at the same commit after a secret change gets a new name.
  expect(templateName({ ...build(COMMIT_A), secretsVersion: 1 })).not.toBe(
    first,
  );
  expect((await cp.sendJob("chocolate", build(COMMIT_A), "b1")).ok).toBe(true);
  // Another project's template stays.
  driver.templates.set("tpl-other", {
    projectId: "project-2",
    baseUuid: driver.baseUuid,
  });
  order.length = 0;
  expect(await cp.sendJob("chocolate", build(COMMIT_B), "b2")).toEqual({
    ok: true,
    output: { kind: "build-template", template: second },
  });
  expect(order).toEqual([
    "startBuild:build-b2",
    "saveTemplate:build-b2",
    `deleteTemplate:${first}`,
  ]);
  expect([...driver.templates.keys()].sort()).toEqual(
    [second, "tpl-other"].sort(),
  );
});

test("a setup that changes the runner unit fails the build, names the file, and saves no template", async () => {
  const unit = "/etc/systemd/system/agent-runner.service";
  const driver = buildDriver({ changed: unit });
  const { cp } = await setup({ driver });
  const result = await cp.sendJob("chocolate", build(COMMIT_A), "b1");
  expect(result).toEqual({
    ok: false,
    error: {
      code: "internal",
      message: `.agents/setup changed ${unit}: it differs from the host agent's husk files`,
    },
  });
  expect(driver.templates.size).toBe(0);
  expect(driver.calls.get("remove:build-b1")).toBe(1);
  expect(driver.husks.size).toBe(0);
});

test("the build checks the eight runner unit properties that #56 D3 names, with their values", () => {
  expect(RUNNER_PROPERTIES).toEqual({
    NoNewPrivileges: "yes",
    ProtectSystem: "strict",
    ProtectHome: "read-only",
    PrivateDevices: "yes",
    ProtectKernelTunables: "yes",
    ProtectControlGroups: "yes",
    CapabilityBoundingSet: "cap_setgid cap_setuid cap_setpcap",
    AmbientCapabilities: "cap_setgid cap_setuid cap_setpcap",
  });
});

test("a build reloads systemd and checks the runner unit's properties before and after setup (#56 D3)", async () => {
  for (const kind of ["vm", "container"] as const) {
    const driver = buildDriver({ runnerUnit: () => runnerShow(kind) });
    const { cp } = await setup({ driver });
    expect([
      kind,
      (await cp.sendJob("chocolate", build(COMMIT_A), "b1")).ok,
    ]).toEqual([kind, true]);
    const steps = driver.execs.map((e) => e.command.join(" "));
    const setupAt = steps.findIndex((c) => c.includes("./.agents/setup"));
    const reloads = steps.flatMap((c, i) =>
      c === "systemctl daemon-reload" ? [i] : [],
    );
    const shows = steps.flatMap((c, i) =>
      c.startsWith("systemctl show agent-runner.service -p ") ? [i] : [],
    );
    expect(reloads).toHaveLength(2);
    expect(shows).toHaveLength(2);
    // Each show comes after its reload, one before setup and one after.
    expect(reloads[0]).toBeLessThan(shows[0] as number);
    expect(shows[0]).toBeLessThan(setupAt);
    expect(reloads[1]).toBeGreaterThan(setupAt);
    expect(reloads[1]).toBeLessThan(shows[1] as number);
    expect(steps[shows[0] as number]).toBe(
      `systemctl show agent-runner.service -p ${[...Object.keys(RUNNER_PROPERTIES), "DropInPaths"].join(",")}`,
    );
    for (const i of [...reloads, ...shows]) {
      expect(driver.execs[i]?.options.user).toBe("root");
    }
  }
  // The checked files include the drop-in.
  expect(CHECKED_FILES.map(([path]) => path)).toContain(RUNNER_HARDENING_PATH);
  expect(RUNNER_HARDENING_PATH).toBe(
    "/etc/systemd/system/agent-runner.service.d/zzzz-holographic-donkey.conf",
  );
});

test("a setup that deletes the hardening drop-in, or adds a drop-in that turns a setting off, fails the build in both kinds and names the property (#56 D3)", async () => {
  const cases: [string, "vm" | "container", string, string][] = [
    // In a VM the unit itself sets the three, so only DropInPaths changes.
    [
      "deletes the drop-in",
      "vm",
      runnerShow("vm", {}, []),
      `.agents/setup changed agent-runner.service: DropInPaths is "", and its last entry is not ${RUNNER_HARDENING_PATH}. A base VM from before #56 has no such drop-in: build it again with husk/build-base.sh`,
    ],
    // In a container the LXC drop-in then wins.
    [
      "deletes the drop-in",
      "container",
      runnerShow(
        "container",
        {
          NoNewPrivileges: "no",
          ProtectKernelTunables: "no",
          ProtectControlGroups: "no",
        },
        [LXC_DROP_IN],
      ),
      '.agents/setup changed agent-runner.service: NoNewPrivileges is "no", not "yes"',
    ],
    ...(["vm", "container"] as const).map(
      (kind) =>
        [
          "adds NoNewPrivileges=no",
          kind,
          runnerShow(kind, { NoNewPrivileges: "no" }, [
            ...(kind === "container" ? [LXC_DROP_IN] : []),
            RUNNER_HARDENING_PATH,
            "/etc/systemd/system/agent-runner.service.d/zzzzz-setup.conf",
          ]),
          '.agents/setup changed agent-runner.service: NoNewPrivileges is "no", not "yes"',
        ] as [string, "vm" | "container", string, string],
    ),
    // A drop-in that sorts first and changes none of the checked properties.
    [
      "adds an early drop-in",
      "vm",
      runnerShow("vm", {}, [
        "/etc/systemd/system/agent-runner.service.d/00-setup.conf",
        RUNNER_HARDENING_PATH,
      ]),
      `.agents/setup changed agent-runner.service: DropInPaths is "/etc/systemd/system/agent-runner.service.d/00-setup.conf ${RUNNER_HARDENING_PATH}", not "${RUNNER_HARDENING_PATH}"`,
    ],
    [
      "drops a capability from the bounding set",
      "container",
      runnerShow("container", { CapabilityBoundingSet: "" }),
      '.agents/setup changed agent-runner.service: CapabilityBoundingSet is "", not "cap_setgid cap_setuid cap_setpcap"',
    ],
  ];
  for (const [what, kind, after, message] of cases) {
    const driver = buildDriver({
      runnerUnit: (afterSetup) => (afterSetup ? after : runnerShow(kind)),
    });
    const { cp } = await setup({ driver });
    const result = await cp.sendJob("chocolate", build(COMMIT_A), "b1");
    expect([what, kind, result]).toEqual([
      what,
      kind,
      { ok: false, error: { code: "internal", message } },
    ]);
    expect(driver.templates.size).toBe(0);
    expect(driver.calls.get("remove:build-b1")).toBe(1);
  }
});

test("a base VM whose runner unit lacks a property fails the build before the clone (#56 D3)", async () => {
  // A container base from before the drop-in.
  const driver = buildDriver({
    runnerUnit: () =>
      runnerShow(
        "container",
        {
          NoNewPrivileges: "no",
          ProtectKernelTunables: "no",
          ProtectControlGroups: "no",
        },
        [LXC_DROP_IN],
      ),
  });
  const { cp } = await setup({ driver });
  const result = await cp.sendJob("chocolate", build(COMMIT_A), "b1");
  expect(result).toEqual({
    ok: false,
    error: {
      code: "internal",
      message:
        'the base VM\'s agent-runner.service: NoNewPrivileges is "no", not "yes"',
    },
  });
  const commands = driver.execs.map((e) => e.command.join(" "));
  expect(commands.some((c) => c.includes(project.repo))).toBe(false);
  // A VM base from before #56: the unit sets the three settings, but the
  // drop-in is missing, and the error says to build the base again.
  const old = buildDriver({ runnerUnit: () => runnerShow("vm", {}, []) });
  const oldBase = await setup({ driver: old });
  expect(await oldBase.cp.sendJob("chocolate", build(COMMIT_A), "b0")).toEqual({
    ok: false,
    error: {
      code: "internal",
      message: `the base VM's agent-runner.service: DropInPaths is "", and its last entry is not ${RUNNER_HARDENING_PATH}. A base VM from before #56 has no such drop-in: build it again with husk/build-base.sh`,
    },
  });
  // A property that systemctl does not print is missing.
  const missing = buildDriver({
    runnerUnit: () => runnerShow("vm").replace(/^PrivateDevices=.*\n/m, ""),
  });
  const second = await setup({ driver: missing });
  expect(await second.cp.sendJob("chocolate", build(COMMIT_A), "b2")).toEqual({
    ok: false,
    error: {
      code: "internal",
      message:
        'the base VM\'s agent-runner.service: PrivateDevices is missing, not "yes"',
    },
  });
});

test("register says what the host's husks are, vm by default (#56 D7)", async () => {
  for (const kind of [undefined, "vm", "container"] as const) {
    const { wire } = await setup({ instanceKind: kind });
    const register = wire.state.framesFromHost
      .filter((f): f is string => typeof f === "string")
      .map((f) => JSON.parse(f))
      .find((m) => m.type === "register");
    expect(register?.instanceKind).toBe(kind ?? "vm");
  }
});

test("a base VM whose husk file differs fails the build before the clone and setup, and names the file", async () => {
  const path = CHECKED_FILES[0]?.[0] ?? "";
  const driver = buildDriver({ changedInBase: path });
  const { cp } = await setup({ driver });
  const result = await cp.sendJob("chocolate", build(COMMIT_A), "b1");
  expect(result).toEqual({
    ok: false,
    error: {
      code: "internal",
      message: `the base VM's ${path}: it differs from the host agent's husk files`,
    },
  });
  const commands = driver.execs.map((e) => e.command.join(" "));
  expect(commands.some((c) => c.includes(project.repo))).toBe(false);
  expect(commands.some((c) => c.includes(".agents/setup"))).toBe(false);
  expect(driver.templates.size).toBe(0);
  expect(driver.calls.get("remove:build-b1")).toBe(1);
});

test("a build records the PATH of husk's login shell as root, and ignores what the rc files print", async () => {
  const recorded = "/home/husk/.bun/bin:/usr/local/bin:/usr/bin:/bin";
  const log: string[] = [];
  const driver = buildDriver({
    loginShell: () => ({
      exitCode: 0,
      // Text from ~/.bashrc, also a marked line before the command's own.
      stdout: `welcome\n__HD_AGENT_PATH__/planted__HD_AGENT_PATH__\n\n__HD_AGENT_PATH__${recorded}__HD_AGENT_PATH__\n`,
      stderr: "bash: no job control in this shell\n",
    }),
  });
  const { cp } = await setup({ driver, log: (m) => log.push(m) });
  expect((await cp.sendJob("chocolate", build(COMMIT_A), "b1")).ok).toBe(true);

  const steps = driver.execs.map((e) => e.command.join(" "));
  const shell = steps.findIndex((c) => c.startsWith("bash -ilc"));
  const write = steps.findIndex((c) => c.endsWith(AGENT_PATH_FILE));
  expect(driver.execs[shell]?.options).toMatchObject({
    user: "husk",
    timeoutMs: AGENT_PATH_TIMEOUT_MS,
  });
  expect(driver.execs[write]?.options).toMatchObject({
    user: "root",
    stdin: recorded,
  });
  // After setup, before the save.
  expect(shell).toBeGreaterThan(
    steps.findIndex((c) => c.includes("./.agents/setup")),
  );
  expect(write).toBe(shell + 1);
  expect(log).toContain(`build b1: recorded PATH for Claude Code: ${recorded}`);
});

test("a login shell that hangs, fails, or prints no valid PATH does not fail the build, and deletes the recorded PATH", async () => {
  const answers: Record<
    string,
    () => { exitCode: number; stdout: string; stderr: string }
  > = {
    hangs: () => {
      throw new JobFailure(
        "timeout",
        `bash ran longer than ${AGENT_PATH_TIMEOUT_MS} ms`,
      );
    },
    fails: () => ({
      exitCode: 1,
      stdout: "__HD_AGENT_PATH__/usr/bin__HD_AGENT_PATH__\n",
      stderr: "",
    }),
    relative: () => ({
      exitCode: 0,
      stdout: "__HD_AGENT_PATH__bin:/usr/bin__HD_AGENT_PATH__\n",
      stderr: "",
    }),
    unmarked: () => ({ exitCode: 0, stdout: "/usr/bin\n", stderr: "" }),
  };
  for (const [name, loginShell] of Object.entries(answers)) {
    const log: string[] = [];
    const driver = buildDriver({ loginShell });
    const { cp } = await setup({ driver, log: (m) => log.push(m) });
    const result = await cp.sendJob("chocolate", build(COMMIT_A), `b-${name}`);
    expect([name, result.ok]).toEqual([name, true]);
    const write = driver.execs.find(
      (e) => e.command.at(-1) === AGENT_PATH_FILE,
    );
    // Empty stdin: the script only deletes the file, so the runner uses its fallback.
    expect([name, write?.options.stdin]).toEqual([name, ""]);
    expect(
      log.some((m) =>
        m.startsWith(
          `build b-${name}: cannot record PATH for Claude Code from a login shell`,
        ),
      ),
    ).toBe(true);
  }
});

test("two build-template jobs on one host run one after the other", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  const started: string[] = [];
  const driver = buildDriver({
    before: async (action, id) => {
      if (action !== "startBuild") return;
      started.push(id);
      if (id === "build-b1") await held;
    },
  });
  const { cp } = await setup({ driver });
  const first = cp.sendJob("chocolate", build(COMMIT_A), "b1");
  const second = cp.sendJob(
    "chocolate",
    { ...build(COMMIT_B), project: { ...project, id: "project-2" } },
    "b2",
  );
  await settle();
  expect(started).toEqual(["build-b1"]);
  release();
  expect((await first).ok).toBe(true);
  expect((await second).ok).toBe(true);
  expect(started).toEqual(["build-b1", "build-b2"]);
});

test("with a running count, a build takes the room of the extra husk: it waits for a pause or a failed husk, and no husk wakes into its room", async () => {
  const gates = new Map<string, () => void>();
  const started: string[] = [];
  const log: string[] = [];
  const driver = buildDriver({
    before: async (action, id) => {
      if (action !== "startBuild") return;
      started.push(id);
      await new Promise<void>((r) => gates.set(id, r));
    },
  });
  const release = (id: string) => gates.get(id)?.();
  let envDown = false;
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: (): EnvAnswer =>
      envDown
        ? {
            ok: false,
            error: { code: "unavailable", message: "the database is down" },
          }
        : { ok: true, entries: [], portalUrl: null, threadId: null },
  });
  await setup({
    driver,
    cp,
    runningHusks: 1,
    log: (message) => log.push(message),
  });
  await cp.sendJob("chocolate", spawnOf("a"));
  await cp.sendJob("chocolate", spawnOf("b"));
  // Two husks are awake, one more than the count, so the build waits.
  const built = cp.sendJob("chocolate", build(COMMIT_A), "b1");
  await settle();
  expect(started).toEqual([]);
  expect(log).toContain("build b1 waits until at most 1 husks are awake");
  await cp.sendJob("chocolate", { kind: "pause", huskId: "b" });
  await settle();
  expect(started).toEqual(["build-b1"]);
  release("build-b1");
  expect((await built).ok).toBe(true);

  // A wake of a husk that runs already, whose env.request fails, leaves
  // the husk failed. That frees its slot, and the waiting build starts.
  expect(
    outcome(await cp.sendJob("chocolate", { kind: "wake", huskId: "b" })),
  ).toBe("ok");
  const builtAgain = cp.sendJob("chocolate", build(COMMIT_B), "b2");
  await settle();
  expect(started).toEqual(["build-b1"]);
  envDown = true;
  const failed = await cp.sendJob("chocolate", { kind: "wake", huskId: "b" });
  expect(outcome(failed)).toContain("the database is down");
  envDown = false;
  await settle();
  expect(started).toEqual(["build-b1", "build-b2"]);
  // While the build runs, only the count can be awake.
  const refused = await cp.sendJob("chocolate", spawnOf("c"));
  expect(outcome(refused)).toBe(
    `no-capacity [awake-limit]: ${AWAKE_LIMIT_MESSAGE} (1 while a template build runs). Another husk must pause first.`,
  );
  release("build-b2");
  expect((await builtAgain).ok).toBe(true);
  // After the build, its room is free again.
  expect(outcome(await cp.sendJob("chocolate", spawnOf("c")))).toBe("ok");
});

test("a spawn during a build copies the first template, which is deleted only after the save", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  const order: string[] = [];
  const first = templateName(build(COMMIT_A));
  const atSpawn: TemplateState[] = [];
  const driver: FakeDriver = buildDriver({
    before: async (action, id) => {
      order.push(`${action}:${id}`);
      if (action === "spawn") atSpawn.push(await driver.templateState(first));
      if (action === "saveTemplate" && id === "build-b2") await held;
    },
  });
  const { cp } = await setup({ driver });
  expect((await cp.sendJob("chocolate", build(COMMIT_A), "b1")).ok).toBe(true);
  order.length = 0;
  const second = cp.sendJob("chocolate", build(COMMIT_B), "b2");
  for (let i = 0; i < 50 && !order.includes("saveTemplate:build-b2"); i++) {
    await settle();
  }
  expect(order).toContain("saveTemplate:build-b2");
  // The build waits in saveTemplate; a spawn from the first template runs.
  expect(await cp.sendJob("chocolate", { ...spawn, template: first })).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  expect(atSpawn).toEqual(["current"]);
  expect(driver.husks.get("husk-1")?.template).toBe(first);
  release();
  expect((await second).ok).toBe(true);
  expect(order.indexOf(`deleteTemplate:${first}`)).toBeGreaterThan(
    order.indexOf("spawn:husk-1"),
  );
  expect(driver.templates.has(first)).toBe(false);
});

test("a build whose template exists already for the current base VM builds nothing", async () => {
  const driver = buildDriver();
  const asked: TokenRequest[] = [];
  const cp = new FakeControlPlane({
    tokens: (request) => {
      asked.push(request);
      return projectTokens(request);
    },
  });
  await setup({ driver, cp });
  const template = templateName(build(COMMIT_A));
  driver.templates.set(template, {
    projectId: project.id,
    baseUuid: driver.baseUuid,
  });
  expect(await cp.sendJob("chocolate", build(COMMIT_A), "b1")).toEqual({
    ok: true,
    output: { kind: "build-template", template },
  });
  expect(driver.calls.get("startBuild:build-b1")).toBeUndefined();
  expect(driver.calls.get(`deleteTemplate:${template}`)).toBeUndefined();
  expect(asked).toEqual([]);
});

test("a build deletes a template of the same name from an older base VM, then builds it again", async () => {
  const order: string[] = [];
  const driver = buildDriver({
    before: (action, id) => {
      order.push(`${action}:${id}`);
    },
  });
  const { cp } = await setup({ driver });
  {
    const template = templateName(build(COMMIT_A));
    driver.templates.set(template, {
      projectId: project.id,
      baseUuid: "base-uuid-old",
    });
    expect(await cp.sendJob("chocolate", build(COMMIT_A), "b1")).toEqual({
      ok: true,
      output: { kind: "build-template", template },
    });
    expect(order).toEqual([
      `deleteTemplate:${template}`,
      "startBuild:build-b1",
      "saveTemplate:build-b1",
    ]);
    expect(driver.templates.get(template)?.baseUuid).toBe(driver.baseUuid);
  }
});

// Deleted projects for templates.prune, which takes project UUIDs only.
const GONE_1 = "00000000-0000-4000-8000-000000000001";
const GONE_2 = "00000000-0000-4000-8000-000000000002";
const LIVE = "00000000-0000-4000-8000-000000000003";

/** A fake host with these templates, each named `tpl-<n>`, made by these projects. */
function templatesOf(driver: FakeDriver, projects: string[]): void {
  projects.forEach((projectId, n) => {
    driver.templates.set(`tpl-${n}`, {
      projectId,
      baseUuid: driver.baseUuid,
    });
  });
}

/** Lets queued work run until `done` is true, or fails the test. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !done(); i++) await settle();
  expect(done()).toBe(true);
}

test("templates.prune deletes every template of each named project, and only those", async () => {
  const driver = buildDriver();
  templatesOf(driver, [GONE_1, LIVE, GONE_1, GONE_2, LIVE]);
  const { cp } = await setup({ driver });

  // An empty list deletes nothing.
  cp.pruneTemplates("chocolate", []);
  await settle();
  expect(driver.templates.size).toBe(5);

  // A project missing from the list keeps its templates. A repeated ID and
  // a project with no template on this host change nothing. The prune lists
  // the instances one time for all the projects (#247).
  const lists = driver.calls.get("listTemplates") ?? 0;
  cp.pruneTemplates("chocolate", [
    GONE_1,
    GONE_2,
    GONE_1,
    "00000000-0000-4000-8000-000000000009",
  ]);
  await until(() => driver.templates.size === 2);
  expect([...driver.templates.keys()].sort()).toEqual(["tpl-1", "tpl-4"]);
  expect(driver.calls.get("deleteTemplate:tpl-0")).toBe(1);
  expect(driver.calls.get("listTemplates")).toBe(lists + 1);

  // A second prune of the same projects is safe and deletes nothing more.
  cp.pruneTemplates("chocolate", [GONE_1, GONE_2]);
  await settle();
  expect([...driver.templates.keys()].sort()).toEqual(["tpl-1", "tpl-4"]);
});

test("templates.prune logs a failed delete or list and deletes the other templates", async () => {
  const driver = buildDriver({
    before: (action, id) => {
      if (action === "deleteTemplate" && id === "tpl-0") {
        throw new Error("the disk is busy");
      }
    },
  });
  // The first list fails.
  let listFails = true;
  const list = driver.listTemplates.bind(driver);
  driver.listTemplates = async () => {
    if (listFails) {
      listFails = false;
      throw new Error("incus is not answering");
    }
    return list();
  };
  // tpl-0 comes first, so a failed delete must not stop the next deletes.
  templatesOf(driver, [GONE_1, GONE_1, GONE_2, LIVE]);
  const log: string[] = [];
  const { cp } = await setup({ driver, log: (line) => log.push(line) });
  cp.pruneTemplates("chocolate", [GONE_2, GONE_1]);
  await until(() =>
    log.includes(
      "templates.prune: cannot list the templates: incus is not answering",
    ),
  );
  expect(driver.templates.size).toBe(4);

  // The host agent still runs, and the next prune tries again.
  cp.pruneTemplates("chocolate", [GONE_2, GONE_1]);
  await until(() => driver.templates.size === 2);
  expect([...driver.templates.keys()].sort()).toEqual(["tpl-0", "tpl-3"]);
  expect(log).toContain(
    `templates.prune: cannot delete template tpl-0 of deleted project ${GONE_1}: the disk is busy`,
  );

  // The next prune tries the failed delete again.
  cp.pruneTemplates("chocolate", [GONE_1]);
  await until(() => driver.calls.get("deleteTemplate:tpl-0") === 2);
});

test("templates.prune waits for a running build, then deletes the template that the build saved", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  const order: string[] = [];
  const driver = buildDriver({
    before: async (action, id) => {
      order.push(`${action}:${id}`);
      if (action === "saveTemplate") await held;
    },
  });
  const { cp } = await setup({ driver });
  const job = { ...build(COMMIT_A), project: { ...project, id: GONE_1 } };
  const built = cp.sendJob("chocolate", job, "b1");
  await until(() => order.includes("saveTemplate:build-b1"));
  cp.pruneTemplates("chocolate", [GONE_1]);
  await settle();
  release();
  const result = await built;
  if (!result.ok || result.output.kind !== "build-template") {
    throw new Error("the build failed");
  }
  await until(() => driver.templates.size === 0);
  expect(order).toEqual([
    "startBuild:build-b1",
    "saveTemplate:build-b1",
    `deleteTemplate:${result.output.template}`,
  ]);
});

test("a build deletes the build VMs that an earlier build left", async () => {
  let removeFails = true;
  const driver = buildDriver({
    before: (action, id) => {
      // The first build stops in saveTemplate, and its VM cannot be
      // deleted then, as after a host agent restart.
      if (action === "saveTemplate" && id === "build-b1") {
        throw new Error("the host agent stopped");
      }
      if (action === "remove" && id === "build-b1" && removeFails) {
        removeFails = false;
        throw new Error("cannot delete it now");
      }
    },
  });
  const { cp } = await setup({ driver });
  expect((await cp.sendJob("chocolate", build(COMMIT_A), "b1")).ok).toBe(false);
  expect(driver.husks.has("build-b1")).toBe(true);
  driver.husks.set("husk-9", {
    state: "running",
    template: "tpl-x",
    size: project.huskSize,
  });
  // The next build deletes the left build VM, and the husk stays.
  expect((await cp.sendJob("chocolate", build(COMMIT_B), "b2")).ok).toBe(true);
  expect(driver.husks.has("build-b1")).toBe(false);
  expect(driver.husks.has("husk-9")).toBe(true);
  expect(driver.calls.get("remove:build-b1")).toBe(2);
});

// Dummy values only. One has many lines, as a private key does.
const SETUP_SECRETS: [EnvEntry, EnvEntry] = [
  { name: "NPM_TOKEN", value: "npm-token-not-real-0123456789" },
  { name: "DEPLOY_KEY", value: "key-line-1-not-real\nkey-line-2-not-real" },
];

test("a build gives setup the project's secrets in a root 0600 file, never in arguments, and deletes the env files before the save", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-agent-build-"));
  tempDirs.push(dir);
  const storePath = join(dir, "jobs.json");
  const order: string[] = [];
  const driver = buildDriver({
    before: (action, id) => {
      order.push(`${action}:${id}`);
    },
  });
  const asked: string[] = [];
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: (request) => {
      asked.push(request.huskId);
      return {
        ok: true,
        entries: SETUP_SECRETS,
        portalUrl: null,
        threadId: null,
      };
    },
  });
  const log: string[] = [];
  const { wire } = await setup({
    driver,
    cp,
    store: new JobStore(storePath),
    log: (message) => log.push(message),
  });
  const result = await cp.sendJob("chocolate", build(COMMIT_A), "b1");
  expect(result.ok).toBe(true);
  // One env.request, with the build job's ID.
  expect(asked).toEqual(["b1"]);

  const execs = driver.execs.filter((e) => e.huskId === "build-b1");
  const write = execs.findIndex((e) => e.command[2]?.includes("umask 077"));
  const run = execs.findIndex((e) => e.command[2]?.includes(".agents/setup"));
  const remove = execs.findIndex((e) => e.command[0] === "rm");
  // The file gets the formatEnvFile() text on stdin, as root, and setup
  // reads it after the write; the env files go after setup.
  expect(execs[write]?.options).toMatchObject({
    user: "root",
    stdin: formatEnvFile(SETUP_SECRETS),
  });
  expect(execs[write]?.command.at(-1)).toBe(
    "/run/holographic-donkey/setup.env",
  );
  expect(execs[write]?.command[2]).toContain("umask 077");
  expect(execs[run]?.command.at(-1)).toBe("/run/holographic-donkey/setup.env");
  expect(execs[run]?.options.env).toEqual({ HOME: "/home/husk" });
  expect(execs[remove]?.command).toEqual([
    "rm",
    "-rf",
    "--",
    "/run/holographic-donkey/setup.env",
    HUSK_ENV_PATH,
  ]);
  expect(execs[remove]?.options.user).toBe("root");
  expect(write).toBeLessThan(run);
  expect(run).toBeLessThan(remove);
  // The delete is the last command before the save.
  expect(remove).toBe(execs.length - 1);
  expect(order).toEqual(["startBuild:build-b1", "saveTemplate:build-b1"]);

  // No value in a command, an exec env, the job store, the log, or a frame.
  const outside = JSON.stringify([
    driver.execs.map((e) => [e.command, e.options.env, e.options.cwd]),
    readFileSync(storePath, "utf8"),
    log,
    wire.state.framesFromHost.filter((f) => typeof f === "string"),
  ]);
  for (const { value } of SETUP_SECRETS) {
    for (const part of [value, ...value.split("\n")]) {
      expect(outside.includes(part)).toBe(false);
    }
  }
  expect(wire.invalid).toEqual([]);
});

test("setup output that prints a secret reaches the log and the job result only masked", async () => {
  const [token, key] = SETUP_SECRETS;
  // The token ends 20 characters into the last 2000, so a cut after the
  // mask would leave its end. The key is printed one line at a time.
  const stdout = `token is ${token.value}${"o".repeat(1980)}\n`;
  const stderr = `line 2: ${key.value.split("\n")[1]}\nfull: ${key.value}\n`;
  const log: string[] = [];
  const driver = buildDriver({ setup: { exitCode: 3, stdout, stderr } });
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: () => ({
      ok: true,
      entries: SETUP_SECRETS,
      portalUrl: null,
      threadId: null,
    }),
  });
  const { cp: control } = await setup({
    driver,
    cp,
    log: (message) => log.push(message),
  });
  const result = await control.sendJob("chocolate", build(COMMIT_A), "b1");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.message).toBe(
    ".agents/setup failed with exit code 3: line 2: [secret DEPLOY_KEY]\nfull: [secret DEPLOY_KEY]",
  );
  const text = log.join("\n");
  expect(text).toContain("[secret NPM_TOKEN]");
  for (const part of [token.value.slice(-12), ...key.value.split("\n")]) {
    expect(text.includes(part)).toBe(false);
    expect(result.error.message.includes(part)).toBe(false);
  }
  expect(driver.templates.size).toBe(0);
  expect(driver.calls.get("remove:build-b1")).toBe(1);
});

test("a value with \\r\\n line ends reaches the log and the job result only masked", async () => {
  const value = "crlf-line-1-not-real\r\ncrlf-line-2-not-real";
  // Setup prints each line without its `\r`.
  const stdout = "first: crlf-line-1-not-real\n";
  const stderr = "second: crlf-line-2-not-real\n";
  const log: string[] = [];
  const driver = buildDriver({ setup: { exitCode: 1, stdout, stderr } });
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: () => ({
      ok: true,
      entries: [{ name: "CRLF_KEY", value }],
      portalUrl: null,
      threadId: null,
    }),
  });
  await setup({ driver, cp, log: (message) => log.push(message) });
  const result = await cp.sendJob("chocolate", build(COMMIT_A), "b1");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  const text = log.join("\n");
  expect(text).toContain("first: [secret CRLF_KEY]");
  expect(result.error.message).toContain("second: [secret CRLF_KEY]");
  for (const part of ["crlf-line-1-not-real", "crlf-line-2-not-real"]) {
    expect(text.includes(part)).toBe(false);
    expect(result.error.message.includes(part)).toBe(false);
  }
});

test("a build whose env.request fails fails, names the step, and runs no setup", async () => {
  const driver = buildDriver();
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: () => ({
      ok: false,
      error: { code: "husk-not-found", message: "no running build b1" },
    }),
  });
  await setup({ driver, cp });
  expect(await cp.sendJob("chocolate", build(COMMIT_A), "b1")).toEqual({
    ok: false,
    error: {
      code: "internal",
      message:
        "getting the project's secrets for .agents/setup failed: cannot get the husk's secrets: no running build b1",
    },
  });
  expect(
    driver.execs.some((e) => e.command[2]?.includes(".agents/setup")),
  ).toBe(false);
  expect(driver.templates.size).toBe(0);
  expect(driver.calls.get("remove:build-b1")).toBe(1);
});

test("a build whose env.request is refused as unavailable runs no setup and deletes the build VM", async () => {
  const driver = buildDriver();
  const reason =
    "The project secrets are over 1 MiB, so .agents/setup did not run.";
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: () => ({
      ok: false,
      error: { code: "unavailable", message: reason },
    }),
  });
  await setup({ driver, cp });
  expect(await cp.sendJob("chocolate", build(COMMIT_A), "b1")).toEqual({
    ok: false,
    error: {
      code: "internal",
      message: `getting the project's secrets for .agents/setup failed: cannot get the husk's secrets: ${reason}`,
    },
  });
  expect(
    driver.execs.some(
      (e) =>
        e.command.includes(SETUP_ENV_PATH) ||
        e.command[2]?.includes(".agents/setup"),
    ),
  ).toBe(false);
  expect(driver.templates.size).toBe(0);
  expect(driver.calls.get("remove:build-b1")).toBe(1);
});

test("a failed spawn reports the husk as failed with a reason", async () => {
  const driver = new FakeDriver({
    exec: (_husk, command) =>
      command.includes(REPO_DIR)
        ? { exitCode: 128, stdout: "", stderr: "repository not found" }
        : { exitCode: 0, stdout: "", stderr: "" },
  });
  const { cp, wire } = await setup({ driver });
  const result = await cp.sendJob("chocolate", spawn);
  expect(result.ok).toBe(false);
  const failed = cp.stateReports.at(-1);
  expect(failed?.state).toBe("failed");
  expect(failed?.reason).toContain("repository not found");
  expect(wire.invalid).toEqual([]);
});

test("a spawn whose VM does not answer in the boot time limit removes the VM, so it cannot boot later and run with no husk (#1029)", async () => {
  // As the Incus driver does: the copy and `incus start` made the VM, then
  // the wait for the guest agent timed out.
  const driver: FakeDriver = new FakeDriver({
    before: (action, huskId) => {
      if (action !== "spawn") return;
      driver.husks.set(huskId, {
        state: "running",
        template: "template-project-1",
        size: project.huskSize,
      });
      throw new JobFailure(
        "timeout",
        `VM ${huskId} did not answer incus exec within 600000 ms`,
      );
    },
  });
  const { cp, agent, wire } = await setup({ driver });
  const result = await cp.sendJob("chocolate", spawn);
  expect(result).toMatchObject({ ok: false, error: { code: "timeout" } });
  expect(driver.husks.has("husk-1")).toBe(false);
  expect(driver.calls.get("remove:husk-1")).toBe(1);
  // The husk stays failed with its reason; the control plane keeps it.
  expect(agent.huskState("husk-1")).toBe("failed");
  expect(cp.stateReports.at(-1)).toMatchObject({
    huskId: "husk-1",
    state: "failed",
  });
  expect(cp.stateReports.at(-1)?.reason).toContain("did not answer");
  expect(wire.invalid).toEqual([]);
});

test("a spawn whose VM removal fails after a failed spawn logs it and still fails the husk (#1029)", async () => {
  const logs: string[] = [];
  const driver = new FakeDriver({
    before: (action) => {
      if (action === "spawn") throw new Error("the copy broke");
      if (action === "remove") throw new Error("incus delete broke");
    },
  });
  const { cp, wire } = await setup({ driver, log: (m) => logs.push(m) });
  const result = await cp.sendJob("chocolate", spawn);
  expect(result.ok).toBe(false);
  expect(cp.stateReports.at(-1)?.state).toBe("failed");
  expect(logs).toContain(
    "could not remove the VM of husk husk-1 after its spawn failed: incus delete broke",
  );
  expect(wire.invalid).toEqual([]);
});

test("a base branch that looks like a git option fails the spawn before any clone", async () => {
  const driver = new FakeDriver();
  const { cp, wire } = await setup({ driver });
  const result = await cp.sendJob("chocolate", {
    ...spawn,
    project: { ...project, baseBranch: "--upload-pack=x" },
  });
  expect(result.ok).toBe(false);
  expect(cp.stateReports.at(-1)?.state).toBe("failed");
  expect(driver.execs.some((e) => e.command.includes(project.repo))).toBe(
    false,
  );
  expect(wire.invalid).toEqual([]);
});

test("the clone script puts -- before the repo and ref in git clone and git fetch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clone-"));
  tempDirs.push(dir);
  // A stub git that logs its arguments, one call per line.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "git.log");
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> '${log}'\n`);
  chmodSync(join(bin, "git"), 0o755);
  const repoDir = join(dir, "repo");
  // Run the clone script on this machine, in a scratch directory.
  const driver = new FakeDriver({
    exec: async (_husk, command, options) => {
      const argv = command.map((arg) => (arg === REPO_DIR ? repoDir : arg));
      const child = Bun.spawn(argv, {
        stdin: Buffer.from(options.stdin ?? ""),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
  });
  const target = { repo: project.repo, baseBranch: "main" };

  await cloneRepo(driver, "husk-1", target, "ghs_x");
  expect(readFileSync(log, "utf8").trim()).toBe(
    `clone --quiet --branch=main -- https://github.com/${project.repo}.git ${repoDir}`,
  );

  // A template already has a clone, so the script fetches instead.
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  writeFileSync(log, "");
  await cloneRepo(driver, "husk-1", target, "ghs_x");
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
    "fetch --quiet -- origin main",
    "checkout --quiet --force -B main FETCH_HEAD --",
  ]);
});

test("spawn and wake write the husk's secrets to its env file, and no value leaks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "env-"));
  tempDirs.push(dir);
  const envPath = join(dir, ".env");
  // Values a shell or systemd could misread, and one that the file format escapes.
  const first = [
    { name: "PROBE_TOKEN", value: 'secret-not-real-1 $HOME `id` \\ "q"' },
    { name: "PROBE_KEY", value: "line1\nline2 'single'" },
    // The control plane never sends a reserved name; the host agent skips it too.
    { name: "ANTHROPIC_BASE_URL", value: "http://secret-not-real-proxy" },
  ];
  let entries = first;
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: (request): EnvAnswer =>
      request.huskId === "husk-1"
        ? { ok: true, entries, portalUrl: null, threadId: null }
        : { ok: false, error: { code: "husk-not-found", message: "no husk" } },
  });
  // Run the env file script on this machine, with the env file in a scratch
  // directory; the other commands only succeed.
  const order: string[] = [];
  const driver = new FakeDriver({
    exec: async (_husk, command, options) => {
      if (!command.includes(HUSK_ENV_PATH)) {
        if (command.includes(project.repo)) order.push("clone");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      order.push("env");
      const child = Bun.spawn(
        command.map((arg) => (arg === HUSK_ENV_PATH ? envPath : arg)),
        {
          stdin: Buffer.from(options.stdin ?? ""),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
    open: (huskId, command) => {
      if (command.includes(HUSK_FILES.relayBridge)) order.push("relay");
      return new FakeProcess(huskId, command);
    },
  });
  const storePath = join(dir, "jobs.json");
  const log: string[] = [];
  const { wire } = await setup({
    driver,
    cp,
    store: new JobStore(storePath),
    log: (message) => log.push(message),
  });

  expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
  // After the clone and before the relay starts.
  expect(order).toEqual(["clone", "env", "relay"]);
  const write = driver.execs.find((e) => e.command.includes(HUSK_ENV_PATH));
  expect(write?.options.user).toBe("husk");
  // The values reach the husk on stdin only.
  expect(JSON.stringify(write?.command)).not.toContain("secret-not-real");
  const expected = formatEnvFile(first.slice(0, 2));
  expect(readFileSync(envPath, "utf8")).toBe(expected);
  expect(statSync(envPath).mode & 0o777).toBe(0o600);
  // The temporary file was renamed, so only the env file and the store are left.
  expect(
    Bun.spawnSync(["ls", "-A", dir]).stdout.toString().trim().split("\n"),
  ).toEqual([".env", "jobs.json"]);
  // bash reads each value back exactly.
  const read = Bun.spawnSync(
    [
      "bash",
      "-c",
      'set -a; . "$1"; set +a; printf "%s\\0" "$PROBE_TOKEN" "$PROBE_KEY"',
      "bash",
      envPath,
    ],
    { env: {} },
  );
  expect(read.stdout.toString().split("\0").slice(0, 2)).toEqual(
    first.slice(0, 2).map((e) => e.value),
  );

  // A removed secret leaves the husk at the next wake.
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  entries = [{ name: "PROBE_TOKEN", value: "secret-not-real-2" }];
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(readFileSync(envPath, "utf8")).toBe(
    `${ENV_FILE_HEADER}\nPROBE_TOKEN="secret-not-real-2"\n`,
  );
  // With no entries, the file has only its header.
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  entries = [];
  await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" });
  expect(readFileSync(envPath, "utf8")).toBe(`${ENV_FILE_HEADER}\n`);

  // No value is in a job result, a frame from the host other than through
  // the husk, the job store file, or the log.
  await settle();
  const sent = [
    JSON.stringify(cp.results),
    JSON.stringify(cp.stateReports),
    ...wire.state.framesFromHost.map(String),
    readFileSync(storePath, "utf8"),
    ...log,
  ].join("\n");
  expect(sent).not.toContain("secret-not-real");
  expect(log.join("\n")).toContain("ANTHROPIC_BASE_URL");
  expect(wire.invalid).toEqual([]);
});

test("spawn and wake write the portal URL and thread ID files as root before hd-services ensure, and remove them when null", async () => {
  const threadId = "0f6e2b1c-1111-4222-8333-444455556666";
  let answer: EnvAnswer = {
    ok: true,
    entries: [],
    portalUrl: `https://${threadId}-p{port}.local/`,
    threadId,
  };
  const cp = new FakeControlPlane({ tokens: projectTokens, env: () => answer });
  // The backup of a stop finds no repo.
  const driver = new FakeDriver({
    exec: (_husk, command) => ({
      exitCode: 0,
      stdout: command.includes("--input-type=module") ? '{"repo":false}\n' : "",
      stderr: "",
    }),
  });
  const { wire } = await setup({ driver, cp });
  /** What the job ran, in order: the file writes and hd-services ensure. */
  const steps = () => {
    const out = driver.execs.flatMap(({ command, options }) => {
      if (command.includes("--boot")) return ["ensure"];
      const path = [PORTAL_URL_PATH, THREAD_ID_PATH].find((p) =>
        command.includes(p),
      );
      if (!path) return [];
      expect(options.user).toBe("root");
      return [`${command.at(-1)} ${path} ${JSON.stringify(options.stdin)}`];
    });
    driver.execs.length = 0;
    return out;
  };
  const written = [
    `write ${PORTAL_URL_PATH} "https://${threadId}-p{port}.local/\\n"`,
    `write ${THREAD_ID_PATH} "${threadId}\\n"`,
  ];

  expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
  expect(steps()).toEqual([...written, "ensure"]);

  // A wake of a stopped husk writes them again before ensure.
  expect(
    (await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" })).ok,
  ).toBe(true);
  steps();
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(steps()).toEqual([...written, "ensure"]);

  // A wake from paused runs no ensure, but writes the files. A null field
  // removes its file, so an old value does not stay.
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  answer = { ok: true, entries: [], portalUrl: null, threadId: null };
  steps();
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(steps()).toEqual([
    `remove ${PORTAL_URL_PATH} ""`,
    `remove ${THREAD_ID_PATH} ""`,
  ]);
  expect(wire.invalid).toEqual([]);
});

test("a failed write of the portal URL file fails the spawn, and a bad pattern fails it before any write", async () => {
  // The write of the pattern file fails.
  const driver = new FakeDriver({
    exec: (_husk, command) =>
      command.includes(PORTAL_URL_PATH)
        ? { exitCode: 1, stdout: "", stderr: "read-only file system" }
        : { exitCode: 0, stdout: "", stderr: "" },
  });
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: () => ({
      ok: true,
      entries: [],
      portalUrl: "https://t-p{port}.local/",
      threadId: null,
    }),
  });
  await setup({ driver, cp });
  const result = await cp.sendJob("chocolate", spawn);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.message).toContain(
    `writing ${PORTAL_URL_PATH} failed: read-only file system`,
  );
  expect(driver.execs.some((e) => e.command.includes("--boot"))).toBe(false);
  for (const agent of agents.splice(0)) agent.stop();

  // A pattern that is not valid (a port in the host) fails the spawn, and
  // the husk gets no file. The frame check refuses it before the host
  // agent's own check, so the request gets no answer.
  const bad = new FakeControlPlane({
    tokens: projectTokens,
    env: () => ({
      ok: true,
      entries: [],
      portalUrl: "https://t-p{port}.local:8443/",
      threadId: null,
    }),
  });
  const { driver: badDriver } = await setup({ cp: bad, tokenTimeoutMs: 200 });
  const refused = await bad.sendJob("chocolate", spawn);
  expect(refused.ok).toBe(false);
  expect(
    badDriver.execs.some(
      (e) =>
        e.command.includes(PORTAL_URL_PATH) ||
        e.command.includes(HUSK_ENV_PATH) ||
        e.command.includes("--boot"),
    ),
  ).toBe(false);
  await settle();
  expect(bad.stateReports.at(-1)?.state).toBe("failed");
});

test("a wake whose env.request fails leaves the husk paused, with a reason and no value", async () => {
  let answer: EnvAnswer = {
    ok: true,
    entries: [{ name: "PROBE_TOKEN", value: "secret-not-real" }],
    portalUrl: null,
    threadId: null,
  };
  const cp = new FakeControlPlane({ tokens: projectTokens, env: () => answer });
  const { driver, wire } = await setup({ cp });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  await settle();
  const reports = cp.stateReports.length;

  answer = {
    ok: false,
    error: { code: "unavailable", message: "the database is down" },
  };
  const result = await cp.sendJob("chocolate", {
    kind: "wake",
    huskId: "husk-1",
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.message).toContain("the database is down");
  expect(result.error.message).not.toContain("secret-not-real");
  // The VM never started, and its state did not change.
  expect(driver.calls.get("wake:husk-1")).toBeUndefined();
  expect(driver.husks.get("husk-1")?.state).toBe("paused");
  await settle();
  expect(cp.stateReports.length).toBe(reports);

  // A later wake with an answer works.
  answer = { ok: true, entries: [], portalUrl: null, threadId: null };
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(wire.invalid).toEqual([]);
});

test("a wake whose env file write fails removes the old file, or pauses or stops the VM", async () => {
  // What fails after the write fails, and what the host agent then does.
  const cases: { fail: string[]; state: HuskState; reason: string }[] = [
    { fail: [], state: "running", reason: "removed the old" },
    { fail: ["rm"], state: "paused", reason: "so paused the VM" },
    { fail: ["rm", "pause"], state: "stopped", reason: "so stopped the VM" },
    {
      fail: ["rm", "pause", "stop"],
      state: "running",
      reason: "can run with the old file",
    },
  ];
  for (const { fail, state, reason } of cases) {
    let failWrite = false;
    const driver = new FakeDriver({
      exec: (_husk, command) => {
        if (failWrite && command.includes(HUSK_ENV_PATH)) {
          if (command[0] !== "rm" || fail.includes("rm")) {
            return { exitCode: 1, stdout: "", stderr: "disk full" };
          }
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      before: (action) => {
        if (failWrite && fail.includes(action))
          throw new Error(`${action} broke`);
      },
    });
    const cp = new FakeControlPlane({
      tokens: projectTokens,
      env: () => ({
        ok: true,
        entries: [{ name: "PROBE_TOKEN", value: "secret-not-real" }],
        portalUrl: null,
        threadId: null,
      }),
    });
    const { wire } = await setup({ driver, cp });
    await cp.sendJob("chocolate", spawn);
    await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
    failWrite = true;
    const result = await cp.sendJob("chocolate", {
      kind: "wake",
      huskId: "husk-1",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain(HUSK_ENV_PATH);
    expect(result.error.message).not.toContain("secret-not-real");
    // The state reason says what happened to the old file and the VM.
    await settle();
    const report = cp.stateReports.at(-1);
    expect(report?.state).toBe("failed");
    expect(report?.reason).toContain(reason);
    // The old file is removed as root, after the failed write.
    const remove = driver.execs.find((e) => e.command[0] === "rm");
    expect(remove?.command).toEqual(["rm", "-f", "--", HUSK_ENV_PATH]);
    expect(remove?.options.user).toBe("root");
    expect(driver.husks.get("husk-1")?.state).toBe(state);
    // Only the pause job reclaims; the fallback pause stays fast.
    expect(driver.calls.get("reclaim:husk-1")).toBe(1);
    expect(wire.invalid).toEqual([]);
    for (const agent of agents.splice(0)) agent.stop();
  }
});

test("a pause job reclaims the guest's memory first, and pauses also if the reclaim fails", async () => {
  for (const fails of [false, true]) {
    const actions: string[] = [];
    const driver = new FakeDriver({
      before: (action) => {
        actions.push(action);
        if (fails && action === "reclaim") throw new Error("drop timed out");
      },
    });
    const cp = new FakeControlPlane({ tokens: projectTokens });
    const log: string[] = [];
    await setup({ driver, cp, log: (message) => log.push(message) });
    await cp.sendJob("chocolate", spawn);
    const result = await cp.sendJob("chocolate", {
      kind: "pause",
      huskId: "husk-1",
    });
    expect(result).toEqual({
      ok: true,
      output: { kind: "pause", huskId: "husk-1" },
    });
    expect(actions.slice(-2)).toEqual(["reclaim", "pause"]);
    expect(driver.husks.get("husk-1")?.state).toBe("paused");
    const warned = log.filter((m) => m.includes("could not reclaim"));
    expect(warned.length).toBe(fails ? 1 : 0);
    if (fails) expect(warned[0]).toContain("drop timed out");
    for (const agent of agents.splice(0)) agent.stop();
  }
});

test("the env file write and remove have a timeout, and a timed-out write fails the wake", async () => {
  let hang = false;
  const driver = new FakeDriver({
    exec: (_husk, command, options) => {
      // The fake driver plays the Incus driver's timeout.
      if (hang && command[0] === "bash" && command.includes(HUSK_ENV_PATH)) {
        throw new JobFailure(
          "timeout",
          `bash ran longer than ${options.timeoutMs} ms`,
        );
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  hang = true;
  const result = await cp.sendJob("chocolate", {
    kind: "wake",
    huskId: "husk-1",
  });
  expect(result.ok ? undefined : result.error.code).toBe("timeout");
  const envExecs = driver.execs.filter((e) =>
    e.command.includes(HUSK_ENV_PATH),
  );
  expect(envExecs.map((e) => e.command[0])).toEqual(["bash", "bash", "rm"]);
  for (const e of envExecs) expect(e.options.timeoutMs).toBe(30_000);
  // The lock is free: the next job for the husk runs.
  expect(
    (await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(wire.invalid).toEqual([]);
});

test("a wake of a husk that already runs writes the env file again without a new start", async () => {
  // A host agent that restarted during a wake finds the VM running.
  let answer: EnvAnswer = {
    ok: true,
    entries: [{ name: "PROBE_TOKEN", value: "secret-not-real" }],
    portalUrl: null,
    threadId: null,
  };
  const driver = new FakeDriver();
  driver.husks.set("husk-1", {
    state: "running",
    template: spawn.template,
    size: project.huskSize,
  });
  const cp = new FakeControlPlane({ tokens: projectTokens, env: () => answer });
  const { wire } = await setup({ driver, cp });
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(driver.calls.get("wake:husk-1")).toBeUndefined();
  const write = driver.execs.find((e) => e.command.includes(HUSK_ENV_PATH));
  expect(write?.options.stdin).toContain("PROBE_TOKEN");

  // If the env.request fails, the running VM loses its old file.
  answer = {
    ok: false,
    error: { code: "unavailable", message: "the database is down" },
  };
  const failed = await cp.sendJob("chocolate", {
    kind: "wake",
    huskId: "husk-1",
  });
  expect(failed.ok).toBe(false);
  expect(driver.execs.at(-1)?.command).toEqual([
    "rm",
    "-f",
    "--",
    HUSK_ENV_PATH,
  ]);
  await settle();
  expect(cp.stateReports.at(-1)?.state).toBe("failed");
  expect(wire.invalid).toEqual([]);
});

test("a spawn whose env.request fails fails the husk", async () => {
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: () => ({
      ok: false,
      error: { code: "husk-not-found", message: "no such husk" },
    }),
  });
  const { driver, wire } = await setup({ cp });
  const result = await cp.sendJob("chocolate", spawn);
  expect(result.ok).toBe(false);
  expect(cp.stateReports.at(-1)?.state).toBe("failed");
  expect(cp.stateReports.at(-1)?.reason).toContain("no such husk");
  // No env file and no relay.
  expect(driver.execs.some((e) => e.command.includes(HUSK_ENV_PATH))).toBe(
    false,
  );
  expect(driver.processes).toEqual([]);
  expect(wire.invalid).toEqual([]);
});

test("a retried job ID runs once, and a dropped connection mid-job loses nothing", async () => {
  let release!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const driver = new FakeDriver({
    before: (action) => (action === "spawn" ? slow : undefined),
  });
  const { agent, cp, wire } = await setup({ driver });

  const result = cp.sendJob("chocolate", spawn, "job-spawn");
  await settle();
  cp.sendJob("chocolate", spawn, "job-spawn");
  await settle();
  // The connection drops while the spawn runs.
  wire.drop();
  await settle();
  expect(cp.isConnected("chocolate")).toBe(false);
  release();
  await settle();
  expect(cp.results).toEqual([]);

  // On reconnect the control plane resends the job; the host agent sends the
  // result it kept instead of running the job again.
  const wire2 = link(cp);
  expect((await agent.connect(wire2.hostEnd)).type).toBe("register.accepted");
  expect(await result).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  await settle();
  expect(driver.calls.get("spawn:husk-1")).toBe(1);

  // Once acked, a retry still gets the stored result and runs nothing.
  const again = await cp.sendJob("chocolate", spawn, "job-spawn");
  expect(again.ok).toBe(true);
  expect(driver.calls.get("spawn:husk-1")).toBe(1);
  expect([...wire.invalid, ...wire2.invalid]).toEqual([]);
});

test("unacked results are resent after a reconnect and after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-agent-"));
  tempDirs.push(dir);
  const path = join(dir, "jobs.json");
  const { agent, cp, wire } = await setup({ store: new JobStore(path) });
  wire.state.dropAcks = true;
  await cp.sendJob("chocolate", spawn, "job-unacked");
  await settle();

  // The same process reconnects and resends the result.
  wire.drop();
  await settle();
  const cp2 = new FakeControlPlane({ tokens: projectTokens });
  const wire2 = link(cp2);
  wire2.state.dropAcks = true;
  await agent.connect(wire2.hostEnd);
  await settle();
  expect(cp2.results.map((r) => r.jobId)).toEqual(["job-unacked"]);
  agent.stop();

  // A new host agent process reads the store from disk and resends it too.
  const restarted = await setup({ store: new JobStore(path) });
  expect(restarted.cp.results.map((r) => r.jobId)).toEqual(["job-unacked"]);
  expect([
    ...wire.invalid,
    ...wire2.invalid,
    ...restarted.wire.invalid,
  ]).toEqual([]);
});

test("a job running when the host agent stopped fails instead of running twice", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-agent-"));
  tempDirs.push(dir);
  const path = join(dir, "jobs.json");
  new JobStore(path).start("job-1");
  const store = new JobStore(path);
  expect(store.result("job-1")?.ok).toBe(false);
  expect(store.unacked().map(([jobId]) => jobId)).toEqual(["job-1"]);
});

test("acked job IDs are kept for the retention window, then forgotten", () => {
  const day = 24 * 60 * 60 * 1000;
  let now = 0;
  const store = new JobStore(undefined, () => now);
  const done = (jobId: string) => {
    store.start(jobId);
    store.finish(jobId, { ok: true, output: { kind: "pause", huskId: "h" } });
    store.ack(jobId);
  };
  done("job-1");
  now = day;
  done("job-2");
  expect(store.has("job-1")).toBe(true);
  now = day + 1;
  done("job-3");
  expect(store.has("job-1")).toBe(false);
  expect(store.has("job-2")).toBe(true);
});

/** A driver whose agent runner connections are FakeProcesses the test drives. */
function runnerDriver() {
  const runners: FakeProcess[] = [];
  const driver = new FakeDriver({
    open: (huskId, command) => {
      const process = new FakeProcess(huskId, command);
      if (command.includes(HUSK_FILES.connect)) runners.push(process);
      return process;
    },
  });
  return { driver, runners };
}

test("two agent-events channels on one connection keep their data apart", async () => {
  const { driver, runners } = runnerDriver();
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { ...spawn, huskId: "husk-2" });

  const one = cp.openStream("chocolate", {
    kind: "agent-events",
    huskId: "husk-1",
  });
  const two = cp.openStream("chocolate", {
    kind: "agent-events",
    huskId: "husk-2",
  });
  const got = { one: "", two: "" };
  const text = new TextDecoder();
  one.onData = (data) => {
    got.one += text.decode(data);
  };
  two.onData = (data) => {
    got.two += text.decode(data);
  };
  await settle();
  const [r1, r2] = runners;
  expect([r1?.huskId, r2?.huskId]).toEqual(["husk-1", "husk-2"]);
  // The runner socket belongs to hd-runner, so the host agent connects as root.
  expect(driver.processUsers.at(-1)).toBe("root");

  one.write(new TextEncoder().encode("to one\n"));
  two.write(new TextEncoder().encode("to two\n"));
  for (let i = 0; i < 3; i++) {
    r1?.emit(`from one ${i}\n`);
    r2?.emit(`from two ${i}\n`);
  }
  await settle();
  expect(got.one).toBe("from one 0\nfrom one 1\nfrom one 2\n");
  expect(got.two).toBe("from two 0\nfrom two 1\nfrom two 2\n");
  const written = (p?: FakeProcess) =>
    p?.written.map((b) => text.decode(b)).join("");
  expect(written(r1)).toBe("to one\n");
  expect(written(r2)).toBe("to two\n");

  // Closing a channel ends its runner connection only.
  one.close();
  await settle();
  expect(r1?.killed).toBe(true);
  expect(r2?.killed).toBe(false);
  // A runner that exits closes its channel.
  let closed: string | undefined;
  two.onClose = (reason) => {
    closed = reason;
  };
  r2?.end();
  await settle();
  expect(closed).toBe("The agent runner closed the connection.");
  expect(wire.invalid).toEqual([]);
});

test.each([
  ["pause", ["reclaim", "pause"], HUSK_PAUSED_REASON],
  ["stop", ["stop"], HUSK_STOPPED_REASON],
  ["delete", ["remove"], HUSK_DELETED_CHANNEL_REASON],
] as const)(
  "%s closes the husk's channels of each kind before the driver acts, and leaves other husks' channels open",
  async (kind, driverActions, reason) => {
    const closes = new Map<string, string | undefined>();
    let armed = false;
    let killedAtFirstAction: boolean[] | undefined;
    // The first driver call for husk-1 after the channels open, such as the
    // reclaim of a pause or the backup's exec in a stop, sees which channel
    // processes were killed by then. A close kills its process at once.
    const firstAction = (huskId: string) => {
      if (!armed || huskId !== "husk-1" || killedAtFirstAction) return;
      killedAtFirstAction = processes("husk-1").map((p) => p.killed);
      if (kind === "stop") {
        // The husk runs during the backup, so the control plane can open a
        // channel then. The stop must refuse it too.
        watch(
          "backup",
          cp.openStream("chocolate", { kind: "portal", huskId, port: 4000 }),
        );
      }
    };
    const driver = new FakeDriver({
      before: (action, huskId) => {
        firstAction(huskId);
        // The state is still running during the reclaim and while the
        // driver acts, so the control plane can open a channel then. The
        // job must refuse it.
        if (
          armed &&
          huskId === "husk-1" &&
          (driverActions as readonly string[]).includes(action)
        ) {
          watch(
            action,
            cp.openStream("chocolate", { kind: "agent-events", huskId }),
          );
        }
      },
      exec: (huskId) => {
        firstAction(huskId);
        // The backup's answer for a husk with no repo.
        const stdout = armed ? '{"repo":false}\n' : "";
        return { exitCode: 0, stdout, stderr: "" };
      },
    });
    // The connect.mjs processes and the terminal PTYs of a husk.
    const processes = (huskId: string) =>
      [
        ...driver.processes.filter(
          (p): p is FakeProcess =>
            p instanceof FakeProcess && p.command.includes(HUSK_FILES.connect),
        ),
        ...driver.terminals,
      ].filter((p) => p.huskId === huskId);
    const { cp, wire } = await setup({ driver });
    const watch = (
      name: string,
      channel: ReturnType<FakeControlPlane["openStream"]>,
    ) => {
      channel.onClose = (why) => closes.set(name, why);
    };
    await cp.sendJob("chocolate", spawn);
    await cp.sendJob("chocolate", { ...spawn, huskId: "husk-2" });
    watch(
      "portal",
      cp.openStream("chocolate", {
        kind: "portal",
        huskId: "husk-1",
        port: 3000,
      }),
    );
    watch(
      "events",
      cp.openStream("chocolate", { kind: "agent-events", huskId: "husk-1" }),
    );
    watch("terminal", openTerminal(cp).channel);
    watch(
      "other",
      cp.openStream("chocolate", {
        kind: "portal",
        huskId: "husk-2",
        port: 3000,
      }),
    );
    watch("other terminal", openTerminal(cp, "husk-2").channel);
    await settle();
    expect(processes("husk-1")).toHaveLength(3);
    expect(processes("husk-2")).toHaveLength(2);
    armed = true;

    const result = await cp.sendJob("chocolate", { kind, huskId: "husk-1" });
    await settle();
    if (!result.ok) throw new Error(result.error.message);
    for (const action of driverActions) {
      expect(driver.calls.get(`${action}:husk-1`)).toBe(1);
    }
    expect(killedAtFirstAction).toEqual([true, true, true]);
    expect(Object.fromEntries(closes)).toEqual({
      portal: reason,
      events: reason,
      terminal: reason,
      ...Object.fromEntries(driverActions.map((action) => [action, reason])),
      ...(kind === "stop" ? { backup: reason } : {}),
    });
    expect(processes("husk-1").every((p) => p.killed)).toBe(true);
    expect(processes("husk-2").map((p) => p.killed)).toEqual([false, false]);
    expect(wire.invalid).toEqual([]);
  },
);

test("a wake of a running husk whose env file write fails closes the husk's channels before it drops the old file, and leaves other husks' channels open", async () => {
  let failWrite = false;
  let killedAtRemove: boolean[] | undefined;
  const processes = (huskId: string) =>
    [
      ...driver.processes.filter(
        (p): p is FakeProcess =>
          p instanceof FakeProcess && p.command.includes(HUSK_FILES.connect),
      ),
      ...driver.terminals,
    ].filter((p) => p.huskId === huskId);
  const driver: FakeDriver = new FakeDriver({
    exec: (huskId, command) => {
      if (failWrite && command.includes(HUSK_ENV_PATH)) {
        if (command[0] === "rm") {
          // The channels are closed before the old file is dropped.
          killedAtRemove = processes(huskId).map((p) => p.killed);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "disk full" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { ...spawn, huskId: "husk-2" });
  const closes = new Map<string, string | undefined>();
  const watch = (
    name: string,
    channel: ReturnType<FakeControlPlane["openStream"]>,
  ) => {
    channel.onClose = (why) => closes.set(name, why);
  };
  watch(
    "portal",
    cp.openStream("chocolate", {
      kind: "portal",
      huskId: "husk-1",
      port: 3000,
    }),
  );
  watch(
    "events",
    cp.openStream("chocolate", { kind: "agent-events", huskId: "husk-1" }),
  );
  watch("terminal", openTerminal(cp).channel);
  const other = cp.openStream("chocolate", {
    kind: "portal",
    huskId: "husk-2",
    port: 3000,
  });
  watch("other", other);
  watch("other terminal", openTerminal(cp, "husk-2").channel);
  await settle();
  expect(processes("husk-1")).toHaveLength(3);
  expect(processes("husk-2")).toHaveLength(2);

  // husk-1 runs, as after a host agent restart during a wake.
  failWrite = true;
  const result = await cp.sendJob("chocolate", {
    kind: "wake",
    huskId: "husk-1",
  });
  await settle();
  expect(result.ok).toBe(false);
  expect(cp.stateReports.at(-1)?.state).toBe("failed");
  expect(killedAtRemove).toEqual([true, true, true]);
  expect(Object.fromEntries(closes)).toEqual({
    portal: HUSK_WAKE_FAILED_CHANNEL_REASON,
    events: HUSK_WAKE_FAILED_CHANNEL_REASON,
    terminal: HUSK_WAKE_FAILED_CHANNEL_REASON,
  });
  expect(processes("husk-1").every((p) => p.killed)).toBe(true);
  expect(processes("husk-2").map((p) => p.killed)).toEqual([false, false]);
  expect(other.closed).toBe(false);
  expect(wire.invalid).toEqual([]);
});

test("a husk has at most 64 open channels of all kinds, a close frees a slot, and other husks are not limited", async () => {
  const logs: string[] = [];
  const { cp, driver, wire } = await setup({
    log: (message) => logs.push(message),
  });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { ...spawn, huskId: "husk-2" });
  const closes = new Map<number, string | undefined>();
  const open = (huskId: string, i: number) => {
    const channel =
      i % 3 === 0
        ? openTerminal(cp, huskId).channel
        : i % 3 === 1
          ? cp.openStream("chocolate", { kind: "agent-events", huskId })
          : cp.openStream("chocolate", { kind: "portal", huskId, port: 3000 });
    channel.onClose = (reason) => closes.set(channel.channelId, reason);
    return channel;
  };
  const started = () => driver.processes.length + driver.terminals.length;

  const first = Array.from({ length: 64 }, (_, i) => open("husk-1", i));
  await settle();
  expect(closes.size).toBe(0);
  const startedAt64 = started();

  // The 65th open is refused, starts no process, and the others stay open.
  const extra = open("husk-1", 64);
  await settle();
  expect(Object.fromEntries(closes)).toEqual({
    [extra.channelId]: "The husk has too many open channels (limit 64).",
  });
  expect(started()).toBe(startedAt64);
  expect(first.every((channel) => !channel.closed)).toBe(true);
  expect(logs.filter((l) => l.includes("refused"))).toEqual([
    `warning: refused channel ${extra.channelId} of husk husk-1: 64 channels are open`,
  ]);

  // The limit is for each husk.
  const other = open("husk-2", 1);
  await settle();
  expect(other.closed).toBe(false);

  // A close frees its slot at once, and the next open over the limit fails.
  first[5]?.close();
  const again = open("husk-1", 2);
  const over = open("husk-1", 2);
  await settle();
  expect(again.closed).toBe(false);
  expect(closes.get(over.channelId)).toBe(
    "The husk has too many open channels (limit 64).",
  );

  // A process that ends in the husk frees its slot too.
  (driver.processes.at(-1) as FakeProcess).end();
  await settle();
  const afterEnd = open("husk-1", 1);
  await settle();
  expect(afterEnd.closed).toBe(false);
  expect(wire.invalid).toEqual([]);
});

test("a channel whose process does not start closes and frees its slot", async () => {
  let fail = false;
  const driver = new FakeDriver({
    open: (huskId, command) => {
      if (fail && command.includes(HUSK_FILES.connect)) {
        throw new Error("spawn EMFILE");
      }
      return new FakeProcess(huskId, command);
    },
  });
  const openTerminalOk = driver.openTerminal.bind(driver);
  driver.openTerminal = (...args) => {
    if (fail) throw new Error("spawn ENOENT");
    return openTerminalOk(...args);
  };
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", spawn);
  const open = (i: number) =>
    i % 3 === 0
      ? openTerminal(cp).channel
      : i % 3 === 1
        ? cp.openStream("chocolate", { kind: "agent-events", huskId: "husk-1" })
        : cp.openStream("chocolate", {
            kind: "portal",
            huskId: "husk-1",
            port: 3000,
          });

  // 64 failed starts each get stream.close from the host agent.
  fail = true;
  const failed = Array.from({ length: 64 }, (_, i) => {
    const channel = open(i);
    let reason: string | undefined;
    channel.onClose = (why) => {
      reason = why;
    };
    return { channel, reason: () => reason };
  });
  await settle();
  expect(new Set(failed.map((f) => f.reason()))).toEqual(
    new Set(["could not start a process in husk husk-1", TERMINAL_DOWN_REASON]),
  );

  // They hold no slot, so 64 new channels open.
  fail = false;
  const next = Array.from({ length: 64 }, (_, i) => open(i));
  await settle();
  expect(next.every((channel) => !channel.closed)).toBe(true);
  expect(wire.invalid).toEqual([]);
});

test.each(["agent-events", "portal"] as const)(
  "the host agent stops sending at the credit window (%s)",
  async (kind) => {
    const { driver, runners } = runnerDriver();
    const { cp, wire } = await setup({ driver });
    await cp.sendJob("chocolate", spawn);
    const channel =
      kind === "portal"
        ? cp.openStream("chocolate", { kind, huskId: "husk-1", port: 3000 })
        : cp.openStream("chocolate", { kind, huskId: "husk-1" });
    let received = 0;
    channel.onData = (data) => {
      received += data.length;
    };
    await settle();
    wire.state.holdCredit = true;

    const total = STREAM_INITIAL_WINDOW + 100_000;
    const chunk = new Uint8Array(50_000);
    for (let sent = 0; sent < total; sent += chunk.length) {
      runners[0]?.emit(chunk.subarray(0, Math.min(chunk.length, total - sent)));
    }
    await settle();
    const streamBytes = () =>
      wire.state.framesFromHost
        .filter((f): f is Uint8Array => f instanceof Uint8Array)
        .reduce((sum, f) => sum + decodeStreamFrame(f).payload.length, 0);
    expect(streamBytes()).toBe(STREAM_INITIAL_WINDOW);
    expect(received).toBe(STREAM_INITIAL_WINDOW);
    // It also stops reading from the runner, so the runner waits too.
    expect(runners[0]?.unread).toBeGreaterThan(0);

    wire.releaseCredit();
    await settle();
    expect(received).toBe(total);
    expect(runners[0]?.unread).toBe(0);
    expect(wire.invalid).toEqual([]);
  },
);

/**
 * A driver whose portal connections run the real husk/connect.mjs on this
 * machine, so a local server plays the server in the husk.
 */
function portalDriver() {
  return new FakeDriver({
    open: (huskId, command) => {
      const tcp = command.indexOf("--tcp");
      if (tcp < 0) return new FakeProcess(huskId, command);
      return spawnProcess([
        process.execPath,
        join(HUSK_DIR, "connect.mjs"),
        ...command.slice(tcp),
      ]);
    },
  });
}

/**
 * Opens a portal channel, writes `request` on it if there is one, and reads
 * until the channel closes.
 */
async function portalRequest(
  cp: FakeControlPlane,
  huskId: string,
  port: number,
  request?: string,
): Promise<{ response: string; reason?: string }> {
  const channel = cp.openStream("chocolate", { kind: "portal", huskId, port });
  let response = "";
  const text = new TextDecoder();
  channel.onData = (data) => {
    response += text.decode(data, { stream: true });
  };
  const closed = new Promise<string | undefined>((resolve) => {
    channel.onClose = resolve;
  });
  if (request !== undefined) channel.write(new TextEncoder().encode(request));
  const reason = await closed;
  return { response, reason };
}

/** A port on which nothing listens now. */
function freePort(): number {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const { port } = server;
  server.stop(true);
  if (port === undefined) throw new Error("no port");
  return port;
}

/** Starts a server on ::1 at a port where nothing listens on 127.0.0.1. */
function serveOnlyOnIpv6(fetch: (request: Request) => Response) {
  for (let tries = 0; tries < 10; tries++) {
    const server = Bun.serve({ hostname: "::1", port: 0, fetch });
    try {
      // Bun.serve throws if a listener has the port on 127.0.0.1.
      Bun.serve({
        hostname: "127.0.0.1",
        port: server.port,
        fetch: () => new Response(),
      }).stop(true);
      return server;
    } catch {
      server.stop(true);
    }
  }
  throw new Error("no ::1 port that is free on 127.0.0.1");
}

test("a portal channel carries HTTP to a server in the husk on 127.0.0.1, else on ::1, as husk", async () => {
  const answer = (family: string) => (request: Request) =>
    new Response(`${family} ${new URL(request.url).pathname}`);
  // Listeners on both addresses of one port: the channel goes to 127.0.0.1.
  const v4 = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer("v4") });
  const servers = [
    v4,
    Bun.serve({ hostname: "::1", port: v4.port, fetch: answer("v6") }),
    serveOnlyOnIpv6(answer("v6")),
  ];
  try {
    const driver = portalDriver();
    const { cp, wire } = await setup({ driver });
    await cp.sendJob("chocolate", spawn);
    for (const [port, family] of [
      [v4.port, "v4"],
      [servers[2]?.port, "v6"],
    ] as const) {
      if (port === undefined) throw new Error("no port");
      const opened = driver.processes.length;
      const { response, reason } = await portalRequest(
        cp,
        "husk-1",
        port,
        `GET /hello HTTP/1.1\r\nHost: portal.local\r\nConnection: close\r\n\r\n`,
      );
      expect(reason).toBe(
        `The server on port ${port} in husk husk-1 closed the connection.`,
      );
      expect(response).toStartWith("HTTP/1.1 200");
      expect(response).toEndWith(`\r\n\r\n${family} /hello`);
      // Code in the husk listens on the port, so the connection runs as husk.
      expect(driver.processUsers.slice(opened)).toEqual(["husk"]);
    }
    expect(wire.invalid).toEqual([]);
  } finally {
    for (const server of servers) server.stop(true);
  }
});

test("a portal channel to a port where nothing listens, or to a husk that is not running, closes with a reason", async () => {
  const driver = portalDriver();
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", spawn);
  const port = freePort();
  const nothing = await portalRequest(cp, "husk-1", port);
  expect(nothing).toEqual({
    response: "",
    reason: `Nothing listens on port ${port} in husk husk-1.`,
  });

  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  const opened = driver.processes.length;
  const paused = await portalRequest(cp, "husk-1", port);
  expect(paused.reason).toBe("husk husk-1 is not running");
  // The host agent starts no process for a husk that is not running.
  expect(driver.processes.length).toBe(opened);
  expect(wire.invalid).toEqual([]);
});

test("a reused channel ID is refused", async () => {
  const { cp, wire } = await setup();
  await cp.sendJob("chocolate", spawn);
  // Use ID 1 once on this connection.
  cp.openStream("chocolate", { kind: "agent-events", huskId: "husk-1" });
  await settle();

  // FakeControlPlane never reuses an ID, so send the opens by hand.
  const before = wire.state.framesFromHost.length;
  for (const open of [
    { kind: "agent-events" },
    { kind: "terminal", session: "main", cols: 80, rows: 24 },
  ]) {
    wire.hostEnd.onFrame?.(
      JSON.stringify({
        type: "stream.open",
        channelId: 1,
        huskId: "husk-1",
        ...open,
      }),
    );
  }
  await settle();
  const replies = wire.state.framesFromHost.slice(before).map(String);
  expect(
    replies.filter(
      (f) => f.includes('"stream.close"') && f.includes("already used"),
    ),
  ).toHaveLength(2);
  expect(wire.invalid).toEqual([]);
});

const TMUX_ATTACH = [
  "tmux",
  "-L",
  "hd-terminal",
  "-N",
  "new-session",
  "-A",
  "-s",
  "main",
  "-c",
  REPO_DIR,
];

function openTerminal(cp: FakeControlPlane, huskId = "husk-1") {
  const channel = cp.openStream("chocolate", {
    kind: "terminal",
    huskId,
    session: "main",
    cols: 100,
    rows: 30,
  });
  const got = { text: "", reason: undefined as string | undefined };
  const text = new TextDecoder();
  channel.onData = (data) => {
    got.text += text.decode(data);
  };
  channel.onClose = (reason) => {
    got.reason = reason;
  };
  return { channel, got };
}

test("a terminal channel attaches to the session as husk, echoes input, applies terminal.resize, and closes when tmux exits", async () => {
  const { cp, driver, wire } = await setup();
  await cp.sendJob("chocolate", spawn);
  const { channel, got } = openTerminal(cp);
  // Input sent before the PTY opens still reaches it.
  channel.write(new TextEncoder().encode("echo one\r"));
  await settle();

  // It checks the unit and the server as husk, then attaches without -N
  // ever starting a server.
  const check = driver.execs.at(-1);
  expect(check?.options.user).toBe("husk");
  expect(check?.command.join(" ")).toContain("hd-terminal.service");
  const [terminal] = driver.terminals;
  expect(driver.terminals).toHaveLength(1);
  expect(terminal?.command).toEqual(TMUX_ATTACH);
  expect(terminal?.sizes).toEqual([{ cols: 100, rows: 30 }]);

  channel.write(new TextEncoder().encode("echo two\r"));
  await settle();
  expect(got.text).toBe("echo one\recho two\r");

  cp.resizeTerminal("chocolate", channel, 140, 45);
  await settle();
  expect(terminal?.sizes.at(-1)).toEqual({ cols: 140, rows: 45 });

  terminal?.end(0);
  await settle();
  expect(got.reason).toBe("The terminal ended: tmux exited with code 0.");
  expect(channel.closed).toBe(true);
  // A resize for the closed channel changes nothing.
  cp.resizeTerminal("chocolate", channel, 60, 20);
  await settle();
  expect(terminal?.sizes).toHaveLength(2);
  expect(wire.invalid).toEqual([]);
});

test("a terminal open closes with a reason on a paused husk, a husk without the unit, and a tmux server that does not answer", async () => {
  let checkExit = 3;
  const driver = new FakeDriver({
    exec: (_huskId, command) => ({
      exitCode: command.join(" ").includes("hd-terminal.service")
        ? checkExit
        : 0,
      stdout: "",
      stderr: "",
    }),
  });
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", spawn);

  const noUnit = openTerminal(cp);
  await settle();
  expect(noUnit.got.reason).toBe(NO_TERMINAL_REASON);
  expect(noUnit.got.reason).toContain("Start a new thread");

  checkExit = 4;
  const down = openTerminal(cp);
  await settle();
  expect(down.got.reason).toBe(TERMINAL_DOWN_REASON);

  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  const paused = openTerminal(cp);
  await settle();
  expect(paused.got.reason).toBe("husk husk-1 is not running");
  expect(driver.terminals).toHaveLength(0);
  expect(wire.invalid).toEqual([]);
});

test("pause, stop, and delete close the husk's terminal channels with a reason before they change the husk", async () => {
  const killedBefore: Record<string, boolean[]> = {};
  const driver: FakeDriver = new FakeDriver({
    before: (action) => {
      killedBefore[action] = driver.terminals.map((t) => t.killed);
    },
  });
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { ...spawn, huskId: "husk-2" });
  const other = openTerminal(cp, "husk-2");

  const first = openTerminal(cp);
  const second = openTerminal(cp);
  await settle();
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  await settle();
  // Both PTYs of husk-1 had ended when the VM paused; husk-2's had not.
  expect(killedBefore.pause).toEqual([false, true, true]);
  expect(first.got.reason).toBe("The husk paused.");
  expect(second.got.reason).toBe("The husk paused.");
  expect(other.channel.closed).toBe(false);

  await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" });
  const stopped = openTerminal(cp);
  await settle();
  // The fake driver gives no backup, so the stop job fails after the close.
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  await settle();
  expect(stopped.got.reason).toBe("The husk stopped.");

  const deleted = openTerminal(cp);
  await settle();
  await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" });
  await settle();
  expect(killedBefore.remove?.at(-1)).toBe(true);
  expect(deleted.got.reason).toBe("The husk was deleted.");
  expect(other.channel.closed).toBe(false);
  expect(wire.invalid).toEqual([]);
});

test("a terminal open during a pause, stop, or delete job closes at once with the job's reason, also during the backup", async () => {
  let cp: FakeControlPlane | undefined;
  let watch = false;
  const opened: {
    at: string;
    got: ReturnType<typeof openTerminal>["got"];
  }[] = [];
  const openAt = (at: string, huskId: string) => {
    if (watch && cp) opened.push({ at, got: openTerminal(cp, huskId).got });
  };
  const driver = new FakeDriver({
    before: (action, huskId) => openAt(action, huskId),
    exec: (huskId, command) => {
      // Every exec of a stop job before the VM stops is part of the backup.
      if (!command.join(" ").includes("hd-terminal.service")) {
        openAt(`exec ${command[0]}`, huskId);
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  driver.husks.set("husk-2", {
    state: "stopped",
    template: spawn.template,
    size: project.huskSize,
    shrunk: true,
  });
  const host = await setup({ driver });
  cp = host.cp;
  await cp.sendJob("chocolate", spawn);
  watch = true;

  const reasons = async (job: Job) => {
    opened.length = 0;
    await cp?.sendJob("chocolate", job);
    await settle();
    return opened.map(({ at, got }) => [at, got.reason]);
  };
  const paused = await reasons({ kind: "pause", huskId: "husk-1" });
  expect(paused).toEqual([
    ["reclaim", "The husk paused."],
    ["pause", "The husk paused."],
  ]);
  // A stop of a paused husk wakes it and writes the backup while it runs.
  const stopped = await reasons({ kind: "stop", huskId: "husk-1" });
  expect(stopped[0]).toEqual(["wake", "The husk stopped."]);
  expect(stopped.length).toBeGreaterThan(1);
  for (const [at, reason] of stopped) {
    expect([at, reason]).toEqual([at, "The husk stopped."]);
  }
  expect(await reasons({ kind: "stop", huskId: "husk-2" })).toEqual([
    ["stop", "The husk stopped."],
  ]);
  expect(await reasons({ kind: "delete", huskId: "husk-1" })).toEqual([
    ["remove", "The husk was deleted."],
  ]);
  // No open got as far as a PTY.
  expect(driver.terminals).toHaveLength(0);
  expect(host.wire.invalid).toEqual([]);
});

test("a terminal that ends after a long pause for back pressure closes with a reason that says so", async () => {
  const { cp, driver } = await setup();
  await cp.sendJob("chocolate", spawn);
  const stalled = openTerminal(cp);
  const failed = openTerminal(cp);
  await settle();
  const [one, two] = driver.terminals;
  if (!one || !two) throw new Error("no terminals");
  one.lastPauseMs = 30_000;
  one.end(1);
  two.lastPauseMs = 5_000;
  two.end(1);
  await settle();
  expect(stalled.got.reason).toBe(TERMINAL_STALLED_REASON);
  expect(failed.got.reason).toBe(
    "The terminal ended: tmux exited with code 1.",
  );
});

test("a channel whose incus exec lost Incus closes with the Incus reason, logs one line, and a husk command that exits with 255 keeps its reason (#800)", async () => {
  const log: string[] = [];
  let checkLost = false;
  const driver = new FakeDriver({
    exec: (huskId, command) => {
      if (checkLost && command.join(" ").includes("hd-terminal.service")) {
        throw new IncusLostError(
          huskId,
          "Error: Lost connection to the event listener: websocket: close 1006 (abnormal closure): unexpected EOF",
        );
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const { cp, wire } = await setup({ driver, log: (m) => log.push(m) });
  await cp.sendJob("chocolate", spawn);
  const closeOf = (channel: StreamChannel) => {
    const got = { reason: undefined as string | undefined };
    channel.onClose = (reason) => {
      got.reason = reason;
    };
    return got;
  };
  const portal = closeOf(
    cp.openStream("chocolate", {
      kind: "portal",
      huskId: "husk-1",
      port: 3000,
    }),
  );
  await settle();
  const portalProcess = driver.processes.at(-1) as FakeProcess;
  const events = closeOf(
    cp.openStream("chocolate", { kind: "agent-events", huskId: "husk-1" }),
  );
  await settle();
  const eventsProcess = driver.processes.at(-1) as FakeProcess;
  const lostTerminal = openTerminal(cp);
  const ownTerminal = openTerminal(cp);
  await settle();
  const [lostPty, ownPty] = driver.terminals;
  if (!lostPty || !ownPty) throw new Error("no terminals");
  portalProcess.end(255, true);
  eventsProcess.end(255, true);
  lostPty.end(255, true);
  // tmux itself exits with 255: the reason stays tmux's.
  ownPty.end(255);
  await settle();
  const reason = INCUS_LOST_REASON("husk-1");
  expect(reason).toBe("Incus lost the connection to husk husk-1.");
  expect(portal.reason).toBe(reason);
  expect(events.reason).toBe(reason);
  expect(lostTerminal.got.reason).toBe(reason);
  expect(ownTerminal.got.reason).toBe(
    "The terminal ended: tmux exited with code 255.",
  );
  // The terminal check whose exec lost Incus closes with the Incus reason too.
  checkLost = true;
  const checked = openTerminal(cp);
  await settle();
  expect(checked.got.reason).toBe(reason);
  // One line for each of the four closes.
  expect(
    log.filter((line) => line.includes("Incus lost the connection")),
  ).toHaveLength(4);
  expect(wire.invalid).toEqual([]);
});

test("every channel close reason fits in a WebSocket close reason of 123 bytes", async () => {
  // The control plane makes husk IDs from UUIDs. The reasons that hold a husk
  // ID are longer for the longest ID the protocol allows (128 characters).
  const id = "123e4567-e89b-12d3-a456-426614174000";
  const port = 65535;
  let checkExit = 3;
  let failStart = false;
  const driver = new FakeDriver({
    exec: (_huskId, command) => ({
      exitCode: command.join(" ").includes("hd-terminal.service")
        ? checkExit
        : 0,
      stdout: "",
      stderr: "",
    }),
    open: (huskId, command) => {
      if (failStart) throw new Error("spawn EMFILE");
      return new FakeProcess(huskId, command);
    },
  });
  const openTerminalOk = driver.openTerminal.bind(driver);
  driver.openTerminal = (...args) => {
    if (failStart) throw new Error("spawn ENOENT");
    return openTerminalOk(...args);
  };
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", { ...spawn, huskId: id });
  const open = (kind: "agent-events" | "portal") =>
    kind === "portal"
      ? cp.openStream("chocolate", { kind, huskId: id, port })
      : cp.openStream("chocolate", { kind, huskId: id });

  // A terminal in a husk without the unit, and with a server that is down.
  openTerminal(cp, id);
  await settle();
  checkExit = 4;
  openTerminal(cp, id);
  await settle();
  // Processes that do not start.
  failStart = true;
  checkExit = 0;
  openTerminal(cp, id);
  open("portal");
  await settle();
  failStart = false;
  // Terminals that end, with and without a long pause for back pressure.
  openTerminal(cp, id);
  openTerminal(cp, id);
  await settle();
  const [stalled, ended] = driver.terminals;
  if (!stalled || !ended) throw new Error("no terminals");
  stalled.lastPauseMs = 30_000;
  stalled.end(1);
  ended.end(255);
  // A portal where nothing listens, one that the server closes, and a runner
  // that exits.
  for (const [kind, code] of [
    ["portal", 2],
    ["portal", 0],
    ["agent-events", 0],
  ] as const) {
    open(kind);
    await settle();
    (driver.processes.at(-1) as FakeProcess).end(code);
  }
  // A runner whose incus exec lost Incus (#800).
  open("agent-events");
  await settle();
  (driver.processes.at(-1) as FakeProcess).end(255, true);
  await settle();
  // A reused channel ID, and a channel over the limit of 64.
  const first = open("agent-events");
  await settle();
  wire.hostEnd.onFrame?.(
    JSON.stringify({
      type: "stream.open",
      channelId: first.channelId,
      huskId: id,
      kind: "agent-events",
    }),
  );
  for (let i = 0; i < 65; i++) open("agent-events");
  await settle();
  // A paused husk, and a delete.
  await cp.sendJob("chocolate", { kind: "pause", huskId: id });
  open("agent-events");
  await settle();
  await cp.sendJob("chocolate", { kind: "wake", huskId: id });
  open("portal");
  await settle();
  await cp.sendJob("chocolate", { kind: "delete", huskId: id });
  await settle();

  const reasons = wire.state.framesFromHost.flatMap((frame) => {
    if (typeof frame !== "string") return [];
    const message = JSON.parse(frame) as { type: string; reason?: string };
    return message.type === "stream.close" && message.reason !== undefined
      ? [message.reason]
      : [];
  });
  // The scenarios above reached each reason in the host agent.
  expect(new Set(reasons)).toEqual(
    new Set([
      NO_TERMINAL_REASON,
      TERMINAL_DOWN_REASON,
      `could not start a process in husk ${id}`,
      TERMINAL_STALLED_REASON,
      "The terminal ended: tmux exited with code 255.",
      `Nothing listens on port ${port} in husk ${id}.`,
      `The server on port ${port} in husk ${id} closed the connection.`,
      "The agent runner closed the connection.",
      INCUS_LOST_REASON(id),
      `channel ID ${first.channelId} was already used on this connection`,
      TOO_MANY_CHANNELS_REASON,
      HUSK_PAUSED_REASON,
      `husk ${id} is not running`,
      HUSK_DELETED_CHANNEL_REASON,
    ]),
  );
  // The stop and failed-wake reasons need a backup or a failed write, so
  // the tests of those jobs reach them; the lengths are checked here.
  const sizes = [
    ...reasons,
    HUSK_STOPPED_REASON,
    HUSK_WAKE_FAILED_CHANNEL_REASON,
  ].map((reason) => ({
    reason,
    bytes: new TextEncoder().encode(reason).length,
  }));
  expect(sizes.filter(({ bytes }) => bytes > 123)).toEqual([]);
  expect(wire.invalid).toEqual([]);
});

test("terminal output over the credit window arrives in order and complete, and the host agent never sends past its credit", async () => {
  const { cp, driver, wire } = await setup();
  await cp.sendJob("chocolate", spawn);
  const channel = cp.openStream("chocolate", {
    kind: "terminal",
    huskId: "husk-1",
    session: "main",
    cols: 80,
    rows: 24,
  });
  const received: Uint8Array[] = [];
  channel.onData = (data) => received.push(data);
  await settle();
  wire.state.holdCredit = true;

  // 300 KiB of bytes that differ by position, in chunks of 7000.
  const total = 300 * 1024;
  const sent = new Uint8Array(total);
  for (let i = 0; i < total; i++) sent[i] = (i * 31 + (i >> 8)) & 0xff;
  const terminal = driver.terminals[0];
  for (let at = 0; at < total; at += 7000) {
    terminal?.emit(sent.slice(at, Math.min(total, at + 7000)));
  }
  await settle();
  const streamBytes = () =>
    wire.state.framesFromHost
      .filter((f): f is Uint8Array => f instanceof Uint8Array)
      .reduce((sum, f) => sum + decodeStreamFrame(f).payload.length, 0);
  expect(streamBytes()).toBe(STREAM_INITIAL_WINDOW);
  // It stops reading the PTY while data waits for credit.
  expect(terminal?.unread).toBeGreaterThan(0);

  wire.releaseCredit();
  await settle();
  expect(streamBytes()).toBe(total);
  expect(Buffer.concat(received).equals(Buffer.from(sent))).toBe(true);
  expect(channel.closed).toBe(false);
  expect(wire.invalid).toEqual([]);
});

/** `env` without `HD_TURN_ID`, so a test runs a helper as the terminal does. */
function withoutTurnId(env: NodeJS.ProcessEnv): Record<string, string> {
  const copy: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (name !== "HD_TURN_ID" && value !== undefined) copy[name] = value;
  }
  return copy;
}

/**
 * Waits until the relay bridge listens on its Unix socket, and throws if it
 * does not within 4 seconds. The file alone is not enough: Node makes the
 * socket file with bind() and calls listen() after it, so a connection in
 * between gets ECONNREFUSED. Under load that gap was long enough to fail a
 * test (#931). So this waits until a connection to the socket works. It uses
 * `statSync` before it connects: `Bun.file(path).exists()` is false for a
 * socket, so a wait on it always ran to its limit (#693).
 */
async function relaySocket(socket: string): Promise<void> {
  const isSocket = () => {
    try {
      return statSync(socket).isSocket();
    } catch {
      return false;
    }
  };
  const listens = async () => {
    try {
      const conn = await Bun.connect({
        unix: socket,
        socket: { data() {} },
      });
      conn.end();
      return true;
    } catch {
      return false;
    }
  };
  const end = Date.now() + 4000;
  while (!(isSocket() && (await listens()))) {
    if (Date.now() > end) throw new Error(`no relay socket at ${socket}`);
    await Bun.sleep(10);
  }
}

/**
 * Sends one raw HTTP/1.0 POST over a Unix socket, so a test can send a header
 * two times, which `fetch` joins into one. Resolves with the status and the
 * parsed body. HTTP/1.0 keeps the answer from being chunked.
 */
function rawPost(
  socket: string,
  path: string,
  headers: [string, string][],
  body: string,
): Promise<{
  status: number;
  body: { ok: boolean; error?: { message: string } };
}> {
  return new Promise((resolve, reject) => {
    const conn = createConnection({ path: socket });
    const chunks: Buffer[] = [];
    conn.on("data", (chunk: Buffer) => chunks.push(chunk));
    conn.on("error", reject);
    conn.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const status = Number(text.split(" ")[1]);
      resolve({
        status,
        body: JSON.parse(text.slice(text.indexOf("\r\n\r\n") + 4)),
      });
    });
    const head = [
      `POST ${path} HTTP/1.0`,
      "host: relay",
      "connection: close",
      "content-type: application/json",
      `content-length: ${Buffer.byteLength(body)}`,
      ...headers.map(([name, value]) => `${name}: ${value}`),
    ];
    conn.write(`${head.join("\r\n")}\r\n\r\n${body}`);
  });
}

test("the git credential helper gets a read token for the project's repo and is refused for another", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  tempDirs.push(dir);
  const socket = join(dir, "relay.sock");
  // The relay bridge runs for real, on this machine, as if in the husk.
  const driver = new FakeDriver({
    open: (huskId, command) =>
      command.includes(HUSK_FILES.relayBridge)
        ? spawnProcess(["node", join(HUSK_DIR, "relay-bridge.mjs"), socket])
        : new FakeProcess(huskId, command),
  });
  const asked: TokenRequest[] = [];
  const cp = new FakeControlPlane({
    tokens: (request) => {
      asked.push(request);
      return projectTokens(request);
    },
  });
  const { wire } = await setup({ driver, cp });
  await cp.sendJob("chocolate", spawn);
  await relaySocket(socket);

  const askGit = async (path: string) => {
    const child = Bun.spawn(
      ["node", join(HUSK_DIR, "git-credential-holographic-donkey.mjs"), "get"],
      {
        stdin: new TextEncoder().encode(
          `protocol=https\nhost=github.com\npath=${path}\n\n`,
        ),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...withoutTurnId(process.env), HD_RELAY_SOCKET: socket },
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  };

  const allowed = await askGit(`${project.repo}.git`);
  expect(allowed.code).toBe(0);
  // The host agent filled in the husk's ID; the helper never sent one.
  expect(allowed.stdout).toContain("password=ghs_for_husk-1\n");
  expect(allowed.stdout).toContain("username=x-access-token\n");
  // Not started by `git push`, so it asked for read only.
  expect(asked.at(-1)?.request).toEqual({
    kind: "github",
    repo: project.repo,
    permission: "read",
  });

  const refused = await askGit("someone-else/secrets.git");
  expect(refused.code).toBe(1);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("not this project's repo");

  // Without a connection the relay answers at once, not after a timeout.
  wire.drop();
  await settle();
  const started = Date.now();
  const offline = await askGit(`${project.repo}.git`);
  expect(offline.code).toBe(1);
  expect(offline.stderr).toContain("not connected");
  expect(Date.now() - started).toBeLessThan(5000);
  expect(wire.invalid).toEqual([]);
});

test("the gh wrapper asks the relay for the turn's gh token, and runs gh with it (#269)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-gh-"));
  tempDirs.push(dir);
  const socket = join(dir, "relay.sock");
  const driver = new FakeDriver({
    open: (huskId, command) =>
      command.includes(HUSK_FILES.relayBridge)
        ? spawnProcess(["node", join(HUSK_DIR, "relay-bridge.mjs"), socket])
        : new FakeProcess(huskId, command),
  });
  const asked: TokenRequest[] = [];
  const cp = new FakeControlPlane({
    tokens: (request) => {
      asked.push(request);
      return projectTokens(request);
    },
  });
  await setup({ driver, cp });
  await cp.sendJob("chocolate", spawn);
  await relaySocket(socket);
  // A clone with the project's origin, and a gh that prints whether it got
  // the relay's token (it never prints the token).
  const repoDir = join(dir, "repo");
  Bun.spawnSync(["git", "init", "-q", repoDir]);
  Bun.spawnSync([
    "git",
    "-C",
    repoDir,
    "remote",
    "add",
    "origin",
    `https://github.com/${project.repo}.git`,
  ]);
  const fakeGh = join(dir, "gh");
  writeFileSync(
    fakeGh,
    '#!/bin/sh\n[ "$GH_TOKEN" = ghs_for_husk-1 ] && echo relay || echo other\n',
  );
  chmodSync(fakeGh, 0o755);
  const child = Bun.spawn(["node", join(HUSK_DIR, "gh.mjs"), "pr", "list"], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...withoutTurnId(process.env),
      HD_RELAY_SOCKET: socket,
      HD_GH_PATH: fakeGh,
      HD_GH_REPO_DIR: repoDir,
      HD_TURN_ID: "turn-7",
      GH_TOKEN: "test-token-not-real",
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ stdout, stderr, code }).toEqual({
    stdout: "relay\n",
    stderr: "",
    code: 0,
  });
  expect(asked.at(-1)).toMatchObject({
    huskId: "husk-1",
    request: {
      kind: "github",
      repo: project.repo,
      permission: "gh",
      turnId: "turn-7",
    },
  });
});

test("POST /token sends the turn of the x-hd-turn-id header in token.request, the git helper sends HD_TURN_ID, and two headers or a bad value get 400 and reach nothing (#618)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-turn-"));
  tempDirs.push(dir);
  const socket = join(dir, "relay.sock");
  const driver = new FakeDriver({
    open: (huskId, command) =>
      command.includes(HUSK_FILES.relayBridge)
        ? spawnProcess(["node", join(HUSK_DIR, "relay-bridge.mjs"), socket])
        : new FakeProcess(huskId, command),
  });
  const asked: TokenRequest[] = [];
  const cp = new FakeControlPlane({
    tokens: (request) => {
      asked.push(request);
      return projectTokens(request);
    },
  });
  const { wire } = await setup({ driver, cp });
  await cp.sendJob("chocolate", spawn);
  await relaySocket(socket);
  const askGit = async (env: Record<string, string>) => {
    const child = Bun.spawn(
      ["node", join(HUSK_DIR, "git-credential-holographic-donkey.mjs"), "get"],
      {
        stdin: new TextEncoder().encode(
          `protocol=https\nhost=github.com\npath=${project.repo}.git\n\n`,
        ),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...withoutTurnId(process.env),
          HD_RELAY_SOCKET: socket,
          ...env,
        },
      },
    );
    const [stdout, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    return { stdout, code };
  };

  // With HD_TURN_ID, the helper names the turn, and the host agent sends it
  // with the husk's ID.
  const named = await askGit({ HD_TURN_ID: "turn-7" });
  expect(named.code).toBe(0);
  expect(named.stdout).toContain("password=ghs_for_husk-1\n");
  expect(asked.at(-1)).toMatchObject({
    huskId: "husk-1",
    request: {
      kind: "github",
      repo: project.repo,
      permission: "read",
      turnId: "turn-7",
    },
  });
  // Without it, as in the terminal, or with it empty, the request names no
  // turn.
  for (const env of [{}, { HD_TURN_ID: "" }] as Record<string, string>[]) {
    expect((await askGit(env)).code).toBe(0);
    expect(asked.at(-1)?.request).toEqual({
      kind: "github",
      repo: project.repo,
      permission: "read",
    });
  }

  // A `turn` request with the header.
  const turn = await rawPost(
    socket,
    "/token",
    [["x-hd-turn-id", "turn-8"]],
    '{"kind":"turn"}',
  );
  expect(turn.status).toBe(200);
  expect(asked.at(-1)).toMatchObject({
    huskId: "husk-1",
    request: { kind: "turn", turnId: "turn-8" },
  });
  const count = asked.length;

  // The husk cannot set huskId or turnId in the body.
  for (const body of [
    '{"kind":"turn","huskId":"husk-2"}',
    '{"kind":"turn","turnId":"turn-9"}',
  ]) {
    const refused = await rawPost(socket, "/token", [], body);
    expect([body, refused.status]).toEqual([body, 400]);
  }
  // Two headers, or a value that is not an Id, get 400.
  for (const headers of [
    [
      ["x-hd-turn-id", "turn-1"],
      ["x-hd-turn-id", "turn-2"],
    ],
    [
      ["x-hd-turn-id", "turn-1"],
      ["X-HD-Turn-Id", "turn-1"],
    ],
    [["x-hd-turn-id", ""]],
    [["x-hd-turn-id", "x".repeat(300)]],
  ] as [string, string][][]) {
    const refused = await rawPost(socket, "/token", headers, '{"kind":"turn"}');
    expect([headers, refused.status]).toEqual([headers, 400]);
    expect(refused.body.ok).toBe(false);
  }
  const twice = await rawPost(
    socket,
    "/token",
    [
      ["x-hd-turn-id", "turn-1"],
      ["x-hd-turn-id", "turn-2"],
    ],
    '{"kind":"turn"}',
  );
  expect(twice.body.error?.message).toContain("more than once");
  // None of them reached the control plane.
  expect(asked).toHaveLength(count);
  expect(wire.invalid).toEqual([]);
});

/**
 * A heartbeat clock whose time moves only with `tick`, so a slow event loop
 * under load cannot miss intervals (#850).
 */
function fakeIntervalClock() {
  let now = 0;
  let next = 0;
  const intervals = new Map<number, { ms: number; callback: () => void }>();
  return {
    now: () => now,
    setInterval(callback: () => void, ms: number) {
      next += 1;
      intervals.set(next, { ms, callback });
      return next;
    },
    clearInterval(handle: unknown) {
      intervals.delete(handle as number);
    },
    /** Moves the time on by one interval of each timer, and runs them. */
    async tick() {
      const due = [...intervals.values()];
      now += Math.max(0, ...due.map((i) => i.ms));
      for (const interval of due) interval.callback();
      await settle();
    },
  };
}

test("the host agent drops a connection after three missed heartbeats", async () => {
  // This control plane accepts with this interval but never sends a heartbeat.
  const cp = new FakeControlPlane({
    heartbeatIntervalMs: 100,
    heartbeats: false,
  });
  const clock = fakeIntervalClock();
  const { wire } = await setup({ cp, heartbeatClock: clock });
  expect(cp.isConnected("chocolate")).toBe(true);
  const heartbeats = () =>
    wire.state.framesFromHost.filter(
      (f) => typeof f === "string" && f.includes('"heartbeat"'),
    ).length;
  // Three intervals of silence: still connected, and sending heartbeats.
  for (let i = 1; i <= 3; i++) {
    await clock.tick();
    expect([i, cp.isConnected("chocolate")]).toEqual([i, true]);
    expect(heartbeats()).toBe(i);
  }
  // More than three intervals: the host agent drops the connection.
  await clock.tick();
  expect(cp.isConnected("chocolate")).toBe(false);
  expect(heartbeats()).toBe(3);
  expect(wire.invalid).toEqual([]);
});

test("heartbeats from the control plane keep the connection open", async () => {
  const cp = new FakeControlPlane({ heartbeatIntervalMs: 100 });
  const { wire } = await setup({ cp });
  const timer = setInterval(() => {
    if (!wire.hostEnd.closed) {
      wire.hostEnd.onFrame?.(
        JSON.stringify({ type: "heartbeat", sentAt: new Date().toISOString() }),
      );
    }
  }, 50);
  await Bun.sleep(600);
  clearInterval(timer);
  expect(cp.isConnected("chocolate")).toBe(true);
});

test("keepConnected reconnects after a drop and the host agent registers again", async () => {
  const cp = new FakeControlPlane({ tokens: projectTokens });
  const agent = new HostAgent({
    hostId: "chocolate",
    hostAgentVersion: "test",
    driver: new FakeDriver(),
    log: () => {},
  });
  agents.push(agent);
  const links: ReturnType<typeof link>[] = [];
  let opens = 0;
  const connection = keepConnected(agent, {
    minDelayMs: 1,
    log: () => {},
    open: async (): Promise<Transport> => {
      opens++;
      if (opens === 2) throw new Error("refused");
      const wire = link(cp);
      links.push(wire);
      return wire.hostEnd;
    },
  });
  await settle();
  expect(cp.isConnected("chocolate")).toBe(true);
  links[0]?.drop();
  for (let i = 0; i < 50 && links.length < 2; i++) await Bun.sleep(5);
  await settle();
  expect(opens).toBe(3);
  expect(cp.isConnected("chocolate")).toBe(true);
  expect(links.flatMap((l) => l.invalid)).toEqual([]);
  connection.stop();
  await connection.done;
});

test("keepConnected stops when the control plane rejects the protocol version", async () => {
  const cp = new FakeControlPlane({ protocolVersion: 99 });
  const agent = new HostAgent({
    hostId: "chocolate",
    hostAgentVersion: "test",
    driver: new FakeDriver(),
    log: () => {},
  });
  agents.push(agent);
  let opens = 0;
  const connection = keepConnected(agent, {
    minDelayMs: 1,
    log: () => {},
    open: async () => {
      opens++;
      return link(cp).hostEnd;
    },
  });
  await connection.done;
  expect(opens).toBe(1);
  expect(cp.rejections[0]?.requiredProtocolVersion).toBe(99);
});

const isWorkspaceStep = (command: string[]) => command[2] === WORKSPACE_SCRIPT;

test("spawn and a template build secure /workspace as root first, before the clone", async () => {
  const { cp, driver } = await setup({ driver: buildDriver() });
  for (const job of [spawn, build(COMMIT_A)]) {
    driver.execs.length = 0;
    expect((await cp.sendJob("chocolate", job)).ok).toBe(true);
    const first = driver.execs[0];
    expect(first?.command).toEqual([
      "bash",
      "-c",
      WORKSPACE_SCRIPT,
      "bash",
      WORKSPACE_DIR,
      REPO_DIR,
      WORKTREES_DIR,
    ]);
    expect(first?.options.user).toBe("root");
    expect(driver.execs.filter((e) => isWorkspaceStep(e.command))).toHaveLength(
      1,
    );
    const clone = driver.execs.findIndex((e) =>
      e.command.includes(project.repo),
    );
    expect(clone).toBeGreaterThan(0);
  }
});

test("a failed /workspace step fails the spawn and the template build before the clone", async () => {
  const driver = new FakeDriver({
    exec: (_husk, command) =>
      isWorkspaceStep(command)
        ? {
            exitCode: 1,
            stdout: "",
            stderr: "/workspace/worktrees is a symlink",
          }
        : { exitCode: 0, stdout: "", stderr: "" },
  });
  const { cp } = await setup({ driver });
  const failed = await cp.sendJob("chocolate", spawn);
  expect(failed.ok).toBe(false);
  expect(failed.ok ? "" : failed.error.message).toContain(
    "securing /workspace failed: /workspace/worktrees is a symlink",
  );
  const built = await cp.sendJob("chocolate", build(COMMIT_A));
  expect(built.ok).toBe(false);
  expect(built.ok ? "" : built.error.message).toContain(
    "/workspace/worktrees is a symlink",
  );
  // Neither job cloned.
  expect(driver.execs.some((e) => e.command.includes(project.repo))).toBe(
    false,
  );
});

/**
 * Runs WORKSPACE_SCRIPT on this machine on a scratch /workspace, with a
 * `chown` that only logs, because the test does not run as root.
 */
function runWorkspaceScript(prepare: (ws: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "host-agent-workspace-"));
  tempDirs.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const chowns = join(root, "chown.log");
  writeFileSync(
    join(bin, "chown"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${chowns}'\n`,
  );
  chmodSync(join(bin, "chown"), 0o755);
  const ws = join(root, "workspace");
  mkdirSync(ws, { mode: 0o777 });
  chmodSync(ws, 0o777);
  prepare(ws);
  const run = Bun.spawnSync(
    [
      "bash",
      "-c",
      WORKSPACE_SCRIPT,
      "bash",
      ws,
      join(ws, "repo"),
      join(ws, "worktrees"),
    ],
    { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
  );
  return {
    ws,
    exitCode: run.exitCode,
    stderr: run.stderr.toString(),
    chowns: existsSync(chowns) ? readFileSync(chowns, "utf8") : "",
  };
}

test("the /workspace script makes /workspace root's 0755 and creates a missing worktrees directory as husk's", () => {
  const old = runWorkspaceScript((ws) => mkdirSync(join(ws, "repo")));
  expect(old.stderr).toBe("");
  expect(old.exitCode).toBe(0);
  expect(statSync(old.ws).mode & 0o777).toBe(0o755);
  expect(statSync(join(old.ws, "worktrees")).isDirectory()).toBe(true);
  expect(statSync(join(old.ws, "worktrees")).mode & 0o777).toBe(0o755);
  // /workspace becomes root's before the script looks at the paths in it.
  expect(old.chowns).toBe(
    `root:root -- ${old.ws}\nhusk:husk -- ${old.ws}/worktrees\n`,
  );

  // A new base VM has both, and the script changes only /workspace.
  const current = runWorkspaceScript((ws) => {
    mkdirSync(join(ws, "repo"));
    mkdirSync(join(ws, "worktrees"));
    writeFileSync(join(ws, "worktrees", "kept"), "kept\n");
  });
  expect(current.exitCode).toBe(0);
  expect(current.chowns).toBe(`root:root -- ${current.ws}\n`);
  expect(readFileSync(join(current.ws, "worktrees", "kept"), "utf8")).toBe(
    "kept\n",
  );
});

test("the /workspace script fails on a symlink or a file at /workspace, the repo, or the worktrees directory", () => {
  const target = mkdtempSync(join(tmpdir(), "host-agent-target-"));
  tempDirs.push(target);
  const cases: [string, (ws: string) => void, string][] = [
    [
      "a link to a directory at the repo",
      (ws) => {
        symlinkSync(target, join(ws, "repo"));
        mkdirSync(join(ws, "worktrees"));
      },
      "repo is a symlink",
    ],
    [
      "a link to a directory at the worktrees directory",
      (ws) => {
        mkdirSync(join(ws, "repo"));
        symlinkSync(target, join(ws, "worktrees"));
      },
      "worktrees is a symlink",
    ],
    [
      "a dangling link at the worktrees directory",
      (ws) => {
        mkdirSync(join(ws, "repo"));
        symlinkSync(join(target, "missing"), join(ws, "worktrees"));
      },
      "worktrees is a symlink",
    ],
    [
      "a file at the worktrees directory",
      (ws) => {
        mkdirSync(join(ws, "repo"));
        writeFileSync(join(ws, "worktrees"), "");
      },
      "worktrees is not a directory",
    ],
    ["no repo", () => {}, "repo is not a directory"],
  ];
  for (const [name, prepare, error] of cases) {
    const result = runWorkspaceScript(prepare);
    expect([name, result.exitCode, result.stderr]).toEqual([
      name,
      1,
      `${result.ws}/${error}\n`,
    ]);
    // /workspace became root's before the check of the path in it, so husk
    // could not swap the path after the check. The target is not changed.
    expect([name, result.chowns]).toEqual([
      name,
      `root:root -- ${result.ws}\n`,
    ]);
    expect(readdirSync(target)).toEqual([]);
  }

  // A link at /workspace itself fails before any chown.
  const root = mkdtempSync(join(tmpdir(), "host-agent-workspace-"));
  tempDirs.push(root);
  const link = join(root, "workspace");
  symlinkSync(target, link);
  const run = Bun.spawnSync([
    "bash",
    "-c",
    WORKSPACE_SCRIPT,
    "bash",
    link,
    join(link, "repo"),
    join(link, "worktrees"),
  ]);
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toBe(`${link} is a symlink\n`);
  expect(statSync(target).mode & 0o777).not.toBe(0o755);
});

test("installHuskFiles installs the amp shim in /opt, and /usr/local/bin/amp runs it with node", async () => {
  const driver = new FakeDriver();
  await installHuskFiles(driver, "husk-1", { hasRepo: true });
  const installed = (path: string) =>
    driver.execs.find((e) => e.command[4] === path);
  const shim = installed(HUSK_FILES.amp);
  expect(shim?.options.stdin).toBe(
    await Bun.file(join(HUSK_DIR, "amp.mjs")).text(),
  );
  expect(shim?.command.at(-1)).toBe("644");
  const wrapper = installed(HUSK_FILES.ampCommand);
  expect(HUSK_FILES.ampCommand).toBe("/usr/local/bin/amp");
  expect(wrapper?.options.stdin).toBe(
    `#!/bin/sh\nexec node ${HUSK_FILES.amp} "$@"\n`,
  );
  expect(wrapper?.command.at(-1)).toBe("755");
});

const isEnsure = (command: string[]) =>
  command.includes(HUSK_FILES.hdServices) && command.includes("ensure");

test("spawn and a start from stopped run hd-services ensure as husk after .agents/resume, and its failure fails no job", async () => {
  const report = servicesReportExamples.everyState;
  const driver = new FakeDriver({
    exec: (_husk, command) => {
      if (isEnsure(command)) {
        // A service that fails at start: ensure prints the report and fails.
        return {
          exitCode: 1,
          stdout: `${JSON.stringify(report)}\n`,
          stderr: "worker failed",
        };
      }
      // The backup of a stop finds no repo.
      if (command.includes("--input-type=module")) {
        return { exitCode: 0, stdout: '{"repo":false}\n', stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const log: string[] = [];
  const { cp, agent, wire } = await setup({ driver, log: (m) => log.push(m) });
  const steps = () =>
    driver.execs
      .map((e) =>
        isEnsure(e.command)
          ? "ensure"
          : e.command.includes(RESUME_LOG)
            ? "resume"
            : e.command.includes(HUSK_ENV_PATH)
              ? "env"
              : "other",
      )
      .filter((s) => s !== "other");

  expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
  expect(steps()).toEqual(["env", "resume", "ensure"]);
  const ensure = driver.execs.find((e) => isEnsure(e.command));
  expect(ensure?.command).toEqual([
    "node",
    HUSK_FILES.hdServices,
    "ensure",
    "--boot",
    "--json",
  ]);
  expect(ensure?.options).toMatchObject({
    user: "husk",
    cwd: REPO_DIR,
    timeoutMs: 120_000,
  });
  expect(log.join("\n")).toContain("hd-services ensure in husk husk-1 failed");
  // The report that ensure printed reaches the control plane.
  await settle();
  expect(cp.servicesReports.at(-1)).toMatchObject({
    huskId: "husk-1",
    ...report,
  });

  // A wake from paused needs nothing: the units keep running.
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" });
  expect(steps()).toEqual(["env", "resume", "ensure", "env", "resume"]);

  // A start from stopped runs ensure again, after .agents/resume.
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  // The stop forgot the report, so a reconnect does not send it again.
  const before = cp.servicesReports.length;
  wire.drop();
  expect((await agent.connect(link(cp).hostEnd)).type).toBe(
    "register.accepted",
  );
  await settle();
  expect(cp.servicesReports.length).toBe(before);
  const woke = await cp.sendJob("chocolate", {
    kind: "wake",
    huskId: "husk-1",
  });
  expect(woke.ok).toBe(true);
  expect(steps()).toEqual([
    "env",
    "resume",
    "ensure",
    "env",
    "resume",
    "env",
    "resume",
    "ensure",
  ]);

  // An ensure that throws, such as at its timeout, fails no job either.
  const throwing = new FakeDriver({
    exec: (_husk, command) => {
      if (isEnsure(command)) throw new JobFailure("timeout", "timed out");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const second = await setup({ driver: throwing });
  expect((await second.cp.sendJob("chocolate", spawn)).ok).toBe(true);
}, 30_000);

test("the host agent forwards hd-services watch reports: bad lines dropped, at most one a second, and again after a reconnect", async () => {
  const log: string[] = [];
  const { cp, driver, wire, agent } = await setup({
    log: (m) => log.push(m),
  });
  await cp.sendJob("chocolate", spawn);
  const index = driver.processes.findIndex((p) =>
    (p as FakeProcess).command.includes("watch"),
  );
  const watcher = driver.processes[index] as FakeProcess;
  expect(watcher.command).toEqual(["node", HUSK_FILES.hdServices, "watch"]);
  expect(driver.processUsers[index]).toBe("husk");

  const { everyState, configError, none: noServices } = servicesReportExamples;
  // Not JSON, a portal with a URL (the report carries none), and a line over
  // 256 KiB, in pieces with no newline yet: each is dropped.
  const withUrl = structuredClone(everyState) as {
    services: { portal: unknown }[];
  };
  if (withUrl.services[0]) {
    withUrl.services[0].portal = { title: "App", url: "https://evil.example" };
  }
  watcher.emit("not json\n");
  watcher.emit(`${JSON.stringify(withUrl)}\n`);
  for (let i = 0; i < 5; i++) watcher.emit("x".repeat(64 * 1024));
  watcher.emit(`${"y".repeat(10)}\n`);
  await settle();
  expect(cp.servicesReports).toEqual([]);
  expect(log.filter((m) => m.includes("services report")).length).toBe(3);

  // The first good report goes at once; two more within the second are
  // held, and only the latest is sent once the second ends.
  watcher.emit(`${JSON.stringify(everyState)}\n`);
  watcher.emit(`${JSON.stringify(configError)}\n`);
  watcher.emit(`${JSON.stringify(noServices)}\n`);
  await settle();
  expect(cp.servicesReports.length).toBe(1);
  expect(cp.servicesReports[0]).toMatchObject({
    huskId: "husk-1",
    ...everyState,
  });
  await Bun.sleep(1100);
  expect(cp.servicesReports.length).toBe(2);
  expect(cp.servicesReports[1]).toMatchObject(noServices);
  const sentAt = cp.servicesReports.map((r) => Date.parse(r.at));
  expect((sentAt[1] ?? 0) - (sentAt[0] ?? 0)).toBeGreaterThanOrEqual(990);

  // After a reconnect, the latest report is sent again.
  wire.drop();
  const next = link(cp);
  expect((await agent.connect(next.hostEnd)).type).toBe("register.accepted");
  await settle();
  expect(cp.servicesReports.length).toBe(3);
  expect(cp.servicesReports[2]).toMatchObject({
    huskId: "husk-1",
    ...noServices,
  });
  expect([...wire.invalid, ...next.invalid]).toEqual([]);

  // Delete stops the watcher and forgets the report.
  await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" });
  expect(watcher.killed).toBe(true);
  next.drop();
  expect((await agent.connect(link(cp).hostEnd)).type).toBe(
    "register.accepted",
  );
  await settle();
  expect(cp.servicesReports.length).toBe(3);
}, 10_000);

test("a build deletes hd-svc-* units that .agents/setup wrote before the save", async () => {
  const driver = buildDriver();
  const { cp } = await setup({ driver });
  expect((await cp.sendJob("chocolate", build(COMMIT_A))).ok).toBe(true);
  const commands = driver.execs.map((e) => e.command.join(" "));
  const removeUnits = commands.findIndex((c) =>
    c.includes(".config/systemd/user"),
  );
  const setupRun = commands.findIndex((c) => c.includes("./.agents/setup"));
  expect(removeUnits).toBeGreaterThan(setupRun);
  expect(driver.execs[removeUnits]?.options.user).toBe("root");
});

/** A clock whose time moves only with `advance`, for the restart backoff. */
function fakeClock() {
  let now = 0;
  const timers: { at: number; callback: () => void }[] = [];
  const delays: number[] = [];
  return {
    delays,
    now: () => now,
    setTimeout(callback: () => void, ms: number) {
      delays.push(ms);
      timers.push({ at: now + ms, callback });
    },
    /** Moves the time on by `ms`, and runs the timers that are due. */
    async advance(ms: number) {
      now += ms;
      for (const timer of timers.filter((t) => t.at <= now)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.callback();
      }
      await settle();
    },
  };
}

test.each([
  ["the token relay", HUSK_FILES.relayBridge, "the token relay"],
  ["hd-services watch", HUSK_FILES.hdServices, "hd-services watch"],
] as const)(
  "%s starts again after 0.5, 1, 2, 5, and 5 s for exits in a row, and after 0.5 s again once it ran 30 s (#801)",
  async (_name, file, logName) => {
    const log: string[] = [];
    const clock = fakeClock();
    const { cp, driver } = await setup({
      log: (m) => log.push(m),
      restartClock: clock,
    });
    await cp.sendJob("chocolate", spawn);
    const started = () =>
      driver.processes.filter((p) =>
        (p as FakeProcess).command.includes(file),
      ) as FakeProcess[];
    expect(started()).toHaveLength(1);
    const exitAndWait = async (wait: number) => {
      const count = started().length;
      started().at(-1)?.end(255);
      await settle();
      expect(clock.delays.at(-1)).toBe(wait);
      // Not one step early, and at once when the step ends.
      await clock.advance(wait - 1);
      expect(started()).toHaveLength(count);
      await clock.advance(1);
      expect(started()).toHaveLength(count + 1);
      expect(started().at(-1)?.killed).toBe(false);
    };
    await exitAndWait(500);
    await exitAndWait(1000);
    await exitAndWait(2000);
    await exitAndWait(5000);
    await exitAndWait(5000);
    expect(log).toContain(
      `${logName} in husk husk-1 exited with code 255; it starts again in 500 ms`,
    );
    // A process that ran 30 s starts again after the first step.
    await clock.advance(29_999);
    await exitAndWait(5000);
    await clock.advance(30_000);
    await exitAndWait(500);
    await exitAndWait(1000);
    // A delete resets the backoff: in a new husk, the first exit waits 0.5 s.
    expect(
      (await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" })).ok,
    ).toBe(true);
    expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
    await exitAndWait(500);
    // A husk that is not running gets no new process.
    started().at(-1)?.end(255);
    await settle();
    expect(
      (await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" })).ok,
    ).toBe(true);
    const count = started().length;
    await clock.advance(5000);
    expect(started()).toHaveLength(count);
  },
);

test("a new hd-services watch sends its reports to the control plane", async () => {
  const clock = fakeClock();
  const { cp, driver } = await setup({ restartClock: clock });
  await cp.sendJob("chocolate", spawn);
  const watchers = () =>
    driver.processes.filter((p) =>
      (p as FakeProcess).command.includes("watch"),
    ) as FakeProcess[];
  watchers()[0]?.end(1);
  await settle();
  await clock.advance(500);
  const again = watchers()[1];
  expect(again?.command).toEqual(["node", HUSK_FILES.hdServices, "watch"]);
  again?.emit(`${JSON.stringify(servicesReportExamples.none)}\n`);
  await settle();
  expect(cp.servicesReports.at(-1)).toMatchObject({ huskId: "husk-1" });
});

// MCP calls from a husk (#369): the real relay bridge and the real hd-mcp
// run on this machine, as if in the husk. The agent runner is a FakeProcess.

/** Answers as the control plane does: `tools/list`, `tools/call`, and an unknown method. */
function mcpAnswers(request: HuskMcp): HuskMcpResult["response"] {
  const { message } = request;
  if (!("id" in message)) return { ok: true, accepted: true };
  const { id } = message;
  if (message.method === "tools/list") {
    return {
      ok: true,
      answer: {
        jsonrpc: "2.0",
        id,
        result: { tools: [{ name: "get_thread" }] },
      },
    };
  }
  if (message.method === "tools/call") {
    const name = message.params?.name;
    if (name === "boom") {
      return {
        ok: true,
        answer: { jsonrpc: "2.0", id, error: { code: -32602, message: "bad" } },
      };
    }
    return {
      ok: true,
      answer: {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `ran ${String(name)}` }],
          isError: name === "fails",
        },
      },
    };
  }
  return {
    ok: true,
    answer: { jsonrpc: "2.0", id, result: { method: message.method } },
  };
}

async function mcpSetup(
  options: {
    mcp?: (request: HuskMcp) => HuskMcpResult["response"] | undefined;
    mcpTimeoutMs?: number;
    wake?: (request: HuskWake) => HuskWakeResult["response"] | undefined;
    wakeTimeoutMs?: number;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "relay-mcp-"));
  tempDirs.push(dir);
  const socket = join(dir, "relay.sock");
  const runners: FakeProcess[] = [];
  const driver = new FakeDriver({
    open: (huskId, command) => {
      if (command.includes(HUSK_FILES.relayBridge)) {
        return spawnProcess([
          "node",
          join(HUSK_DIR, "relay-bridge.mjs"),
          socket,
        ]);
      }
      const process = new FakeProcess(huskId, command);
      if (command.includes(HUSK_FILES.connect)) runners.push(process);
      return process;
    },
  });
  const cp = new FakeControlPlane({
    mcp: options.mcp ?? mcpAnswers,
    wake: options.wake,
  });
  const ctx = await setup({
    driver,
    cp,
    mcpTimeoutMs: options.mcpTimeoutMs,
    wakeTimeoutMs: options.wakeTimeoutMs,
  });
  await cp.sendJob("chocolate", spawn);
  await relaySocket(socket);
  const events = cp.openStream("chocolate", {
    kind: "agent-events",
    huskId: "husk-1",
  });
  await settle();
  const runner = runners.at(-1);
  if (!runner) throw new Error("no runner connection");
  /** Sends one line from the control plane to the runner. */
  const toRunner = async (message: object) => {
    events.write(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
    await settle();
  };
  /** Sends one line from the runner to the control plane. */
  const fromRunner = async (message: object) => {
    runner.emit(`${JSON.stringify(message)}\n`);
    await settle();
  };
  const post = async (body: string, path = "/mcp") => {
    const res = await fetch(`http://relay${path}`, {
      method: "POST",
      body,
      unix: socket,
    });
    const json = (await res.json()) as {
      ok: boolean;
      accepted?: boolean;
      turnId?: string;
      answer?: { id: unknown; [key: string]: unknown };
      error?: { code: string; message: string };
    };
    return { status: res.status, body: json };
  };
  const hdMcp = async (
    args: string[],
    stdin = "",
    env: Record<string, string> = {},
  ) => {
    const child = Bun.spawn(["node", join(HUSK_DIR, "hd-mcp.mjs"), ...args], {
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...withoutTurnId(process.env), HD_RELAY_SOCKET: socket, ...env },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  };
  /** Runs hd-wake with no HD_TURN_ID or HD_THREAD_ID, unless `env` sets one. */
  const hdWake = async (args: string[], env: Record<string, string> = {}) => {
    const child = Bun.spawn(["node", join(HUSK_DIR, "hd-wake.mjs"), ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...withoutHdIds(process.env), HD_RELAY_SOCKET: socket, ...env },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  };
  return {
    ...ctx,
    socket,
    runner,
    runners,
    events,
    toRunner,
    fromRunner,
    post,
    hdMcp,
    hdWake,
  };
}

/** `env` without HD_TURN_ID and HD_THREAD_ID, so hd-wake gets only what a test gives. */
function withoutHdIds(env: NodeJS.ProcessEnv): Record<string, string> {
  const copy = withoutTurnId(env);
  delete copy.HD_THREAD_ID;
  return copy;
}

const turnStart = (turnId: string) => ({
  type: "turn.start",
  threadId: "thread-1",
  turnId,
  text: "hi",
});

test("hd-mcp sends each message to the control plane unchanged, with the husk's ID and the running turn's ID, and writes each answer", async () => {
  const { cp, wire, toRunner, hdMcp } = await mcpSetup();
  await toRunner(turnStart("turn-1"));
  // `__proto__` stays in the frame, because the host agent sends on the
  // text that it checked and not the parsed object (#585 review).
  const list =
    '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"__proto__":{"x":1},"cursor":"c"}}';
  const lines = [
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}',
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    list,
  ];
  const { stdout, code } = await hdMcp([], `${lines.join("\n")}\n`);
  expect(code).toBe(0);
  const answers = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  // A notification gets no line.
  expect(answers.sort((a, b) => a.id - b.id)).toEqual([
    { jsonrpc: "2.0", id: 1, result: { method: "initialize" } },
    { jsonrpc: "2.0", id: 2, result: { tools: [{ name: "get_thread" }] } },
  ]);
  expect(cp.mcpRequests.map((r) => [r.huskId, r.turnId])).toEqual([
    ["husk-1", "turn-1"],
    ["husk-1", "turn-1"],
    ["husk-1", "turn-1"],
  ]);
  const frames = wire.state.framesFromHost.filter(
    (f): f is string => typeof f === "string" && f.includes('"husk.mcp"'),
  );
  expect(frames).toHaveLength(3);
  for (const line of lines) {
    expect(frames.some((f) => f.endsWith(`,"message":${line}}`))).toBe(true);
  }
  expect(wire.invalid).toEqual([]);
});

test("POST /mcp gets 403 no-active-turn and sends no husk.mcp while no turn runs: before turn.start, after turn.ended, and after an empty turn.resume", async () => {
  const { cp, post, toRunner, fromRunner } = await mcpSetup();
  const call = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
  const noTurn = {
    status: 403,
    body: {
      ok: false,
      error: {
        code: "no-active-turn",
        message: "No turn is running in this husk.",
      },
    },
  };
  expect(await post(call)).toEqual(noTurn);
  expect(cp.mcpRequests).toEqual([]);
  // The husk cannot set the turn: a turn.start from the runner's side is not
  // a turn that the control plane started.
  await fromRunner(turnStart("turn-from-husk"));
  await fromRunner({ type: "turn.started", turnId: "turn-from-husk" });
  expect(await post(call)).toEqual(noTurn);
  expect(cp.mcpRequests).toEqual([]);

  await toRunner(turnStart("turn-1"));
  expect((await post(call)).status).toBe(200);
  // The end of another turn does not end this one.
  await fromRunner({
    type: "turn.ended",
    turnId: "turn-0",
    outcome: { status: "completed" },
  });
  expect((await post(call)).status).toBe(200);
  await fromRunner({
    type: "turn.ended",
    turnId: "turn-1",
    outcome: { status: "completed" },
  });
  expect(await post(call)).toEqual(noTurn);
  expect(cp.mcpRequests.map((r) => r.turnId)).toEqual(["turn-1", "turn-1"]);

  // A new channel's turn.resume names the turn that still runs.
  await toRunner({
    type: "turn.resume",
    turns: [{ turnId: "turn-2", afterSeq: 4 }],
  });
  expect((await post(call)).status).toBe(200);
  expect(cp.mcpRequests.at(-1)?.turnId).toBe("turn-2");
  await toRunner({ type: "turn.resume", turns: [] });
  expect(await post(call)).toEqual(noTurn);
  expect(cp.mcpRequests).toHaveLength(3);
});

test("a delete ends the husk's running turn for POST /mcp", async () => {
  const { cp, post, socket, toRunner } = await mcpSetup();
  await toRunner(turnStart("turn-1"));
  const call = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
  expect((await post(call)).status).toBe(200);
  const deleted = await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
  });
  expect(deleted.ok).toBe(true);
  // A husk with the same ID again, and no turn.start since.
  rmSync(socket, { force: true });
  expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
  await relaySocket(socket);
  expect((await post(call)).status).toBe(403);
  expect(cp.mcpRequests).toHaveLength(1);
});

test("POST /mcp refuses a body over 1 MiB with 413, and a body that is not one JSON-RPC message, or that names huskId or turnId, with 400", async () => {
  const { cp, post, socket, toRunner } = await mcpSetup();
  await toRunner(turnStart("turn-1"));
  const sized = (bytes: number) => {
    const head =
      '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"pad":"';
    const tail = '"}}';
    return `${head}${"x".repeat(bytes - head.length - tail.length)}${tail}`;
  };
  expect(RELAY_MCP_MAX_BODY_BYTES).toBe(1024 * 1024);
  expect((await post(sized(RELAY_MCP_MAX_BODY_BYTES))).status).toBe(200);
  const big = await post(sized(RELAY_MCP_MAX_BODY_BYTES + 1));
  expect(big.status).toBe(413);
  expect(big.body.ok).toBe(false);
  // A chunked body has no Content-Length; the relay counts its bytes.
  const text = sized(RELAY_MCP_MAX_BODY_BYTES + 1);
  const chunked = await fetch("http://relay/mcp", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        const bytes = new TextEncoder().encode(text);
        for (let i = 0; i < bytes.length; i += 65536) {
          controller.enqueue(bytes.slice(i, i + 65536));
        }
        controller.close();
      },
    }),
    unix: socket,
  });
  expect(chunked.status).toBe(413);
  expect(cp.mcpRequests).toHaveLength(1);

  for (const body of [
    "not json",
    '[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]',
    '{"jsonrpc":"1.0","id":1,"method":"tools/list"}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/list","huskId":"husk-2"}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/list","turnId":"turn-9"}',
  ]) {
    const refused = await post(body);
    expect([body, refused.status]).toEqual([body, 400]);
    expect(refused.body.ok).toBe(false);
  }
  expect(cp.mcpRequests).toHaveLength(1);
  expect((await post("{}", "/other")).status).toBe(404);
});

test("POST /mcp sends the body's server on husk.mcp and a message without server, and refuses an unknown server with 400 and no frame (#920)", async () => {
  const { cp, wire, post, toRunner } = await mcpSetup();
  await toRunner(turnStart("turn-1"));
  const mcpFrames = () =>
    wire.state.framesFromHost.filter(
      (f): f is string => typeof f === "string" && f.includes('"husk.mcp"'),
    );

  // No server: the frame has no server, and the message is the body.
  const plain = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
  expect((await post(plain)).status).toBe(200);
  expect(cp.mcpRequests.at(-1)?.server).toBeUndefined();
  expect(Object.hasOwn(JSON.parse(mcpFrames().at(-1) ?? "{}"), "server")).toBe(
    false,
  );
  expect(mcpFrames().at(-1)?.endsWith(`,"message":${plain}}`)).toBe(true);

  // Each known server goes on husk.mcp, and message has no server. A
  // `__proto__` key in params stays in the frame.
  const known: McpServerName[] = ["hd", ...IntegrationNameSchema.options];
  for (const [index, server] of known.entries()) {
    const id = 10 + index;
    const params = '{"__proto__":{"x":1},"cursor":"c"}';
    const answer = await post(
      `{"jsonrpc":"2.0","id":${id},"server":"${server}","method":"tools/list","params":${params}}`,
    );
    expect([server, answer.status]).toEqual([server, 200]);
    const frame = mcpFrames().at(-1) ?? "";
    const sent = JSON.parse(frame) as {
      server?: unknown;
      message: Record<string, unknown>;
    };
    expect(sent.server).toBe(server);
    expect(Object.hasOwn(sent.message, "server")).toBe(false);
    expect(frame).toContain(
      `,"message":{"jsonrpc":"2.0","id":${id},"method":"tools/list","params":${params}}}`,
    );
    expect(cp.mcpRequests.at(-1)?.server).toBe(server);
    expect(cp.mcpRequests.at(-1)?.message).toEqual({
      jsonrpc: "2.0",
      id,
      method: "tools/list",
      // The fake control plane parses the frame, which drops `__proto__`.
      params: { cursor: "c" },
    });
  }
  // A notification with a server goes on too.
  expect(
    (
      await post(
        '{"jsonrpc":"2.0","method":"notifications/initialized","server":"amp"}',
      )
    ).status,
  ).toBe(200);
  expect(cp.mcpRequests.at(-1)?.server).toBe("amp");
  expect(cp.mcpRequests.at(-1)?.message).toEqual({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  const sentCount = cp.mcpRequests.length;
  const frameCount = mcpFrames().length;
  expect(sentCount).toBe(known.length + 2);

  // An unknown server, a server that is not a string, or another extra key
  // gets 400 and never reaches the control plane.
  for (const body of [
    '{"jsonrpc":"2.0","id":1,"method":"tools/list","server":"slack"}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/list","server":"HD"}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/list","server":""}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/list","server":null}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/list","server":["hd"]}',
    '{"jsonrpc":"2.0","method":"notifications/initialized","server":"slack"}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/list","server":"hd","extra":1}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/list","server":"hd","huskId":"husk-2"}',
  ]) {
    const refused = await post(body);
    expect([body, refused.status]).toEqual([body, 400]);
    expect(refused.body.ok).toBe(false);
  }
  expect(cp.mcpRequests).toHaveLength(sentCount);
  expect(mcpFrames()).toHaveLength(frameCount);
  // The control plane refused no frame, so the connection stays.
  expect(wire.invalid).toEqual([]);
  expect((await post(plain)).status).toBe(200);
});

test("a POST /mcp call waits for a reconnect and is sent again with its first turnId", async () => {
  const { agent, cp, wire, post, toRunner } = await mcpSetup();
  await toRunner(turnStart("turn-1"));
  wire.drop();
  await settle();
  const answer = post('{"jsonrpc":"2.0","id":7,"method":"tools/list"}');
  await Bun.sleep(100);
  expect(cp.mcpRequests).toEqual([]);
  const next = link(cp);
  expect((await agent.connect(next.hostEnd)).type).toBe("register.accepted");
  expect(await answer).toEqual({
    status: 200,
    body: {
      ok: true,
      answer: {
        jsonrpc: "2.0",
        id: 7,
        result: { tools: [{ name: "get_thread" }] },
      },
    },
  });
  expect(cp.mcpRequests.map((r) => r.turnId)).toEqual(["turn-1"]);
  expect(next.invalid).toEqual([]);
});

test("a POST /mcp call gets 503 unavailable after the timeout, and a late answer is dropped", async () => {
  expect(MCP_TIMEOUT_MS).toBe(60_000);
  const { wire, post, toRunner } = await mcpSetup({ mcpTimeoutMs: 300 });
  await toRunner(turnStart("turn-1"));
  wire.state.holdMcpResults = true;
  const started = Date.now();
  const late = await post('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  expect(late).toEqual({
    status: 503,
    body: {
      ok: false,
      error: {
        code: "unavailable",
        message: "The control plane did not answer in time.",
      },
    },
  });
  // The late answer finds no call, and the next call gets its own answer.
  wire.releaseMcpResults();
  await settle();
  const next = await post('{"jsonrpc":"2.0","id":2,"method":"tools/list"}');
  expect(next.status).toBe(200);
  expect(next.body.answer?.id).toBe(2);
  expect(wire.invalid).toEqual([]);
});

test("POST /mcp with the x-hd-turn-id header sends that turn with turnIdFrom husk, also when the host agent knows another turn or none, hd-mcp sends HD_TURN_ID, and two headers or a bad value get 400 and reach nothing (#618)", async () => {
  const { cp, wire, socket, toRunner, hdMcp } = await mcpSetup();
  const call = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
  const sent = () =>
    cp.mcpRequests.map((r) => [r.huskId, r.turnId, r.turnIdFrom]);

  // No turn runs that the host agent knows, but the husk names one; the
  // control plane checks it.
  const named = await hdMcp([], `${call}\n`, { HD_TURN_ID: "turn-5" });
  expect(named.code).toBe(0);
  expect(JSON.parse(named.stdout).result).toEqual({
    tools: [{ name: "get_thread" }],
  });
  expect(sent()).toEqual([["husk-1", "turn-5", "husk"]]);

  // With a running turn, the header still wins, and no header gives the
  // host agent's turn as before.
  await toRunner(turnStart("turn-1"));
  expect(
    (await hdMcp(["call", "get_thread"], "", { HD_TURN_ID: "turn-6" })).code,
  ).toBe(0);
  expect((await hdMcp(["call", "get_thread"])).code).toBe(0);
  // An empty HD_TURN_ID names no turn either.
  expect(
    (await hdMcp(["call", "get_thread"], "", { HD_TURN_ID: "" })).code,
  ).toBe(0);
  expect(sent().slice(1)).toEqual([
    ["husk-1", "turn-6", "husk"],
    ["husk-1", "turn-1", "host"],
    ["husk-1", "turn-1", "host"],
  ]);
  // The husk cannot set huskId in the body.
  const withHusk = await rawPost(
    socket,
    "/mcp",
    [["x-hd-turn-id", "turn-6"]],
    '{"jsonrpc":"2.0","id":1,"method":"tools/list","huskId":"husk-2"}',
  );
  expect(withHusk.status).toBe(400);

  // Two headers, or a value that is not an Id, get 400.
  for (const headers of [
    [
      ["x-hd-turn-id", "turn-1"],
      ["x-hd-turn-id", "turn-2"],
    ],
    [["x-hd-turn-id", ""]],
    [["x-hd-turn-id", "x".repeat(300)]],
  ] as [string, string][][]) {
    const refused = await rawPost(socket, "/mcp", headers, call);
    expect([headers, refused.status]).toEqual([headers, 400]);
    expect(refused.body.ok).toBe(false);
  }
  expect(cp.mcpRequests).toHaveLength(4);
  expect(wire.invalid).toEqual([]);
});

test("hd-mcp call sends one tools/call and prints its result, and a tool error, a JSON-RPC error, or a relay error exits with code 1", async () => {
  const { cp, toRunner, hdMcp } = await mcpSetup();
  const refused = await hdMcp(["call", "get_thread", '{"threadId":"t-1"}']);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("no-active-turn");

  await toRunner(turnStart("turn-1"));
  const ran = await hdMcp(["call", "get_thread", '{"threadId":"t-1"}']);
  expect(ran.code).toBe(0);
  expect(JSON.parse(ran.stdout)).toEqual({
    content: [{ type: "text", text: "ran get_thread" }],
    isError: false,
  });
  expect(cp.mcpRequests.at(-1)?.message).toEqual({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "get_thread", arguments: { threadId: "t-1" } },
  });
  const withServer = await hdMcp(["--server", "hd", "call", "list_projects"]);
  expect(withServer.code).toBe(0);
  expect(cp.mcpRequests.at(-1)?.message).toMatchObject({
    params: { name: "list_projects", arguments: {} },
  });

  const toolError = await hdMcp(["call", "fails"]);
  expect(toolError.code).toBe(1);
  expect(JSON.parse(toolError.stdout).isError).toBe(true);
  const rpcError = await hdMcp(["call", "boom"]);
  expect(rpcError.code).toBe(1);
  expect(rpcError.stderr).toContain("bad");
  const badJson = await hdMcp(["call", "get_thread", "{"]);
  expect(badJson.code).toBe(2);
});

test("hd-mcp --server accepts only hd, and a relay error answers a request with a JSON-RPC error", async () => {
  const { cp, hdMcp } = await mcpSetup();
  for (const args of [["--server", "github"], ["--server"], ["nope"]]) {
    const run = await hdMcp(args, '{"jsonrpc":"2.0","id":1,"method":"x"}\n');
    expect([args, run.code]).toEqual([args, 2]);
    expect(run.stdout).toBe("");
  }
  expect(cp.mcpRequests).toEqual([]);
  // No turn runs, so the relay answers 403, and the client gets an error answer.
  const served = await hdMcp(
    ["--server", "hd"],
    '{"jsonrpc":"2.0","id":"a","method":"tools/list"}\n{"jsonrpc":"2.0","id":42,"method":"tools/list"}\n',
  );
  expect(served.code).toBe(0);
  const refusals = served.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  // Each error answer keeps its request's ID, a string or a number.
  const error = {
    code: -32000,
    message: "no-active-turn: No turn is running in this husk.",
  };
  expect(refusals).toHaveLength(2);
  expect(refusals).toContainEqual({ jsonrpc: "2.0", id: "a", error });
  expect(refusals).toContainEqual({ jsonrpc: "2.0", id: 42, error });
});

test("installHuskFiles installs hd-mcp in /opt, and /usr/local/bin/hd-mcp runs it with node", async () => {
  const driver = new FakeDriver();
  await installHuskFiles(driver, "husk-1", { hasRepo: true });
  const installed = (path: string) =>
    driver.execs.find((e) => e.command[4] === path);
  const script = installed(HUSK_FILES.hdMcp);
  expect(script?.options.stdin).toBe(
    await Bun.file(join(HUSK_DIR, "hd-mcp.mjs")).text(),
  );
  expect(script?.command.at(-1)).toBe("644");
  const wrapper = installed(HUSK_FILES.hdMcpCommand);
  expect(HUSK_FILES.hdMcpCommand).toBe("/usr/local/bin/hd-mcp");
  expect(wrapper?.options.stdin).toBe(
    `#!/bin/sh\nexec node ${HUSK_FILES.hdMcp} "$@"\n`,
  );
  expect(wrapper?.command.at(-1)).toBe("755");
});

test("the turn of husk.mcp follows turn.start, clears at the turn's end, and after a channel reopen comes from the new turn.start or turn.resume, and the relayed bytes do not change", async () => {
  const { cp, wire, runner, runners, events, post, toRunner } =
    await mcpSetup();
  const call = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
  const turnOf = async () => {
    const { status } = await post(call);
    return status === 200 ? cp.mcpRequests.at(-1)?.turnId : status;
  };
  const text = new TextDecoder();
  const encode = (value: string) => new TextEncoder().encode(value);

  // Lines split across chunks, in both directions, reach the other side
  // byte for byte, and the host agent still reads them.
  const toRunnerText = `${JSON.stringify(turnStart("turn-1"))}\n{"type":"turn.ack","turnId":"turn-0"}\nnot json\n`;
  for (let i = 0; i < toRunnerText.length; i += 7) {
    events.write(encode(toRunnerText.slice(i, i + 7)));
  }
  await settle();
  expect(runner.written.map((b) => text.decode(b)).join("")).toBe(toRunnerText);
  expect(await turnOf()).toBe("turn-1");

  let gotFromRunner = "";
  events.onData = (data) => {
    gotFromRunner += text.decode(data);
  };
  const ended = JSON.stringify({
    type: "turn.ended",
    turnId: "turn-1",
    outcome: { status: "completed" },
  });
  const fromRunnerText = `{"type":"turn.event","turnId":"turn-1","seq":1,"event":{"type":"x"}}\n${ended}\n`;
  for (let i = 0; i < fromRunnerText.length; i += 5) {
    runner.emit(fromRunnerText.slice(i, i + 5));
  }
  await settle();
  expect(gotFromRunner).toBe(fromRunnerText);
  // The turn ended, so the next call sends no husk.mcp and no turnId.
  const sent = cp.mcpRequests.length;
  expect(await turnOf()).toBe(403);
  expect(cp.mcpRequests).toHaveLength(sent);

  // The next turn.start gives the next turn.
  await toRunner(turnStart("turn-2"));
  expect(await turnOf()).toBe("turn-2");

  // The channel closes before the host agent sees the end of turn-2.
  // Each reopened channel's turn.start or turn.resume gives the turn.
  const reopen = async (line: object) => {
    const channel = cp.openStream("chocolate", {
      kind: "agent-events",
      huskId: "husk-1",
    });
    await settle();
    channel.write(encode(`${JSON.stringify(line)}\n`));
    await settle();
    return channel;
  };
  events.close();
  await settle();
  const second = await reopen(turnStart("turn-3"));
  expect(runners).toHaveLength(2);
  expect(await turnOf()).toBe("turn-3");
  second.close();
  await settle();
  const third = await reopen({
    type: "turn.resume",
    turns: [{ turnId: "turn-4", afterSeq: 0 }],
  });
  expect(await turnOf()).toBe("turn-4");
  third.close();
  await settle();
  const fourth = await reopen({ type: "turn.resume", turns: [] });
  expect(await turnOf()).toBe(403);
  fourth.write(encode(`${JSON.stringify(turnStart("turn-5"))}\n`));
  await settle();
  expect(await turnOf()).toBe("turn-5");

  // Every husk.mcp frame carries the turn that the control plane started.
  const turnIds = wire.state.framesFromHost
    .filter((f): f is string => typeof f === "string")
    .map((f) => JSON.parse(f))
    .filter((m) => m.type === "husk.mcp")
    .map((m) => m.turnId);
  expect(turnIds).toEqual(["turn-1", "turn-2", "turn-3", "turn-4", "turn-5"]);
  expect(wire.invalid).toEqual([]);
});

test("a notification to POST /mcp during a turn gets 200 and its accepted answer", async () => {
  const { cp, post, toRunner } = await mcpSetup();
  await toRunner(turnStart("turn-1"));
  expect(
    await post('{"jsonrpc":"2.0","method":"notifications/initialized"}'),
  ).toEqual({ status: 200, body: { ok: true, accepted: true } });
  expect(cp.mcpRequests.map((r) => [r.turnId, r.message])).toEqual([
    ["turn-1", { jsonrpc: "2.0", method: "notifications/initialized" }],
  ]);
});

// hd-wake (#771, W6)

/**
 * Answers `husk.wake` as the control plane does (#813): only the threads of
 * husk-1 (its own thread, or the subthread `sub-1`), and at most
 * `HUSK_WAKES_PER_HOUR` wakes of the husk. The server tests check the real
 * rules; this fake lets the husk side see each answer.
 */
function serverWakes() {
  let queued = 0;
  return (wake: HuskWake): HuskWakeResult["response"] => {
    if (
      wake.huskId !== "husk-1" ||
      (wake.threadId !== null && !["thread-1", "sub-1"].includes(wake.threadId))
    ) {
      return {
        ok: false,
        error: {
          code: "not-allowed",
          message: "hd-wake --thread takes only a subthread of this husk.",
        },
      };
    }
    if (queued >= HUSK_WAKES_PER_HOUR) {
      return {
        ok: false,
        error: { code: "rate-limited", message: "30 wakes in the last hour." },
      };
    }
    queued++;
    return { ok: true, turnId: `wake-turn-${queued}` };
  };
}

/** Waits until `check` is true, and throws after 5 seconds. */
async function waitFor(check: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await Bun.sleep(10);
  }
}

test("hd-wake from a background process after its turn ended queues one husk.wake with the husk's ID and a new wakeId, and sends no turn and no token", async () => {
  const { cp, wire, socket, toRunner, fromRunner } = await mcpSetup({
    wake: serverWakes(),
  });
  await toRunner(turnStart("turn-1"));
  const dir = mkdtempSync(join(tmpdir(), "hd-wake-"));
  tempDirs.push(dir);
  const out = join(dir, "out");
  // The turn starts a job in the background and ends. The job runs hd-wake
  // at its end, with the turn's environment.
  const shell = Bun.spawn(
    [
      "sh",
      "-c",
      `(sleep 0.3; node "$1" "done:" "12 tests pass" >"$2" 2>&1) &`,
      "sh",
      join(HUSK_DIR, "hd-wake.mjs"),
      out,
    ],
    {
      env: {
        ...withoutHdIds(process.env),
        HD_RELAY_SOCKET: socket,
        HD_TURN_ID: "turn-1",
        GH_TOKEN: "test-token-not-real",
      },
    },
  );
  expect(await shell.exited).toBe(0);
  await fromRunner({
    type: "turn.ended",
    turnId: "turn-1",
    outcome: { status: "completed" },
  });
  expect(cp.wakeRequests).toEqual([]);

  await waitFor(
    () => existsSync(out) && readFileSync(out, "utf8") !== "",
    "hd-wake output",
  );
  expect(readFileSync(out, "utf8")).toBe("wake-turn-1\n");
  expect(cp.wakeRequests).toHaveLength(1);
  const [wake] = cp.wakeRequests as [HuskWake];
  expect(wake).toEqual({
    type: "husk.wake",
    requestId: wake.requestId,
    huskId: "husk-1",
    wakeId: wake.wakeId,
    threadId: null,
    text: "done: 12 tests pass",
  });
  expect(wake.wakeId).toMatch(/^[0-9a-f-]{36}$/);
  const frames = wire.state.framesFromHost.filter(
    (f): f is string => typeof f === "string" && f.includes('"husk.wake"'),
  );
  expect(frames).toHaveLength(1);
  for (const leak of ["turn-1", "test-token-not-real", "turnId"]) {
    expect(frames[0]).not.toContain(leak);
  }
  expect(wire.invalid).toEqual([]);
});

test("hd-wake --thread sends the thread unchanged, HD_THREAD_ID is the default, and a thread outside the husk gets 403 not-allowed and exit code 1", async () => {
  const { cp, post, hdWake } = await mcpSetup({ wake: serverWakes() });

  expect(await hdWake(["--thread", "sub-1", "built"])).toEqual({
    stdout: "wake-turn-1\n",
    stderr: "",
    code: 0,
  });
  // A background process of a subthread's turn has its HD_THREAD_ID.
  expect((await hdWake(["built"], { HD_THREAD_ID: "sub-1" })).code).toBe(0);
  // --thread wins over HD_THREAD_ID.
  expect(
    (await hdWake(["--thread", "thread-1", "x"], { HD_THREAD_ID: "sub-1" }))
      .code,
  ).toBe(0);
  expect((await hdWake(["no thread"])).code).toBe(0);
  expect(cp.wakeRequests.map((w) => [w.huskId, w.threadId])).toEqual([
    ["husk-1", "sub-1"],
    ["husk-1", "sub-1"],
    ["husk-1", "thread-1"],
    ["husk-1", null],
  ]);

  const outside = await hdWake(["--thread", "thread-of-husk-2", "x"]);
  expect(outside.code).toBe(1);
  expect(outside.stdout).toBe("");
  expect(outside.stderr).toBe(
    "hd-wake: not-allowed: hd-wake --thread takes only a subthread of this husk.\n",
  );
  expect(
    await post('{"text":"x","threadId":"thread-of-husk-2"}', "/wake"),
  ).toEqual({
    status: 403,
    body: {
      ok: false,
      error: {
        code: "not-allowed",
        message: "hd-wake --thread takes only a subthread of this husk.",
      },
    },
  });
  expect(cp.wakeRequests.at(-1)?.threadId).toBe("thread-of-husk-2");
  expect(cp.wakeRequests.at(-1)?.huskId).toBe("husk-1");
});

test("hd-wake over the rate limit gets 429 rate-limited and exit code 1", async () => {
  expect(HUSK_WAKES_PER_HOUR).toBe(30);
  const { cp, post, hdWake } = await mcpSetup({ wake: serverWakes() });
  for (let i = 0; i < HUSK_WAKES_PER_HOUR; i++) {
    expect((await post(`{"text":"w${i}"}`, "/wake")).status).toBe(200);
  }
  const over = await hdWake(["one more"]);
  expect(over).toEqual({
    stdout: "",
    stderr: "hd-wake: rate-limited: 30 wakes in the last hour.\n",
    code: 1,
  });
  expect(await post('{"text":"x"}', "/wake")).toEqual({
    status: 429,
    body: {
      ok: false,
      error: { code: "rate-limited", message: "30 wakes in the last hour." },
    },
  });
  expect(cp.wakeRequests).toHaveLength(HUSK_WAKES_PER_HOUR + 2);
});

test("POST /wake refuses a body over 1 MiB with 413, and a body that is not valid, or that names huskId or wakeId, with 400; hd-wake with no text exits with code 2", async () => {
  const { cp, post, hdWake } = await mcpSetup({ wake: serverWakes() });
  expect(RELAY_WAKE_MAX_BODY_BYTES).toBe(1024 * 1024);
  const big = await post(
    JSON.stringify({ text: "x".repeat(RELAY_WAKE_MAX_BODY_BYTES) }),
    "/wake",
  );
  expect(big.status).toBe(413);
  for (const body of [
    "not json",
    "{}",
    '{"text":""}',
    `{"text":"${"x".repeat(HUSK_WAKE_MAX_TEXT + 1)}"}`,
    '{"text":"x","huskId":"husk-2"}',
    '{"text":"x","wakeId":"00000000-0000-4000-8000-000000000000"}',
    '{"text":"x","threadId":null}',
  ]) {
    const refused = await post(body, "/wake");
    expect([body.slice(0, 60), refused.status]).toEqual([
      body.slice(0, 60),
      400,
    ]);
    expect(refused.body.ok).toBe(false);
  }
  for (const args of [
    [],
    ["--thread"],
    ["--thread", "sub-1"],
    ["  "].slice(1),
  ]) {
    expect((await hdWake(args)).code).toBe(2);
  }
  expect(cp.wakeRequests).toEqual([]);
  expect((await post('{"text":"x"}', "/wake")).status).toBe(200);
});

test("POST /mcp and POST /wake give the same 400 answers as before the shared parse (#918)", async () => {
  const { cp, post } = await mcpSetup({ wake: serverWakes() });
  const notJson = {
    status: 400,
    body: {
      ok: false,
      error: { code: "unavailable", message: "The body is not JSON." },
    },
  };
  expect(await post("not json")).toEqual(notJson);
  expect(await post("not json", "/wake")).toEqual(notJson);
  const mcp = await post("[]");
  expect(mcp.status).toBe(400);
  expect(mcp.body.ok).toBe(false);
  expect(mcp.body.error?.code).toBe("unavailable");
  expect(mcp.body.error?.message).toStartWith(
    "The body is not one JSON-RPC message: ",
  );
  const wake = await post("{}", "/wake");
  expect(wake.status).toBe(400);
  expect(wake.body.ok).toBe(false);
  expect(wake.body.error?.code).toBe("unavailable");
  expect(wake.body.error?.message).toStartWith("The wake is not valid: ");
  expect(cp.mcpRequests).toEqual([]);
  expect(cp.wakeRequests).toEqual([]);
});

test("a POST /wake waits for a reconnect and goes again with its first wakeId; after the timeout it gets 503 and never goes after a later reconnect", async () => {
  expect(WAKE_TIMEOUT_MS).toBe(60_000);
  let answer = false;
  const { agent, cp, wire, post } = await mcpSetup({
    wake: (wake) => (answer ? serverWakes()(wake) : undefined),
    wakeTimeoutMs: 500,
  });
  // No answer: the control plane got it, then the connection drops.
  const first = post('{"text":"done"}', "/wake");
  await waitFor(() => cp.wakeRequests.length === 1, "the first send");
  wire.drop();
  await settle();
  answer = true;
  const next = link(cp);
  expect((await agent.connect(next.hostEnd)).type).toBe("register.accepted");
  expect(await first).toEqual({
    status: 200,
    body: { ok: true, turnId: "wake-turn-1" },
  });
  const [sent, again] = cp.wakeRequests as [HuskWake, HuskWake];
  expect(again).toEqual(sent);

  // The connection is down until after the timeout.
  next.drop();
  await settle();
  const started = Date.now();
  const late = await post('{"text":"too late"}', "/wake");
  expect(Date.now() - started).toBeGreaterThanOrEqual(450);
  expect(late).toEqual({
    status: 503,
    body: {
      ok: false,
      error: {
        code: "unavailable",
        message: "The control plane did not answer in time.",
      },
    },
  });
  const last = link(cp);
  expect((await agent.connect(last.hostEnd)).type).toBe("register.accepted");
  await settle();
  expect(cp.wakeRequests.map((w) => w.text)).toEqual(["done", "done"]);
});

test("installHuskFiles installs the gh wrapper in /opt, and /usr/local/bin/gh runs it with node (#269)", async () => {
  const driver = new FakeDriver();
  await installHuskFiles(driver, "husk-1", { hasRepo: true });
  const installed = (path: string) =>
    driver.execs.find((e) => e.command[4] === path);
  const script = installed(HUSK_FILES.gh);
  expect(script?.options.stdin).toBe(
    await Bun.file(join(HUSK_DIR, "gh.mjs")).text(),
  );
  expect(script?.command.at(-1)).toBe("644");
  const wrapper = installed(HUSK_FILES.ghCommand);
  expect(HUSK_FILES.ghCommand).toBe("/usr/local/bin/gh");
  expect(wrapper?.options.stdin).toBe(
    `#!/bin/sh\nexec node ${HUSK_FILES.gh} "$@"\n`,
  );
  expect(wrapper?.command.at(-1)).toBe("755");
});

test("installHuskFiles installs hd-wake in /opt, and /usr/local/bin/hd-wake runs it with node", async () => {
  const driver = new FakeDriver();
  await installHuskFiles(driver, "husk-1", { hasRepo: true });
  const installed = (path: string) =>
    driver.execs.find((e) => e.command[4] === path);
  const script = installed(HUSK_FILES.hdWake);
  expect(script?.options.stdin).toBe(
    await Bun.file(join(HUSK_DIR, "hd-wake.mjs")).text(),
  );
  expect(script?.command.at(-1)).toBe("644");
  const wrapper = installed(HUSK_FILES.hdWakeCommand);
  expect(HUSK_FILES.hdWakeCommand).toBe(HD_WAKE_PATH);
  expect(HD_WAKE_PATH).toBe("/usr/local/bin/hd-wake");
  expect(wrapper?.options.stdin).toBe(
    `#!/bin/sh\nexec node ${HUSK_FILES.hdWake} "$@"\n`,
  );
  expect(wrapper?.command.at(-1)).toBe("755");
});
