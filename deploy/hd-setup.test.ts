// Tests how hd-setup plans the limits of the project husks, without Incus:
// each test sources hd-setup in bash with a stub /proc/meminfo and an install
// state in a temporary directory.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hdSetup = join(import.meta.dir, "hd-setup");

let dir: string;
// No real needrestart: its config and its binary are in the test directory
// (#797).
const noNeedrestart = () =>
  `needrestart_conf=${dir}/no-needrestart/50.conf needrestart_bin=${dir}/no-needrestart/needrestart`;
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
${noNeedrestart()}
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
// The project has no CPU limit (#565), so the shapes have no CPU.
type Shape = { memoryMiB: number; diskGiB: number };
const BASE: Shape = { memoryMiB: 2048, diskGiB: 10 };
const TEMPLATE: Shape = { memoryMiB: 256, diskGiB: 10 };
const RUNNING: Shape = { memoryMiB: 4096, diskGiB: 20 };
const STOPPED: Shape = { memoryMiB: 256, diskGiB: 20 };
const BUILD: Shape = { memoryMiB: 4096, diskGiB: 10 };
// A running husk of a project with nested Incus (#422).
const NESTED: Shape = { memoryMiB: 8192, diskGiB: 30 };

const fits = (limits: Record<string, string>, shapes: Shape[]) => {
  const sum = (f: (s: Shape) => number) => shapes.reduce((n, s) => n + f(s), 0);
  return (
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
    // 16 GiB of real memory, plus the stopped VMs: 2 GiB for husk-base and
    // 256 MiB for each of the 2 templates and the 3 stopped husks.
    HUSK_MEMORY: "19712MiB",
    HUSK_INSTANCES: "10",
    HUSK_DISK: "160GiB",
    HUSK_PAUSED: "0",
    HUSK_RUNNING: "3",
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
  expect(r.out).toContain("Give at least 10752MiB, 5 instances, and 60GiB");
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe(before);
});

