import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";

/**
 * The Postgres access the server needs. Production uses `Bun.SQL`; tests use
 * PGlite, a real Postgres compiled to WebAssembly, so CI needs no database.
 */
export interface Db {
  query<T = Row>(text: string, params?: unknown[]): Promise<T[]>;
  /** Runs SQL with several statements and no parameters, such as a migration. */
  exec(text: string): Promise<void>;
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type Row = Record<string, unknown>;

/** The first row, or undefined. */
export async function one<T = Row>(
  db: Db,
  text: string,
  params?: unknown[],
): Promise<T | undefined> {
  return (await db.query<T>(text, params))[0];
}

export function connectPostgres(url: string): Db {
  return wrapPostgres(new SQL(url));
}

function wrapPostgres(sql: SQL): Db {
  const wrap = (runner: SQL, inTransaction: boolean): Db => ({
    query: async <T>(text: string, params: unknown[] = []) =>
      [...(await runner.unsafe(text, params as never[]))] as T[],
    exec: async (text) => {
      await runner.unsafe(text);
    },
    transaction: async <T>(fn: (tx: Db) => Promise<T>): Promise<T> =>
      inTransaction
        ? fn(wrap(runner, true))
        : ((await sql.begin((tx) => fn(wrap(tx, true)))) as T),
    close: async () => {
      await sql.close();
    },
  });
  return wrap(sql, false);
}

function testSchemaName(): string {
  return `test_${crypto.randomUUID().replaceAll("-", "")}`;
}

function guardedDb(raw: Db, onClose: () => Promise<void>): Db {
  let closed = false;
  const open = () => {
    if (closed) throw new Error("Test database is closed");
  };
  return {
    query: async (text, params) => {
      open();
      return raw.query(text, params);
    },
    exec: async (text) => {
      open();
      return raw.exec(text);
    },
    transaction: async (fn) => {
      open();
      return raw.transaction(fn);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      await onClose();
    },
  };
}

async function dropPostgresSchema(
  serverUrl: string,
  schema: string,
): Promise<void> {
  // Close the test pool before calling this, then drop from a separate admin
  // connection so DROP SCHEMA ... CASCADE cannot deadlock with in-flight
  // queries on the test pool (#314). Terminate any lingering non-idle backend
  // tagged with this schema first so no abandoned transaction holds table locks.
  const admin = new SQL(serverUrl, { max: 1 });
  try {
    await admin.unsafe(
      `SELECT pg_terminate_backend(pid, 5000)
       FROM pg_stat_activity
       WHERE datname = current_database()
         AND pid <> pg_backend_pid()
         AND application_name = $1
         AND state IS DISTINCT FROM 'idle'`,
      [schema],
    );
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await admin.close();
  }
}

/**
 * A database for tests: one shared PGlite with a schema per test by default,
 * or with `HD_TEST_DATABASE_URL` set, a schema per test in that Postgres
 * database, dropped on close. With `migrate: false`, the schema is empty,
 * for tests of `migrate` itself.
 */
export async function createTestDb(
  options: { migrate?: boolean } = {},
): Promise<Db> {
  const migrated = options.migrate ?? true;
  const schema = testSchemaName();
  const serverUrl = process.env.HD_TEST_DATABASE_URL;
  if (serverUrl) {
    const raw = wrapPostgres(
      new SQL(serverUrl, {
        connection: { search_path: schema, application_name: schema },
      }),
    );
    const cleanup = async () => {
      try {
        await raw.close();
      } finally {
        await dropPostgresSchema(serverUrl, schema);
      }
    };
    try {
      await raw.exec(`CREATE SCHEMA ${schema}`);
      if (migrated) await migrate(raw);
    } catch (error) {
      await cleanup().catch(() => {});
      throw error;
    }
    return guardedDb(raw, cleanup);
  }

  // PGlite has one connection, so `search_path` is shared across the instance.
  // Serial tests reuse one shared PGlite; a concurrent caller gets its own.
  const useShared = !pgliteInUse;
  if (useShared) pgliteInUse = true;
  let pg: PGlite | undefined;
  const cleanup = async () => {
    try {
      if (!pg) return;
      if (useShared) {
        await pg.exec(
          `DROP SCHEMA IF EXISTS ${schema} CASCADE; SET search_path TO ''`,
        );
      } else {
        await pg.close();
      }
    } finally {
      if (useShared) pgliteInUse = false;
    }
  };
  try {
    pg = useShared ? await sharedPglite() : await startPglite();
    await pg.exec(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
    const raw = wrapPglite(pg);
    if (migrated) await migrate(raw);
    return guardedDb(raw, cleanup);
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}

/**
 * Starts the shared PGlite that tests create schemas in, if the tests use
 * PGlite. A new PGlite takes about 0.7 s to start, and over 5 s on a busy
 * machine. Call this before the tests, so that no test or hook pays for the
 * start (#293, #307).
 */
export async function prepareTestDb(): Promise<void> {
  if (!process.env.HD_TEST_DATABASE_URL) await sharedPglite();
}

type PGlite = import("@electric-sql/pglite").PGliteInterface;
let shared: Promise<PGlite> | undefined;
let pgliteInUse = false;

async function startPglite(): Promise<PGlite> {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite();
  await pg.waitReady;
  return pg;
}

function sharedPglite(): Promise<PGlite> {
  shared ??= startPglite();
  return shared;
}

function wrapPglite(pg: PGlite): Db {
  type Queryable = Pick<PGlite, "query" | "exec">;
  const wrap = (runner: Queryable, inTransaction: boolean): Db => ({
    query: async <T>(text: string, params: unknown[] = []) =>
      (await runner.query<T>(text, params)).rows,
    exec: async (text) => {
      await runner.exec(text);
    },
    transaction: (fn) =>
      inTransaction
        ? fn(wrap(runner, true))
        : pg.transaction((tx) => fn(wrap(tx, true))),
    close: () => pg.close(),
  });
  return wrap(pg, false);
}

/**
 * One migration: a file in `src/migrations/`. The name sets the order.
 * README.md ("Migrations") says how to add one.
 */
export interface Migration {
  name: string;
  sql: string;
}

/**
 * The count of migrations from before #967, when the version of a migration
 * was its index + 1 in one array. Their files are `0001-<slug>.sql` to
 * `0048-<slug>.sql`, and version N maps to the Nth of them. This count never
 * changes: each new migration has a time stamp name.
 */
export const LEGACY_MIGRATIONS = 48;

const LEGACY_NAME = /^(\d{4})-[a-z0-9]+(?:-[a-z0-9]+)*\.sql$/;
const STAMP_NAME =
  /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})-[a-z0-9]+(?:-[a-z0-9]+)*\.sql$/;

// The advisory lock that makes two starts at the same time create the table
// of names and map the legacy versions once.
const MIGRATION_LOCK =
  "SELECT pg_advisory_xact_lock(hashtext('hd-migrations'))";

const MIGRATIONS_DIR = join(import.meta.dir, "migrations");

/**
 * Reads the migration files of a directory, sorted by name. The server runs
 * from the repo's source (deploy/hd-server.service), so the files are in the
 * checkout next to this file.
 */
export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((name) => !name.startsWith("."))
    .sort()
    .map((name) => ({
      name,
      sql: readFileSync(join(dir, name), "utf8"),
    }));
}

