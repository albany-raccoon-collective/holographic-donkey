import {
  type EnvEntry,
  formatEnvFile,
  HD_WAKE_PATH,
  HUSK_ENV_PATH,
  PORTAL_URL_PATH,
  type Project,
  THREAD_ID_PATH,
} from "@holographic-donkey/protocol";
import ampShim from "../../../husk/amp.mjs" with { type: "text" };
import connectScript from "../../../husk/connect.mjs" with { type: "text" };
import ghWrapperScript from "../../../husk/gh.mjs" with { type: "text" };
import gitCredentialHelper from "../../../husk/git-credential-holographic-donkey.mjs" with {
  type: "text",
};
import hdMcpScript from "../../../husk/hd-mcp.mjs" with { type: "text" };
import hdWakeScript from "../../../husk/hd-wake.mjs" with { type: "text" };
import managedClaudeMd from "../../../husk/managed-claude.md" with {
  type: "text",
};
import managedClaudeMdNoRepo from "../../../husk/managed-claude-no-repo.md" with {
  type: "text",
};
import relayBridge from "../../../husk/relay-bridge.mjs" with { type: "text" };
import { bundleHdServices } from "./bundle.ts" with { type: "macro" };
import { type HuskDriver, outputError } from "./driver.ts";

// The scripts in husk/ travel inside the host agent's binary, and the host
// agent installs them in each husk at spawn, so a husk always runs the
// scripts that match its host agent.

/** Where the host agent installs the husk scripts. */
export const HUSK_FILES_DIR = "/opt/holographic-donkey";
/** Where the project's repo is cloned. The agent runner works there. */
export const REPO_DIR = "/workspace/repo";
/** Where a subthread makes its git worktree, as `<WORKTREES_DIR>/<thread id>`. */
export const WORKTREES_DIR = "/workspace/worktrees";

export const HUSK_FILES = {
  relayBridge: `${HUSK_FILES_DIR}/relay-bridge.mjs`,
  connect: `${HUSK_FILES_DIR}/connect.mjs`,
  gitCredentialHelper: `${HUSK_FILES_DIR}/git-credential-holographic-donkey.mjs`,
  hdServices: `${HUSK_FILES_DIR}/hd-services.mjs`,
  /** The command that Claude Code and a terminal user run. */
  hdServicesCommand: "/usr/local/bin/hd-services",
  amp: `${HUSK_FILES_DIR}/amp.mjs`,
  /** The `amp` shim (#154): maps `amp orb service(s)` to hd-services. */
  ampCommand: "/usr/local/bin/amp",
  hdMcp: `${HUSK_FILES_DIR}/hd-mcp.mjs`,
  /**
   * `hd-mcp` (#369): the control plane's MCP tools through the relay. The
   * agent runner's `--mcp-config` runs it, and a terminal user can run
   * `hd-mcp call`.
   */
  hdMcpCommand: "/usr/local/bin/hd-mcp",
  hdWake: `${HUSK_FILES_DIR}/hd-wake.mjs`,
  /**
   * `hd-wake` (#771, W6): queues a wake turn in a thread of this husk through
   * the relay's `POST /wake`. Any process can run it, also after its turn.
   */
  hdWakeCommand: HD_WAKE_PATH,
  gh: `${HUSK_FILES_DIR}/gh.mjs`,
  /**
   * The `gh` wrapper (#269): gets the turn's GitHub token from the relay for
   * each command, and runs the real `/usr/bin/gh` with it. It is earlier in
   * PATH than `/usr/bin`.
   */
  ghCommand: "/usr/local/bin/gh",
  /**
   * Claude Code's managed policy CLAUDE.md on Linux. Claude Code loads it in
   * every session before the user and project files, and
   * `claudeMdExcludes` cannot skip it. It is root's, mode 0644, so `husk`
   * cannot change it. Each husk tool adds its own section in
   * husk/managed-claude.md, or in husk/managed-claude-no-repo.md for a
   * project with no repo (#1032).
   */
  managedClaudeMd: "/etc/claude-code/CLAUDE.md",
  /**
   * opencode's managed config on Linux (#1065). It wins over the user and
   * project config. It is MANAGED_OPENCODE_CONFIG: no update check, no
   * sharing, no title request, and `instructions` names
   * `managedOpencodeAgentsMd`. Root's, mode 0644.
   */
  managedOpencodeConfig: "/etc/opencode/opencode.json",
  /** The managed instructions of opencode: the text of the managed CLAUDE.md (#1065). */
  managedOpencodeAgentsMd: "/etc/opencode/AGENTS.md",
  /**
   * The managed instructions of pi: the text of the managed CLAUDE.md
   * (#1065). pi has no managed config folder, so the pi harness (#1069)
   * gives it this file.
   */
  managedPiAgentsMd: "/etc/pi/AGENTS.md",
  /**
   * An empty root file in a husk of a project with no repo (#1032). Only a
   * spawn writes it, so a template never has it. husk/backup.mjs then backs
   * up the files of the work directories, and husk/gh.mjs asks for no token.
   * The same path is in those two scripts.
   */
  noRepoMarker: `${HUSK_FILES_DIR}/no-repo`,
};