test("the chocolate command in README.md fits two projects with two husks running and two stopped", () => {
  const readme = readFileSync(join(import.meta.dir, "README.md"), "utf8");
  const m = readme.match(
    /--projects (\d+) --husk-memory (\S+) --husk-instances (\d+) --husk-disk (\S+)/,
  );
  expect(m).not.toBeNull();
  const [, projects, memory, instances, disk] = m as RegExpMatchArray;
  const r = plan(
    40,
    `projects=${projects} husk_memory=${memory} husk_instances=${instances} husk_disk=${disk}`,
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

// In the limits, a paused husk counts the same as a running husk (#199).
const PAUSED: Shape = RUNNING;

test("--paused-husks moves real memory from running husks to paused husks, 1 GiB each, and counts each one in full in the limits", () => {
  // 20 GiB free leaves 12 GiB of real memory, as on chocolate: today 2
  // running husks, 2 stopped husks, and a build.
  expect(plan(20).code).toBe(0);
  expect(saved()).toEqual({
    HUSK_PROJECTS: "2",
    HUSK_MEMORY: "15GiB",
    HUSK_INSTANCES: "8",
    HUSK_DISK: "120GiB",
    HUSK_PAUSED: "0",
    HUSK_RUNNING: "2",
  });

  // 4 paused husks take 4 GiB of the 12, so 1 husk runs, and the 2 stopped
  // husks stay. The numbers are the ones in the #199 brief.
  writeFileSync(join(dir, "setup-state"), "");
  const r = plan(20, "husk_paused=4");
  expect(r.code).toBe(0);
  expect(r.out).toContain("Husks planned: 1 running, 4 paused.");
  const limits = saved();
  expect(limits).toEqual({
    HUSK_PROJECTS: "2",
    HUSK_MEMORY: "27GiB",
    HUSK_INSTANCES: "11",
    HUSK_DISK: "180GiB",
    HUSK_PAUSED: "4",
    HUSK_RUNNING: "1",
  });
  const shapes = [
    BASE,
    ...times(2, TEMPLATE),
    RUNNING,
    ...times(4, PAUSED),
    ...times(2, STOPPED),
    BUILD,
  ];
  expect(fits(limits, shapes)).toBe(true);
  expect(fits(limits, [...shapes, PAUSED])).toBe(false);
});

test("more paused husks than the real memory holds next to one running husk stop the run and change nothing", () => {
  // 12 GiB of real memory: 4 for the build, 4 for one running husk, and 4
  // paused husks of 1 GiB. A fifth one does not fit.
  const r = plan(20, "husk_paused=5");
  expect(r.code).toBe(1);
  expect(r.out).toContain(
    "That does not fit 1 running husk(s) of 4 GiB, 5 paused husk(s) of 1 GiB",
  );
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe("");
  // A smaller running count gives no room either.
  expect(plan(20, "husk_paused=8 husk_running=2").code).toBe(1);
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe("");
});

test("with --husk-* limits, --paused-husks needs --running-husks, and the limits must fit both counts", () => {
  const limits =
    "husk_paused=4 husk_memory=27GiB husk_instances=11 husk_disk=180GiB";
  const missing = plan(40, limits);
  expect(missing.code).toBe(1);
  expect(missing.out).toContain("Give it with --running-husks.");
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe("");

  // 2 running and 4 paused husks need 31232 MiB, more than 27 GiB.
  const big = plan(40, `${limits} husk_running=2`);
  expect(big.code).toBe(1);
  expect(big.out).toContain("2 running husk(s), 4 paused husk(s)");
  expect(big.out).toContain("Give at least 31232MiB, 10 instances");
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe("");

  expect(plan(40, `${limits} husk_running=1`).code).toBe(0);
  expect(saved()).toMatchObject({ HUSK_PAUSED: "4", HUSK_RUNNING: "1" });
  // A later run keeps both counts.
  expect(plan(12).code).toBe(0);
  expect(saved()).toMatchObject({ HUSK_PAUSED: "4", HUSK_RUNNING: "1" });
});

test("with only --husk-memory and 0 paused husks, the plan passes as before and keeps no running count", () => {
  // 20 GiB free leaves 12 GiB of real memory, so the other limits plan 2
  // running and 2 stopped husks, as on main.
  const r = plan(20, "husk_memory=12GiB");
  expect(r.code).toBe(0);
  expect(saved()).toEqual({
    HUSK_PROJECTS: "2",
    HUSK_MEMORY: "12GiB",
    HUSK_INSTANCES: "8",
    HUSK_DISK: "120GiB",
    HUSK_PAUSED: "0",
  });
  // With paused husks, the count must come from --running-husks.
  writeFileSync(join(dir, "setup-state"), "");
  const paused = plan(20, "husk_memory=27GiB husk_paused=4");
  expect(paused.code).toBe(1);
  expect(paused.out).toContain("Give it with --running-husks.");
});

test.each([
  [40, "husk_disk=100GiB", { HUSK_DISK: "100GiB" }],
  [40, "husk_instances=7", { HUSK_INSTANCES: "7" }],
])(
  "at %p GiB free, only %p with 0 paused husks passes as before and keeps no running count",
  (free, vars, expected) => {
    const r = plan(free, vars);
    expect(r.code).toBe(0);
    const limits = saved();
    expect(limits).toMatchObject({ ...expected, HUSK_PAUSED: "0" });
    expect(limits.HUSK_RUNNING).toBeUndefined();
  },
);

test("--husk-cpu gives one warning and has no effect on the plan", () => {
  expect(plan(20).code).toBe(0);
  const without = saved();
  writeFileSync(join(dir, "setup-state"), "");
  // A bad value too: hd-setup does not read it.
  const r = plan(20, "husk_cpu=08");
  expect(r.code).toBe(0);
  expect(
    r.out.match(/Warning: hd-setup ignores the husk CPU limit 08/g),
  ).toHaveLength(1);
  expect(saved()).toEqual(without);
});

test("a saved HUSK_CPU gives one warning, and the plan keeps the other limits", () => {
  // The state on chocolate after the workaround of #565.
  const limits =
    "set HUSK_PROJECTS=2\nset HUSK_MEMORY=15GiB\nset HUSK_INSTANCES=8\nset HUSK_DISK=120GiB\nset HUSK_PAUSED=0\nset HUSK_RUNNING=2\n";
  writeFileSync(join(dir, "setup-state"), `set HUSK_CPU=32\n${limits}`);
  const r = plan(20);
  expect(r.code).toBe(0);
  expect(
    r.out.match(/Warning: hd-setup ignores the husk CPU limit 32/g),
  ).toHaveLength(1);
  expect(r.out).not.toContain("changes from");
  expect(r.out).not.toContain("CPU,");
  expect(saved()).toEqual({
    HUSK_PROJECTS: "2",
    HUSK_MEMORY: "15GiB",
    HUSK_INSTANCES: "8",
    HUSK_DISK: "120GiB",
    HUSK_PAUSED: "0",
    HUSK_RUNNING: "2",
  });
});

test("limits from before the running count keep no count, so the host agent gets none", () => {
  writeFileSync(
    join(dir, "setup-state"),
    "set HUSK_PROJECTS=2\nset HUSK_CPU=12\nset HUSK_MEMORY=15GiB\nset HUSK_INSTANCES=8\nset HUSK_DISK=120GiB\n",
  );
  const r = plan(40);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Husks planned: not given running, 0 paused.");
  expect(saved().HUSK_RUNNING).toBeUndefined();
});

test("--nested-husks plans that many of the running husks at 8 GiB, and the others at 4 GiB", () => {
  // 24 GiB free leaves 16 GiB of real memory: 4 for the build, 8 for the
  // nested husk, and 4 for one plain husk, so 2 husks run, not 3.
  const r = plan(24, "husk_nested=1");
  expect(r.code).toBe(0);
  expect(r.out).toContain(
    "2 running husk(s) (1 nested of 8 GiB, the others of 4 GiB), 0 paused husk(s), 3 stopped husk(s)",
  );
  expect(r.out).toContain("Husks planned: 2 running (1 nested), 0 paused.");
  // On a first install, the count is a new value, not a change.
  expect(r.out).not.toContain("changes from");
  const limits = saved();
  expect(limits).toEqual({
    HUSK_PROJECTS: "2",
    HUSK_MEMORY: "19712MiB",
    HUSK_INSTANCES: "9",
    HUSK_DISK: "150GiB",
    HUSK_PAUSED: "0",
    // HD_RUNNING_HUSKS counts the nested husk as one.
    HUSK_RUNNING: "2",
    HUSK_NESTED: "1",
  });
  const shapes = [
    BASE,
    ...times(2, TEMPLATE),
    NESTED,
    RUNNING,
    ...times(3, STOPPED),
    BUILD,
  ];
  expect(fits(limits, shapes)).toBe(true);
  // A second nested husk in place of the plain one does not fit.
  expect(fits(limits, [...shapes.filter((s) => s !== RUNNING), NESTED])).toBe(
    false,
  );

  // A later run keeps the count, and --nested-husks 0 sets it back.
  expect(plan(24).code).toBe(0);
  expect(saved()).toMatchObject({ HUSK_NESTED: "1", HUSK_RUNNING: "2" });
  const back = plan(24, "husk_nested=0");
  expect(back.code).toBe(0);
  expect(back.out).toContain("HUSK_NESTED changes from 1 to 0.");
  expect(back.out).toContain("Husks planned: 2 running, 0 paused.");
  expect(saved().HUSK_NESTED).toBe("");
  // After an earlier plan, the empty count is 0.
  const again = plan(24, "husk_nested=1");
  expect(again.code).toBe(0);
  expect(again.out).toContain("HUSK_NESTED changes from 0 to 1.");
});

test("--nested-husks above the running count stops the run and changes nothing", () => {
  const big = plan(40, "husk_running=2 husk_nested=3");
  expect(big.code).toBe(1);
  expect(big.out).toContain(
    "--nested-husks 3 is more than the 2 running husk(s).",
  );
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe("");

  // A lower running count than the saved nested count stops too.
  expect(plan(40, "husk_running=2 husk_nested=2").code).toBe(0);
  const before = readFileSync(join(dir, "setup-state"), "utf8");
  const lower = plan(40, "husk_running=1");
  expect(lower.code).toBe(1);
  expect(lower.out).toContain(
    "--nested-husks 2 is more than the 1 running husk(s).",
  );
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe(before);
});

test("nested husks take 8 GiB of real memory each, and a plan that does not fit them stops and changes nothing", () => {
  // 12 GiB of real memory: 4 for the build and 8 for 1 nested husk. A plain
  // husk next to it does not fit.
  const r = plan(20, "husk_running=2 husk_nested=1");
  expect(r.code).toBe(1);
  expect(r.out).toContain(
    "That does not fit 2 running husk(s) (1 nested of 8 GiB, the others of 4 GiB), 0 paused husk(s) of 1 GiB",
  );
  expect(r.out).toContain(
    "Give fewer husks with --paused-husks, --running-husks, or --nested-husks. Nothing was changed.",
  );
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe("");
  // The default count has room for the nested husks, and so does not fit 2.
  const two = plan(20, "husk_nested=2");
  expect(two.code).toBe(1);
  expect(two.out).toContain(
    "That does not fit 2 running husk(s) (all nested, of 8 GiB), 0 paused husk(s)",
  );
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe("");
  // 1 nested husk alone fits.
  expect(plan(20, "husk_nested=1").code).toBe(0);
  expect(saved()).toMatchObject({ HUSK_RUNNING: "1", HUSK_NESTED: "1" });
});

test("with --husk-* limits, --nested-husks needs --running-husks, and the limits must fit the nested husks", () => {
  // These limits fit 2 plain running husks, 2 templates, and a build.
  const limits =
    "husk_memory=15GiB husk_instances=6 husk_disk=80GiB husk_running=2";
  expect(plan(40, limits).code).toBe(0);
  writeFileSync(join(dir, "setup-state"), "");

  const missing = plan(
    40,
    `${limits.replace(" husk_running=2", "")} husk_nested=1`,
  );
  expect(missing.code).toBe(1);
  expect(missing.out).toContain(
    "--nested-husks 1 needs the number of husks that run at the same time. Give it with --running-husks.",
  );
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe("");

  const nested = plan(40, `${limits} husk_nested=1`);
  expect(nested.code).toBe(1);
  expect(nested.out).toContain(
    "2 running husk(s) (1 nested), 0 paused husk(s)",
  );
  expect(nested.out).toContain(
    "Give at least 18944MiB, 6 instances, and 90GiB",
  );
  expect(nested.out).toContain(
    "with --projects, --running-husks, --paused-husks, or --nested-husks. Nothing was changed.",
  );
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe("");
});

test("the paused chocolate command in README.md fits 1 running, 4 paused, and 2 stopped husks in 12 GiB of real memory", () => {
  const readme = readFileSync(join(import.meta.dir, "README.md"), "utf8");
  const m = readme.match(
    /--paused-husks (\d+) --running-husks (\d+) \\\n\s+--husk-memory (\S+) --husk-instances (\d+) --husk-disk (\S+)/,
  );
  expect(m).not.toBeNull();
  const [, paused, running, memory, instances, disk] = m as RegExpMatchArray;
  const r = plan(
    40,
    `projects=2 husk_paused=${paused} husk_running=${running} husk_memory=${memory} husk_instances=${instances} husk_disk=${disk}`,
  );
  expect(r.code).toBe(0);
  expect(
    fits(saved(), [
      BASE,
      ...times(2, TEMPLATE),
      ...times(Number(running), RUNNING),
      ...times(Number(paused), PAUSED),
      ...times(2, STOPPED),
      BUILD,
    ]),
  ).toBe(true);
  // On 12 GiB of real memory, as on chocolate, hd-setup's own real-memory
  // check passes, and it plans the same memory limit.
  writeFileSync(join(dir, "setup-state"), "");
  const real = plan(
    20,
    `projects=2 husk_paused=${paused} husk_running=${running} husk_instances=${instances} husk_disk=${disk}`,
  );
  expect(real.code).toBe(0);
  expect(saved().HUSK_MEMORY).toBe(memory);
});

test("a machine without room for one husk and one build stops", () => {
  const r = plan(15);
  expect(r.code).toBe(1);
  expect(r.out).toContain("needs 16 GiB");
});

test.each([
  ["a project count with a leading 0", "projects=010", "--projects"],
  [
    "a disk size that wraps around",
    "husk_disk=18446744073709551676GiB",
    "--husk-disk",
  ],
  ["a memory size without a unit", "husk_memory=16", "--husk-memory"],
  ["a paused count with a leading 0", "husk_paused=04", "--paused-husks"],
  ["a negative paused count", "husk_paused=-1", "--paused-husks"],
  ["a running count of 0", "husk_running=0", "--running-husks"],
  ["a nested count with a leading 0", "husk_nested=01", "--nested-husks"],
])("%s stops the run and changes nothing", (_, vars, flag) => {
  const limits = `husk_memory=20GiB husk_instances=10 husk_disk=160GiB ${vars}`;
  const before = readFileSync(join(dir, "setup-state"), "utf8");
  const r = plan(24, limits);
  expect(r.code).toBe(1);
  expect(r.out).toContain(`${flag} must be a whole number`);
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe(before);
});

test("a bad value in the install state stops the run and changes nothing", () => {
  writeFileSync(
    join(dir, "setup-state"),
    "set HUSK_PROJECTS=2\nset HUSK_MEMORY=20GiB\nset HUSK_INSTANCES=010\nset HUSK_DISK=160GiB\n",
  );
  const before = readFileSync(join(dir, "setup-state"), "utf8");
  const r = plan(24);
  expect(r.code).toBe(1);
  expect(r.out).toContain("--husk-instances must be a whole number");
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe(before);
});

// Runs `body` with an Incus stub that keeps the config of each project in
// the file projects/<name>, one key=value line each. On chocolate, the
// project husks has limits.cpu=32 from an earlier run (#565).
function projects(body: string) {
  const p = join(dir, "projects");
  mkdirSync(p);
  writeFileSync(
    join(p, "husks"),
    "limits.cpu=32\nlimits.memory=15GiB\nlimits.instances=8\nlimits.disk=120GiB\n",
  );
  writeFileSync(join(p, "hd"), "limits.cpu=3\n");
  writeFileSync(
    join(dir, "setup-state"),
    "set ROLE=control\nproject hd\nproject husks\nset HUSK_CPU=32\nset HUSK_MEMORY=15GiB\n",
  );
  return bash(`
. ${hdSetup}
${noNeedrestart()}
state=${dir}/setup-state P=${p} role=control pool=hd
husk_cpu='' husk_memory=15GiB husk_instances=8 husk_disk=120GiB backup_limit_mib=''
incus() {
  [[ $1 == --project ]] && shift 2
  case "$1 $2" in
  "project show") [[ -f $P/$3 ]] ;;
  "project get") sed -n "s/^$4=//p" "$P/$3" ;;
  "project set") sed -i "/^\${4%%=*}=/d" "$P/$3" && echo "$4" >>"$P/$3" ;;
  "project unset") sed -i "/^$4=/d" "$P/$3" ;;
  "info "*) return 1 ;;
  *) echo "incus stub: $*" >&2; return 1 ;;
  esac
}
ensure_device() { :; }
${body}
`);
}
const project = (name: string) =>
  readFileSync(join(dir, "projects", name), "utf8");

test.each([
  ["install", "ensure_projects", 0],
  [
    "update",
    // Stops the update at its first container, after the step that removes
    // the limit and before the template build.
    `id() { echo 0; }; take_lock() { :; }; repo_settings() { :; }
     ensure_base_vm() { :; }; step() { exit 0; }
     commit='' branch=main cmd_update`,
    1,
  ],
])(
  "%s removes the CPU limit of the project husks and keeps the other limits",
  (_, body, warnings) => {
    const r = projects(body);
    expect(r.code).toBe(0);
    expect(r.out).toContain("project husks: unset limits.cpu");
    const husks = project("husks");
    expect(husks).not.toContain("limits.cpu");
    expect(husks).toContain("limits.memory=15GiB\n");
    expect(husks).toContain("limits.instances=8\n");
    expect(husks).toContain("limits.disk=120GiB\n");
    // The project hd keeps its CPU limit.
    expect(project("hd")).toContain("limits.cpu=3\n");
    const state = readFileSync(join(dir, "setup-state"), "utf8");
    expect(state).not.toContain("HUSK_CPU");
    expect(state).toContain("set HUSK_MEMORY=15GiB\n");
    // install warns in its plan; update warns here.
    expect(r.out.match(/Warning: hd-setup ignores/g)?.length ?? 0).toBe(
      warnings,
    );
  },
);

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

// In these tests, a stub writes more than a pipe holds after the line that
// counts, so a reader that stops early (`grep -q`, `head`, awk `exit`) makes
// the stub fail with SIGPIPE, and pipefail fails the step (#397).
test("install takes the first storage pool when the machine has more than one", () => {
  const r = bash(`. ${hdSetup}
${noNeedrestart()}
state=${dir}/setup-state
apt-get() { :; }
wait_for() { :; }
incus() {
  case "$*" in
  version) echo "Server version: 7.6" ;;
  "storage list -f csv -c n") printf '%s\\n' first second; printf '%1048576s\\n' '' ;;
  "storage show first") ;;
  *) return 1 ;;
  esac
}
ensure_incus`);
  expect(r.out).toContain("Storage pool: first\n");
  expect(r.code).toBe(0);
  expect(readFileSync(join(dir, "setup-state"), "utf8")).toContain(
    "set POOL=first\n",
  );
});

test("proxy_device stops when a program listens on the port on all addresses, and not on another address", () => {
  const run = (first: string) =>
    bash(`. ${hdSetup}
${noNeedrestart()}
lan_address=192.168.1.20 control_ip=10.77.0.10
exists() { return 1; }
ensure_device() { echo "device $*"; }
ss() {
  echo "LISTEN 0 4096 ${first}:8443 0.0.0.0:*"
  printf 'LISTEN 0 4096 10.9.9.9:%s 0.0.0.0:*\\n' $(seq 100000)
}
proxy_device hd-api 8443`);
  const busy = run("0.0.0.0");
  expect(busy.out).toContain("a program listens on port 8443");
  expect(busy.out).not.toContain("device ");
  expect(busy.code).toBe(1);
  const free = run("10.9.9.8");
  expect(free.out).toContain("device hd config hd-control hd-api proxy");
  expect(free.code).toBe(0);
});

// Sources lib.sh and redefines add_zabbly_repo with its /etc/apt paths in the
// test directory. Without this, the tests read the apt sources of the machine:
// in a husk with nested Incus, zabbly-incus-stable.sources exists, and
// add_zabbly_repo returns at once (#558). The [[ ]] check stops the test if
// no path changed. It is not a pipe into grep -q: grep -q can exit before
// declare -f writes all of its output, and then pipefail gives exit 141
// (SIGPIPE) under load (#639).
const zabblyLib = () => `. ${join(import.meta.dir, "lib.sh")}
eval "$(declare -f add_zabbly_repo | sed 's|/etc/apt|${dir}/etc/apt|g')"
[[ $(declare -f add_zabbly_repo) == *'${dir}/etc/apt/sources.list.d/zabbly-incus-stable.sources'* ]]`;

test("add_zabbly_repo names the fingerprint of a wrong key, not of its subkey, and stops", () => {
  const r = bash(`${zabblyLib()}
ZABBLY_FINGERPRINT=4EFC590696CB15B87C73A3AD82CC8797C838DCFD
apt-get() { :; }
curl() { echo key >"\${@: -1}"; }
gpg() {
  echo "pub:-:3072:1:5555666677778888:1692754370:::-:::scESC:"
  echo "fpr:::::::::1111222233334444555566667777888899990000:"
  echo "sub:-:3072:1:AAAABBBBCCCCDDDD:1692754370::::::e:"
  echo "fpr:::::::::AAAA:"
  printf '%1048576s\\n' ''
}
add_zabbly_repo`);
  expect(r.out).toContain(
    "has the fingerprint 1111222233334444555566667777888899990000, not 4EFC",
  );
  expect(r.code).toBe(1);
});

// Runs add_zabbly_repo with real gpg on a key file made of the files in
// deploy/testdata. The stub `install` copies the key that apt would trust to
// trusted.asc and stops there, before the function writes to /etc.
function zabblyKey(...files: string[]) {
  const keyFile = join(dir, "key.asc");
  writeFileSync(
    keyFile,
    files
      .map((f) => readFileSync(join(import.meta.dir, "testdata", f), "utf8"))
      .join(""),
  );
  return bash(
    `${zabblyLib()}
apt-get() { :; }
curl() { cp ${keyFile} "\${@: -1}"; }
install() {
  if [[ $1 == -m ]]; then cp "$3" ${dir}/trusted.asc; exit 0; fi
}
add_zabbly_repo`,
    { GNUPGHOME: mkdtempSync(join(dir, "gnupg-")) },
  );
}

const trusted = () => join(dir, "trusted.asc");

test("add_zabbly_repo trusts the real Zabbly key", () => {
  const r = zabblyKey("zabbly-key.asc");
  expect(r.code).toBe(0);
  expect(readFileSync(trusted(), "utf8")).toBe(
    readFileSync(join(import.meta.dir, "testdata/zabbly-key.asc"), "utf8"),
  );
});

// other-secret-stub.asc is a test-only key from `gpg -a --export-secret-subkeys`:
// a gnu-dummy stub without secret material. gpg lists it as sec, not pub, and
// apt 3 (sqv) trusts it.
test("add_zabbly_repo stops if the file has the Zabbly key and a second key", () => {
  for (const files of [
    ["zabbly-key.asc", "other-key.asc"],
    ["other-key.asc", "zabbly-key.asc"],
    ["zabbly-key.asc", "other-secret-stub.asc"],
  ]) {
    const r = zabblyKey(...files);
    expect(r.out).toContain("key.asc has 2 keys, not only the Zabbly key");
    expect(r.code).toBe(1);
    expect(existsSync(trusted())).toBe(false);
  }
});

test("add_zabbly_repo stops if the file does not have the Zabbly key", () => {
  const other = zabblyKey("other-key.asc");
  expect(other.out).toContain(
    "The Zabbly key has the fingerprint 15AE355E02CBD5EC89C53A25FB30C34C315CBBCC, not 4EFC590696CB15B87C73A3AD82CC8797C838DCFD. Stopped.",
  );
  expect(other.code).toBe(1);
  expect(existsSync(trusted())).toBe(false);
});

// Runs backup_limit_ok, ensure_backup_limit, ensure_running_husks, and
// restart_host_agent as install does, on a stub host-agent.env, with in_host
// running the command here and recording each restart of hd-host-agent.
function backupLimit(flag: string, running = "") {
  const body = `
set -euo pipefail
. ${hdSetup}
${noNeedrestart()}
host_env=${dir}/host-agent.env
in_host() {
  if [[ $1 == systemctl ]]; then
    if [[ $2 == restart ]]; then echo "$*" >>${dir}/restarts; fi
  else "$@"; fi
}
changes=0 backup_limit_mib='${flag}' husk_running='${running}' restart_agent=0
backup_limit_ok
ensure_backup_limit
ensure_running_husks
restart_host_agent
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
HD_BASE_VM=husk-base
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
  expect(first.out).toContain("hd-host: HD_BACKUP_LIMIT_MIB=250\n");
  expect(first.out).toContain("restarted hd-host-agent");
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

test("the planned running count goes to HD_RUNNING_HUSKS and restarts the host agent, and a second run or no count changes nothing", () => {
  writeFileSync(join(dir, "host-agent.env"), ENV);
  const first = backupLimit("", "3");
  expect(first.code).toBe(0);
  expect(first.out).toContain("hd-host: HD_RUNNING_HUSKS=3\n");
  const env = readFileSync(join(dir, "host-agent.env"), "utf8");
  expect(env).toBe(`${ENV}HD_RUNNING_HUSKS=3\n`);
  expect(restarts()).toBe("systemctl restart hd-host-agent\n");

  expect(backupLimit("", "3").out).toContain("No changes");
  expect(backupLimit("", "").out).toContain("No changes");
  expect(readFileSync(join(dir, "host-agent.env"), "utf8")).toBe(env);
  expect(restarts()).toBe("systemctl restart hd-host-agent\n");

  expect(backupLimit("", "1").code).toBe(0);
  expect(readFileSync(join(dir, "host-agent.env"), "utf8")).toBe(
    `${ENV}HD_RUNNING_HUSKS=1\n`,
  );
  expect(restarts()).toBe("systemctl restart hd-host-agent\n".repeat(2));
});

test("--backup-limit-mib adds the setting to a host-agent.env from before the setting", () => {
  writeFileSync(join(dir, "host-agent.env"), "HD_HOST_ID=chocolate\n");
  expect(backupLimit("1").code).toBe(0);
  expect(readFileSync(join(dir, "host-agent.env"), "utf8")).toBe(
    "HD_HOST_ID=chocolate\nHD_BACKUP_LIMIT_MIB=1\n",
  );
});

test("--backup-limit-mib adds the setting on a new line when host-agent.env has no final newline", () => {
  writeFileSync(join(dir, "host-agent.env"), "HD_HOST_ID=chocolate");
  expect(backupLimit("7").code).toBe(0);
  expect(readFileSync(join(dir, "host-agent.env"), "utf8")).toBe(
    "HD_HOST_ID=chocolate\nHD_BACKUP_LIMIT_MIB=7\n",
  );
});

// Runs ensure_host_agent with stubs for Incus, openssl, and the control
// plane. hd-host has a host token if `token` is true. Each restart of
// hd-host-agent records the HD_BACKUP_LIMIT_MIB line at that time, so the
// test sees whether the restart came after the write. host-agent.env starts
// as `env`.
function hostAgent(
  token: boolean,
  flag: string,
  env = ENV,
  running = "",
  vars = "",
) {
  writeFileSync(join(dir, "host-agent.env"), env);
  writeFileSync(join(dir, "ca.crt"), "ca\n");
  return bash(`
. ${hdSetup}
${noNeedrestart()}
state=${dir}/setup-state host_env=${dir}/host-agent.env ca_file=${dir}/ca.crt
role=control host_id=chocolate portal_domain=local api_url=https://10.77.0.1:8443
repo_url=https://example.invalid/repo.git branch=main
changes=0 backup_limit_mib='${flag}' husk_running='${running}'
install_app() { :; }
sync_host_file() { :; }
exists() { :; }
openssl() { echo "sha256 Fingerprint=AB:CD"; }
in_ctl() { if [[ $1 == runuser ]]; then echo 0; else echo hdh_test-token-not-real; fi; }
in_host() {
  case "$1 $2" in
  "systemctl restart")
    echo "restart $(grep -E 'BACKUP|RUNNING' "$host_env" | paste -sd ' ')" >>${dir}/restarts
    grep BASE_VM "$host_env" >>${dir}/base-restarts || : ;;
  "systemctl is-active") ;;
  "test -s") ${token ? ":" : "false"} ;;
  "test -f") false ;;
  "bash -c") "$@" ;;
  "cat "*) echo crt ;;
  "sh -c") cat >/dev/null ;;
  *) ;;
  esac
}
${vars}
ensure_host_agent
`);
}

test.each([
  [false, "250", "restart HD_BACKUP_LIMIT_MIB=250\n"],
  [false, "", "restart HD_BACKUP_LIMIT_MIB=100\n"],
  [true, "250", "restart HD_BACKUP_LIMIT_MIB=250\n"],
  [true, "", ""],
])(
  "ensure_host_agent with a token %p and --backup-limit-mib %p restarts the host agent at most one time, after the write",
  (token, flag, expected) => {
    const r = hostAgent(token, flag);
    expect(r.code).toBe(0);
    expect(restarts()).toBe(expected);
  },
);

test("ensure_host_agent writes HD_RUNNING_HUSKS before its one restart", () => {
  const r = hostAgent(true, "", ENV, "2");
  expect(r.code).toBe(0);
  expect(restarts()).toBe(
    "restart HD_BACKUP_LIMIT_MIB=100 HD_RUNNING_HUSKS=2\n",
  );
});

test("ensure_host_agent writes HD_BASE_VM from HD_HUSK_TEMPLATE and restarts the host agent after the write, and a second run changes nothing", () => {
  const env = "HD_HOST_ID=chocolate\nHD_HUSK_TEMPLATE=other-base\n";
  const first = hostAgent(true, "", env);
  expect(first.code).toBe(0);
  expect(first.out).toContain("hd-host: HD_BASE_VM=other-base\n");
  const after = readFileSync(join(dir, "host-agent.env"), "utf8");
  expect(after).toStartWith(`${env}HD_BASE_VM=other-base\n`);
  expect(readFileSync(join(dir, "base-restarts"), "utf8")).toBe(
    "HD_BASE_VM=other-base\n",
  );

  // A changed template name replaces the old value.
  const renamed = after.replace(
    "HUSK_TEMPLATE=other-base",
    "HUSK_TEMPLATE=new-base",
  );
  rmSync(join(dir, "base-restarts"));
  expect(hostAgent(true, "", renamed).code).toBe(0);
  expect(readFileSync(join(dir, "host-agent.env"), "utf8")).toStartWith(
    "HD_HOST_ID=chocolate\nHD_HUSK_TEMPLATE=new-base\nHD_BASE_VM=new-base\n",
  );
  expect(readFileSync(join(dir, "base-restarts"), "utf8")).toBe(
    "HD_BASE_VM=new-base\n",
  );

  rmSync(join(dir, "restarts"));
  const again = hostAgent(
    true,
    "",
    readFileSync(join(dir, "host-agent.env"), "utf8"),
  );
  expect(again.code).toBe(0);
  expect(again.out).not.toContain("HD_BASE_VM");
  expect(restarts()).toBe("");
});

test("ensure_host_agent stops when HD_HUSK_TEMPLATE is missing or is not a VM name, and changes nothing", () => {
  for (const env of [
    "HD_HOST_ID=chocolate\n",
    "HD_HOST_ID=chocolate\nHD_HUSK_TEMPLATE='a b'\n",
  ]) {
    const r = hostAgent(true, "", env);
    expect(r.code).toBe(1);
    expect(r.out).toContain("HD_HUSK_TEMPLATE in");
    expect(readFileSync(join(dir, "host-agent.env"), "utf8")).toBe(env);
    expect(restarts()).toBe("");
  }
});

test("update writes HD_BASE_VM before it changes a container, and a failed write stops it before any push", () => {
  const update = (base: string, release = "24.04") =>
    bash(`
