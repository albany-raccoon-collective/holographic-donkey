import { describe, expect, test } from "bun:test";
import {
  HOST_RELEASE_ENDPOINT,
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
    expect(PROTOCOL_VERSION).toBe(17);
  });
});
