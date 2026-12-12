// Tests how hd-setup plans the limits of the project husks, without Incus:
// each test sources hd-setup in bash with a stub /proc/meminfo and an install
// state in a temporary directory.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("hd-setup warns about an Incus older than 7.6, and does not stop", () => {
  const warn = (version: string) => {
    const r = Bun.spawnSync(
      [
        "bash",
        "-c",
        `set -euo pipefail; . ${hdSetup}; warn_old_incus '${version}'; echo next`,
      ],
      { env: { PATH: process.env.PATH ?? "" }, stdin: "ignore" },
    );
    expect(r.exitCode).toBe(0);
    const out = r.stdout.toString();
    expect(out.endsWith("next\n")).toBe(true);
    return out.includes("does not give the freed memory");
  };
  expect(warn("7.5")).toBe(true);
  expect(warn("6.0.4")).toBe(true);
  expect(warn("7.6")).toBe(false);
  expect(warn("7.7")).toBe(false);
  expect(warn("7.10")).toBe(false);
  expect(warn("8.0")).toBe(false);
  expect(warn("")).toBe(false);
});

// Runs backup_limit_ok and ensure_backup_limit as install does, on a stub
// host-agent.env, with in_host running the command here and recording each
// restart of hd-host-agent.
function backupLimit(flag: string) {
  const body = `
set -euo pipefail
. ${hdSetup}
host_env=${dir}/host-agent.env
in_host() {
  if [[ $1 == systemctl ]]; then echo "$*" >>${dir}/restarts; else "$@"; fi
}
changes=0 backup_limit_mib='${flag}'
backup_limit_ok
ensure_backup_limit
summary
`;
  const r = Bun.spawnSync(["bash", "-c", body], {
    env: { PATH: process.env.PATH ?? "" },
    stdin: "ignore",
  });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

const ENV = `HD_HOST_ID=chocolate
HD_BACKUP_LIMIT_MIB=100

HD_HUSK_TEMPLATE=husk-base
`;
const restarts = () => {
  try {
    return readFileSync(join(dir, "restarts"), "utf8");
  } catch {
    return "";
  }
};

test("--backup-limit-mib writes HD_BACKUP_LIMIT_MIB and restarts the host agent, and a second run changes nothing", () => {
  writeFileSync(join(dir, "host-agent.env"), ENV);
  const first = backupLimit("250");
  expect(first.code).toBe(0);
  expect(first.out).toContain(
    "hd-host: HD_BACKUP_LIMIT_MIB=250, restarted hd-host-agent",
  );
  const env = readFileSync(join(dir, "host-agent.env"), "utf8");
  expect(env).toBe(ENV.replace("=100", "=250"));
  expect(restarts()).toBe("systemctl restart hd-host-agent\n");

  const again = backupLimit("250");
  expect(again.code).toBe(0);
  expect(again.out).toContain("No changes");
  expect(readFileSync(join(dir, "host-agent.env"), "utf8")).toBe(env);
  expect(restarts()).toBe("systemctl restart hd-host-agent\n");

  // Without the flag, the value stays.
  const none = backupLimit("");
  expect(none.code).toBe(0);
  expect(readFileSync(join(dir, "host-agent.env"), "utf8")).toBe(env);
  expect(restarts()).toBe("systemctl restart hd-host-agent\n");
});

test("--backup-limit-mib adds the setting to a host-agent.env from before the setting", () => {
  writeFileSync(join(dir, "host-agent.env"), "HD_HOST_ID=chocolate\n");
  expect(backupLimit("1").code).toBe(0);
  expect(readFileSync(join(dir, "host-agent.env"), "utf8")).toBe(
    "HD_HOST_ID=chocolate\nHD_BACKUP_LIMIT_MIB=1\n",
  );
});

test("--backup-limit-mib refuses 0, 1025, and a value that is not a number, and changes nothing", () => {
  writeFileSync(join(dir, "host-agent.env"), ENV);
  for (const flag of ["0", "1025", "ten", "0100", "-5"]) {
    const r = backupLimit(flag);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      `--backup-limit-mib must be a whole number from 1 to 1024, not '${flag}'. Nothing was changed.`,
    );
  }
  expect(readFileSync(join(dir, "host-agent.env"), "utf8")).toBe(ENV);
  expect(restarts()).toBe("");
});
