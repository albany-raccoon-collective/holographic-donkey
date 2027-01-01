import { expect, test } from "bun:test";
import {
  CONTEXT_SIZE_TOKENS,
  DEFAULT_SEED_MAX_TOKENS,
  NEW_TURN_MARGIN_TOKENS,
  seedMaxTokensFor,
} from "./context-limits.ts";

test("each alias and harness gets its context size minus the margin", () => {
  for (const [harness, sizes] of Object.entries(CONTEXT_SIZE_TOKENS)) {
    for (const [alias, size] of Object.entries(sizes)) {
      const limit = seedMaxTokensFor(harness, alias);
      expect(limit).toBe(size - NEW_TURN_MARGIN_TOKENS);
      expect(limit).toBeLessThan(size);
    }
  }
  expect(seedMaxTokensFor("claude-code", "opus")).toBe(150_000);
  expect(seedMaxTokensFor("claude-code", "sonnet")).toBe(150_000);
  expect(seedMaxTokensFor("claude-code", "haiku")).toBe(150_000);
});

test("a null, missing, or unknown model or harness gets the default", () => {
  expect(seedMaxTokensFor("claude-code", null)).toBe(DEFAULT_SEED_MAX_TOKENS);
  expect(seedMaxTokensFor("claude-code", undefined)).toBe(
    DEFAULT_SEED_MAX_TOKENS,
  );
  expect(seedMaxTokensFor("claude-code", "gpt")).toBe(DEFAULT_SEED_MAX_TOKENS);
  expect(seedMaxTokensFor("claude-code", "toString")).toBe(
    DEFAULT_SEED_MAX_TOKENS,
  );
  expect(seedMaxTokensFor("nope", "opus")).toBe(DEFAULT_SEED_MAX_TOKENS);
  expect(seedMaxTokensFor("constructor", "opus")).toBe(DEFAULT_SEED_MAX_TOKENS);
});
