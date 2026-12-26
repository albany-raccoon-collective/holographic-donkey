import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import {
  type PortalUrlPattern,
  PortalUrlPatternSchema,
  portalUrlFor,
} from "../../packages/protocol/src/env.ts";
import type {
  ServiceState,
  ServiceStatus,
  ServicesReport,
} from "../../packages/protocol/src/host-protocol.ts";
import {
  PORTAL_URL_PATH,
  THREAD_ID_PATH,
} from "../../packages/protocol/src/husk.ts";
import {
  clip,
  MAX_CONFIG_ERROR,
  PUBLIC_URL_REF,
  parseServices,
  REPO_DIR,
  SERVICES_FILE,
  type ServiceSpec,
  type ServicesConfig,
} from "./config.ts";

// hd-services runs the entries of the repo's `.amp/services.yaml` as systemd
// user units of `husk` (#79). Claude Code, a terminal user, and the host
// agent all use it. The host agent bundles it with its YAML parser into one
// Node script and installs it in each husk as
// /opt/holographic-donkey/hd-services.mjs, with /usr/local/bin/hd-services.

const USAGE = `Usage: hd-services <command> [--json] [name...]

Runs the services in ${REPO_DIR}/${SERVICES_FILE} as systemd user units.

  list               The declared services, their ports, and their portals.
  status             The health of each service.
  logs <name> [...]  The log of a service. Other options go to journalctl, such as -f.
  ensure             Start every service, and apply changes to the file.
                     It waits up to 60 s for the services to be ready.
  restart [name...]  Restart services (default: all), and wait as ensure does.
  stop [name...]     Stop services (default: all). They stay stopped when the husk starts again.
  watch              Print a JSON report line each time the health changes.

--json prints the report as JSON. ensure --boot is what the host agent runs
when the husk starts: it does not wait, and it does not start a service that
"hd-services stop" stopped.`;

const HOME = process.env.HOME || "/home/husk";
const UNIT_DIR = join(HOME, ".config/systemd/user");
const STATE_DIR = join(HOME, ".local/state/hd-services");
const PORTS_FILE = join(STATE_DIR, "ports.json");
const ENV_FILE = join(HOME, ".env");
const PORT_RANGE = [20000, 29999] as const;
/** How long a service may take to pass its first check before it is unhealthy. */
const START_LIMIT_MS = 60_000;
/** A service with nothing to check is ready after this long. */
const NO_CHECK_READY_MS = 5_000;
const CHECK_TIMEOUT_MS = 2_000;
const WATCH_INTERVAL_MS = 5_000;
/**
 * How long restart and ensure wait for systemd to run their jobs (#684). A
 * stop can take TimeoutStopSec (10 s) and then the start.
 */
const JOB_WAIT_MS = 30_000;
const JOB_POLL_MS = 100;

const unitName = (name: string) => `hd-svc-${name}.service`;
/** Matches a unit name of unitName(), and takes the service name. */
const UNIT_NAME = /^hd-svc-(.+)\.service$/;
const unitPath = (name: string) => join(UNIT_DIR, unitName(name));
const scriptPath = (name: string) => join(STATE_DIR, `hd-svc-${name}.sh`);

/** Quotes a value for bash. */
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export class UsageError extends Error {}

// systemd

function systemctl(args: string[], check = true): string {
  const result = spawnSync("systemctl", ["--user", ...args], {
    encoding: "utf8",
  });
  if (check && result.status !== 0) {
    throw new Error(
      `systemctl --user ${args.join(" ")} failed: ${(result.stderr || result.error?.message || `exit code ${result.status}`).trim()}`,
    );
  }
  return result.stdout ?? "";
}

const PROPERTIES = [
  "Id",
  "ActiveState",
  "SubState",
  "UnitFileState",
  "NRestarts",
  "ExecMainCode",
  "ExecMainStatus",
  "Result",
  "InvocationID",
  "ActiveEnterTimestamp",
  "StateChangeTimestamp",
  "Job",
];

type UnitProps = Record<string, string>;

