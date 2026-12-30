import { expect, test } from "bun:test";
import {
  createTestDb,
  type Db,
  MIGRATIONS,
  type Migration,
  one,
} from "./db.ts";
import { startServer } from "./test/harness.ts";

async function currentSchema(db: Db): Promise<string> {
  const row = await one<{ schema: string }>(
    db,
    "SELECT current_schema() AS schema",
  );
  return row?.schema ?? "";
}

async function schemaExists(db: Db, schema: string): Promise<boolean> {
  const row = await one<{ nspname: string }>(
    db,
    "SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = $1",
    [schema],
  );
  return row !== undefined;
}

test("each test database uses its own test_<random> schema and drops it on close", async () => {
  const db1 = await createTestDb();
  let schema1 = "";
  try {
    schema1 = await currentSchema(db1);
    expect(schema1).toMatch(/^test_[0-9a-f]{32}$/);
    const path = await one<{ search_path: string }>(db1, "SHOW search_path");
    expect(path?.search_path).toBe(schema1);

    await db1.query("INSERT INTO hosts (id, token_hash) VALUES ($1, $2)", [
      "host-1",
      "hash-1",
    ]);
    expect(await db1.query("SELECT id FROM hosts")).toEqual([{ id: "host-1" }]);
  } finally {
    await db1.close();
  }
  // A second close is a no-op, and queries after close reject.
  await db1.close();
  await expect(db1.query("SELECT 1")).rejects.toThrow("closed");
  await expect(db1.exec("SELECT 1")).rejects.toThrow("closed");
  await expect(db1.transaction(async () => 1)).rejects.toThrow("closed");

  const db2 = await createTestDb();
  try {
    const schema2 = await currentSchema(db2);
    expect(schema2).toMatch(/^test_[0-9a-f]{32}$/);
    expect(schema2).not.toBe(schema1);
    // Closing db1 again after db2 opened must not reset db2's search_path.
    await db1.close();
    expect(await currentSchema(db2)).toBe(schema2);
    expect(await db2.query("SELECT id FROM hosts")).toEqual([]);
    expect(await schemaExists(db2, schema2)).toBe(true);
    expect(await schemaExists(db2, schema1)).toBe(false);
  } finally {
    await db2.close();
  }
});

test("two open test databases stay isolated when one closes", async () => {
  const db1 = await createTestDb();
  const db2 = await createTestDb();
  try {
    const schema1 = await currentSchema(db1);
    const schema2 = await currentSchema(db2);
    expect(schema1).not.toBe(schema2);

    await db1.query("INSERT INTO hosts (id, token_hash) VALUES ($1, $2)", [
      "only-in-1",
      "hash-1",
    ]);
    await db2.query("INSERT INTO hosts (id, token_hash) VALUES ($1, $2)", [
      "only-in-2",
      "hash-2",
    ]);

    expect(await db1.query("SELECT id FROM hosts")).toEqual([
      { id: "only-in-1" },
    ]);
    expect(await db2.query("SELECT id FROM hosts")).toEqual([
      { id: "only-in-2" },
    ]);

    await db1.close();

    // Closing db1 does not drop or disturb db2's schema or data.
    expect(await currentSchema(db2)).toBe(schema2);
    expect(await db2.query("SELECT id FROM hosts")).toEqual([
      { id: "only-in-2" },
    ]);
  } finally {
    await db1.close();
    await db2.close();
  }
});

test("harness restart keeps the same schema and data, and close drops it", async () => {
  const h1 = await startServer();
  let schema = "";
  let h2 = h1;
  try {
    schema = await currentSchema(h1.db);
    expect(schema).toMatch(/^test_[0-9a-f]{32}$/);
    await h1.db.query("INSERT INTO hosts (id, token_hash) VALUES ($1, $2)", [
      "kept-host",
      "kept-hash",
    ]);
    h2 = await h1.restart();
    expect(await currentSchema(h2.db)).toBe(schema);
    expect(await h2.db.query("SELECT id FROM hosts")).toEqual([
      { id: "kept-host" },
    ]);
  } finally {
    await h2.close();
  }

  const check = await createTestDb();
  try {
    expect(await schemaExists(check, schema)).toBe(false);
  } finally {
    await check.close();
  }
});

