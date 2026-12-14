import { expect, test } from "bun:test";
import { createTestDb, type Db, one } from "./db.ts";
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