/** The properties of each unit, by service name, also for units that do not exist. */
function showUnits(names: string[]): Map<string, UnitProps> {
  const units = new Map<string, UnitProps>();
  if (names.length === 0) return units;
  const out = systemctl([
    "show",
    "--timestamp=unix",
    `--property=${PROPERTIES.join(",")}`,
    "--",
    ...names.map(unitName),
  ]);
  for (const block of out.split("\n\n")) {
    const props: UnitProps = {};
    for (const line of block.split("\n")) {
      const at = line.indexOf("=");
      if (at > 0) props[line.slice(0, at)] = line.slice(at + 1);
    }
    const match = UNIT_NAME.exec(props.Id ?? "");
    if (match?.[1]) units.set(match[1], props);
  }
  return units;
}

/** Milliseconds since the epoch from a `--timestamp=unix` value such as `@1765550000`. */
function timestampMs(value: string | undefined): number | undefined {
  const match = /^@(\d+)$/.exec(value ?? "");
  return match?.[1] ? Number(match[1]) * 1000 : undefined;
}

/** Why a unit stopped, such as "exited with code 3". */
function exitMessage(props: UnitProps): string {
  const status = props.ExecMainStatus ?? "0";
  // ExecMainCode is a CLD_* code: 1 exited, 2 killed, 3 dumped core.
  const how =
    props.ExecMainCode === "1"
      ? `exited with code ${status}`
      : props.ExecMainCode === "2" || props.ExecMainCode === "3"
        ? `was killed by signal ${status}`
        : "stopped";
  const result =
    props.Result && props.Result !== "success" ? ` (${props.Result})` : "";
  return `${how}${result}`;
}

// Files

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Writes a file through a rename, and returns true if its text changed. */
function writeIfChanged(path: string, text: string): boolean {
  if (readText(path) === text) return false;
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o644 });
  renameSync(tmp, path);
  return true;
}

function loadConfig(): ServicesConfig {
  let text: string | null;
  try {
    text = readText(join(REPO_DIR, SERVICES_FILE));
  } catch (error) {
    return {
      ok: false,
      error: clip(
        `${SERVICES_FILE}: ${(error as Error).message}`,
        MAX_CONFIG_ERROR,
      ),
    };
  }
  return parseServices(text);
}

/**
 * What the host agent wrote for this husk at its last spawn or wake (#162):
 * the portal URL pattern and the thread ID, or null when a file is missing.
 * A pattern that is not valid counts as missing.
 */
export interface HuskIdentity {
  portalUrl: PortalUrlPattern | null;
  threadId: string | null;
}

function loadIdentity(): HuskIdentity {
  const pattern = readText(PORTAL_URL_PATH)?.trim() ?? "";
  const parsed = PortalUrlPatternSchema.safeParse(pattern);
  return {
    portalUrl: parsed.success ? parsed.data : null,
    threadId: readText(THREAD_ID_PATH)?.trim() || null,
  };
}

function loadPorts(): Record<string, number> {
  try {
    const value = JSON.parse(readText(PORTS_FILE) ?? "{}");
    const ports: Record<string, number> = {};
    for (const [name, port] of Object.entries(value ?? {})) {
      if (Number.isInteger(port)) ports[name] = port as number;
    }
    return ports;
  } catch {
    return {};
  }
}

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "0.0.0.0", () => server.close(() => resolve(true)));
  });
}

/**
 * The port of each service: the one in the file, or one the tool picked
 * before, kept in ports.json so it stays the same across restarts. Picks a
 * free port for each service that has neither.
 */
async function assignPorts(
  specs: ServiceSpec[],
): Promise<Record<string, number>> {
  const ports = loadPorts();
  const used = new Set([
    ...Object.values(ports),
    ...specs.flatMap((s) => (s.port ? [s.port] : [])),
  ]);
  let changed = false;
  for (const spec of specs) {
    if (spec.port || ports[spec.name]) continue;
    for (let port = PORT_RANGE[0]; port <= PORT_RANGE[1]; port++) {
      if (used.has(port) || !(await portIsFree(port))) continue;
      ports[spec.name] = port;
      used.add(port);
      changed = true;
      break;
    }
  }
  if (changed) writeIfChanged(PORTS_FILE, `${JSON.stringify(ports)}\n`);
  return ports;
}

