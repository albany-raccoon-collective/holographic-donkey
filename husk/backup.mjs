#!/usr/bin/env node
// Backs up and restores a husk's work. The host agent runs this as the husk
// user, with `node --input-type=module -e <this file> -- <command> ...`, so
// every husk runs the copy that matches its host agent, also a husk that an
// older host agent spawned.
//
// prepare <repo> <home> <limit> <worktrees> [<no-repo-marker>]
//   Writes the parts of a backup to a new directory in /tmp and prints one
//   JSON line: {"dir", "branch", "head", "parts": {<name>: <bytes>}}, or
//   {"repo": false} if <repo> has no git commit. A part larger than <limit>
//   bytes has the size -1, and is not written. If the file <no-repo-marker>
//   exists, the husk's project has no repo (#1032): see "With no repo" below.
//   Parts:
//     git                 git bundle of the commits that no remote branch
//                         has, also the HEAD of each worktree
//     changes             the uncommitted changes, as a binary diff against HEAD
//     untracked           the untracked files that git does not ignore, as a diff
//     session             <home>/.claude/projects/-workspace-repo/
//     orb-backup          <repo>/.amp/in/orb-backup/
//     worktrees           JSON [{"id", "branch", "head"}]: each git worktree of
//                         <repo> at <worktrees>/<id>
//     worktree-changes    a file archive: for each <id>, its changes diff
//     worktree-untracked  a file archive: for each <id>, its untracked diff
//     opencode            only opencode.db, opencode.db-wal, opencode.db-shm,
//                         storage/, and repos/ in <home>/.local/share/opencode/,
//                         the data folder of opencode 1.19.6 (#1065). Nothing
//                         else in it, such as auth.json and mcp-auth.json,
//                         which hold credentials, or a file that a later
//                         opencode adds (#1112). opencode.db is a copy from
//                         `VACUUM INTO`, consistent also while opencode serve
//                         writes to it, with no -wal and no -shm. If node:sqlite
//                         does not load or the VACUUM INTO fails, the part has
//                         the three files as they are, and the JSON line gets
//                         "opencodeDb": "files" (else "vacuum"), with a line
//                         on stderr. Neither has a path or content of the DB.
//     pi-session          <home>/.pi/agent/sessions/: the session folder of
//                         pi 0.73.1 (#1065)
//   A missing session, opencode, or pi-session folder gives no part.
// restore <repo> <home> <worktrees> [<no-repo-marker>]
//   Reads a line with the clone's Basic auth value (or an empty line), then
//   a backup file, from stdin, and restores the backup.
//   A part of a home folder replaces the whole folder, so an old
//   opencode.db-wal or opencode.db-shm is never applied to a restored
//   opencode.db. A backup from before `VACUUM INTO` restores its -wal and -shm.
//   If the repo does not have the head or a worktree head, it fetches every
//   branch of origin, then the missing commit by its SHA.
//
// With no repo (#1032), prepare uses no git and prints {"dir", "mode":
// "files", "parts"}. The parts are file archives of the regular files:
//     untracked           <repo>, also a .git in it, without orb-backup
//     worktree-untracked  <worktrees>
//     session, orb-backup, opencode, pi-session as above
// The backup header then has "mode": "files" and a null head and branch.
// restore puts the files into <repo> and <worktrees>, and it refuses a name
// that exists there. It refuses a backup of the other mode, so a backup
// with a repo never goes into a husk with no repo, and the reverse.
//
// On an error, prints {"error": "..."} and exits with code 1.
//
// A backup comes from a husk, so it is untrusted. This script never follows
// a symlink out of the repo or the session directory: it does not back up
// symlinks in the session, opencode, pi-session, and orb-backup directories,
// and refuses a
// directory on the way to them that is a symlink. It restores only regular
// files and directories there, into a new directory that it then moves into
// place. git refuses to apply a diff through a symlink or out of the repo.
// It backs up only a worktree that is a real directory in a real <worktrees>
// directory, and restores one only into a path that does not exist yet.

import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path";

