import { afterAll, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickHost } from "../../server/src/scheduler.ts";
import {
  IncusLostError,
  isIncusLost,
  JobFailure,
  STDERR_TAIL_BYTES,
  spawnProcess,
  Tail,
} from "./driver.ts";
import {
  BOOT_TIMEOUT_MS,
  CONSOLE_LINE_MAX,
  CONSOLE_TAIL_LINES,
  consoleTail,
  IncusDriver,
  POOL_ERROR_LOG_INTERVAL_MS,
  POOL_MARGIN_GIB,
  RETRY_BOOT_TIMEOUT_MS,
  reclaimWaitMs,
  vmName,
} from "./incus.ts";

// IncusDriver against a stub `incus` that logs its arguments and answers
// `incus query` with fixed JSON. The real Incus test is incus.test.ts.

const dir = mkdtempSync(join(tmpdir(), "incus-stub-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const log = join(dir, "log");
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

function stub(
  diskLimit: number,
  cpu: { limit: number; usage: number } = { limit: 12, usage: 3 },
  diskUsage = 11 * GiB + 1,
): string {
  const path = join(
    dir,
    `incus-${diskLimit}-${cpu.limit}-${cpu.usage}-${diskUsage}`,
  );
  const state = {
    resources: {
      cpu,
      memory: { limit: 24 * GiB, usage: 2 * GiB + 512 * MiB },
      disk: { limit: diskLimit, usage: diskUsage },
    },
  };
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/instances/tpl-project-1"*) echo '{"name":"tpl-project-1","config":{}}' ;;
  *"/storage-pools/pool-a/resources"*) echo '{"space":{"total":${150 * GiB},"used":${20 * GiB + 5}}}' ;;
  *"/profiles/default"*) echo '{"devices":{"eth0":{"type":"nic"},"root":{"type":"disk","path":"/","pool":"pool-a"}}}' ;;
  *"/projects/p/state"*) echo '${JSON.stringify(state)}' ;;
  *"/1.0/resources"*) echo '{"cpu":{"total":16},"memory":{"total":${64 * GiB}}}' ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

test("capacity is the project's limits less its usage, and the free disk less the build reserve", async () => {
  const driver = new IncusDriver({ project: "p", incus: stub(40 * GiB) });
  expect(await driver.capacity()).toEqual({
    cpus: { total: 12, free: 9 },
    memoryMiB: { total: 24 * 1024, free: 24 * 1024 - 2560 },
    // 11 GiB and one byte used rounds up to 12, and the 12 GiB build
    // reserve stays out of the free disk (#768).
    diskGiB: { total: 40, free: 28 - 12 },
    gpus: [],
  });
});

test("without a project disk limit, disk is the root pool's real size and free space less the build reserve", async () => {
  const driver = new IncusDriver({ project: "p", incus: stub(-1) });
  expect((await driver.capacity()).diskGiB).toEqual({
    total: 150,
    free: 129 - 12,
  });
});

test("buildReserveGiB sets the build reserve, and 0 keeps none (#768)", async () => {
  const limit = (buildReserveGiB: number) =>
    new IncusDriver({ project: "p", incus: stub(40 * GiB), buildReserveGiB })
      .capacity()
      .then((c) => c.diskGiB);
  expect(await limit(0)).toEqual({ total: 40, free: 28 });
  expect(await limit(20)).toEqual({ total: 40, free: 8 });
  const pool = new IncusDriver({
    project: "p",
    incus: stub(-1),
    buildReserveGiB: 20,
  });
  expect((await pool.capacity()).diskGiB).toEqual({ total: 150, free: 109 });
});

test("with less free disk than the build reserve, the free disk is 0 (#768)", async () => {
  // 35 GiB of 40 GiB used: 5 GiB is free, less than the 12 GiB reserve.
  const driver = new IncusDriver({
    project: "p",
    incus: stub(40 * GiB, undefined, 35 * GiB),
  });
  expect((await driver.capacity()).diskGiB).toEqual({ total: 40, free: 0 });
  // Also with the disk over the limit.
  const over = new IncusDriver({
    project: "p",
    incus: stub(40 * GiB, undefined, 45 * GiB),
  });
  expect((await over.capacity()).diskGiB).toEqual({ total: 40, free: 0 });
});

test("the scheduler places no husk that would leave less than the build reserve, so eviction runs (#768)", async () => {
  // 40 GiB limit, 8 GiB used: 32 GiB is free, and a 20 GiB husk leaves
  // the 12 GiB reserve, so it is placed.
  const husk = { cpus: 1, memoryMiB: 1024, diskGiB: 20 };
  const place = async (usage: number) => {
    const driver = new IncusDriver({
      project: "p",
      incus: stub(40 * GiB, undefined, usage),
    });
    const capacity = await driver.capacity();
    return pickHost([{ hostId: "chocolate", capacity }], {
      size: husk,
      gpus: 0,
    });
  };
  expect(await place(8 * GiB)).toBe("chocolate");
  // 21 GiB free fits the husk, but leaves only 1 GiB of the 12 GiB reserve.
  // No host fits, so the control plane fails with no-capacity and evicts.
  expect(await place(19 * GiB)).toBeUndefined();
});

/**
 * A stub with a 100 GiB project disk limit and 10 GiB used, whose root pool
 * has `poolFreeGiB` of real free space, or whose pool read fails (#779).
 */