/**
 * The script the unit runs with `bash -l`. It loads the husk's secrets as
 * the #80 setup wrapper does, so a value with quotes, `$`, or a backslash
 * reaches the service unchanged; systemd's EnvironmentFile= would read them
 * in another way. Then it sets `PORT`, `AMP_THREAD_ID`, `PUBLIC_URL` for a
 * service with a portal (#162), and the service's env, with each
 * `${services.<name>.publicURL}` replaced, and runs its command. The values
 * are in the script, so a new pattern changes the unit's hash.
 */
function renderScript(
  spec: ServiceSpec,
  ports: (name: string) => number,
  identity: HuskIdentity,
): string {
  const { portalUrl, threadId } = identity;
  const publicUrl = (name: string) =>
    portalUrl ? portalUrlFor(portalUrl, ports(name)) : "";
  return [
    "# Written by hd-services from .amp/services.yaml. Do not edit.",
    "set -a",
    `if [ -e ${quote(ENV_FILE)} ]; then . ${quote(ENV_FILE)} || exit 1; fi`,
    "set +a",
    `export PORT=${ports(spec.name)}`,
    ...(threadId ? [`export AMP_THREAD_ID=${quote(threadId)}`] : []),
    ...(portalUrl && spec.portal
      ? [`export PUBLIC_URL=${quote(publicUrl(spec.name))}`]
      : []),
    ...Object.entries(spec.env).map(
      ([key, value]) =>
        `export ${key}=${quote(
          value.replace(PUBLIC_URL_REF, (_, name: string) => publicUrl(name)),
        )}`,
    ),
    `cd -- ${quote(spec.cwd)} || exit 1`,
    spec.command,
    "",
  ].join("\n");
}

/** The unit, with Amp's restart policy. The Description holds a hash of the spec. */
function renderUnit(name: string, script: string): string {
  const hash = createHash("sha256").update(script).digest("hex").slice(0, 16);
  return `[Unit]
Description=hd-services ${name} ${hash}
StartLimitIntervalSec=60
StartLimitBurst=10

[Service]
ExecStart=/bin/bash -l ${scriptPath(name)}
Restart=always
RestartSec=2
# A service cannot gain privileges, such as through a setuid program.
NoNewPrivileges=yes
TimeoutStopSec=10

[Install]
WantedBy=default.target
`;
}

/** The names of the services that have a unit file. */
function unitsOnDisk(): string[] {
  if (!existsSync(UNIT_DIR)) return [];
  return readdirSync(UNIT_DIR).flatMap((file) => {
    const match = UNIT_NAME.exec(file);
    return match?.[1] ? [match[1]] : [];
  });
}

/** Stops a unit and removes its files. */
function removeUnit(name: string): void {
  if (!existsSync(unitPath(name))) return;
  systemctl(["disable", "--now", "--", unitName(name)], false);
  rmSync(unitPath(name), { force: true });
  rmSync(scriptPath(name), { force: true });
}

// Health

/** What the monitor saw of one service in earlier reports. */
interface ServiceHistory {
  invocation: string;
  state: ServiceState;
  since: string;
  firstSeen: number;
  wasReady: boolean;
  failures: number;
}