/** husk/services/hd-services.ts and its YAML parser in one Node script, made at build time. */
export const HD_SERVICES_SCRIPT: string = bundleHdServices();
const HD_SERVICES_WRAPPER = `#!/bin/sh
exec node ${HUSK_FILES.hdServices} "$@"
`;

const AMP_WRAPPER = `#!/bin/sh
exec node ${HUSK_FILES.amp} "$@"
`;

const HD_MCP_WRAPPER = `#!/bin/sh
exec node ${HUSK_FILES.hdMcp} "$@"
`;

const HD_WAKE_WRAPPER = `#!/bin/sh
exec node ${HUSK_FILES.hdWake} "$@"
`;

const GH_WRAPPER = `#!/bin/sh
exec node ${HUSK_FILES.gh} "$@"
`;

/** Every file installHuskFiles writes, with its text and mode. All are root's. */
const INSTALLED_FILES: [path: string, text: string, mode: string][] = [
  [HUSK_FILES.relayBridge, relayBridge, "755"],
  [HUSK_FILES.connect, connectScript, "755"],
  [HUSK_FILES.gitCredentialHelper, gitCredentialHelper, "755"],
  [HUSK_FILES.hdServices, HD_SERVICES_SCRIPT, "644"],
  [HUSK_FILES.hdServicesCommand, HD_SERVICES_WRAPPER, "755"],
  [HUSK_FILES.amp, ampShim, "644"],
  [HUSK_FILES.ampCommand, AMP_WRAPPER, "755"],
  [HUSK_FILES.hdMcp, hdMcpScript, "644"],
  [HUSK_FILES.hdMcpCommand, HD_MCP_WRAPPER, "755"],
  [HUSK_FILES.hdWake, hdWakeScript, "644"],
  [HUSK_FILES.hdWakeCommand, HD_WAKE_WRAPPER, "755"],
  [HUSK_FILES.gh, ghWrapperScript, "644"],
  [HUSK_FILES.ghCommand, GH_WRAPPER, "755"],
];

/** The managed CLAUDE.md of a husk, with or without a repo (#1032). */
export function managedClaudeMdFor(hasRepo: boolean): string {
  return hasRepo ? managedClaudeMd : managedClaudeMdNoRepo;
}

/**
 * opencode's managed config (#1065), written as JSON to
 * `HUSK_FILES.managedOpencodeConfig`. opencode 1.19.6 has no key only for
 * the title request: the session asks the `title` agent for a title, and
 * skips the request when that agent is disabled.
 */
export const MANAGED_OPENCODE_CONFIG = {
  $schema: "https://opencode.ai/config.json",
  /** No update check and no update notice. */
  autoupdate: false,
  /** No session is shared, also not with `/share`. */
  share: "disabled",
  agent: { title: { disable: true } },
  instructions: [HUSK_FILES.managedOpencodeAgentsMd],
} as const;

/**
 * The managed files of a husk, with or without a repo, all root's and mode
 * 0644: the managed CLAUDE.md (#1032), and the managed config and
 * instructions of opencode and pi (#1065). The instructions of all three
 * tools have the same text.
 */