function poolStub(
  poolFreeGiB: number | "fail" | "empty",
  diskLimit = 100 * GiB,
): string {
  const path = join(dir, `incus-pool-${poolFreeGiB}-${diskLimit}`);
  const state = {
    resources: {
      cpu: { limit: 12, usage: 3 },
      memory: { limit: 24 * GiB, usage: 2 * GiB },
      disk: { limit: diskLimit, usage: 10 * GiB },
    },
  };
  const pool =
    poolFreeGiB === "fail"
      ? "echo 'Error: storage pool not found' >&2; exit 1"
      : poolFreeGiB === "empty"
        ? `echo '{"space":{}}'`
        : `echo '{"space":{"total":${500 * GiB},"used":${(500 - poolFreeGiB) * GiB}}}'`;
  writeFileSync(
    path,
    `#!/bin/sh
case "$*" in
  *"/storage-pools/pool-a/resources"*) ${pool} ;;
  *"/profiles/default"*) echo '{"devices":{"root":{"type":"disk","path":"/","pool":"pool-a"}}}' ;;
  *"/projects/p/state"*) echo '${JSON.stringify(state)}' ;;
  *"/1.0/resources"*) echo '{"cpu":{"total":16},"memory":{"total":${64 * GiB}}}' ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

test("with a disk limit, the free disk is never more than the pool's real free space less the 20 GiB margin, then the reserve (#779)", async () => {
  // limit - usage is 90 GiB, but the thin pool has only 50 GiB free:
  // 50 - 20 margin = 30, less the 12 GiB reserve = 18.
  const driver = new IncusDriver({ project: "p", incus: poolStub(50) });
  expect((await driver.capacity()).diskGiB).toEqual({
    total: 100,
    free: 50 - POOL_MARGIN_GIB - 12,
  });
  expect(POOL_MARGIN_GIB).toBe(20);
  // A pool with less free space than the margin gives 0, not less.
  const full = new IncusDriver({ project: "p", incus: poolStub(15) });
  expect((await full.capacity()).diskGiB).toEqual({ total: 100, free: 0 });
});

test("with a disk limit and a pool with more real free space, the free disk is the limit less its usage, then the reserve (#779)", async () => {
  // The pool has 200 GiB free: 200 - 20 = 180 is more than 90.
  const driver = new IncusDriver({ project: "p", incus: poolStub(200) });
  expect((await driver.capacity()).diskGiB).toEqual({
    total: 100,
    free: 90 - 12,
  });
  // At the edge: 110 - 20 = 90, the same as limit - usage.
  const edge = new IncusDriver({ project: "p", incus: poolStub(110) });
  expect((await edge.capacity()).diskGiB).toEqual({ total: 100, free: 78 });
});

test("with a disk limit and a pool read that fails, the free disk is the limit less its usage, and the error is logged once for each period (#779)", async () => {
  const lines: string[] = [];
  const driver = new IncusDriver({
    project: "p",
    incus: poolStub("fail"),
    log: (line) => lines.push(line),
  });
  expect((await driver.capacity()).diskGiB).toEqual({
    total: 100,
    free: 90 - 12,
  });
  expect(await driver.capacity()).toMatchObject({
    diskGiB: { total: 100, free: 78 },
  });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("cannot read the pool space");
  expect(lines[0]).toContain("storage pool not found");
});

test("a failed pool read is logged again exactly one period after the last log (#779)", async () => {
  const lines: string[] = [];
  const driver = new IncusDriver({
    project: "p",
    incus: poolStub("fail"),
    log: (line) => lines.push(line),
  });
  const now = spyOn(Date, "now").mockReturnValue(1_000_000);
  try {
    await driver.capacity();
    now.mockReturnValue(1_000_000 + POOL_ERROR_LOG_INTERVAL_MS - 1);
    await driver.capacity();
    expect(lines).toHaveLength(1);
    now.mockReturnValue(1_000_000 + POOL_ERROR_LOG_INTERVAL_MS);
    await driver.capacity();
    expect(lines).toHaveLength(2);
  } finally {
    now.mockRestore();
  }
});

test("with a disk limit and a pool space that is not a number, the free disk is the limit less its usage, and the error is logged (#779)", async () => {
  const lines: string[] = [];
  const driver = new IncusDriver({
    project: "p",
    incus: poolStub("empty"),
    log: (line) => lines.push(line),
  });
  expect((await driver.capacity()).diskGiB).toEqual({ total: 100, free: 78 });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("cannot read the pool space");
  expect(lines[0]).toContain("not a number");
});

test("without a disk limit, a pool space that is not a number fails the capacity read, and sends no NaN (#779)", async () => {
  const driver = new IncusDriver({
    project: "p",
    incus: poolStub("empty", -1),
  });
  await expect(driver.capacity()).rejects.toThrow(
    "the pool space is not a number",
  );
  // The same stub with a number gives the pool's size and free space.
  const ok = new IncusDriver({ project: "p", incus: poolStub(50, -1) });
  expect((await ok.capacity()).diskGiB).toEqual({ total: 500, free: 50 - 12 });
});

test("without a project CPU limit, CPU never blocks a placement (#565)", async () => {
  // Usage 20 is over the host's 16 cores, but stopped and paused husks count.
  const driver = new IncusDriver({
    project: "p",
    incus: stub(40 * GiB, { limit: -1, usage: 20 }),
  });
  expect((await driver.capacity()).cpus).toEqual({ total: 16, free: 16 });
});

test("a template name that is not an Incus instance name never reaches incus", async () => {
  const driver = new IncusDriver({ project: "p", incus: stub(-1) });
  writeFileSync(log, "");
  const size = { cpus: 1, memoryMiB: 1024, diskGiB: 10 };
  for (const template of ["--help", "remote:name", "-x", "a b", "tpl-"]) {
    const error = await driver.spawn("husk-1", template, size).catch((e) => e);
    expect(error).toBeInstanceOf(JobFailure);
    expect(error.message).toContain("not a valid Incus instance name");
  }
  expect(readFileSync(log, "utf8")).toBe("");

  // A valid name goes after `--`, so incus reads it as a name only.
  await driver.spawn("husk-1", "tpl-project-1", size);
  const copy = readFileSync(log, "utf8")
    .split("\n")
    .find((l) => l.includes(" copy "));
  expect(copy?.endsWith(`-- tpl-project-1 ${vmName("husk-1")}`)).toBe(true);
});

test("VM names for husk IDs are valid Incus instance names", () => {
  for (const id of [
    "husk-1",
    "--help",
    "remote:name",
    "Ünïcode/ID",
    "x".repeat(128),
    "-",
  ]) {
    expect(vmName(id)).toMatch(/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/);
  }
});

test("an exec whose process never reads a large stdin times out, and the next exec runs", async () => {
  // A stub incus whose exec of `hang` never reads stdin, as a husk process
  // that stops `cat` with SIGSTOP. Other commands log their arguments.
  const path = join(dir, "incus-hang");
  writeFileSync(
    path,
    `#!/bin/sh
case "$*" in
  *" hang"*) exec sleep 60 ;;
esac
printf '%s\\n' "$*" >> '${log}'
`,
  );
  chmodSync(path, 0o755);
  const driver = new IncusDriver({ project: "p", incus: path });
  writeFileSync(log, "");
  const started = Date.now();
  const error = await driver
    .exec("husk-1", ["hang"], {
      user: "husk",
      // About as large as the biggest env file: 100 values of 64 KiB, escaped.
      stdin: "x".repeat(13 * 1024 * 1024),
      timeoutMs: 500,
    })
    .catch((e) => e);
  expect(error).toBeInstanceOf(JobFailure);
  expect(error.code).toBe("timeout");
  expect(Date.now() - started).toBeLessThan(5000);
  // The driver is not stuck: the next command, such as the remove, runs.
  const remove = await driver.exec("husk-1", ["rm", "-f", "--", "/x"], {
    user: "root",
    timeoutMs: 500,
  });
  expect(remove.exitCode).toBe(0);
  expect(readFileSync(log, "utf8")).toContain("-- rm -f -- /x");
}, 15_000);

/**
 * A stub incus with a base VM `base` and the given template instances.
 * Other instance queries fail as not found, as incus does.
 */
function templateStub(
  name: string,
  instances: { name: string; type?: string; config: Record<string, string> }[],
): string {
  const path = join(dir, `incus-${name}`);
  const cases = instances
    .map(
      (i) => `  *"/1.0/instances/${i.name}?"*) echo '${JSON.stringify(i)}' ;;`,
    )
    .join("\n");
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
${cases}
  *"/1.0/instances?recursion=1"*) echo '${JSON.stringify(instances)}' ;;
  "query -- /1.0/instances/"*) echo 'Error: Instance not found' >&2; exit 1 ;;
  *" -- systemctl is-system-running --wait") echo running ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

const size = { cpus: 1, memoryMiB: 1024, diskGiB: 10 };
const base = { name: "base", config: { "volatile.uuid": "uuid-new" } };

test("a spawn from a stale template fails with no-template, says why, and deletes it", async () => {
  const incus = templateStub("stale", [
    base,
    { name: "tpl-old", config: { "user.hd.base-uuid": "uuid-old" } },
    { name: "tpl-new", config: { "user.hd.base-uuid": "uuid-new" } },
  ]);
  const driver = new IncusDriver({ project: "p", incus, base: "base" });
  writeFileSync(log, "");
  const error = await driver.spawn("husk-1", "tpl-old", size).catch((e) => e);
  expect(error).toBeInstanceOf(JobFailure);
  expect(error.code).toBe("no-template");
  expect(error.message).toContain("or its save did not end");
  const lines = readFileSync(log, "utf8").split("\n");
  expect(lines.some((l) => l.includes(" copy "))).toBe(false);
  expect(lines).toContain("--project p delete -f -- tpl-old");

  // A template of the current base VM is copied.
  writeFileSync(log, "");
  await driver.spawn("husk-1", "tpl-new", size);
  expect(readFileSync(log, "utf8")).toContain(`-- tpl-new ${vmName("husk-1")}`);
});

test("a spawn from a template that does not exist fails with no-template", async () => {
  const incus = templateStub("missing", [base]);
  const driver = new IncusDriver({ project: "p", incus, base: "base" });
  writeFileSync(log, "");
  const error = await driver.spawn("husk-1", "tpl-gone", size).catch((e) => e);
  expect(error).toBeInstanceOf(JobFailure);
  expect(error.code).toBe("no-template");
  expect(readFileSync(log, "utf8")).not.toContain(" copy ");
});

test("a saved template gets 256 MiB, 1 CPU, its project, and the base VM's UUID", async () => {
  const incus = templateStub("save", [
    base,
    { name: "tpl-a", config: { "user.hd.template-project": "project-1" } },
    { name: "tpl-b", config: { "user.hd.template-project": "project-2" } },
    {
      name: "husk-x",
      config: {
        "user.hd.template-project": "project-1",
        "user.hd.husk-id": "x",
      },
    },
  ]);
  const driver = new IncusDriver({ project: "p", incus, base: "base" });
  writeFileSync(log, "");
  expect(await driver.startBuild("build:1", size)).toBe("uuid-new");
  await driver.saveTemplate("build:1", "tpl-c", {
    projectId: "project-1",
    baseUuid: "uuid-new",
  });
  const name = vmName("build:1");
  const lines = readFileSync(log, "utf8").split("\n");
  expect(lines.find((l) => l.includes(" copy "))).toEndWith(`-- base ${name}`);
  expect(lines).toContain(`--project p move -- ${name} tpl-c`);
  expect(lines).toContain(
    `--project p config set -- ${name} limits.cpu=1 limits.memory=256MiB user.hd.template-project=project-1 user.hd.base-uuid=uuid-new`,
  );
  // A husk copied from a template is not a template.
  expect(await driver.listTemplates()).toEqual([
    { name: "tpl-a", projectId: "project-1" },
    { name: "tpl-b", projectId: "project-2" },
  ]);
});

test("a template delete waits for a copy that runs", async () => {
  const incus = templateStub("wait", [
    base,
    { name: "tpl-a", config: { "user.hd.base-uuid": "uuid-new" } },
  ]);
  const driver = new IncusDriver({ project: "p", incus, base: "base" });
  writeFileSync(log, "");
  const spawned = driver.spawn("husk-1", "tpl-a", size);
  const deleted = driver.deleteTemplate("tpl-a");
  // A spawn that starts during the delete does not copy it.
  const late = await driver.spawn("husk-2", "tpl-a", size).catch((e) => e);
  expect(late.code).toBe("no-template");
  await Promise.all([spawned, deleted]);
  const lines = readFileSync(log, "utf8").split("\n");
  const copy = lines.findIndex((l) => l.includes(" copy "));
  const del = lines.indexOf("--project p delete -f -- tpl-a");
  expect(copy).toBeGreaterThanOrEqual(0);
  expect(del).toBeGreaterThan(copy);
  expect(lines.filter((l) => l.includes(" copy ")).length).toBe(1);
});

test("removeBuilds deletes only the VMs with a build ID", async () => {
  const incus = templateStub("builds", [
    base,
    { name: "husk-build-1", config: { "user.hd.build-id": "build-1" } },
    { name: "husk-a", config: { "user.hd.husk-id": "a" } },
    { name: "tpl-a", config: { "user.hd.template-project": "project-1" } },
  ]);
  const driver = new IncusDriver({ project: "p", incus, base: "base" });
  writeFileSync(log, "");
  await driver.removeBuilds();
  const deletes = readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.includes(" delete "));
  expect(deletes).toEqual(["--project p delete -f -- husk-build-1"]);
});

test("a save whose config step fails leaves the build ID, so the VM is no current template", async () => {
  const name = vmName("build:1");
  // incus fails `config set`; the VM keeps its build ID under its own name.
  const path = join(dir, "incus-save-fails");
  const vm = { name, config: { "user.hd.build-id": "build:1" } };
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *" config set "*) echo 'Error: config failed' >&2; exit 1 ;;
  *"/1.0/instances/base?"*) echo '${JSON.stringify(base)}' ;;
  *"/1.0/instances/${name}?"*) echo '${JSON.stringify(vm)}' ;;
  *"/1.0/instances?recursion=1"*) echo '${JSON.stringify([base, vm])}' ;;
  "query -- /1.0/instances/"*) echo 'Error: Instance not found' >&2; exit 1 ;;
esac
`,
  );
  chmodSync(path, 0o755);
  const driver = new IncusDriver({ project: "p", incus: path, base: "base" });
  writeFileSync(log, "");
  const error = await driver
    .saveTemplate("build:1", "tpl-c", {
      projectId: "project-1",
      baseUuid: "uuid-new",
    })
    .catch((e) => e);
  expect(error.message).toContain("config failed");
  const lines = readFileSync(log, "utf8").split("\n");
  // The VM was not renamed and keeps its build ID.
  expect(lines.some((l) => l.includes(" move "))).toBe(false);
  expect(lines.some((l) => l.includes(" unset "))).toBe(false);
  // A VM that still has a build ID is never a current template, and the
  // next build deletes it.
  expect(await driver.templateState(name)).toBe("stale");
  expect(await driver.templateState("tpl-c")).toBe("missing");
  writeFileSync(log, "");
  await driver.removeBuilds();
  expect(readFileSync(log, "utf8")).toContain(`delete -f -- ${name}`);
});

