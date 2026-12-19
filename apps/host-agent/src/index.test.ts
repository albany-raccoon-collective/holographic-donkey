import { expect, test } from "bun:test";
import { join } from "node:path";
import { backupLimitBytes, runningHusks } from "./index.ts";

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
});
