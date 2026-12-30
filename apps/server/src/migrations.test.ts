import { afterEach, expect, test } from "bun:test";
import {
  checkMigrations,
  createTestDb,
  type Db,
  LEGACY_MIGRATIONS,
  loadMigrations,
  MIGRATIONS,
  type Migration,
  migrate,
} from "./db.ts";

// Each test runs on PGlite, and on Postgres 18 with HD_TEST_DATABASE_URL.

const open: Db[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.close();
});

async function emptyDb(): Promise<Db> {
  const db = await createTestDb({ migrate: false });
  open.push(db);
  return db;
}

/** A Db that records the SQL of each `exec`, also in transactions. */
function recording(db: Db, execs: string[]): Db {
  return {
    query: (text, params) => db.query(text, params),
    exec: async (text) => {
      execs.push(text);
      await db.exec(text);
    },
    transaction: (fn) => db.transaction((tx) => fn(recording(tx, execs))),
    close: () => db.close(),
  };
}

const LEGACY_TIME = new Date("2026-01-02T03:04:05.000Z");

/** Makes a database as the runner from before #967 did, at version `n`. */
async function legacyDb(n: number): Promise<Db> {
  const db = await emptyDb();
  await db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  for (const [index, migration] of MIGRATIONS.slice(0, n).entries()) {
    await db.exec(migration.sql);
    await db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)",
      [index + 1, LEGACY_TIME],
    );
  }
  return db;
}

async function names(db: Db): Promise<string[]> {
  const rows = await db.query<{ name: string }>(
    "SELECT name FROM schema_migration_names ORDER BY name",
  );
  return rows.map((row) => row.name);
}

function ranMigrations(execs: string[], migrations: Migration[]): string[] {
  const bySql = new Map(migrations.map((m) => [m.sql, m.name]));
  return execs.flatMap((sql) => {
    const name = bySql.get(sql);
    return name ? [name] : [];
  });
}

function stamped(name: string, table: string): Migration {
  return { name, sql: `CREATE TABLE ${table} (id int PRIMARY KEY);` };
}

const BRANCH_A = stamped("20990101T0000-branch-a.sql", "branch_a");
const BRANCH_B = stamped("20981231T2359-branch-b.sql", "branch_b");

test("the migration files are the 48 legacy files, and each has SQL", () => {
  expect(LEGACY_MIGRATIONS).toBe(48);
  expect(MIGRATIONS.length).toBeGreaterThanOrEqual(LEGACY_MIGRATIONS);
  expect(MIGRATIONS[0]?.name).toBe("0001-initial-schema.sql");
  expect(MIGRATIONS[47]?.name).toBe("0048-idle-wakeups.sql");
  expect(checkMigrations(MIGRATIONS)).toEqual(MIGRATIONS);
  for (const migration of MIGRATIONS)
    expect(migration.sql.trim().length).toBeGreaterThan(0);
});

test("an existing database at the last legacy version runs no migration again and keeps its data", async () => {
  const db = await legacyDb(LEGACY_MIGRATIONS);
  await db.query(
    "INSERT INTO users (id, username, display_name, password_hash) VALUES ('u1', 'ann', 'Ann', 'hash')",
  );
  const execs: string[] = [];
  await migrate(recording(db, execs));
  // Only the files after the legacy ones run, such as a new pull request's.
  expect(ranMigrations(execs, MIGRATIONS)).toEqual(
    MIGRATIONS.slice(LEGACY_MIGRATIONS).map((m) => m.name),
  );
  const rows = await db.query<{ name: string; applied_at: Date }>(
    "SELECT name, applied_at FROM schema_migration_names ORDER BY name",
  );
  expect(rows.map((row) => row.name)).toEqual(MIGRATIONS.map((m) => m.name));
  for (const row of rows.slice(0, LEGACY_MIGRATIONS))
    expect(new Date(row.applied_at).toISOString()).toBe(
      LEGACY_TIME.toISOString(),
    );
  // The old table stays, so the code from before #967 still sees it.
  const legacy = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM schema_migrations",
  );
  expect(legacy[0]?.count).toBe(LEGACY_MIGRATIONS);
  const users = await db.query("SELECT id FROM users");
  expect(users).toEqual([{ id: "u1" }]);

  // A second start runs nothing, and maps nothing again.
  const again: string[] = [];
  await migrate(recording(db, again));
  expect(ranMigrations(again, MIGRATIONS)).toEqual([]);
  expect((await names(db)).length).toBe(MIGRATIONS.length);
});

test("an existing database at an older legacy version maps its versions and runs only the rest", async () => {
  const db = await legacyDb(40);
  const execs: string[] = [];
  await migrate(recording(db, execs));
  expect(ranMigrations(execs, MIGRATIONS)).toEqual(
    MIGRATIONS.slice(40).map((m) => m.name),
  );
  expect(await names(db)).toEqual(MIGRATIONS.map((m) => m.name));
});

test("a new database runs all migrations in the order of their names", async () => {
  const db = await emptyDb();
  const all = [...MIGRATIONS, BRANCH_A, BRANCH_B];
  const shuffled = [...all].reverse();
  const execs: string[] = [];
  await migrate(recording(db, execs), shuffled);
  const order = all.map((m) => m.name).sort();
  expect(ranMigrations(execs, all)).toEqual(order);
  expect(await names(db)).toEqual(order);
  const legacy = await db.query(
    "SELECT to_regclass('schema_migrations')::text AS found",
  );
  expect(legacy).toEqual([{ found: null }]);
});

