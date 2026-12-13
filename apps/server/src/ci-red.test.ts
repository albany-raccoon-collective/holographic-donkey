import { expect, test } from "bun:test";
import { createTestDb } from "./db.ts";

// Temporary (#140): this test fails on purpose, to show that CI goes red.
test("CI goes red when a server test fails", async () => {
  const db = await createTestDb();
  const [row] = await db.query<{ version: string }>("SELECT version()");
  await db.close();
  expect(row?.version).toBe("deliberately wrong");
});