function tcpOpens(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(CHECK_TIMEOUT_MS, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function httpOk(port: number, path: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.status >= 200 && response.status < 400;
  } catch {
    return false;
  }
}

/** Keeps what it saw of each service, so `watch` can tell a dead server from a slow start. */
export class Monitor {
  private readonly history = new Map<string, ServiceHistory>();

  /** Tests give their own config and unit properties. */
  constructor(
    private readonly load: () => ServicesConfig = loadConfig,
    private readonly show: typeof showUnits = showUnits,
    private readonly identity: () => HuskIdentity = loadIdentity,
  ) {}

  async report(): Promise<ServicesReport> {
    const config = this.load();
    if (!config.ok) return { configError: config.error, services: [] };
    const hasPortalUrl = this.identity().portalUrl !== null;
    const ports = loadPorts();
    const units = this.show(config.services.map((s) => s.name));
    const services = await Promise.all(
      config.services.map((spec) =>
        this.status(
          spec,
          spec.port ?? ports[spec.name] ?? null,
          units.get(spec.name) ?? {},
          hasPortalUrl,
        ),
      ),
    );
    for (const name of this.history.keys()) {
      if (!config.services.some((s) => s.name === name)) {
        this.history.delete(name);
      }
    }
    return { configError: null, services };
  }

  private async status(
    spec: ServiceSpec,
    port: number | null,
    props: UnitProps,
    hasPortalUrl: boolean,
  ): Promise<ServiceStatus> {
    const now = Date.now();
    const invocation = props.InvocationID ?? "";
    let history = this.history.get(spec.name);
    const first = !history;
    if (!history || history.invocation !== invocation) {
      history = {
        invocation,
        state: history?.state ?? "stopped",
        since: history?.since ?? "",
        firstSeen: now,
        wasReady: false,
        failures: 0,
      };
      this.history.set(spec.name, history);
    }

    let state: ServiceState;
    let problem: string | null = null;
    const active = props.ActiveState ?? "inactive";
    if (spec.needsPublicUrl.length > 0 && !hasPortalUrl) {
      state = "failed";
      problem = `env needs the public URL of ${spec.needsPublicUrl.join(", ")}, but this husk has no portal URLs yet`;
    } else if (active === "failed") {
      state = "failed";
      problem = exitMessage(props);
    } else if (active === "activating" && props.SubState === "auto-restart") {
      state = "starting";
      problem = `restarting: it ${exitMessage(props)}`;
    } else if (["active", "activating", "reloading"].includes(active)) {
      const activeFor =
        now - (timestampMs(props.ActiveEnterTimestamp) ?? history.firstSeen);
      const ok =
        active !== "active"
          ? false
          : spec.health && port
            ? await httpOk(port, spec.health)
            : spec.port || spec.portal
              ? port !== null && (await tcpOpens(port))
              : activeFor >= NO_CHECK_READY_MS;
      if (ok) {
        history.wasReady = true;
        history.failures = 0;
        state = "ready";
      } else if (history.wasReady) {
        history.failures++;
        state = history.failures >= 3 ? "unhealthy" : "ready";
      } else {
        state = activeFor > START_LIMIT_MS ? "unhealthy" : "starting";
      }
      if (state === "unhealthy") {
        problem = history.wasReady
          ? "the health check failed three times in a row"
          : "the health check did not pass within 60 s";
      }
    } else {
      state = "stopped";
    }

    if (first || history.state !== state || !history.since) {
      const changed = first
        ? timestampMs(props.StateChangeTimestamp)
        : undefined;
      history.since = new Date(changed ?? now).toISOString();
      history.state = state;
    }
    const message = [problem, ...spec.warnings].filter(Boolean).join("; ");
    return {
      name: spec.name,
      state,
      port,
      restarts: Number(props.NRestarts) || 0,
      message: message ? message.slice(0, 500) : null,
      since: history.since,
      portal: spec.portal,
    };
  }
}

// Commands

/** The declared services with these names, or all of them. */
function selectServices(specs: ServiceSpec[], names: string[]): ServiceSpec[] {
  for (const name of names) {
    if (!specs.some((s) => s.name === name)) {
      throw new UsageError(`${SERVICES_FILE} declares no service ${name}`);
    }
  }
  return names.length === 0
    ? specs
    : specs.filter((s) => names.includes(s.name));
}

export interface ApplyOptions {
  names: string[];
  /** Restart each service, changed or not. */
  restart: boolean;
  /** Leave a service that `stop` stopped (its unit is disabled) stopped. */
  keepStopped: boolean;
  /**
   * If set, wait up to this long until systemd ran the jobs: no unit has a
   * queued job, and after a restart each unit has a new InvocationID (#684).
   */
  waitMs?: number;
}

/**
 * Waits until no unit has a queued job and, if `before` is given, each unit
 * has another InvocationID than in `before`. systemctl --no-block returns
 * before the job runs, so without this wait a report can show the unit
 * while it stops (`stopped`) or the old process (`ready`).
 */
async function waitForJobs(
  names: string[],
  before: Map<string, UnitProps> | null,
  show: typeof showUnits,
  timeoutMs: number,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const units = show(names);
    const pending = names.filter((name) => {
      const props = units.get(name) ?? {};
      if (props.Job) return true;
      return (
        before !== null &&
        (props.InvocationID ?? "") === (before.get(name)?.InvocationID ?? "")
      );
    });
    if (pending.length === 0) return null;
    if (Date.now() >= deadline) {
      return `systemd job wait time-out: systemd did not ${before ? "restart" : "start"} ${pending.join(", ")} within ${timeoutMs / 1000} s (not an error in ${SERVICES_FILE})`;
    }
    await new Promise((resolve) => setTimeout(resolve, JOB_POLL_MS));
  }
}

