import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Backup, BackupPart } from "@holographic-donkey/protocol";
import backupScript from "../../../husk/backup.mjs" with { type: "text" };
import { type ExecOutput, type HuskDriver, outputError } from "./driver.ts";
import { HUSK_FILES, REPO_DIR, WORKTREES_DIR } from "./husk-files.ts";

// The steps around a stop and a start: the backup that `stop` writes, the
// restore in a `spawn` with `restoreFrom`, and `.agents/resume`. The husk
// side of the backup is husk/backup.mjs, which runs as the husk user.

export const HUSK_HOME = "/home/husk";
/** The host agent's state directory when `run` gets no other one. */
export const DEFAULT_STATE_DIR = "/var/lib/holographic-donkey";

/** Where `stop` writes backups, in the state directory `stateDir`. */
export function stateBackupDir(stateDir: string): string {
  return join(stateDir, "backups");
}
/** The default size limit of a backup file. */
export const DEFAULT_BACKUP_LIMIT_BYTES = 100 * 1024 * 1024;
export const RESUME_LOG = `${HUSK_HOME}/.cache/holographic-donkey/resume.log`;
/** How long a spawn or wake waits for `.agents/resume` before it lets it run on. */
export const RESUME_WAIT_SECONDS = 10;

/**
 * The backup parts in the order they are in the file. A backup from a husk
 * without worktrees has only the first five, as before the worktree parts.
 * `opencode` and `pi-session` (#1065) are the data of those tools. Like
 * `session`, they are never dropped. A backup from before #1065 has neither.
 */
const PARTS = [
  "git",
  "changes",
  "untracked",
  "session",
  "orb-backup",
  "worktrees",
  "worktree-changes",
  "worktree-untracked",
  "opencode",
  "pi-session",
] as const;
type PartName = (typeof PARTS)[number];
/**
 * The parts that may be left out, in the order the host agent drops them,
 * with the file parts of each. `untracked` is the untracked files of the
 * repo and of every worktree, so the husk has one limit.
 */
const DROP_ORDER: [BackupPart, PartName[]][] = [
  ["untracked", ["untracked", "worktree-untracked"]],
  ["orb-backup", ["orb-backup"]],
];
const STEP_TIMEOUT_MS = 10 * 60_000;
const READ_TIMEOUT_MS = 2 * 60_000;

/** The backup file of a husk: a hash of its ID, so the ID is never a path. */
export function backupFile(dir: string, huskId: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(huskId).digest("hex");
  return join(dir, `${hash}.backup`);
}

/**
 * The marker file of a husk that stopped while its guest did not answer
 * (#1052). The stop wrote no backup, so the VM disk holds work that no
 * backup has. A `delete` with `keepBackup` then fails, so the VM is not
 * removed without a backup.
 */
export function unbackedFile(dir: string, huskId: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(huskId).digest("hex");
  return join(dir, `${hash}.unbacked`);
}