const SESSION = [".claude", "projects", "-workspace-repo"];
const OPENCODE_DB = "opencode.db";
/** The files that SQLite keeps next to opencode.db in WAL mode. */
const OPENCODE_DB_SIDE = ["opencode.db-wal", "opencode.db-shm"];
/** The first bytes of a SQLite DB file. */
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0");
/** The longest wait of `VACUUM INTO` for a lock of opencode serve (#1112). */
const DB_BUSY_TIMEOUT_MS = 5000;
const ORB_BACKUP = [".amp", "in", "orb-backup"];
/**
 * The parts of a backup from folders under <home>, with their paths and the
 * only top-level names in them that the backup keeps, or null for all (see
 * `archive`).
 */
const HOME_PARTS = [
  ["session", SESSION, null],
  [
    "opencode",
    [".local", "share", "opencode"],
    // An allowlist, so no credential file (auth.json, mcp-auth.json) and
    // no file that a later opencode adds leaves the husk (#1112). Check it
    // at each opencode bump (husk/build-base.sh).
    new Set([OPENCODE_DB, ...OPENCODE_DB_SIDE, "storage", "repos"]),
  ],
  ["pi-session", [".pi", "agent", "sessions"], null],
];
/** The parts of a backup with no repo (#1032). */
const FILES_PARTS = [
  "untracked",
  "session",
  "orb-backup",
  "worktree-untracked",
  "opencode",
  "pi-session",
];
const PART_NAMES = [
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
];
/** A worktree's name under the worktrees directory, such as a thread ID. */
const WORKTREE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_INPUT_BYTES = 1024 ** 3;
const FETCH_ALL = "+refs/heads/*:refs/remotes/origin/*";

const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
  delete env[name];
}
// Settings that change the form of a diff, so `git apply` can read it.
const DIFF = [
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.relative=false",
  "diff",
  "--binary",
  "--full-index",
  "--no-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

function git(repo, args, options = {}) {
  const result = spawnSync("git", args, {
    cwd: repo,
    env: { ...env, ...options.env },
    input: options.input,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0 && !options.allowFail) {
    throw new Error(
      `git ${args[0]} failed: ${String(result.stderr).trim() || `exit code ${result.status}`}`,
    );
  }
  return {
    ok: result.status === 0,
    stdout: String(result.stdout),
  };
}

/** Runs git with stdout to `file`. Stops at `limit` bytes and returns -1. */
function gitToFile(repo, args, file, limit, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const fd = openSync(file, "w", 0o600);
    const child = spawn("git", args, {
      cwd: repo,
      env: { ...env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let bytes = 0;
    let over = false;
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      if (over) return;
      bytes += chunk.length;
      if (bytes > limit) {
        over = true;
        child.kill();
        return;
      }
      writeSync(fd, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      closeSync(fd);
      if (over) {
        rmSync(file, { force: true });
        resolve(-1);
      } else if (code !== 0) {
        reject(new Error(`git ${args[0]} failed: ${stderr.trim()}`));
      } else {
        resolve(bytes);
      }
    });
  });
}

/** True if each of `parts` under `base` is a directory and not a symlink. */
function isRealDir(base, parts) {
  let path = base;
  for (const part of parts) {
    path = join(path, part);
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// A file archive is a list of records: one JSON line {"path", "mode",
// "bytes"}, then that many bytes. Only regular files are in it.

/**
 * Writes the regular files under `root` to `file`. Returns the size, or -1
 * over `limit`. It does not go into a directory whose path from `root` is
 * in `skip`. If `only` is a set, it keeps only the files and directories
 * directly in `root` whose names are in it. `swap` maps a name of a regular
 * file directly in `root` to a file whose bytes the archive holds in its place.
 */
function archive(
  root,
  file,
  limit,
  skip = new Set(),
  only = null,
  swap = new Map(),
) {
  const fd = openSync(file, "w", 0o600);
  let bytes = 0;
  const write = (data) => {
    bytes += data.length;
    if (bytes > limit) throw new RangeError("over the limit");
    writeSync(fd, data);
  };
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (only && !prefix && !only.has(name)) continue;
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        if (!skip.has(rel)) walk(path, rel);
        continue;
      }
      if (!stat.isFile()) continue;
      // O_NOFOLLOW: a file swapped for a symlink since lstat is not read.
      const source = (!prefix && swap.get(name)) || path;
      const input = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const size = fstatSync(input).size;
        write(
          Buffer.from(
            `${JSON.stringify({ path: rel, mode: stat.mode & 0o777, bytes: size })}\n`,
          ),
        );
        const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
        let left = size;
        while (left > 0) {
          const n = readSync(input, buffer, 0, Math.min(left, buffer.length));
          if (n === 0) throw new Error(`${rel} changed while it was read`);
          write(buffer.subarray(0, n));
          left -= n;
        }
      } finally {
        closeSync(input);
      }
    }
  };
  try {
    walk(root, "");
    return bytes;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    rmSync(file, { force: true });
    return -1;
  } finally {
    closeSync(fd);
  }
}