/**
 * The apply options of a command. `ensure --boot` is the host agent's call
 * at spawn and wake: it does not wait, and it keeps stopped services
 * stopped. `ensure` and `restart` wait for their jobs (#684).
 */
export function applyOptions(
  command: "ensure" | "restart",
  names: string[],
  boot: boolean,
): ApplyOptions {
  if (command === "restart") {
    return { names, restart: true, keepStopped: false, waitMs: JOB_WAIT_MS };
  }
  return {
    names,
    restart: false,
    keepStopped: boot,
    waitMs: boot ? undefined : JOB_WAIT_MS,
  };
}

/** Writes the units for the file, removes the units it no longer declares, and starts the services. */
export async function apply(
  options: ApplyOptions,
  config: ServicesConfig = loadConfig(),
  identity: HuskIdentity = loadIdentity(),
  show: typeof showUnits = showUnits,
): Promise<string | null> {
  if (!config.ok) return config.error;
  const specs = selectServices(config.services, options.names);
  // Every service gets a port, so a reference to a service that this run
  // does not start still resolves.
  const ports = await assignPorts(config.services);
  const portOf = (name: string) => {
    const spec = config.services.find((s) => s.name === name);
    return spec?.port ?? (ports[name] as number);
  };
  let reload = false;
  if (options.names.length === 0) {
    for (const name of unitsOnDisk()) {
      if (config.services.some((s) => s.name === name)) continue;
      removeUnit(name);
      reload = true;
    }
  }
  const start: string[] = [];
  const startNames: string[] = [];
  const changed: string[] = [];
  for (const spec of specs) {
    if (spec.needsPublicUrl.length > 0 && !identity.portalUrl) {
      // It cannot start until the husk has portal URLs; status says why.
      reload ||= existsSync(unitPath(spec.name));
      removeUnit(spec.name);
      continue;
    }
    const existed = existsSync(unitPath(spec.name));
    const stopped =
      existed &&
      options.keepStopped &&
      systemctl(["is-enabled", "--", unitName(spec.name)], false).trim() ===
        "disabled";
    const script = renderScript(spec, portOf, identity);
    const scriptChanged = writeIfChanged(scriptPath(spec.name), script);
    const unitChanged = writeIfChanged(
      unitPath(spec.name),
      renderUnit(spec.name, script),
    );
    reload ||= unitChanged;
    if (stopped) continue;
    start.push(unitName(spec.name));
    startNames.push(spec.name);
    if (existed && (scriptChanged || unitChanged)) {
      changed.push(unitName(spec.name));
    }
  }
  if (reload) systemctl(["daemon-reload"]);
  if (start.length === 0) return null;
  // A unit at its start limit stays failed until reset-failed.
  systemctl(["reset-failed", "--", ...start], false);
  systemctl(["enable", "--quiet", "--", ...start]);
  let before: Map<string, UnitProps> | null = null;
  if (options.restart) {
    if (options.waitMs !== undefined) before = show(startNames);
    systemctl(["restart", "--no-block", "--", ...start]);
  } else {
    if (changed.length > 0) {
      systemctl(["try-restart", "--no-block", "--", ...changed]);
    }
    systemctl(["start", "--no-block", "--", ...start]);
  }
  if (options.waitMs === undefined) return null;
  return waitForJobs(startNames, before, show, options.waitMs);
}

function stop(names: string[]): string | null {
  const config = loadConfig();
  const declared = config.ok ? config.services.map((s) => s.name) : [];
  for (const name of names) {
    if (!declared.includes(name) && !unitsOnDisk().includes(name)) {
      throw new UsageError(`there is no service ${name}`);
    }
  }
  const targets = (names.length > 0 ? names : unitsOnDisk()).filter((name) =>
    existsSync(unitPath(name)),
  );
  if (targets.length > 0) {
    systemctl(["disable", "--now", "--quiet", "--", ...targets.map(unitName)]);
  }
  return config.ok ? null : config.error;
}

