import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  createTransportPair,
  decodeControlPlaneMessage,
  decodeHostMessage,
  decodeStreamFrame,
  encodeControl,
  FakeHostAgent,
  type FakeHostAgentOptions,
  type Frame,
  type HuskMcp,
  type HuskStateReport,
  PROTOCOL_VERSION,
  type Transport,
} from "@holographic-donkey/protocol";
import { createTestDb, type Db } from "./db.ts";
import {
  HostHub,
  type HubHandlers,
  INTEGRATION_NOT_AVAILABLE,
  INTEGRATION_NOT_AVAILABLE_CODE,
  MAX_PORTAL_CHANNELS,
  MAX_PORTAL_WAITERS,
  PortalBusyError,
} from "./hub.ts";
import { MemoryKv } from "./kv.ts";
import { createLogger } from "./log.ts";
import { until } from "./test/harness.ts";

let db: Db;
let hub: HostHub;
let reports: HuskStateReport[];
/** The hub's `mcp` handler. Default: a JSON-RPC answer with the request's id. */
let mcpHandler: HubHandlers["mcp"];
/** Every frame on every connection, checked against the validators. */
let frames: { from: "host" | "control-plane"; frame: Frame }[];

beforeEach(async () => {
  db = await createTestDb();
  reports = [];
  frames = [];
  mcpHandler = async (_hostId, request) => ({
    ok: true,
    answer: {
      jsonrpc: "2.0",
      id: "id" in request.message ? request.message.id : 0,
      result: { huskId: request.huskId },
    },
  });
  hub = new HostHub(
    db,
    new MemoryKv(),
    createLogger(() => {}),
  );
  hub.handlers = {
    env: async () => ({
      ok: true,
      entries: [],
      portalUrl: null,
      threadId: null,
    }),
    // A fake host asks for a clone token in every spawn (#64).
    token: async (_hostId, message) =>
      message.request.kind === "github"
        ? {
            ok: true,
            kind: "github",
            token: "test-token-not-real",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            identity: { kind: "creator", login: "fake-creator" },
          }
        : { ok: false, error: { code: "no-active-turn", message: "none" } },
    mcp: (hostId, request) => mcpHandler(hostId, request),
    wake: async () => ({
      ok: false,
      error: { code: "unavailable", message: "none" },
    }),
    huskState: async (_hostId, report) => {
      reports.push(report);
    },
    huskServices: async () => {},
    registered: async () => {},
    capacity: () => {},
    disconnected: () => {},
  };
  await db.query("INSERT INTO hosts (id, token_hash) VALUES ('host-1', 'x')");
});

afterEach(async () => {
  hub.closeAll();
  // Every frame either side sent passes the packages/protocol validators.
  for (const { from, frame } of frames) {
    if (typeof frame === "string") {
      if (from === "host") decodeHostMessage(frame);
      else decodeControlPlaneMessage(frame);
    } else {
      decodeStreamFrame(frame);
    }
  }
  await db.close();
});

/** A transport pair that records frames, with the hub on one end. */
function pair(hostId = "host-1"): Transport {
  const [hostEnd, hubEnd] = createTransportPair();
  const tap = (end: Transport, from: "host" | "control-plane"): void => {
    const send = end.send.bind(end);
    end.send = (frame) => {
      frames.push({ from, frame });
      send(frame);
    };
  };
  tap(hostEnd, "host");
  tap(hubEnd, "control-plane");
  hub.accept(hubEnd, hostId);
  return hostEnd;
}

async function connect(options: Partial<FakeHostAgentOptions> = {}) {
  const agent = new FakeHostAgent({ hostId: "host-1", ...options });
  const reply = await agent.connect(pair());
  return { agent, reply };
}

async function huskRow(huskId: string, state = "creating") {
  await db.query(
    "INSERT INTO users (id, username, display_name, password_hash) VALUES ('u', 'u', 'u', 'x') ON CONFLICT DO NOTHING",
  );
  await db.query(
    "INSERT INTO projects (id, owner_user_id, repo, base_branch, husk_size, github_identity) SELECT 'p', id, 'o/r', 'main', '{}'::jsonb, 'creator' FROM users LIMIT 1 ON CONFLICT DO NOTHING",
  );
  await db.query(
    "INSERT INTO threads (id, project_id, creator_user_id, title) SELECT $1, 'p', owner_user_id, 't' FROM projects WHERE id = 'p'",
    [`thread-${huskId}`],
  );
  await db.query(
    "INSERT INTO husks (id, thread_id, host_id, state) VALUES ($1, $2, 'host-1', $3)",
    [huskId, `thread-${huskId}`, state],
  );
}

