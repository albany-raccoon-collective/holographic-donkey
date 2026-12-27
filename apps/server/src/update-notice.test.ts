import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HD_UPDATED_KIND } from "./host-release.ts";
import {
  addHost,
  createUser,
  type Harness,
  startServer,
} from "./test/harness.ts";

// A thread notice "HD updated at <time>" for each thread whose turn rode
// through an update (#880). At each start, the server compares the commit of
// the release file with the commit that the last start stored.

const OLD = "0963b9d4c1e2f3a4b5c6d7e8f90a1b2c3d4e5f60";
const NEW = "f1e2d3c4b5a697887766554433221100ffeeddcc";

let h: Harness;
let dir: string;
let file: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hd-update-notice-"));
  file = join(dir, "release.json");
});
afterEach(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

const writeRelease = (commit: string, at = "2026-12-27T05:15:40Z") =>
  writeFileSync(file, JSON.stringify({ commit, at }));

/** Starts the server, and waits for its start-up check. */
async function start(): Promise<void> {
  h = await startServer({ releaseFile: file });
  await h.app.started;
}

/** Restarts the server, as an update does, and waits for its check. */
async function restart(): Promise<void> {
  h = await h.restart();
  await h.app.started;
}

/** A thread with a husk on host-a and one turn in each of `statuses`. */
async function thread(n: string, statuses: string[]): Promise<string> {
  const user = await createUser(h, `user-${n}`);
  await h.db.query(
    `INSERT INTO projects (id, owner_user_id, repo, base_branch, husk_size, github_identity)
     VALUES ($1, $2, 'o/r', 'main', '{}'::jsonb, 'creator')`,
    [`p-${n}`, user],
  );
  await h.db.query(
    "INSERT INTO threads (id, project_id, creator_user_id, title) VALUES ($1, $2, $3, 't')",
    [`thread-${n}`, `p-${n}`, user],
  );
  await h.db.query(
    "INSERT INTO husks (id, thread_id, host_id, state) VALUES ($1, $2, 'host-a', 'running')",
    [`husk-${n}`, `thread-${n}`],
  );
  for (const status of statuses) {
    const turnId = crypto.randomUUID();
    await h.db.query(
      "INSERT INTO messages (turn_id, thread_id, sender_user_id, text) VALUES ($1, $2, $3, 'x')",
      [turnId, `thread-${n}`, user],
    );
    await h.db.query(
      "INSERT INTO turns (id, thread_id, sender_user_id, husk_id, status) VALUES ($1, $2, $3, $4, $5)",
      [turnId, `thread-${n}`, user, `husk-${n}`, status],
    );
  }
  return `thread-${n}`;
}

const notices = () =>
  h.db.query<{ thread_id: string; message: string; kind: string | null }>(
    "SELECT thread_id, message, kind FROM thread_notices ORDER BY id",
  );

const stored = async () =>
  (
    await h.db.query<{ release_commit: string | null }>(
      "SELECT release_commit FROM install_settings",
    )
  )[0]?.release_commit;

test("a start with a new release commit gives one notice on each thread with a running turn only (#880)", async () => {
  writeRelease(OLD);
  await start();
  expect(await stored()).toBe(OLD);
  await addHost(h, "host-a");
  const running = await thread("1", ["completed", "running"]);
  await thread("2", ["completed", "queued"]);
  await thread("3", ["failed", "cancelled"]);
  expect(await notices()).toEqual([]);

  writeRelease(NEW);
  await restart();
  expect(await notices()).toEqual([
    {
      thread_id: running,
      message: "HD updated at 2026-12-27T05:15:40Z (f1e2d3c4b5a6).",
      kind: HD_UPDATED_KIND,
    },
  ]);
  expect(await stored()).toBe(NEW);
  // The next start with the same commit gives no second notice.
  await restart();
  expect(await notices()).toHaveLength(1);
});

test("a start with the same release commit gives no notice (#880)", async () => {
  writeRelease(OLD);
  await start();
  await addHost(h, "host-a");
  await thread("1", ["running"]);
  writeRelease(OLD, "2026-12-27T06:00:00Z");
  await restart();
  expect(await notices()).toEqual([]);
  expect(await stored()).toBe(OLD);
});

test("a missing or bad release file gives no notice and keeps the stored commit (#880)", async () => {
  writeRelease(OLD);
  await start();
  await addHost(h, "host-a");
  await thread("1", ["running"]);

  rmSync(file);
  await restart();
  writeFileSync(file, "not json");
  await restart();
  writeFileSync(file, JSON.stringify({ commit: "010e428", at: null }));
  await restart();
  writeFileSync(file, JSON.stringify({ commit: null }));
  await restart();
  expect(h.lines.join("\n")).not.toContain("update notices not posted");
  expect(await notices()).toEqual([]);
  expect(await stored()).toBe(OLD);

  // The stored commit stays, so the next valid new commit gives the notice.
  writeRelease(NEW);
  await restart();
  expect(await notices()).toHaveLength(1);
});

test("the first start with a release file stores the commit and gives no notice (#880)", async () => {
  await start();
  await addHost(h, "host-a");
  await thread("1", ["running"]);
  expect(await stored()).toBeNull();
  writeRelease(NEW);
  await restart();
  expect(await notices()).toEqual([]);
  expect(await stored()).toBe(NEW);
});

test("a release file with no valid time gives the time of the start (#880)", async () => {
  writeRelease(OLD);
  await start();
  await addHost(h, "host-a");
  const running = await thread("1", ["running"]);
  writeFileSync(file, JSON.stringify({ commit: NEW }));
  await restart();
  const at = new Date(h.clock.t).toISOString().replace(/\.\d{3}Z$/, "Z");
  expect(await notices()).toEqual([
    {
      thread_id: running,
      message: `HD updated at ${at} (f1e2d3c4b5a6).`,
      kind: HD_UPDATED_KIND,
    },
  ]);
});