test("a save whose move or last unset fails leaves a VM with the build ID, which is stale", async () => {
  const name = vmName("build:1");
  for (const [step, failed] of [
    // The move fails: the VM keeps its build name and its build ID.
    [" move ", name],
    // The unset fails: the VM has the template name and still the build ID.
    [" config unset ", "tpl-c"],
  ] as const) {
    const path = join(dir, "incus-save-step-fails");
    const vm = { name: failed, config: { "user.hd.build-id": "build:1" } };
    writeFileSync(
      path,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"${step}"*) echo 'Error: step failed' >&2; exit 1 ;;
  *"/1.0/instances/base?"*) echo '${JSON.stringify(base)}' ;;
  *"/1.0/instances/${failed}?"*) echo '${JSON.stringify(vm)}' ;;
  *"/1.0/instances?recursion=1"*) echo '${JSON.stringify([base, vm])}' ;;
  "query -- /1.0/instances/"*) echo 'Error: Instance not found' >&2; exit 1 ;;
esac
`,
    );
    chmodSync(path, 0o755);
    const driver = new IncusDriver({ project: "p", incus: path, base: "base" });
    writeFileSync(log, "");
    const error = await driver
      .saveTemplate("build:1", "tpl-c", {
        projectId: "project-1",
        baseUuid: "uuid-new",
      })
      .catch((e) => e);
    expect(error.message).toContain("step failed");
    expect(await driver.templateState(failed)).toBe("stale");
    expect(await driver.listTemplates()).toEqual([]);
    writeFileSync(log, "");
    await driver.removeBuilds();
    expect(readFileSync(log, "utf8")).toContain(`delete -f -- ${failed}`);
  }
});

test("a save sets the template keys before the move and drops the build ID last", async () => {
  const incus = templateStub("order", [base]);
  const driver = new IncusDriver({ project: "p", incus, base: "base" });
  writeFileSync(log, "");
  await driver.saveTemplate("build:1", "tpl-c", {
    projectId: "project-1",
    baseUuid: "uuid-new",
  });
  const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  expect(lines.map((l) => l.split(" ").slice(2, 4).join(" "))).toEqual([
    "stop --timeout",
    "config set",
    "move --",
    "config unset",
  ]);
  // A guest that shuts down in time gets a graceful stop only.
  expect(lines[0]).toBe(
    `--project p stop --timeout 60 -- ${vmName("build:1")}`,
  );
});

// A VM that is still stopping gets the forced stop too.
for (const status of ["Running", "Stopping", "Stopped"]) {
  const forced = status !== "Stopped";
  test(`a save whose graceful stop fails and whose VM is then ${status} ${forced ? "syncs the guest, forces the stop" : "does not force the stop"}, logs it, and saves`, async () => {
    const name = vmName("build:1");
    const path = join(dir, `incus-stop-fails-${status}`);
    const vm = { name, status, config: { "user.hd.build-id": "build:1" } };
    // As Incus does, a forced stop of a stopped VM fails.
    writeFileSync(
      path,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *" stop --timeout "*) echo 'Error: Failed shutting down instance, status is "Running": context deadline exceeded' >&2; exit 1 ;;
  *" stop --force "*) if [ '${status}' = Stopped ]; then echo 'Error: The instance is already stopped' >&2; exit 1; fi ;;
  *"/1.0/instances/${name}?"*) echo '${JSON.stringify(vm)}' ;;
esac
`,
    );
    chmodSync(path, 0o755);
    const logged: string[] = [];
    const driver = new IncusDriver({
      project: "p",
      incus: path,
      base: "base",
      log: (message) => logged.push(message),
    });
    writeFileSync(log, "");
    await driver.saveTemplate("build:1", "tpl-c", {
      projectId: "project-1",
      baseUuid: "uuid-new",
    });
    const lines = readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l && !l.startsWith("query "));
    const stop = [`--project p stop --timeout 60 -- ${name}`];
    if (forced) {
      stop.push(
        `--project p exec -T -- ${name} -- sync`,
        `--project p stop --force -- ${name}`,
      );
    }
    expect(lines.slice(0, stop.length)).toEqual(stop);
    expect(
      lines.slice(stop.length).map((l) => l.split(" ").slice(2, 4).join(" ")),
    ).toEqual(["config set", "move --", "config unset"]);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`the graceful stop of build VM ${name} failed`);
    expect(logged[0]).toContain(
      forced ? "forces the stop" : "but the VM is stopped",
    );
    expect(logged[0]).toContain("context deadline exceeded");
  });
}

test("a save whose VM stops during the sync before the forced stop logs it and saves", async () => {
  const name = vmName("build:1");
  const path = join(dir, "incus-stops-during-sync");
  const status = join(dir, "status");
  writeFileSync(status, "Running");
  // The VM runs at the first status read. It stops before the forced stop,
  // which Incus then refuses.
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *" stop --timeout "*) echo 'Error: context deadline exceeded' >&2; exit 1 ;;
  *" stop --force "*) echo Stopped > '${status}'; echo 'Error: The instance is already stopped' >&2; exit 1 ;;
  *"/1.0/instances/${name}?"*) echo "{\\"name\\":\\"${name}\\",\\"status\\":\\"$(cat '${status}')\\",\\"config\\":{}}" ;;
esac
`,
  );
  chmodSync(path, 0o755);
  const logged: string[] = [];
  const driver = new IncusDriver({
    project: "p",
    incus: path,
    base: "base",
    log: (message) => logged.push(message),
  });
  writeFileSync(log, "");
  await driver.saveTemplate("build:1", "tpl-c", {
    projectId: "project-1",
    baseUuid: "uuid-new",
  });
  const lines = readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l && !l.startsWith("query "));
  expect(lines.map((l) => l.split(" ").slice(2, 4).join(" "))).toEqual([
    "stop --timeout",
    "exec -T",
    "stop --force",
    "config set",
    "move --",
    "config unset",
  ]);
  expect(logged).toHaveLength(2);
  expect(logged[0]).toContain("forces the stop");
  expect(logged[1]).toContain(
    `the forced stop of build VM ${name} failed, but the VM is stopped`,
  );
  expect(logged[1]).toContain("already stopped");
});

test("a save whose forced stop also fails fails, and the VM keeps its build ID", async () => {
  const path = join(dir, "incus-stop-fails");
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *" stop "*) echo 'Error: stop failed' >&2; exit 1 ;;
  *"/1.0/instances/"*) echo '{"name":"x","status":"Running","config":{}}' ;;
esac
`,
  );
  chmodSync(path, 0o755);
  const driver = new IncusDriver({
    project: "p",
    incus: path,
    base: "base",
    log: () => {},
  });
  writeFileSync(log, "");
  const error = await driver
    .saveTemplate("build:1", "tpl-c", {
      projectId: "project-1",
      baseUuid: "uuid-new",
    })
    .catch((e) => e);
  expect(error.message).toContain("incus stop failed: Error: stop failed");
  const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  expect(lines.some((l) => l.includes(" --force "))).toBe(true);
  expect(lines.some((l) => l.includes(" config "))).toBe(false);
  expect(lines.some((l) => l.includes(" move "))).toBe(false);
});