test("close() with concurrent FK writes and an active transaction does not deadlock (#314)", async () => {
  const db = await createTestDb();
  let schema = "";
  try {
    schema = await currentSchema(db);
    await db.query(
      "INSERT INTO users (id, username, display_name, password_hash) VALUES ($1, $2, $3, $4)",
      ["user-1", "alice", "Alice", "hash"],
    );
    await db.query(
      "INSERT INTO projects (id, owner_user_id, repo, base_branch, husk_size, github_identity) VALUES ($1, $2, $3, $4, $5::text::jsonb, $6)",
      [
        "proj-1",
        "user-1",
        "org/repo",
        "main",
        JSON.stringify({ cpu: 1, memoryMib: 1024, diskGib: 10 }),
        "bot",
      ],
    );
    await db.query(
      "INSERT INTO threads (id, project_id, creator_user_id, title) VALUES ($1, $2, $3, $4)",
      ["thread-1", "proj-1", "user-1", "Test thread"],
    );
    await db.query("INSERT INTO hosts (id, token_hash) VALUES ($1, $2)", [
      "host-1",
      "hash-1",
    ]);

    // Hold a lock on turn_events before touching its FK parent threads, then
    // insert into turn_events after close() begins. If DROP SCHEMA runs before
    // the pool closes, it locks threads first and deadlocks (40P01) on turn_events.
    const txReady = Promise.withResolvers<void>();
    const closeStarted = Promise.withResolvers<void>();
    const txOutcome = db
      .transaction(async (tx) => {
        await tx.query("SELECT count(*) FROM turn_events");
        txReady.resolve();
        await closeStarted.promise;
        await Bun.sleep(25);
        await tx.query(
          "INSERT INTO turn_events (thread_id, turn_id, event) VALUES ($1, $2, $3::text::jsonb) RETURNING seq",
          ["thread-1", "turn-tx", JSON.stringify({ type: "note" })],
        );
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    await txReady.promise;

    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 16; i++) {
      writes.push(
        db
          .query(
            "INSERT INTO turn_events (thread_id, turn_id, event) VALUES ($1, $2, $3::text::jsonb) RETURNING seq",
            ["thread-1", `turn-${i}`, JSON.stringify({ type: "note", i })],
          )
          .catch((error: unknown) => error),
      );
      writes.push(
        db
          .query(
            "INSERT INTO templates (id, project_id, host_id, state) VALUES ($1, $2, $3, 'ready')",
            [`tpl-${i}`, "proj-1", "host-1"],
          )
          .catch((error: unknown) => error),
      );
    }

    // Yield one tick so queued writes enter the pool before close() runs.
    await Bun.sleep(0);
    const closing = db.close();
    closeStarted.resolve();
    await closing;

    expect(await txOutcome).toBeUndefined();
    const outcomes = await Promise.all(writes);
    for (const outcome of outcomes) {
      if (outcome instanceof Error) {
        const errno = (outcome as { errno?: string }).errno;
        expect(errno).not.toBe("40P01");
        expect(outcome.message).not.toMatch(/deadlock/i);
      }
    }
  } finally {
    await db.close();
  }

  const check = await createTestDb();
  try {
    expect(await schemaExists(check, schema)).toBe(false);
  } finally {
    await check.close();
  }
});

test("the migration to one git token for each user keeps the rows from before it valid (#765)", async () => {
  const db = await createTestDb();
  try {
    const step = MIGRATIONS.findIndex((m) =>
      m.sql.includes("PRIMARY KEY (husk_id, permission, user_id)"),
    );
    expect(step).toBeGreaterThan(0);
    // A schema of its own, in one transaction, so it has one connection.
    const schema = `m765_${crypto.randomUUID().replaceAll("-", "")}`;
    const rows = await db.transaction(async (tx) => {
      await tx.exec(
        `CREATE SCHEMA ${schema}; SET LOCAL search_path TO ${schema}`,
      );
      for (const migration of MIGRATIONS.slice(0, step))
        await tx.exec(migration.sql);
      const expires = new Date(Date.now() + 3_600_000);
      for (const [husk, permission, identity, user] of [
        ["husk-1", "write", "bot", null],
        ["husk-1", "read", "creator", null],
        ["husk-2", "write", "creator", "user-1"],
      ]) {
        await tx.query(
          `INSERT INTO husk_git_tokens (husk_id, permission, token_sealed, identity, login, repo, expires_at, user_id)
           VALUES ($1, $2, 'sealed', $3, 'login', 'org/repo', $4, $5)`,
          [husk, permission, identity, expires, user],
        );
      }
      await tx.exec((MIGRATIONS[step] as Migration).sql);
      // Each user of a husk and permission now has a row of their own.
      await tx.query(
        `INSERT INTO husk_git_tokens (husk_id, permission, token_sealed, identity, login, repo, expires_at, user_id)
         VALUES ('husk-2', 'write', 'sealed', 'creator', 'other', 'org/repo', $1, 'user-2')`,
        [expires],
      );
      const after = await tx.query(
        "SELECT husk_id, permission, identity, user_id FROM husk_git_tokens ORDER BY husk_id, permission, user_id",
      );
      await tx.exec(`DROP SCHEMA ${schema} CASCADE`);
      return after;
    });
    expect(rows).toEqual([
      {
        husk_id: "husk-1",
        permission: "read",
        identity: "creator",
        user_id: "",
      },
      { husk_id: "husk-1", permission: "write", identity: "bot", user_id: "" },
      {
        husk_id: "husk-2",
        permission: "write",
        identity: "creator",
        user_id: "user-1",
      },
      {
        husk_id: "husk-2",
        permission: "write",
        identity: "creator",
        user_id: "user-2",
      },
    ]);
  } finally {
    await db.close();
  }
});
