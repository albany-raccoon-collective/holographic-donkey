// The map of `.mcp.json` for the opencode harness (#1156).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IntegrationNameSchema } from "@holographic-donkey/protocol";
import {
  capMcpJsonNotices,
  expandMcpValue,
  MCP_JSON_BAD_FILE_NOTICE,
  MCP_JSON_MAX_BYTES,
  MCP_JSON_MAX_NOTICES,
  mapMcpEntry,
  mcpJsonSkipNotice,
  readMcpJson,
  reservedMcpName,
} from "./opencode-mcp-json.ts";
import { OPENCODE_TURN_SERVERS } from "./opencode-plugin.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-mcp-json-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("${VAR} and ${VAR:-default} expand as Claude Code does", () => {
  const env = { A: "a", EMPTY: "" };
  expect(expandMcpValue("${A}", env)).toBe("a");
  expect(expandMcpValue("x${A}y${A}", env)).toBe("xaya");
  expect(expandMcpValue("${B:-dflt}", env)).toBe("dflt");
  expect(expandMcpValue("${A:-dflt}", env)).toBe("a");
  expect(expandMcpValue("${B}", env)).toBe("");
  expect(expandMcpValue("${EMPTY:-dflt}", env)).toBe("");
  expect(expandMcpValue("$A ${", env)).toBe("$A ${");
  // No value comes from the prototype of the object.
  expect(expandMcpValue("${toString}", env)).toBe("");
});

test("the reserved names are hd, each integration, and such a name plus _, in opencode's form of the name", () => {
  for (const name of OPENCODE_TURN_SERVERS) {
    expect(reservedMcpName(name)).toBe(true);
    expect(reservedMcpName(`${name}_x`)).toBe(true);
    expect(reservedMcpName(`${name}x`)).toBe(false);
    expect(reservedMcpName(`${name}-x`)).toBe(false);
  }
  expect(IntegrationNameSchema.options.every(reservedMcpName)).toBe(true);
  // opencode makes each other character `_`, so these names give `hd_` tools.
  expect(reservedMcpName("hd.x")).toBe(true);
  expect(reservedMcpName("hd x")).toBe(true);
  expect(reservedMcpName("HD")).toBe(true);
  expect(reservedMcpName("Amp_y")).toBe(true);
  expect(reservedMcpName("x_hd")).toBe(false);
});

test("an entry that does not map gives its reason", () => {
  expect(mapMcpEntry("x", {})).toEqual({
    reason: "the entry is not an object",
  });
  expect(mapMcpEntry({ command: "x", args: [1] }, {})).toEqual({
    reason: "args is not a list of strings",
  });
  expect(mapMcpEntry({ command: "x", env: { A: 1 } }, {})).toEqual({
    reason: "env is not a map of strings",
  });
  expect(mapMcpEntry({ type: "http" }, {})).toEqual({
    reason: "an http server needs a url",
  });
  expect(mapMcpEntry({ type: "sse", url: "u", headers: ["x"] }, {})).toEqual({
    reason: "headers is not a map of strings",
  });
});

test("a notice names the server with no control characters, and at most 100 characters of it", () => {
  expect(mcpJsonSkipNotice("a\nb", "r")).toBe(
    'The MCP server "a?b" of .mcp.json is not loaded: r.',
  );
  expect(mcpJsonSkipNotice("n".repeat(500), "r")).toContain(
    `"${"n".repeat(100)}"`,
  );
});

test("no .mcp.json gives nothing; an empty name is skipped", () => {
  expect(readMcpJson(dir, {})).toEqual({ servers: [], notices: [] });
  writeFileSync(
    join(dir, ".mcp.json"),
    JSON.stringify({ mcpServers: { "": { command: "x" } } }),
  );
  expect(readMcpJson(dir, {}).notices).toEqual([
    mcpJsonSkipNotice("", "the name is empty"),
  ]);
});

test("a FIFO, a folder, or a too large .mcp.json gives the bad-file notice with no wait", () => {
  const bad = { servers: [], notices: [MCP_JSON_BAD_FILE_NOTICE] };
  expect(spawnSync("mkfifo", [join(dir, ".mcp.json")]).status).toBe(0);
  expect(readMcpJson(dir, {})).toEqual(bad);
  rmSync(join(dir, ".mcp.json"));
  writeFileSync(join(dir, ".mcp.json"), " ".repeat(MCP_JSON_MAX_BYTES + 1));
  expect(readMcpJson(dir, {})).toEqual(bad);
  rmSync(join(dir, ".mcp.json"));
  spawnSync("mkdir", [join(dir, ".mcp.json")]);
  expect(readMcpJson(dir, {})).toEqual(bad);
});

test("more than the most notices keep the first ones and count the rest", () => {
  const many = Array.from({ length: 30 }, (_, i) => `n${i}`);
  const capped = capMcpJsonNotices(many);
  expect(capped).toHaveLength(MCP_JSON_MAX_NOTICES);
  expect(capped.at(-1)).toBe(
    `${30 - MCP_JSON_MAX_NOTICES + 1} more MCP servers of .mcp.json are not loaded.`,
  );
  expect(capMcpJsonNotices(["a"])).toEqual(["a"]);
});