test("two migrations added on two branches both run on the next start", async () => {
  // Branch A merged first and ran; branch B merged later, with an older
  // time stamp, so its name sorts before the name of A.
  const db = await emptyDb();
  await migrate(db, [...MIGRATIONS, BRANCH_A]);
  const execs: string[] = [];
  await migrate(recording(db, execs), [...MIGRATIONS, BRANCH_A, BRANCH_B]);
  expect(ranMigrations(execs, [...MIGRATIONS, BRANCH_A, BRANCH_B])).toEqual([
    BRANCH_B.name,
  ]);
  expect(await db.query("SELECT * FROM branch_b")).toEqual([]);

  // Both branches merged before a start of a legacy database.
  const legacy = await legacyDb(LEGACY_MIGRATIONS);
  const both: string[] = [];
  await migrate(recording(legacy, both), [...MIGRATIONS, BRANCH_A, BRANCH_B]);
  expect(ranMigrations(both, [...MIGRATIONS, BRANCH_A, BRANCH_B])).toEqual([
    ...MIGRATIONS.slice(LEGACY_MIGRATIONS).map((m) => m.name),
    BRANCH_B.name,
    BRANCH_A.name,
  ]);
});

test("two starts at the same time run each migration once", async () => {
  const db = await emptyDb();
  const execs: string[] = [];
  const list = [...MIGRATIONS, BRANCH_A];
  await Promise.all([
    migrate(recording(db, execs), list),
    migrate(recording(db, execs), list),
  ]);
  expect(ranMigrations(execs, list)).toEqual(list.map((m) => m.name));
});

test("a gap or a change in the order of the legacy names is refused", () => {
  const legacy = MIGRATIONS.slice(0, LEGACY_MIGRATIONS);
  const gap = legacy.filter((m) => !m.name.startsWith("0005-"));
  expect(() => checkMigrations(gap)).toThrow(
    "Migration 5 must have a name that starts with 0005-, not 0006-",
  );
  const moved = legacy.map((m) =>
    m.name.startsWith("0005-") ? { ...m, name: "0049-moved.sql" } : m,
  );
  expect(() => checkMigrations(moved)).toThrow(
    "Migration 5 must have a name that starts with 0005-",
  );
  expect(() =>
    checkMigrations([...legacy, { name: "0049-next.sql", sql: "" }]),
  ).toThrow("A new migration has a UTC time stamp name");
  expect(() => checkMigrations(legacy.slice(0, 47))).toThrow(
    "the 48 legacy migrations must all be there",
  );
  for (const name of [
    "20261301T0000-bad-month.sql",
    "20261229T2460-bad-time.sql",
    "20261229-no-time.sql",
    "20261229T2321-Upper.sql",
    "20261229T2321-x.ts",
  ])
    expect(() => checkMigrations([...legacy, { name, sql: "" }])).toThrow(
      `Migration ${name} must have a UTC time stamp name`,
    );
  expect(() => checkMigrations([...legacy, BRANCH_A, BRANCH_A])).toThrow(
    `Migration ${BRANCH_A.name} is there two times`,
  );
});

test("a renamed migration that ran is refused, and runs nothing", async () => {
  const db = await emptyDb();
  await migrate(db, [...MIGRATIONS, BRANCH_A]);
  const renamed = { ...BRANCH_A, name: "20990101T0001-branch-a.sql" };
  const execs: string[] = [];
  await expect(
    migrate(recording(db, execs), [...MIGRATIONS, renamed]),
  ).rejects.toThrow(
    `Migration ${BRANCH_A.name} ran on this database, but its file is not there`,
  );
  expect(ranMigrations(execs, [renamed])).toEqual([]);
});

test("a gap in the versions of schema_migrations is refused", async () => {
  const db = await legacyDb(LEGACY_MIGRATIONS);
  await db.query("DELETE FROM schema_migrations WHERE version = 5");
  await expect(migrate(db)).rejects.toThrow(
    "schema_migrations has a gap: version 6 is there, but version 5 is not",
  );
  // The transaction of the map rolled back, so no name is recorded.
  expect(
    await db.query(
      "SELECT to_regclass('schema_migration_names')::text AS found",
    ),
  ).toEqual([{ found: null }]);
});

test("a legacy migration that did not run while a later one ran is refused", async () => {
  const db = await emptyDb();
  await migrate(db);
  await db.query("DELETE FROM schema_migration_names WHERE name LIKE '0005-%'");
  const execs: string[] = [];
  await expect(migrate(recording(db, execs))).rejects.toThrow(
    "ran on this database, but legacy migration 0005-secrets-version.sql did not run",
  );
  expect(ranMigrations(execs, MIGRATIONS)).toEqual([]);
});

test("loadMigrations reads the files of a directory sorted by name, without dot files", async () => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/hd-migrations-${crypto.randomUUID()}`;
  await Bun.write(`${dir}/b.sql`, "SELECT 2;");
  await Bun.write(`${dir}/a.sql`, "SELECT 1;");
  await Bun.write(`${dir}/.hidden`, "x");
  try {
    expect(loadMigrations(dir)).toEqual([
      { name: "a.sql", sql: "SELECT 1;" },
      { name: "b.sql", sql: "SELECT 2;" },
    ]);
  } finally {
    await Bun.$`rm -rf ${dir}`;
  }
});