. ${hdSetup}
${noNeedrestart()}
calls=${dir}/calls
backup_limit_mib='' commit='' branch=main deploy=${dir}/deploy
id() { echo 0; }
setting() { echo control; }
take_lock() { :; }
repo_settings() { :; }
rebuild_template() { echo "rebuild_template $*" >>"$calls"; }
unset_husk_cpu() { :; }
incus() {
  echo "incus $*" >>"$calls"
  if [[ $* == *installed-commit ]]; then echo ${"a".repeat(40)}; fi
  if [[ $* == *os-release* ]]; then echo ${release}; fi
}
ensure_base_vm() { echo ensure_base_vm >>"$calls"; ${base}; }
cmd_update
`);
  const calls = () =>
    readFileSync(join(dir, "calls"), "utf8").trim().split("\n");

  const first = update(":");
  expect(first.code).toBe(0);
  // update never moves a 24.04 container. It says how to move it.
  expect(first.out).toContain("run: sudo deploy/hd-setup upgrade-host");
  expect(first.out).toContain("run: sudo deploy/hd-setup upgrade-control");
  let c = calls();
  expect(c.filter((l) => l.includes("init"))).toEqual([]);
  expect(c[0]).toBe("ensure_base_vm");
  expect(c.filter((l) => l === "ensure_base_vm")).toHaveLength(1);
  expect(c[2]).toContain("file push");
  expect(c[2]).toContain("hd-control/");
  const host = c.findIndex((l) => l.includes("hd-host/"));
  expect(host).toBeGreaterThan(0);
  expect(c[host + 1]).toEndWith("install.sh host origin/main");

  rmSync(join(dir, "calls"));
  const r = update("die 'bad template'");
  expect(r.code).toBe(1);
  expect(r.out).toContain("bad template");
  c = calls();
  expect(c).toEqual(["ensure_base_vm"]);

  const current = update(":", "26.04");
  expect(current.code).toBe(0);
  expect(current.out).not.toContain("upgrade-host");
  expect(current.out).not.toContain("upgrade-control");
});

test("update on a second machine installs the control plane's commit by default, and the head of the branch with a warning when the route does not answer (#674)", () => {
  const SHA = "b".repeat(40);
  const update = (route: string, role = "host", flags = "") => {
    writeFileSync(
      join(dir, "setup-state"),
      `set ROLE=${role}\nset CONTROL_ADDRESS=192.168.1.20\n`,
    );
    writeFileSync(
      join(dir, "auto-update.failed"),
      "2026-12-23 03:51:31 UTC it broke\n",
    );
    rmSync(join(dir, "calls"), { force: true });
    return bash(`
. ${hdSetup}
${noNeedrestart()}
calls=${dir}/calls state_dir=${dir} state=${dir}/setup-state
backup_limit_mib='' commit='' branch=main deploy=${dir}/deploy ${flags}
id() { echo 0; }
take_lock() { :; }
repo_settings() { :; }
rebuild_template() { :; }
unset_husk_cpu() { :; }
ensure_base_vm() { :; }
release_of() { echo 26.04; }
auto_publish() { echo auto_publish >>"$calls"; }
push_release() { echo push_release >>"$calls"; }
host_release() { echo host_release >>"$calls"; ${route}; }
incus() {
  echo "incus $*" >>"$calls"
  if [[ $* == *installed-commit ]]; then echo ${"a".repeat(40)}; fi
}
cmd_update
`);
  };
  const calls = () => readFileSync(join(dir, "calls"), "utf8");
  const installs = () =>
    calls()
      .split("\n")
      .filter((l) => l.includes("install.sh"));

  const answer = `printf '%s' '{"commit":"${SHA}","runningTurns":0,"registration":"accepted"}'`;
  const r = update(answer);
  expect(r.code).toBe(0);
  expect(r.out).toContain(
    "The control plane at 192.168.1.20 runs bbbbbbbbbbbb. Install that commit.",
  );
  expect(installs()).toEqual([
    expect.stringMatching(new RegExp(`install\\.sh host ${SHA}$`)),
  ]);
  // A successful update clears the failure on a second machine too, and it
  // has no Admin page and no release to push.
  expect(existsSync(join(dir, "auto-update.failed"))).toBe(false);
  expect(calls()).not.toContain("auto_publish");
  expect(calls()).not.toContain("push_release");

  for (const route of [
    "return 22",
    `printf '%s' '{"commit":null,"runningTurns":0,"registration":"none"}'`,
    `printf '%s' '{"commit":"abc","runningTurns":0,"registration":"none"}'`,
  ]) {
    const down = update(route);
    expect(down.code).toBe(0);
    expect(down.out).toContain(
      "Warning: the control plane at 192.168.1.20 does not tell its commit at /hosts/release, so this installs the head of origin/main. Then this host can be newer than the control plane.",
    );
    expect(installs()).toEqual([
      expect.stringMatching(/install\.sh host origin\/main$/),
    ]);
  }

  // --commit wins, and the route is not read.
  const given = update(answer, "host", `commit=${"c".repeat(40)}`);
  expect(given.code).toBe(0);
  expect(calls()).not.toContain("host_release");
  expect(installs()).toEqual([
    expect.stringMatching(/install\.sh host c{40}$/),
  ]);

  // The control plane reads no route, installs the branch head, and
  // publishes its release after install.sh ended.
  const control = update(answer, "control");
  expect(control.code).toBe(0);
  expect(calls()).not.toContain("host_release");
  const lines = calls().trim().split("\n");
  expect(lines.at(-1)).toBe("push_release");
  expect(lines.findIndex((l) => l.includes("install.sh host"))).toBeLessThan(
    lines.indexOf("push_release"),
  );
});

test("ensure_backup_limit stops when hd-host cannot write host-agent.env", () => {
  const r = backupLimit("250");
  expect(r.code).toBe(1);
  expect(r.out).toContain("hd-host: the change of HD_BACKUP_LIMIT_MIB=250 in");
  expect(restarts()).toBe("");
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

test("ensure_networks stops before it writes the husk rules if husk-input.nft cannot be read", () => {
  const r = Bun.spawnSync(
    [
      "bash",
      "-c",
      `set -euo pipefail
. ${hdSetup}
${noNeedrestart()}
deploy=${dir} net=10.77 changes=0 state=${dir}/setup-state
control_ip=10.77.0.10 lan_subnet=192.168.1.0/24 remote_hosts=0
ip() { :; }; ensure_acl() { :; }; ensure_bridge() { :; }; ensure_api() { :; }
put_unit() { :; }; put_text() { echo "wrote $2"; }
ensure_networks`,
    ],
    { env: { PATH: process.env.PATH ?? "" }, stdin: "ignore" },
  );
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain(
    `hd-setup: cannot read ${dir}/husk-input.nft.`,
  );
  expect(r.stdout.toString()).not.toContain("wrote");
});

// --- LAN subnets (#61) ------------------------------------------------------

// Runs common_settings and ensure_networks as `install` does, on a machine
// whose bridge br0 has the LAN address 192.168.1.20/24, and which has the
// bridges incusbr0 and docker0, once for each list of flags in `cases`.
// The real ensure_acl runs; the stub of incus keeps each ACL in the file
// acl-<name>, and logs each edit of the case. The install state stays
// between calls and between cases.
// The address and route lists end with a blank line of 1 MiB, so an awk
// that exits at the first match makes the stub fail with SIGPIPE (#397).
// All cases run in one bash, each in its own subshell, so bash does not
// start and read hd-setup again for each case (#961). After each case, the
// result has a copy of the install state and of the hd-control ACL.
function lanRuns(cases: string[]) {
  const out = join(dir, "cases");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out);
  const runs = cases
    .map(
      (vars, i) => `edit_log=${out}/edits-${i}
: >"$edit_log"
set +e
(
set -e
${vars}
common_settings
ensure_networks
) >${out}/out-${i} 2>&1
printf '%s' "$?" >${out}/code-${i}
set -e
copy ${dir}/setup-state ${out}/state-${i}
copy ${dir}/acl-hd-control ${out}/acl-${i}`,
    )
    .join("\n");
  const r = Bun.spawnSync(
    [
      "bash",
      "-c",
      `set -euo pipefail
. ${hdSetup}
${noNeedrestart()}
deploy=${import.meta.dir} net='' changes=0 state=${dir}/setup-state
lan_address='' lan_subnet='' host_id=hd-test commit='' branch=main remote_hosts=0
control_ip=10.77.0.10
# Copies the file $1 to $2 with builtins only, if $1 exists.
copy() {
  local lines
  [[ -f $1 ]] || return 0
  mapfile -t lines <"$1"
  printf '%s\\n' "\${lines[@]}" >"$2"
}
ip() {
  case "$*" in
  "-4 route get 1.1.1.1") echo "1.1.1.1 via 192.168.1.1 dev br0 src 192.168.1.20 uid 0" ;;
  "-4 -o addr show") echo "2: br0    inet 192.168.1.20/24 brd 192.168.1.255 scope global br0"; printf '%1048576s\\n' '' ;;
  "-4 route show dev br0 proto kernel scope link") echo "192.168.1.0/24 proto kernel scope link src 192.168.1.20"; printf '%1048576s\\n' '' ;;
  # As iproute2 6.1 prints it: with -4, ip ignores \`type bridge\` and also
  # lists tailscale0 (#338). Without -4, it lists IPv6 addresses too.
  "-4 -o addr show type bridge scope global") printf '%s\\n' \\
    "2: br0    inet 192.168.1.20/24 brd 192.168.1.255 scope global br0\\       valid_lft forever" \\
    "4: tailscale0    inet 100.101.102.103/32 scope global tailscale0\\       valid_lft forever" \\
    "5: incusbr0    inet 10.200.5.1/24 scope global incusbr0\\       valid_lft forever" \\
    "6: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever" ;;
  "-o addr show type bridge scope global") printf '%s\\n' \\
    "2: br0    inet 192.168.1.20/24 brd 192.168.1.255 scope global br0\\       valid_lft forever" \\
    "5: incusbr0    inet 10.200.5.1/24 scope global incusbr0\\       valid_lft forever" \\
    "5: incusbr0    inet6 fd42:1::1/64 scope global\\       valid_lft forever" \\
    "6: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever" ;;
  esac
}
incus() {
  [[ $1 == network && $2 == acl ]] || return 1
  case $3 in
  show) [[ -f ${dir}/acl-$4 ]] ;;
  create) touch ${dir}/acl-$4 ;;
  edit) cat >${dir}/acl-$4; echo "edit $4" >>"$edit_log" ;;
  esac
}
repo_settings() { repo_url=https://example.invalid/hd.git; }
ensure_bridge() { :; }; ensure_api() { :; }; put_unit() { :; }; put_text() { :; }
${runs}`,
    ],
    { env: { PATH: process.env.PATH ?? "" }, stdin: "ignore" },
  );
  if (r.exitCode !== 0) {
    throw new Error(`lanRuns: bash failed: ${r.stderr.toString()}`);
  }
  const file = (name: string) =>
    existsSync(join(out, name)) ? readFileSync(join(out, name), "utf8") : "";
  return cases.map((_, i) => ({
    code: file(`code-${i}`) === "" ? null : Number(file(`code-${i}`)),
    out: file(`out-${i}`),
    edits: file(`edits-${i}`),
    state: file(`state-${i}`),
    acl: file(`acl-${i}`),
  }));
}
function lanRun(vars = "") {
  const r = lanRuns([vars])[0];
  if (!r) throw new Error("lanRun: no result");
  return r;
}

// The sources of the rule for `port` in the rendered hd-control ACL, or in
// the ACL text `text`.
const aclSource = (
  port: string,
  text = readFileSync(join(dir, "acl-hd-control"), "utf8"),
) => {
  const m = text.match(
    new RegExp(`source: "([^"]*)"\\n[^\\n]*\\n\\s*destination_port: "${port}"`),
  );
  return m?.[1];
};
// The LAN lines of the install state, or of the state text `text`.
const savedLan = (text = readFileSync(join(dir, "setup-state"), "utf8")) =>
  text.split("\n").filter((l) => l.startsWith("set LAN_"));

test("--lan-subnet takes a list of private and link-local IPv4 subnets, and install keeps it", () => {
  const list =
    "192.168.0.0/16,10.20.0.0/16,172.31.255.0/24,100.64.0.0/10,169.254.0.0/16" +
    // Next to the bridges hdhusk0, incusbr0, and docker0, but not on them.
    ",10.77.2.0/24,10.200.4.0/24,172.18.0.0/16";
  const r = lanRun(`lan_subnet=${list} remote_hosts=1`);
  expect(r.code).toBe(0);
  expect(aclSource("443")).toBe(list);
  expect(aclSource("8443")).toBe(`10.77.1.0/24,${list}`);
  expect(savedLan()).toEqual([
    "set LAN_ADDRESS=192.168.1.20",
    `set LAN_SUBNET=${list}`,
  ]);
  // A run without the flag keeps the list and does not edit the ACL.
  const again = lanRun("remote_hosts=1");
  expect(again.code).toBe(0);
  expect(again.edits).not.toContain("edit hd-control");
  expect(aclSource("443")).toBe(list);
});

test("install updates the ACL when the list of LAN subnets changes", () => {
  expect(lanRun().code).toBe(0);
  expect(aclSource("443")).toBe("192.168.1.0/24");
  expect(aclSource("8443")).toBe("10.77.1.0/24");
  const r = lanRun("lan_subnet=192.168.1.0/24,100.64.0.0/10");
  expect(r.code).toBe(0);
  expect(r.edits).toBe("edit hd-control\n");
  expect(aclSource("443")).toBe("192.168.1.0/24,100.64.0.0/10");
  // hd-husks does not use the LAN subnets, so it does not change.
  expect(r.edits).not.toContain("hd-husks");
});

const notPrivate = "is not in a private or link-local range";
const notSubnet = "is not a subnet";
// Incus refuses an IPv6 source next to the IPv4 destination of hd-control.
const ipv6 =
  "is an IPv6 subnet. The web UI listens only on the IPv4 LAN address, so give only IPv4 subnets.";