function checkPath(path) {
  const parts = path.split("/");
  if (
    path.length === 0 ||
    path.length > 4096 ||
    path.includes("\0") ||
    parts.some((p) => p === "" || p === "." || p === "..")
  ) {
    throw new Error(`the backup has a bad path ${JSON.stringify(path)}`);
  }
  return parts;
}

/** Reads the records of a file archive: {names, mode, data}. */
function* readArchive(data) {
  let offset = 0;
  while (offset < data.length) {
    const end = data.indexOf(10, offset);
    if (end < 0 || end - offset > 8192) throw new Error("bad archive record");
    const record = JSON.parse(data.subarray(offset, end).toString());
    const names = checkPath(record.path);
    if (!Number.isSafeInteger(record.bytes) || record.bytes < 0) {
      throw new Error("bad archive record");
    }
    const start = end + 1;
    if (start + record.bytes > data.length) throw new Error("short archive");
    yield {
      names,
      mode: record.mode,
      data: data.subarray(start, start + record.bytes),
    };
    offset = start + record.bytes;
  }
}

/**
 * Restores a file archive to `parts` under `base`. Each directory on the way
 * must be a real directory or missing. The files go into a new directory,
 * which then replaces the target, so nothing is written through a symlink.
 */
function unarchive(data, base, parts) {
  let parent = base;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    try {
      const stat = lstatSync(parent);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`${parent} is not a directory`);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      mkdirSync(parent, { mode: 0o700 });
    }
  }
  const staging = mkdtempSync(join(parent, ".hd-restore-"));
  try {
    writeRecords(data, staging);
    const target = join(parent, parts.at(-1));
    rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Writes the files of a file archive into the new directory `staging`. */
function writeRecords(data, staging) {
  for (const record of readArchive(data)) {
    const names = record.names;
    let dir = staging;
    for (const name of names.slice(0, -1)) {
      dir = join(dir, name);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const fd = openSync(
      join(dir, names.at(-1)),
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      (record.mode & 0o755) | 0o600,
    );
    try {
      writeSync(fd, record.data);
    } finally {
      closeSync(fd);
    }
  }
}

/**
 * Restores a file archive into the real directory `dir`, next to the files
 * that are in it (#1032). The files go into a new directory in `dir`. Then
 * each top-level name moves into `dir`, and a name that exists there fails
 * the restore, so nothing is replaced and nothing is written through a
 * symlink.
 */
function unarchiveInto(data, dir) {
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${dir} is not a directory`);
  }
  const staging = mkdtempSync(join(dir, ".hd-restore-"));
  try {
    writeRecords(data, staging);
    for (const name of readdirSync(staging).sort()) {
      const target = join(dir, name);
      if (existsOrLink(target)) throw new Error(`${target} exists`);
      renameSync(join(staging, name), target);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** True if `path` exists, also as a broken symlink. */
function existsOrLink(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

/** Loads node:sqlite, or returns null. It does not print its warning. */
async function loadSqlite() {
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    if (!String(warning?.message ?? warning).includes("SQLite")) {
      emitWarning.call(process, warning, ...rest);
    }
  };
  try {
    return await import("node:sqlite");
  } catch {
    return null;
  } finally {
    process.emitWarning = emitWarning;
  }
}

/**
 * Writes a consistent copy of the SQLite DB `db` to the new file `target`
 * with `VACUUM INTO`, from one read transaction, while opencode serve can
 * still write to it (#1112). Returns null, or why it did not: an error code
 * with no path or content of the DB.
 */
async function vacuumInto(db, target) {
  // A file that is not a SQLite DB is not opened, so SQLite does not
  // write to the -shm next to it.
  const header = Buffer.alloc(SQLITE_MAGIC.length);
  const fd = openSync(db, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  if (!header.equals(SQLITE_MAGIC)) return "not-sqlite";
  const sqlite = await loadSqlite();
  if (!sqlite) return "no-node-sqlite";
  let connection;
  try {
    connection = new sqlite.DatabaseSync(db, { readOnly: true });
    connection.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS}`);
    connection.prepare("VACUUM INTO ?").run(target);
    return null;
  } catch (error) {
    return String(error?.errstr ?? error?.code ?? "error").replace(
      /[^A-Za-z0-9 _-]/g,
      "",
    );
  } finally {
    try {
      connection?.close();
    } catch {}
  }
}

