import { z } from "zod";

// Secrets in a husk's environment (#80). The control plane gives a husk's
// entries to its host agent only in `env.response` (host-protocol.ts). Values
// never travel in a job, a job result, Redis, a log, an audit row, or an error
// message. This module also has the portal URL pattern (#162), which
// `env.response` carries with the entries, and husk.ts exports again.

/**
 * The file that holds a husk's secrets, owner `husk`, mode 0600. The host
 * agent writes it with `formatEnvFile()` at each spawn and wake. Login and
 * interactive shells and the agent runner read it. The `hd-svc-*` service
 * units do not use `EnvironmentFile=`: their start script sources the file
 * with `set -a`, as the shells do (#79).
 */
export const HUSK_ENV_PATH = "/home/husk/.env";

/** A secret's name: a letter or `_`, then up to 127 letters, digits, or `_`. */
export const EnvNameSchema = z
  .string()
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]{0,127}$/,
    "expected a letter or _, then up to 127 letters, digits, or _",
  );

/**
 * Names a secret may not have. A husk or Holographic Donkey sets the first
 * five. Bash handles the others specially when a shell sources the env file
 * (#109): an assignment to `RANDOM`, `SRANDOM`, `OPTIND`, or `HISTCMD`
 * calculates the value as arithmetic, so a value such as `a[$(cmd)]` runs
 * `cmd`. `SHELLOPTS` and `BASHOPTS` are read-only, and `SHELLOPTS` after
 * `POSIXLY_CORRECT` ends the shell. `UID`, `EUID`, `PPID`, and
 * `BASH_VERSINFO` are read-only, and in POSIX mode an assignment to one ends
 * the shell (#144). Bash runs the value of `PROMPT_COMMAND` and `PS1` in an
 * interactive shell, and of `BASH_ENV` in a new bash process (#144). It also
 * runs the value of `PS0` and `PS2` in an interactive shell, of `PS4` with
 * `set -x`, of `ENV` in `bash --posix -i` and `sh -i`, and the message after
 * `?` in `MAILPATH` when the mail file changes. A bad `BASH_COMPAT` or
 * `BASH_XTRACEFD` prints an error in each new bash (#145).
 */
export const RESERVED_ENV_NAMES = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "RANDOM",
  "SRANDOM",
  "OPTIND",
  "HISTCMD",
  "SHELLOPTS",
  "BASHOPTS",
  "POSIXLY_CORRECT",
  "UID",
  "EUID",
  "PPID",
  "BASH_VERSINFO",
  "PROMPT_COMMAND",
  "PS1",
  "BASH_ENV",
  "PS0",
  "PS2",
  "PS4",
  "ENV",
  "MAILPATH",
  "BASH_COMPAT",
  "BASH_XTRACEFD",
] as const;

/** Prefixes a secret's name may not start with. `ANTHROPIC_` keeps model calls on the model proxy. */
export const RESERVED_ENV_NAME_PREFIXES = [
  "HD_",
  "ANTHROPIC_",
  "CLAUDE_",
] as const;

/**
 * True for a name in `RESERVED_ENV_NAMES` or with a prefix in
 * `RESERVED_ENV_NAME_PREFIXES`. The control plane refuses these names and
 * never sends them. The host agent and the agent runner skip them too.
 */