test("a wake becomes no-capacity only when Incus refuses the size for the project quota", async () => {
  const name = vmName("husk-1");
  const errors: [string, string | undefined][] = [
    [
      'Failed checking if instance update allowed: Reached maximum aggregate value "24GiB" for "limits.memory" in project "p"',
      "no-capacity",
    ],
    [
      'Failed checking if instance update allowed: Failed getting usage of project entities: Failed parsing "limits.memory" for instance "x" in project "p"',
      undefined,
    ],
  ];
  for (const [message, code] of errors) {
    const path = join(dir, "incus-wake");
    writeFileSync(
      path,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/1.0/instances/${name}"*) echo '{"name":"${name}","status":"Stopped","config":{"user.hd.size":"{\\"cpu\\":\\"2\\",\\"memory\\":\\"2048MiB\\"}"}}' ;;
  *"config set"*) echo 'Error: ${message}' >&2; exit 1 ;;
esac
`,
    );
    chmodSync(path, 0o755);
    writeFileSync(log, "");
    const driver = new IncusDriver({ project: "p", incus: path });
    const error = await driver.wake("husk-1").catch((e) => e);
    expect(error.message).toContain(message);
    if (code) {
      expect(error).toBeInstanceOf(JobFailure);
      expect(error.code).toBe(code);
    } else {
      expect(error).not.toBeInstanceOf(JobFailure);
    }
    // The VM was not started, and the saved size stays.
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain(
      `config set -- ${name} limits.cpu=2 limits.memory=2048MiB`,
    );
    expect(calls.includes(" start ")).toBe(false);
    expect(calls.includes("config unset")).toBe(false);
  }
});

for (const status of ["Running", "Frozen", "Stopped"] as const) {
  test(`a wake of a VM that is ${status} ${status === "Running" ? "does not run incus start, which fails on a running VM," : "runs incus start"} and waits for the guest (#1029)`, async () => {
    const name = vmName("husk-1");
    const path = join(dir, `incus-wake-${status}`);
    writeFileSync(
      path,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/1.0/instances/${name}"*) echo '{"name":"${name}","status":"${status}","config":{}}' ;;
  *" start "*) if [ ${status} = Running ]; then echo 'Error: The instance is already running' >&2; exit 1; fi ;;
esac
`,
    );
    chmodSync(path, 0o755);
    writeFileSync(log, "");
    const driver = new IncusDriver({ project: "p", incus: path });
    await driver.wake("husk-1");
    const calls = readFileSync(log, "utf8");
    expect(calls.includes(` start -- ${name}`)).toBe(status !== "Running");
    expect(calls).toContain(` -- ${name} -- true`);
  });
}

test("list gives only the VMs whose name is the VM name of their husk ID, never a template or the base VM (#1029)", async () => {
  const husk = vmName("husk-1");
  const instances = [
    { name: husk, status: "Running", config: { "user.hd.husk-id": "husk-1" } },
    {
      name: "tpl-project-1",
      status: "Stopped",
      config: { "user.hd.husk-id": "husk-2" },
    },
    {
      name: "husk-base",
      status: "Running",
      config: { "user.hd.husk-id": "husk-3" },
    },
    { name: "husk-other", status: "Running", config: {} },
  ];
  const incus = join(dir, "incus-list-1029");
  writeFileSync(
    incus,
    `#!/bin/sh
case "$*" in
  *"/1.0/instances?recursion=1"*) echo '${JSON.stringify(instances)}' ;;
esac
`,
  );
  chmodSync(incus, 0o755);
  const driver = new IncusDriver({ project: "p", incus });
  expect(await driver.list()).toEqual([{ huskId: "husk-1", state: "running" }]);
});

test("a spawn becomes no-capacity only when Incus refuses the copy for the project quota (#669)", async () => {
  const name = vmName("husk-1");
  const errors: [string, string | undefined][] = [
    [
      'Failed checking if instance creation allowed: Reached maximum aggregate value "300GiB" for "limits.disk" in project "p"',
      "no-capacity",
    ],
    ["Failed creating instance from snapshot: disk I/O error", undefined],
  ];
  for (const [message, code] of errors) {
    const path = join(dir, "incus-spawn-quota");
    writeFileSync(
      path,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/instances/tpl-project-1"*) echo '{"name":"tpl-project-1","config":{}}' ;;
  *" copy "*) echo 'Error: ${message}' >&2; exit 1 ;;
  *" delete "*) echo 'Error: Failed checking instance exists "local:${name}": Instance not found' >&2; exit 1 ;;
esac
`,
    );
    chmodSync(path, 0o755);
    writeFileSync(log, "");
    const driver = new IncusDriver({ project: "p", incus: path });
    const error = await driver
      .spawn("husk-1", "tpl-project-1", size)
      .catch((e) => e);
    expect(error.message).toContain(message);
    const calls = readFileSync(log, "utf8");
    if (code) {
      expect(error).toBeInstanceOf(JobFailure);
      expect(error.code).toBe(code);
      // A partial copy is deleted, and a missing one is no error.
      expect(calls).toContain(`delete -f -- ${name}`);
    } else {
      expect(error).not.toBeInstanceOf(JobFailure);
      expect(calls.includes(" delete ")).toBe(false);
    }
    // The VM was not started.
    expect(calls.includes(" start ")).toBe(false);
  }
});

test("a spawn refused for the quota fails with the delete error if a partial copy stays", async () => {
  const path = join(dir, "incus-spawn-partial");
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/instances/tpl-project-1"*) echo '{"name":"tpl-project-1","config":{}}' ;;
  *" copy "*) echo 'Error: Reached maximum aggregate value "300GiB" for "limits.disk" in project "p"' >&2; exit 1 ;;
  *" delete "*) echo 'Error: device busy' >&2; exit 1 ;;
esac
`,
  );
  chmodSync(path, 0o755);
  const driver = new IncusDriver({ project: "p", incus: path });
  const error = await driver
    .spawn("husk-1", "tpl-project-1", size)
    .catch((e) => e);
  // The partial copy still holds quota, so this is not a wait for room.
  expect(error).not.toBeInstanceOf(JobFailure);
  expect(error.message).toContain("device busy");
});

/**
 * A stub incus for a husk whose guest has no DNS for its first `blind` tries.
 * It logs every call, and a `getent` exec fails until it has run `blind` times.
 */
function dnsStub(name: string, blind: number): string {
  const path = join(dir, `incus-dns-${name}`);
  const tries = join(dir, `tries-${name}`);
  writeFileSync(tries, "");
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/1.0/instances/${vmName("husk-1")}"*) echo '{"name":"${vmName("husk-1")}","status":"Stopped","config":{}}' ;;
  *"/instances/tpl-a"*) echo '{"name":"tpl-a","config":{}}' ;;
  *"/instances/base"*) echo '{"name":"base","config":{"volatile.uuid":"uuid-new"}}' ;;
  *" getent hosts "*)
    echo x >> '${tries}'
    [ "$(wc -l < '${tries}')" -gt ${blind} ] || { echo 'no DNS' >&2; exit 2; }
    ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

for (const action of ["spawn", "wake", "build"] as const) {
  const run = async (driver: IncusDriver) => {
    if (action === "spawn") await driver.spawn("husk-1", "tpl-a", size);
    else if (action === "wake") await driver.wake("husk-1");
    else await driver.startBuild("build-1", size);
  };

  test(`a ${action} whose guest has no DNS for its first tries waits for DNS`, async () => {
    const incus = dnsStub(`${action}-late`, 3);
    const driver = new IncusDriver({
      project: "p",
      incus,
      base: "base",
      dnsIntervalMs: 10,
    });
    writeFileSync(log, "");
    await run(driver);
    const calls = readFileSync(log, "utf8").split("\n");
    // Three tries fail and the fourth works. The wait starts after the
    // agent answers, so the clone that follows the job finds DNS.
    expect(
      calls.filter((l) => l.includes(" getent hosts github.com")),
    ).toHaveLength(4);
    const first = calls.findIndex((l) => l.includes(" getent hosts "));
    const agent = calls.findIndex((l) => l.endsWith(" -- true"));
    expect(agent).toBeGreaterThan(-1);
    expect(first).toBeGreaterThan(agent);
  });

  test(`a ${action} whose guest has no DNS fails with a no-DNS error`, async () => {
    const incus = dnsStub(`${action}-never`, 1_000_000);
    const driver = new IncusDriver({
      project: "p",
      incus,
      base: "base",
      dnsTimeoutMs: 300,
      dnsIntervalMs: 20,
    });
    writeFileSync(log, "");
    const started = Date.now();
    const error = await run(driver).catch((e) => e);
    expect(error).toBeInstanceOf(JobFailure);
    expect(error.code).toBe("timeout");
    expect(error.message).toContain("no DNS in the husk");
    expect(error.message).toContain(
      vmName(action === "build" ? "build-1" : "husk-1"),
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(Date.now() - started).toBeLessThan(5000);
  });
}

test("the reclaim waits 5 s for each GiB of limits.memory, at most 20 s", () => {
  expect(reclaimWaitMs("4096MiB")).toBe(20_000);
  expect(reclaimWaitMs("2GiB")).toBe(10_000);
  expect(reclaimWaitMs("1024MiB")).toBe(5_000);
  // MB and GB are powers of 1000, so 1 GB is less than 1 GiB.
  expect(reclaimWaitMs("1GB")).toBe(4657);
  expect(reclaimWaitMs("8GiB")).toBe(20_000);
  expect(reclaimWaitMs(String(512 * MiB))).toBe(2500);
  expect(reclaimWaitMs("50%")).toBe(20_000);
  expect(reclaimWaitMs(undefined)).toBe(20_000);
});

test("a reclaim drops the guest's cache as root, waits, and throws if the drop fails", async () => {
  const name = vmName("husk-1");
  for (const exit of [0, 1]) {
    const path = join(dir, `incus-reclaim-${exit}`);
    writeFileSync(
      path,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/1.0/instances/${name}"*) echo '{"name":"${name}","status":"Running","config":{"limits.memory":"200MiB"}}' ;;
  *" exec "*) echo 'drop broke' >&2; exit ${exit} ;;
esac
`,
    );
    chmodSync(path, 0o755);
    writeFileSync(log, "");
    const driver = new IncusDriver({ project: "p", incus: path });
    const started = Date.now();
    const error = await driver.reclaim("husk-1").catch((e) => e);
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain(
      `--project p exec -T -- ${name} -- sh -c sync; echo 3 > /proc/sys/vm/drop_caches; echo 1 > /proc/sys/vm/compact_memory`,
    );
    // Root: no --user flag.
    expect(calls.includes("--user")).toBe(false);
    expect(calls.includes(" pause ")).toBe(false);
    if (exit === 0) {
      expect(error).toBeUndefined();
      // 200 MiB is about 0.98 s of wait.
      expect(Date.now() - started).toBeGreaterThanOrEqual(970);
    } else {
      expect(error.message).toContain("drop broke");
      expect(Date.now() - started).toBeLessThan(900);
    }
  }
});