/** Writes the marker file `unbackedFile`. */
export function markUnbacked(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${new Date().toISOString()}\n`);
}

/** True if the marker file `unbackedFile` exists. */
export function isUnbacked(file: string): boolean {
  return existsSync(file);
}

function backupCommand(args: string[]): string[] {
  return ["node", "--input-type=module", "-e", backupScript, "--", ...args];
}

/** Why husk/backup.mjs failed: its own error, or else the command's. */
function scriptError(
  result: Record<string, unknown> | undefined,
  output: ExecOutput,
): string {
  return String(result?.error ?? outputError(output));
}

/** The last JSON line that husk/backup.mjs printed. */
function scriptResult(stdout: string): Record<string, unknown> | undefined {
  const line = stdout.trim().split("\n").at(-1);
  try {
    const value = JSON.parse(line ?? "");
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Backs up a husk's work to `file`, which replaces the earlier backup. The
 * file is a JSON header line, then the parts in the header's order. Returns
 * `null`, and writes nothing, if the husk of a project with a repo has no
 * commit. A husk of a project with no repo (`HUSK_FILES.noRepoMarker`,
 * #1032) gets a backup of its files, with `"mode": "files"` in the header.
 */
export async function writeBackup(
  driver: HuskDriver,
  huskId: string,
  file: string,
  limit: number,
): Promise<Backup | null> {
  const output = await driver.exec(
    huskId,
    backupCommand([
      "prepare",
      REPO_DIR,
      HUSK_HOME,
      String(limit),
      WORKTREES_DIR,
      HUSK_FILES.noRepoMarker,
    ]),
    { user: "husk", timeoutMs: STEP_TIMEOUT_MS },
  );
  const result = scriptResult(output.stdout);
  if (output.exitCode !== 0 || !result || "error" in result) {
    throw new Error(
      `the backup failed in the husk: ${scriptError(result, output)}`,
    );
  }
  if (result.repo === false) return null;
  const { dir, parts } = result;
  // A backup with no repo has no git head and no branch (#1032).
  const files = result.mode === "files";
  if (!files && result.mode !== undefined) {
    throw new Error("the backup in the husk gave a bad mode");
  }
  const branch = files ? null : result.branch;
  const head = files ? null : result.head;
  if (typeof dir !== "string" || !/^\/tmp\/hd-backup-[A-Za-z0-9]+$/.test(dir)) {
    throw new Error("the backup in the husk gave a bad directory");
  }
  try {
    const given = new Map<string, unknown>(
      parts && typeof parts === "object" ? Object.entries(parts) : [],
    );
    const sizes = new Map<PartName, number>();
    for (const name of PARTS) {
      const size = given.get(name);
      if (size === undefined) continue;
      if (
        typeof size !== "number" ||
        !Number.isSafeInteger(size) ||
        size < -1
      ) {
        throw new Error(`the backup in the husk gave a bad size for ${name}`);
      }
      sizes.set(name, size);
    }
    // A part of -1 bytes is larger than the limit, and the husk did not write it.
    const dropped: BackupPart[] = [];
    const isDropped = (name: PartName) =>
      DROP_ORDER.some(
        ([part, names]) => dropped.includes(part) && names.includes(name),
      );
    const kept = () =>
      PARTS.filter((name) => (sizes.get(name) ?? -1) >= 0 && !isDropped(name));
    const header = () =>
      Buffer.from(
        `${JSON.stringify({
          version: 1,
          ...(files ? { mode: "files" } : {}),
          branch,
          head,
          parts: kept().map((name) => ({ name, bytes: sizes.get(name) })),
        })}\n`,
      );
    const total = () =>
      kept().reduce((sum, name) => sum + (sizes.get(name) ?? 0), 0) +
      header().length;
    for (const [part, names] of DROP_ORDER) {
      if (!names.some((name) => sizes.has(name))) continue;
      if (names.some((name) => sizes.get(name) === -1) || total() > limit) {
        dropped.push(part);
      }
    }
    for (const name of PARTS) {
      if (sizes.get(name) === -1 && !isDropped(name)) {
        throw new Error(
          `the ${name} part of the backup is larger than ${limit} bytes`,
        );
      }
    }
    if (total() > limit) {
      throw new Error(
        `the backup is ${total()} bytes without the parts that may be dropped, over the limit of ${limit} bytes`,
      );
    }
    const chunks: Uint8Array[] = [header()];
    for (const name of kept()) {
      chunks.push(
        await readHuskFile(
          driver,
          huskId,
          `${dir}/${name}`,
          sizes.get(name) ?? 0,
        ),
      );
    }
    const data = Buffer.concat(chunks);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.tmp`;
    writeFileSync(temp, data, { mode: 0o600 });
    renameSync(temp, file);
    return { bytes: data.length, dropped };
  } finally {
    await driver
      .exec(huskId, ["rm", "-rf", "--", dir], {
        user: "husk",
        timeoutMs: 30_000,
      })
      .catch(() => {});
  }
}

/**
 * Reads a file of exactly `bytes` bytes from the husk as the husk user. It
 * counts the bytes as they come, and stops at one byte over the size.
 */
async function readHuskFile(
  driver: HuskDriver,
  huskId: string,
  path: string,
  bytes: number,
): Promise<Buffer> {
  const reader = driver.open(
    huskId,
    ["head", "-c", String(bytes + 1), "--", path],
    "husk",
  );
  const timer = setTimeout(() => reader.kill(), READ_TIMEOUT_MS);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of reader.stdout) {
      total += chunk.length;
      if (total > bytes) break;
      chunks.push(chunk);
    }
  } finally {
    clearTimeout(timer);
    reader.kill();
  }
  if (total !== bytes) {
    throw new Error(
      `the backup part ${path} is not ${bytes} bytes as the husk said`,
    );
  }
  return Buffer.concat(chunks);
}