export function isReservedEnvName(name: string): boolean {
  return (
    (RESERVED_ENV_NAMES as readonly string[]).includes(name) ||
    RESERVED_ENV_NAME_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

/** The most bytes a secret's value may have, in UTF-8. */
export const ENV_VALUE_MAX_BYTES = 65_536;

/**
 * The most bytes of secrets one husk gets (#111): the sum of the UTF-8 bytes
 * of each entry's name and value. If the entries are over this total, the
 * control plane answers `env.request` with no entries, and the agent runner
 * starts Claude Code without the env file.
 */
export const ENV_TOTAL_MAX_BYTES = 1_048_576;

/**
 * A secret's value: 1 to `ENV_VALUE_MAX_BYTES` bytes of UTF-8 with no NUL
 * byte. Newlines are allowed, for example in a private key. Error messages
 * never contain the value.
 */
export const EnvValueSchema = z
  .string()
  .refine((value) => value.isWellFormed(), "expected valid UTF-8")
  .refine((value) => !value.includes("\0"), "expected no NUL byte")
  .refine((value) => {
    const bytes = Buffer.byteLength(value, "utf8");
    return bytes >= 1 && bytes <= ENV_VALUE_MAX_BYTES;
  }, `expected 1 to ${ENV_VALUE_MAX_BYTES} bytes`);

/** One secret in a husk's environment. */
export const EnvEntrySchema = z.strictObject({
  name: EnvNameSchema,
  value: EnvValueSchema,
});
export type EnvEntry = z.infer<typeof EnvEntrySchema>;

/** The first line of each file that `formatEnvFile()` makes. */
export const ENV_FILE_HEADER =
  "# Secrets from Holographic Donkey. The host agent replaces this file at each spawn and wake.";

/**
 * Makes the text of an env file: `ENV_FILE_HEADER`, then one `NAME="value"`
 * line for each entry, in the given order, without `export`. In the value, a
 * backslash goes before each `\`, `"`, `$`, and backtick, and a newline stays
 * as it is. Bash reads the file with `set -a; . file; set +a`, and so do the
 * start scripts of service units. With no entries, the file has only the header.
 *
 * It throws if an entry's name or value is not valid; the error names the
 * entry, never its value. It does not skip reserved names: callers drop them
 * with `isReservedEnvName()` first.
 */
export function formatEnvFile(entries: readonly EnvEntry[]): string {
  const lines = [ENV_FILE_HEADER];
  for (const [index, entry] of entries.entries()) {
    if (!EnvEntrySchema.safeParse(entry).success) {
      const name = EnvNameSchema.safeParse(entry.name).success
        ? entry.name
        : `at index ${index}`;
      throw new Error(`The env entry ${name} is not valid.`);
    }
    const value = entry.value.replace(/[\\"$`]/g, "\\$&");
    lines.push(`${entry.name}="${value}"`);
  }
  return `${lines.join("\n")}\n`;
}

/** The placeholder for the port in a portal URL pattern (#162). */
export const PORTAL_URL_PORT = "{port}";

/** The longest portal URL pattern, in characters. */
export const PORTAL_URL_PATTERN_MAX_LENGTH = 300;

/**
 * A husk's portal URL pattern (#162), such as
 * `https://<thread>-p{port}.<domain>/`. `portalUrlFor()` gives the public
 * URL of one husk port, which `hd-services` sets as `PUBLIC_URL`. The
 * pattern starts with `https://` and has `PORTAL_URL_PORT` exactly once, in
 * the first label of the host. With `1` in place of `PORTAL_URL_PORT`, it is
 * a URL with only a host and the path `/`: no user, port, query, or
 * fragment. It must also be in the form `URL` gives it, so it ends with `/`
 * and has no upper-case letters, as Amp's `PUBLIC_URL` does.
 */
export const PortalUrlPatternSchema = z
  .string()
  .max(PORTAL_URL_PATTERN_MAX_LENGTH)
  .startsWith("https://")
  .refine(
    (pattern) => pattern.split(PORTAL_URL_PORT).length === 2,
    `expected ${PORTAL_URL_PORT} exactly once`,
  )
  .refine(
    // No `.` or `/` between `https://` and the placeholder.
    (pattern) => /^https:\/\/[^./]*\{port\}/.test(pattern),
    `expected ${PORTAL_URL_PORT} in the first label of the host`,
  )
  .refine((pattern) => {
    const filled = pattern.replace(PORTAL_URL_PORT, "1");
    if (!URL.canParse(filled)) return false;
    const url = new URL(filled);
    return (
      url.href === filled &&
      url.username === "" &&
      url.password === "" &&
      url.port === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === ""
    );
  }, "expected an https URL with only a host and the path /");
export type PortalUrlPattern = z.infer<typeof PortalUrlPatternSchema>;

/** The public URL of `port` in a husk: the pattern with the port in place. */
export function portalUrlFor(pattern: PortalUrlPattern, port: number): string {
  return pattern.replace(PORTAL_URL_PORT, String(port));
}
