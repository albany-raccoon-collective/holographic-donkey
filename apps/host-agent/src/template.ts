import {
  type EnvEntry,
  formatEnvFile,
  HUSK_ENV_PATH,
  type HuskSize,
  type Job,
  SETUP_OUTPUT_MASK,
  SecretMask,
} from "@holographic-donkey/protocol";
import zabblyLib from "../../../deploy/lib.sh" with { type: "text" };
import runnerUnit from "../../../husk/agent-runner.service" with {
  type: "text",
};
import socketUnit from "../../../husk/agent-runner.socket" with {
  type: "text",
};
import runnerHardening from "../../../husk/agent-runner-hardening.conf" with {
  type: "text",
};
import apiKeyHelper from "../../../husk/api-key-helper.sh" with {
  type: "text",
};
import connectScript from "../../../husk/connect.mjs" with { type: "text" };
import gitCredentialHelper from "../../../husk/git-credential-holographic-donkey.mjs" with {
  type: "text",
};
import terminalUnit from "../../../husk/hd-terminal.service" with {
  type: "text",
};
import installIncusScript from "../../../husk/install-incus.sh" with {
  type: "text",
};
import relayBridge from "../../../husk/relay-bridge.mjs" with { type: "text" };
import tmuxConf from "../../../husk/tmux.conf" with { type: "text" };
import {
  AGENT_PATH_FILE,
  parseAgentPath,
} from "../../../packages/agent-runner/src/agent-path.ts";
import {
  errorMessage,
  type HuskDriver,
  outputError,
  tailText,
} from "./driver.ts";
import {
  cloneRepo,
  ENV_FILE_TIMEOUT_MS,
  HUSK_FILES,
  installHuskFiles,
  REPO_DIR,
  requireRepo,
} from "./husk-files.ts";

/**
 * The project's secrets for `.agents/setup` in a build VM (#80 D8). `/run` is
 * a tmpfs, and the setup wrapper deletes the file before setup starts.
 */
export const SETUP_ENV_PATH = "/run/holographic-donkey/setup.env";

export type BuildTemplateJob = Extract<Job, { kind: "build-template" }>;

/** The base VM that builds copy when the host agent has no other setting. */
export const DEFAULT_BASE = "husk-base";

/** The size of a build VM. The saved template gets TEMPLATE_LIMITS. */
export const SETUP_SIZE: HuskSize = { cpus: 2, memoryMiB: 4096, diskGiB: 10 };

/**
 * The disk in GiB that the capacity report keeps free for one build (#768):
 * the root disk of a build VM (`SETUP_SIZE`, or `husk-base-next` in a
 * `husk-base` rebuild) plus 2 GiB for the cached image, which Incus counts in
 * the project's `limits.disk`. `HD_BUILD_RESERVE_GIB` changes it.
 */
export const DEFAULT_BUILD_RESERVE_GIB = SETUP_SIZE.diskGiB + 2;

/**
 * The limits of a saved template, so a stopped template holds little of the
 * project's limits. `spawn` sets each husk's own limits on its copy.
 */
export const TEMPLATE_LIMITS = { cpus: 1, memoryMiB: 256 };

/** How a template on the host relates to the current base VM. */
export type TemplateState = "missing" | "current" | "stale";

/** What a saved template keeps about its build. */
export type TemplateOrigin = { projectId: string; baseUuid: string };

/** What the host agent needs from a driver to build and keep templates. */
export interface TemplateDriver {
  /**
   * `missing` if there is no such template. `stale` if it was made from
   * another base VM than the current one, or if its save did not end. `current` otherwise, also for a
   * stopped VM that no build made, such as the base VM itself.
   */
  templateState(template: string): Promise<TemplateState>;
  /** Deletes the VMs that earlier builds left, such as after a host agent restart. */
  removeBuilds(): Promise<void>;
  /**
   * Copies the base VM as the build VM `buildId`, starts it, and resolves
   * once it runs commands. Returns the base VM's `volatile.uuid`.
   */
  startBuild(buildId: string, size: HuskSize): Promise<string>;
  /**
   * Stops the build VM and keeps it as `template`, with TEMPLATE_LIMITS, the
   * project ID, and the base VM's UUID.
   */
  saveTemplate(
    buildId: string,
    template: string,
    made: TemplateOrigin,
  ): Promise<void>;
  /** Every template on this host, with the project that made it, from one instance list. */
  listTemplates(): Promise<{ name: string; projectId: string }[]>;
  /** Deletes a template once no spawn copies it. A spawn that starts later fails with `no-template`. */
  deleteTemplate(template: string): Promise<void>;
}

