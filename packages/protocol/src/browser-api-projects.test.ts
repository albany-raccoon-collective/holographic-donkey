import { describe, expect, test } from "bun:test";
import { UpdateProjectToolInputSchema } from "./index.ts";

describe("update_project input (#790)", () => {
  test("takes the project and an optional husk size", () => {
    const size = { cpus: 8, memoryMiB: 16_384, diskGiB: 40 };
    expect(
      UpdateProjectToolInputSchema.parse({ projectId: "p1", huskSize: size }),
    ).toEqual({ projectId: "p1", huskSize: size });
    expect(UpdateProjectToolInputSchema.parse({ projectId: "p1" })).toEqual({
      projectId: "p1",
    });
  });

  test("refuses a size under the limits of PATCH, and other fields", () => {
    for (const huskSize of [
      { cpus: 0, memoryMiB: 4096, diskGiB: 20 },
      { cpus: 2, memoryMiB: 255, diskGiB: 20 },
      { cpus: 2, memoryMiB: 4096, diskGiB: 0 },
      { cpus: 1.5, memoryMiB: 4096, diskGiB: 20 },
      { cpus: 2, memoryMiB: 4096 },
    ]) {
      expect(
        UpdateProjectToolInputSchema.safeParse({ projectId: "p1", huskSize })
          .success,
      ).toBe(false);
    }
    expect(
      UpdateProjectToolInputSchema.safeParse({
        projectId: "p1",
        repo: "owner/other",
      }).success,
    ).toBe(false);
    expect(UpdateProjectToolInputSchema.safeParse({}).success).toBe(false);
  });
});
