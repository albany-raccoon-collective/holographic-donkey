// Tests how hd-setup plans the limits of the project husks, without Incus:
// each test sources hd-setup in bash with a stub /proc/meminfo and an install
// state in a temporary directory.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hdSetup = join(import.meta.dir, "hd-setup");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-setup-"));
  writeFileSync(join(dir, "setup-state"), "");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Runs plan_limits and save_limits as `install --yes` (or `add-host` with
// role host) does, with `freeGiB` of free memory and the flags in `vars`.
function plan(freeGiB: number, vars = "", role = "control") {
  writeFileSync(
    join(dir, "meminfo"),
    `MemTotal: 99999999 kB\nMemAvailable: ${freeGiB * 1048576} kB\n`,
  );
  const body = `
set -euo pipefail
. ${hdSetup}
state_dir=${dir} state=${dir}/setup-state meminfo=${dir}/meminfo
role=${role} assume_yes=1
projects='' husk_cpu='' husk_memory='' husk_instances='' husk_disk=''
${vars}
plan_limits
save_limits
`;
  const r = Bun.spawnSync(["bash", "-c", body], {
    env: { PATH: process.env.PATH ?? "" },
    stdin: "ignore",
  });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

const saved = () => {
  const out: Record<string, string> = {};
  for (const line of readFileSync(join(dir, "setup-state"), "utf8").split(
    "\n",
  )) {
    const m = line.match(/^set (HUSK_\w+)=(.*)$/);
    if (m?.[1] && m[2] !== undefined) out[m[1]] = m[2];
  }
  return out;
};

const mib = (text: string) => {
  const m = text.match(/^(\d+)(GiB|MiB)$/);
  if (!m) throw new Error(`not a size: ${text}`);
  return Number(m[1]) * (m[2] === "GiB" ? 1024 : 1);
};

// The shapes that #81 puts in the project husks, as Incus counts them.
type Shape = { cpu: number; memoryMiB: number; diskGiB: number };
const BASE: Shape = { cpu: 2, memoryMiB: 2048, diskGiB: 10 };
const TEMPLATE: Shape = { cpu: 1, memoryMiB: 256, diskGiB: 10 };
const RUNNING: Shape = { cpu: 2, memoryMiB: 4096, diskGiB: 20 };
const STOPPED: Shape = { cpu: 1, memoryMiB: 256, diskGiB: 20 };
const BUILD: Shape = { cpu: 2, memoryMiB: 4096, diskGiB: 10 };

const fits = (limits: Record<string, string>, shapes: Shape[]) => {
  const sum = (f: (s: Shape) => number) => shapes.reduce((n, s) => n + f(s), 0);
  return (
    Number(limits.HUSK_CPU) >= sum((s) => s.cpu) &&
    mib(limits.HUSK_MEMORY ?? "") >= sum((s) => s.memoryMiB) &&
    Number(limits.HUSK_INSTANCES) >= shapes.length &&
    mib(limits.HUSK_DISK ?? "") / 1024 >= sum((s) => s.diskGiB)
  );
};
const times = (n: number, s: Shape) => Array<Shape>(n).fill(s);

test("install --yes fits husk-base, two templates, the husks running and stopped, and one build", () => {
  // 24 GiB free: 8 GiB for hd-control, hd-host, and the system leaves 16 GiB,
  // so three 4 GiB husks and one 4 GiB template build run at the same time.
  const r = plan(24);
  expect(r.code).toBe(0);
  const limits = saved();
  expect(limits).toEqual({
    HUSK_PROJECTS: "2",
    HUSK_CPU: "15",
    // 16 GiB of real memory, plus the stopped VMs: 2 GiB for husk-base and
    // 256 MiB for each of the 2 templates and the 3 stopped husks.
    HUSK_MEMORY: "19712MiB",
    HUSK_INSTANCES: "10",
    HUSK_DISK: "160GiB",
  });
  const shapes = [
    BASE,
    ...times(2, TEMPLATE),
    ...times(3, RUNNING),
    ...times(3, STOPPED),
    BUILD,
  ];
  expect(fits(limits, shapes)).toBe(true);
  // One more husk of either kind does not fit the instances.
  expect(fits(limits, [...shapes, STOPPED])).toBe(false);
});

test("add-host plans with the smaller reserve of a host", () => {
  // 10 GiB free: 2 GiB for hd-host and the system leaves 8 GiB, for one husk
  // and one build. The stopped VMs add 2 GiB + 3 × 256 MiB + 256 MiB.
  const r = plan(10, "projects=3", "host");
  expect(r.code).toBe(0);
  const limits = saved();
  expect(limits.HUSK_PROJECTS).toBe("3");
  expect(limits.HUSK_MEMORY).toBe("11GiB");
  expect(
    fits(limits, [BASE, ...times(3, TEMPLATE), RUNNING, STOPPED, BUILD]),
  ).toBe(true);
});

test("a second run keeps the limits and the project count, and says what changed", () => {
  expect(plan(24, "projects=3").code).toBe(0);
  const first = saved();
  expect(first.HUSK_PROJECTS).toBe("3");
  // Less free memory now, as when husks run: the earlier limits stay.
  const again = plan(12);
  expect(again.code).toBe(0);
  expect(saved()).toEqual(first);
  expect(again.out).not.toContain("changes from");

  const changed = plan(12, "husk_disk=200GiB");
  expect(changed.code).toBe(0);
  expect(changed.out).toContain(
    `HUSK_DISK changes from ${first.HUSK_DISK} to 200GiB.`,
  );
  expect(saved()).toEqual({ ...first, HUSK_DISK: "200GiB" });
});

test("limits that do not fit the projects stop the run and change nothing", () => {
  // The limits of an install before #81 on chocolate, with no project count.
  writeFileSync(
    join(dir, "setup-state"),
    "set HUSK_CPU=8\nset HUSK_MEMORY=12GiB\nset HUSK_INSTANCES=4\nset HUSK_DISK=70GiB\n",
  );
  const before = readFileSync(join(dir, "setup-state"), "utf8");
  const r = plan(24);
  expect(r.code).toBe(1);
  expect(r.out).toContain(
    "Give at least 8 CPU, 10752MiB, 5 instances, and 60GiB",
  );
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe(before);
});

test("the chocolate command in README.md fits two projects with two husks running and two stopped", () => {
  const readme = readFileSync(join(import.meta.dir, "README.md"), "utf8");
  const m = readme.match(
    /--projects (\d+) --husk-cpu (\d+) --husk-memory (\S+) --husk-instances (\d+) --husk-disk (\S+)/,
  );
  expect(m).not.toBeNull();
  const [, projects, cpu, memory, instances, disk] = m as RegExpMatchArray;
  const r = plan(
    40,
    `projects=${projects} husk_cpu=${cpu} husk_memory=${memory} husk_instances=${instances} husk_disk=${disk}`,
  );
  expect(r.code).toBe(0);
  expect(
    fits(saved(), [
      BASE,
      ...times(2, TEMPLATE),
      ...times(2, RUNNING),
      ...times(2, STOPPED),
      BUILD,
    ]),
  ).toBe(true);
});

test("a machine without room for one husk and one build stops", () => {
  const r = plan(15);
  expect(r.code).toBe(1);
  expect(r.out).toContain("needs 16 GiB");
});

test.each([
  ["a CPU count with a leading 0", "husk_cpu=08", "--husk-cpu"],
  ["a project count with a leading 0", "projects=010", "--projects"],
  [
    "a disk size that wraps around",
    "husk_disk=18446744073709551676GiB",
    "--husk-disk",
  ],
  ["a memory size without a unit", "husk_memory=16", "--husk-memory"],
])("%s stops the run and changes nothing", (_, vars, flag) => {
  const limits = `husk_cpu=15 husk_memory=20GiB husk_instances=10 husk_disk=160GiB ${vars}`;
  const before = readFileSync(join(dir, "setup-state"), "utf8");
  const r = plan(24, limits);
  expect(r.code).toBe(1);
  expect(r.out).toContain(`${flag} must be a whole number`);
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe(before);
});

test("a bad value in the install state stops the run and changes nothing", () => {
  writeFileSync(
    join(dir, "setup-state"),
    "set HUSK_PROJECTS=2\nset HUSK_CPU=08\nset HUSK_MEMORY=20GiB\nset HUSK_INSTANCES=10\nset HUSK_DISK=160GiB\n",
  );
  const before = readFileSync(join(dir, "setup-state"), "utf8");
  const r = plan(24);
  expect(r.code).toBe(1);
  expect(r.out).toContain("--husk-cpu must be a whole number");
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe(before);
});

// --- Portals (#160) ---------------------------------------------------------

const lib = join(import.meta.dir, "lib.sh");
const deployDir = import.meta.dir;
const THREAD = "0f6e2b1c-1111-4222-8333-444455556666";

function bash(body: string, env: Record<string, string> = {}) {
  const r = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${body}`], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdin: "ignore",
  });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

// Runs apply_portals as install.sh does in hd-control, with the server.env,
// the Caddyfile, and the app checkout in `dir`. `portals` says whether the
// server of the checkout has the portal listeners (#158).
function applyPortals(webHost: string, domain = "", portals = true) {
  const app = join(dir, "app/apps/server/src");
  Bun.spawnSync(["mkdir", "-p", app, join(dir, "etc")]);
  writeFileSync(
    join(app, "config.ts"),
    portals ? 'env.INTERNAL_LISTEN ?? "127.0.0.1:3003"\n' : "PORTAL_DOMAIN\n",
  );
  return bash(
    `. ${lib}; apply_portals ${deployDir} ${dir}/app ${dir}/etc ${webHost} '${domain}'`,
    { HD_CADDYFILE: join(dir, "Caddyfile") },
  );
}

const serverEnv = () => readFileSync(join(dir, "etc/server.env"), "utf8");
const writeServerEnv = (text: string) => {
  Bun.spawnSync(["mkdir", "-p", join(dir, "etc")]);
  writeFileSync(join(dir, "etc/server.env"), text);
};

test("a .local web host gets mDNS portals, and a second run changes nothing", () => {
  // A server.env from before portals, with the old placeholder.
  writeServerEnv(
    "WEB_ORIGIN=https://hd-chocolate.local\nPORTAL_DOMAIN=husks.hd-portals.invalid\nWEB_LISTEN=127.0.0.1:3000\n",
  );
  const first = applyPortals("hd-chocolate.local");
  expect(first.code).toBe(0);
  expect(first.out).toContain("changed: PORTAL_DOMAIN=local in server.env");
  const env = serverEnv();
  expect(env).toContain("\nPORTAL_DOMAIN=local\n");
  expect(env).toContain("\nPORTAL_LISTEN=127.0.0.1:3002\n");
  expect(env).toContain("\nINTERNAL_LISTEN=127.0.0.1:3003\n");
  expect(env).not.toContain("hd-portals.invalid");
  expect(env.match(/^PORTAL_DOMAIN=/gm)).toHaveLength(1);
  const caddy = readFileSync(join(dir, "Caddyfile"), "utf8");
  expect(caddy).toContain("ask http://127.0.0.1:3003/tls-ask");
  expect(caddy).toMatch(
    /\*\.local \{\n\ttls internal \{\n\t\ton_demand\n\t\}\n\treverse_proxy 127\.0\.0\.1:3002\n\}/,
  );
  // The web host stays its own site, ahead of the portal site.
  expect(caddy).toContain("hd-chocolate.local {\n\ttls internal");

  const again = applyPortals("hd-chocolate.local");
  expect(again.code).toBe(0);
  expect(again.out).not.toContain("changed:");
});

test("--portal-domain writes the wildcard site, and a later run without it keeps it", () => {
  writeServerEnv("PORTAL_DOMAIN=husks.hd-portals.invalid\n");
  expect(applyPortals("hd-chocolate.local", "husks.example.lan").code).toBe(0);
  expect(serverEnv()).toContain("PORTAL_DOMAIN=husks.example.lan\n");
  const caddy = readFileSync(join(dir, "Caddyfile"), "utf8");
  expect(caddy).toContain(
    "*.husks.example.lan {\n\ttls internal\n\treverse_proxy 127.0.0.1:3002\n}",
  );
  expect(caddy).not.toContain("*.local");
  // An update passes no domain: the earlier choice stays.
  const update = applyPortals("hd-chocolate.local");
  expect(update.out).not.toContain("changed:");
  expect(serverEnv()).toContain("PORTAL_DOMAIN=husks.example.lan\n");
});

test("a server without portals keeps PORTAL_DOMAIN off, and an update to one with portals turns them on", () => {
  writeServerEnv("PORTAL_DOMAIN=husks.hd-portals.invalid\n");
  const old = applyPortals("hd-chocolate.local", "", false);
  expect(old.code).toBe(0);
  expect(old.out).toContain("has no portals yet (#158)");
  // The server on main refuses PORTAL_DOMAIN=local, so it must not get it.
  expect(serverEnv()).toContain("PORTAL_DOMAIN=husks.hd-portals.invalid\n");
  const update = applyPortals("hd-chocolate.local", "", true);
  expect(update.out).toContain("changed: PORTAL_DOMAIN=local in server.env");
});

test("a web host that does not end in .local gets no portals by default", () => {
  writeServerEnv("PORTAL_DOMAIN=husks.hd-portals.invalid\n");
  expect(applyPortals("hd.example.lan").code).toBe(0);
  expect(serverEnv()).toContain("PORTAL_DOMAIN=husks.hd-portals.invalid\n");
  expect(readFileSync(join(dir, "Caddyfile"), "utf8")).not.toContain(
    "127.0.0.1:3002",
  );
});

test.each([
  "Husks.example.lan",
  "lan",
  "a..b",
  "-x.lan",
  "x.lan; rm -rf /",
  "x.lan/evil",
])("the portal domain %p stops the run", (domain) => {
  writeServerEnv("PORTAL_DOMAIN=husks.hd-portals.invalid\n");
  const r = applyPortals("hd-chocolate.local", domain);
  expect(r.code).toBe(1);
  expect(r.out).toContain("is not local or a domain name");
  expect(serverEnv()).toBe("PORTAL_DOMAIN=husks.hd-portals.invalid\n");
});

// Runs the portal steps of hd-setup on the machine, with stubs for Incus,
// systemd, and the files in /etc. The stub of incus keeps the devices of
// hd-control in `devices`, one "<device> <key>=<value>" line each. Files that
// put_file writes go under `root`.
function hostSteps(body: string) {
  const state = join(dir, "state");
  Bun.spawnSync(["mkdir", "-p", state, join(dir, "root")]);
  return bash(`
. ${join(deployDir, "hd-setup")}
state_dir=${state} state=${state}/setup-state deploy=${deployDir}
portal_names_dir=${dir}/run/holographic-donkey
touch "$state"
lan_address=192.168.1.20 role=control assume_yes=1 purge=1
devices=${dir}/devices
touch "$devices"
incus() {
  [[ $1 == --project ]] && shift 2
  [[ $1 == config && $2 == device ]] || return 1
  local verb=$3 inst=$4 dev=$5
  case $verb in
  add) printf '%s type=%s\\n' "$dev" "$6" >>"$devices"
    for kv in "\${@:7}"; do printf '%s %s\\n' "$dev" "$kv" >>"$devices"; done ;;
  get) sed -n "s/^$dev $6=//p" "$devices" | grep . ;;
  set) sed -i "/^$dev \${6%%=*}=/d" "$devices"; printf '%s %s\\n' "$dev" "$6" >>"$devices" ;;
  remove) sed -i "/^$dev /d" "$devices" ;;
  esac
}
put_file() {
  local f=${dir}/root$2
  if ! cmp -s "$1" "$f"; then mkdir -p "$(dirname "$f")"; cp "$1" "$f"; change "file $2"; fi
  made "file $2"
}
put_unit() {
  if [[ ! -f ${dir}/root/unit-$1 ]]; then touch "${dir}/root/unit-$1"; change "unit $1"; fi
  made "unit $1"
}
drop_unit() { ours "unit $1" || return 0; unmade "unit $1"; change "removed unit $1"; }
systemctl() { :; }
systemd-tmpfiles() { mkdir -p "$portal_names_dir"; }
ensure_avahi() { :; }
take_lock() { :; }
id() { echo 0; }
${body}
`);
}

// hd-setup install with --portal-domain `flag`, or with none.
const install = (flag = "") => `
portal_domain='${flag}' ; portal_settings local
ensure_portal_names_device
ensure_portals_host
echo "changes=$changes"
`;

test("install in mDNS mode makes the root-only socket device and hd-portal-mdns, and a second install changes nothing", () => {
  const first = hostSteps(install());
  expect(first.code).toBe(0);
  expect(first.out).toContain("device hd-portal-names");
  expect(first.out).not.toContain("changes=0");
  const devices = readFileSync(join(dir, "devices"), "utf8");
  for (const kv of [
    "type=proxy",
    `listen=unix:${dir}/run/holographic-donkey/portal-names.sock`,
    // The internal listener, never the web, husk, or portal listener.
    "connect=tcp:127.0.0.1:3003",
    "bind=host",
    "uid=0",
    "gid=0",
    "mode=0600",
  ]) {
    expect(devices).toContain(`hd-portal-names ${kv}\n`);
  }
  expect(
    readFileSync(
      join(dir, "root/etc/tmpfiles.d/holographic-donkey.conf"),
      "utf8",
    ),
  ).toBe(`d ${dir}/run/holographic-donkey 0700 root root -\n`);
  expect(
    readFileSync(join(dir, "root/etc/default/hd-portal-mdns"), "utf8"),
  ).toBe("HD_MDNS_ADDRESS=192.168.1.20\n");
  const recorded = readFileSync(join(dir, "state/setup-state"), "utf8");
  for (const line of [
    "device hd/hd-control/hd-portal-names",
    `dir ${dir}/run/holographic-donkey`,
    "unit hd-portal-mdns.service",
    "file /usr/local/sbin/hd-portal-mdns",
    "set PORTAL_DOMAIN=local",
  ]) {
    expect(recorded).toContain(`${line}\n`);
  }

  const second = hostSteps(install());
  expect(second.code).toBe(0);
  expect(second.out).toContain("changes=0");

  // uninstall removes the device and the directory that install made.
  const removed = hostSteps("main uninstall --yes --purge");
  expect(removed.code).toBe(0);
  expect(removed.out).toContain("- device hd/hd-control/hd-portal-names");
  expect(readFileSync(join(dir, "devices"), "utf8")).toBe("");
  expect(existsSync(join(dir, "run/holographic-donkey"))).toBe(false);
});

test("a change to DNS mode removes the device and hd-portal-mdns, and prints the wildcard record", () => {
  expect(hostSteps(install()).code).toBe(0);
  const r = hostSteps(install("husks.example.lan"));
  expect(r.code).toBe(0);
  expect(r.out).toContain("  *.husks.example.lan -> 192.168.1.20");
  expect(r.out).toContain("removed unit hd-portal-mdns.service");
  expect(readFileSync(join(dir, "devices"), "utf8")).toBe("");
  const recorded = readFileSync(join(dir, "state/setup-state"), "utf8");
  expect(recorded).not.toContain("hd-portal-names");
  expect(recorded).not.toContain("hd-portal-mdns");
  expect(recorded).toContain("set PORTAL_DOMAIN=husks.example.lan\n");
});

test("hd-portal-mdns announces each listed portal name and stops the ones that go away", async () => {
  const sock = join(dir, "names.sock");
  const log = join(dir, "avahi.log");
  const bin = join(dir, "bin");
  Bun.spawnSync(["mkdir", "-p", bin]);
  // The fake avahi-publish logs its start and its stop.
  writeFileSync(
    join(bin, "avahi-publish"),
    `#!/usr/bin/env bash\necho "start $*" >>${log}\ntrap 'echo "stop $3" >>${log}; exit 0' TERM\nwhile :; do sleep 0.05; done\n`,
    { mode: 0o755 },
  );
  let names = [`${THREAD}-p3000.local`, `${THREAD}-p5173.local`];
  const server = Bun.serve({
    unix: sock,
    fetch: (req) =>
      new URL(req.url).pathname === "/portal-names"
        ? new Response(
            // A name that is not a portal name must never reach avahi-publish.
            `${names.join("\n")}\nhd-chocolate.local\n--help\n`,
          )
        : new Response("no", { status: 404 }),
  });
  const proc = Bun.spawn([join(deployDir, "hd-portal-mdns")], {
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HD_PORTAL_NAMES_SOCK: sock,
      HD_PORTAL_MDNS_INTERVAL: "0.2",
      HD_MDNS_ADDRESS: "192.168.1.20",
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const until = async (want: string) => {
    for (let i = 0; i < 100; i++) {
      if (read().includes(want)) return;
      await Bun.sleep(50);
    }
    throw new Error(`no "${want}" in:\n${read()}`);
  };
  const read = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  try {
    await until(
      `start --address --no-reverse ${THREAD}-p5173.local 192.168.1.20`,
    );
    await until(
      `start --address --no-reverse ${THREAD}-p3000.local 192.168.1.20`,
    );
    names = [`${THREAD}-p5173.local`];
    await until(`stop ${THREAD}-p3000.local`);
    // Two more polls: no name starts twice, and p5173 keeps running.
    await Bun.sleep(500);
    const text = read();
    expect(text.match(/start/g)).toHaveLength(2);
    expect(text).not.toContain(`stop ${THREAD}-p5173.local`);
    expect(text).not.toContain("hd-chocolate.local");
    expect(text).not.toContain("--help");
  } finally {
    proc.kill();
    await proc.exited;
    server.stop(true);
  }
  // A stop of the service stops each avahi-publish.
  await Bun.sleep(200);
  expect(read()).toContain(`stop ${THREAD}-p5173.local`);
});