/**
 * A stub incus for the start check of a container host (#56 D4, D5): the
 * project's config and the driver of the root disk's pool.
 */
function hostStub(
  name: string,
  config: Record<string, string>,
  poolDriver: string,
): string {
  const path = join(dir, `incus-host-${name}`);
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/1.0/projects/p?"*) echo '${JSON.stringify({ name: "p", config })}' ;;
  *"/profiles/default"*) echo '{"devices":{"root":{"type":"disk","path":"/","pool":"pool-a"}}}' ;;
  *"/storage-pools/pool-a?"*) echo '{"name":"pool-a","driver":"${poolDriver}"}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

const RESTRICTED = { restricted: "true" };

test("a container host on a restricted project with a btrfs pool passes the start check, and a VM host checks nothing (#56 D4)", async () => {
  for (const config of [
    RESTRICTED,
    {
      ...RESTRICTED,
      "restricted.containers.privilege": "isolated",
      "restricted.containers.nesting": "block",
    },
  ]) {
    const incus = hostStub("ok", config, "btrfs");
    await new IncusDriver({
      project: "p",
      incus,
      kind: "container",
    }).checkHost();
  }
  writeFileSync(log, "");
  const vm = hostStub("vm", {}, "dir");
  await new IncusDriver({ project: "p", incus: vm }).checkHost();
  await new IncusDriver({ project: "p", incus: vm, kind: "vm" }).checkHost();
  expect(readFileSync(log, "utf8")).toBe("");
});

test("a container host does not start on a project that is not restricted, allows privileged containers or nesting, or on a dir pool, and the error says what to change (#56 D4, D5)", async () => {
  const cases: [string, Record<string, string>, string, string][] = [
    [
      "open",
      {},
      "btrfs",
      "the Incus project p is not restricted: set restricted=true",
    ],
    [
      "unrestricted",
      { restricted: "false" },
      "zfs",
      "the Incus project p is not restricted: set restricted=true",
    ],
    [
      "privileged",
      { ...RESTRICTED, "restricted.containers.privilege": "allow" },
      "btrfs",
      "the Incus project p allows privileged containers: unset restricted.containers.privilege, or set it to unprivileged or isolated",
    ],
    [
      "nesting",
      { ...RESTRICTED, "restricted.containers.nesting": "allow" },
      "btrfs",
      "the Incus project p allows container nesting: unset restricted.containers.nesting, or set it to block",
    ],
    [
      "dir",
      RESTRICTED,
      "dir",
      "the storage pool pool-a of the default profile's root disk uses the dir driver, which does not limit a container's disk",
    ],
  ];
  for (const [name, config, pool, message] of cases) {
    const incus = hostStub(name, config, pool);
    const driver = new IncusDriver({ project: "p", incus, kind: "container" });
    const error = await driver.checkHost().catch((e) => e);
    expect([name, error]).toEqual([name, expect.any(Error)]);
    expect(error.message).toStartWith(
      "The host agent does not run container husks here: ",
    );
    expect([name, error.message]).toEqual([
      name,
      expect.stringContaining(message),
    ]);
  }
  // Every problem is in one error.
  const all = hostStub(
    "all",
    {
      "restricted.containers.privilege": "allow",
      "restricted.containers.nesting": "allow",
    },
    "dir",
  );
  const error = await new IncusDriver({
    project: "p",
    incus: all,
    kind: "container",
  })
    .checkHost()
    .catch((e) => e);
  expect(error.message.split("; ")).toHaveLength(4);
});

const containerBase = {
  name: "base",
  type: "container",
  config: { "volatile.uuid": "uuid-new" },
};

test("a container spawn and a container build copy with security.idmap.isolated=true, and a VM copy without it (#56 D4)", async () => {
  const containers = templateStub("isolated", [
    containerBase,
    { name: "tpl-a", type: "container", config: {} },
  ]);
  const driver = new IncusDriver({
    project: "p",
    incus: containers,
    base: "base",
    kind: "container",
  });
  writeFileSync(log, "");
  await driver.spawn("husk-1", "tpl-a", size);
  await driver.startBuild("build-1", size);
  const copies = readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.includes(" copy "));
  expect(copies).toHaveLength(2);
  for (const copy of copies) {
    expect(copy).toContain(" -c security.idmap.isolated=true ");
  }

  const vms = templateStub("not-isolated", [
    { ...containerBase, type: "virtual-machine" },
    { name: "tpl-a", type: "virtual-machine", config: {} },
  ]);
  const vm = new IncusDriver({ project: "p", incus: vms, base: "base" });
  writeFileSync(log, "");
  await vm.spawn("husk-1", "tpl-a", size);
  await vm.startBuild("build-1", size);
  const vmCopies = readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.includes(" copy "));
  expect(vmCopies).toHaveLength(2);
  for (const copy of vmCopies) expect(copy).not.toContain("security.idmap");
});

for (const [kind, other] of [
  ["vm", "container"],
  ["container", "virtual-machine"],
] as const) {
  test(`on a ${kind} host, a template that is a ${other} is stale, and a spawn from it fails with no-template and deletes it (#56 D9)`, async () => {
    const own = kind === "vm" ? "virtual-machine" : "container";
    const incus = templateStub(`kind-${kind}`, [
      { ...containerBase, type: own },
      { name: "tpl-other", type: other, config: {} },
      { name: "tpl-own", type: own, config: {} },
    ]);
    const driver = new IncusDriver({ project: "p", incus, base: "base", kind });
    expect(await driver.templateState("tpl-other")).toBe("stale");
    expect(await driver.templateState("tpl-own")).toBe("current");
    writeFileSync(log, "");
    const error = await driver
      .spawn("husk-1", "tpl-other", size)
      .catch((e) => e);
    expect(error).toBeInstanceOf(JobFailure);
    expect(error.code).toBe("no-template");
    expect(error.message).toContain(`is not a ${kind}`);
    const lines = readFileSync(log, "utf8").split("\n");
    expect(lines.some((l) => l.includes(" copy "))).toBe(false);
    expect(lines).toContain("--project p delete -f -- tpl-other");
  });

  test(`on a ${kind} host, a build from a base that is a ${other} fails before the copy and says why (#56 D9)`, async () => {
    const incus = templateStub(`base-${kind}`, [
      { ...containerBase, type: other },
    ]);
    const driver = new IncusDriver({ project: "p", incus, base: "base", kind });
    writeFileSync(log, "");
    const error = await driver.startBuild("build-1", size).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      `the base VM base is a ${other}, but this host runs ${kind === "vm" ? "virtual-machine" : "container"} husks: build it again with husk/build-base.sh --kind ${kind}`,
    );
    expect(readFileSync(log, "utf8")).not.toContain(" copy ");
  });
}

/**
 * A stub incus for a container whose systemd prints the given states, one
 * for each `systemctl is-system-running`, with or without --wait, then the
 * last one again.
 */
function systemdStub(name: string, states: string[]): string {
  const path = join(dir, `incus-systemd-${name}`);
  const tries = join(dir, `systemd-tries-${name}`);
  writeFileSync(tries, "");
  const husk = vmName("husk-1");
  const cases = states
    .map((state, i) => `    ${i + 1}) s=${state} ;;`)
    .join("\n");
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/1.0/instances/${husk}"*) echo '{"name":"${husk}","type":"container","status":"Stopped","config":{}}' ;;
  *"/instances/tpl-a"*) echo '{"name":"tpl-a","type":"container","config":{}}' ;;
  *"/instances/base"*) echo '{"name":"base","type":"container","config":{"volatile.uuid":"uuid-new"}}' ;;
  *" systemctl is-system-running --wait" | *" systemctl is-system-running")
    echo x >> '${tries}'
    s=${states.at(-1)}
    case "$(wc -l < '${tries}')" in
${cases}
    esac
    echo "$s"
    [ "$s" = running ]
    ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

for (const action of ["spawn", "wake", "build"] as const) {
  const run = async (driver: IncusDriver) => {
    if (action === "spawn") await driver.spawn("husk-1", "tpl-a", size);
    else if (action === "wake") await driver.wake("husk-1");
    else await driver.startBuild("build-1", size);
  };

  test(`a container ${action} waits for systemd after the agent answers and before the DNS wait, and accepts degraded (#56 D4)`, async () => {
    for (const last of ["running", "degraded"]) {
      const incus = systemdStub(`${action}-${last}`, [
        "starting",
        "initializing",
        last,
      ]);
      const driver = new IncusDriver({
        project: "p",
        incus,
        base: "base",
        kind: "container",
      });
      writeFileSync(log, "");
      await run(driver);
      const calls = readFileSync(log, "utf8").split("\n");
      const agent = calls.findIndex((l) => l.endsWith(" -- true"));
      const systemd = calls.findIndex((l) =>
        l.endsWith(" -- systemctl is-system-running --wait"),
      );
      const dns = calls.findIndex((l) => l.includes(" getent hosts "));
      expect(agent).toBeGreaterThan(-1);
      expect(systemd).toBeGreaterThan(agent);
      expect(dns).toBeGreaterThan(systemd);
      expect(calls.filter((l) => l.includes("is-system-running"))).toHaveLength(
        3,
      );
    }
  });

  test(`a container ${action} whose systemd never runs fails with a timeout that names the state, and a VM ${action} does not wait for systemd (#56 D4)`, async () => {
    const incus = systemdStub(`${action}-never`, ["maintenance"]);
    const driver = new IncusDriver({
      project: "p",
      incus,
      base: "base",
      kind: "container",
      bootTimeoutMs: 300,
    });
    const started = Date.now();
    const error = await run(driver).catch((e) => e);
    expect(error).toBeInstanceOf(JobFailure);
    expect(error.code).toBe("timeout");
    expect(error.message).toContain(
      "did not reach the systemd state running or degraded within 300 ms (last state: maintenance)",
    );
    expect(Date.now() - started).toBeLessThan(5000);

    const vm = new IncusDriver({ project: "p", incus, base: "base" });
    writeFileSync(log, "");
    // The stub's instances are containers, so only the spawn and the wake
    // of a VM host get past the kind checks; the build refuses the base.
    if (action === "wake") {
      await run(vm);
      expect(readFileSync(log, "utf8")).not.toContain("is-system-running");
    }
  });
}

