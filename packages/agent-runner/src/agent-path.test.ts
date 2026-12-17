import { expect, test } from "bun:test";
import {
  AGENT_PATH_MAX_LENGTH,
  fallbackPath,
  parseAgentPath,
} from "./agent-path.ts";

test("parseAgentPath() takes only absolute folders separated by `:`", () => {
  for (const path of [
    "/usr/bin",
    "/home/husk/.bun/bin:/usr/local/bin:/usr/bin:/bin",
    "/a b/with space:/x",
  ]) {
    expect(parseAgentPath(path)).toBe(path);
  }
  for (const path of [
    "",
    // An empty folder, at the start, in the middle, or at the end, means
    // the current folder.
    ":/usr/bin",
    "/usr/bin::/bin",
    "/usr/bin:",
    "bin:/usr/bin",
    "~/.bun/bin:/usr/bin",
    "$HOME/.bun/bin",
    // Output of an rc file around or after the PATH.
    "/usr/bin\nwelcome",
    "/usr/bin\r",
    "/usr/\x1b[0mbin",
    "/usr/bin\0/bin",
  ]) {
    expect(parseAgentPath(path)).toBeUndefined();
  }
  const longest = `/${"a".repeat(AGENT_PATH_MAX_LENGTH - 1)}`;
  expect(parseAgentPath(longest)).toBe(longest);
  expect(parseAgentPath(`${longest}b`)).toBeUndefined();
  // The limit is in UTF-8 bytes, as the runner's file size check is: "é" is
  // 2 bytes, so this is 8193 bytes in 4097 characters.
  const wide = `/${"é".repeat(AGENT_PATH_MAX_LENGTH / 2)}`;
  expect(wide.length).toBeLessThan(AGENT_PATH_MAX_LENGTH);
  expect(parseAgentPath(wide)).toBeUndefined();
  expect(parseAgentPath(wide.slice(0, -1))).toBe(wide.slice(0, -1));
});

test("fallbackPath() keeps the runner's PATH first, then adds the fixed folders in the home", () => {
  expect(fallbackPath("/usr/local/bin:/usr/bin", "/home/husk")).toBe(
    "/usr/local/bin:/usr/bin:/home/husk/.local/bin:/home/husk/.bun/bin:/home/husk/.cargo/bin:/home/husk/go/bin",
  );
  expect(fallbackPath(undefined, "/home/husk")).toBe(
    "/home/husk/.local/bin:/home/husk/.bun/bin:/home/husk/.cargo/bin:/home/husk/go/bin",
  );
});