// Each migration runs once, in the order of its name. Never edit or rename
// one that has shipped; add a new one instead.
export const MIGRATIONS: Migration[] = loadMigrations();

/**
 * Checks the names of the migrations, and gives them sorted by name. Throws
 * on a name that is not a legacy name or a time stamp name, on a gap or a
 * change in the order of the legacy names, and on a name that is there two
 * times.
 */
export function checkMigrations(migrations: Migration[]): Migration[] {
  const sorted = [...migrations].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const [index, { name }] of sorted.entries()) {
    if (index > 0 && sorted[index - 1]?.name === name)
      throw new Error(`Migration ${name} is there two times`);
    if (index < LEGACY_MIGRATIONS) {
      const number = LEGACY_NAME.exec(name)?.[1];
      if (Number(number) !== index + 1)
        throw new Error(
          `Migration ${index + 1} must have a name that starts with ${String(index + 1).padStart(4, "0")}-, not ${name}. The ${LEGACY_MIGRATIONS} legacy migrations must have no gap and keep their order.`,
        );
      continue;
    }
    if (LEGACY_NAME.test(name))
      throw new Error(
        `Migration ${name} has a number name after the ${LEGACY_MIGRATIONS} legacy migrations. A new migration has a UTC time stamp name: YYYYMMDDTHHMM-<slug>.sql`,
      );
    const stamp = STAMP_NAME.exec(name);
    if (!stamp || !validStamp(stamp.slice(1, 6).map(Number)))
      throw new Error(
        `Migration ${name} must have a UTC time stamp name: YYYYMMDDTHHMM-<slug>.sql, with a slug of a-z, 0-9, and -`,
      );
  }
  if (sorted.length < LEGACY_MIGRATIONS)
    throw new Error(
      `There are ${sorted.length} migrations, but the ${LEGACY_MIGRATIONS} legacy migrations must all be there`,
    );
  return sorted;
}