/**
 * The template name for a build. A rebuild at the same commit after a
 * secret change gets a new name, so the build never replaces a template
 * that a spawn can copy. A template with nested Incus ends in `-n`, so a
 * change of the setting also gets a new name. Valid as an Incus instance
 * name, and at most 46 characters.
 */
export function templateName(job: BuildTemplateJob): string {
  const project = new Bun.CryptoHasher("sha256")
    .update(job.project.id)
    .digest("hex")
    .slice(0, 8);
  const nested = job.project.nestedIncus ? "-n" : "";
  return `tpl-${project}-${job.baseCommit.slice(0, 12)}-s${job.secretsVersion}${nested}`;
}

/** How long the Incus install of a nested Incus build can take. */
export const INSTALL_INCUS_TIMEOUT_MS = 10 * 60_000;

/**
 * The install of Incus from Zabbly in a build VM of a project with nested
 * Incus on (#417): `add_zabbly_repo` from deploy/lib.sh, then
 * husk/install-incus.sh.
 */
export const INSTALL_INCUS_SCRIPT = `${zabblyLib}\n${installIncusScript}`;

/**
 * The drop-in that gives the runner unit its hardening back in a container
 * (#56 D3). Its name sorts after the LXC generator's `zzz-lxc-service.conf`.
 */
export const RUNNER_HARDENING_PATH =
  "/etc/systemd/system/agent-runner.service.d/zzzz-holographic-donkey.conf";

/**
 * The properties of `agent-runner.service` that `systemctl show` must give
 * after a `daemon-reload` in a build (#56 D3), in both kinds of husk. The
 * build also checks `DropInPaths`: see `checkRunnerUnit`.
 */
export const RUNNER_PROPERTIES: Record<string, string> = {
  NoNewPrivileges: "yes",
  ProtectSystem: "strict",
  ProtectHome: "read-only",
  PrivateDevices: "yes",
  ProtectKernelTunables: "yes",
  ProtectControlGroups: "yes",
  CapabilityBoundingSet: "cap_setgid cap_setuid cap_setpcap",
  AmbientCapabilities: "cap_setgid cap_setuid cap_setpcap",
};

/**
 * The files that the agent runner, the token relay, and the terminal depend
 * on, and the text they must have. `.agents/setup` runs as root, so the
 * build checks that it did not change them.
 */
export const CHECKED_FILES: [path: string, text: string][] = [
  ["/etc/systemd/system/agent-runner.service", runnerUnit],
  [RUNNER_HARDENING_PATH, runnerHardening],
  ["/etc/systemd/system/agent-runner.socket", socketUnit],
  ["/usr/local/bin/hd-api-key-helper", apiKeyHelper],
  ["/etc/systemd/system/hd-terminal.service", terminalUnit],
  ["/etc/holographic-donkey/tmux.conf", tmuxConf],
  [HUSK_FILES.relayBridge, relayBridge],
  [HUSK_FILES.connect, connectScript],
  [HUSK_FILES.gitCredentialHelper, gitCredentialHelper],
];

export interface BuildOptions {
  /** The build job's ID. */
  jobId: string;
  job: BuildTemplateJob;
  /** Gets a read token for the clone from the control plane. */
  cloneToken: () => Promise<string>;
  /** Gets the project's secrets for setup from the control plane. */
  secrets: () => Promise<EnvEntry[]>;
  log: (message: string) => void;
}

/**
 * Builds the project's template at `job.baseCommit`: copies the base VM,
 * clones the repo, runs `.agents/setup` as root with the project's secrets,
 * checks the runner unit's properties and CHECKED_FILES, deletes the env files, and keeps the stopped VM as
 * the template. Then it deletes the project's older templates. A failed
 * build deletes its VM and saves no template. Returns the template's name.
 * The caller runs one build at a time.
 */
