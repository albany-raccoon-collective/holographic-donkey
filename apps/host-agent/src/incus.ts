import {
  type Capacity,
  HUSK_REPO_PATH,
  type HuskSize,
  type HuskState,
  type InstanceKind,
} from "@holographic-donkey/protocol";
import {
  type ExecOptions,
  type ExecOutput,
  errorMessage,
  type HuskDriver,
  type HuskProcess,
  type HuskTerminal,
  type HuskUser,
  IncusLostError,
  isIncusLost,
  JobFailure,
  outputError,
  spawnProcess,
  spawnTerminal,
  type TerminalSize,
  type WakeOptions,
} from "./driver.ts";
import { restoreLogReason } from "./lifecycle.ts";
import {
  DEFAULT_BASE,
  DEFAULT_BUILD_RESERVE_GIB,
  TEMPLATE_LIMITS,
  type TemplateDriver,
  type TemplateOrigin,
  type TemplateState,
} from "./template.ts";

/** The config key that names the husk a VM belongs to. */
export const HUSK_ID_KEY = "user.hd.husk-id";
/** The config key that names the build a build VM belongs to. */
export const BUILD_ID_KEY = "user.hd.build-id";
/** The config key on a template with the ID of its project. */
export const TEMPLATE_PROJECT_KEY = "user.hd.template-project";
/** The config key on a template with the `volatile.uuid` of the base VM it was made from. */
export const BASE_UUID_KEY = "user.hd.base-uuid";
/** The config key that keeps a stopped husk's size, which `wake` sets back. */
export const SIZE_KEY = "user.hd.size";
/** The limits of a stopped husk, so it holds little of the project's quota. */
const STOPPED_LIMITS = ["limits.memory=256MiB", "limits.cpu=1"];
const CPU_LIMIT = /^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$/;
const MEMORY_LIMIT = /^[0-9]+(\.[0-9]+)?(B|[kMGTPE]i?B|%)?$/;
/** Incus's error when a change goes over a project limit. */
const QUOTA_ERROR = /Reached maximum aggregate value/;
/** The husk user's UID. husk/build-base.sh creates the user with this UID. */
export const HUSK_UID = 1500;
const HUSK_ENV = ["HOME=/home/husk", "USER=husk", "LOGNAME=husk"];
/** How long a start waits for the guest's agent. A boot under load can take some minutes (#853). */
export const BOOT_TIMEOUT_MS = 600_000;
/**
 * The boot limit of the second start of a spawn after a boot timeout (#1163).
 * The server waits 15 min for a spawn result (`SPAWN_JOB_TIMEOUT_MS`), so a
 * second full 600 s wait cannot end in time. A normal boot takes some seconds.
 */
export const RETRY_BOOT_TIMEOUT_MS = 120_000;
/** How many lines of the console log a boot timeout logs (#1163). */
export const CONSOLE_TAIL_LINES = 40;
/** The longest console line in the log (#1163). */
export const CONSOLE_LINE_MAX = 300;
/** A console line that can hold a credential: the log drops it (#1163). */
const CONSOLE_SECRET_LINE = /token|secret|key|password|authorization/i;
/** Terminal escapes and other control characters of a console line (#1163). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the console log has terminal escapes
const CONTROL_TEXT = /\x1b\[[0-9;?]*[A-Za-z]|[\x00-\x1f\x7f]/g;
/** How long the console log read can take (#1163). */
const CONSOLE_TIMEOUT_MS = 10_000;
/** How long spawn, wake, and a build start wait for DNS in the guest, as `husk/build-base.sh` does (#445, #453). */
const DNS_TIMEOUT_MS = 120_000;
const DNS_INTERVAL_MS = 1_000;
/** A host that every husk resolves: the clone of a project goes there. */
const DNS_PROBE_HOST = "github.com";
/** One `getent` that hangs must not stop the wait from ending. */
const DNS_PROBE_TIMEOUT_MS = 10_000;
/** How long `saveTemplate` waits for a graceful stop before it forces one (#317). */
const SAVE_STOP_TIMEOUT_S = 60;
/** How long a forced stop waits for `sync` in the guest. */
const SYNC_TIMEOUT_MS = 30_000;
/** Drops the guest's page cache and compacts its memory, so the guest can report it free (#156). */
const RECLAIM_SCRIPT =
  "sync; echo 3 > /proc/sys/vm/drop_caches; echo 1 > /proc/sys/vm/compact_memory";
const RECLAIM_TIMEOUT_MS = 30_000;
/** The guest reports about 0.25 GiB each second (#156), so wait 5 s for each GiB. */
const RECLAIM_MS_PER_GIB = 5_000;
const RECLAIM_MAX_WAIT_MS = 20_000;

/**
 * How long to wait after the drop for the guest to report its free pages:
 * 5 s for each GiB of `limits.memory`, at most 20 s. A limit in percent or
 * one that is missing gets the most.
 */
export function reclaimWaitMs(memoryLimit: string | undefined): number {
  const match = /^([0-9]+(?:\.[0-9]+)?)([kMGTPE]?)(i?)B?$/.exec(
    memoryLimit ?? "",
  );
  if (!match) return RECLAIM_MAX_WAIT_MS;
  const power = " kMGTPE".indexOf(match[2] || " ");
  const bytes = Number(match[1]) * (match[3] ? 1024 : 1000) ** power;
  const ms = Math.ceil((bytes / 1024 ** 3) * RECLAIM_MS_PER_GIB);
  return Math.min(RECLAIM_MAX_WAIT_MS, ms);
}

