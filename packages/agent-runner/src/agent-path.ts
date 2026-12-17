// The PATH that Claude Code gets in a husk (#226). `.agents/setup` often
// installs a tool in husk's home and adds its folder to PATH only in
// `~/.bashrc`, which Claude Code's non-interactive shells do not read. So the
// host agent records the PATH of an interactive login shell of `husk` at the
// end of each template build, and the runner gives it to Claude Code.

/**
 * Where the host agent records the PATH. Root's, mode 0644, in a root-owned
 * folder, so `husk` cannot change it.
 */
export const AGENT_PATH_FILE = "/etc/holographic-donkey/agent-path";

/**
 * The longest PATH, in UTF-8 bytes, that the host agent records and the
 * runner accepts.
 */
export const AGENT_PATH_MAX_LENGTH = 8192;

/**
 * The folders in Claude Code's user's home that the runner adds to its own
 * PATH when there is no valid recorded PATH, such as for a template from
 * before #226 or a build whose login shell hung.
 */
export const FALLBACK_PATH_DIRS = [
  ".local/bin",
  ".bun/bin",
  ".cargo/bin",
  "go/bin",
] as const;

/**
 * The PATH in `text` if it is only absolute folders separated by `:`, with no
 * control characters and at most AGENT_PATH_MAX_LENGTH bytes in UTF-8, the
 * unit of the runner's file size check. Otherwise undefined. An empty folder
 * means the current folder, so it is refused.
 */
export function parseAgentPath(text: string): string | undefined {
  if (text.length === 0) return;
  if (Buffer.byteLength(text, "utf8") > AGENT_PATH_MAX_LENGTH) return;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
  if (/[\x00-\x1f\x7f]/.test(text)) return;
  if (!text.split(":").every((dir) => dir.startsWith("/"))) return;
  return text;
}

/** The runner's own PATH, then FALLBACK_PATH_DIRS in `home`. */
export function fallbackPath(own: string | undefined, home: string): string {
  return [
    ...(own ? [own] : []),
    ...FALLBACK_PATH_DIRS.map((dir) => `${home}/${dir}`),
  ].join(":");
}