export async function buildProjectTemplate(
  driver: HuskDriver & TemplateDriver,
  { jobId, job, cloneToken, secrets, log }: BuildOptions,
): Promise<string> {
  const template = templateName(job);
  const state = await driver.templateState(template);
  if (state === "current") {
    log(`template ${template} exists already; not building it again`);
    return template;
  }
  if (state === "stale") await driver.deleteTemplate(template);
  await driver.removeBuilds();

  // The VM's own ID. The job ID can hold characters that are not in a husk
  // ID, but the driver only makes a VM name from it.
  const buildId = `build-${jobId}`;
  try {
    const baseUuid = await driver.startBuild(buildId, SETUP_SIZE);
    await installHuskFiles(driver, buildId, { hasRepo: true });
    await checkFiles(driver, buildId, (path) => `the base VM's ${path}`);
    const dropIns = await checkRunnerUnit(
      driver,
      buildId,
      "the base VM's agent-runner.service",
    );
    const project = requireRepo(job.project);
    log(`cloning ${project.repo} at ${job.baseCommit}`);
    await cloneRepo(driver, buildId, project, await cloneToken());
    await checkout(driver, buildId, project.baseBranch, job);
    if (job.project.nestedIncus) await installIncus(driver, buildId, log);
    let entries: EnvEntry[];
    try {
      entries = await secrets();
    } catch (error) {
      throw new Error(
        `getting the project's secrets for .agents/setup failed: ${errorMessage(error)}`,
      );
    }
    await writeSetupEnv(driver, buildId, entries);
    const mask = new SecretMask(entries, SETUP_OUTPUT_MASK);
    await runSetup(driver, buildId, mask, log);
    // The unit check first, so its error names the property that changed.
    await checkRunnerUnit(
      driver,
      buildId,
      ".agents/setup changed agent-runner.service",
      dropIns,
    );
    await checkFiles(
      driver,
      buildId,
      (path) => `.agents/setup changed ${path}`,
    );
    await recordAgentPath(driver, buildId, mask, log);
    await removeServiceUnits(driver, buildId);
    await removeEnvFiles(driver, buildId);
    await driver.saveTemplate(buildId, template, {
      projectId: job.project.id,
      baseUuid,
    });
  } catch (error) {
    await driver.remove(buildId).catch((e) => {
      log(`cannot delete build VM ${buildId}: ${errorMessage(e)}`);
    });
    throw error;
  }
  log(`saved template ${template}`);

  // Only after the save, so a spawn always finds a template of the project.
  for (const { name: old, projectId } of await driver.listTemplates()) {
    if (projectId !== job.project.id || old === template) continue;
    try {
      await driver.deleteTemplate(old);
      log(`deleted older template ${old}`);
    } catch (error) {
      log(`cannot delete older template ${old}: ${errorMessage(error)}`);
    }
  }
  return template;
}

/**
 * Deletes the templates of the deleted projects that `templates.prune`
 * names (#209), and no other template. It lists the instances one time
 * (#247). A delete waits until no spawn copies the template. A failure is
 * logged and does not stop the other deletes; the next `templates.prune`
 * tries again. Returns how many templates it deleted.
 */
export async function pruneTemplates(
  driver: TemplateDriver,
  deletedProjectIds: string[],
  log: (message: string) => void,
): Promise<number> {
  const deletedProjects = new Set(deletedProjectIds);
  if (deletedProjects.size === 0) return 0;
  let templates: { name: string; projectId: string }[];
  try {
    templates = await driver.listTemplates();
  } catch (error) {
    log(`cannot list the templates: ${errorMessage(error)}`);
    return 0;
  }
  let deleted = 0;
  for (const { name: template, projectId } of templates) {
    if (!deletedProjects.has(projectId)) continue;
    try {
      await driver.deleteTemplate(template);
      deleted++;
      log(`deleted template ${template} of deleted project ${projectId}`);
    } catch (error) {
      log(
        `cannot delete template ${template} of deleted project ${projectId}: ${errorMessage(error)}`,
      );
    }
  }
  return deleted;
}

/** Puts the base branch at `baseCommit`. A spawn later fetches the newest commit. */
async function checkout(
  driver: HuskDriver,
  buildId: string,
  baseBranch: string,
  job: BuildTemplateJob,
): Promise<void> {
  const output = await driver.exec(
    buildId,
    ["git", "checkout", "--quiet", "--force", "-B", baseBranch, job.baseCommit],
    { user: "husk", cwd: REPO_DIR },
  );
  if (output.exitCode !== 0) {
    throw new Error(
      `commit ${job.baseCommit} is not on ${baseBranch}: ${tail(output.stderr)}`,
    );
  }
}

