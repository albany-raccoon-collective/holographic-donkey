// The MCP servers of the repo's `.mcp.json` for the opencode harness (#1156),
// with the rules of a `claude-code` thread (#783): each server starts with no
// prompt, and `${VAR}` and `${VAR:-default}` expand from the environment of
// the server. See the README, "opencode".
//
// The expanded values can hold secrets. They go only into the config of
// `POST /mcp`. A notice or a log line names only the server and the reason.

import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { IntegrationNameSchema } from "@holographic-donkey/protocol";

/** The names of the HD servers: `hd` and each integration (#1177). */
export const OPENCODE_RESERVED_MCP_NAMES: readonly string[] = [
  "hd",
  ...IntegrationNameSchema.options,
];

/** The most characters of a server name in a notice. */
const NAME_MAX = 100;

/** The most bytes of `.mcp.json` that the runner reads. */
export const MCP_JSON_MAX_BYTES = 1024 * 1024;

/** The most notices of one read; the last one counts the rest. */
export const MCP_JSON_MAX_NOTICES = 20;

/** The config of one server for `POST /mcp`. */
export type OpencodeMcpConfig =
  | {
      type: "local";
      command: string[];
      environment: Record<string, string>;
      enabled: true;
    }
  | {
      type: "remote";
      url: string;
      headers: Record<string, string>;
      oauth: false;
      enabled: true;
    };

/** The result of a read of `.mcp.json`. */
export interface McpJson {
  /** The servers that map, in the order of the file. */
  servers: { name: string; config: OpencodeMcpConfig }[];
  /** The notices: one for each entry that does not map, or one for a bad file. */
  notices: string[];
}

/** The notice of an entry that the runner does not add. */
export function mcpJsonSkipNotice(name: string, reason: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the regex removes them.
  const shown = name.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, NAME_MAX);
  return `The MCP server "${shown}" of .mcp.json is not loaded: ${reason}.`;
}

export const MCP_JSON_BAD_FILE_NOTICE =
  "The .mcp.json of the repo is not valid JSON with an mcpServers object, so no MCP server of it is loaded.";

/**
 * True when a repo server must not have this name: `hd`, an integration,
 * or such a name plus `_`. opencode names a tool `<server>_<tool>` with each
 * character outside `[A-Za-z0-9_-]` as `_`, so the check uses that form.
 * The case is ignored, so that no form of the name comes near.
 */
export function reservedMcpName(name: string): boolean {
  const form = name.replace(/[^a-zA-Z0-9_-]/g, "_").toLowerCase();
  return OPENCODE_RESERVED_MCP_NAMES.some(
    (reserved) => form === reserved || form.startsWith(`${reserved}_`),
  );
}

/**
 * Expands `${VAR}` and `${VAR:-default}` as Claude Code does. An unset
 * `VAR` gives its default, or the empty string with no default.
 */
export function expandMcpValue(
  text: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return text.replace(
    /\$\{([^}:]+)(?::-([^}]*))?\}/g,
    (_, name: string, fallback: string | undefined) =>
      (Object.hasOwn(env, name) ? env[name] : undefined) ?? fallback ?? "",
  );
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A map of strings, expanded, or undefined if a value is not a string. */
function stringMap(
  value: unknown,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> | undefined {
  if (value === undefined) return {};
  if (!isObject(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") return undefined;
    out[key] = expandMcpValue(item, env);
  }
  return out;
}

/** The opencode config of one entry, or the reason that it does not map. */
export function mapMcpEntry(
  entry: unknown,
  env: Readonly<Record<string, string | undefined>>,
): OpencodeMcpConfig | { reason: string } {
  if (!isObject(entry)) return { reason: "the entry is not an object" };
  const type = entry.type;
  if (type === undefined || type === "stdio") {
    if (typeof entry.command !== "string" || entry.command === "") {
      return { reason: "a stdio server needs a command" };
    }
    const args = entry.args ?? [];
    if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) {
      return { reason: "args is not a list of strings" };
    }
    const environment = stringMap(entry.env, env);
    if (!environment) return { reason: "env is not a map of strings" };
    return {
      type: "local",
      command: [entry.command, ...(args as string[])].map((part) =>
        expandMcpValue(part, env),
      ),
      // opencode gives a local server its own environment, which has the
      // password of its API. The plugin clears it for a shell command too.
      environment: { ...environment, OPENCODE_SERVER_PASSWORD: "" },
      enabled: true,
    };
  }
  if (type === "http" || type === "sse") {
    if (typeof entry.url !== "string" || entry.url === "") {
      return { reason: `an ${type} server needs a url` };
    }
    const headers = stringMap(entry.headers, env);
    if (!headers) return { reason: "headers is not a map of strings" };
    // opencode tries streamable HTTP, then SSE, for a remote server.
    return {
      type: "remote",
      url: expandMcpValue(entry.url, env),
      headers,
      oauth: false,
      enabled: true,
    };
  }
  return { reason: "its type is not stdio, http, or sse" };
}

/**
 * Reads `<cwd>/.mcp.json`. No file gives no servers and no notices. `env`
 * is the environment for the expansion.
 */
export function readMcpJson(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): McpJson {
  let text: string;
  let fd: number | undefined;
  try {
    // The runner's user can read files that `husk` cannot. So no symbolic
    // link, only a regular file, and no wait on a FIFO.
    fd = openSync(
      join(cwd, ".mcp.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MCP_JSON_MAX_BYTES) {
      return { servers: [], notices: [MCP_JSON_BAD_FILE_NOTICE] };
    }
    text = readFileSync(fd, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { servers: [], notices: [] };
    }
    return { servers: [], notices: [MCP_JSON_BAD_FILE_NOTICE] };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { servers: [], notices: [MCP_JSON_BAD_FILE_NOTICE] };
  }
  if (!isObject(parsed) || !isObject(parsed.mcpServers)) {
    return { servers: [], notices: [MCP_JSON_BAD_FILE_NOTICE] };
  }
  const result: McpJson = { servers: [], notices: [] };
  for (const [name, entry] of Object.entries(parsed.mcpServers)) {
    if (name.trim() === "") {
      result.notices.push(mcpJsonSkipNotice(name, "the name is empty"));
      continue;
    }
    if (reservedMcpName(name)) {
      result.notices.push(
        mcpJsonSkipNotice(name, "the name is kept for the HD servers"),
      );
      continue;
    }
    const config = mapMcpEntry(entry, env);
    if ("reason" in config) {
      result.notices.push(mcpJsonSkipNotice(name, config.reason));
      continue;
    }
    result.servers.push({ name, config });
  }
  return result;
}

/** At most `MCP_JSON_MAX_NOTICES` notices: the last one counts the rest. */
export function capMcpJsonNotices(notices: readonly string[]): string[] {
  if (notices.length <= MCP_JSON_MAX_NOTICES) return [...notices];
  const kept = notices.slice(0, MCP_JSON_MAX_NOTICES - 1);
  kept.push(
    `${notices.length - kept.length} more MCP servers of .mcp.json are not loaded.`,
  );
  return kept;
}
