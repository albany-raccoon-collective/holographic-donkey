import { expect, test } from "bun:test";
import {
  MESSAGE_TEXT_MAX,
  PASSWORD_MAX,
  PASSWORD_MIN,
  passwordLengthProblem,
  THREAD_TITLE_MAX,
} from "./limits.ts";

test("the title and message limits come from the shared schemas", () => {
  expect(THREAD_TITLE_MAX).toBe(200);
  expect(MESSAGE_TEXT_MAX).toBe(100_000);
});

test("the password length counts code points after NFC, as the server does", () => {
  expect([PASSWORD_MIN, PASSWORD_MAX]).toEqual([12, 128]);
  const short = "Use at least 12 characters.";
  const long = "Use at most 128 characters.";
  // 11 emoji are 22 UTF-16 units, so the browser's minLength takes them.
  expect(passwordLengthProblem("😀".repeat(11))).toBe(short);
  expect(passwordLengthProblem("😀".repeat(12))).toBeUndefined();
  // 128 emoji are 256 UTF-16 units, so maxLength={128} refuses them.
  expect(passwordLengthProblem("😀".repeat(128))).toBeUndefined();
  expect(passwordLengthProblem("😀".repeat(129))).toBe(long);
  // "e" and a combining accent are one code point after NFC.
  expect(passwordLengthProblem("e\u0301".repeat(11))).toBe(short);
  expect(passwordLengthProblem("e\u0301".repeat(128))).toBeUndefined();
  expect(passwordLengthProblem("a".repeat(11))).toBe(short);
  expect(passwordLengthProblem("a".repeat(12))).toBeUndefined();
  expect(passwordLengthProblem("")).toBe(short);
});