export function managedFilesFor(
  hasRepo: boolean,
): [path: string, text: string, mode: string][] {
  const instructions = managedClaudeMdFor(hasRepo);
  return [
    [HUSK_FILES.managedClaudeMd, instructions, "644"],
    [
      HUSK_FILES.managedOpencodeConfig,
      `${JSON.stringify(MANAGED_OPENCODE_CONFIG, null, 2)}\n`,
      "644",
    ],
    [HUSK_FILES.managedOpencodeAgentsMd, instructions, "644"],
    [HUSK_FILES.managedPiAgentsMd, instructions, "644"],
  ];
}

/** How long a spawn waits for husk's systemd user manager after it turns on linger. */
export const USER_MANAGER_WAIT_SECONDS = 10;

// Turns on linger for husk, so its systemd user manager runs with no login
// and its service units start at boot. Then waits for the manager.
const LINGER_SCRIPT = `set -eu
loginctl enable-linger husk
unit="user@$(id -u husk).service"
for _ in $(seq $(($1 * 10))); do
  if [ "$(systemctl is-active "$unit")" = active ]; then exit 0; fi
  sleep 0.1
done
echo "$unit did not start within $1 s" >&2
exit 1`;

// Makes /workspace root's, mode 0755, and checks that the repo and the
// worktrees directory in it are real directories (#653). systemd follows a
// symlink in ReadWritePaths=, so if husk could replace /workspace/repo or
// /workspace/worktrees with a link, the agent runner, which can become uid 0,
// could write the link's target. Only the owner of /workspace can replace
// them. The script makes /workspace root's before it checks the two paths,
// so husk cannot swap a path after its check. It creates a missing worktrees
// directory as husk's: a base VM older than #649 has none. A symlink or a
// file at one of the paths fails the step, because only hostile or broken
// code in the husk puts one there. The arguments are /workspace, the repo,
// and the worktrees directory.
export const WORKSPACE_SCRIPT = `set -eu
ws=$1 repo=$2 worktrees=$3
real_dir() {
  if [ -L "$1" ]; then echo "$1 is a symlink" >&2; exit 1; fi
  if [ ! -d "$1" ]; then echo "$1 is not a directory" >&2; exit 1; fi
}
real_dir "$ws"
chown root:root -- "$ws"
chmod 755 -- "$ws"
real_dir "$repo"
if [ ! -L "$worktrees" ] && [ ! -e "$worktrees" ]; then
  mkdir -m 755 -- "$worktrees"
  chown husk:husk -- "$worktrees"
fi
real_dir "$worktrees"`;

/** The parent of REPO_DIR and WORKTREES_DIR. It belongs to root (#653). */
export const WORKSPACE_DIR = "/workspace";

/**
 * Makes `WORKSPACE_DIR` root's and checks REPO_DIR and WORKTREES_DIR with
 * WORKSPACE_SCRIPT, as root. It fails if one of them is a symlink or not a
 * directory.
 */
export async function secureWorkspace(
  driver: HuskDriver,
  huskId: string,
): Promise<void> {
  const output = await driver.exec(
    huskId,
    [
      "bash",
      "-c",
      WORKSPACE_SCRIPT,
      "bash",
      WORKSPACE_DIR,
      REPO_DIR,
      WORKTREES_DIR,
    ],
    { user: "root", timeoutMs: 30_000 },
  );
  if (output.exitCode !== 0) {
    throw new Error(`securing ${WORKSPACE_DIR} failed: ${outputError(output)}`);
  }
}

/**
 * Secures `/workspace` (secureWorkspace), installs the husk scripts and the
 * managed files (managedFilesFor), makes git use the credential helper for github.com, and
 * starts husk's systemd user manager for hd-services. Spawn does this, not
 * build-base.sh, so a template from an older base VM gets them too. Spawn
 * and the template build run it before the clone and the restore. With
 * `hasRepo: false` (#1032), it installs the managed instructions of a husk
 * with no repo and the marker `HUSK_FILES.noRepoMarker`.
 */