/**
 * Installs Incus as root before `.agents/setup`, so setup can use it. The
 * clone ran before, so the VM has DNS.
 */
async function installIncus(
  driver: HuskDriver,
  buildId: string,
  log: (message: string) => void,
): Promise<void> {
  log("installing Incus for nested Incus");
  const output = await driver.exec(
    buildId,
    ["bash", "-c", INSTALL_INCUS_SCRIPT],
    { user: "root", timeoutMs: INSTALL_INCUS_TIMEOUT_MS },
  );
  if (output.exitCode !== 0) {
    throw new Error(
      `installing Incus for nested Incus failed with exit code ${output.exitCode}: ${tail(output.stderr)}`,
    );
  }
  log(tail(output.stdout));
}

// Writes SETUP_ENV_PATH as root with mode 0600. The text comes on stdin.
// It does not use the mktemp and rename of WRITE_ENV_SCRIPT in
// husk-files.ts: nothing reads this file while setup has not started, and
// root writes it in a root-owned directory, so no reader can see half a file.
const WRITE_SETUP_ENV_SCRIPT = `set -eu
mkdir -p -- "$(dirname -- "$1")"
umask 077
rm -f -- "$1"
cat > "$1"`;

/**
 * Writes the project's secrets to SETUP_ENV_PATH in the build VM with
 * `formatEnvFile()`. The values go on stdin only, and an error names the
 * step, never a value.
 */
async function writeSetupEnv(
  driver: HuskDriver,
  buildId: string,
  entries: readonly EnvEntry[],
): Promise<void> {
  const output = await driver.exec(
    buildId,
    ["bash", "-c", WRITE_SETUP_ENV_SCRIPT, "bash", SETUP_ENV_PATH],
    {
      user: "root",
      stdin: formatEnvFile(entries),
      timeoutMs: ENV_FILE_TIMEOUT_MS,
    },
  );
  if (output.exitCode !== 0) {
    throw new Error(`writing ${SETUP_ENV_PATH} failed: ${outputError(output)}`);
  }
}

// The setup wrapper (#80 D8). It exports the entries of the env file, deletes
// the file, then starts setup. The values are never in a command's arguments,
// on the host or in the VM.
const SETUP_SCRIPT = `set -a
. "$1" || { echo "cannot read $1" >&2; exit 1; }
set +a
rm -f -- "$1"
if [ -x .agents/setup ]; then exec ./.agents/setup; fi
echo 'no .agents/setup'`;

/**
 * Runs `.agents/setup` if the repo has one, with the entries of
 * SETUP_ENV_PATH in its environment. The husk user has no sudo, so setup
 * runs as root, with husk's home, so it can install packages. Then husk gets
 * back everything setup wrote there. Setup can print a value, so its output
 * goes to the log and to an error only after `mask`. Mask before `tail()`,
 * so a cut does not leave part of a value.
 */
async function runSetup(
  driver: HuskDriver,
  buildId: string,
  mask: SecretMask,
  log: (message: string) => void,
): Promise<void> {
  const setup = await driver.exec(
    buildId,
    ["bash", "-c", SETUP_SCRIPT, "bash", SETUP_ENV_PATH],
    {
      user: "root",
      cwd: REPO_DIR,
      env: { HOME: "/home/husk" },
      timeoutMs: 30 * 60_000,
    },
  );
  log(tail(mask.text(setup.stdout)));
  if (setup.exitCode !== 0) {
    throw new Error(
      `.agents/setup failed with exit code ${setup.exitCode}: ${tail(mask.text(setup.stderr))}`,
    );
  }
  const chown = await driver.exec(
    buildId,
    ["chown", "-R", "husk:husk", "--", "/home/husk", REPO_DIR],
    { user: "root" },
  );
  if (chown.exitCode !== 0) {
    throw new Error(`chown after setup failed: ${tail(chown.stderr)}`);
  }
}

/** How long the login shell that prints husk's PATH can take. */
export const AGENT_PATH_TIMEOUT_MS = 30_000;

