import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  backupLimitBytes,
  buildReserveGiB,
  incusDriverOptions,
  instanceKind,
  runningHusks,
} from "./index.ts";

test("HD_BACKUP_LIMIT_MIB sets the backup limit in MiB, with 100 MiB when it is not set", () => {
  expect(backupLimitBytes(undefined)).toBe(100 * 1024 * 1024);
  expect(backupLimitBytes("")).toBe(100 * 1024 * 1024);
  expect(backupLimitBytes("1")).toBe(1024 * 1024);
  expect(backupLimitBytes("250")).toBe(250 * 1024 * 1024);
  expect(backupLimitBytes("1024")).toBe(1024 * 1024 * 1024);
});

test("HD_BACKUP_LIMIT_MIB refuses a value that is not a whole number from 1 to 1024", () => {
  for (const value of ["0", "1025", "ten", "1.5", "-1", "1e2", " 5", "0100"]) {
    expect(() => backupLimitBytes(value)).toThrow(
      `HD_BACKUP_LIMIT_MIB must be a whole number from 1 to 1024, not '${value}'.`,
    );
  }
});

test("HD_RUNNING_HUSKS gives the running count, and no value gives no count", () => {
  expect(runningHusks(undefined)).toBeUndefined();
  expect(runningHusks("")).toBeUndefined();
  expect(runningHusks("1")).toBe(1);
  expect(runningHusks("12")).toBe(12);
  expect(runningHusks("999999")).toBe(999999);
  for (const value of ["0", "1000000", "two", "1.5", "-1", " 3", "03"]) {
    expect(() => runningHusks(value)).toThrow(
      `HD_RUNNING_HUSKS must be a whole number from 1 to 999999, not '${value}'.`,
    );
  }
});

const run = (env: Record<string, string>) =>
  Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "index.ts"),
      "run",
      "--url",
      "wss://hd-control.internal:8443/hosts/connect",
      "--host-id",
      "chocolate",
      "--host-token-file",
      "/nonexistent/host-token",
    ],
    { env: { PATH: process.env.PATH ?? "", ...env } },
  );

test("run does not start with a bad HD_BACKUP_LIMIT_MIB or HD_RUNNING_HUSKS", () => {
  const r = run({ HD_BACKUP_LIMIT_MIB: "1025" });
  expect(r.exitCode).toBe(2);
  expect(r.stderr.toString()).toContain(
    "HD_BACKUP_LIMIT_MIB must be a whole number from 1 to 1024, not '1025'.",
  );
  const bad = run({ HD_RUNNING_HUSKS: "0" });
  expect(bad.exitCode).toBe(2);
  expect(bad.stderr.toString()).toContain(
    "HD_RUNNING_HUSKS must be a whole number from 1 to 999999, not '0'.",
  );
  const reserve = run({ HD_BUILD_RESERVE_GIB: "1025" });
  expect(reserve.exitCode).toBe(2);
  expect(reserve.stderr.toString()).toContain(
    "HD_BUILD_RESERVE_GIB must be a whole number from 0 to 1024, not '1025'.",
  );
});

test("HD_BUILD_RESERVE_GIB sets the build reserve in GiB, with 12 GiB when it is not set (#768)", () => {
  expect(buildReserveGiB(undefined)).toBe(12);
  expect(buildReserveGiB("")).toBe(12);
  expect(buildReserveGiB("0")).toBe(0);
  expect(buildReserveGiB("20")).toBe(20);
  expect(buildReserveGiB("1024")).toBe(1024);
  for (const value of ["-1", "1025", "1.5", "012", "12GiB", " 12", "abc"]) {
    expect(() => buildReserveGiB(value)).toThrow(
      `HD_BUILD_RESERVE_GIB must be a whole number from 0 to 1024, not '${value}'.`,
    );
  }
});

test("the Incus driver gets the build reserve from HD_BUILD_RESERVE_GIB (#768)", () => {
  expect(incusDriverOptions("p", undefined, {})).toEqual({
    project: "p",
    kind: "vm",
    base: undefined,
    buildReserveGiB: 12,
  });
  expect(
    incusDriverOptions("p", "base-a", {
      HD_BASE_VM: "base-b",
      HD_BUILD_RESERVE_GIB: "20",
    }),
  ).toEqual({ project: "p", kind: "vm", base: "base-a", buildReserveGiB: 20 });
  expect(
    incusDriverOptions("p", undefined, { HD_BASE_VM: "base-b" }).base,
  ).toBe("base-b");
});

test("--instance-kind and HD_INSTANCE_KIND set the kind, with vm when neither is set (#56 D1)", () => {
  expect(instanceKind(undefined)).toBe("vm");
  expect(instanceKind("")).toBe("vm");
  expect(instanceKind("vm")).toBe("vm");
  expect(instanceKind("container")).toBe("container");
  for (const value of ["lxc", "VM", "Container", " vm", "virtual-machine"]) {
    expect(() => instanceKind(value)).toThrow(
      `The instance kind must be vm or container, not '${value}'.`,
    );
  }
  const env = { HD_INSTANCE_KIND: "container" };
  expect(incusDriverOptions("p", undefined, env).kind).toBe("container");
  // The flag wins over the environment.
  expect(incusDriverOptions("p", undefined, env, "vm").kind).toBe("vm");
  expect(() =>
    incusDriverOptions("p", undefined, { HD_INSTANCE_KIND: "x" }),
  ).toThrow("The instance kind must be vm or container, not 'x'.");
});

const stubDir = mkdtempSync(join(tmpdir(), "index-incus-stub-"));
afterAll(() => rmSync(stubDir, { recursive: true, force: true }));

test("run does not start with a bad instance kind", () => {
  const r = run({ HD_INSTANCE_KIND: "lxc" });
  expect(r.exitCode).toBe(2);
  expect(r.stderr.toString()).toContain(
    "The instance kind must be vm or container, not 'lxc'.",
  );
});

test("run as container does not start on a dir pool, and says what to change, before it reads the host token (#56 D5)", () => {
  // A stub incus on PATH: a restricted project, and a dir pool.
  writeFileSync(
    join(stubDir, "incus"),
    `#!/bin/sh
case "$*" in
  *"/1.0/projects/"*) echo '{"config":{"restricted":"true"}}' ;;
  *"/profiles/default"*) echo '{"devices":{"root":{"type":"disk","path":"/","pool":"default"}}}' ;;
  *"/storage-pools/default"*) echo '{"driver":"dir"}' ;;
  *) exit 1 ;;
esac
`,
  );
  chmodSync(join(stubDir, "incus"), 0o755);
  const r = run({
    HD_INSTANCE_KIND: "container",
    PATH: `${stubDir}:${process.env.PATH ?? ""}`,
  });
  expect(r.exitCode).toBe(1);
  const stderr = r.stderr.toString();
  expect(stderr).toContain(
    "The host agent does not run container husks here: the storage pool default of the default profile's root disk uses the dir driver",
  );
  expect(stderr).not.toContain("host-token");
});
