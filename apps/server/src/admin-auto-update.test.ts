import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AutoUpdateAlert,
  type HostAutoUpdateReport,
  SessionSchema,
} from "@holographic-donkey/protocol";
import {
  activeUser,
  addHost,
  Client,
  createUser,
  type Harness,
  PASSWORD,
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

// The alert in GET /api/session (#770). The harness clock starts at
// 2026-12-10T12:00:00Z.
const ALL_GOOD = {
  on: true,
  lastCheck: "2026-12-10T11:55:00Z",
  lastResult: "up to date",
  failed: null,
};
const HOST_REPORT: HostAutoUpdateReport = {
  ...ALL_GOOD,
  deployedCommit: null,
};

async function sessionAlert(
  user: Awaited<ReturnType<typeof activeUser>>,
): Promise<AutoUpdateAlert | undefined> {
  const reply = await user.client.req("GET", "/api/session");
  expect(reply.status).toBe(200);
  return SessionSchema.parse(reply.body).autoUpdate;
}

async function putHostReport(hostId: string, report: HostAutoUpdateReport) {
  await h.db.query(
    `INSERT INTO host_auto_updates (host_id, report, received_at)
     VALUES ($1, $2::text::jsonb, now())
     ON CONFLICT (host_id) DO UPDATE SET report = excluded.report`,
    [hostId, JSON.stringify(report)],
  );
}

test("an admin's session gives the auto-update alert with no recent authentication (#770)", async () => {
  // activeUser logs in, which counts as a recent authentication, so let it
  // end first.
  const admin = await activeUser(h, "admin", { admin: true });
  h.advance(11 * 60_000);
  const fresh = new Date(h.clock.t - 5 * 60_000).toISOString();
  const old = new Date(h.clock.t - 31 * 60_000).toISOString();
  const none = { on: false, failed: false, stale: false, failedHostIds: [] };

  const session = await admin.client.req("GET", "/api/session");
  expect(session.body.reauthUntil).toBeNull();
  expect((await admin.client.req("GET", "/api/admin/auto-update")).status).toBe(
    403,
  );

  // No status file: an unknown state, no alert.
  expect(await sessionAlert(admin)).toEqual(none);

  // All good.
  writeFileSync(file, JSON.stringify({ ...ALL_GOOD, lastCheck: fresh }));
  expect(await sessionAlert(admin)).toEqual({ ...none, on: true });

  // Failed, while on.
  writeFileSync(
    file,
    JSON.stringify({ ...ALL_GOOD, lastCheck: fresh, failed: failed.failed }),
  );
  expect(await sessionAlert(admin)).toEqual({
    ...none,
    on: true,
    failed: true,
  });

  // Off after a failure.
  writeFileSync(file, JSON.stringify(failed));
  expect(await sessionAlert(admin)).toEqual({ ...none, failed: true });

  // Off with no failure: not stale, as an old check is expected then.
  writeFileSync(
    file,
    JSON.stringify({ ...ALL_GOOD, on: false, lastCheck: old }),
  );
  expect(await sessionAlert(admin)).toEqual(none);

  // Stale: on, and the last check is older than 30 minutes, or missing.
  writeFileSync(file, JSON.stringify({ ...ALL_GOOD, lastCheck: old }));
  expect(await sessionAlert(admin)).toEqual({ ...none, on: true, stale: true });
  writeFileSync(file, JSON.stringify({ ...ALL_GOOD, lastCheck: null }));
  expect(await sessionAlert(admin)).toEqual({ ...none, on: true, stale: true });
  // Exactly 30 minutes is not stale yet.
  writeFileSync(
    file,
    JSON.stringify({
      ...ALL_GOOD,
      lastCheck: new Date(h.clock.t - 30 * 60_000).toISOString(),
    }),
  );
  expect(await sessionAlert(admin)).toEqual({ ...none, on: true });

  // The session response holds no failure details.
  writeFileSync(file, JSON.stringify(failed));
  const reply = await admin.client.req("GET", "/api/session");
  expect(JSON.stringify(reply.body)).not.toContain("services do not answer");
});

test("the alert lists the hosts whose last report has a failure (#770)", async () => {
  const admin = await activeUser(h, "admin", { admin: true });
  writeFileSync(file, JSON.stringify(ALL_GOOD));
  for (const id of ["host-a", "host-b", "host-c"]) await addHost(h, id);
  await putHostReport("host-a", HOST_REPORT);
  await putHostReport("host-c", {
    ...HOST_REPORT,
    on: false,
    failed: { at: null, reason: "the install failed" },
  });
  await putHostReport("host-b", {
    ...HOST_REPORT,
    failed: { at: "2026-12-10T11:00:00Z", reason: "the rebuild failed" },
  });
  expect(await sessionAlert(admin)).toEqual({
    on: true,
    failed: false,
    stale: false,
    failedHostIds: ["host-b", "host-c"],
  });

  // A new report with no failure removes the host. A stored report that
  // does not parse is not a failure.
  await putHostReport("host-b", HOST_REPORT);
  await h.db.query(
    "UPDATE host_auto_updates SET report = '\"{not json\"'::jsonb WHERE host_id = 'host-c'",
  );
  expect((await sessionAlert(admin))?.failedHostIds).toEqual([]);
  const reply = await admin.client.req("GET", "/api/session");
  expect(JSON.stringify(reply.body)).not.toContain('failed":{');
});

test("the session has no auto-update alert for a user who is not an admin, or before stage active (#770)", async () => {
  writeFileSync(file, JSON.stringify(failed));
  await addHost(h, "host-a");
  await putHostReport("host-a", {
    ...HOST_REPORT,
    failed: { at: null, reason: "the install failed" },
  });
  const bob = await activeUser(h, "bob");
  const reply = await bob.client.req("GET", "/api/session");
  expect(reply.status).toBe(200);
  expect(SessionSchema.parse(reply.body).autoUpdate).toBeUndefined();
  expect(JSON.stringify(reply.body)).not.toContain("autoUpdate");
  expect(JSON.stringify(reply.body)).not.toContain("host-a");

  // An admin who has only given the password, in stage second-factor.
  await createUser(h, "root", { admin: true });
  const half = new Client(h);
  await half.req("GET", "/api/auth/csrf");
  const login = await half.req("POST", "/api/auth/login", {
    username: "root",
    password: PASSWORD,
  });
  expect(login.body.stage).not.toBe("active");
  const early = await half.req("GET", "/api/session");
  expect(early.status).toBe(200);
  expect(early.body.stage).toBe(login.body.stage);
  expect(early.body.autoUpdate).toBeUndefined();
});