/** Checks until no service in `names` is starting, for up to 60 s. */
async function waitUntilSettled(
  monitor: Monitor,
  names: string[],
): Promise<ServicesReport> {
  const deadline = Date.now() + START_LIMIT_MS + CHECK_TIMEOUT_MS;
  for (;;) {
    const report = await monitor.report();
    const waiting = report.services.some(
      (s) =>
        (names.length === 0 || names.includes(s.name)) &&
        s.state === "starting",
    );
    if (!waiting || Date.now() > deadline) return report;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function printTable(report: ServicesReport): void {
  if (report.configError) console.error(report.configError);
  if (report.services.length === 0 && !report.configError) {
    console.log(`No services in ${SERVICES_FILE}.`);
    return;
  }
  const rows = [
    ["NAME", "STATE", "PORT", "RESTARTS", "MESSAGE"],
    ...report.services.map((s) => [
      s.name,
      s.state,
      s.port === null ? "-" : String(s.port),
      String(s.restarts),
      s.message ?? "",
    ]),
  ];
  const widths = rows[0]?.map((_, i) =>
    Math.max(...rows.map((row) => row[i]?.length ?? 0)),
  ) as number[];
  for (const row of rows) {
    console.log(
      row
        .map((cell, i) => cell.padEnd(widths[i] ?? 0))
        .join("  ")
        .trimEnd(),
    );
  }
}

function printList(): void {
  const config = loadConfig();
  if (!config.ok) {
    console.error(config.error);
    process.exitCode = 1;
    return;
  }
  if (config.services.length === 0) {
    console.log(`No services in ${SERVICES_FILE}.`);
    return;
  }
  const ports = loadPorts();
  for (const spec of config.services) {
    const port = spec.port ?? ports[spec.name] ?? "picked at start";
    const portal = spec.portal ? `, portal "${spec.portal.title}"` : "";
    console.log(`${spec.name}: port ${port}${portal}, in ${spec.cwd}`);
    console.log(`  ${spec.command.trim().replaceAll("\n", "\n  ")}`);
  }
}

async function watch(): Promise<never> {
  const monitor = new Monitor();
  let last = "";
  for (;;) {
    try {
      const line = JSON.stringify(await monitor.report());
      if (line !== last) {
        process.stdout.write(`${line}\n`);
        last = line;
      }
    } catch (error) {
      console.error(`hd-services watch: ${(error as Error).message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, WATCH_INTERVAL_MS));
  }
}

export async function main(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  const json = rest.includes("--json");
  const boot = rest.includes("--boot");
  const names = rest.filter((a) => !a.startsWith("--"));
  const monitor = new Monitor();
  const finish = async (error: string | null, waitFor?: string[]) => {
    const report = waitFor
      ? await waitUntilSettled(monitor, waitFor)
      : await monitor.report();
    if (error && !report.configError) report.configError = error;
    if (json) console.log(JSON.stringify(report));
    else printTable(report);
    if (report.configError) process.exitCode = 1;
  };
  switch (command) {
    case "list":
      if (json) return finish(null);
      return printList();
    case "status":
      return finish(null);
    case "ensure": {
      const error = await apply(applyOptions("ensure", names, boot));
      return finish(error, boot || error ? undefined : names);
    }
    case "restart": {
      const error = await apply(applyOptions("restart", names, boot));
      return finish(error, error ? undefined : names);
    }
    case "stop":
      return finish(stop(names));
    case "logs": {
      const [name, ...more] = rest;
      if (!name) throw new UsageError("hd-services logs needs a service name");
      const result = spawnSync(
        "journalctl",
        ["--user", "--unit", unitName(name), "--no-pager", ...more],
        { stdio: "inherit" },
      );
      process.exitCode = result.status ?? 1;
      return;
    }
    case "watch":
      return watch();
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      return;
    default:
      throw new UsageError(`unknown command ${command}\n\n${USAGE}`);
  }
}