const project = {
  id: "p",
  repo: "o/r",
  baseBranch: "main",
  huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
  githubIdentity: "creator" as const,
  nestedIncus: false,
};
const spawn = (huskId: string) => ({
  kind: "spawn" as const,
  huskId,
  project,
  template: "husk-template",
  size: project.huskSize,
  gpus: 0,
});

test("runs spawn, exec, pause, wake, and delete against FakeHostAgent", async () => {
  const { agent, reply } = await connect({
    exec: (job) => ({ exitCode: 3, stdout: job.command.join(","), stderr: "" }),
  });
  expect(reply.type).toBe("register.accepted");
  // The hub reads capacity after register's database writes.
  await until(() => hub.capacity("host-1") !== undefined);
  expect(hub.capacity("host-1")?.cpus.total).toBe(16);
  await huskRow("h1");
  expect(await hub.jobs.run("host-1", "j-spawn", spawn("h1"))).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "h1", restored: false },
  });
  expect(
    await hub.jobs.run("host-1", "j-exec", {
      kind: "exec",
      huskId: "h1",
      command: ["git", "status"],
    }),
  ).toEqual({
    ok: true,
    output: {
      kind: "exec",
      huskId: "h1",
      exitCode: 3,
      stdout: "git,status",
      stderr: "",
    },
  });
  expect(
    (await hub.jobs.run("host-1", "j-pause", { kind: "pause", huskId: "h1" }))
      .ok,
  ).toBe(true);
  expect(agent.husks.get("h1")).toBe("paused");
  expect(
    (await hub.jobs.run("host-1", "j-wake", { kind: "wake", huskId: "h1" })).ok,
  ).toBe(true);
  expect(agent.husks.get("h1")).toBe("running");
  expect(
    (await hub.jobs.run("host-1", "j-delete", { kind: "delete", huskId: "h1" }))
      .ok,
  ).toBe(true);
  expect(agent.husks.get("h1")).toBe("deleted");
  const failed = await hub.jobs.run("host-1", "j-exec2", {
    kind: "exec",
    huskId: "h1",
    command: ["ls"],
  });
  expect(failed).toMatchObject({
    ok: false,
    error: { code: "husk-not-found" },
  });
  // Every result was acked once stored.
  const acks = frames.filter(
    (f) => typeof f.frame === "string" && f.frame.includes('"job.ack"'),
  );
  expect(acks).toHaveLength(6);
});

test("a host that misses its heartbeats is closed and shows as not connected (#60)", async () => {
  let t = Date.parse("2026-12-10T12:00:00Z");
  const handlers = hub.handlers;
  hub = new HostHub(
    db,
    new MemoryKv(),
    createLogger(() => {}),
    {
      heartbeatIntervalMs: 100,
      now: () => t,
    },
  );
  hub.handlers = handlers;
  await connect();
  await until(() => hub.capacity("host-1") !== undefined);
  expect(hub.connectedSince("host-1")?.getTime()).toBe(t);
  // The fake host agent sends no heartbeats. Three intervals of silence close it.
  t += 301;
  await until(() => !hub.isConnected("host-1"));
  expect(hub.connectedSince("host-1")).toBeUndefined();
});

test("a job survives a dropped connection mid-job and runs once", async () => {
  const { agent } = await connect({ autoComplete: false });
  await huskRow("h1");
  const result = hub.jobs.run("host-1", "j-spawn", spawn("h1"));
  await Bun.sleep(1);
  expect(agent.runningJobIds).toEqual(["j-spawn"]);
  agent.disconnect();
  await Bun.sleep(1);
  expect(hub.isConnected("host-1")).toBe(false);
  // The host finishes the job while disconnected, then reconnects.
  agent.completeJobs();
  const reply = await agent.connect(pair());
  expect(reply.type).toBe("register.accepted");
  expect(await result).toMatchObject({ ok: true });
  expect(agent.runs.get("j-spawn")).toBe(1);
});