/**
 * Incus's rule for an instance name: letters, digits, and hyphens, starting
 * with a letter, up to 63 characters. A name that passes cannot be read as a
 * flag (`-x`) or as another remote (`remote:name`).
 */
const INSTANCE_NAME = /^[A-Za-z][A-Za-z0-9-]{0,62}$/;

/** Throws a JobFailure unless `name` is a valid Incus instance name. */
export function checkInstanceName(name: string, what: string): string {
  if (!INSTANCE_NAME.test(name) || name.endsWith("-")) {
    throw new JobFailure(
      "internal",
      `${what} ${JSON.stringify(name)} is not a valid Incus instance name`,
    );
  }
  return name;
}

export interface IncusDriverOptions {
  /** The Incus project the husks live in. Every API call names it. */
  project: string;
  /**
   * What the host's husks are (#56 D1): VMs, or unprivileged system
   * containers. Default `vm`.
   */
  kind?: InstanceKind;
  /** The `incus` binary. Default `incus`. Tests point it at a stub. */
  incus?: string;
  /** The stopped base VM that template builds copy. Default `husk-base`. */
  base?: string;
  /** Where the driver logs. Default `console.error`. */
  log?: (message: string) => void;
  /** How long spawn, wake, and a build start wait for DNS in the guest. Default 120 s. Tests shorten it. */
  dnsTimeoutMs?: number;
  /** The pause between two DNS checks. Default 1 s. Tests shorten it. */
  dnsIntervalMs?: number;
  /** How long a start waits for the guest's agent, and in a container for systemd. Default 600 s (#853). Tests shorten it. */
  bootTimeoutMs?: number;
  /** The clock of the boot wait. Default: the real time. Only tests change it. */
  bootClock?: BootClock;
  /**
   * The disk in GiB that `capacity()` keeps out of the free disk, so a
   * template build or a `husk-base` rebuild has room (#768). Default
   * `DEFAULT_BUILD_RESERVE_GIB`.
   */
  buildReserveGiB?: number;
}

/**
 * The disk in GiB that `capacity()` keeps free in the storage pool when the
 * project has a disk limit (#779). On a thin pool (btrfs, ZFS, a sparse
 * loop file), the quota can be larger than the real free space. It does not
 * cover the growth of running husks to their full size.
 */
export const POOL_MARGIN_GIB = 20;

/**
 * The shortest time between two logs of a failed pool read in `capacity()`:
 * the capacity period of the host agent (#779).
 */
export const POOL_ERROR_LOG_INTERVAL_MS = 60_000;

/** The time and the pause that the boot wait uses. */
export interface BootClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const REAL_BOOT_CLOCK: BootClock = {
  now: () => Date.now(),
  sleep: (ms) => Bun.sleep(ms),
};

type Instance = {
  name: string;
  status: string;
  /** `virtual-machine` or `container`. */
  type?: string;
  config: Record<string, string>;
};

/** Incus's instance type for each kind of husk. */
const INCUS_TYPE: Record<InstanceKind, string> = {
  vm: "virtual-machine",
  container: "container",
};

/** What `checkHost` reads: a project config and a storage pool. */
type ProjectInfo = { config?: Record<string, string> };
type PoolInfo = { driver?: string };

/** The states of `systemctl is-system-running` that end a container's boot wait (#56 D4). */
const SYSTEMD_STATES = new Set(["running", "degraded"]);
/**
 * The time limit of the one systemd state check after the boot deadline,
 * when the agent answered too late for a check inside it (#826).
 */
const SYSTEMD_LAST_CHECK_TIMEOUT_MS = 5000;

/**
 * Counts the copies of each template that run now. A delete waits until no
 * copy runs, and a copy that starts during a delete fails with `no-template`.
 */
class TemplateCopies {
  private readonly running = new Map<
    string,
    { count: number; done: Promise<void>; resolve: () => void }
  >();
  private readonly deleting = new Set<string>();

  async track<T>(template: string, fn: () => Promise<T>): Promise<T> {
    if (this.deleting.has(template)) {
      throw new JobFailure(
        "no-template",
        `template ${template} is being deleted`,
      );
    }
    let entry = this.running.get(template);
    if (!entry) {
      let resolve!: () => void;
      const done = new Promise<void>((r) => {
        resolve = r;
      });
      entry = { count: 0, done, resolve };
      this.running.set(template, entry);
    }
    entry.count++;
    try {
      return await fn();
    } finally {
      if (--entry.count === 0) {
        this.running.delete(template);
        entry.resolve();
      }
    }
  }

  async delete(template: string, fn: () => Promise<void>): Promise<void> {
    this.deleting.add(template);
    try {
      for (;;) {
        const entry = this.running.get(template);
        if (!entry) break;
        await entry.done;
      }
      await fn();
    } finally {
      this.deleting.delete(template);
    }
  }
}

/** Incus's status for an instance, mapped to a husk state. */
function huskState(status: string): HuskState {
  switch (status) {
    case "Running":
      return "running";
    case "Frozen":
      return "paused";
    case "Stopped":
      return "stopped";
    case "Error":
      return "failed";
    default:
      return "creating";
  }
}