// The entries that --lan-subnet refuses, in 4 groups. Each group is one test,
// because each case starts about 35 processes in hd-setup, and the 24 cases
// in one test took up to 19.5 s of the 20 s timeout under load (#961).
const refused: [string, [string, string][]][] = [
  [
    "public entries, and private ranges given too wide",
    [
      ["0.0.0.0/0", notPrivate],
      ["192.168.1.0/24,8.8.8.0/24", notPrivate],
      // Just outside each private range, and a private range given too wide.
      ["192.168.1.0/24,172.32.0.0/16", notPrivate],
      ["192.168.1.0/24,172.15.0.0/16", notPrivate],
      ["192.168.1.0/24,100.128.0.0/10", notPrivate],
      ["192.168.1.0/24,11.0.0.0/8", notPrivate],
      ["192.168.0.0/15", notPrivate],
      ["192.168.1.0/24,100.64.0.0/9", notPrivate],
    ],
  ],
  [
    "IPv6 entries",
    [
      ["192.168.1.0/24,::/0", ipv6],
      ["192.168.1.0/24,fd7a:115c:a1e0::/48", ipv6],
      ["192.168.1.0/24,FE80::/10", ipv6],
      ["192.168.1.0/24,fc00::/7", ipv6],
      ["192.168.1.0/24,2001:db8::/32", ipv6],
      ["192.168.1.0/24,::ffff:10.0.0.0/104", ipv6],
    ],
  ],
  [
    "malformed entries",
    [
      ["192.168.1.0/24,192.168.2.1", notSubnet],
      ["192.168.1.0/24,192.168.2.0/33", notSubnet],
      ["192.168.1.0/24,192.168.256.0/24", notSubnet],
      ["192.168.1.0/24,192.168.01.0/24", notSubnet],
      ["192.168.1.0/24, 10.0.0.0/8", "without spaces"],
      ["192.168.1.0/24,,10.0.0.0/8", notSubnet],
      ["192.168.1.0/24,10.0.0.0/8\n- action: allow", "without spaces"],
      ["192.168.1.0/24,", "without spaces"],
    ],
  ],
  [
    "a list without the LAN address",
    [
      // Private, but none contains the LAN address 192.168.1.20.
      ["192.168.2.0/24,100.64.0.0/10", "contains the LAN address"],
      ["192.168.1.0/28", "contains the LAN address"],
    ],
  ],
];
for (const [group, cases] of refused) {
  test(`--lan-subnet refuses ${group} before it saves or changes anything`, () => {
    // The first run is the install. The cases run after it in the same bash.
    const [install, ...runs] = lanRuns([
      "",
      ...cases.map(([list]) => `lan_subnet=$'${list.replaceAll("'", "\\'")}'`),
    ]);
    expect(install?.code).toBe(0);
    expect(runs).toHaveLength(cases.length);
    for (const [i, [list, why]] of cases.entries()) {
      const r = runs[i];
      expect({ list, code: r?.code }).toEqual({ list, code: 1 });
      expect(r?.out).toContain(why);
      expect(r?.edits).toBe("");
      expect(savedLan(r?.state)).toContain("set LAN_SUBNET=192.168.1.0/24");
      expect(aclSource("443", r?.acl)).toBe("192.168.1.0/24");
    }
  });
}

test("--lan-subnet refuses an entry that overlaps a bridge on the machine, and names the bridge", () => {
  expect(lanRun().code).toBe(0);
  const cases: [string, string][] = [
    // The hd bridges come from --net, so a first install refuses them too.
    ["192.168.1.0/24,10.0.0.0/8", "the bridge hdctl0 (10.77.0.0/24)"],
    ["192.168.1.0/24,10.77.1.128/25", "the bridge hdhusk0 (10.77.1.0/24)"],
    ["192.168.1.0/24,10.200.0.0/16", "the bridge incusbr0 (10.200.5.1/24)"],
    ["192.168.1.0/24,172.16.0.0/12", "the bridge docker0 (172.17.0.1/16)"],
  ];
  const runs = lanRuns(cases.map(([list]) => `lan_subnet=${list}`));
  for (const [i, [list, why]] of cases.entries()) {
    const r = runs[i];
    expect({ list, code: r?.code }).toEqual({ list, code: 1 });
    expect(r?.out).toContain(why);
    expect(r?.edits).toBe("");
    expect(savedLan(r?.state)).toContain("set LAN_SUBNET=192.168.1.0/24");
  }
  // With --net 10.78, 10.77.1.0/24 is no hd bridge.
  expect(lanRun("net=10.78 lan_subnet=192.168.1.0/24,10.77.1.0/24").code).toBe(
    0,
  );
});

test("--lan-subnet accepts the Tailscale range, because tailscale0 is no bridge (#338)", () => {
  const r = lanRun("lan_subnet=192.168.1.0/24,100.64.0.0/10");
  expect(r.out).not.toContain("tailscale0");
  expect(r.code).toBe(0);
  expect(aclSource("443")).toBe("192.168.1.0/24,100.64.0.0/10");
});

test("install refuses a saved LAN subnet that is public, and stops saving LAN_IF", () => {
  writeFileSync(
    join(dir, "setup-state"),
    "set LAN_IF=eth0\nset LAN_SUBNET=0.0.0.0/0\n",
  );
  const r = lanRun();
  expect(r.code).toBe(1);
  expect(r.out).toContain(
    "hd-setup: '0.0.0.0/0' is not in a private or link-local range",
  );
  expect(existsSync(join(dir, "acl-hd-control"))).toBe(false);
  const ok = lanRun("lan_subnet=192.168.1.0/24");
  expect(ok.code).toBe(0);
  expect(savedLan()).not.toContain("set LAN_IF=eth0");
});

// --- UFW route rules for the LAN subnets (#338) -----------------------------

// Runs ensure_ufw for the control plane with the flags in `vars`. The stub of
// ufw is active and keeps its rules in the file ufw-rules, as words without
// a change, in the form that `ufw show added` prints. The install state and
// the rules stay between calls. `status` and `show added` end with a blank
// line of 1 MiB, more than a pipe and grep's buffer hold, so a grep that
// stops at the first match makes the stub fail with SIGPIPE every time, not
// only under load (#393).
function ufwRun(vars: string) {
  const rules = join(dir, "ufw-rules");
  if (!existsSync(rules)) writeFileSync(rules, "");
  const pad = "printf '%1048576s\\n' ''";
  const r = Bun.spawnSync(
    [
      "bash",
      "-c",
      `set -euo pipefail
. ${hdSetup}
${noNeedrestart()}
state=${dir}/setup-state changes=0 net=10.77 role=control
api_host=10.77.0.1 api_port=8443 control_ip=10.77.0.10 remote_hosts=0
${vars}
ufw() {
  case "$*" in
  status) echo "Status: active"; ${pad} ;;
  "show added") echo "Added user rules:"; sed 's/^/ufw /' ${rules}; ${pad} ;;
  "route delete "*) grep -vxF -- "route \${*:3}" ${rules} >${rules}.new || true; mv ${rules}.new ${rules} ;;
  "delete "*) grep -vxF -- "\${*:2}" ${rules} >${rules}.new || true; mv ${rules}.new ${rules} ;;
  *) echo "$*" >>${rules} ;;
  esac
}
ensure_ufw
echo "changes=$changes"`,
    ],
    { env: { PATH: process.env.PATH ?? "" }, stdin: "ignore" },
  );
  return {
    code: r.exitCode,
    out: r.stdout.toString() + r.stderr.toString(),
    proxy: readFileSync(rules, "utf8")
      .split("\n")
      .filter((l) => l.includes("to 10.77.0.10")),
  };
}

test("with UFW active, each LAN subnet gets a route rule to hd-control on any interface, and the old rule on the LAN interface goes", () => {
  // An install from before #338: the 443 rule only in on the LAN interface.
  const old =
    "route allow in on br0 out on hdctl0 to 10.77.0.10 port 443 proto tcp";
  writeFileSync(join(dir, "ufw-rules"), `${old}\n`);
  writeFileSync(join(dir, "setup-state"), `ufw ${old}\n`);
  const flags =
    "lan_subnet=192.168.1.0/24,100.64.0.0/10,10.20.30.40/16,10.9.9.9/32 remote_hosts=1";
  const r = ufwRun(flags);
  expect(r.code).toBe(0);
  // UFW keeps only the network address, and writes a /32 as an address.
  const sources = [
    "192.168.1.0/24",
    "100.64.0.0/10",
    "10.20.0.0/16",
    "10.9.9.9",
  ];
  expect(r.proxy).toEqual(
    sources.flatMap((s) =>
      ["443", "8443"].map(
        (port) =>
          `route allow out on hdctl0 from ${s} to 10.77.0.10 port ${port} proto tcp`,
      ),
    ),
  );
  // A second run finds each rule. A shorter list removes the rules of the
  // subnet that left it, and of 8443 without --remote-hosts.
  expect(ufwRun(flags).out).toContain("changes=0");
  const shorter = ufwRun("lan_subnet=192.168.1.0/24");
  expect(shorter.proxy).toEqual([
    "route allow out on hdctl0 from 192.168.1.0/24 to 10.77.0.10 port 443 proto tcp",
  ]);
  expect(readFileSync(join(dir, "setup-state"), "utf8")).not.toContain(
    "100.64.0.0/10",
  );
});

// --- Portals (#160) ---------------------------------------------------------

const lib = join(import.meta.dir, "lib.sh");
const deployDir = import.meta.dir;
const THREAD = "0f6e2b1c-1111-4222-8333-444455556666";
const OFF = "husks.hd-portals.invalid";

function bash(body: string, env: Record<string, string> = {}) {
  const r = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${body}`], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdin: "ignore",
  });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

// hd-control as a directory: its server.env, its Caddyfile, and its copy of
// deploy/.
const ctl = (path = "") => join(dir, "ctl", path);
const ctlEnv = () => ({ HD_ETC: ctl("etc"), HD_CADDYFILE: ctl("Caddyfile") });
const serverEnv = () => readFileSync(ctl("etc/server.env"), "utf8");
const caddyfile = () => readFileSync(ctl("Caddyfile"), "utf8");
// An install from before portals, with web host `webHost`. `deployLib` is
// the lib.sh of the installed deploy/ copy.
function oldInstall(webHost = "hd-chocolate.local", deployLib?: string) {
  mkdirSync(ctl("etc"), { recursive: true });
  mkdirSync(ctl("deploy"), { recursive: true });
  writeFileSync(
    ctl("etc/server.env"),
    `WEB_ORIGIN=https://${webHost}\nPORTAL_DOMAIN=${OFF}\nWEB_LISTEN=127.0.0.1:3000\n`,
  );
  writeFileSync(ctl("deploy/lib.sh"), deployLib ?? readFileSync(lib, "utf8"));
  writeFileSync(
    ctl("deploy/Caddyfile"),
    readFileSync(join(deployDir, "Caddyfile"), "utf8"),
  );
}

// Runs apply_portals as install.sh does in hd-control.
const applyPortals = (domain = "") =>
  bash(`. ${lib}; apply_portals ${deployDir} '${domain}'`, ctlEnv());

test("apply_portals turns on mDNS portals in a server.env from before portals, and a second run changes nothing", () => {
  oldInstall();
  const first = applyPortals("local");
  expect(first.code).toBe(0);
  expect(first.out).toContain("changed: PORTAL_DOMAIN=local in server.env");
  const env = serverEnv();
  expect(env).toContain("\nPORTAL_DOMAIN=local\n");
  expect(env).toContain("\nPORTAL_LISTEN=127.0.0.1:3002\n");
  expect(env).toContain("\nINTERNAL_LISTEN=127.0.0.1:3003\n");
  expect(env).not.toContain(OFF);
  expect(env.match(/^PORTAL_DOMAIN=/gm)).toHaveLength(1);
  const caddy = caddyfile();
  expect(caddy).toContain("ask http://127.0.0.1:3003/tls-ask");
  expect(caddy).toMatch(
    /\*\.local \{\n\ttls internal \{\n\t\ton_demand\n\t\}\n\treverse_proxy 127\.0\.0\.1:3002\n\}/,
  );
  // The web host stays its own site.
  expect(caddy).toContain("hd-chocolate.local {\n\ttls internal");

  // An update passes no domain: the value in server.env stays.
  const again = applyPortals();
  expect(again.code).toBe(0);
  expect(again.out).not.toContain("changed:");
});

test("apply_portals with a domain writes the wildcard site, and a later run without it keeps it", () => {
  oldInstall();
  expect(applyPortals("husks.example.lan").code).toBe(0);
  expect(serverEnv()).toContain("PORTAL_DOMAIN=husks.example.lan\n");
  expect(caddyfile()).toContain(
    "*.husks.example.lan {\n\ttls internal\n\treverse_proxy 127.0.0.1:3002\n}",
  );
  expect(caddyfile()).not.toContain("*.local");
  expect(applyPortals().out).not.toContain("changed:");
  expect(serverEnv()).toContain("PORTAL_DOMAIN=husks.example.lan\n");
});

test("apply_portals keeps portals off when server.env has them off", () => {
  oldInstall("hd.example.lan");
  expect(applyPortals().code).toBe(0);
  expect(serverEnv()).toContain(`PORTAL_DOMAIN=${OFF}\n`);
  expect(caddyfile()).not.toContain("127.0.0.1:3002");
});

// Runs apply_portals as hd-setup runs it in hd-control: bash -c, with no
// set -e, so only the return values stop it.
const applyPortalsNoErrexit = (deploy: string) =>
  Bun.spawnSync(["bash", "-c", `. ${lib} && apply_portals ${deploy} local`], {
    env: { PATH: process.env.PATH ?? "", ...ctlEnv() },
    stdin: "ignore",
  });

test("apply_portals fails and keeps the Caddyfile when the Caddyfile template is missing", () => {
  oldInstall();
  rmSync(ctl("deploy/Caddyfile"));
  writeFileSync(ctl("Caddyfile"), "old caddyfile\n");
  const r = applyPortalsNoErrexit(ctl("deploy"));
  expect(r.exitCode).toBe(1);
  expect(caddyfile()).toBe("old caddyfile\n");
});

test("apply_portals fails and keeps the Caddyfile when server.env is missing", () => {
  oldInstall();
  rmSync(ctl("etc/server.env"));
  writeFileSync(ctl("Caddyfile"), "old caddyfile\n");
  const r = applyPortalsNoErrexit(ctl("deploy"));
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("were not written");
  expect(caddyfile()).toBe("old caddyfile\n");
});

test.each([
  "Husks.example.lan",
  "lan",
  "a..b",
  "-x.lan",
  "x.lan; rm -rf /",
  "x.lan/evil",
])("the portal domain %p stops the run", (domain) => {
  oldInstall();
  const before = serverEnv();
  const r = applyPortals(domain);
  expect(r.code).toBe(1);
  expect(r.out).toContain("is not local or a domain name");
  expect(serverEnv()).toBe(before);
});