test("a job sent while the host is away is sent after it registers", async () => {
  const { agent } = await connect();
  await huskRow("h1");
  agent.disconnect();
  await Bun.sleep(1);
  const result = hub.jobs.run("host-1", "j-spawn", spawn("h1"));
  await agent.connect(pair());
  expect(await result).toMatchObject({ ok: true });
});

test("a retried job ID runs once and gets the first result", async () => {
  const { agent } = await connect({ autoComplete: false });
  await huskRow("h1");
  const first = hub.jobs.run("host-1", "j-spawn", spawn("h1"));
  const retry = hub.jobs.run("host-1", "j-spawn", spawn("h1"));
  await Bun.sleep(1);
  agent.completeJobs();
  expect(await first).toEqual(await retry);
  const late = await hub.jobs.run("host-1", "j-spawn", spawn("h1"));
  expect(late).toEqual(await first);
  expect(agent.runs.get("j-spawn")).toBe(1);
  // A second spawn of the same husk with a new job ID would fail; the retry did not.
  expect((await first).ok).toBe(true);
});

test("a host agent with another protocol version is rejected with the version it needs", async () => {
  for (const version of [
    PROTOCOL_VERSION - 1 || 0,
    PROTOCOL_VERSION + 1,
  ].filter((v) => v >= 1)) {
    const { reply } = await connect({ protocolVersion: version });
    expect(reply).toMatchObject({
      type: "register.rejected",
      reason: "incompatible-protocol",
      requiredProtocolVersion: PROTOCOL_VERSION,
    });
    expect((reply as { message: string }).message).toContain(
      `version ${PROTOCOL_VERSION}`,
    );
    expect(hub.isConnected("host-1")).toBe(false);
  }
});

test("a version 17 host agent's register with no instanceKind gets register.rejected, and the hub reports refused-protocol", async () => {
  expect(PROTOCOL_VERSION).toBe(20);
  const [hostEnd, hubEnd] = createTransportPair();
  const received: unknown[] = [];
  let closed = false;
  hostEnd.onFrame = (frame) => {
    if (typeof frame === "string") received.push(JSON.parse(frame));
  };
  hostEnd.onClose = () => {
    closed = true;
  };
  hub.accept(hubEnd, "host-1");
  // What a real version 17 host agent sends: no instanceKind.
  hostEnd.send(
    JSON.stringify({
      type: "register",
      hostId: "host-1",
      hostAgentVersion: "0.0.0-v17",
      protocolVersion: 17,
      husks: [],
    }),
  );
  await until(() => closed);
  expect(received).toEqual([
    {
      type: "register.rejected",
      reason: "incompatible-protocol",
      requiredProtocolVersion: 20,
      message:
        "This control plane needs host protocol version 20, but the host agent speaks version 17. Upgrade the host agent.",
    },
  ]);
  expect(hub.registration("host-1")).toBe("refused-protocol");
  expect(hub.isConnected("host-1")).toBe(false);
});

test("a frame that fails the validators closes the connection", async () => {
  const [hostEnd, hubEnd] = createTransportPair();
  hub.accept(hubEnd, "host-1");
  let closed = false;
  hostEnd.onClose = () => {
    closed = true;
  };
  hostEnd.send(JSON.stringify({ type: "register", hostId: "host-1" }));
  await Bun.sleep(5);
  expect(closed).toBe(true);

  const { agent } = await connect();
  expect(hub.isConnected("host-1")).toBe(true);
  // A job.result for a job ID never sent to this host completes nothing.
  (agent as unknown as { transport: Transport }).transport.send(
    encodeControl({
      type: "job.result",
      jobId: "never-sent",
      result: { ok: true, output: { kind: "pause", huskId: "x" } },
    }),
  );
  await Bun.sleep(5);
  expect(hub.isConnected("host-1")).toBe(true);
});