function validStamp([year, month, day, hour, minute]: number[]): boolean {
  const date = new Date(
    Date.UTC(year as number, (month as number) - 1, day, hour, minute),
  );
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === (month as number) - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute
  );
}

/**
 * Runs each migration that the database does not have, in the order of its
 * name, each in its own transaction. `schema_migration_names` records the name
 * of each migration that ran. A database from before #967 has only
 * `schema_migrations` with versions 1..N: the first start maps them to the
 * first N names, and runs none of them again.
 */
export async function migrate(
  db: Db,
  migrations: Migration[] = MIGRATIONS,
): Promise<void> {
  const sorted = checkMigrations(migrations);
  await db.transaction(async (tx) => {
    // Under the lock: two CREATE TABLE IF NOT EXISTS at the same time can fail.
    await tx.query(MIGRATION_LOCK);
    await tx.exec(
      "CREATE TABLE IF NOT EXISTS schema_migration_names (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    await mapLegacyVersions(tx, sorted);
  });
  const known = new Set(sorted.map((m) => m.name));
  const applied = await appliedNames(db);
  for (const name of applied)
    if (!known.has(name))
      throw new Error(
        `Migration ${name} ran on this database, but its file is not there. Do not rename or delete a migration that has shipped.`,
      );
  // The legacy migrations that ran must be the first ones, with no gap, and
  // a time stamp migration runs only after all of them.
  const missing = sorted
    .slice(0, LEGACY_MIGRATIONS)
    .findIndex((m) => !applied.has(m.name));
  const later =
    missing < 0
      ? undefined
      : sorted.slice(missing + 1).find((m) => applied.has(m.name));
  if (later)
    throw new Error(
      `Migration ${later.name} ran on this database, but legacy migration ${sorted[missing]?.name} did not run. The legacy migrations run first, with no gap.`,
    );
  for (const migration of sorted) {
    if (applied.has(migration.name)) continue;
    await db.transaction(async (tx) => {
      // The name first: if another start runs this migration now, the
      // primary key makes this insert wait for it, then insert nothing.
      const claimed = await tx.query(
        "INSERT INTO schema_migration_names (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING name",
        [migration.name],
      );
      if (claimed.length > 0) await tx.exec(migration.sql);
    });
  }
}

async function appliedNames(db: Db): Promise<Set<string>> {
  const rows = await db.query<{ name: string }>(
    "SELECT name FROM schema_migration_names",
  );
  return new Set(rows.map((row) => row.name));
}

/**
 * Maps the versions 1..N of `schema_migrations`, the table from before #967,
 * to the first N names, one time. The old table stays as it is, so the code
 * from before #967 still sees its versions after a rollback.
 */
async function mapLegacyVersions(db: Db, sorted: Migration[]): Promise<void> {
  if (await one(db, "SELECT 1 FROM schema_migration_names LIMIT 1")) return;
  const legacy = await one<{ found: string | null }>(
    db,
    "SELECT to_regclass('schema_migrations')::text AS found",
  );
  if (!legacy?.found) return;
  const rows = await db.query<{ version: number; applied_at: Date }>(
    "SELECT version, applied_at FROM schema_migrations ORDER BY version",
  );
  for (const [index, row] of rows.entries()) {
    if (Number(row.version) !== index + 1)
      throw new Error(
        `schema_migrations has a gap: version ${row.version} is there, but version ${index + 1} is not. Its versions must be 1..N.`,
      );
  }
  if (rows.length > LEGACY_MIGRATIONS)
    throw new Error(
      `schema_migrations has version ${rows.length}, but there are only ${LEGACY_MIGRATIONS} legacy migrations`,
    );
  for (const [index, row] of rows.entries())
    await db.query(
      "INSERT INTO schema_migration_names (name, applied_at) VALUES ($1, $2)",
      [sorted[index]?.name, row.applied_at],
    );
}