// Runs steps of hd-setup with every path in the test directory, and with
// stubs for Incus and systemd. The real put_file, put_unit, drop_unit,
// drop_file, and cmd_uninstall run. The stub of incus keeps the devices of
// hd-control in `devices`, one "<device> <key>=<value>" line each, and logs
// file pushes and template builds in `log`. in_ctl and in_host run their
// commands here, except caddy, systemctl, and runuser, which they log. The
// husk-base VM exists while the file `husk-base` exists.
function hostSteps(body: string) {
  const state = join(dir, "state");
  mkdirSync(state, { recursive: true });
  return bash(
    `
# These steps delete files. Never run them as the real root.
if ((EUID == 0)); then echo "refusing to run as root" >&2; exit 3; fi
. ${join(deployDir, "hd-setup")}
${noNeedrestart()}
state_dir=${state} state=${state}/setup-state deploy=${deployDir}
backups=${dir}/backups key_keep=${dir}/backups-key
unit_dir=${dir}/units portal_mdns_bin=${dir}/sbin/hd-portal-mdns
portal_mdns_env=${dir}/default/hd-portal-mdns
tmpfiles_conf=${dir}/tmpfiles.d/holographic-donkey.conf
portal_names_dir=${dir}/run/holographic-donkey
ctl_deploy=${ctl("deploy")} ctl_etc=${ctl("etc")}
health_tries=2 health_settle=0
host_env=${dir}/host-agent.env
mkdir -p "$unit_dir" "${dir}/sbin" "${dir}/default" "${dir}/tmpfiles.d"
touch "$state" "$host_env"
lan_address=192.168.1.20 role=control assume_yes=1 purge=1 web_host=hd-chocolate.local
log=${dir}/log devices=${dir}/devices
touch "$devices" "$log"
incus() {
  if [[ $1 == file && $2 == push ]]; then
    shift 2
    [[ $1 == --project ]] && shift 2
    local dest=\${*: -1}
    printf 'push %s\\n' "$dest" >>"$log"
    cp "\${@:1:$#-1}" "\${dest#hd-control}"
    return
  fi
  if [[ $1 == query ]]; then printf '{"environment":{"driver":"qemu"}}'; return; fi
  [[ $1 == --project ]] && shift 2
  if [[ $1 == info ]]; then
    case $2 in husk-base) [[ -f ${dir}/husk-base ]] ;; hd-control) [[ -d ${ctl()} ]] ;; *) false ;; esac
    return
  fi
  [[ $1 == config && $2 == device ]] || return 1
  local verb=$3 dev=$5
  case $verb in
  add) printf '%s type=%s\\n' "$dev" "$6" >>"$devices"
    for kv in "\${@:7}"; do printf '%s %s\\n' "$dev" "$kv" >>"$devices"; done ;;
  get) sed -n "s/^$dev $6=//p" "$devices" | grep . ;;
  set) sed -i "/^$dev \${6%%=*}=/d" "$devices"; printf '%s %s\\n' "$dev" "$6" >>"$devices" ;;
  remove) sed -i "/^$dev /d" "$devices" ;;
  esac
}
in_ctl() {
  case $1 in caddy | systemctl) printf 'ctl %s\\n' "$*" >>"$log"; return ;; esac
  # hd-server answers unless the file "unhealthy" exists.
  if [[ $1 == curl ]]; then if [[ -f ${dir}/unhealthy ]]; then echo 000; else echo 401; fi; return; fi
  "$@"
}
in_host() {
  if [[ $1 == runuser ]]; then printf 'build husk-base\\n' >>"$log"; touch ${dir}/husk-base; return; fi
  "$@"
}
systemctl() { :; }
systemd-tmpfiles() { mkdir -p "$portal_names_dir"; }
ensure_avahi() { :; }
take_lock() { :; }
id() { echo 0; }
${body}
`,
    ctlEnv(),
  );
}

// hd-setup install, with --portal-domain `flag` or with none: the portal
// steps on the machine and in the two containers, and the template.
const install = (flag = "") => `
portal_domain='${flag}' ; portal_settings local
check_portal_copy
ensure_portal_names_device
ensure_portals_control
ensure_portal_suffix
ensure_portals_host
ensure_template
echo "changes=$changes"
`;
const log = () => readFileSync(join(dir, "log"), "utf8");
const clearLog = () => writeFileSync(join(dir, "log"), "");
const recorded = () => readFileSync(join(dir, "state/setup-state"), "utf8");

test("install in mDNS mode makes the root-only socket device and hd-portal-mdns, a second install changes nothing, and uninstall removes them", () => {
  oldInstall();
  const first = hostSteps(install());
  expect(first.code).toBe(0);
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
    readFileSync(join(dir, "tmpfiles.d/holographic-donkey.conf"), "utf8"),
  ).toBe(`d ${dir}/run/holographic-donkey 0700 root root -\n`);
  expect(readFileSync(join(dir, "default/hd-portal-mdns"), "utf8")).toBe(
    "HD_MDNS_ADDRESS=192.168.1.20\n",
  );
  expect(readFileSync(join(dir, "sbin/hd-portal-mdns"), "utf8")).toBe(
    readFileSync(join(deployDir, "hd-portal-mdns"), "utf8"),
  );
  expect(existsSync(join(dir, "units/hd-portal-mdns.service"))).toBe(true);
  for (const line of [
    "device hd/hd-control/hd-portal-names",
    `dir ${dir}/run/holographic-donkey`,
    "unit hd-portal-mdns.service",
    `file ${dir}/sbin/hd-portal-mdns`,
    `file ${dir}/default/hd-portal-mdns`,
    `file ${dir}/tmpfiles.d/holographic-donkey.conf`,
    "set PORTAL_DOMAIN=local",
  ]) {
    expect(recorded()).toContain(`${line}\n`);
  }

  clearLog();
  const second = hostSteps(install());
  expect(second.code).toBe(0);
  expect(second.out).toContain("changes=0");
  expect(log()).toBe("");

  const removed = hostSteps("main uninstall --yes --purge");
  expect(removed.code).toBe(0);
  expect(removed.out).toContain("- device hd/hd-control/hd-portal-names");
  expect(readFileSync(join(dir, "devices"), "utf8")).toBe("");
  for (const path of [
    "run/holographic-donkey",
    "units/hd-portal-mdns.service",
    "sbin/hd-portal-mdns",
    "default/hd-portal-mdns",
    "tmpfiles.d/holographic-donkey.conf",
    "state",
  ]) {
    expect(existsSync(join(dir, path))).toBe(false);
  }
});

test("a change to DNS mode removes the device and hd-portal-mdns, and prints the wildcard record", () => {
  oldInstall();
  expect(hostSteps(install()).code).toBe(0);
  const r = hostSteps(install("husks.example.lan"));
  expect(r.code).toBe(0);
  expect(r.out).toContain("  *.husks.example.lan -> 192.168.1.20");
  expect(readFileSync(join(dir, "devices"), "utf8")).toBe("");
  for (const path of [
    "run/holographic-donkey",
    "units/hd-portal-mdns.service",
    "sbin/hd-portal-mdns",
    "default/hd-portal-mdns",
    "tmpfiles.d/holographic-donkey.conf",
  ]) {
    expect(existsSync(join(dir, path))).toBe(false);
  }
  expect(recorded()).not.toContain("hd-portal-names");
  expect(recorded()).not.toContain("hd-portal-mdns");
  expect(recorded()).toContain("set PORTAL_DOMAIN=husks.example.lan\n");
  expect(serverEnv()).toContain("PORTAL_DOMAIN=husks.example.lan\n");
  expect(caddyfile()).toContain("*.husks.example.lan {");
});

test("on an install from before portals, install applies them in hd-control with its own deploy/ copy, and restarts Caddy and hd-server one time", () => {
  oldInstall();
  const r = hostSteps(install());
  expect(r.code).toBe(0);
  expect(r.out).toContain("+ hd-control: PORTAL_DOMAIN=local in server.env");
  expect(serverEnv()).toContain("\nPORTAL_DOMAIN=local\n");
  expect(caddyfile()).toContain("*.local {");
  // The installed copy has apply_portals, so nothing is pushed.
  expect(log()).not.toContain("push");
  expect(log()).toContain(
    "ctl caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile\nctl systemctl reload-or-restart caddy\nctl systemctl restart hd-server\nctl systemctl is-active --quiet hd-server\n",
  );
  expect(log().match(/restart hd-server/g)).toHaveLength(1);
});

test("when the installed commit is older than portals, install stops before it changes anything and says to update first", () => {
  oldInstall("hd-chocolate.local", "# lib.sh from before portals\n");
  const before = serverEnv();
  const r = hostSteps(install());
  expect(r.code).toBe(1);
  expect(r.out).toContain(
    "Nothing was changed. Update first, then install again:",
  );
  expect(r.out).toContain("sudo ~/holographic-donkey/deploy/hd-setup update\n");
  expect(serverEnv()).toBe(before);
  expect(existsSync(ctl("Caddyfile"))).toBe(false);
  expect(log()).toBe("");
  expect(readFileSync(join(dir, "devices"), "utf8")).toBe("");
  expect(existsSync(join(dir, "units/hd-portal-mdns.service"))).toBe(false);
});

test.each(["install", "add-host"])(
  "%s checks --backup-limit-mib before its first change",
  (command) => {
    // Room for the husk limits, so only the flag can stop the run.
    writeFileSync(join(dir, "meminfo"), `MemAvailable: ${24 * 1048576} kB\n`);
    const r = hostSteps(
      `meminfo=${dir}/meminfo; main ${command} --yes --backup-limit-mib 0`,
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "--backup-limit-mib must be a whole number from 1 to 1024, not '0'. Nothing was changed.",
    );
    expect(recorded()).toBe("");
  },
);

test("update refuses --backup-limit-mib and changes nothing", () => {
  const r = hostSteps(
    "save_setting ROLE control; main update --backup-limit-mib 5",
  );
  expect(r.code).toBe(1);
  expect(r.out).toContain(
    "update does not take --backup-limit-mib. Give it to install or add-host. Nothing was changed.",
  );
  expect(recorded()).toBe("set ROLE=control\n");
  expect(log()).toBe("");
});

test.each([
  ["hd.example.lan", "husks.example.lan", false],
  ["hd.example.lan", "example.lan", false],
  ["a.hd.example.lan", "p.example.lan", false],
  ["hd.example.lan.", "husks.example.lan", false],
  ["hd.example.lan", "husks.example-portals.lan", true],
  ["hd.example.lan", "example.lan.other", true],
  ["hd-chocolate.local", "husks.example.lan", true],
])(
  "with the web host %p, the portal domain %p is accepted: %p",
  (webHost, domain, ok) => {
    const r = hostSteps(
      `web_host=${webHost} portal_domain=${domain}; portal_settings local`,
    );
    expect(r.code).toBe(ok ? 0 : 1);
    if (!ok) {
      expect(r.out).toContain(
        `the portal domain ${domain} and the web host ${webHost} are both in example.lan.`,
      );
      expect(recorded()).not.toContain("PORTAL_DOMAIN");
    }
  },
);

test("when hd-server does not answer after the restart, install puts the old PORTAL_DOMAIN back, restarts it again, and fails", () => {
  oldInstall();
  writeFileSync(join(dir, "unhealthy"), "");
  const r = hostSteps(`
portal_domain='' ; portal_settings local
ensure_portals_control
`);
  expect(r.code).toBe(1);
  expect(r.out).toContain(
    `hd-server did not answer with PORTAL_DOMAIN=local, so hd-setup put PORTAL_DOMAIN=${OFF} back`,
  );
  expect(serverEnv()).toContain(`\nPORTAL_DOMAIN=${OFF}\n`);
  expect(caddyfile()).not.toContain("*.local");
  expect(log().match(/ctl systemctl restart hd-server/g)).toHaveLength(2);
});

test("install writes HD_PORTAL_HOST_SUFFIX for the template, and builds husk-base again only when the suffix changes", () => {
  oldInstall();
  // husk-base from before portals: no suffix was recorded.
  writeFileSync(join(dir, "husk-base"), "");
  writeFileSync(
    join(dir, "host-agent.env"),
    "HD_HOST_ID=chocolate\nHD_HUSK_TEMPLATE=husk-base\n",
  );
  expect(hostSteps(install()).code).toBe(0);
  const env = readFileSync(join(dir, "host-agent.env"), "utf8");
  expect(env).toContain("HD_PORTAL_HOST_SUFFIX=.local\n");
  expect(env).toContain("HD_HOST_ID=chocolate\n");
  expect(log().match(/build husk-base/g)).toHaveLength(1);
  expect(recorded()).toContain("set TEMPLATE_PORTAL_SUFFIX=.local\n");

  clearLog();
  const same = hostSteps(install());
  expect(same.out).toContain("husk-base exists.");
  expect(log()).not.toContain("build");

  const dns = hostSteps(install("husks.example.lan"));
  expect(dns.code).toBe(0);
  expect(readFileSync(join(dir, "host-agent.env"), "utf8")).toContain(
    "HD_PORTAL_HOST_SUFFIX=.husks.example.lan\n",
  );
  expect(log().match(/build husk-base/g)).toHaveLength(1);
  expect(recorded()).toContain(
    "set TEMPLATE_PORTAL_SUFFIX=.husks.example.lan\n",
  );
});

test("hd-portal-mdns announces portal names up to its cap, and stops the ones that go away", async () => {
  const sock = join(dir, "names.sock");
  const avahiLog = join(dir, "avahi.log");
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  // The fake avahi-publish logs its start and its stop.
  writeFileSync(
    join(bin, "avahi-publish"),
    `#!/usr/bin/env bash\necho "start $*" >>${avahiLog}\ntrap 'echo "stop $3" >>${avahiLog}; exit 0' TERM\nwhile :; do sleep 0.05; done\n`,
    { mode: 0o755 },
  );
  let names = [
    `${THREAD}-p3000.local`,
    `${THREAD}-p65535.local`,
    // Over the cap of 2.
    `${THREAD}-p5173.local`,
  ];
  const server = Bun.serve({
    unix: sock,
    fetch: (req) =>
      new URL(req.url).pathname === "/portal-names"
        ? new Response(
            // Names that are not portal names never reach avahi-publish.
            `${THREAD}-p65536.local\n${THREAD}-p0.local\n${THREAD}-p01.local\nhd-chocolate.local\n--help\n${names.join("\n")}\n`,
          )
        : new Response("no", { status: 404 }),
  });
  const proc = Bun.spawn([join(deployDir, "hd-portal-mdns")], {
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HD_PORTAL_NAMES_SOCK: sock,
      HD_PORTAL_MDNS_INTERVAL: "0.2",
      HD_PORTAL_MDNS_MAX: "2",
      HD_MDNS_ADDRESS: "192.168.1.20",
    },
    stdout: "pipe",
    stderr: "ignore",
  });
  const read = () =>
    existsSync(avahiLog) ? readFileSync(avahiLog, "utf8") : "";
  const until = async (want: string) => {
    for (let i = 0; i < 100; i++) {
      if (read().includes(want)) return;
      await Bun.sleep(50);
    }
    throw new Error(`no "${want}" in:\n${read()}`);
  };
  try {
    await until(
      `start --address --no-reverse ${THREAD}-p3000.local 192.168.1.20`,
    );
    await until(
      `start --address --no-reverse ${THREAD}-p65535.local 192.168.1.20`,
    );
    // Two more polls: the cap holds, and no name starts twice.
    await Bun.sleep(500);
    expect(read().match(/start/g)).toHaveLength(2);
    names = [`${THREAD}-p65535.local`];
    await until(`stop ${THREAD}-p3000.local`);
    await Bun.sleep(500);
    const text = read();
    expect(text.match(/start/g)).toHaveLength(2);
    expect(text).not.toContain(`stop ${THREAD}-p65535.local`);
    for (const bad of [
      "p5173",
      "p65536",
      "p0.",
      "p01",
      "hd-chocolate",
      "--help",
    ]) {
      expect(text).not.toContain(bad);
    }
  } finally {
    proc.kill();
    await proc.exited;
    server.stop(true);
  }
  // The list went over the cap one time, so the message comes one time,
  // not at each poll.
  const stdout = await new Response(proc.stdout).text();
  expect(stdout.match(/more than 2 portal names/g)).toHaveLength(1);
  // A stop of the service stops each avahi-publish.
  await Bun.sleep(200);
  expect(read()).toContain(`stop ${THREAD}-p65535.local`);
});

test("ensure_api sets core.https_address as key=value, as Incus asks", () => {
  const r = bash(`. ${hdSetup}
${noNeedrestart()}
state=${dir}/setup-state gateway=10.77.0.1
incus() {
  case "$*" in
  "config get core.https_address") ;;
  "config set core.https_address=10.77.0.1:8443") echo "incus $*" ;;
  *) echo "bad incus call: $*"; return 1 ;;
  esac
}
ensure_api
echo "url=$api_url"`);
  expect(r.out).toContain("incus config set core.https_address=10.77.0.1:8443");
  expect(r.out).toContain("url=https://10.77.0.1:8443");
  expect(r.code).toBe(0);
});