test("husk.mcp gets one husk.mcp.result: no-active-turn for a husk of no host or another host, and a slow call does not hold other frames (#370)", async () => {
  await huskRow("husk-1");
  await huskRow("husk-2");
  await db.query("INSERT INTO hosts (id, token_hash) VALUES ('host-2', 'y')");
  await db.query("UPDATE husks SET host_id = 'host-2' WHERE id = 'husk-2'");
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  mcpHandler = async (hostId, request) => {
    calls.push(`${hostId}:${request.huskId}`);
    if ("id" in request.message && request.message.id === "slow") await held;
    return {
      ok: true,
      answer: {
        jsonrpc: "2.0",
        id: "id" in request.message ? request.message.id : 0,
        result: {},
      },
    };
  };
  const { agent } = await connect();
  const call = (huskId: string, id: string) =>
    agent.callMcp(huskId, "turn-1", {
      jsonrpc: "2.0",
      id,
      method: "tools/list",
    });

  const noHusk = await call("husk-none", "a");
  const otherHost = await call("husk-2", "b");
  for (const response of [noHusk, otherHost]) {
    expect(response).toEqual({
      ok: false,
      error: { code: "no-active-turn", message: "This host has no such husk." },
    });
  }
  // The handler never saw the husks that are not on this host.
  expect(calls).toEqual([]);

  const slow = call("husk-1", "slow");
  // A later call and a token request get answers while the slow call runs.
  expect(await call("husk-1", "fast")).toEqual({
    ok: true,
    answer: { jsonrpc: "2.0", id: "fast", result: {} },
  });
  await until(() => calls.length === 2);
  release();
  expect(await slow).toEqual({
    ok: true,
    answer: { jsonrpc: "2.0", id: "slow", result: {} },
  });
  expect(calls).toEqual(["host-1:husk-1", "host-1:husk-1"]);
});

test("husk.mcp with a server other than hd gets the JSON-RPC error integration not available and never reaches the HD tools; hd and no server reach them (#920)", async () => {
  await huskRow("husk-1");
  const seen: HuskMcp[] = [];
  mcpHandler = async (_hostId, request) => {
    seen.push(request);
    return {
      ok: true,
      answer: {
        jsonrpc: "2.0",
        id: "id" in request.message ? request.message.id : 0,
        result: { tools: [] },
      },
    };
  };
  const { agent } = await connect();
  const list = (id: number) => ({
    jsonrpc: "2.0" as const,
    id,
    method: "tools/list",
  });
  for (const [index, server] of (
    ["amp", "notion", "discord"] as const
  ).entries()) {
    expect(
      await agent.callMcp("husk-1", "turn-1", list(index), "host", server),
    ).toEqual({
      ok: true,
      answer: {
        jsonrpc: "2.0",
        id: index,
        error: {
          code: INTEGRATION_NOT_AVAILABLE_CODE,
          message: INTEGRATION_NOT_AVAILABLE,
        },
      },
    });
    // A notification has no id, so it gets no error: it is dropped.
    expect(
      await agent.callMcp(
        "husk-1",
        "turn-1",
        { jsonrpc: "2.0", method: "notifications/initialized" },
        "husk",
        server,
      ),
    ).toEqual({ ok: true, accepted: true });
  }
  expect(INTEGRATION_NOT_AVAILABLE).toBe("integration not available");
  expect(seen).toEqual([]);

  // No server and server "hd" go to the HD tools, as before.
  const answered = (id: number) => ({
    ok: true as const,
    answer: { jsonrpc: "2.0" as const, id, result: { tools: [] } },
  });
  expect(await agent.callMcp("husk-1", "turn-1", list(10))).toEqual(
    answered(10),
  );
  expect(
    await agent.callMcp("husk-1", "turn-1", list(11), "host", "hd"),
  ).toEqual(answered(11));
  expect(seen.map((r) => [r.server, r.message])).toEqual([
    [undefined, list(10)],
    ["hd", list(11)],
  ]);
  // The connection stays open.
  expect(hub.isConnected("host-1")).toBe(true);
});

test("husk.mcp gets unavailable when the handler throws (#370)", async () => {
  await huskRow("husk-1");
  mcpHandler = async () => {
    throw new Error("boom");
  };
  const { agent } = await connect();
  expect(
    await agent.callMcp("husk-1", "turn-1", {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
    }),
  ).toEqual({
    ok: false,
    error: {
      code: "unavailable",
      message: "The control plane could not run the call.",
    },
  });
});

