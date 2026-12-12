import { posix } from "node:path";
import { parseDocument } from "yaml";
import { isReservedEnvName } from "../../packages/protocol/src/env.ts";
import {
  ServiceNameSchema,
  type ServiceStatus,
} from "../../packages/protocol/src/host-protocol.ts";

// Reads a repo's `.amp/services.yaml` as Amp reads it
// (https://ampcode.com/docs/orbs/portals#define-services), with the rules of
// #79 D6 and its approval comment. The file comes from the repo, so the
// reader checks each field and gives a config error for a bad file.

export const REPO_DIR = "/workspace/repo";
export const SERVICES_FILE = ".amp/services.yaml";
/** The largest file the reader accepts. */
export const MAX_FILE_BYTES = 64 * 1024;
/** The most services a file may declare. */
export const MAX_SERVICES = 50;
/** The longest `configError` that `ServicesReportSchema` accepts. */
export const MAX_CONFIG_ERROR = 2000;
/** The longest portal title that `ServicesReportSchema` accepts. */
const MAX_TITLE = 200;
/** Names that Amp manages, so a service's `env` cannot set them. */
export const AMP_ENV_NAMES = ["PORT", "PUBLIC_URL", "AMP_THREAD_ID"];

const SERVICE_KEYS = new Set([
  "command",
  "cwd",
  "port",
  "env",
  "health",
  "portal",
  "portals",
  "review",
  "platforms",
]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** `${services.<name>.publicURL}` in an `env` value. */
const PUBLIC_URL_REF = /\$\{services\.([^.}]*)\.publicURL\}/g;

export interface ServiceSpec {
  name: string;
  command: string;
  /** An absolute path in the repo. */
  cwd: string;
  /** The port from the file, or null when the tool picks one. */
  port: number | null;
  env: Record<string, string>;
  health: string | null;
  /** The first portal of `portal` and `portals`, without its URL. */
  portal: ServiceStatus["portal"];
  /** The services whose public URL an `env` value refers to. */
  needsPublicUrl: string[];
  /** Warnings for the report's `message`, such as unknown keys. */
  warnings: string[];
}

export type ServicesConfig =
  | { ok: true; services: ServiceSpec[] }
  | { ok: false; error: string };

class ConfigError extends Error {}

function fail(message: string): never {
  throw new ConfigError(message);
}

/**
 * Cuts a text to `max` characters, with "..." at the end when it is cut.
 * Reports must match ServicesReportSchema, and the file is repo text with
 * no limit, so every text from it goes through this.
 */
export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads the text of `.amp/services.yaml`. Returns the services that run on
 * Linux, with each service after the services that its `env` refers to, or
 * a config error. A file that is missing is not an error: pass `null`, and
 * the result has no services.
 */
export function parseServices(text: string | null): ServicesConfig {
  if (text === null) return { ok: true, services: [] };
  try {
    return { ok: true, services: readServices(text) };
  } catch (error) {
    if (error instanceof ConfigError) {
      return {
        ok: false,
        error: clip(`${SERVICES_FILE}: ${error.message}`, MAX_CONFIG_ERROR),
      };
    }
    throw error;
  }
}

