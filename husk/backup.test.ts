import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

// husk/backup.mjs with a real opencode DB (#1112): the opencode part holds a
// consistent copy of opencode.db from `VACUUM INTO`, also while a writer has
// the DB open, or the files as they are if that fails. The host agent tests
// (apps/host-agent/src/agent.test.ts) cover the rest of the script.

const SCRIPT = readFileSync(join(import.meta.dir, "backup.mjs"), "utf8");
const OPENCODE = ".local/share/opencode";

const dirs: string[] = [];
const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A new husk with no repo (#1032): {root, home, data}. */
function husk() {
  const root = mkdtempSync(join(tmpdir(), "hd-backup-test-"));
  dirs.push(root);
  const home = join(root, "home");
  const data = join(home, OPENCODE);
  mkdirSync(join(data, "storage/session"), { recursive: true });
  writeFileSync(join(data, "storage/session/s1.json"), '{"id":"s1"}\n');
  mkdirSync(join(root, "worktrees"));
  // The TMPDIR of the script, so a test sees each file that it leaves.
  mkdirSync(join(root, "tmp"));
  writeFileSync(join(root, "no-repo"), "");
  return { root, home, data };
}

type Husk = ReturnType<typeof husk>;

function run(h: Husk, args: string[], stdin?: Buffer, flags: string[] = []) {
  const result = Bun.spawnSync(
    ["node", ...flags, "--input-type=module", "-e", SCRIPT, "--", ...args],
    {
      stdin: stdin ?? "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, TMPDIR: join(h.root, "tmp") },
    },
  );
  const stdout = result.stdout.toString();
  return {
    exitCode: result.exitCode,
    stdout,
    stderr: result.stderr.toString(),
    json: JSON.parse(stdout.trim().split("\n").at(-1) ?? "null"),
  };
}

/** Runs prepare and returns its output and the backup file, as the host agent writes it. */
function prepare(h: Husk, flags: string[] = []) {
  const out = run(
    h,
    [
      "prepare",
      join(h.root, "repo"),
      h.home,
      String(64 * 1024 * 1024),
      join(h.root, "worktrees"),
      join(h.root, "no-repo"),
    ],
    undefined,
    flags,
  );
  expect(out.exitCode).toBe(0);
  const { dir, parts } = out.json;
  dirs.push(dir);
  const names = Object.keys(parts);
  const header = `${JSON.stringify({
    version: 1,
    mode: "files",
    branch: null,
    head: null,
    parts: names.map((name) => ({ name, bytes: parts[name] })),
  })}\n`;
  const backup = Buffer.concat([
    Buffer.from(header),
    ...names.map((name) => readFileSync(join(dir, name))),
  ]);
  return { ...out, backup, part: readFileSync(join(dir, "opencode")) };
}

function restore(h: Husk, backup: Buffer) {
  const out = run(
    h,
    [
      "restore",
      join(h.root, "repo"),
      h.home,
      join(h.root, "worktrees"),
      join(h.root, "no-repo"),
    ],
    Buffer.concat([Buffer.from("\n"), backup]),
  );
  expect(out.json).toEqual({ restored: true });
  return out;
}

/** The paths of the records of a file archive. */
function archivePaths(data: Buffer): string[] {
  const paths: string[] = [];
  let offset = 0;
  while (offset < data.length) {
    const end = data.indexOf(10, offset);
    const record = JSON.parse(data.subarray(offset, end).toString());
    paths.push(record.path);
    offset = end + 1 + record.bytes;
  }
  return paths;
}

/** A DB in WAL mode whose rows are only in its WAL, with the writer open. */
function walDb(data: string): Database {
  const db = new Database(join(data, "opencode.db"));
  open.push(db);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA wal_autocheckpoint = 0");
  db.exec("CREATE TABLE session (id TEXT, title TEXT)");
  const insert = db.prepare("INSERT INTO session VALUES (?, ?)");
  for (let i = 0; i < 200; i++) insert.run(`s${i}`, `secret-title-${i}`);
  return db;
}

function rowsOf(file: string) {
  const db = new Database(file, { readonly: true });
  try {
    return {
      count: (
        db.query("SELECT count(*) AS n FROM session").get() as { n: number }
      ).n,
      integrity: (
        db.query("PRAGMA integrity_check").get() as { integrity_check: string }
      ).integrity_check,
    };
  } finally {
    db.close();
  }
}

test("the opencode part holds a consistent opencode.db from VACUUM INTO while a writer has it open, with no -wal or -shm, and a restore removes an old -wal and -shm (#1112)", () => {
  const h = husk();
  const writer = walDb(h.data);
  // The rows are only in the WAL: the DB file alone does not have them.
  const alone = join(h.root, "alone.db");
  copyFileSync(join(h.data, "opencode.db"), alone);
  expect(() => rowsOf(alone)).toThrow();
  expect(existsSync(join(h.data, "opencode.db-wal"))).toBe(true);
  // An open write transaction, which the copy must not hold or wait for.
  writer.exec("BEGIN IMMEDIATE");
  writer.exec("INSERT INTO session VALUES ('uncommitted', 'x')");

  const out = prepare(h);
  writer.exec("ROLLBACK");
  expect(out.json.opencodeDb).toBe("vacuum");
  expect(out.stderr).toBe("");
  // No path or content of the DB in the JSON line.
  expect(out.stdout).not.toContain(h.home);
  expect(out.stdout).not.toContain("secret-title");
  expect(Object.keys(out.json).sort()).toEqual([
    "dir",
    "mode",
    "opencodeDb",
    "parts",
  ]);
  expect(archivePaths(out.part)).toEqual([
    "opencode.db",
    "storage/session/s1.json",
  ]);
  // The temporary copy is gone.
  expect(readdirSync(join(h.root, "tmp"))).toEqual([basename(out.json.dir)]);

  // The target has an old WAL and shm, which must not go into the new DB.
  const target = husk();
  writeFileSync(join(target.data, "opencode.db-wal"), "old wal\n");
  writeFileSync(join(target.data, "opencode.db-shm"), "old shm\n");
  writeFileSync(join(target.data, "opencode.db"), "old db\n");
  restore(target, out.backup);
  expect(readdirSync(target.data).sort()).toEqual(["opencode.db", "storage"]);
  expect(rowsOf(join(target.data, "opencode.db"))).toEqual({
    count: 200,
    integrity: "ok",
  });
  expect(
    readFileSync(join(target.data, "storage/session/s1.json"), "utf8"),
  ).toBe('{"id":"s1"}\n');
});

test("if the VACUUM INTO fails, the opencode part has the files as they are, the JSON line says so, and they restore as a backup from before #1112 does", () => {
  const h = husk();
  writeFileSync(join(h.data, "opencode.db"), "not a db /secret/path\n");
  writeFileSync(join(h.data, "opencode.db-wal"), "wal\n");
  writeFileSync(join(h.data, "opencode.db-shm"), "shm\n");
  const out = prepare(h);
  expect(out.json.opencodeDb).toBe("files");
  expect(out.stderr).toBe(
    "backup: the VACUUM INTO of opencode.db failed (not-sqlite), so the backup copies its files\n",
  );
  expect(out.stdout).not.toContain(h.home);
  expect(archivePaths(out.part)).toEqual([
    "opencode.db",
    "opencode.db-shm",
    "opencode.db-wal",
    "storage/session/s1.json",
  ]);
  const target = husk();
  restore(target, out.backup);
  for (const [name, text] of [
    ["opencode.db", "not a db /secret/path\n"],
    ["opencode.db-wal", "wal\n"],
    ["opencode.db-shm", "shm\n"],
  ] as const) {
    expect(readFileSync(join(target.data, name), "utf8")).toBe(text);
  }
});

test("with no node:sqlite, the opencode part has the files as they are (#1112)", () => {
  const h = husk();
  walDb(h.data);
  const out = prepare(h, ["--no-experimental-sqlite"]);
  expect(out.json.opencodeDb).toBe("files");
  expect(out.stderr).toContain("(no-node-sqlite)");
  expect(archivePaths(out.part)).toContain("opencode.db-wal");
  // A copy of the files of a writer with no open transaction restores too.
  const target = husk();
  restore(target, out.backup);
  expect(rowsOf(join(target.data, "opencode.db"))).toEqual({
    count: 200,
    integrity: "ok",
  });
});

test("a DB that stays locked gives the file copy after the busy timeout of 5 s (#1112)", () => {
  const h = husk();
  const db = new Database(join(h.data, "opencode.db"));
  open.push(db);
  db.exec("CREATE TABLE session (id TEXT)");
  db.exec("BEGIN EXCLUSIVE");
  db.exec("INSERT INTO session VALUES ('s1')");
  const start = Date.now();
  const out = prepare(h);
  const took = Date.now() - start;
  db.exec("ROLLBACK");
  expect(out.json.opencodeDb).toBe("files");
  expect(out.stderr).toContain("(database is locked)");
  expect(took).toBeGreaterThanOrEqual(4500);
  expect(took).toBeLessThan(15000);
}, 30000);

test("an opencode.db that is a symlink is not read, and gives no opencodeDb field (#1112)", () => {
  const h = husk();
  const outside = join(h.root, "outside.db");
  walDb(h.root).close();
  open.length = 0;
  copyFileSync(join(h.root, "opencode.db"), outside);
  symlinkSync(outside, join(h.data, "opencode.db"));
  const out = prepare(h);
  expect(out.json.opencodeDb).toBeUndefined();
  expect(archivePaths(out.part)).toEqual(["storage/session/s1.json"]);
});