/**
 * A VM name for a husk ID: readable, unique, and valid for Incus (letters,
 * digits, and hyphens, up to 63 characters, starting with a letter).
 */
export function vmName(huskId: string): string {
  const slug = huskId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  const hash = new Bun.CryptoHasher("sha256")
    .update(huskId)
    .digest("hex")
    .slice(0, 8);
  return slug ? `husk-${slug}-${hash}` : `husk-${hash}`;
}

type Resource = { limit: number; usage: number };

/** Runs a command to its end and collects its output. */
async function collect(
  argv: string[],
  options: { stdin?: string | Uint8Array; timeoutMs?: number } = {},
): Promise<ExecOutput & { timedOut: boolean }> {
  const child = Bun.spawn(argv, {
    stdin: options.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  // Start the timer before the stdin write: a process that never reads its
  // stdin blocks the write, and only the kill ends it.
  let timedOut = false;
  const timer = options.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        child.kill();
      }, options.timeoutMs)
    : undefined;
  if (options.stdin !== undefined && child.stdin) {
    const stdin = child.stdin;
    // Not awaited: the result comes when the process exits, also if the
    // write never ends. A write to a killed process fails; ignore that.
    void (async () => {
      stdin.write(options.stdin as string | Uint8Array);
      await stdin.end();
    })().catch(() => {});
  }
  // Clear the timer also if a read fails, so it does not kill the child later.
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

/** The boot wait ran out of time (#1163). Only this error makes a spawn start again. */
class BootTimeout extends JobFailure {
  constructor(message: string) {
    super("timeout", message);
  }
}

/**
 * The last CONSOLE_TAIL_LINES lines of a console log, for the host agent's
 * log (#1163). It drops each line that matches CONSOLE_SECRET_LINE before it
 * counts the lines, removes control characters (such as terminal escapes),
 * removes values that look like a token, and cuts each line at
 * CONSOLE_LINE_MAX characters.
 */
export function consoleTail(text: string): string[] {
  return text
    .split(/\r?\n|\r/)
    .map((line) => line.replace(CONTROL_TEXT, ""))
    .filter((line) => line.trim() && !CONSOLE_SECRET_LINE.test(line))
    .slice(-CONSOLE_TAIL_LINES)
    .map((line) => {
      const safe = restoreLogReason(line);
      return safe.length > CONSOLE_LINE_MAX
        ? safe.slice(0, CONSOLE_LINE_MAX)
        : safe;
    });
}

/** Drives husk VMs and templates with the `incus` CLI. */
export class IncusDriver implements HuskDriver, TemplateDriver {
  private readonly incus: string;
  private readonly base: string;
  /** The kind of every husk, template, and build on this host. */
  readonly kind: InstanceKind;
  private readonly copies = new TemplateCopies();
  private readonly log: (message: string) => void;
  /** When `capacity()` last logged a failed pool read (#779). */
  private poolErrorLoggedAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly options: IncusDriverOptions) {
    this.incus = options.incus ?? "incus";
    this.log = options.log ?? ((message) => console.error(message));
    this.base = checkInstanceName(options.base ?? DEFAULT_BASE, "the base VM");
    this.kind = options.kind ?? "vm";
  }

  /**
   * Checks at start that Incus is safe for this host's kind (#56 D4, D5).
   * For `container`, the project must be restricted, must not allow
   * privileged containers or nesting, and the pool of the default profile's
   * root disk must not use `dir`, which does not limit a container's disk.
   * Throws an error that says what to change. For `vm` it checks nothing.
   */
  async checkHost(): Promise<void> {
    if (this.kind !== "container") return;
    const project = this.options.project;
    const { config = {} } = (await this.query(
      `/1.0/projects/${encodeURIComponent(project)}`,
    )) as ProjectInfo;
    const problems: string[] = [];
    if (config.restricted !== "true") {
      problems.push(
        `the Incus project ${project} is not restricted: set restricted=true`,
      );
    }
    // Incus's values: unprivileged (the default), isolated, or allow.
    if (config["restricted.containers.privilege"] === "allow") {
      problems.push(
        `the Incus project ${project} allows privileged containers: unset restricted.containers.privilege, or set it to unprivileged or isolated`,
      );
    }
    // Incus's values: block (the default) or allow.
    if (config["restricted.containers.nesting"] === "allow") {
      problems.push(
        `the Incus project ${project} allows container nesting: unset restricted.containers.nesting, or set it to block`,
      );
    }
    const pool = await this.rootPool();
    const { driver } = (await this.query(
      `/1.0/storage-pools/${encodeURIComponent(pool)}`,
    )) as PoolInfo;
    if (driver === "dir") {
      problems.push(
        `the storage pool ${pool} of the default profile's root disk uses the dir driver, which does not limit a container's disk: put the root disk on a btrfs or zfs pool, such as one from \`incus storage create hd btrfs size=<n>GiB\``,
      );
    }
    if (problems.length > 0) {
      throw new Error(
        `The host agent does not run container husks here: ${problems.join("; ")}.`,
      );
    }
  }

  async list(): Promise<{ huskId: string; state: HuskState }[]> {
    const instances = (await this.query("/1.0/instances?recursion=1")) as {
      name: string;
      status: string;
      config: Record<string, string>;
    }[];
    // Only a VM with the name of its husk ID is a husk, never a template
    // (`tpl-*`) or the base VM (#1029). The control plane acts on each
    // husk in this list.
    return instances.flatMap((instance) => {
      const huskId = instance.config[HUSK_ID_KEY];
      return huskId && instance.name === vmName(huskId)
        ? [{ huskId, state: huskState(instance.status) }]
        : [];
    });
  }

  /**
   * The project's limits less what its instances use. Incus counts every
   * instance's configured memory, paused and stopped ones too, so this is
   * what it lets the next spawn have. Without a project limit, CPUs and
   * memory fall back to the host's totals, and disk to the storage pool of
   * the default profile's root disk: its real size and free space.
   *
   * Without a project CPU limit, all the host's cores are free. Incus adds
   * up the `limits.cpu` of every instance, stopped and paused ones too, but
   * CPU in a VM is a share of time, and memory and disk are the real limits.
   * So CPU never blocks a placement then (#565).
   *
   * The free disk is less the build reserve, never below 0 (#768). So the
   * control plane places no husk in the room of one build, and evicts a
   * stopped husk first when a spawn needs that room. The builds do not
   * check the capacity, so they can use the reserve.
   *
   * With a project disk limit, the free disk is also never more than the
   * real free space of the pool less `POOL_MARGIN_GIB` (#779), because a
   * thin pool can have less room than the quota. The reserve applies after
   * that. If the pool read fails, the free disk is `limit - usage`, and the
   * error is logged at most once in each `POOL_ERROR_LOG_INTERVAL_MS`.
   */
  async capacity(): Promise<Capacity> {
    const [state, host] = (await Promise.all([
      this.query(`/1.0/projects/${this.options.project}/state`),
      this.query("/1.0/resources"),
    ])) as [
      { resources: { cpu: Resource; memory: Resource; disk: Resource } },
      { cpu: { total: number }; memory: { total: number } },
    ];
    const MiB = 1024 * 1024;
    const GiB = 1024 * MiB;
    const { cpu, memory, disk } = state.resources;
    const resource = (r: Resource, hostTotal: number, unit: number) => {
      const total = Math.floor((r.limit >= 0 ? r.limit : hostTotal) / unit);
      return { total, free: Math.max(0, total - Math.ceil(r.usage / unit)) };
    };
    let diskGiB: Capacity["diskGiB"];
    if (disk.limit >= 0) {
      diskGiB = resource(disk, 0, GiB);
      const poolFree = await this.poolFreeGiB();
      if (poolFree !== undefined) {
        diskGiB = {
          ...diskGiB,
          free: Math.max(0, Math.min(diskGiB.free, poolFree - POOL_MARGIN_GIB)),
        };
      }
    } else {
      const pool = await this.poolGiB();
      diskGiB = { total: pool.total, free: Math.max(0, pool.free) };
    }
    const reserve = this.options.buildReserveGiB ?? DEFAULT_BUILD_RESERVE_GIB;
    diskGiB = { ...diskGiB, free: Math.max(0, diskGiB.free - reserve) };
    return {
      cpus:
        cpu.limit >= 0
          ? resource(cpu, 0, 1)
          : { total: host.cpu.total, free: host.cpu.total },
      memoryMiB: resource(memory, host.memory.total, MiB),
      diskGiB,
      gpus: [],
    };
  }

  /**
   * Copies `template` as the husk's VM and starts it. Fails with
   * `no-template` if the template does not exist, or if a build made it from
   * another base VM, and then deletes it.
   */
  async spawn(huskId: string, template: string, size: HuskSize): Promise<void> {
    checkInstanceName(template, "the template");
    const name = vmName(huskId);
    await this.copyTemplate(huskId, template, size, name);
    await this.run(["start", "--", name]);
    try {
      await this.waitForAgent(name);
    } catch (error) {
      if (!(error instanceof BootTimeout)) throw error;
      // A one-time boot problem must not fail the turn (#1163). The VM is
      // the new copy of this spawn: the copy above fails if the name is in
      // use, so this delete never touches a husk with data.
      this.log(`husk ${name} boot timed out, trying again`);
      await this.run(["delete", "-f", "--", name]);
      await this.copyTemplate(huskId, template, size, name);
      await this.run(["start", "--", name]);
      const limit = Math.min(
        this.options.bootTimeoutMs ?? BOOT_TIMEOUT_MS,
        RETRY_BOOT_TIMEOUT_MS,
      );
      await this.waitForAgent(name, limit).catch((second) => {
        if (!(second instanceof BootTimeout)) throw second;
        throw new JobFailure(
          "timeout",
          `${second.message} (tried two times: the first start waited ${this.options.bootTimeoutMs ?? BOOT_TIMEOUT_MS} ms)`,
        );
      });
    }
    await this.waitForDns(name);
  }

  /**
   * Copies `template` as the VM `name` of a husk. Fails with `no-template`
   * if the template does not exist, or if a build made it from another base
   * VM, and then deletes it.
   */
  private async copyTemplate(
    huskId: string,
    template: string,
    size: HuskSize,
    name: string,
  ): Promise<void> {
    let stale = false;
    try {
      await this.copies.track(template, async () => {
        const state = await this.templateState(template);
        if (state !== "current") {
          stale = state === "stale";
          throw new JobFailure(
            "no-template",
            stale
              ? `template ${template} was made from another base VM than ${this.base}, is not a ${this.kind}, or its save did not end, so it was deleted`
              : `no template ${template} on this host`,
          );
        }
        await this.copy(template, name, size, `${HUSK_ID_KEY}=${huskId}`).catch(
          async (error) => {
            // Only a project quota error means "no room" (#669). Any other
            // error fails the job with its own message, as in `wake`.
            if (!QUOTA_ERROR.test(errorMessage(error))) throw error;
            // Incus can leave a partial copy, which holds quota.
            await this.run(["delete", "-f", "--", name]).catch((e) => {
              if (!/not found/i.test(errorMessage(e))) throw e;
            });
            throw new JobFailure(
              "no-capacity",
              `Incus refused to copy template ${template} for husk ${huskId} with ${size.cpus} CPUs, ${size.memoryMiB} MiB, and ${size.diskGiB} GiB: ${errorMessage(error)}`,
            );
          },
        );
      });
    } catch (error) {
      // The spawn fails with no-template also if this delete fails.
      if (stale) await this.deleteTemplate(template).catch(() => {});
      throw error;
    }
  }

  /**
   * Drops a VM guest's page cache before a pause (#156). A container has no
   * guest kernel: its processes use the host's memory, and an unprivileged
   * container cannot write `/proc/sys/vm`. So for a container this does
   * nothing.
   */
  async reclaim(huskId: string): Promise<void> {
    if (this.kind === "container") return;
    const { config } = await this.existing(huskId);
    const { exitCode, stderr } = await this.exec(
      huskId,
      ["sh", "-c", RECLAIM_SCRIPT],
      { user: "root", timeoutMs: RECLAIM_TIMEOUT_MS },
    );
    if (exitCode !== 0) {
      throw new Error(
        `the cache drop exited with code ${exitCode}: ${stderr.trim()}`,
      );
    }
    await Bun.sleep(reclaimWaitMs(config["limits.memory"]));
  }

  async pause(huskId: string): Promise<void> {
    await this.run(["pause", "--", vmName(huskId)]);
  }

  async wake(huskId: string, options: WakeOptions = {}): Promise<void> {
    const name = vmName(huskId);
    const { status, config } = await this.existing(huskId);
    const saved = config[SIZE_KEY];
    if (saved) {
      const { cpu, memory } = JSON.parse(saved) as {
        cpu?: unknown;
        memory?: unknown;
      };
      if (
        typeof cpu !== "string" ||
        typeof memory !== "string" ||
        !CPU_LIMIT.test(cpu) ||
        !MEMORY_LIMIT.test(memory)
      ) {
        throw new Error(`the saved size of VM ${name} is not valid`);
      }
      await this.run([
        "config",
        "set",
        "--",
        name,
        `limits.cpu=${cpu}`,
        `limits.memory=${memory}`,
      ]).catch((error) => {
        // Only a project quota error means "no room". Any other error fails
        // the job with its own message: the control plane waits for room
        // after `no-capacity`, so a wrong one makes a turn wait for all time.
        throw QUOTA_ERROR.test(error.message)
          ? new JobFailure(
              "no-capacity",
              `Incus refused to set husk ${huskId} back to ${cpu} CPUs and ${memory}: ${error.message}`,
            )
          : error;
      });
      await this.run(["config", "unset", "--", name, SIZE_KEY]);
    }
    // `incus start` resumes a frozen VM and boots a stopped one. It fails
    // on a VM that runs, and a VM can run while the host agent has it as
    // paused, such as after Incus started it again (#1029). Then a stop
    // and a delete must not fail, so only wait for the guest.
    if (status !== "Running") await this.run(["start", "--", name]);
    await this.waitForAgent(name, options.guestTimeoutMs);
    await this.waitForDns(name);
  }

  async stop(huskId: string): Promise<void> {
    const name = vmName(huskId);
    const { status, config } = await this.existing(huskId);
    if (status !== "Stopped") {
      await this.forceStop(name);
    }
    // Save the size once: a second stop must not save the shrunk size.
    if (!config[SIZE_KEY]) {
      const size = JSON.stringify({
        cpu: config["limits.cpu"],
        memory: config["limits.memory"],
      });
      await this.run(["config", "set", "--", name, `${SIZE_KEY}=${size}`]);
    }
    await this.run(["config", "set", "--", name, ...STOPPED_LIMITS]);
  }

  async remove(huskId: string): Promise<void> {
    await this.run(["delete", "-f", "--", vmName(huskId)]).catch((error) => {
      if (!/not found/i.test(error.message)) throw error;
    });
  }

  async exec(
    huskId: string,
    command: string[],
    options: ExecOptions,
  ): Promise<ExecOutput> {
    const { timedOut, ...output } = await collect(
      [this.incus, ...this.execArgs(vmName(huskId), command, options)],
      options,
    );
    if (timedOut) {
      throw new JobFailure(
        "timeout",
        `${command[0]} ran longer than ${options.timeoutMs} ms`,
      );
    }
    // Not the command's exit code: Incus lost the connection (#800).
    if (isIncusLost(output.exitCode, output.stderr)) {
      throw new IncusLostError(huskId, output.stderr);
    }
    return output;
  }

  open(huskId: string, command: string[], user: HuskUser): HuskProcess {
    return spawnProcess([
      this.incus,
      ...this.execArgs(vmName(huskId), command, { user }),
    ]);
  }

  openTerminal(
    huskId: string,
    command: string[],
    size: TerminalSize,
  ): HuskTerminal {
    const options = {
      user: "husk" as const,
      cwd: HUSK_REPO_PATH,
      env: { TERM: "xterm-256color" },
    };
    return spawnTerminal(
      [this.incus, ...this.execArgs(vmName(huskId), command, options, "-t")],
      size,
    );
  }

  async templateState(template: string): Promise<TemplateState> {
    checkInstanceName(template, "the template");
    const instance = await this.instance(template);
    if (!instance) return "missing";
    // A save that stopped part way leaves the build ID on the VM.
    if (instance.config[BUILD_ID_KEY]) return "stale";
    // A template of the other kind, such as from before a change of the
    // host's kind (#56 D9). Then the control plane builds a new one.
    if (!this.isKind(instance)) return "stale";
    const made = instance.config[BASE_UUID_KEY];
    if (!made) return "current";
    // While the base VM is rebuilt it can be missing; then keep the template.
    const base = await this.instance(this.base);
    const uuid = base?.config["volatile.uuid"];
    return uuid && uuid !== made ? "stale" : "current";
  }

  async removeBuilds(): Promise<void> {
    for (const instance of await this.instances()) {
      if (!instance.config[BUILD_ID_KEY]) continue;
      await this.run(["delete", "-f", "--", instance.name]);
    }
  }

  async startBuild(buildId: string, size: HuskSize): Promise<string> {
    const base = await this.instance(this.base);
    const uuid = base?.config["volatile.uuid"];
    if (!uuid) {
      throw new Error(`no base VM ${this.base} with a volatile.uuid`);
    }
    if (base && !this.isKind(base)) {
      throw new Error(
        `the base VM ${this.base} is a ${base.type}, but this host runs ${INCUS_TYPE[this.kind]} husks: build it again with husk/build-base.sh --kind ${this.kind}`,
      );
    }
    const name = vmName(buildId);
    await this.copy(this.base, name, size, `${BUILD_ID_KEY}=${buildId}`);
    await this.run(["start", "--", name]);
    await this.waitForAgent(name);
    await this.waitForDns(name);
    return uuid;
  }

  /**
   * Stops a build VM and turns it into a template: sets TEMPLATE_LIMITS, the
   * project ID, and the base VM's UUID, renames it to `template`, and drops
   * its build ID last. If a step fails, the VM keeps its build ID, so
   * `templateState` calls it stale and `removeBuilds` deletes it.
   *
   * The stop is graceful, so the template has a clean journal. If the guest
   * does not shut down in SAVE_STOP_TIMEOUT_S, the stop is forced (#317).
   */
  async saveTemplate(
    buildId: string,
    template: string,
    made: TemplateOrigin,
  ): Promise<void> {
    checkInstanceName(template, "the template");
    const name = vmName(buildId);
    const timeout = String(SAVE_STOP_TIMEOUT_S);
    await this.run(["stop", "--timeout", timeout, "--", name]).catch(
      async (error) => {
        // A guest that shut down just after the timeout is stopped cleanly,
        // and `incus stop --force` refuses a stopped VM.
        const stopped = async () =>
          (await this.instance(name))?.status === "Stopped";
        if (await stopped()) {
          this.log(
            `the graceful stop of build VM ${name} failed, but the VM is stopped: ${errorMessage(error)}`,
          );
          return;
        }
        this.log(
          `the graceful stop of build VM ${name} failed (timeout ${timeout} s), so the host agent forces the stop: ${errorMessage(error)}`,
        );
        // The guest can also shut down during the sync before the forced stop.
        await this.forceStop(name).catch(async (forceError) => {
          if (!(await stopped())) throw forceError;
          this.log(
            `the forced stop of build VM ${name} failed, but the VM is stopped: ${errorMessage(forceError)}`,
          );
        });
      },
    );
    await this.run([
      "config",
      "set",
      "--",
      name,
      `limits.cpu=${TEMPLATE_LIMITS.cpus}`,
      `limits.memory=${TEMPLATE_LIMITS.memoryMiB}MiB`,
      `${TEMPLATE_PROJECT_KEY}=${made.projectId}`,
      `${BASE_UUID_KEY}=${made.baseUuid}`,
    ]);
    await this.run(["move", "--", name, template]);
    await this.run(["config", "unset", "--", template, BUILD_ID_KEY]);
  }

  async listTemplates(): Promise<{ name: string; projectId: string }[]> {
    // A husk copied from a template keeps the template's keys, so skip husks.
    return (await this.instances()).flatMap(({ name, config }) => {
      const projectId = config[TEMPLATE_PROJECT_KEY];
      return projectId && !config[HUSK_ID_KEY] && !config[BUILD_ID_KEY]
        ? [{ name, projectId }]
        : [];
    });
  }

  async deleteTemplate(template: string): Promise<void> {
    checkInstanceName(template, "the template");
    await this.copies.delete(template, async () => {
      await this.run(["delete", "-f", "--", template]).catch((error) => {
        if (!/not found/i.test(error.message)) throw error;
      });
    });
  }

  /**
   * True if the instance is of this host's kind. An instance without a type,
   * as from an older stub, counts as one.
   */
  private isKind(instance: Instance): boolean {
    return !instance.type || instance.type === INCUS_TYPE[this.kind];
  }

  /**
   * Copies a stopped VM with the given size and one extra config key. A
   * container gets its own UID range (#56 D4), so a process that gets out of
   * one container as a mapped UID does not own the files of other husks.
   */
  private async copy(
    source: string,
    name: string,
    size: HuskSize,
    key: string,
  ): Promise<void> {
    const isolated =
      this.kind === "container" ? ["-c", "security.idmap.isolated=true"] : [];
    await this.run([
      "copy",
      "--instance-only",
      "-c",
      key,
      ...isolated,
      "-c",
      `limits.cpu=${size.cpus}`,
      "-c",
      `limits.memory=${size.memoryMiB}MiB`,
      "-d",
      `root,size=${size.diskGiB}GiB`,
      "--",
      source,
      name,
    ]);
  }

  private async instances(): Promise<Instance[]> {
    return (await this.query("/1.0/instances?recursion=1")) as Instance[];
  }

  /** A husk's VM. Throws JobFailure `husk-not-found` if it does not exist. */
  private async existing(huskId: string): Promise<Instance> {
    const instance = await this.instance(vmName(huskId));
    if (!instance) {
      throw new JobFailure("husk-not-found", `no VM for husk ${huskId}`);
    }
    return instance;
  }

  /** One instance, or undefined if it does not exist. */
  private async instance(name: string): Promise<Instance | undefined> {
    try {
      return (await this.query(`/1.0/instances/${name}`)) as Instance;
    } catch (error) {
      if (/not found/i.test(errorMessage(error))) return undefined;
      throw error;
    }
  }

  private execArgs(
    name: string,
    command: string[],
    options: Pick<ExecOptions, "user" | "cwd" | "env">,
    /** `-T` for pipes, or `-t` for a PTY in the husk. */
    terminal: "-T" | "-t" = "-T",
  ): string[] {
    const args = ["--project", this.options.project, "exec", terminal];
    if (options.user === "husk") {
      args.push("--user", String(HUSK_UID), "--group", String(HUSK_UID));
      for (const env of HUSK_ENV) args.push("--env", env);
    }
    if (options.cwd) args.push("--cwd", options.cwd);
    for (const [key, value] of Object.entries(options.env ?? {})) {
      args.push("--env", `${key}=${value}`);
    }
    // The first `--` ends incus's flags, the second starts the command.
    return [...args, "--", name, "--", ...command];
  }

  /**
   * A forced stop loses what the guest has not written to its disk yet, so
   * write it first. A sync that fails or hangs does not block the stop.
   */
  private async forceStop(name: string): Promise<void> {
    await collect(
      [this.incus, ...this.execArgs(name, ["sync"], { user: "root" })],
      { timeoutMs: SYNC_TIMEOUT_MS },
    );
    await this.run(["stop", "--force", "--", name]);
  }

  /**
   * `incus start` returns before the guest runs commands; wait for its agent.
   * A container runs `incus exec` about 0.25 s after the start, before
   * systemd and the network are up (#56 D4). So for a container, also wait
   * until `systemctl is-system-running --wait` prints `running` or
   * `degraded`, inside the same time limit. If the agent answers only at
   * the deadline, the state is read one time after it (#826).
   */
  private async waitForAgent(name: string, timeoutMs?: number): Promise<void> {
    const clock = this.options.bootClock ?? REAL_BOOT_CLOCK;
    const started = clock.now();
    await this.waitForBoot(
      name,
      clock,
      started,
      timeoutMs ?? this.options.bootTimeoutMs ?? BOOT_TIMEOUT_MS,
    ).catch(async (error) => {
      if (error instanceof BootTimeout) await this.logConsoleTail(name);
      throw error;
    });
    // One line for each boot, so we can see the real boot times under load (#853).
    const seconds = ((clock.now() - started) / 1000).toFixed(1);
    this.log(`husk ${name} booted in ${seconds} s`);
  }

  /**
   * Logs the filtered tail of a VM's console log after a boot timeout, so
   * the log shows where the boot stopped (#1163). A failed read is logged
   * and does not change the job's result. A container has no boot console.
   */
  private async logConsoleTail(name: string): Promise<void> {
    if (this.kind !== "vm") return;
    try {
      const output = await collect(
        [
          this.incus,
          "--project",
          this.options.project,
          "console",
          "--show-log",
          "--",
          name,
        ],
        { timeoutMs: CONSOLE_TIMEOUT_MS },
      );
      if (output.timedOut) {
        throw new Error(`it ran longer than ${CONSOLE_TIMEOUT_MS} ms`);
      }
      if (output.exitCode !== 0) {
        throw new Error(`incus console failed: ${outputError(output)}`);
      }
      const lines = consoleTail(output.stdout);
      this.log(
        `husk ${name} boot timed out; the last ${lines.length} lines of its console log, without lines that can hold a secret:\n${lines.map((line) => `  | ${line}`).join("\n")}`,
      );
    } catch (error) {
      this.log(
        `could not read the console log of husk ${name} after its boot timed out: ${restoreLogReason(errorMessage(error))}`,
      );
    }
  }

  private async waitForBoot(
    name: string,
    clock: BootClock,
    started: number,
    timeoutMs: number,
  ): Promise<void> {
    const deadline = started + timeoutMs;
    const argv = [
      this.incus,
      ...this.execArgs(name, ["true"], { user: "root" }),
    ];
    let answered = false;
    while (clock.now() < deadline) {
      if ((await collect(argv)).exitCode === 0) {
        answered = true;
        break;
      }
      await clock.sleep(200);
    }
    if (!answered) {
      throw new BootTimeout(
        `VM ${name} did not answer incus exec within ${timeoutMs} ms`,
      );
    }
    if (this.kind !== "container") return;
    const wait = [
      this.incus,
      ...this.execArgs(name, ["systemctl", "is-system-running", "--wait"], {
        user: "root",
      }),
    ];
    let state = "";
    while (clock.now() < deadline) {
      // It exits 1 for degraded, so read what it prints.
      const output = await collect(wait, {
        timeoutMs: Math.max(1, deadline - clock.now()),
      });
      state = output.stdout.trim();
      if (SYSTEMD_STATES.has(state)) return;
      await clock.sleep(200);
    }
    // No check gave a state (#826): the agent answered at or near the
    // deadline, or each --wait check was killed at the deadline with no
    // output, as when systemd hangs in `starting`. Read the state one time
    // without --wait, which answers at once, so the error names the last
    // state, or the boot ends if systemd is up.
    if (!state) {
      const output = await collect(
        [
          this.incus,
          ...this.execArgs(name, ["systemctl", "is-system-running"], {
            user: "root",
          }),
        ],
        { timeoutMs: SYSTEMD_LAST_CHECK_TIMEOUT_MS },
      );
      state = output.stdout.trim();
      if (SYSTEMD_STATES.has(state)) return;
    }
    throw new BootTimeout(
      `container ${name} did not reach the systemd state running or degraded within ${timeoutMs} ms${state ? ` (last state: ${state})` : ""}`,
    );
  }

  /**
   * The agent answers before the guest's network works, and a clone that
   * starts then fails with "Could not resolve host" (#445). A build VM has
   * the same gap before its template clone (#453). Wait until
   * `getent hosts` resolves, once a second, as `husk/build-base.sh` does.
   */
  private async waitForDns(name: string): Promise<void> {
    const timeoutMs = this.options.dnsTimeoutMs ?? DNS_TIMEOUT_MS;
    const intervalMs = this.options.dnsIntervalMs ?? DNS_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    const argv = [
      this.incus,
      ...this.execArgs(name, ["getent", "hosts", DNS_PROBE_HOST], {
        user: "root",
      }),
    ];
    while (true) {
      const { exitCode } = await collect(argv, {
        timeoutMs: DNS_PROBE_TIMEOUT_MS,
      });
      if (exitCode === 0) return;
      if (Date.now() >= deadline) break;
      await Bun.sleep(intervalMs);
    }
    throw new JobFailure(
      "timeout",
      `no DNS in the husk: VM ${name} did not resolve ${DNS_PROBE_HOST} within ${timeoutMs} ms`,
    );
  }

  /** The pool that the default profile's root disk is on. */
  private async rootPool(): Promise<string> {
    const profile = (await this.query("/1.0/profiles/default")) as {
      devices: Record<string, { type?: string; path?: string; pool?: string }>;
    };
    const root = Object.values(profile.devices).find(
      (device) => device.type === "disk" && device.path === "/",
    );
    if (!root?.pool) throw new Error("the default profile has no root disk");
    return root.pool;
  }

  /**
   * The real free space in GiB of the root pool, or undefined if the read
   * fails. A failure is logged at most once in each
   * `POOL_ERROR_LOG_INTERVAL_MS` (#779).
   */
  private async poolFreeGiB(): Promise<number | undefined> {
    try {
      return (await this.poolGiB()).free;
    } catch (error) {
      const now = Date.now();
      if (now - this.poolErrorLoggedAt >= POOL_ERROR_LOG_INTERVAL_MS) {
        this.poolErrorLoggedAt = now;
        this.log(
          `cannot read the pool space, so the free disk is the project limit less its usage: ${errorMessage(error)}`,
        );
      }
      return undefined;
    }
  }

  /**
   * The size and the real free space in whole GiB of the root pool. Throws
   * if Incus gives a pool space that is not a number (#779).
   */
  private async poolGiB(): Promise<{ total: number; free: number }> {
    const space = await this.poolSpace();
    const GiB = 1024 ** 3;
    const total = Math.floor(space?.total / GiB);
    const free = Math.floor((space?.total - space?.used) / GiB);
    if (!Number.isFinite(free)) {
      throw new Error(
        `the pool space is not a number: ${JSON.stringify(space)}`,
      );
    }
    return { total, free };
  }

  /** The size and use of the pool that the default profile's root disk is on. */
  private async poolSpace(): Promise<{ total: number; used: number }> {
    const pool = await this.rootPool();
    const resources = (await this.query(
      `/1.0/storage-pools/${encodeURIComponent(pool)}/resources`,
    )) as { space: { total: number; used: number } };
    return resources.space;
  }

  private async query(path: string): Promise<unknown> {
    const separator = path.includes("?") ? "&" : "?";
    const output = await this.run([
      "query",
      "--",
      `${path}${separator}project=${encodeURIComponent(this.options.project)}`,
    ]);
    return JSON.parse(output);
  }

  private async run(args: string[]): Promise<string> {
    // `incus query` refuses --project; its paths carry `?project=` instead.
    const project =
      args[0] === "query" ? [] : ["--project", this.options.project];
    const output = await collect([this.incus, ...project, ...args]);
    if (output.exitCode !== 0) {
      throw new Error(`incus ${args[0]} failed: ${outputError(output)}`);
    }
    return output.stdout;
  }
}