function readServices(text: string): ServiceSpec[] {
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) {
    fail(`the file is larger than ${MAX_FILE_BYTES} bytes`);
  }
  // `yaml` refuses a document with more than 100 alias uses, so an alias
  // bomb fails here.
  const document = parseDocument(text, { uniqueKeys: true });
  if (document.errors.length > 0) {
    fail(document.errors[0]?.message ?? "the file is not valid YAML");
  }
  let root: unknown;
  try {
    root = document.toJS({ maxAliasCount: 100 });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  if (!isMap(root)) fail("expected a mapping with a services key");
  const topWarnings = Object.keys(root)
    .filter((key) => key !== "services")
    .map((key) => `unknown key ${JSON.stringify(key)} ignored`);
  const entries = root.services;
  if (!isMap(entries) || Object.keys(entries).length === 0) {
    fail("services must be a mapping with at least one service");
  }
  const names = Object.keys(entries);
  if (names.length > MAX_SERVICES) {
    fail(`the file declares more than ${MAX_SERVICES} services`);
  }
  const all = new Map<string, { spec: ServiceSpec; linux: boolean }>();
  for (const name of names) {
    if (!ServiceNameSchema.safeParse(name).success) {
      fail(
        `service name ${JSON.stringify(name)}: expected up to 32 lowercase letters, digits, and -, starting with a letter or digit`,
      );
    }
    all.set(name, readService(name, entries[name], topWarnings));
  }

  // Each `${services.<name>.publicURL}` must name a service on this platform
  // that has a portal, and the references must not make a cycle.
  for (const [name, { spec, linux }] of all) {
    if (!linux) continue;
    for (const ref of spec.needsPublicUrl) {
      const target = all.get(ref);
      if (!target?.linux) {
        fail(`service ${name}: env refers to ${ref}, which is not declared`);
      }
      if (!target.spec.portal) {
        fail(
          `service ${name}: env refers to the public URL of ${ref}, which has no portal`,
        );
      }
    }
  }
  const ordered: ServiceSpec[] = [];
  const done = new Set<string>();
  const visiting: string[] = [];
  const visit = (name: string) => {
    if (done.has(name)) return;
    if (visiting.includes(name)) {
      fail(
        `env references make a cycle: ${[...visiting.slice(visiting.indexOf(name)), name].join(" -> ")}`,
      );
    }
    visiting.push(name);
    const { spec } = all.get(name) as { spec: ServiceSpec };
    for (const ref of spec.needsPublicUrl) visit(ref);
    visiting.pop();
    done.add(name);
    ordered.push(spec);
  };
  for (const [name, { linux }] of all) if (linux) visit(name);
  return ordered;
}

