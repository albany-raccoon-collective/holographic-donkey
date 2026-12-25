import { afterAll, expect, test } from "bun:test";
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
import { JobFailure } from "./driver.ts";
import { IncusDriver, reclaimWaitMs, vmName } from "./incus.ts";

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
  instances: { name: string; config: Record<string, string> }[],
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