/**
 * Restores the backup in `file` into the husk as the husk user, then deletes
 * the file. Returns false if there is no file. `token` is the clone's token,
 * and a husk with no repo has none (#1032).
 * The restore fetches `origin` with it if the clone lacks commits that the
 * backup needs, because the token relay does not run yet. The token goes on
 * stdin only.
 */
export async function restoreBackup(
  driver: HuskDriver,
  huskId: string,
  file: string,
  token?: string,
): Promise<boolean> {
  let data: Buffer;
  try {
    data = readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const output = await driver.exec(
    huskId,
    backupCommand([
      "restore",
      REPO_DIR,
      HUSK_HOME,
      WORKTREES_DIR,
      HUSK_FILES.noRepoMarker,
    ]),
    {
      user: "husk",
      stdin: Buffer.concat([
        Buffer.from(`${token ? btoa(`x-access-token:${token}`) : ""}\n`),
        data,
      ]),
      timeoutMs: STEP_TIMEOUT_MS,
    },
  );
  const result = scriptResult(output.stdout);
  if (output.exitCode !== 0 || result?.restored !== true) {
    throw new Error(
      `the restore failed in the husk: ${scriptError(result, output)}`,
    );
  }
  removeBackup(file);
  return true;
}

/** The longest restore failure reason that a log line holds. */
export const RESTORE_REASON_MAX = 300;

// Values that look like a token or a credential. The restore reason comes
// from git and husk/backup.mjs, which do not print them, so this is only a
// second line of defense.
const SECRET_TEXT: [RegExp, string][] = [
  [/hd[th]_[A-Za-z0-9_-]+/g, "[redacted]"],
  [/hd_mcp_[A-Za-z0-9_-]+/g, "[redacted]"],
  [/gh[opsur]_[A-Za-z0-9_]+/g, "[redacted]"],
  [/github_pat_[A-Za-z0-9_]+/g, "[redacted]"],
  [/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]"],
  [/\b(Basic|Bearer|token)\s+[A-Za-z0-9+/=._-]+/gi, "$1 [redacted]"],
  // The user part of a URL, such as https://x-access-token:<token>@host.
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@"],
];

/**
 * The reason of a failed restore, for a log line: only its first line, with
 * no token, no URL credentials, and at most RESTORE_REASON_MAX characters.
 * `token` is the clone token, which is removed also in its Basic form.
 */
export function restoreLogReason(message: string, token?: string): string {
  let text = message.split("\n")[0]?.trim() ?? "";
  if (token) {
    for (const value of [token, btoa(`x-access-token:${token}`)]) {
      text = text.replaceAll(value, "[redacted]");
    }
  }
  for (const [pattern, replacement] of SECRET_TEXT) {
    text = text.replace(pattern, replacement);
  }
  return text.length > RESTORE_REASON_MAX
    ? `${text.slice(0, RESTORE_REASON_MAX)}...`
    : text;
}

/** Removes a husk's backup file, if it has one. */
export function removeBackup(file: string): void {
  rmSync(file, { force: true });
}

// Starts .agents/resume in its own session, with its output in the log, and
// waits for it up to $2 seconds. It then runs on after this script ends.
const RESUME_SCRIPT = `set -u
log=$1
mkdir -p -- "\${log%/*}"
if [ ! -e .agents/resume ]; then exit 0; fi
( exec setsid ./.agents/resume ) </dev/null >"$log" 2>&1 &
pid=$!
sleep "$2" &
timer=$!
wait -n "$pid" "$timer"
kill "$timer" 2>/dev/null
exit 0`;

/**
 * Runs `.agents/resume` as the husk user from the repo root, if the repo has
 * one. Waits up to RESUME_WAIT_SECONDS, then lets it run on. The output goes
 * to RESUME_LOG.
 */
export async function runResume(
  driver: HuskDriver,
  huskId: string,
): Promise<void> {
  const output = await driver.exec(
    huskId,
    [
      "bash",
      "-c",
      RESUME_SCRIPT,
      "bash",
      RESUME_LOG,
      String(RESUME_WAIT_SECONDS),
    ],
    {
      user: "husk",
      cwd: REPO_DIR,
      timeoutMs: (RESUME_WAIT_SECONDS + 30) * 1000,
    },
  );
  if (output.exitCode !== 0) {
    throw new Error(`.agents/resume did not start: ${outputError(output)}`);
  }
}
