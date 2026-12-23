import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FakeHostAgent,
  HOST_RELEASE_ENDPOINT,
  HostReleaseSchema,
  PROTOCOL_VERSION,
} from "@holographic-donkey/protocol";
import { RELEASE_WARN_INTERVAL_MS } from "./host-release.ts";
import {
  addHost,
  connectHost,
  createUser,
  type Harness,
  hostSocket,
  startServer,
  until,
} from "./test/harness.ts";

const COMMIT = "0963b9d4c1e2f3a4b5c6d7e8f90a1b2c3d4e5f60";

let h: Harness;
let dir: string;
let file: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hd-release-"));
  file = join(dir, "release.json");
  h = await startServer({ releaseFile: file });
});
afterEach(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

const release = (headers: Record<string, string> = {}, method = "GET") =>
  fetch(`${h.huskBase}${HOST_RELEASE_ENDPOINT.path}`, { method, headers });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const read = async (token: string) => {
  const reply = await release(bearer(token));
  expect(reply.status).toBe(200);
  expect(reply.headers.get("cache-control")).toBe("no-store");
  return HostReleaseSchema.parse(await reply.json());
};
const warnings = () =>
  h.lines.filter((line) => line.includes("no release to publish")).length;

/** A husk on `hostId` with one turn in each of `statuses`. */
async function husk(hostId: string, n: string, statuses: string[]) {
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
    "INSERT INTO husks (id, thread_id, host_id, state) VALUES ($1, $2, $3, 'running')",
    [`husk-${n}`, `thread-${n}`, hostId],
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
}

test("a host reads the commit from the release file and only its own running turns (#673)", async () => {
  const a = await addHost(h, "host-a");
  const b = await addHost(h, "host-b");
  writeFileSync(
    file,
    JSON.stringify({ commit: COMMIT, at: "2026-12-23T10:00:00Z" }),
  );
  await husk("host-a", "1", ["running", "completed", "queued"]);
  await husk("host-a", "2", ["running"]);
  await husk("host-b", "3", ["running", "running", "running"]);

  expect(await read(a)).toEqual({
    commit: COMMIT,
    runningTurns: 2,
    registration: "none",
  });
  expect(await read(b)).toEqual({
    commit: COMMIT,
    runningTurns: 3,
    registration: "none",
  });
  const c = await addHost(h, "host-c");
  expect((await read(c)).runningTurns).toBe(0);
  // The file is read on each request.
  const next = "f".repeat(40);
  writeFileSync(
    file,
    JSON.stringify({ commit: next, at: "2026-12-23T11:00:00Z" }),
  );
  expect((await read(a)).commit).toBe(next);
});

test("a missing token, an unknown token, and a request from a browser are refused (#673)", async () => {
  const a = await addHost(h, "host-a");
  writeFileSync(file, JSON.stringify({ commit: COMMIT }));
  for (const headers of [
    {},
    { authorization: "" },
    { authorization: `Basic ${a}` },
    { authorization: `Bearer ${a}x` },
    bearer(`hdh_${"0".repeat(43)}`),
  ]) {
    const reply = await release(headers);
    expect(reply.status).toBe(401);
    expect(await reply.text()).not.toContain(COMMIT);
  }
  const browser = await release({
    ...bearer(a),
    origin: "https://hd.example.lan",
  });
  expect(browser.status).toBe(403);
  expect(await browser.text()).not.toContain(COMMIT);

  for (const method of ["POST", "PUT", "DELETE"]) {
    const reply = await release(bearer(a), method);
    expect(reply.status).toBe(405);
    expect(reply.headers.get("allow")).toBe("GET");
  }

  // Only the husk listener serves it.
  const onWeb = await fetch(`${h.base}${HOST_RELEASE_ENDPOINT.path}`, {
    headers: bearer(a),
  });
  expect(onWeb.status).toBe(404);
  expect(await onWeb.text()).not.toContain(COMMIT);

  // The request log names the route and never the token.
  await read(a);
  const logged = h.lines.filter((line) =>
    line.includes(`"route":"${HOST_RELEASE_ENDPOINT.path}"`),
  );
  expect(logged.length).toBeGreaterThan(0);
  expect(h.lines.join("\n")).not.toContain(a);
});

test("a missing or bad release file gives a null commit, with at most one warning each minute (#673)", async () => {
  const a = await addHost(h, "host-a");
  expect((await read(a)).commit).toBeNull();
  expect(warnings()).toBe(1);
  for (const bad of [
    "not json",
    "null",
    "[]",
    JSON.stringify({}),
    JSON.stringify({ commit: null }),
    JSON.stringify({ commit: COMMIT.toUpperCase() }),
    JSON.stringify({ commit: COMMIT.slice(0, 12) }),
    JSON.stringify({ commit: 42 }),
  ]) {
    writeFileSync(file, bad);
    expect((await read(a)).commit).toBeNull();
  }
  expect(warnings()).toBe(1);
  h.advance(RELEASE_WARN_INTERVAL_MS);
  expect((await read(a)).commit).toBeNull();
  expect(warnings()).toBe(2);
  writeFileSync(file, JSON.stringify({ commit: COMMIT }));
  expect((await read(a)).commit).toBe(COMMIT);
  expect(warnings()).toBe(2);
  // A null commit in the file is no release, and also gets a warning.
  h.advance(RELEASE_WARN_INTERVAL_MS);
  writeFileSync(file, JSON.stringify({ commit: null }));
  expect((await read(a)).commit).toBeNull();
  expect(warnings()).toBe(3);
});

test("registration is refused-protocol after a version refusal, and accepted after a good register (#673)", async () => {
  const old = await connectHost(h, "host-a", {
    host: { protocolVersion: PROTOCOL_VERSION - 1 },
  });
  expect(old.reply).toMatchObject({
    type: "register.rejected",
    reason: "incompatible-protocol",
  });
  expect((await read(old.token)).registration).toBe("refused-protocol");
  // Another host's refusal does not count for host-b.
  const b = await addHost(h, "host-b");
  expect((await read(b)).registration).toBe("none");

  // The same host, updated to the right version.
  const updated = new FakeHostAgent({ hostId: "host-a" });
  const reply = await updated.connect(await hostSocket(h, old.token));
  expect(reply.type).toBe("register.accepted");
  expect((await read(old.token)).registration).toBe("accepted");

  // The accepted register cleared the refusal: a dropped connection is none.
  updated.disconnect();
  await until(() => !h.app.services.hub.isConnected("host-a"));
  expect((await read(old.token)).registration).toBe("none");
});