// The line around the PATH, so the text that the rc files print is ignored.
const PATH_MARK = "__HD_AGENT_PATH__";

// Writes AGENT_PATH_FILE as root, 0644, in a root-owned folder, so husk
// cannot change it. It first deletes what is there, which setup could have
// made. With no text on stdin, it only deletes.
export const WRITE_AGENT_PATH_SCRIPT = `set -eu
install -d -o root -g root -m 755 -- "$(dirname -- "$1")"
rm -rf -- "$1" "$1.new"
text=$(cat)
[ -n "$text" ] || exit 0
umask 022
printf %s "$text" > "$1.new"
mv -f -- "$1.new" "$1"`;

/**
 * Records the PATH of an interactive login shell of `husk` in
 * AGENT_PATH_FILE, which the agent runner gives to Claude Code (#226). Setup
 * often adds a tool's folder to PATH only in `~/.bashrc`. If the shell fails,
 * times out, or prints no valid PATH, it logs that and deletes the file, so
 * the runner uses its fallback. It fails the build only if the write fails.
 */
async function recordAgentPath(
  driver: HuskDriver,
  buildId: string,
  mask: SecretMask,
  log: (message: string) => void,
): Promise<void> {
  let path: string | undefined;
  let reason = "it printed no valid PATH";
  try {
    const shell = await driver.exec(
      buildId,
      ["bash", "-ilc", `printf '\\n${PATH_MARK}%s${PATH_MARK}\\n' "$PATH"`],
      { user: "husk", cwd: REPO_DIR, timeoutMs: AGENT_PATH_TIMEOUT_MS },
    );
    const marked = [
      ...shell.stdout.matchAll(
        new RegExp(`^${PATH_MARK}(.*)${PATH_MARK}$`, "gm"),
      ),
    ];
    // The last one: rc files run before the command.
    path = parseAgentPath(marked.at(-1)?.[1] ?? "");
    if (shell.exitCode !== 0) {
      path = undefined;
      reason = `it exited with code ${shell.exitCode}`;
    }
  } catch (error) {
    reason = errorMessage(error);
  }
  const write = await driver.exec(
    buildId,
    ["bash", "-c", WRITE_AGENT_PATH_SCRIPT, "bash", AGENT_PATH_FILE],
    { user: "root", stdin: path ?? "" },
  );
  if (write.exitCode !== 0) {
    throw new Error(
      `writing ${AGENT_PATH_FILE} failed: ${tail(write.stderr) || `exit code ${write.exitCode}`}`,
    );
  }
  log(
    mask.text(
      path
        ? `recorded PATH for Claude Code: ${path}`
        : `cannot record PATH for Claude Code from a login shell of husk (${reason}); the agent runner uses its fallback PATH`,
    ),
  );
}

/**
 * Fails with `reason(path)` for the first file in CHECKED_FILES that is
 * missing or differs from the host agent's copy.
 */
async function checkFiles(
  driver: HuskDriver,
  buildId: string,
  reason: (path: string) => string,
): Promise<void> {
  const paths = CHECKED_FILES.map(([path]) => path);
  // sha256sum prints the files it can read, and fails for the others.
  const output = await driver.exec(buildId, ["sha256sum", "--", ...paths], {
    user: "root",
  });
  const found = new Map<string, string>();
  for (const line of output.stdout.split("\n")) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (match?.[1] && match[2]) found.set(match[2], match[1]);
  }
  for (const [path, text] of CHECKED_FILES) {
    const hash = new Bun.CryptoHasher("sha256").update(text).digest("hex");
    if (found.get(path) !== hash) {
      throw new Error(
        `${reason(path)}: it differs from the host agent's husk files`,
      );
    }
  }
}

/** How long the `daemon-reload` and `systemctl show` of the runner check can take. */
export const RUNNER_CHECK_TIMEOUT_MS = 60_000;

/**
 * Runs `systemctl daemon-reload` in the build VM, so systemd reads the unit
 * files and drop-ins as a new boot would (the generators run again too), then
 * compares the properties of `agent-runner.service` with RUNNER_PROPERTIES
 * (#56 D3). `.agents/setup` runs as root, so it could add a drop-in that
 * turns a setting off, or delete RUNNER_HARDENING_PATH.
 *
 * `DropInPaths` must end with RUNNER_HARDENING_PATH, so no drop-in comes
 * after it. With `expected`, the list from the check before setup, it must
 * also be the same list, so setup added and removed no drop-in. Fails with
 * `<reason>: <property> is ...` and returns the `DropInPaths` list.
 */
