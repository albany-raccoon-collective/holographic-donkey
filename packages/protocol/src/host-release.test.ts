import { describe, expect, test } from "bun:test";
import {
  AutoUpdateInfoSchema,
  HOST_RELEASE_ENDPOINT,
  type HostAutoUpdateReport,
  HostAutoUpdateReportSchema,
  HostInfoSchema,
  type HostRelease,
  HostReleaseSchema,
  PROTOCOL_VERSION,
} from "./index.ts";

const release: HostRelease = {
  commit: "010e428a1b2c3d4e5f60718293a4b5c6d7e8f901",
  runningTurns: 2,
  registration: "accepted",
};

describe("HostReleaseSchema (#672)", () => {
  test("valid examples parse", () => {
    expect(HostReleaseSchema.parse(release)).toEqual(release);
    for (const registration of [
      "accepted",
      "refused-protocol",
      "none",
    ] as const) {
      const body = { commit: null, runningTurns: 0, registration };
      expect(HostReleaseSchema.parse(body)).toEqual(body);
    }
  });

  test("an uppercase, short, or long SHA fails", () => {
    for (const commit of [
      release.commit?.toUpperCase(),
      "010e428",
      `${release.commit}0`,
      "g10e428a1b2c3d4e5f60718293a4b5c6d7e8f901",
      "",
    ]) {
      expect(HostReleaseSchema.safeParse({ ...release, commit }).success).toBe(
        false,
      );
    }
  });

  test("a negative or fractional count fails", () => {
    for (const runningTurns of [-1, 1.5]) {
      expect(
        HostReleaseSchema.safeParse({ ...release, runningTurns }).success,
      ).toBe(false);
    }
  });

  test("an unknown registration fails", () => {
    expect(
      HostReleaseSchema.safeParse({ ...release, registration: "refused" })
        .success,
    ).toBe(false);
  });

  test("a missing field fails", () => {
    for (const key of ["commit", "runningTurns", "registration"] as const) {
      const { [key]: _, ...rest } = release;
      expect(HostReleaseSchema.safeParse(rest).success).toBe(false);
    }
  });

  test("an extra field passes, so a reader ignores fields that come later", () => {
    const parsed = HostReleaseSchema.parse({ ...release, later: "field" });
    expect(parsed).toEqual(release);
  });

  test("the route and PROTOCOL_VERSION stay as decided", () => {
    expect(HOST_RELEASE_ENDPOINT).toEqual({
      method: "GET",
      path: "/hosts/release",
    });
    expect(PROTOCOL_VERSION).toBe(19);
  });
});

describe("HostAutoUpdateReportSchema (#701)", () => {
  const report: HostAutoUpdateReport = {
    on: true,
    lastCheck: "2026-12-23T10:00:00Z",
    lastResult: "up to date",
    failed: null,
    deployedCommit: "0963b9d4c1e2f3a4b5c6d7e8f90a1b2c3d4e5f60",
  };
  const failed = {
    ...report,
    on: false,
    failed: {
      at: "2026-12-23T10:01:00Z",
      reason: "The services do not answer.",
    },
  };
  const ok = (value: unknown) =>
    HostAutoUpdateReportSchema.safeParse(value).success;

  test("a valid report parses, also with nulls and a failure", () => {
    expect(HostAutoUpdateReportSchema.parse(report)).toEqual(report);
    expect(HostAutoUpdateReportSchema.parse(failed)).toEqual(failed);
    const empty = {
      on: false,
      lastCheck: null,
      lastResult: null,
      failed: { at: null, reason: "x" },
      deployedCommit: null,
    };
    expect(HostAutoUpdateReportSchema.parse(empty)).toEqual(empty);
  });

  test("it has the fields of AutoUpdateInfoSchema and deployedCommit", () => {
    const { deployedCommit: _, ...info } = failed;
    expect(AutoUpdateInfoSchema.safeParse(info).success).toBe(true);
    expect(Object.keys(HostAutoUpdateReportSchema.shape).sort()).toEqual(
      [...Object.keys(AutoUpdateInfoSchema.shape), "deployedCommit"].sort(),
    );
    expect(ok(info)).toBe(false);
  });

  test("an unknown key fails, also in failed", () => {
    expect(ok({ ...report, extra: 1 })).toBe(false);
    expect(ok({ ...failed, failed: { ...failed.failed, extra: 1 } })).toBe(
      false,
    );
  });

  test("a bad SHA fails", () => {
    for (const deployedCommit of [
      report.deployedCommit?.toUpperCase(),
      "0963b9d",
      `${report.deployedCommit}0`,
      "",
    ]) {
      expect(ok({ ...report, deployedCommit })).toBe(false);
    }
  });

  test("a text over 1000 characters fails, and 1000 passes", () => {
    const text = (n: number) => "x".repeat(n);
    expect(ok({ ...report, lastResult: text(1000) })).toBe(true);
    expect(ok({ ...report, lastResult: text(1001) })).toBe(false);
    expect(ok({ ...failed, failed: { at: null, reason: text(1000) } })).toBe(
      true,
    );
    expect(ok({ ...failed, failed: { at: null, reason: text(1001) } })).toBe(
      false,
    );
  });

  test("a missing field or a bad time fails", () => {
    for (const key of Object.keys(report)) {
      const { [key as keyof typeof report]: _, ...rest } = report;
      expect(ok(rest)).toBe(false);
    }
    expect(ok({ ...report, lastCheck: "yesterday" })).toBe(false);
  });

  test("HostInfoSchema parses with autoUpdate null, absent, and a report", () => {
    const host = {
      id: "host-a",
      connected: true,
      connectedSince: "2026-12-23T09:00:00Z",
      registration: "accepted" as const,
      capacity: null,
      husks: 0,
    };
    expect(HostInfoSchema.parse({ ...host, autoUpdate: null })).toEqual({
      ...host,
      autoUpdate: null,
    });
    expect(HostInfoSchema.parse(host)).toEqual(host);
    const withReport = {
      ...host,
      autoUpdate: { report, receivedAt: "2026-12-23T10:00:05Z" },
    };
    expect(HostInfoSchema.parse(withReport)).toEqual(withReport);
    for (const autoUpdate of [
      { report },
      { receivedAt: "2026-12-23T10:00:05Z" },
      { report: { ...report, extra: 1 }, receivedAt: "2026-12-23T10:00:05Z" },
      { report, receivedAt: "yesterday" },
      { report, receivedAt: "2026-12-23T10:00:05Z", extra: 1 },
    ]) {
      expect(HostInfoSchema.safeParse({ ...host, autoUpdate }).success).toBe(
        false,
      );
    }
  });

  test("HostInfoSchema needs registration, and takes only the three values (#733)", () => {
    const host = {
      id: "host-a",
      connected: false,
      connectedSince: null,
      capacity: null,
      husks: 0,
    };
    for (const registration of [
      "accepted",
      "refused-protocol",
      "none",
    ] as const) {
      expect(HostInfoSchema.parse({ ...host, registration })).toEqual({
        ...host,
        registration,
      });
    }
    expect(HostInfoSchema.safeParse(host).success).toBe(false);
    expect(
      HostInfoSchema.safeParse({ ...host, registration: "refused" }).success,
    ).toBe(false);
  });

  test("PROTOCOL_VERSION stays 19", () => {
    expect(PROTOCOL_VERSION).toBe(19);
  });
});