/**
 * Writes the opencode part. opencode.db comes from `VACUUM INTO` a new
 * temporary file, with no -wal and no -shm. Returns the part's size and
 * how opencode.db was copied: "vacuum", "files", or null for no DB.
 */
async function archiveOpencode(root, file, limit, only) {
  let stat;
  try {
    stat = lstatSync(join(root, OPENCODE_DB));
  } catch {}
  if (!stat?.isFile()) {
    return { size: archive(root, file, limit, new Set(), only), db: null };
  }
  const temp = mkdtempSync(join(tmpdir(), "hd-opencode-db-"));
  try {
    const copy = join(temp, OPENCODE_DB);
    const failed = await vacuumInto(join(root, OPENCODE_DB), copy);
    if (failed !== null) {
      process.stderr.write(
        `backup: the VACUUM INTO of opencode.db failed (${failed}), so the backup copies its files\n`,
      );
      return { size: archive(root, file, limit, new Set(), only), db: "files" };
    }
    const names = new Set(only);
    for (const name of OPENCODE_DB_SIDE) names.delete(name);
    const size = archive(
      root,
      file,
      limit,
      new Set(),
      names,
      new Map([[OPENCODE_DB, copy]]),
    );
    return { size, db: "vacuum" };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * Writes the parts of HOME_PARTS and the orb-backup part, if their
 * directories are real. Returns how opencode.db was copied, or null.
 */
async function archiveSessionParts(parts, dir, repo, home, limit) {
  let opencodeDb = null;
  for (const [name, path, only] of HOME_PARTS) {
    if (!isRealDir(home, path)) continue;
    if (name === "opencode") {
      const result = await archiveOpencode(
        join(home, ...path),
        join(dir, name),
        limit,
        only,
      );
      parts[name] = result.size;
      opencodeDb = result.db;
    } else {
      parts[name] = archive(
        join(home, ...path),
        join(dir, name),
        limit,
        new Set(),
        only,
      );
    }
  }
  if (isRealDir(repo, ORB_BACKUP)) {
    parts["orb-backup"] = archive(
      join(repo, ...ORB_BACKUP),
      join(dir, "orb-backup"),
      limit,
    );
  }
  return opencodeDb;
}

/** The field of the JSON line that says how opencode.db was copied. */
const dbField = (opencodeDb) => (opencodeDb ? { opencodeDb } : {});

/** Removes the parts of 0 bytes, which hold nothing. */
function dropEmptyParts(parts, dir) {
  for (const [name, size] of Object.entries(parts)) {
    if (size === 0) {
      delete parts[name];
      rmSync(join(dir, name), { force: true });
    }
  }
}

/** The backup of a husk with no repo: file archives only, with no git. */
async function prepareFiles(repo, home, limit, worktreesDir) {
  const dir = mkdtempSync(join(tmpdir(), "hd-backup-"));
  try {
    const parts = {};
    if (isRealDir(dirname(repo), [basename(repo)])) {
      parts.untracked = archive(
        repo,
        join(dir, "untracked"),
        limit,
        new Set([ORB_BACKUP.join("/")]),
      );
    }
    if (isRealDir(dirname(worktreesDir), [basename(worktreesDir)])) {
      parts["worktree-untracked"] = archive(
        worktreesDir,
        join(dir, "worktree-untracked"),
        limit,
      );
    }
    const opencodeDb = await archiveSessionParts(parts, dir, repo, home, limit);
    dropEmptyParts(parts, dir);
    return { dir, mode: "files", parts, ...dbField(opencodeDb) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

async function prepare(repo, home, limit, worktreesDir, noRepo) {
  if (noRepo) return await prepareFiles(repo, home, limit, worktreesDir);
  const head = git(repo, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], {
    allowFail: true,
  });
  if (!head.ok) return { repo: false };
  const dir = mkdtempSync(join(tmpdir(), "hd-backup-"));
  try {
    return await prepareIn(
      dir,
      repo,
      home,
      limit,
      worktreesDir,
      head.stdout.trim(),
    );
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** The checked-out branch of the work tree `cwd`, or null if it is detached. */
function currentBranch(cwd) {
  const branch = git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"], {
    allowFail: true,
  });
  return branch.ok ? branch.stdout.trim() : null;
}

/**
 * The git worktrees of `repo` that are real directories at
 * `<worktreesDir>/<id>`, each with a commit: [{id, path, ref, branch, head}].
 * `ref` names the worktree's HEAD from `repo`. A symlink is never followed:
 * not as `worktreesDir`, and not as a worktree.
 */
function listWorktrees(repo, worktreesDir) {
  const base = dirname(worktreesDir);
  if (!isRealDir(base, [basename(worktreesDir)])) return [];
  const list = git(repo, ["worktree", "list", "--porcelain", "-z"]).stdout;
  const worktrees = [];
  for (const line of list.split("\0")) {
    if (!line.startsWith("worktree ")) continue;
    const path = line.slice("worktree ".length);
    const id = basename(path);
    if (dirname(path) !== worktreesDir || !WORKTREE_ID.test(id)) continue;
    if (!isRealDir(worktreesDir, [id])) continue;
    const head = git(path, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], {
      allowFail: true,
    });
    if (!head.ok) continue;
    // The worktree's own name in .git/worktrees, which can differ from `id`.
    const gitDir = git(path, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
    worktrees.push({
      id,
      path,
      ref: `worktrees/${basename(gitDir)}/HEAD`,
      branch: currentBranch(path),
      head: head.stdout.trim(),
    });
  }
  return worktrees.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/**
 * Writes the uncommitted changes of the work tree `cwd` to `changesFile`,
 * and its untracked files that git does not ignore to `untrackedFile`, as
 * binary diffs. Returns their sizes: -1 over `limit`, and 0 for no file.
 */
async function writeWork(cwd, dir, changesFile, untrackedFile, limit, exclude) {
  const sizes = { changes: 0, untracked: 0 };
  // A copy of the index, so staged new files count as changes, and the
  // husk's own index does not change.
  const index = { GIT_INDEX_FILE: join(dir, "index") };
  const real = resolvePath(
    cwd,
    git(cwd, ["rev-parse", "--git-path", "index"]).stdout.trim(),
  );
  try {
    copyFileSync(real, index.GIT_INDEX_FILE);
  } catch {
    git(cwd, ["read-tree", "HEAD"], { env: index });
  }
  try {
    git(cwd, ["add", "-u", "--", "."], { env: index });
    const tracked = git(cwd, ["write-tree"], { env: index }).stdout.trim();
    sizes.changes = await gitToFile(
      cwd,
      [...DIFF, "HEAD", tracked],
      changesFile,
      limit,
    );

    const untracked = git(cwd, [
      "ls-files",
      "-z",
      "--others",
      "--exclude-standard",
      "--",
      ".",
      ...exclude,
    ]).stdout.split("\0");
    let untrackedBytes = 0;
    for (const path of untracked.filter(Boolean)) {
      untrackedBytes += lstatSync(join(cwd, path)).size;
    }
    if (untrackedBytes > limit) {
      sizes.untracked = -1;
    } else if (untrackedBytes > 0 || untracked.length > 1) {
      git(cwd, ["add", "-A", "--", ".", ...exclude], { env: index });
      const all = git(cwd, ["write-tree"], { env: index }).stdout.trim();
      sizes.untracked = await gitToFile(
        cwd,
        [...DIFF, tracked, all],
        untrackedFile,
        limit,
      );
    }
  } finally {
    rmSync(index.GIT_INDEX_FILE, { force: true });
  }
  for (const [name, file] of [
    ["changes", changesFile],
    ["untracked", untrackedFile],
  ]) {
    if (sizes[name] === 0) rmSync(file, { force: true });
  }
  return sizes;
}

async function prepareIn(dir, repo, home, limit, worktreesDir, head) {
  const parts = {};
  const worktrees = listWorktrees(repo, worktreesDir);

  const tips = ["HEAD", ...worktrees.map((w) => w.ref), "--branches"];
  const unpushed = git(repo, [
    "rev-list",
    "--count",
    ...tips,
    "--not",
    "--remotes",
  ]);
  if (Number(unpushed.stdout) > 0) {
    git(repo, [
      "bundle",
      "create",
      "-q",
      join(dir, "git"),
      ...tips,
      "--not",
      "--remotes",
    ]);
    const size = lstatSync(join(dir, "git")).size;
    parts.git = size > limit ? -1 : size;
  }

  const work = await writeWork(
    repo,
    dir,
    join(dir, "changes"),
    join(dir, "untracked"),
    limit,
    [`:(exclude)${ORB_BACKUP.join("/")}`],
  );
  parts.changes = work.changes;
  parts.untracked = work.untracked;

  const opencodeDb = await archiveSessionParts(parts, dir, repo, home, limit);

  if (worktrees.length > 0) {
    const meta = Buffer.from(
      JSON.stringify(
        worktrees.map(({ id, branch, head }) => ({ id, branch, head })),
      ),
    );
    writeFileSync(join(dir, "worktrees"), meta, { mode: 0o600 });
    parts.worktrees = meta.length > limit ? -1 : meta.length;
    // One diff file for each worktree, then one archive for each kind.
    const changesDir = join(dir, "wt-changes");
    const untrackedDir = join(dir, "wt-untracked");
    mkdirSync(changesDir, { mode: 0o700 });
    mkdirSync(untrackedDir, { mode: 0o700 });
    let changesOver = false;
    let untrackedOver = false;
    for (const worktree of worktrees) {
      const sizes = await writeWork(
        worktree.path,
        dir,
        join(changesDir, worktree.id),
        join(untrackedDir, worktree.id),
        limit,
        [],
      );
      if (sizes.changes === -1) changesOver = true;
      if (sizes.untracked === -1) untrackedOver = true;
    }
    parts["worktree-changes"] = changesOver
      ? -1
      : archive(changesDir, join(dir, "worktree-changes"), limit);
    parts["worktree-untracked"] = untrackedOver
      ? -1
      : archive(untrackedDir, join(dir, "worktree-untracked"), limit);
    rmSync(changesDir, { recursive: true, force: true });
    rmSync(untrackedDir, { recursive: true, force: true });
  }

  dropEmptyParts(parts, dir);
  return {
    dir,
    branch: currentBranch(repo),
    head,
    parts,
    ...dbField(opencodeDb),
  };
}

async function readStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > MAX_INPUT_BYTES) throw new Error("the backup is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Parses a backup file: a JSON header line, then the parts in its order. */
function parseBackup(data) {
  const end = data.indexOf(10);
  if (end < 0) throw new Error("the backup has no header");
  const header = JSON.parse(data.subarray(0, end).toString());
  if (header.version !== 1) throw new Error("unknown backup version");
  const files = header.mode === "files";
  if (files) {
    if (header.head !== null || header.branch !== null) {
      throw new Error("a backup with no repo has a head or a branch");
    }
  } else if (header.mode !== undefined) {
    throw new Error("unknown backup mode");
  } else {
    if (!/^[0-9a-f]{40}$/.test(header.head)) {
      throw new Error("bad head commit");
    }
    if (header.branch !== null && typeof header.branch !== "string") {
      throw new Error("bad branch");
    }
  }
  const parts = {};
  let offset = end + 1;
  for (const { name, bytes } of header.parts) {
    if (!PART_NAMES.includes(name) || name in parts) {
      throw new Error(`bad backup part ${JSON.stringify(name)}`);
    }
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("bad size");
    parts[name] = data.subarray(offset, offset + bytes);
    offset += bytes;
  }
  if (offset !== data.length) throw new Error("the backup has a bad size");
  if (files) {
    for (const name of Object.keys(parts)) {
      if (!FILES_PARTS.includes(name)) {
        throw new Error(`a backup with no repo has the part ${name}`);
      }
    }
  }
  return { files, branch: header.branch, head: header.head, parts };
}

/**
 * Reads and checks the worktree parts of a backup: [{id, branch, head,
 * changes, untracked}], with each diff a Buffer or undefined.
 */
function parseWorktrees(parts) {
  if (!parts.worktrees) {
    if (parts["worktree-changes"] || parts["worktree-untracked"]) {
      throw new Error("the backup has worktree diffs and no worktrees");
    }
    return [];
  }
  const list = JSON.parse(parts.worktrees.toString());
  if (!Array.isArray(list)) throw new Error("bad worktrees part");
  const worktrees = new Map();
  for (const entry of list) {
    const { id, branch, head } = entry ?? {};
    if (typeof id !== "string" || !WORKTREE_ID.test(id) || worktrees.has(id)) {
      throw new Error(`bad worktree ${JSON.stringify(id)}`);
    }
    if (typeof head !== "string" || !/^[0-9a-f]{40}$/.test(head)) {
      throw new Error("bad worktree head commit");
    }
    if (
      branch !== null &&
      (typeof branch !== "string" || branch.startsWith("-"))
    ) {
      throw new Error("bad worktree branch");
    }
    worktrees.set(id, { id, branch, head });
  }
  for (const kind of ["changes", "untracked"]) {
    const data = parts[`worktree-${kind}`];
    if (!data) continue;
    for (const record of readArchive(data)) {
      const worktree = worktrees.get(record.names.join("/"));
      if (record.names.length !== 1 || !worktree || worktree[kind]) {
        throw new Error(`bad worktree ${kind} record`);
      }
      worktree[kind] = record.data;
    }
  }
  return [...worktrees.values()];
}

/** Makes `worktreesDir` if it is missing. It must not be a symlink. */
function makeWorktreesDir(worktreesDir) {
  try {
    const stat = lstatSync(worktreesDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`${worktreesDir} is not a directory`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    mkdirSync(worktreesDir, { mode: 0o755 });
  }
}

/** Applies the binary diffs `patches` in the work tree `cwd`. */
function applyPatches(cwd, dir, patches) {
  for (const data of patches) {
    if (!data) continue;
    const patch = join(dir, "patch");
    writeFileSync(patch, data);
    git(cwd, ["apply", "--binary", "--whitespace=nowarn", patch]);
    rmSync(patch, { force: true });
  }
}

/** Restores each part of HOME_PARTS that the backup has. */
function restoreHomeParts(parts, home) {
  for (const [name, path] of HOME_PARTS) {
    if (parts[name]) unarchive(parts[name], home, path);
  }
}

/** Restores a backup with no repo: only files, and no git (#1032). */
function restoreFiles(repo, home, worktreesDir, parts) {
  if (parts.untracked) unarchiveInto(parts.untracked, repo);
  if (parts["worktree-untracked"]) {
    makeWorktreesDir(worktreesDir);
    unarchiveInto(parts["worktree-untracked"], worktreesDir);
  }
  restoreHomeParts(parts, home);
  if (parts["orb-backup"]) unarchive(parts["orb-backup"], repo, ORB_BACKUP);
  return { restored: true };
}

async function restore(repo, home, worktreesDir, noRepo) {
  // The first line of stdin is the clone's Basic auth value, or empty. The
  // token relay does not run yet, so a fetch cannot use the credential
  // helper. As in the clone, the value goes to git in GIT_CONFIG_*
  // variables only, never in arguments, and git does not save it.
  const input = await readStdin();
  const newline = input.indexOf(10);
  if (newline < 0 || newline > 4096) throw new Error("no auth line");
  const auth = input.subarray(0, newline).toString();
  if (!/^[A-Za-z0-9+/=]*$/.test(auth)) throw new Error("bad auth line");
  const fetchEnv = {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "http.https://github.com/.extraHeader",
    GIT_CONFIG_VALUE_1: auth ? `Authorization: Basic ${auth}` : "",
  };
  const { files, branch, head, parts } = parseBackup(
    input.subarray(newline + 1),
  );
  if (files !== noRepo) {
    throw new Error(
      noRepo
        ? "the backup is of a husk with a repo, and this husk has no repo"
        : "the backup is of a husk with no repo, and this husk has a repo",
    );
  }
  if (files) return restoreFiles(repo, home, worktreesDir, parts);
  const worktrees = parseWorktrees(parts);
  if (!isRealDir(repo, [".git"])) throw new Error(`${repo} has no git repo`);
  const dir = mkdtempSync(join(tmpdir(), "hd-restore-"));
  try {
    let fetched = false;
    // The bundle and HEAD need commits that a remote branch had. A clone
    // from a template has only the base branch, so fetch the others.
    const fetchOrigin = () => {
      if (fetched) return;
      fetched = true;
      // Every branch: a clone can track only its base branch.
      git(repo, ["fetch", "--quiet", "origin", FETCH_ALL], {
        allowFail: true,
        env: fetchEnv,
      });
    };
    if (parts.git) {
      const bundle = join(dir, "git.bundle");
      writeFileSync(bundle, parts.git);
      if (
        !git(repo, ["bundle", "verify", "-q", bundle], { allowFail: true }).ok
      )
        fetchOrigin();
      const refs = git(repo, ["bundle", "unbundle", bundle]).stdout;
      for (const line of refs.split("\n").filter(Boolean)) {
        const [sha, ref] = line.split(" ");
        if (!ref?.startsWith("refs/heads/") || !/^[0-9a-f]{40}$/.test(sha)) {
          continue;
        }
        git(repo, ["check-ref-format", ref]);
        git(repo, ["update-ref", ref, sha]);
      }
    }
    const exists = (commit) =>
      git(repo, ["cat-file", "-e", `${commit}^{commit}`], { allowFail: true })
        .ok;
    for (const commit of [head, ...worktrees.map((w) => w.head)]) {
      if (!exists(commit)) fetchOrigin();
      // A commit that was pushed is not in the bundle. After a squash merge
      // deletes its branch, no branch has it, but the remote can still
      // serve it by its SHA, as GitHub does for a pull request head.
      if (!exists(commit)) {
        git(repo, ["fetch", "--quiet", "origin", commit], {
          allowFail: true,
          env: fetchEnv,
        });
      }
      if (!exists(commit))
        throw new Error(`commit ${commit} is not in the repo`);
    }
    if (branch !== null) {
      if (branch.startsWith("-")) throw new Error("bad branch");
      git(repo, ["check-ref-format", "--branch", branch]);
      git(repo, ["checkout", "--quiet", "--force", "-B", branch, head, "--"]);
    } else {
      git(repo, ["checkout", "--quiet", "--force", "--detach", head, "--"]);
    }
    applyPatches(repo, dir, [parts.changes, parts.untracked]);
    if (worktrees.length > 0) makeWorktreesDir(worktreesDir);
    for (const worktree of worktrees) {
      // A new path only, so git never writes through a symlink there.
      const path = join(worktreesDir, worktree.id);
      try {
        lstatSync(path);
        throw new Error(`${path} exists`);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (worktree.branch !== null) {
        git(repo, ["check-ref-format", "--branch", worktree.branch]);
        git(repo, [
          "worktree",
          "add",
          "--quiet",
          "-B",
          worktree.branch,
          path,
          worktree.head,
        ]);
      } else {
        git(repo, [
          "worktree",
          "add",
          "--quiet",
          "--detach",
          path,
          worktree.head,
        ]);
      }
      applyPatches(path, dir, [worktree.changes, worktree.untracked]);
    }
    restoreHomeParts(parts, home);
    if (parts["orb-backup"]) unarchive(parts["orb-backup"], repo, ORB_BACKUP);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { restored: true };
}

const args = process.argv.slice(1);
const [command, repo, home] = args;
const absolute = (path) => typeof path === "string" && path.startsWith("/");
/** True if the optional marker file is given and exists (#1032). */
const noRepoAt = (path) => path !== undefined && existsSync(path);
try {
  let result;
  if (
    command === "prepare" &&
    repo &&
    home &&
    Number(args[3]) > 0 &&
    absolute(args[4]) &&
    args.length <= 6
  ) {
    result = await prepare(
      repo,
      home,
      Number(args[3]),
      resolvePath(args[4]),
      noRepoAt(args[5]),
    );
  } else if (
    command === "restore" &&
    repo &&
    home &&
    absolute(args[3]) &&
    args.length <= 5
  ) {
    result = await restore(repo, home, resolvePath(args[3]), noRepoAt(args[4]));
  } else {
    throw new Error(
      "usage: prepare <repo> <home> <limit> <worktrees> [<no-repo-marker>] | restore <repo> <home> <worktrees> [<no-repo-marker>]",
    );
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
  process.exitCode = 1;
}
