import { expect, test } from "bun:test";
import {
  JSON_ESCAPE_DEPTH,
  MASKED,
  MIN_MASKED_LENGTH,
  maskSkips,
  SERVER_MASK,
  SETUP_OUTPUT_MASK,
  SecretMask,
  valueParts,
} from "./secret-mask.ts";

test("maskSkips skips short values, space-padded short values, and common words", () => {
  expect(MIN_MASKED_LENGTH).toBe(8);
  for (const skipped of [
    "",
    "1234567", // 7 characters
    "  x7k2  ", // end spaces do not count
    "        ", // only spaces
    "🔑🔑🔑🔑", // 4 characters, 8 UTF-16 units
    "password",
    "PassWord", // any case
    "  12345678  ", // common word with spaces
  ]) {
    expect(maskSkips(skipped)).toBe(true);
  }
  for (const kept of [
    "k7x2-q9z", // 8 characters
    "🔑🔑🔑🔑🔑🔑🔑🔑", // 8 characters
    "probe-project-value-not-real",
    "passw0rd-extra",
  ]) {
    expect(maskSkips(kept)).toBe(false);
  }
});

test("valueParts returns the value alone for one line, and the value plus each line for more than one", () => {
  expect(valueParts("single-line-not-real")).toEqual(["single-line-not-real"]);
  expect(valueParts("line-one\nline-two")).toEqual([
    "line-one\nline-two",
    "line-one",
    "line-two",
  ]);
  expect(valueParts("line-one\r\nline-two")).toEqual([
    "line-one\r\nline-two",
    "line-one",
    "line-two",
  ]);
});

test("SETUP_OUTPUT_MASK keeps host-agent behavior (#98)", () => {
  const key = "-----BEGIN KEY-----\n\nline-two-not-real\n-----END KEY-----";
  const crlf = "crlf-line-1-not-real\r\ncrlf-line-2-not-real";
  const mask = new SecretMask(
    [
      { name: "EMPTY", value: "" },
      { name: "SHORT", value: "ab" },
      { name: "COMMON", value: "password" },
      { name: "SPACES", value: "   " },
      { name: "PADDED", value: "  padded-not-real  " },
      { name: "REGEX", value: "a+b(c)[d].*$^\\?" },
      { name: "PART", value: "tok" },
      { name: "FULL", value: "tok-longer-not-real" },
      { name: "DEPLOY_KEY", value: key },
      { name: "CRLF_KEY", value: crlf },
      { name: "QUOTED", value: 'say "hi"\\bye' },
    ],
    SETUP_OUTPUT_MASK,
  );

  // Names are included; short values, common words, and space-only values are masked.
  expect(mask.text("ab password   x")).toBe(
    "[secret SHORT] [secret COMMON][secret SPACES]x",
  );
  // Blank lines inside a multi-line value do not mask single spaces.
  expect(mask.text("a b c")).toBe("a b c");
  // End spaces are not trimmed.
  expect(mask.text("padded-not-real and:  padded-not-real  !")).toBe(
    "padded-not-real and:[secret PADDED]!",
  );
  // Longest first in one pass, and regex characters stay literal.
  expect(mask.text("tok-longer-not-real and tok and a+b(c)[d].*$^\\?")).toBe(
    "[secret FULL] and [secret PART] and [secret REGEX]",
  );
  // Multi-line values mask both the full value and each line (LF and CRLF).
  expect(mask.text(`line: line-two-not-real\nfull: ${key}`)).toBe(
    "line: [secret DEPLOY_KEY]\nfull: [secret DEPLOY_KEY]",
  );
  expect(
    mask.text("first: crlf-line-1-not-real\nsecond: crlf-line-2-not-real"),
  ).toBe("first: [secret CRLF_KEY]\nsecond: [secret CRLF_KEY]");
  // JSON-escaped text is not matched when jsonEscapes is false.
  const escaped = JSON.stringify('say "hi"\\bye').slice(1, -1);
  expect(mask.text(escaped)).toBe(escaped);
});

test("SERVER_MASK keeps server turn-event behavior (#91)", () => {
  const projectValue = "probe-project-value-not-real";
  const personalValue =
    "probe 'personal' line-one not-real\r\n  \"probe\\line-two\" not-real\r\nshort\r\npassword";
  const [lineOne, indented] = personalValue.split("\r\n") as [string, string];
  const lineTwo = indented.trim();
  const numberValue = "8675309123";
  const shortValue = "pr0be!";

  const mask = new SecretMask(
    [
      { name: "PROJECT_TOKEN", value: projectValue },
      { name: "PROJECT_NUMBER", value: numberValue },
      { name: "SSH_KEY", value: personalValue },
      { name: "SHORT", value: shortValue },
      { name: "COMMON", value: "PassWord" },
    ],
    SERVER_MASK,
  );

  // Uses MASKED without names, skips short values and common words, and trims lines.
  expect(
    mask.text(
      `PROJECT_TOKEN=${projectValue}\nSSH_KEY="${personalValue}"\nSHORT=${shortValue}\nPassWord\nshort\n${lineOne} then ${lineTwo}`,
    ),
  ).toBe(
    `PROJECT_TOKEN=${MASKED}\nSSH_KEY="${MASKED}"\nSHORT=${shortValue}\nPassWord\nshort\n${MASKED} then ${MASKED}`,
  );

  // Escaped in JSON strings up to JSON_ESCAPE_DEPTH, and not deeper.
  let escaped = lineTwo;
  for (let depth = 1; depth <= JSON_ESCAPE_DEPTH; depth++) {
    escaped = JSON.stringify(escaped).slice(1, -1);
    expect(mask.text(`d${depth}:${escaped}`)).toBe(`d${depth}:${MASKED}`);
  }
  const tooDeep = JSON.stringify(escaped).slice(1, -1);
  expect(mask.text(tooDeep)).toBe(tooDeep);

  // json() walks strings, keys, arrays, and numbers.
  const input: Record<string, unknown> = {
    command: JSON.stringify(
      JSON.stringify({ key: personalValue, token: projectValue }),
    ),
    [projectValue]: [lineOne, lineTwo, shortValue],
    count: Number(numberValue),
    plainCount: 42,
    flag: true,
    empty: null,
  };
  expect(mask.json(input)).toEqual({
    command: JSON.stringify(JSON.stringify({ key: MASKED, token: MASKED })),
    [MASKED]: [MASKED, MASKED, shortValue],
    count: MASKED,
    plainCount: 42,
    flag: true,
    empty: null,
  });
});

test("an empty or all-skipped mask leaves text and JSON unchanged", () => {
  const empty = new SecretMask([], SETUP_OUTPUT_MASK);
  expect(empty.text("hello")).toBe("hello");
  const skipped = new SecretMask(
    [
      { name: "SHORT", value: "1234567" },
      { name: "COMMON", value: "password" },
    ],
    SERVER_MASK,
  );
  const value = { a: "1234567", b: 1234567 };
  expect(skipped.text("password 1234567")).toBe("password 1234567");
  expect(skipped.json(value)).toBe(value);
});
