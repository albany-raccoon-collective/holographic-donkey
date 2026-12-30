import { describe, expect, test } from "bun:test";
import {
  ErrorCodeSchema,
  FORGOT_HOST_MESSAGE,
  ForgetHostRequestSchema,
  ForgetHostResponseSchema,
  ForgetHostToolInputSchema,
  ForgetHostToolResultSchema,
  HOST_FORGOTTEN_KIND,
  ThreadNoticeSchema,
} from "./index.ts";

describe("forget a host (#1006)", () => {
  test("the route takes an empty body, and drops an unknown field", () => {
    expect(ForgetHostRequestSchema.parse({})).toEqual({});
    expect(ForgetHostRequestSchema.parse({ extra: 1 })).toEqual({});
  });

  test("the answer has the husk and turn counts", () => {
    expect(ForgetHostResponseSchema.parse({ husks: 2, turns: 1 })).toEqual({
      husks: 2,
      turns: 1,
    });
    // A second forget of the same host answers 0 and 0.
    expect(ForgetHostResponseSchema.parse({ husks: 0, turns: 0 })).toEqual({
      husks: 0,
      turns: 0,
    });
  });

  test("the answer refuses a missing, negative, or fractional count", () => {
    for (const bad of [
      {},
      { husks: 1 },
      { turns: 1 },
      { husks: -1, turns: 0 },
      { husks: 0, turns: -1 },
      { husks: 1.5, turns: 0 },
      { husks: 0, turns: 0.5 },
      { husks: "1", turns: 0 },
    ]) {
      expect(ForgetHostResponseSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("the answer is strict: a field that the server must not send fails", () => {
    expect(
      ForgetHostResponseSchema.safeParse({ husks: 0, turns: 0, hostId: "h1" })
        .success,
    ).toBe(false);
  });

  test("the tool input takes a host id, and drops an unknown field", () => {
    expect(ForgetHostToolInputSchema.parse({ hostId: "host-1" })).toEqual({
      hostId: "host-1",
    });
    expect(
      ForgetHostToolInputSchema.parse({ hostId: "host-1", force: true }),
    ).toEqual({ hostId: "host-1" });
  });

  test("the tool input refuses a missing, empty, or long host id", () => {
    for (const bad of [
      {},
      { hostId: "" },
      { hostId: 1 },
      { hostId: "h".repeat(129) },
      { id: "host-1" },
    ]) {
      expect(ForgetHostToolInputSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("the tool result has the shape of the route's answer", () => {
    expect(ForgetHostToolResultSchema.parse({ husks: 3, turns: 2 })).toEqual({
      husks: 3,
      turns: 2,
    });
    expect(ForgetHostToolResultSchema.safeParse({ husks: 3 }).success).toBe(
      false,
    );
  });

  test("host-connected is an error code", () => {
    expect(ErrorCodeSchema.parse("host-connected")).toBe("host-connected");
  });

  test("the notice has the forget message and kind", () => {
    expect(FORGOT_HOST_MESSAGE).toBe(
      "An admin forgot the husk's host. Work that was not pushed is lost.",
    );
    expect(HOST_FORGOTTEN_KIND).toBe("host-forgotten");
    const notice = {
      message: FORGOT_HOST_MESSAGE,
      kind: HOST_FORGOTTEN_KIND,
      at: "2026-12-30T00:00:00.000Z",
    };
    expect(ThreadNoticeSchema.parse(notice)).toEqual(notice);
  });
});
