import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "./config.ts";
import { TEST_TOKEN } from "./test/fake-hd.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-peer-config-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function file(value: unknown, mode = 0o600) {
  const path = join(dir, "config.json");
  writeFileSync(
    path,
    typeof value === "string" ? value : JSON.stringify(value),
  );
  chmodSync(path, mode);
  return path;
}

const good = { url: "https://hd.lan/", token: TEST_TOKEN };

test("reads a config of mode 0600", () => {
  expect(loadConfig(file(good))).toEqual({
    url: "https://hd.lan",
    token: TEST_TOKEN,
    channel: true,
  });
  expect(loadConfig(file({ ...good, channel: false })).channel).toBe(false);
});

for (const mode of [0o644, 0o640, 0o604, 0o700, 0o400, 0o660]) {
  test(`refuses mode ${mode.toString(8)}`, () => {
    expect(() => loadConfig(file(good, mode))).toThrow(ConfigError);
  });
}

test("refuses a directory and a missing file", () => {
  const sub = join(dir, "sub");
  mkdirSync(sub, { mode: 0o600 });
  expect(() => loadConfig(sub)).toThrow("not a regular file");
  expect(() => loadConfig(join(dir, "none.json"))).toThrow(ConfigError);
});

test("reads the CA file", () => {
  const ca = join(dir, "ca.pem");
  writeFileSync(ca, "-----BEGIN CERTIFICATE-----\nx\n");
  expect(loadConfig(file({ ...good, caFile: ca })).ca).toContain("BEGIN");
  expect(() =>
    loadConfig(file({ ...good, caFile: join(dir, "no.pem") })),
  ).toThrow("caFile");
});

test("refuses http, except on this machine", () => {
  expect(() => loadConfig(file({ ...good, url: "http://hd.lan" }))).toThrow(
    "https",
  );
  expect(loadConfig(file({ ...good, url: "http://127.0.0.1:8080" })).url).toBe(
    "http://127.0.0.1:8080",
  );
});

test("an error never shows the token", () => {
  const cases = [
    `{"token": "${TEST_TOKEN}",`,
    { ...good, url: "nope" },
    { ...good, token: `${TEST_TOKEN}x` },
    { ...good, other: TEST_TOKEN },
  ];
  for (const value of cases) {
    let message = "";
    try {
      loadConfig(file(value));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(TEST_TOKEN.slice(8));
  }
});

test("refuses a token that is not a peer token", () => {
  expect(() =>
    loadConfig(file({ ...good, token: `hd_mcp_${"t".repeat(43)}` })),
  ).toThrow("token");
});