test("a container reclaim runs nothing in the husk and does not wait, because a container has no guest kernel", async () => {
  const path = join(dir, "incus-reclaim-container");
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 1\n`);
  chmodSync(path, 0o755);
  writeFileSync(log, "");
  const driver = new IncusDriver({
    project: "p",
    incus: path,
    kind: "container",
  });
  const started = Date.now();
  await driver.reclaim("husk-1");
  expect(Date.now() - started).toBeLessThan(500);
  expect(readFileSync(log, "utf8")).toBe("");
});

/**
 * A stub incus for the boot wait of a wake (#56 D4). `incus exec -- true`
 * fails its first `agentFailures` tries, each after `failSleep` s, or always
 * with -1, and the try that answers takes `answerSleep` s. `systemd` is
 * what `systemctl is-system-running --wait` does: print a state, or `hang`
 * for 30 s. `exec sleep` so a kill ends it. Without --wait, it prints the
 * state at once (`starting` for `hang`).
 */
function bootStub(
  name: string,
  agentFailures: number,
  systemd: "running" | "maintenance" | "hang",
  failSleep = 0,
  answerSleep = 0,
): string {
  const path = join(dir, `incus-boot-${name}`);
  const tries = join(dir, `boot-tries-${name}`);
  writeFileSync(tries, "");
  const husk = vmName("husk-1");
  const answer =
    systemd === "hang"
      ? "exec sleep 30"
      : `echo ${systemd}; [ ${systemd} = running ]`;
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/1.0/instances/${husk}"*) echo '{"name":"${husk}","status":"Stopped","config":{}}' ;;
  *" -- true")
    echo x >> '${tries}'
    if [ ${agentFailures} -lt 0 ] || [ "$(wc -l < '${tries}')" -le ${agentFailures} ]; then
      sleep ${failSleep}
      echo 'Error: VM agent not running' >&2
      exit 1
    fi
    sleep ${answerSleep}
    ;;
  *" -- systemctl is-system-running --wait") ${answer} ;;
  *" -- systemctl is-system-running") echo ${systemd === "hang" ? "starting" : systemd}; [ ${systemd} = running ] ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

test("a container whose agent answers late and whose systemd never runs fails within the one boot time limit, not a second one (#56 D4)", async () => {
  // The boot clock moves only with the driver's pauses, 10 times each
  // 200 ms pause, so a slow stub under load does not move the deadline
  // (#851). The agent fails at 0 and 2000 ms and answers at 4000 ms of the
  // 10000 ms limit. The --wait checks then run at 4000, 6000, and 8000 ms.
  // Each --wait check gets the rest of the limit as its real kill timeout,
  // at least 2000 ms, so a slow stub start is not killed. A second limit
  // for systemd would end at 14000 ms, after two more checks.
  const incus = bootStub("late-agent", 2, "maintenance");
  let now = 0;
  const sleeps: number[] = [];
  const driver = new IncusDriver({
    project: "p",
    incus,
    kind: "container",
    bootTimeoutMs: 10_000,
    bootClock: {
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms * 10;
      },
    },
  });
  writeFileSync(log, "");
  const error = await driver.wake("husk-1").catch((e) => e);
  expect(error).toBeInstanceOf(JobFailure);
  expect(error.code).toBe("timeout");
  expect(error.message).toContain(
    "did not reach the systemd state running or degraded within 10000 ms (last state: maintenance)",
  );
  const lines = readFileSync(log, "utf8").split("\n");
  expect(lines.filter((l) => l.endsWith(" -- true"))).toHaveLength(3);
  expect(
    lines.filter((l) => l.endsWith(" -- systemctl is-system-running --wait")),
  ).toHaveLength(3);
  // No check without --wait: the --wait checks gave a state (#826).
  expect(
    lines.filter((l) => l.endsWith(" -- systemctl is-system-running")),
  ).toHaveLength(0);
  expect(sleeps).toEqual([200, 200, 200, 200, 200]);
  expect(now).toBe(10_000);
});

test("a container whose agent answers only after the whole boot time limit still names the last systemd state (#826)", async () => {
  // The first `incus exec -- true` takes 0.5 s of the 0.3 s limit.
  const incus = bootStub("agent-uses-deadline", 0, "maintenance", 0, 0.5);
  const driver = new IncusDriver({
    project: "p",
    incus,
    kind: "container",
    bootTimeoutMs: 300,
  });
  writeFileSync(log, "");
  const started = Date.now();
  const error = await driver.wake("husk-1").catch((e) => e);
  expect(error).toBeInstanceOf(JobFailure);
  expect(error.code).toBe("timeout");
  expect(error.message).toContain(
    "did not reach the systemd state running or degraded within 300 ms (last state: maintenance)",
  );
  // One check after the deadline, without --wait.
  const checks = readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.includes("is-system-running"));
  expect(checks).toHaveLength(1);
  expect(checks[0]).toEndWith(" -- systemctl is-system-running");
  expect(Date.now() - started).toBeLessThan(5000);
});

test("a container whose agent answers only after the boot time limit and whose systemd runs wakes (#826)", async () => {
  const incus = bootStub("agent-late-running", 0, "running", 0, 0.5);
  const driver = new IncusDriver({
    project: "p",
    incus,
    kind: "container",
    bootTimeoutMs: 300,
    dnsTimeoutMs: 100,
  });
  writeFileSync(log, "");
  await driver.wake("husk-1");
  const checks = readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.includes("is-system-running") || l.includes("getent"));
  // The state check passes, so the DNS wait starts.
  expect(checks[0]).toEndWith(" -- systemctl is-system-running");
  expect(checks.some((l) => l.includes("getent"))).toBe(true);
});

test("a container whose systemctl is-system-running --wait hangs is stopped at the boot deadline, and the error names the state of one check after it (#56 D4, #826)", async () => {
  const incus = bootStub("hang", 0, "hang");
  const driver = new IncusDriver({
    project: "p",
    incus,
    kind: "container",
    bootTimeoutMs: 500,
  });
  writeFileSync(log, "");
  const started = Date.now();
  const error = await driver.wake("husk-1").catch((e) => e);
  const elapsed = Date.now() - started;
  expect(error).toBeInstanceOf(JobFailure);
  expect(error.code).toBe("timeout");
  // The --wait check was killed with no output, so one check without
  // --wait read the state.
  expect(error.message).toContain(
    "did not reach the systemd state running or degraded within 500 ms (last state: starting)",
  );
  const checks = readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.includes("is-system-running"));
  expect(checks.at(-1)).toEndWith(" -- systemctl is-system-running");
  expect(checks.filter((l) => l.endsWith(" --wait")).length).toBeGreaterThan(0);
  // The 30 s hang was killed at the deadline.
  expect(elapsed).toBeGreaterThanOrEqual(500);
  expect(elapsed).toBeLessThan(2000);
}, 10_000);

for (const kind of ["vm", "container"] as const) {
  test(`a ${kind} whose agent never answers fails with a timeout and waits for nothing after it (#56 D4)`, async () => {
    const incus = bootStub(`never-${kind}`, -1, "running");
    const driver = new IncusDriver({
      project: "p",
      incus,
      kind,
      bootTimeoutMs: 400,
    });
    writeFileSync(log, "");
    const started = Date.now();
    const error = await driver.wake("husk-1").catch((e) => e);
    expect(error).toBeInstanceOf(JobFailure);
    expect(error.code).toBe("timeout");
    expect(error.message).toBe(
      `VM ${vmName("husk-1")} did not answer incus exec within 400 ms`,
    );
    expect(Date.now() - started).toBeLessThan(2000);
    const calls = readFileSync(log, "utf8");
    expect(calls.includes("is-system-running")).toBe(false);
    expect(calls.includes("getent")).toBe(false);
  });
}

/** A boot clock that moves only with the driver's pauses, `step` ms for each pause. */
function steppedClock(step: number) {
  const clock = {
    now: 0,
    sleeps: 0,
    boot: {
      now: () => clock.now,
      sleep: async () => {
        clock.sleeps++;
        clock.now += step;
      },
    },
  };
  return clock;
}

test("the boot time limit is 600 s by default (#853)", async () => {
  expect(BOOT_TIMEOUT_MS).toBe(600_000);
  const incus = bootStub("never-default", -1, "running");
  // Each pause moves the clock 60 s, so the wait ends after 10 checks.
  const clock = steppedClock(60_000);
  const driver = new IncusDriver({
    project: "p",
    incus,
    bootClock: clock.boot,
    log: () => {},
  });
  writeFileSync(log, "");
  const error = await driver.wake("husk-1").catch((e) => e);
  expect(error).toBeInstanceOf(JobFailure);
  expect(error.code).toBe("timeout");
  expect(error.message).toBe(
    `VM ${vmName("husk-1")} did not answer incus exec within 600000 ms`,
  );
  expect(clock.now).toBe(600_000);
  expect(
    readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.endsWith(" -- true")),
  ).toHaveLength(10);
});