test("register.husks reconciles husk state", async () => {
  await huskRow("h-paused", "running");
  await huskRow("h-gone", "running");
  // The host lists h-paused as paused and does not list h-gone.
  const agent = new FakeHostAgent({ hostId: "host-1" });
  agent.husks.set("h-paused", "paused");
  await agent.connect(pair());
  await until(() => reports.length === 2);
  expect(reports.map((r) => [r.huskId, r.state]).sort()).toEqual([
    ["h-gone", "deleted"],
    ["h-paused", "paused"],
  ]);
});

test("the scheduler places a husk on the host with the most free memory and keeps reservations", async () => {
  await db.query("INSERT INTO hosts (id, token_hash) VALUES ('host-2', 'y')");
  const small = new FakeHostAgent({
    hostId: "host-1",
    capacity: {
      cpus: { total: 8, free: 8 },
      memoryMiB: { total: 8192, free: 6000 },
      diskGiB: { total: 100, free: 100 },
      gpus: [],
    },
  });
  const big = new FakeHostAgent({
    hostId: "host-2",
    capacity: {
      cpus: { total: 8, free: 8 },
      memoryMiB: { total: 16384, free: 9000 },
      diskGiB: { total: 100, free: 100 },
      gpus: [],
    },
  });
  await small.connect(pair("host-1"));
  await big.connect(pair("host-2"));
  await until(() => !!hub.capacity("host-1") && !!hub.capacity("host-2"));
  const need = { size: { cpus: 2, memoryMiB: 4096, diskGiB: 20 }, gpus: 0 };
  // With only, a preferred host without room gets nothing, and no other
  // host gets it either. host-2 has room for this husk.
  const large = { ...need, size: { ...need.size, memoryMiB: 7000 } };
  expect(hub.place(large, { prefer: "host-1", only: true })).toBeUndefined();
  expect(hub.place(need)).toBe("host-2");
  // host-2 now has 4904 MiB reserved-free, less than host-1's 6000.
  expect(hub.place(need)).toBe("host-1");
  expect(hub.place(need)).toBe("host-2");
  expect(hub.place(need)).toBeUndefined();
  expect(hub.place({ ...need, gpus: 1 })).toBeUndefined();
});

test("unplace gives back the room of one named reservation, once", async () => {
  const agent = new FakeHostAgent({
    hostId: "host-1",
    capacity: {
      cpus: { total: 16, free: 16 },
      memoryMiB: { total: 65536, free: 65536 },
      diskGiB: { total: 70, free: 70 },
      gpus: [],
    },
  });
  await agent.connect(pair("host-1"));
  await until(() => !!hub.capacity("host-1"));
  const need = { size: { cpus: 4, memoryMiB: 8192, diskGiB: 30 }, gpus: 0 };
  expect(hub.place(need, { huskId: "husk-a" })).toBe("host-1");
  expect(hub.place(need, { huskId: "husk-b" })).toBe("host-1");
  expect(hub.place(need)).toBeUndefined();
  // An unknown name changes nothing.
  hub.unplace("host-1", "husk-unknown");
  expect(hub.place(need)).toBeUndefined();
  hub.unplace("host-1", "husk-b");
  hub.unplace("host-1", "husk-b");
  expect(hub.place(need)).toBe("host-1");
  expect(hub.place(need)).toBeUndefined();
});