// Runs the steps of upgrade-control with a stub of Incus that keeps each
// instance in a directory: its image, MAC address, address, autostart, and
// state. The stub copies three behaviors of real Incus that #407 found:
// - It refuses an address or a MAC address that another instance has, also
//   a stopped one.
// - A change of the address writes the dnsmasq entry of the instance with
//   the MAC address that it has then. An unset of the address gives an
//   instance without a MAC address a new one.
// - At a start, DHCP gives the fixed address only if the entry of the
//   instance has its MAC address and no other entry has it.
// The first call makes the old install: hd-control and hd-host on 24.04.
const OLD_MAC = "10:66:6a:d3:42:14";
// `install` is the body of install_app, the install in the new container.
const INSTALL_FAILS = "echo 'install failed' >&2; return 1";
function upgrade(body: string, install = ":") {
  const state = join(dir, "state");
  for (const d of ["inst", "dns", "state"])
    mkdirSync(join(dir, d), { recursive: true });
  return bash(`
if ((EUID == 0)); then echo "refusing to run as root" >&2; exit 3; fi
. ${hdSetup}
${noNeedrestart()}
state_dir=${state} state=${state}/setup-state backups=${dir}/backups
health_tries=1 health_settle=0 assume_yes=1 remote_hosts=0
I=${dir}/inst N=${dir}/dns P=${dir}/project
v() { cat "$I/$1/$2" 2>/dev/null || true; }
others_have() {
  local f
  for f in "$I"/*/"$1"; do
    [[ $f != "$I/$2/$1" && -s $f && $(<"$f") == "$3" ]] && return 0
  done
  return 1
}
entry() {
  if [[ -n $(v "$1" addr) ]]; then echo "$(v "$1" mac),$(v "$1" addr)"; else v "$1" mac; fi >"$N/$1"
}
incus() {
  [[ $1 == --project ]] && shift 2
  local n kv m ip
  case "$1 $2" in
  "init --project")
    n=$5
    mkdir "$I/$n"
    echo "$4" >"$I/$n/image"
    echo STOPPED >"$I/$n/state"
    echo "10:66:6a:00:00:$((RANDOM % 90 + 10))" >"$I/$n/mac"
    for kv in "\${@:6}"; do
      case $kv in
      volatile.eth0.hwaddr=*)
        if others_have mac "$n" "\${kv#*=}"; then rm -rf "\${I:?}/$n"; echo "MAC address already defined" >&2; return 1; fi
        echo "\${kv#*=}" >"$I/$n/mac" ;;
      boot.autostart=*) echo "\${kv#*=}" >"$I/$n/autostart" ;;
      esac
    done ;;
  "info "*) [[ -d $I/$2 ]] ;;
  "project get") sed -n "s/^$4=//p" "$P" ;;
  "project set") sed -i "/^\${4%%=*}=/d" "$P" && echo "$4" >>"$P" ;;
  "config get")
    case $4 in
    volatile.eth0.hwaddr) v "$3" mac ;;
    boot.autostart) v "$3" autostart ;;
    image.release) if [[ $(v "$3" image) == *26.04 ]]; then echo resolute; else echo noble; fi ;;
    *) v "$3" "$4" ;;
    esac ;;
  "config set")
    case $4 in
    volatile.eth0.hwaddr=*)
      if others_have mac "$3" "\${4#*=}"; then echo "MAC address already defined" >&2; return 1; fi
      echo "\${4#*=}" >"$I/$3/mac" ;;
    boot.autostart=*) echo "\${4#*=}" >"$I/$3/autostart" ;;
    *) echo "\${4#*=}" >"$I/$3/\${4%%=*}" ;;
    esac ;;
  "config unset") : >"$I/$3/mac" ;;
  "config device")
    case $3 in
    get) if [[ $6 == type ]]; then echo nic; else v "$4" addr; fi ;;
    set | override)
      if others_have addr "$4" "\${6#*=}"; then echo "IP address already defined" >&2; return 1; fi
      echo "\${6#*=}" >"$I/$4/addr"
      entry "$4" ;;
    unset)
      : >"$I/$4/addr"
      [[ -s $I/$4/mac ]] || echo "10:66:6a:ff:00:$((RANDOM % 90 + 10))" >"$I/$4/mac"
      entry "$4" ;;
    esac ;;
  "start "*)
    m=$(v "$2" mac) ip=10.77.0.99
    if [[ $(cat "$N/$2" 2>/dev/null) == "$m,"* ]] && ! grep -lx -- "$m.*" "$N"/* | grep -vqx "$N/$2"; then ip=$(v "$2" addr); fi
    echo RUNNING >"$I/$2/state"
    rm -f "$I/$2/agent"
    echo "$ip" >"$I/$2/ip" ;;
  "stop "*) echo STOPPED >"$I/$2/state" && : >"$I/$2/ip" ;;
  "restart --force") return 1 ;;
  "rename "*) mv "$I/$2" "$I/$3" && mv "$N/$2" "$N/$3" ;;
  "delete --force") rm -rf "\${I:?}/$3" "\${N:?}/$3" ;;
  "list "*) if [[ $6 == s ]]; then v "$2" state; else echo "$(v "$2" ip) (eth0)"; fi ;;
  "exec --project")
    [[ $(v "$4" state) == RUNNING ]] || return 1
    case "$*" in
    *os-release*) v "$4" image | sed 's|.*/||' ;;
    # A new container has no install, and install.sh runs install_body.
    *"test -f /opt/holographic-donkey/installed-commit"*) return 1 ;;
    *install.sh*) install_body "$@" ;;
    esac ;;
  "file pull") touch "\${@: -1}hd.dump" "\${@: -1}files.tar" ;;
  "config trust") [[ $4 == fp-of-hd-host ]] ;;
  "file push") ;;
  *) echo "incus stub: $*" >&2; return 1 ;;
  esac
}
mk() {
  mkdir -p "$I/$1"
  echo images:ubuntu/24.04 >"$I/$1/image"
  echo "$2" >"$I/$1/mac"
  echo "$3" >"$I/$1/addr"
  echo true >"$I/$1/autostart"
  entry "$1"
  incus start "$1"
}
if [[ ! -f $P ]]; then
  printf 'set ROLE=control\\nset NET=10.77\\nset LAN_ADDRESS=192.168.1.20\\nset HOST_ID=chocolate\\n' >"$state"
  printf 'limits.cpu=3\\nlimits.memory=7GiB\\nlimits.instances=2\\n' >"$P"
  echo ROOT >"$state_dir/caddy-root.crt"
  mk hd-control ${OLD_MAC} 10.77.0.10
  mk hd-host 10:66:6a:12:27:ed 10.77.0.11
fi
# hd-server logged the register of the old host agent. The new hd-host
# logs one only if its install made the file registered.
in_ctl() {
  case "$*" in
  *installed-commit*) echo ${"a".repeat(40)} ;;
  *root.crt*) echo ROOT ;;
  *journalctl*--since*) if [[ -f $I/hd-host/registered ]]; then echo '{"hostId":"chocolate","message":"host registered"}'; fi ;;
  *journalctl*) echo '{"hostId":"chocolate","message":"host registered"}' ;;
  esac
}
# The host agent in hd-host is enabled, so it runs after each start.
in_host() {
  [[ $(v hd-host state) == RUNNING ]] || return 1
  case "$*" in
  *installed-commit*) echo ${"a".repeat(40)} ;;
  "systemctl stop hd-host-agent") echo stopped >"$I/hd-host/agent" ;;
  "systemctl "*start" hd-host-agent") rm -f "$I/hd-host/agent" ;;
  *is-active*hd-host-agent) [[ $(v hd-host agent) != stopped ]] ;;
  # conns has the destinations of the connections, such as 10.77.0.1:8443.
  # The filter is ss's: ( dst = <address> and dport = :<port> ).
  "ss "*)
    local f=\${*: -1} dst='' port=''
    if [[ $f == *"dst = "* ]]; then dst=\${f#*dst = } && dst=\${dst%% *}; fi
    if [[ $f == *"dport = :"* ]]; then port=\${f#*dport = :} && port=\${port%% *}; fi
    while read -r c; do
      [[ -z $dst || \${c%:*} == "$dst" ]] && [[ -z $port || \${c#*:} == "$port" ]] && echo "0 0 10.77.0.11:40000 $c"
    done < <(cat "$I/hd-host/conns" 2>/dev/null) ;;
  *"journalctl -u hd-host-agent"*) cat "$I/hd-host/agent.log" 2>/dev/null || true ;;
  esac
}
cert_fingerprint() { cat >/dev/null; echo fp-of-hd-host; }
running_turns() { echo 0; }
server_answers() { [[ $(v hd-control state) == RUNNING ]]; }
proxy_device() { :; }
ensure_portal_names_device() { :; }
install_body() { ${install}; }
id() { echo 0; }
${body}
`);
}
const inst = (name: string, key: string) => {
  try {
    return readFileSync(join(dir, "inst", name, key), "utf8").trim();
  } catch {
    return "";
  }
};
const hdLimits = () => readFileSync(join(dir, "project"), "utf8");
const upgradeState = () => readFileSync(join(dir, "state/setup-state"), "utf8");

test("upgrade-control moves hd-control to 26.04 at its address, keeps the old one stopped, and finish deletes it", () => {
  const r = upgrade("upgrade_control");
  expect(r.code).toBe(0);
  expect(inst("hd-control", "image")).toBe("images:ubuntu/26.04");
  expect(inst("hd-control", "ip")).toBe("10.77.0.10");
  expect(inst("hd-control", "mac")).toBe(OLD_MAC);
  expect(inst("hd-control-old", "image")).toBe("images:ubuntu/24.04");
  expect(inst("hd-control-old", "state")).toBe("STOPPED");
  expect(inst("hd-control-old", "autostart")).toBe("false");
  expect(inst("hd-control-old", "addr")).toBe("");
  // Room for the stopped old container: 2 CPU, 6 GiB, and 1 instance more.
  expect(hdLimits()).toContain("limits.cpu=5\n");
  expect(hdLimits()).toContain("limits.memory=13GiB\n");
  expect(hdLimits()).toContain("limits.instances=3\n");
  expect(upgradeState()).toContain("instance hd/hd-control-old\n");
  expect(
    readdirSync(join(dir, "backups")).filter((f) =>
      f.startsWith("upgrade-aaaaaaaaaaaa-"),
    ),
  ).toHaveLength(1);

  expect(upgrade("upgrade_control").out).toContain(
    "hd-control-old exists from an earlier upgrade",
  );

  expect(
    upgrade("upgrade_finish hd-control upgrade_settings control_works").code,
  ).toBe(0);
  expect(existsSync(join(dir, "inst", "hd-control-old"))).toBe(false);
  expect(hdLimits()).toContain("limits.instances=2\n");
  expect(hdLimits()).toContain("limits.memory=7GiB\n");
  expect(upgradeState()).not.toContain("hd-control-old");
  expect(upgradeState()).not.toContain("OLD_CONTROL_MAC");
  expect(inst("hd-control", "ip")).toBe("10.77.0.10");

  const again = upgrade("upgrade_control");
  expect(again.code).toBe(0);
  expect(again.out).toContain("hd-control already runs Ubuntu 26.04.");
});

test.each([
  ["a failed install", "upgrade_control", INSTALL_FAILS, 1],
  // A dropped SSH session. bash runs the EXIT trap with $? = 0, and after
  // the trap it ends with the signal, so it has no exit code.
  [
    "a SIGHUP during the install",
    "upgrade_control",
    "kill -HUP $$; sleep 0.2",
    null,
  ],
  ["undo after an upgrade", "upgrade_control; upgrade_undo", ":", 0],
  // A dropped SSH session can send SIGHUP again, here at the start of the
  // rollback.
  [
    "a second SIGHUP during the rollback",
    `eval "$(declare -f upgrade_back | sed '1s/upgrade_back/upgrade_back_real/')"
     upgrade_back() { kill -HUP $$; sleep 0.2; upgrade_back_real; }
     upgrade_control`,
    "kill -HUP $$; sleep 0.2",
    null,
  ],
  // A kill of the rollback after the rename, before the MAC address and the
  // address: hd-control-old is gone, and undo finishes the steps.
  [
    "undo after a rollback that stopped after the rename",
    `upgrade_control
     incus --project hd delete --force hd-control
     incus --project hd rename hd-control-old hd-control
     upgrade_undo`,
    ":",
    0,
  ],
])(
  "%s puts the old hd-control back at its address, with its MAC address and autostart",
  (_, body, install, code) => {
    const r = upgrade(body as string, install as string);
    expect(r.code).toBe(code as number | null);
    if (install === INSTALL_FAILS) expect(r.out).toContain("install failed");
    expect(r.out).toContain("The old hd-control runs again");
    expect(inst("hd-control", "image")).toBe("images:ubuntu/24.04");
    expect(inst("hd-control", "state")).toBe("RUNNING");
    expect(inst("hd-control", "ip")).toBe("10.77.0.10");
    expect(inst("hd-control", "mac")).toBe(OLD_MAC);
    expect(inst("hd-control", "autostart")).toBe("true");
    expect(existsSync(join(dir, "inst", "hd-control-old"))).toBe(false);
    expect(hdLimits()).toContain("limits.instances=2\n");
    expect(upgradeState()).not.toContain("hd-control-old");
    expect(upgradeState()).not.toContain("OLD_CONTROL_MAC");
  },
);

test.each(["cmd_install", "cmd_uninstall"])(
  "%s stops while hd-control-old exists, and changes nothing",
  (cmd) => {
    expect(upgrade("upgrade_control").code).toBe(0);
    const before = upgradeState();
    const r = upgrade(cmd);
    expect(r.code).toBe(1);
    expect(r.out).toContain("an upgrade of hd-control is open");
    expect(r.out).toContain("upgrade-control finish");
    expect(upgradeState()).toBe(before);
    expect(inst("hd-control-old", "state")).toBe("STOPPED");
  },
);

test("after a finish that a kill stopped after the delete, undo changes nothing, and finish removes the old record", () => {
  expect(upgrade("upgrade_control").code).toBe(0);
  const r = upgrade(`incus --project hd delete --force hd-control-old
upgrade_undo`);
  expect(r.code).toBe(1);
  expect(r.out).toContain("nothing to go back to");
  expect(inst("hd-control", "image")).toBe("images:ubuntu/26.04");
  expect(inst("hd-control", "ip")).toBe("10.77.0.10");
  expect(
    upgrade("upgrade_finish hd-control upgrade_settings control_works").code,
  ).toBe(1);
  expect(upgradeState()).not.toContain("OLD_CONTROL_MAC");
  expect(upgradeState()).not.toContain("hd-control-old");
});

// The install in the new hd-host: it gets HD_MOVE_DIR, and its host agent
// registers.
const HOST_MAC = "10:66:6a:12:27:ed";
const HOST_INSTALL = `[[ $* == *HD_MOVE_DIR=/var/lib/hd-upgrade* ]] || return 1; touch "$I/hd-host/registered"`;

test("upgrade-host moves hd-host to 26.04 at its address, keeps the old one stopped, and finish deletes it", () => {
  const r = upgrade("upgrade_host", HOST_INSTALL);
  expect(r.code).toBe(0);
  expect(inst("hd-host", "image")).toBe("images:ubuntu/26.04");
  expect(inst("hd-host", "ip")).toBe("10.77.0.11");
  expect(inst("hd-host", "mac")).toBe(HOST_MAC);
  expect(inst("hd-host-old", "image")).toBe("images:ubuntu/24.04");
  expect(inst("hd-host-old", "state")).toBe("STOPPED");
  expect(inst("hd-host-old", "autostart")).toBe("false");
  expect(inst("hd-host-old", "addr")).toBe("");
  // hd-control does not move.
  expect(inst("hd-control", "image")).toBe("images:ubuntu/24.04");
  // Room for the stopped old container: 1 CPU, 1 GiB, and 1 instance more.
  expect(hdLimits()).toContain("limits.cpu=4\n");
  expect(hdLimits()).toContain("limits.memory=8GiB\n");
  expect(hdLimits()).toContain("limits.instances=3\n");
  expect(upgradeState()).toContain("instance hd/hd-host-old\n");
  expect(upgradeState()).toContain(`set OLD_HOST_MAC=${HOST_MAC}\n`);

  expect(upgrade("upgrade_host").out).toContain(
    "hd-host-old exists from an earlier upgrade",
  );
  const control = upgrade("upgrade_control");
  expect(control.code).toBe(1);
  expect(control.out).toContain("an upgrade of hd-host is open");
  expect(inst("hd-control", "image")).toBe("images:ubuntu/24.04");

  expect(
    upgrade("upgrade_finish hd-host upgrade_host_settings host_works").code,
  ).toBe(0);
  expect(existsSync(join(dir, "inst", "hd-host-old"))).toBe(false);
  expect(hdLimits()).toContain("limits.cpu=3\n");
  expect(hdLimits()).toContain("limits.memory=7GiB\n");
  expect(hdLimits()).toContain("limits.instances=2\n");
  expect(upgradeState()).not.toContain("hd-host-old");
  expect(upgradeState()).not.toContain("OLD_HOST_MAC");

  const again = upgrade("upgrade_host");
  expect(again.code).toBe(0);
  expect(again.out).toContain("hd-host already runs Ubuntu 26.04.");
});