test("the bootTimeoutMs option replaces the 600 s default (#853)", async () => {
  const incus = bootStub("never-option", -1, "running");
  const clock = steppedClock(60_000);
  const driver = new IncusDriver({
    project: "p",
    incus,
    bootTimeoutMs: 120_000,
    bootClock: clock.boot,
    log: () => {},
  });
  const error = await driver.wake("husk-1").catch((e) => e);
  expect(error.message).toBe(
    `VM ${vmName("husk-1")} did not answer incus exec within 120000 ms`,
  );
  expect(clock.now).toBe(120_000);
});

test("a wake with guestTimeoutMs waits for the guest for that time, not the boot limit (#1052)", async () => {
  const incus = bootStub("never-stop-wake", -1, "running");
  const clock = steppedClock(60_000);
  const driver = new IncusDriver({
    project: "p",
    incus,
    bootClock: clock.boot,
    log: () => {},
  });
  const error = await driver
    .wake("husk-1", { guestTimeoutMs: 120_000 })
    .catch((e) => e);
  expect(error.message).toBe(
    `VM ${vmName("husk-1")} did not answer incus exec within 120000 ms`,
  );
  expect(clock.now).toBe(120_000);
});

for (const kind of ["vm", "container"] as const) {
  test(`a ${kind} boot logs one line with the instance name and the seconds (#853)`, async () => {
    // The agent fails 3 times, so the boot takes 3 pauses of 1.5 s.
    const incus = bootStub(`log-${kind}`, 3, "running");
    const clock = steppedClock(1_500);
    const logged: string[] = [];
    const driver = new IncusDriver({
      project: "p",
      incus,
      kind,
      bootClock: clock.boot,
      dnsTimeoutMs: 100,
      log: (message) => logged.push(message),
    });
    await driver.wake("husk-1").catch(() => {});
    const boots = logged.filter((m) => m.includes("booted"));
    expect(boots).toEqual([`husk ${vmName("husk-1")} booted in 4.5 s`]);
  });
}

test("a boot that times out logs no boot time (#853)", async () => {
  const incus = bootStub("never-log", -1, "running");
  const logged: string[] = [];
  const driver = new IncusDriver({
    project: "p",
    incus,
    bootClock: steppedClock(60_000).boot,
    log: (message) => logged.push(message),
  });
  await driver.wake("husk-1").catch(() => {});
  expect(logged.filter((m) => m.includes("booted"))).toEqual([]);
});

/** A stub `incus` that writes `stderr` to stderr and exits with `code`. */
function failing(name: string, code: number, stderr: string): string {
  const path = join(dir, `incus-fail-${name}`);
  writeFileSync(`${path}.stderr`, stderr);
  writeFileSync(path, `#!/bin/sh\ncat '${path}.stderr' >&2\nexit ${code}\n`);
  chmodSync(path, 0o755);
  return path;
}

const INCUS_LOST_STDERR = [
  "Error: Lost connection to the event listener: websocket: close 1006 (abnormal closure): unexpected EOF\n",
  "Error: The incus daemon doesn't appear to be started (socket path: /var/lib/incus/unix.socket)\n",
  'Error: Get "http://unix.socket/1.0": dial unix /var/lib/incus/unix.socket: connect: connection refused\n',
  "Error: dial unix /var/lib/incus/unix.socket: connect: connection refused\n",
  'some earlier line\n\nError: Post "http://incus/1.0/instances/husk-1/exec": dial tcp: connect: connection refused\r\n\n',
];

test.each(INCUS_LOST_STDERR.map((stderr, i) => [i, stderr] as const))(
  "an incus exec that exits with 255 and Incus error %i throws an Incus error, and its process and terminal report incusLost (#800)",
  async (i, stderr) => {
    const incus = failing(`lost-${i}`, 255, stderr);
    const driver = new IncusDriver({ project: "p", incus });
    const thrown = await driver.exec("husk-1", ["true"], { user: "root" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(IncusLostError);
    expect(thrown).not.toBeInstanceOf(JobFailure);
    expect((thrown as Error).message).toStartWith(
      "Incus lost the connection to husk husk-1. Error: ",
    );
    const child = driver.open("husk-1", ["true"], "root");
    expect(await child.exited).toBe(255);
    expect(await child.incusLost).toBe(true);
    const pty = driver.openTerminal("husk-1", ["tmux"], { cols: 80, rows: 24 });
    await new Response(pty.stdout).arrayBuffer();
    expect(await pty.exited).toBe(255);
    expect(await pty.incusLost).toBe(true);
  },
);

test.each([
  [
    "a husk command's own 255",
    255,
    "ssh: connect to host x port 22: Connection refused\n",
  ],
  [
    "an Incus error that is not the last line",
    255,
    "Error: Lost connection to the event listener: EOF\nfatal: the command failed\n",
  ],
  [
    "an Incus error with another exit code",
    1,
    "Error: Lost connection to the event listener: EOF\n",
  ],
  [
    "a line that has but does not start with an Incus error",
    255,
    "ssh: Error: Lost connection to the event listener\n",
  ],
  [
    "a connection refused that is not to Incus",
    255,
    "curl: (7) Failed to connect: connect: connection refused\n",
  ],
] as const)(
  "%s is the command's result, not an Incus error (#800)",
  async (_name, code, stderr) => {
    const incus = failing(`own-${code}-${stderr.length}`, code, stderr);
    const driver = new IncusDriver({ project: "p", incus });
    const output = await driver.exec("husk-1", ["ssh"], { user: "husk" });
    expect(output).toEqual({ exitCode: code, stdout: "", stderr });
    const child = driver.open("husk-1", ["ssh"], "husk");
    expect(await child.exited).toBe(code);
    expect(await child.incusLost).toBe(false);
    const pty = driver.openTerminal("husk-1", ["tmux"], { cols: 80, rows: 24 });
    await new Response(pty.stdout).arrayBuffer();
    expect(await pty.exited).toBe(code);
    expect(await pty.incusLost).toBe(false);
  },
);

test("a process keeps the last 4 KiB of its stderr, so an Incus line after much other output still counts (#800)", async () => {
  const line = "Error: Lost connection to the event listener: EOF";
  const stderr = `${"x".repeat(100)}\n`.repeat(50);
  const incus = failing("long", 255, `${stderr}${line}\n`);
  const driver = new IncusDriver({ project: "p", incus });
  const child = driver.open("husk-1", ["true"], "root");
  expect(await child.incusLost).toBe(true);
  expect(isIncusLost(255, `${line}\n${"x".repeat(STDERR_TAIL_BYTES)}`)).toBe(
    false,
  );
});

test("a Tail keeps only the last 4 KiB of its chunks (#800)", () => {
  const tail = new Tail();
  expect(tail.text()).toBe("");
  tail.push(new TextEncoder().encode("a".repeat(3000)));
  tail.push(new TextEncoder().encode("b".repeat(3000)));
  const text = tail.text();
  expect(text).toHaveLength(STDERR_TAIL_BYTES);
  expect(text).toBe(
    `${"a".repeat(STDERR_TAIL_BYTES - 3000)}${"b".repeat(3000)}`,
  );
});

test("spawnProcess writes the process's stderr on to the host agent's stderr (#800)", async () => {
  const written: string[] = [];
  const spy = spyOn(process.stderr, "write").mockImplementation(((
    chunk: string | Uint8Array,
  ) => {
    written.push(
      typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
    );
    return true;
  }) as typeof process.stderr.write);
  try {
    const child = spawnProcess([
      "sh",
      "-c",
      "printf 'one\\ntwo\\n' >&2; exit 3",
    ]);
    expect(await child.exited).toBe(3);
    expect(await child.incusLost).toBe(false);
  } finally {
    spy.mockRestore();
  }
  expect(written.join("")).toBe("one\ntwo\n");
});

/**
 * A stub incus for the boot timeout of #1163. The guest's agent answers
 * only after `failedStarts` starts: with -1, never. `console` is what
 * `incus console --show-log` does: print `consoleText`, fail, or hang.
 */
function retryStub(
  name: string,
  failedStarts: number,
  console: "print" | "fail" | "hang",
  consoleText = "",
): string {
  const path = join(dir, `incus-retry-${name}`);
  const starts = join(dir, `retry-starts-${name}`);
  const text = join(dir, `retry-console-${name}`);
  writeFileSync(starts, "");
  writeFileSync(text, consoleText);
  const husk = vmName("husk-1");
  const show = {
    print: `cat '${text}'`,
    fail: "echo 'Error: console log not available' >&2; exit 1",
    hang: "exec sleep 30",
  }[console];
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/1.0/instances/tpl-a?"*) echo '{"name":"tpl-a","config":{}}' ;;
  *"/1.0/instances/${husk}?"*) echo '{"name":"${husk}","status":"Stopped","config":{}}' ;;
  "query -- /1.0/instances/"*) echo 'Error: Instance not found' >&2; exit 1 ;;
  *" start -- "*) echo x >> '${starts}' ;;
  *" console --show-log -- "*) ${show} ;;
  *" -- true")
    if [ ${failedStarts} -lt 0 ] || [ "$(wc -l < '${starts}')" -le ${failedStarts} ]; then
      echo 'Error: VM agent not running' >&2
      exit 1
    fi
    ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