export async function checkRunnerUnit(
  driver: HuskDriver,
  buildId: string,
  reason: string,
  expected?: string[],
): Promise<string[]> {
  const reload = await driver.exec(buildId, ["systemctl", "daemon-reload"], {
    user: "root",
    timeoutMs: RUNNER_CHECK_TIMEOUT_MS,
  });
  if (reload.exitCode !== 0) {
    throw new Error(`systemctl daemon-reload failed: ${outputError(reload)}`);
  }
  const names = [...Object.keys(RUNNER_PROPERTIES), "DropInPaths"];
  const show = await driver.exec(
    buildId,
    ["systemctl", "show", "agent-runner.service", "-p", names.join(",")],
    { user: "root", timeoutMs: RUNNER_CHECK_TIMEOUT_MS },
  );
  if (show.exitCode !== 0) {
    throw new Error(
      `systemctl show agent-runner.service failed: ${outputError(show)}`,
    );
  }
  const found = new Map<string, string>();
  for (const line of show.stdout.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) found.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  for (const [name, value] of Object.entries(RUNNER_PROPERTIES)) {
    const got = found.get(name);
    if (got !== value) {
      throw new Error(
        `${reason}: ${name} is ${got === undefined ? "missing" : JSON.stringify(got)}, not ${JSON.stringify(value)}`,
      );
    }
  }
  const dropIns = (found.get("DropInPaths") ?? "").split(/\s+/).filter(Boolean);
  if (dropIns.at(-1) !== RUNNER_HARDENING_PATH) {
    throw new Error(
      `${reason}: DropInPaths is ${JSON.stringify(dropIns.join(" "))}, and its last entry is not ${RUNNER_HARDENING_PATH}. A base VM from before #56 has no such drop-in: build it again with husk/build-base.sh`,
    );
  }
  if (expected && dropIns.join(" ") !== expected.join(" ")) {
    throw new Error(
      `${reason}: DropInPaths is ${JSON.stringify(dropIns.join(" "))}, not ${JSON.stringify(expected.join(" "))}`,
    );
  }
  return dropIns;
}

/**
 * Deletes the env files before the save, so the template has none (#80 D8).
 * Setup could have written `HUSK_ENV_PATH`, and a husk gets its own at spawn.
 */
async function removeEnvFiles(
  driver: HuskDriver,
  buildId: string,
): Promise<void> {
  const output = await driver.exec(
    buildId,
    ["rm", "-rf", "--", SETUP_ENV_PATH, HUSK_ENV_PATH],
    { user: "root", timeoutMs: ENV_FILE_TIMEOUT_MS },
  );
  if (output.exitCode !== 0) {
    throw new Error(
      `deleting ${SETUP_ENV_PATH} and ${HUSK_ENV_PATH} before the save failed: ${outputError(output)}`,
    );
  }
}

// Removes hd-services units (#79), and their links in the .wants
// directories, so a husk from the template starts only the services of its
// own .amp/services.yaml.
const REMOVE_UNITS_SCRIPT = `set -eu
dir=/home/husk/.config/systemd/user
if [ -d "$dir" ]; then
  find "$dir" -name 'hd-svc-*' \\( -type f -o -type l \\) -delete
fi
rm -f /home/husk/.local/state/hd-services/hd-svc-*`;

/** Deletes `hd-svc-*` units before the save, such as ones `.agents/setup` wrote. */
async function removeServiceUnits(
  driver: HuskDriver,
  buildId: string,
): Promise<void> {
  const output = await driver.exec(
    buildId,
    ["bash", "-c", REMOVE_UNITS_SCRIPT],
    { user: "root" },
  );
  if (output.exitCode !== 0) {
    throw new Error(
      `deleting hd-svc-* units before the save failed: ${tail(output.stderr) || `exit code ${output.exitCode}`}`,
    );
  }
}

/** The end of a command's output, for an error message or the log. */
function tail(text: string): string {
  return tailText(text, 2000);
}
