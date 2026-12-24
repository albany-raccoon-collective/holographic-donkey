import { afterEach, beforeEach, expect, test } from "bun:test";
import { FakeHostAgent, PROTOCOL_VERSION } from "@holographic-donkey/protocol";
import {
  activeUser,
  addHost,
  connectHost,
  type Harness,
  hostSocket,
  reauth,
  startServer,
  until,
} from "./test/harness.ts";

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

type HostView = {
  id: string;
  connected: boolean;
  connectedSince: string | null;
  registration: string;
  capacity: { cpus: { total: number; free: number } } | null;
  husks: number;
  autoUpdate: unknown;
};

test("an admin sees each host, whether it is connected now, and its last capacity (#60)", async () => {
  const admin = await activeUser(h, "admin", { admin: true });
  await reauth(h, admin);
  await addHost(h, "host-idle");
  const registeredAt = new Date(h.clock.t).toISOString();
  const { agent } = await connectHost(h, "host-live", {
    host: {
      capacity: {
        cpus: { total: 8, free: 5 },
        memoryMiB: { total: 16384, free: 8192 },
        diskGiB: { total: 100, free: 60 },
        gpus: [],
      },
    },
  });
  // The API reads the capacity from the database, and the hub writes it there
  // after it holds the capacity in memory, so wait for the column.
  await until(async () => {
    const rows = await h.db.query<{ capacity: unknown }>(
      "SELECT capacity FROM hosts WHERE id = 'host-live'",
    );
    return rows[0]?.capacity != null;
  });
  // One live husk, one deleted husk, and one failed husk on host-live.
  await h.db.query(
    `INSERT INTO projects (id, owner_user_id, repo, base_branch, husk_size, github_identity)
     VALUES ('p', $1, 'o/r', 'main', '{}'::jsonb, 'creator')`,
    [admin.id],
  );
  for (const [n, state] of [
    ["1", "running"],
    ["2", "deleted"],
    ["3", "failed"],
  ]) {
    await h.db.query(
      "INSERT INTO threads (id, project_id, creator_user_id, title) VALUES ($1, 'p', $2, 't')",
      [`thread-${n}`, admin.id],
    );
    await h.db.query(
      "INSERT INTO husks (id, thread_id, host_id, state) VALUES ($1, $2, 'host-live', $3)",
      [`husk-${n}`, `thread-${n}`, state],
    );
  }
  const hosts = async () => {
    const reply = await admin.client.req("GET", "/api/admin/hosts");
    expect(reply.status).toBe(200);
    return reply.body.hosts as HostView[];
  };

  expect(await hosts()).toEqual([
    {
      id: "host-idle",
      connected: false,
      connectedSince: null,
      registration: "none",
      capacity: null,
      husks: 0,
      autoUpdate: null,
    },
    {
      id: "host-live",
      connected: true,
      connectedSince: registeredAt,
      registration: "accepted",
      capacity: expect.objectContaining({ cpus: { total: 8, free: 5 } }),
      husks: 1,
      autoUpdate: null,
    },
  ]);

  // After the connection closes, the host is disconnected and keeps its last capacity.
  agent.disconnect();
  await until(() => !h.app.services.hub.isConnected("host-live"));
  const live = (await hosts()).find((host) => host.id === "host-live");
  expect(live).toMatchObject({
    connected: false,
    connectedSince: null,
    registration: "none",
    capacity: { cpus: { total: 8, free: 5 } },
  });
});

test("registration is none, refused-protocol, or accepted, from the hub (#733)", async () => {
  const admin = await activeUser(h, "admin", { admin: true });
  await reauth(h, admin);
  await addHost(h, "host-new");
  const old = await connectHost(h, "host-old", {
    host: { protocolVersion: PROTOCOL_VERSION - 1 },
  });
  expect(old.reply).toMatchObject({
    type: "register.rejected",
    reason: "incompatible-protocol",
  });
  await connectHost(h, "host-live");
  const registrations = async () => {
    const reply = await admin.client.req("GET", "/api/admin/hosts");
    expect(reply.status).toBe(200);
    return Object.fromEntries(
      (reply.body.hosts as HostView[]).map((host) => [
        host.id,
        { connected: host.connected, registration: host.registration },
      ]),
    );
  };
  expect(await registrations()).toEqual({
    "host-live": { connected: true, registration: "accepted" },
    "host-new": { connected: false, registration: "none" },
    "host-old": { connected: false, registration: "refused-protocol" },
  });

  // The refused host updates and registers: it is accepted.
  const updated = new FakeHostAgent({ hostId: "host-old" });
  const reply = await updated.connect(await hostSocket(h, old.token));
  expect(reply.type).toBe("register.accepted");
  expect((await registrations())["host-old"]).toEqual({
    connected: true,
    registration: "accepted",
  });
});

test("a user who is not an admin gets 403 forbidden from GET /api/admin/hosts", async () => {
  const bob = await activeUser(h, "bob");
  await reauth(h, bob);
  const reply = await bob.client.req("GET", "/api/admin/hosts");
  expect(reply.status).toBe(403);
  expect(reply.body.error.code).toBe("forbidden");
});