/** 51 console lines: boot lines, lines with secrets, a long line, and escapes. */
const CONSOLE_TEXT = [
  ...Array.from({ length: 44 }, (_, i) => `[  OK  ] boot line ${i}`),
  "cloud-init: token=test-token-not-real",
  "Authorization: Basic dGVzdC1ub3QtcmVhbA==",
  "export API_KEY=test-key-not-real",
  "password: test-password-not-real",
  "clone https://ci:test-pw-not-real@github.com/o/r and ghp_testnotreal1",
  `\x1b[0;32m${"y".repeat(500)}\x1b[0m`,
  "[  *** ] A start job is running for systemd-networkd-wait-online",
].join("\r\n");

const secretWords = [
  "test-token-not-real",
  "dGVzdC1ub3QtcmVhbA",
  "test-key-not-real",
  "test-password-not-real",
  "test-pw-not-real",
  "ghp_testnotreal1",
];

test("consoleTail keeps the last 40 lines without lines that can hold a secret, with no escapes, each at most 300 characters (#1163)", () => {
  const lines = consoleTail(CONSOLE_TEXT);
  expect(lines).toHaveLength(CONSOLE_TAIL_LINES);
  expect(CONSOLE_TAIL_LINES).toBe(40);
  // 51 lines less the 4 secret lines is 47: the tail starts at boot line 7.
  expect(lines[0]).toBe("[  OK  ] boot line 7");
  expect(lines.at(-1)).toBe(
    "[  *** ] A start job is running for systemd-networkd-wait-online",
  );
  const text = lines.join("\n");
  for (const word of secretWords) expect(text).not.toContain(word);
  expect(text).not.toMatch(/token|secret|key|password|authorization/i);
  expect(text).toContain("https://[redacted]@github.com/o/r");
  expect(text).not.toContain("\x1b");
  for (const line of lines) {
    expect(line.length).toBeLessThanOrEqual(CONSOLE_LINE_MAX);
  }
  expect(lines).toContain("y".repeat(CONSOLE_LINE_MAX));
});

test("a spawn whose first boot times out logs the filtered console tail before the delete, starts a new VM, and succeeds (#1163)", async () => {
  const incus = retryStub("once", 1, "print", CONSOLE_TEXT);
  const clock = steppedClock(60_000);
  const logged: string[] = [];
  const driver = new IncusDriver({
    project: "p",
    incus,
    bootClock: clock.boot,
    dnsTimeoutMs: 100,
    log: (message) => {
      logged.push(message);
      writeFileSync(log, `LOG ${message}\n`, { flag: "a" });
    },
  });
  writeFileSync(log, "");
  await driver.spawn("husk-1", "tpl-a", size);
  const name = vmName("husk-1");
  const calls = readFileSync(log, "utf8").split("\n");
  const index = (part: string, from = 0) =>
    calls.findIndex((l, i) => i >= from && l.includes(part));
  const consoleRead = index(`console --show-log -- ${name}`);
  const tail = index("LOG ", consoleRead);
  const retry = index(`LOG husk ${name} boot timed out, trying again`);
  const remove = index(`delete -f -- ${name}`);
  expect(consoleRead).toBeGreaterThan(-1);
  expect(tail).toBeGreaterThan(consoleRead);
  expect(retry).toBeGreaterThan(tail);
  expect(remove).toBeGreaterThan(retry);
  // The second try copies the template again, starts it, and waits.
  expect(index(` copy `, remove)).toBeGreaterThan(remove);
  expect(index(` start -- ${name}`, remove)).toBeGreaterThan(remove);
  expect(calls.filter((l) => l.includes(" copy "))).toHaveLength(2);
  expect(calls.filter((l) => l.includes(` start -- ${name}`))).toHaveLength(2);
  expect(calls.filter((l) => l.includes(" delete "))).toHaveLength(1);
  // Only the first boot timed out, so one console read.
  expect(calls.filter((l) => l.includes("console --show-log"))).toHaveLength(1);

  const tailLog = logged.find((m) => m.includes("console log"));
  expect(tailLog).toContain(`husk ${name} boot timed out`);
  expect(tailLog).toContain("[  OK  ] boot line 7");
  expect(tailLog).toContain("systemd-networkd-wait-online");
  expect(tailLog).not.toContain("boot line 6\n");
  const all = logged.join("\n");
  for (const word of secretWords) expect(all).not.toContain(word);
  expect(all).not.toContain("token=");
  expect(logged.some((m) => m.includes("booted in"))).toBe(true);
});

test("a spawn whose two boots time out fails with a message that names two tries, and the second try waits at most 120 s (#1163)", async () => {
  expect(RETRY_BOOT_TIMEOUT_MS).toBe(120_000);
  const incus = retryStub("twice", -1, "print", "boot stops here");
  const clock = steppedClock(60_000);
  const logged: string[] = [];
  const driver = new IncusDriver({
    project: "p",
    incus,
    bootClock: clock.boot,
    log: (message) => logged.push(message),
  });
  writeFileSync(log, "");
  const error = await driver
    .spawn("husk-1", "tpl-a", size)
    .catch((e) => e as JobFailure);
  const name = vmName("husk-1");
  expect(error).toBeInstanceOf(JobFailure);
  expect(error.code).toBe("timeout");
  expect(error.message).toBe(
    `VM ${name} did not answer incus exec within 120000 ms (tried two times: the first start waited 600000 ms)`,
  );
  // 600 s for the first boot and 120 s for the second.
  expect(clock.now).toBe(720_000);
  const calls = readFileSync(log, "utf8").split("\n");
  expect(calls.filter((l) => l.includes(` start -- ${name}`))).toHaveLength(2);
  // Only the first VM is deleted here. The host agent removes the second.
  expect(calls.filter((l) => l.includes(" delete "))).toHaveLength(1);
  expect(calls.filter((l) => l.includes(" console "))).toHaveLength(2);
  expect(
    logged.filter((m) => m.includes("boot timed out, trying again")),
  ).toHaveLength(1);
  expect(logged.filter((m) => m.includes("| boot stops here"))).toHaveLength(2);
});

test("a spawn that fails after the boot, such as in the DNS wait, does not start again (#1163)", async () => {
  const path = join(dir, "incus-retry-dns");
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/1.0/instances/tpl-a?"*) echo '{"name":"tpl-a","config":{}}' ;;
  *" getent hosts "*) exit 2 ;;
esac
`,
  );
  chmodSync(path, 0o755);
  const driver = new IncusDriver({
    project: "p",
    incus: path,
    dnsTimeoutMs: 50,
    dnsIntervalMs: 10,
    log: () => {},
  });
  writeFileSync(log, "");
  const error = await driver.spawn("husk-1", "tpl-a", size).catch((e) => e);
  expect(error.message).toContain("no DNS in the husk");
  const calls = readFileSync(log, "utf8").split("\n");
  expect(calls.filter((l) => l.includes(" start -- "))).toHaveLength(1);
  expect(calls.filter((l) => l.includes(" delete "))).toHaveLength(0);
  expect(calls.filter((l) => l.includes(" console "))).toHaveLength(0);
});

test("a wake that times out logs the console tail, and is not started again or deleted (#1163)", async () => {
  const incus = retryStub("wake", -1, "print", CONSOLE_TEXT);
  const clock = steppedClock(60_000);
  const logged: string[] = [];
  const driver = new IncusDriver({
    project: "p",
    incus,
    bootClock: clock.boot,
    log: (message) => logged.push(message),
  });
  writeFileSync(log, "");
  const error = await driver.wake("husk-1").catch((e) => e);
  const name = vmName("husk-1");
  expect(error).toBeInstanceOf(JobFailure);
  expect(error.message).toBe(
    `VM ${name} did not answer incus exec within 600000 ms`,
  );
  const calls = readFileSync(log, "utf8").split("\n");
  expect(calls.filter((l) => l.includes(" start -- "))).toHaveLength(1);
  expect(calls.filter((l) => l.includes(" delete "))).toHaveLength(0);
  expect(calls.filter((l) => l.includes(" copy "))).toHaveLength(0);
  expect(logged.some((m) => m.includes("trying again"))).toBe(false);
  const tailLog = logged.find((m) => m.includes("console log"));
  expect(tailLog).toContain("systemd-networkd-wait-online");
  for (const word of secretWords) expect(tailLog).not.toContain(word);
});

for (const mode of ["fail", "hang"] as const) {
  test(`a console read that ${mode === "fail" ? "fails" : "hangs"} is logged and does not change the boot result (#1163)`, async () => {
    const incus = retryStub(`console-${mode}`, 1, mode);
    const clock = steppedClock(60_000);
    const logged: string[] = [];
    const driver = new IncusDriver({
      project: "p",
      incus,
      bootClock: clock.boot,
      dnsTimeoutMs: 100,
      log: (message) => logged.push(message),
    });
    await driver.spawn("husk-1", "tpl-a", size);
    const failure = logged.find((m) =>
      m.includes("could not read the console"),
    );
    expect(failure).toContain(
      mode === "fail" ? "console log not available" : "longer than 10000 ms",
    );
    expect(logged.some((m) => m.includes("trying again"))).toBe(true);
  }, 20_000);
}

test("a container boot timeout reads no console log (#1163)", async () => {
  const incus = retryStub("container", -1, "print", "x");
  const clock = steppedClock(60_000);
  const driver = new IncusDriver({
    project: "p",
    incus,
    kind: "container",
    bootClock: clock.boot,
    log: () => {},
  });
  writeFileSync(log, "");
  await driver.wake("husk-1").catch(() => {});
  expect(readFileSync(log, "utf8")).not.toContain(" console ");
});