test("a held reservation stays after a capacity report until release and the next report (#601)", async () => {
  // Room for one husk of this size.
  const capacity = {
    cpus: { total: 8, free: 4 },
    memoryMiB: { total: 16384, free: 8192 },
    diskGiB: { total: 100, free: 50 },
    gpus: [],
  };
  const agent = new FakeHostAgent({ hostId: "host-1", capacity });
  const transport = pair("host-1");
  await agent.connect(transport);
  await until(() => !!hub.capacity("host-1"));
  let reportsHandled = 0;
  if (hub.handlers) {
    hub.handlers.capacity = () => {
      reportsHandled += 1;
    };
  }
  const report = async () => {
    const count = reportsHandled;
    transport.send(encodeControl({ type: "capacity", capacity }));
    await until(() => reportsHandled > count);
  };
  const need = { size: { cpus: 4, memoryMiB: 8192, diskGiB: 50 }, gpus: 0 };
  // place alone does not hold: the next report frees the room.
  expect(hub.place(need, { huskId: "husk-x" })).toBe("host-1");
  expect(hub.place(need)).toBeUndefined();
  await report();
  expect(hub.place(need, { huskId: "husk-a" })).toBe("host-1");
  hub.hold("host-1", "husk-a", need);
  // The spawn of husk-a runs. A report that does not show it yet does not
  // free its room.
  await report();
  expect(hub.place(need, { huskId: "husk-b" })).toBeUndefined();
  await report();
  expect(hub.place(need)).toBeUndefined();
  // The spawn ends. The room stays reserved until the next report.
  hub.release("host-1", "husk-a");
  expect(hub.place(need)).toBeUndefined();
  await report();
  expect(hub.place(need, { huskId: "husk-b" })).toBe("host-1");
  // unplace of a held reservation after a report still gives it back.
  hub.unplace("host-1", "husk-b");
  expect(hub.place(need, { huskId: "husk-c" })).toBe("host-1");
  hub.hold("host-1", "husk-c", need);
  await report();
  expect(hub.place(need)).toBeUndefined();
  hub.unplace("host-1", "husk-c");
  expect(hub.place(need)).toBe("host-1");
  await report();
  // hold reserves the room again after a report dropped it.
  hub.hold("host-1", "husk-d", need);
  await report();
  expect(hub.place(need)).toBeUndefined();
  // hold of a reservation that exists does not reserve it twice.
  hub.release("host-1", "husk-d");
  hub.hold("host-1", "husk-d", need);
  hub.unplace("host-1", "husk-d");
  expect(hub.place(need)).toBe("host-1");
  await report();
  expect(hub.place(need)).toBe("host-1");
});

test("a portal open waits for a free slot for a limited time, and a limited number of opens wait", async () => {
  hub = new HostHub(
    db,
    new MemoryKv(),
    createLogger(() => {}),
    { portalWaitMs: 100 },
  );
  hub.handlers = {
    env: async () => ({
      ok: true,
      entries: [],
      portalUrl: null,
      threadId: null,
    }),
    token: async () => ({
      ok: false,
      error: { code: "no-active-turn", message: "none" },
    }),
    mcp: async () => ({
      ok: false,
      error: { code: "no-active-turn", message: "none" },
    }),
    wake: async () => ({
      ok: false,
      error: { code: "unavailable", message: "none" },
    }),
    huskState: async () => {},
    huskServices: async () => {},
    registered: async () => {},
    capacity: () => {},
    disconnected: () => {},
  };
  const { agent } = await connect();
  agent.husks.set("h1", "running");
  const waits: string[] = [];
  hub.onPortalWait = (huskId) => waits.push(huskId);
  const open = (signal?: AbortSignal) =>
    hub.openPortal("host-1", "h1", 3000, signal);
  const channels = await Promise.all(
    Array.from({ length: MAX_PORTAL_CHANNELS }, () => open()),
  );
  expect(hub.portalWaiting("h1")).toBe(false);

  // A waiting open fails after the wait limit.
  const started = Date.now();
  await expect(open()).rejects.toBeInstanceOf(PortalBusyError);
  expect(Date.now() - started).toBeGreaterThanOrEqual(90);
  expect(waits).toEqual(["h1"]);
  expect(hub.portalWaiting("h1")).toBe(false);

  // Above the waiter limit, an open fails at once.
  const abort = new AbortController();
  const waiting = Array.from({ length: MAX_PORTAL_WAITERS }, () =>
    open(abort.signal).catch((error: Error) => error),
  );
  const early = Date.now();
  await expect(open()).rejects.toThrow("too many portal connections wait");
  expect(Date.now() - early).toBeLessThan(50);
  abort.abort();
  await Promise.all(waiting);

  // A freed slot goes to the next waiter.
  const next = open();
  channels[0]?.close();
  await expect(next).resolves.toBeDefined();
  for (const channel of channels) channel.close();
});