export async function installHuskFiles(
  driver: HuskDriver,
  huskId: string,
  { hasRepo }: { hasRepo: boolean },
): Promise<void> {
  await secureWorkspace(driver, huskId);
  const files: [path: string, text: string, mode: string][] = [
    ...INSTALLED_FILES,
    ...managedFilesFor(hasRepo),
  ];
  if (!hasRepo) files.push([HUSK_FILES.noRepoMarker, "", "644"]);
  for (const [path, text, mode] of files) {
    await run(
      driver,
      huskId,
      "root",
      [
        "sh",
        "-c",
        'mkdir -p "$(dirname "$1")" && cat > "$1" && chmod "$2" "$1"',
        "sh",
        path,
        mode,
      ],
      text,
    );
  }
  await run(driver, huskId, "root", [
    "bash",
    "-c",
    LINGER_SCRIPT,
    "bash",
    String(USER_MANAGER_WAIT_SECONDS),
  ]);
  await run(driver, huskId, "root", [
    "git",
    "config",
    "--system",
    "credential.https://github.com.helper",
    HUSK_FILES.gitCredentialHelper,
  ]);
  await run(driver, huskId, "root", [
    "git",
    "config",
    "--system",
    "credential.https://github.com.useHttpPath",
    "true",
  ]);
}

// Clones the repo, or brings a template's clone up to date. The token comes
// on stdin and goes to git as an HTTP header through GIT_CONFIG_* variables,
// so it is in no process's arguments, on the host or in the husk, and git
// does not save it. `credential.helper=` keeps the husk's helper out of it.
const CLONE_SCRIPT = `set -euo pipefail
repo=$1 branch=$2 dir=$3
IFS= read -r auth || true
export GIT_CONFIG_COUNT=2
export GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0=
export GIT_CONFIG_KEY_1=http.https://github.com/.extraHeader GIT_CONFIG_VALUE_1=
if [ -n "$auth" ]; then GIT_CONFIG_VALUE_1="Authorization: Basic $auth"; fi
if [ -d "$dir/.git" ]; then
  cd "$dir"
  git fetch --quiet -- origin "$branch"
  git checkout --quiet --force -B "$branch" FETCH_HEAD --
else
  git clone --quiet --branch="$branch" -- "https://github.com/$repo.git" "$dir"
fi`;

/** A project that has a repo and a base branch. */
export type ProjectWithRepo<P extends Pick<Project, "repo" | "baseBranch">> =
  P & { repo: string; baseBranch: string };

/**
 * Gives the project back if it has a repo, and throws if it has none. Only
 * a project with a repo has a clone and a template build (#1032).
 */
export function requireRepo<
  P extends Pick<Project, "id" | "repo" | "baseBranch">,
>(project: P): ProjectWithRepo<P> {
  if (project.repo === null || project.baseBranch === null) {
    throw new Error(noRepoMessage(project.id));
  }
  return project as ProjectWithRepo<P>;
}

/** The error of a job that needs a repo, for a project with no repo (#1032). */
export const noRepoMessage = (projectId: string): string =>
  `project-has-no-repo: project ${projectId} has no repo, so it has no clone and no template build`;

/**
 * Clones the project's repo into REPO_DIR as the husk user, with a token the
 * control plane gave for this clone only. Without a token, clones anonymously.
 */
export async function cloneRepo(
  driver: HuskDriver,
  huskId: string,
  project: { repo: string; baseBranch: string },
  token?: string,
): Promise<void> {
  if (project.baseBranch.startsWith("-")) {
    throw new Error(
      `the base branch ${project.baseBranch} is not a branch name`,
    );
  }
  const output = await driver.exec(
    huskId,
    [
      "bash",
      "-c",
      CLONE_SCRIPT,
      "bash",
      project.repo,
      project.baseBranch,
      REPO_DIR,
    ],
    {
      user: "husk",
      stdin: `${token ? btoa(`x-access-token:${token}`) : ""}\n`,
      timeoutMs: 10 * 60_000,
    },
  );
  if (output.exitCode !== 0) {
    throw new Error(`cloning ${project.repo} failed: ${outputError(output)}`);
  }
}

/**
 * Sets the husk user's global git `user.name` and `user.email` from the
 * GitHub login that the husk pushes as. The email is the login's GitHub
 * noreply address, so no real address goes into a husk. The values are
 * arguments to git, not shell text.
 */