test("upgrade-host refuses while an upgrade of hd-control is open, and changes nothing", () => {
  expect(upgrade("upgrade_control").code).toBe(0);
  const r = upgrade("upgrade_host", HOST_INSTALL);
  expect(r.code).toBe(1);
  expect(r.out).toContain("an upgrade of hd-control is open");
  expect(inst("hd-host", "image")).toBe("images:ubuntu/24.04");
  expect(existsSync(join(dir, "inst", "hd-host-old"))).toBe(false);
});

test.each([
  ["a failed install", "upgrade_host", INSTALL_FAILS, 1],
  // The host agent is stopped, and hd-host is not renamed yet.
  [
    "a failed copy",
    `eval "$(declare -f incus | sed '1s/incus/incus_real/')"
     incus() { if [[ $1 == file && $2 == pull ]]; then return 1; fi; incus_real "$@"; }
     upgrade_host`,
    HOST_INSTALL,
    1,
  ],
  [
    "a SIGHUP during the install",
    "upgrade_host",
    "kill -HUP $$; sleep 0.2",
    null,
  ],
  // The old register line in the log of hd-server does not count.
  [
    "a host agent that does not register again",
    "sleep() { :; }; upgrade_host",
    `[[ $* == *HD_MOVE_DIR=* ]]`,
    1,
  ],
  [
    "a client certificate that Incus does not trust",
    "cert_fingerprint() { cat >/dev/null; echo other; }; upgrade_host",
    HOST_INSTALL,
    1,
  ],
  ["undo after an upgrade", "upgrade_host; upgrade_host_undo", HOST_INSTALL, 0],
  [
    "undo after a rollback that stopped after the rename",
    `upgrade_host
     incus --project hd delete --force hd-host
     incus --project hd rename hd-host-old hd-host
     upgrade_host_undo`,
    HOST_INSTALL,
    0,
  ],
])(
  "upgrade-host: %s puts the old hd-host back at its address, with its MAC address and autostart",
  (_, body, install, code) => {
    const r = upgrade(body as string, install as string);
    expect(r.code).toBe(code as number | null);
    if (install === INSTALL_FAILS) expect(r.out).toContain("install failed");
    expect(r.out).toContain("The old hd-host runs again");
    expect(inst("hd-host", "image")).toBe("images:ubuntu/24.04");
    expect(inst("hd-host", "state")).toBe("RUNNING");
    expect(inst("hd-host", "ip")).toBe("10.77.0.11");
    expect(inst("hd-host", "mac")).toBe(HOST_MAC);
    expect(inst("hd-host", "autostart")).toBe("true");
    expect(inst("hd-host", "agent")).not.toBe("stopped");
    expect(existsSync(join(dir, "inst", "hd-host-old"))).toBe(false);
    expect(hdLimits()).toContain("limits.instances=2\n");
    expect(upgradeState()).not.toContain("hd-host-old");
    expect(upgradeState()).not.toContain("OLD_HOST_MAC");
  },
);

test.each(["cmd_install", "cmd_add_host", "cmd_uninstall"])(
  "%s stops while hd-host-old exists, and changes nothing",
  (cmd) => {
    expect(upgrade("upgrade_host", HOST_INSTALL).code).toBe(0);
    const before = upgradeState();
    const r = upgrade(cmd);
    expect(r.code).toBe(1);
    expect(r.out).toContain("an upgrade of hd-host is open");
    expect(r.out).toContain("upgrade-host finish");
    expect(upgradeState()).toBe(before);
    expect(inst("hd-host-old", "state")).toBe("STOPPED");
  },
);

// On a second machine (ROLE=host), hd-setup cannot read the log of hd-server.
// The new host agent must hold a connection to the control plane, which is
// CONTROL_ADDRESS. A connection to the Incus API (10.77.0.1:8443) does not
// count. The install in the new hd-host writes its connections and its log.
// The stub of sleep does not wait, so wait_for would run its 120 tries of the
// failing check one after the other (about 1.2 s alone, over 5 s in a loaded
// parallel run). The stub of wait_for makes one try. The fakes answer at once.
const SECOND = `sed -i 's/^set ROLE=control$/set ROLE=host/' "$state"
echo "set CONTROL_ADDRESS=192.168.1.30" >>"$state"
sleep() { :; }
wait_for() { shift; "$@" >/dev/null 2>&1; }
upgrade_host`;
const connects = (conns: string, log = "") =>
  `[[ $* == *HD_MOVE_DIR=* ]] || return 1; printf '%s\\n' ${conns} >"$I/hd-host/conns"; printf '%s\\n' '${log}' >"$I/hd-host/agent.log"`;

test("on a second machine, upgrade-host passes when the host agent holds a connection to the control plane", () => {
  const r = upgrade(SECOND, connects("10.77.0.1:8443 192.168.1.30:8443"));
  expect(r.code).toBe(0);
  expect(r.out).toContain("hd-host runs Ubuntu 26.04");
  expect(inst("hd-host", "image")).toBe("images:ubuntu/26.04");
  expect(inst("hd-host-old", "state")).toBe("STOPPED");
});

test.each([
  [
    "only connections to the Incus API",
    connects("10.77.0.1:8443 10.77.0.1:8443"),
  ],
  [
    "a refusal in the log of the host agent",
    connects("192.168.1.30:8443", "stopping: unknown host token"),
  ],
])(
  "on a second machine, upgrade-host fails with %s, and puts the old hd-host back",
  (_, install) => {
    const r = upgrade(SECOND, install);
    expect(r.code).toBe(1);
    expect(r.out).toContain("did not register with the control plane");
    expect(r.out).toContain("The old hd-host runs again");
    expect(inst("hd-host", "image")).toBe("images:ubuntu/24.04");
    expect(inst("hd-host", "ip")).toBe("10.77.0.11");
    expect(inst("hd-host", "mac")).toBe(HOST_MAC);
    expect(existsSync(join(dir, "inst", "hd-host-old"))).toBe(false);
    expect(upgradeState()).not.toContain("OLD_HOST_MAC");
  },
);

// --- Container hosts (#56 part 5, #760) -------------------------------------

// Runs the command `cmd` (cmd_install or cmd_add_host) of hd-setup as root,
// with the flags in `vars`, up to backup_limit_ok, the step after the kind
// checks. An Incus stub has the storage pools in `pools` ("<name>,<driver>"
// lines) and the instances of the project husks in `husks`, or no project
// husks if `husks` is undefined. The terminal is the file `tty`. Prints
// "reached" when the kind checks pass.
function kindRun(
  cmd: string,
  vars: string,
  opts: { pools?: string; husks?: string; tty?: string; state?: string } = {},
) {
  writeFileSync(join(dir, "setup-state"), opts.state ?? "");
  const tty = join(dir, "tty");
  if (opts.tty !== undefined) writeFileSync(tty, opts.tty);
  else rmSync(tty, { force: true });
  writeFileSync(join(dir, "pools"), opts.pools ?? "");
  const husks = opts.husks;
  const body = `
. ${hdSetup}
state_dir=${dir} state=${dir}/setup-state tty=${tty}
assume_yes=0 accept_container_risk=0 husk_kind='' overcommit='' husk_nested=''
${vars}
id() { echo 0; }
check_no_open_upgrade() { :; }
backup_limit_ok() { echo reached; echo "kind=$husk_kind"; exit 0; }
incus() {
  case "$*" in
  info) ;;
  "profile device get default root pool") return 1 ;;
  "storage list -f csv -c n") cut -d, -f1 ${dir}/pools ;;
  "storage list -f csv -c nD") cat ${dir}/pools ;;
  "project show husks") ${husks === undefined ? "return 1" : ":"} ;;
  "list --project husks -f csv -c n") printf '%s' '${husks ?? ""}' | tr ' ' '\\n' ;;
  *) echo "incus stub: $*" >&2; return 1 ;;
  esac
}
${cmd}
`;
  return bash(body);
}
const stateText = () => readFileSync(join(dir, "setup-state"), "utf8");
const risk = readFileSync(join(import.meta.dir, "container-risk.txt"), "utf8");

