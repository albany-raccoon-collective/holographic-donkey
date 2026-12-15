import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activeUser,
  type Harness,
  reauth,
  startServer,
} from "./test/harness.ts";

let h: Harness;
let dir: string;
let file: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hd-auto-update-status-"));
  file = join(dir, "auto-update.json");
  h = await startServer({ autoUpdateStatusFile: file });
});
afterEach(() => {
  h.close();
  rmSync(dir, { recursive: true, force: true });
});

// A status in the form that deploy/auto-update.sh writes after a rollback.
const failed = {
  on: false,
  lastCheck: "2026-12-15T03:50:02Z",
  lastResult:
    "failed: The update from aaaaaaaaaaaa to bbbbbbbbbbbb failed. Auto-update is off.",
  failed: {
    at: "2026-12-15T03:51:31Z",
    reason:
      "The update from aaaaaaaaaaaa to bbbbbbbbbbbb failed: the services do not answer after the restart.",
  },
};

test("an admin reads the auto-update state, and a missing or bad file is unknown (#67)", async () => {
  const admin = await activeUser(h, "admin", { admin: true });
  await reauth(h, admin);
  const read = async () => {
    const reply = await admin.client.req("GET", "/api/admin/auto-update");
    expect(reply.status).toBe(200);
    return reply.body.autoUpdate;
  };

  expect(await read()).toBeNull();
  writeFileSync(file, JSON.stringify(failed));
  expect(await read()).toEqual(failed);
  const on = { ...failed, on: true, failed: null };
  writeFileSync(file, JSON.stringify(on));
  expect(await read()).toEqual(on);

  for (const bad of [
    "not json",
    JSON.stringify({ ...failed, on: "yes" }),
    JSON.stringify({ ...failed, failed: { at: "yesterday", reason: "x" } }),
  ]) {
    writeFileSync(file, bad);
    expect(await read()).toBeNull();
  }
});

test("a user who is not an admin gets 403 forbidden from GET /api/admin/auto-update", async () => {
  writeFileSync(file, JSON.stringify(failed));
  const bob = await activeUser(h, "bob");
  await reauth(h, bob);
  const reply = await bob.client.req("GET", "/api/admin/auto-update");
  expect(reply.status).toBe(403);
  expect(reply.body.error.code).toBe("forbidden");
  expect(JSON.stringify(reply.body)).not.toContain("services do not answer");
});
