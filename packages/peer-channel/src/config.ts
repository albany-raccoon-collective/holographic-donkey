import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

/** The hosts where `url` may use `http`: only this machine. */
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The config file when `HD_PEER_CONFIG` is not set. */
export const defaultConfigPath = () =>
  join(homedir(), ".config", "hd-peer", "config.json");

const ConfigSchema = z.strictObject({
  /** The HD web origin, such as `https://hd.lan`. `/mcp` is added to it. */
  url: z
    .url({ protocol: /^https?$/ })
    .transform((value) => new URL(value).origin),
  /** The peer token: `hd_peer_` (`PEER_TOKEN_PREFIX`) and 43 base64url characters. */
  token: z
    .string()
    .regex(/^hd_peer_[A-Za-z0-9_-]{43}$/, "expected a peer token"),
  /** The CA certificate (PEM) of HD's `tls internal` certificate. */
  caFile: z.string().min(1).optional(),
  /**
   * False for a session without channels: no receive loop, and the session
   * pulls its messages with `hd_inbox`. Else the loop would ack each message
   * that the session never sees.
   */
  channel: z.boolean().default(true),
});

export interface Config {
  url: string;
  token: string;
  channel: boolean;
  /** The PEM text of `caFile`, if the file names one. */
  ca?: string;
}

/** An error that stops `hd-peer` before it starts. Its message never holds the token. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/**
 * Reads the config file. Refuses a file whose mode is not 0600, or that is
 * not a regular file, because it holds the peer token.
 */
export function loadConfig(path: string): Config {
  let mode: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new ConfigError(`${path} is not a regular file`);
    mode = stat.mode & 0o777;
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`cannot read ${path}: ${(error as Error).message}`);
  }
  if (mode !== 0o600) {
    throw new ConfigError(
      `${path} has mode ${mode.toString(8).padStart(4, "0")}, but it holds the peer token and must have mode 0600: run chmod 600 ${path}`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // The JSON error can quote the file, and so the token: never show it.
    throw new ConfigError(`${path} is not valid JSON`);
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    // Only the paths of the wrong fields, never their values.
    const fields = parsed.error.issues.map((i) => i.path.join(".") || "(root)");
    throw new ConfigError(
      `${path} is not a valid config, check these fields: ${[...new Set(fields)].join(", ")}`,
    );
  }
  const { url, token, caFile, channel } = parsed.data;
  if (!url.startsWith("https://") && !LOOPBACK.has(new URL(url).hostname)) {
    throw new ConfigError(
      `${path}: url must use https, so that the peer token is not sent in clear text`,
    );
  }
  let ca: string | undefined;
  if (caFile) {
    try {
      ca = readFileSync(caFile, "utf8");
    } catch (error) {
      throw new ConfigError(
        `cannot read caFile ${caFile}: ${(error as Error).message}`,
      );
    }
  }
  return { url, token, channel, ...(ca !== undefined && { ca }) };
}