test("install --husk-kind container stops before any change: containers are only for hosts added with add-host (3B)", () => {
  for (const vars of [
    "husk_kind=container",
    "husk_kind=container accept_container_risk=1",
  ]) {
    const r = kindRun("cmd_install", vars, { tty: "containers\n" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("install does not take --husk-kind container.");
    expect(r.out).toContain("only on a host added with add-host");
    expect(r.out).not.toContain("reached");
    expect(r.out).not.toContain("Type containers");
    expect(stateText()).toBe("");
  }
  // install with VMs passes the checks.
  const vm = kindRun("cmd_install", "");
  expect(vm.code).toBe(0);
  expect(vm.out).toContain("reached\nkind=vm\n");
  expect(vm.out).not.toContain("A container shares the kernel");
});

test("add-host --husk-kind container prints the risk and changes nothing without the typed confirmation, also with --yes", () => {
  for (const [vars, tty] of [
    ["husk_kind=container", undefined],
    ["husk_kind=container assume_yes=1", undefined],
    ["husk_kind=container", "yes\n"],
    ["husk_kind=container assume_yes=1", "\n"],
    ["husk_kind=container", "Containers\n"],
  ] as const) {
    const r = kindRun("cmd_add_host", vars, { tty });
    expect(r.code).toBe(1);
    expect(r.out).toContain(risk);
    expect(r.out).toContain("Nothing was changed.");
    expect(r.out).not.toContain("reached");
    expect(stateText()).toBe("");
  }
});

test("add-host --husk-kind container goes on after the typed confirmation or with --accept-container-risk, and asks only one time", () => {
  const typed = kindRun("cmd_add_host", "husk_kind=container", {
    tty: "containers\n",
  });
  expect(typed.code).toBe(0);
  expect(typed.out).toContain(risk);
  expect(typed.out).toContain("reached\nkind=container\n");

  const flag = kindRun(
    "cmd_add_host",
    "husk_kind=container accept_container_risk=1",
  );
  expect(flag.code).toBe(0);
  expect(flag.out).toContain(risk);
  expect(flag.out).toContain("--accept-container-risk: you accept this risk.");
  expect(flag.out).toContain("kind=container");

  // A later run of a container host: the kind comes from the install state,
  // and no question comes.
  const again = kindRun("cmd_add_host", "", {
    state: "set ROLE=host\nset HUSK_KIND=container\n",
  });
  expect(again.code).toBe(0);
  expect(again.out).not.toContain("A container shares the kernel");
  expect(again.out).toContain("kind=container");
});

test("--husk-kind refuses another kind, and the container flags refuse a VM host, before any change", () => {
  for (const [vars, message] of [
    ["husk_kind=lxc", "--husk-kind must be vm or container, not 'lxc'."],
    ["overcommit=2", "--memory-overcommit is only for --husk-kind container."],
    [
      "accept_container_risk=1",
      "--accept-container-risk is only for --husk-kind container.",
    ],
  ] as const) {
    const r = kindRun("cmd_add_host", vars);
    expect(r.code).toBe(1);
    expect(r.out).toContain(message);
    expect(stateText()).toBe("");
  }
});

test("on a machine with a dir pool, add-host --husk-kind container stops before it asks or changes anything (D5)", () => {
  const r = kindRun("cmd_add_host", "husk_kind=container", {
    pools: "default,dir\n",
    tty: "containers\n",
  });
  expect(r.code).toBe(1);
  expect(r.out).toContain(
    "the storage pool default uses the dir driver, which does not limit the disk of a container",
  );
  expect(r.out).toContain("Nothing was changed.");
  expect(r.out).not.toContain("Type containers");
  expect(stateText()).toBe("");

  // A btrfs pool passes, and so does a machine with no pool: hd-setup makes
  // a btrfs pool there.
  for (const pools of ["default,btrfs\n", ""]) {
    const ok = kindRun("cmd_add_host", "husk_kind=container", {
      pools,
      tty: "containers\n",
    });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("kind=container");
  }
});

test("a change of kind while the project husks has husks stops with a message and changes nothing; husk-base and templates do not count (D9)", () => {
  const state = "set ROLE=host\nset POOL=hd\n";
  const pools = "hd,btrfs\n";
  const busy = kindRun("cmd_add_host", "husk_kind=container", {
    state,
    pools,
    husks: "husk-base tpl-0123abcd-0123456789ab-s1 husk-abc-123",
    tty: "containers\n",
  });
  expect(busy.code).toBe(1);
  expect(busy.out).toContain(
    "the husks on this host are vms, and the project husks still has husks: husk-abc-123.",
  );
  expect(busy.out).toContain("does not change the kind while husks exist");
  expect(busy.out).not.toContain("reached");
  expect(stateText()).toBe(state);

  // Back from container to vm, the same.
  const back = kindRun("cmd_add_host", "husk_kind=vm", {
    state: `${state}set HUSK_KIND=container\n`,
    pools,
    husks: "husk-abc-123",
  });
  expect(back.code).toBe(1);
  expect(back.out).toContain("the husks on this host are containers");

  // Without husks, the change goes on.
  const free = kindRun("cmd_add_host", "husk_kind=container", {
    state,
    pools,
    husks: "husk-base husk-base-next tpl-0123abcd-0123456789ab-s1",
    tty: "containers\n",
  });
  expect(free.code).toBe(0);
  expect(free.out).toContain("kind=container");

  // The same kind as before needs no check.
  const same = kindRun("cmd_add_host", "", {
    state: `${state}set HUSK_KIND=container\n`,
    pools,
    husks: "husk-abc-123",
  });
  expect(same.code).toBe(0);
});

test("a container host refuses nested husks, because its containers do not allow nesting (#809)", () => {
  for (const [vars, state] of [
    ["husk_kind=container husk_nested=1", ""],
    ["husk_kind=container", "set HUSK_NESTED=2\n"],
  ] as const) {
    const r = kindRun("cmd_add_host", vars, { state, tty: "containers\n" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("a container host cannot run nested husks");
    expect(stateText()).toBe(state);
  }
  expect(
    kindRun("cmd_add_host", "husk_kind=container husk_nested=0", {
      tty: "containers\n",
    }).code,
  ).toBe(0);
});

test("README.md has the risk text of a container host word for word", () => {
  const readme = readFileSync(join(import.meta.dir, "README.md"), "utf8");
  expect(risk.length).toBeGreaterThan(500);
  expect(readme).toContain(risk.trimEnd());
});

test("a container host multiplies the planned memory limit by the overcommit factor, default 2, and a VM host does not (D6)", () => {
  // 10 GiB free on a second machine: the VM plan is 11GiB (see above).
  expect(plan(10, "projects=3", "host").code).toBe(0);
  expect(saved().HUSK_MEMORY).toBe("11GiB");
  expect(saved().HUSK_OVERCOMMIT).toBeUndefined();

  writeFileSync(join(dir, "setup-state"), "");
  const two = plan(10, "projects=3 husk_kind=container", "host");
  expect(two.code).toBe(0);
  expect(two.out).toContain(
    "Memory overcommit: the planned memory limit is 2 times 11GiB.",
  );
  const limits = saved();
  expect(limits.HUSK_MEMORY).toBe("22GiB");
  expect(limits.HUSK_OVERCOMMIT).toBe("2");
  // The other limits and the running count stay as for a VM host.
  expect(limits.HUSK_RUNNING).toBe("1");

  // A second run keeps the limit, and does not multiply it again.
  const again = plan(10, "husk_kind=container", "host");
  expect(again.code).toBe(0);
  expect(saved()).toEqual(limits);

  writeFileSync(join(dir, "setup-state"), "");
  expect(
    plan(10, "projects=3 husk_kind=container overcommit=3", "host").code,
  ).toBe(0);
  expect(saved()).toMatchObject({ HUSK_MEMORY: "33GiB", HUSK_OVERCOMMIT: "3" });

  // --husk-memory is the limit as given.
  writeFileSync(join(dir, "setup-state"), "");
  expect(
    plan(10, "projects=3 husk_kind=container husk_memory=12GiB", "host").code,
  ).toBe(0);
  expect(saved().HUSK_MEMORY).toBe("12GiB");
});

test("--memory-overcommit refuses 0, 11, and a value that is not a number, and changes nothing", () => {
  for (const value of ["0", "11", "02", "x"]) {
    writeFileSync(join(dir, "setup-state"), "");
    const r = plan(10, `husk_kind=container overcommit='${value}'`, "host");
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      `--memory-overcommit must be a whole number from 1 to 10, not '${value}'.`,
    );
    expect(readFileSync(join(dir, "setup-state"), "utf8")).toBe("");
  }
});

// Runs ensure_incus for a container host with the pools in `pools`. The
// stub records each `storage create`, and df gives `freeGiB` free.
function containerPool(pools: string, freeGiB = 500, state = "") {
  writeFileSync(join(dir, "setup-state"), state);
  writeFileSync(join(dir, "pools"), pools);
  return bash(`. ${hdSetup}
state=${dir}/setup-state husk_kind=container husk_disk=120GiB changes=0
apt-get() { echo "apt-get $*" >>${dir}/calls; }
wait_for() { :; }
df() { printf 'Avail\\n %sG\\n' ${freeGiB}; }
mkfs.btrfs() { :; }
incus() {
  case "$*" in
  version) echo "Server version: 7.6" ;;
  "profile device get default root pool") return 1 ;;
  "storage list -f csv -c n") cut -d, -f1 ${dir}/pools ;;
  "storage list -f csv -c nD") cat ${dir}/pools ;;
  "storage create "*) echo "incus $*" >>${dir}/calls; echo "$3,$4" >>${dir}/pools ;;
  "storage show "*) grep -q "^$3," ${dir}/pools ;;
  *) return 1 ;;
  esac
}
ensure_incus
echo "changes=$changes"`);
}
const calls = () => {
  try {
    return readFileSync(join(dir, "calls"), "utf8");
  } catch {
    return "";
  }
};

test("a container host with no pool gets a btrfs pool on a loop file, sized for the husk disk, and a second run changes nothing (D5)", () => {
  const r = containerPool("");
  expect(r.code).toBe(0);
  // 120 GiB for husks, 20 GiB for hd-host, 10 GiB for images.
  expect(calls()).toBe("incus storage create hd btrfs size=150GiB\n");
  expect(r.out).toContain("storage pool hd (btrfs, 150 GiB on a loop file)");
  expect(r.out).toContain("Storage pool: hd\n");
  expect(stateText()).toContain("pool hd\n");
  expect(stateText()).toContain("set POOL=hd\n");

  rmSync(join(dir, "calls"));
  const again = containerPool("hd,btrfs\n", 500, stateText());
  expect(again.code).toBe(0);
  expect(again.out).toContain("changes=0");
  expect(calls()).toBe("");
});

test("a container host stops when the disk has no room for the btrfs pool, or when the pool uses dir", () => {
  const small = containerPool("", 100);
  expect(small.code).toBe(1);
  expect(small.out).toContain(
    "the btrfs pool for the container husks needs 150 GiB",
  );
  expect(calls()).toBe("");

  const dirPool = containerPool("default,dir\n");
  expect(dirPool.code).toBe(1);
  expect(dirPool.out).toContain("uses the dir driver");
  expect(stateText()).not.toContain("set POOL=");
});

test("uninstall removes the btrfs pool that it made", () => {
  writeFileSync(join(dir, "setup-state"), "set ROLE=host\npool hd\n");
  const r = bash(`. ${hdSetup}
state_dir=${dir}/sd state=${dir}/setup-state assume_yes=1 purge=1
backups=${dir}/backups key_keep=${dir}/key
id() { echo 0; }
take_lock() { :; }
check_no_open_upgrade() { :; }
systemctl() { :; }
incus() {
  case "$*" in
  "storage show hd") ;;
  "storage delete hd") echo "incus $*" >>${dir}/calls ;;
  *) return 1 ;;
  esac
}
cmd_uninstall`);
  expect(r.code).toBe(0);
  expect(r.out).toContain("  - storage pool hd");
  expect(calls()).toBe("incus storage delete hd\n");
});

test("ensure_projects on a container host forbids privileged containers and nesting in the project husks again, and a VM host keeps its settings", () => {
  const container = projects("husk_kind=container; ensure_projects");
  expect(container.code).toBe(0);
  const husks = project("husks");
  expect(husks).toContain("restricted.containers.privilege=unprivileged\n");
  expect(husks).toContain("restricted.containers.nesting=block\n");
  expect(project("hd")).not.toContain("restricted.containers");

  rmSync(join(dir, "projects"), { recursive: true });
  const vm = projects("ensure_projects");
  expect(vm.code).toBe(0);
  expect(project("husks")).not.toContain("restricted.containers");
});

test("ensure_host_agent writes HD_INSTANCE_KIND=container before its one restart, and a second run changes nothing (D1)", () => {
  const first = hostAgent(true, "", ENV, "", "husk_kind=container");
  expect(first.code).toBe(0);
  expect(first.out).toContain("hd-host: HD_INSTANCE_KIND=container\n");
  const env = readFileSync(join(dir, "host-agent.env"), "utf8");
  expect(env).toStartWith(`${ENV}HD_INSTANCE_KIND=container\n`);
  expect(restarts()).toBe("restart HD_BACKUP_LIMIT_MIB=100\n");
  expect(readFileSync(join(dir, "base-restarts"), "utf8")).toBe(
    "HD_BASE_VM=husk-base\n",
  );

  rmSync(join(dir, "restarts"));
  // The kind from the install state, as update and auto-update run it.
  writeFileSync(join(dir, "setup-state"), "set HUSK_KIND=container\n");
  const again = hostAgent(true, "", env);
  expect(again.code).toBe(0);
  expect(again.out).not.toContain("HD_INSTANCE_KIND");
  expect(restarts()).toBe("");

  // Back to vm: the line changes.
  writeFileSync(join(dir, "setup-state"), "");
  const vm = hostAgent(true, "", env, "", "husk_kind=vm");
  expect(vm.code).toBe(0);
  expect(readFileSync(join(dir, "host-agent.env"), "utf8")).toStartWith(
    `${ENV}HD_INSTANCE_KIND=vm\n`,
  );
  expect(restarts()).toBe("restart HD_BACKUP_LIMIT_MIB=100\n");
});

test("a VM host from before the kind setting gets no HD_INSTANCE_KIND line and no restart", () => {
  const r = hostAgent(true, "", ENV);
  expect(r.code).toBe(0);
  expect(r.out).not.toContain("HD_INSTANCE_KIND");
  expect(readFileSync(join(dir, "host-agent.env"), "utf8")).not.toContain(
    "HD_INSTANCE_KIND",
  );
  expect(restarts()).toBe("");
});

test("ensure_template builds husk-base as a container without the KVM check, and builds it again only when the kind changes (D9)", () => {
  oldInstall();
  // A VM husk-base from before the kind setting, on a machine without QEMU.
  writeFileSync(join(dir, "husk-base"), "");
  const noQemu = `incus_real=$(declare -f incus)
eval "\${incus_real/'"qemu"'/'""'}"`;
  const tpl = (kind: string) => `portal_domain=local
save_setting TEMPLATE_PORTAL_SUFFIX .local
${noQemu}
husk_kind=${kind}
ensure_template
echo "changes=$changes"`;
  const same = hostSteps(tpl("vm"));
  expect(same.code).toBe(0);
  expect(same.out).toContain("husk-base exists.");

  const container = hostSteps(tpl("container"));
  expect(container.code).toBe(0);
  expect(container.out).toContain("built husk-base (container)");
  expect(log().match(/build husk-base/g)).toHaveLength(1);
  expect(recorded()).toContain("set TEMPLATE_KIND=container\n");

  clearLog();
  const again = hostSteps(tpl("container"));
  expect(again.out).toContain("husk-base exists.");
  expect(again.out).toContain("changes=0");
  expect(log()).not.toContain("build");

  // Back to vm on this machine: the KVM check stops it.
  const vm = hostSteps(tpl("vm"));
  expect(vm.code).toBe(1);
  expect(vm.out).toContain("this machine cannot run VMs");
});

test("a VM host that changes to containers gets the risk question, and --yes without the typed answer changes nothing", () => {
  const state = "set ROLE=host\nset HUSK_KIND=vm\n";
  const r = kindRun("cmd_add_host", "husk_kind=container assume_yes=1", {
    state,
    pools: "hd,btrfs\n",
  });
  expect(r.code).toBe(1);
  expect(r.out).toContain(risk);
  expect(r.out).toContain("Nothing was changed.");
  expect(r.out).not.toContain("reached");
  expect(stateText()).toBe(state);
});

test("the nested check of a container host lets --nested-husks 0 win over a saved count, and refuses a bad value", () => {
  const ok = kindRun("cmd_add_host", "husk_kind=container husk_nested=0", {
    state: "set HUSK_NESTED=2\n",
    tty: "containers\n",
  });
  expect(ok.code).toBe(0);
  const bad = kindRun("cmd_add_host", "husk_kind=container husk_nested=abc", {
    tty: "containers\n",
  });
  expect(bad.code).toBe(1);
  expect(bad.out).toContain("a container host cannot run nested husks");
  expect(bad.out).not.toContain("unbound variable");
});

test("--memory-overcommit is checked also with --husk-memory, before any change", () => {
  const r = kindRun(
    "cmd_add_host",
    "husk_kind=container overcommit=11 husk_memory=12GiB accept_container_risk=1",
  );
  expect(r.code).toBe(1);
  expect(r.out).toContain(
    "--memory-overcommit must be a whole number from 1 to 10",
  );
  expect(stateText()).toBe("");
});

test("status shows the husk kind, and vm when no kind is saved", () => {
  const status = (state: string) => {
    writeFileSync(join(dir, "setup-state"), state);
    return bash(`. ${hdSetup}
state=${dir}/setup-state
incus() { :; }
exists() { return 1; }
repo_settings() { :; }
gate_settings() { :; }
auto_status() { :; }
cmd_status`);
  };
  const container = status("set ROLE=host\nset HUSK_KIND=container\n");
  expect(container.code).toBe(0);
  expect(container.out).toContain("Husk kind: container\n");
  const vm = status("set ROLE=control\n");
  expect(vm.code).toBe(0);
  expect(vm.out).toContain("Husk kind: vm\n");
});

test("update sets the container restrictions of the project husks again on a container host, a second update changes nothing, and a VM host gets none", () => {
  // Stops each update at its first container, after the project steps.
  const update = `id() { echo 0; }; take_lock() { :; }; repo_settings() { :; }
ensure_base_vm() { :; }; step() { exit 0; }
commit='' branch=main`;
  const container = projects(`${update}
echo "set HUSK_KIND=container" >>"$state"
incus project set husks restricted.containers.nesting=allow
(cmd_update)
echo SECOND
(cmd_update)`);
  expect(container.code).toBe(0);
  const [first, second] = container.out.split("SECOND");
  expect(first).toContain(
    "project husks: restricted.containers.privilege=unprivileged",
  );
  expect(first).toContain("project husks: restricted.containers.nesting=block");
  expect(second).not.toContain("restricted.containers");
  const husks = project("husks");
  expect(husks).toContain("restricted.containers.privilege=unprivileged\n");
  expect(husks).toContain("restricted.containers.nesting=block\n");
  expect(husks).not.toContain("nesting=allow");

  rmSync(join(dir, "projects"), { recursive: true });
  const vm = projects(`${update}
cmd_update`);
  expect(vm.code).toBe(0);
  expect(project("husks")).not.toContain("restricted.containers");
});

// `status` on a machine with three storage pools (#864): one on a sparse
// file, one on a block device, and one on a directory. The stubs of stat and
// df give the file 450 GiB of size limit, 129 GiB in use, and `free` GiB
// free on its host file system.
function poolStatus(free: number, stubs = "") {
  mkdirSync(join(dir, "disks"));
  mkdirSync(join(dir, "pooldir"));
  writeFileSync(join(dir, "disks", "incus-pool.img"), "");
  writeFileSync(
    join(dir, "setup-state"),
    "set ROLE=control\npool incus-pool\n",
  );
  const G = 1073741824;
  return bash(`
. ${hdSetup}
state=${dir}/setup-state D=${dir}
incus() {
  case "$*" in
  "storage list -f csv -c n") printf '%s\\n' incus-pool block dirpool ;;
  "storage get incus-pool source") echo "$D/disks/incus-pool.img" ;;
  "storage get block source") echo /dev/sdb ;;
  "storage get dirpool source") echo "$D/pooldir" ;;
  "storage show incus-pool") ;;
  "list "*) ;;
  *) return 1 ;;
  esac
}
stat() {
  [[ $* == "-c %s %b %B -- $D/disks/incus-pool.img" ]] || return 1
  echo "$((450 * ${G})) $((129 * ${G} / 512)) 512"
}
df() {
  [[ $* == "--output=avail -B1 -- $D/disks" ]] || return 1
  printf '      Avail\\n%s\\n' "$((${free} * ${G}))"
}
repo_settings() { :; }; gate_settings() { :; }; auto_status() { :; }
${stubs}
cmd_status
`);
}

test("status shows each storage pool on a file and warns when the host has less free space than the pool can still grow", () => {
  const r = poolStatus(199);
  expect(r.code).toBe(0);
  expect(r.out).toContain(
    `pool incus-pool: file ${dir}/disks/incus-pool.img, size limit 450.0 GiB, used 129.0 GiB, host free 199.0 GiB\n`,
  );
  expect(r.out).toContain(
    `WARNING: pool incus-pool can still grow 321.0 GiB, but the host file system of ${dir}/disks has only 199.0 GiB free.`,
  );
  // A pool on a block device or a directory gets no line.
  expect(r.out).not.toContain("pool block");
  expect(r.out).not.toContain("pool dirpool");
  expect(r.out).not.toContain("no storage pool on a file");
});

test("status gives no warning when the host has the free space that the pool can still grow", () => {
  const r = poolStatus(321);
  expect(r.code).toBe(0);
  expect(r.out).toContain("used 129.0 GiB, host free 321.0 GiB\n");
  expect(r.out).not.toContain("WARNING");
});

test("status says so when no storage pool is on a file", () => {
  const r = bash(`
. ${hdSetup}
incus() { [[ $* == "storage list -f csv -c n" ]] && echo default; [[ $* == "storage get default source" ]] && echo /dev/sdb; return 0; }
host_free_status
`);
  expect(r.code).toBe(0);
  expect(r.out).toBe("no storage pool on a file\n");
});

test.each([
  ["the size of the file", "stat() { return 1; }"],
  ["the free space of its host file system", "df() { return 1; }"],
])("status says so when it cannot read %s, and goes on", (_, stubs) => {
  const r = poolStatus(199, stubs);
  expect(r.code).toBe(0);
  expect(r.out).toContain(
    `pool incus-pool: file ${dir}/disks/incus-pool.img. Cannot read its size or the free space of its host file system.\n`,
  );
  expect(r.out).not.toContain("WARNING");
  expect(r.out).not.toContain("no storage pool on a file");
  // The status goes on after the line.
  expect(r.out).toContain("== Instances");
});

test.each(["cmd_install", "cmd_add_host"])(
  "%s writes the needrestart config right after ensure_incus (#797)",
  (cmd) => {
    const r = bash(`
. ${hdSetup}
${noNeedrestart()}
id() { echo 0; }
for f in check_no_open_upgrade backup_limit_ok plan_limits preflight take_lock common_settings save_limits \\
  ask save_setting portal_settings check_portal_copy install publish_release summary \\
  ensure_networks ensure_ufw ensure_projects ensure_docker_forward ensure_containers ensure_control \\
  ensure_host_agent ensure_host_services ensure_portals_host ensure_template; do
  eval "$f() { :; }"
done
ensure_incus() { echo ensure_incus; }
ensure_needrestart() { echo ensure_needrestart; }
ensure_networks() { echo ensure_networks; exit 0; }
net=10.77 HD_HOST_TOKEN=x control_address=192.168.1.30 ca_file='' remote_hosts=0 web_host=hd-x.local
state_dir=${dir} state=${dir}/setup-state
echo x >${dir}/caddy-root.crt
${cmd}`);
    expect(r.out).toBe("ensure_incus\nensure_needrestart\nensure_networks\n");
    expect(r.code).toBe(0);
  },
);
