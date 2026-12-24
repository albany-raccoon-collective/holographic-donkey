import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  AdminHostListResponseSchema,
  type HostAutoUpdateReport,
} from "@holographic-donkey/protocol";
import {
  HOST_AUTO_UPDATE_ENDPOINT,
  HOST_AUTO_UPDATE_MAX_BODY_BYTES,
} from "./host-auto-update.ts";
import {
  activeUser,
  addHost,
  type Harness,
  reauth,
  startServer,
} from "./test/harness.ts";

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPORT: HostAutoUpdateReport = {
  on: true,
  lastCheck: "2026-12-23T10:00:00Z",
  lastResult: "up to date",
  failed: null,
  deployedCommit: "0963b9d4c1e2f3a4b5c6d7e8f90a1b2c3d4e5f60",
};

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const put = (
  headers: Record<string, string>,
  body: string | ReadableStream<Uint8Array> | null = JSON.stringify(REPORT),
  method = "PUT",
  base = h.huskBase,
) =>
  fetch(`${base}${HOST_AUTO_UPDATE_ENDPOINT.path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body,
  });
const rows = () =>
  h.db.query<{ host_id: string; report: unknown; received_at: unknown }>(
    "SELECT host_id, report, received_at FROM host_auto_updates ORDER BY host_id",
  );

async function adminHosts() {
  const admin = await activeUser(h, "admin", { admin: true });
  await reauth(h, admin);
  return async () => {
    const reply = await admin.client.req("GET", "/api/admin/hosts");
    expect(reply.status).toBe(200);
    return AdminHostListResponseSchema.parse(reply.body).hosts;
  };
}

test("a missing token, an unknown token, and a request from a browser are refused, and nothing is stored (#702)", async () => {
  const a = await addHost(h, "host-a");
  for (const headers of [
    {},
    { authorization: "" },
    { authorization: `Basic ${a}` },
    bearer(`${a}x`),
    bearer(`hdh_${"0".repeat(43)}`),
  ]) {
    expect((await put(headers)).status).toBe(401);
  }
  const browser = await put({ ...bearer(a), origin: "https://hd.example.lan" });
  expect(browser.status).toBe(403);
  for (const method of ["GET", "POST", "DELETE"]) {
    const reply = await put(
      bearer(a),
      method === "GET" ? null : JSON.stringify(REPORT),
      method,
    );
    expect(reply.status).toBe(405);
    expect(reply.headers.get("allow")).toBe("PUT");
  }
  // Only the husk listener serves it.
  expect(
    (await put(bearer(a), JSON.stringify(REPORT), "PUT", h.base)).status,
  ).toBe(404);
  expect(await rows()).toEqual([]);
  // The request log names the route and never the token.
  expect((await put(bearer(a))).status).toBe(204);
  expect(
    h.lines.some((line) =>
      line.includes(`"route":"${HOST_AUTO_UPDATE_ENDPOINT.path}"`),
    ),
  ).toBe(true);
  expect(h.lines.join("\n")).not.toContain(a);
});

test("a bad body gets 400, and a body over 8 KiB gets 413 (#702)", async () => {
  const a = await addHost(h, "host-a");
  for (const body of [
    "",
    "not json",
    "null",
    JSON.stringify({ ...REPORT, extra: 1 }),
    JSON.stringify({ ...REPORT, hostId: "host-b" }),
    JSON.stringify({ ...REPORT, deployedCommit: "0963b9d" }),
    JSON.stringify({ ...REPORT, lastResult: "x".repeat(1001) }),
  ]) {
    const reply = await put(bearer(a), body);
    expect(reply.status).toBe(400);
  }
  expect(await rows()).toEqual([]);

  // A valid report padded with spaces to exactly the limit passes.
  const json = JSON.stringify(REPORT);
  const atLimit =
    json + " ".repeat(HOST_AUTO_UPDATE_MAX_BODY_BYTES - json.length);
  expect((await put(bearer(a), atLimit)).status).toBe(204);
  await h.db.query("DELETE FROM host_auto_updates");

  // One byte more is refused, with a Content-Length and without one.
  const over = `${atLimit} `;
  expect((await put(bearer(a), over)).status).toBe(413);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(over.slice(0, 4096)));
      controller.enqueue(new TextEncoder().encode(over.slice(4096)));
      controller.close();
    },
  });
  expect((await put(bearer(a), stream)).status).toBe(413);
  expect(await rows()).toEqual([]);
});

test("a new report replaces the row of the host, and a host writes only its own row (#702)", async () => {
  const a = await addHost(h, "host-a");
  const b = await addHost(h, "host-b");
  expect((await put(bearer(a))).status).toBe(204);
  const first = await rows();
  expect(first).toHaveLength(1);
  expect(first[0]?.host_id).toBe("host-a");
  expect(new Date(first[0]?.received_at as string).getTime()).toBe(h.clock.t);

  h.clock.t += 60_000;
  const failed: HostAutoUpdateReport = {
    ...REPORT,
    on: false,
    lastResult: "failed",
    failed: {
      at: "2026-12-23T10:01:00Z",
      reason: "The services do not answer.",
    },
  };
  expect((await put(bearer(a), JSON.stringify(failed))).status).toBe(204);
  const second = await rows();
  expect(second).toHaveLength(1);
  expect(second[0]?.report).toEqual(failed);
  expect(new Date(second[0]?.received_at as string).getTime()).toBe(h.clock.t);

  // Host B's token writes host B's row, and host A's row stays.
  expect((await put(bearer(b))).status).toBe(204);
  const both = await rows();
  expect(both.map((row) => row.host_id)).toEqual(["host-a", "host-b"]);
  expect(both[0]?.report).toEqual(failed);
  expect(both[1]?.report).toEqual(REPORT);
});

test("GET /api/admin/hosts gives autoUpdate on every host: null with no report, and the last report (#702)", async () => {
  const hosts = await adminHosts();
  const a = await addHost(h, "host-a");
  await addHost(h, "host-b");
  const before = await hosts();
  expect(before.map((host) => [host.id, host.autoUpdate])).toEqual([
    ["host-a", null],
    ["host-b", null],
  ]);

  const receivedAt = new Date(h.clock.t).toISOString();
  expect((await put(bearer(a))).status).toBe(204);
  const after = await hosts();
  expect(after.map((host) => [host.id, host.autoUpdate])).toEqual([
    ["host-a", { report: REPORT, receivedAt }],
    ["host-b", null],
  ]);
});