export async function setGitIdentity(
  driver: HuskDriver,
  huskId: string,
  login: string,
): Promise<void> {
  const email = `${login}@users.noreply.github.com`;
  for (const [key, value] of [
    ["user.name", login],
    ["user.email", email],
  ] as const) {
    const output = await driver.exec(
      huskId,
      ["git", "config", "--global", key, value],
      { user: "husk", timeoutMs: 30_000 },
    );
    if (output.exitCode !== 0) {
      throw new Error(
        `setting git ${key} to the GitHub identity failed: ${outputError(output)}`,
      );
    }
  }
}

// Replaces the env file as the husk user, so the file belongs to husk:husk.
// The text comes on stdin. mktemp makes a new 0600 file next to the target,
// and `mv -T` renames it over the target, so a reader never sees half a file
// and a directory at the target fails the write.
const WRITE_ENV_SCRIPT = `set -eu
umask 077
tmp=$(mktemp "$1.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
chmod 600 "$tmp"
mv -fT "$tmp" "$1"`;

/**
 * How long a write or a delete of an env file may take: the husk's
 * `HUSK_ENV_PATH`, and a build VM's setup env file and its delete before the
 * save. A hung `incus exec`, or a process in the VM that stops the script,
 * then fails the step instead of holding the job and the husk's lock.
 */
export const ENV_FILE_TIMEOUT_MS = 30_000;

/**
 * Writes `HUSK_ENV_PATH` in the husk with `formatEnvFile(entries)`, owner
 * husk:husk, mode 0600. With no entries, the file has only its header, so a
 * removed secret leaves the husk. The values go on stdin only, and an error
 * names the step, never a value.
 */
export async function writeEnvFile(
  driver: HuskDriver,
  huskId: string,
  entries: readonly EnvEntry[],
): Promise<void> {
  const output = await driver.exec(
    huskId,
    ["bash", "-c", WRITE_ENV_SCRIPT, "bash", HUSK_ENV_PATH],
    {
      user: "husk",
      stdin: formatEnvFile(entries),
      timeoutMs: ENV_FILE_TIMEOUT_MS,
    },
  );
  if (output.exitCode !== 0) {
    throw new Error(`writing ${HUSK_ENV_PATH} failed: ${outputError(output)}`);
  }
}

// Replaces a file as root, mode 0644, in a root-owned 0755 folder, so husk
// can read it but not change it. The text comes on stdin, goes to a new file
// next to the target, and `mv -T` renames it over the target. With "remove"
// as the second argument, it removes the file instead.
const WRITE_ROOT_FILE_SCRIPT = `set -eu
install -d -o root -g root -m 755 -- "$(dirname -- "$1")"
if [ "$2" = remove ]; then rm -f -- "$1"; exit 0; fi
tmp=$(mktemp "$1.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp"
chmod 644 "$tmp"
mv -fT -- "$tmp" "$1"`;

/**
 * Writes the husk's portal URL pattern to `PORTAL_URL_PATH` and its thread ID
 * to `THREAD_ID_PATH` (#162), as root, mode 0644, with one line each. It
 * removes a file when its value is null, so an old value does not stay.
 * `hd-services` reads both files.
 */
export async function writeHuskIdentity(
  driver: HuskDriver,
  huskId: string,
  identity: { portalUrl: string | null; threadId: string | null },
): Promise<void> {
  for (const [path, value] of [
    [PORTAL_URL_PATH, identity.portalUrl],
    [THREAD_ID_PATH, identity.threadId],
  ] as const) {
    const output = await driver.exec(
      huskId,
      [
        "bash",
        "-c",
        WRITE_ROOT_FILE_SCRIPT,
        "bash",
        path,
        value === null ? "remove" : "write",
      ],
      {
        user: "root",
        stdin: value === null ? "" : `${value}\n`,
        timeoutMs: ENV_FILE_TIMEOUT_MS,
      },
    );
    if (output.exitCode !== 0) {
      throw new Error(
        `${value === null ? "removing" : "writing"} ${path} failed: ${outputError(output)}`,
      );
    }
  }
}

async function run(
  driver: HuskDriver,
  huskId: string,
  user: "root" | "husk",
  command: string[],
  stdin?: string,
): Promise<void> {
  const output = await driver.exec(huskId, command, { user, stdin });
  if (output.exitCode !== 0) {
    throw new Error(`${command[0]} failed in the husk: ${outputError(output)}`);
  }
}
