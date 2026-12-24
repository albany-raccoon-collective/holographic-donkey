import { expect, test } from "bun:test";
import { channelEvent, oneLine, safeMeta } from "./meta.ts";
import { testMessage } from "./test/fake-hd.ts";

test("a meta key with a hyphen or another character never goes out", () => {
  expect(
    safeMeta({
      ok_key: "a",
      "from-thread": "b",
      "a.b": "c",
      "": "d",
      "x y": "e",
      Key9: "f",
    }),
  ).toEqual({ ok_key: "a", Key9: "f" });
});

test("a value with control, line, and bidi characters is one line", () => {
  expect(oneLine("a\nb\r\nc\td\u0085e f\u202Eg\u2066h\u0000i")).toBe(
    "a b c d e f g h i",
  );
  expect(oneLine("\n  title  \n")).toBe("title");
});

test("each meta value is one line, also the ones that are not the title", () => {
  const event = channelEvent(
    testMessage("m\n1", { senderUsername: "ce\nce", repo: "r x" }),
  );
  expect(event.meta.message_id).toBe("m 1");
  expect(event.meta.sender_user).toBe("ce ce");
  expect(event.meta.project).toBe("r x");
});

test("cut text from HD is marked", () => {
  const event = channelEvent({ ...testMessage("m1"), cut: true });
  expect(event.meta.cut).toBe("true");
  expect(channelEvent(testMessage("m2")).meta.cut).toBeUndefined();
});