function readService(
  name: string,
  entry: unknown,
  topWarnings: string[],
): { spec: ServiceSpec; linux: boolean } {
  const where = `service ${name}`;
  if (!isMap(entry)) fail(`${where}: expected a mapping`);
  const warnings = [...topWarnings];
  for (const key of Object.keys(entry)) {
    if (!SERVICE_KEYS.has(key)) {
      warnings.push(`unknown key ${JSON.stringify(key)} ignored`);
    }
  }

  const { command } = entry;
  if (typeof command !== "string" || command.trim() === "") {
    fail(`${where}: command must be a string that is not empty`);
  }

  let cwd = REPO_DIR;
  if (entry.cwd !== undefined) {
    if (typeof entry.cwd !== "string") fail(`${where}: cwd must be a string`);
    cwd = posix.resolve(REPO_DIR, entry.cwd);
    if (cwd !== REPO_DIR && !cwd.startsWith(`${REPO_DIR}/`)) {
      fail(`${where}: cwd ${JSON.stringify(entry.cwd)} is outside the repo`);
    }
  }

  let port: number | null = null;
  if (entry.port !== undefined) {
    if (
      typeof entry.port !== "number" ||
      !Number.isInteger(entry.port) ||
      entry.port < 1 ||
      entry.port > 65535
    ) {
      fail(`${where}: port must be a whole number from 1 to 65535`);
    }
    port = entry.port;
  }

  const env: Record<string, string> = {};
  const needsPublicUrl = new Set<string>();
  if (entry.env !== undefined) {
    if (!isMap(entry.env)) fail(`${where}: env must be a mapping`);
    for (const [key, value] of Object.entries(entry.env)) {
      if (!ENV_NAME.test(key)) {
        fail(`${where}: env name ${JSON.stringify(key)} is not valid`);
      }
      if (AMP_ENV_NAMES.includes(key) || isReservedEnvName(key)) {
        fail(`${where}: env cannot set the reserved name ${key}`);
      }
      if (typeof value !== "string") {
        fail(`${where}: env ${key} must be a string`);
      }
      if (value.includes("\0")) fail(`${where}: env ${key} has a NUL byte`);
      for (const match of value.matchAll(PUBLIC_URL_REF)) {
        needsPublicUrl.add(match[1] ?? "");
      }
      env[key] = value;
    }
  }

  let health: string | null = null;
  if (entry.health !== undefined) {
    if (typeof entry.health !== "string" || !entry.health.startsWith("/")) {
      fail(`${where}: health must be a path that starts with /`);
    }
    health = entry.health;
  }

  const portals: NonNullable<ServiceStatus["portal"]>[] = [];
  if (entry.portal !== undefined && entry.portal !== false) {
    portals.push(readPortal(where, "portal", entry.portal, name));
  }
  if (entry.portals !== undefined) {
    if (!Array.isArray(entry.portals)) fail(`${where}: portals must be a list`);
    for (const item of entry.portals) {
      // Amp's folder: `{ folder, links: [...] }`. #79 D6 flattens each link
      // to the title `Folder / Title`.
      if (isMap(item) && item.folder !== undefined) {
        const { folder, links } = item;
        if (typeof folder !== "string" || folder === "") {
          fail(`${where}: a folder in portals needs a name`);
        }
        if (!Array.isArray(links) || links.length === 0) {
          fail(`${where}: folder ${folder} needs a list of links`);
        }
        for (const link of links) {
          if (!isMap(link) || typeof link.url !== "string") {
            fail(
              `${where}: each link of folder ${folder} needs a url and a title`,
            );
          }
          portals.push(readPortal(where, "portals", link, undefined, folder));
        }
        continue;
      }
      if (!isMap(item) || typeof item.url !== "string") {
        fail(`${where}: each entry of portals needs a url and a title`);
      }
      portals.push(readPortal(where, "portals", item));
    }
  }
  // #151: the report has one portal for each service.
  if (portals.length > 1) {
    warnings.push(
      `only the first portal is used; ${portals.length - 1} more ignored`,
    );
  }

  if (entry.review !== undefined && typeof entry.review !== "boolean") {
    fail(`${where}: review must be true or false`);
  }

  let linux = true;
  if (entry.platforms !== undefined) {
    const { platforms } = entry;
    if (
      !Array.isArray(platforms) ||
      platforms.length === 0 ||
      !platforms.every((p) => p === "linux" || p === "darwin")
    ) {
      fail(`${where}: platforms must be a list of linux and darwin`);
    }
    linux = platforms.includes("linux");
  }

  return {
    linux,
    spec: {
      name,
      command,
      cwd,
      port,
      env,
      health,
      portal: portals[0] ?? null,
      needsPublicUrl: [...needsPublicUrl],
      warnings,
    },
  };
}

/**
 * A `portal` (true or a mapping), an entry of `portals`, or a link in a
 * folder of `portals`, without its URL. A link in a folder gets the title
 * `Folder / Title`, cut to the schema's limit.
 */
function readPortal(
  where: string,
  key: string,
  value: unknown,
  defaultTitle?: string,
  folder?: string,
): NonNullable<ServiceStatus["portal"]> {
  if (value === true && defaultTitle) return { title: defaultTitle };
  if (!isMap(value)) fail(`${where}: ${key} must be true or a mapping`);
  if (value.url !== undefined && typeof value.url !== "string") {
    fail(`${where}: the url of ${key} must be a string`);
  }
  const own = value.title ?? defaultTitle;
  if (typeof own !== "string" || own.length < 1 || own.length > MAX_TITLE) {
    fail(`${where}: the title of ${key} must be 1 to ${MAX_TITLE} characters`);
  }
  const title = folder ? clip(`${folder} / ${own}`, MAX_TITLE) : own;
  if (value.description === undefined) return { title };
  if (
    typeof value.description !== "string" ||
    value.description.length > 1000
  ) {
    fail(`${where}: the description of ${key} must be at most 1000 characters`);
  }
  return { title, description: value.description };
}
