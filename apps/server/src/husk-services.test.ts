import { afterEach, beforeEach, expect, test } from "bun:test";
import { servicesReportExamples } from "@holographic-donkey/protocol";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const HUSK = "husk-svc-1";

/**
 * alice owns a thread shared with bob, with a running husk on host-1.
 * carol is not a member. host-2 is connected too.
 */
async function setup() {
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  const carol = await activeUser(h, "carol");
  const host1 = await connectHost(h, "host-1");
  const host2 = await connectHost(h, "host-2");
  // After each host's reconcile, so it does not mark the husk deleted. The
  // server accepts a host before its reconcile, and sends templates.prune
  // after it (#293).
  await until(
    () =>
      host1.agent.templatePrunes.length > 0 &&
      host2.agent.templatePrunes.length > 0,
  );
  await h.db.query(
    `INSERT INTO projects (id, owner_user_id, repo, base_branch, husk_size, github_identity)
     VALUES ('p', $1, 'o/r', 'main', '{}'::jsonb, 'creator')`,
    [alice.id],
  );
  await h.db.query(
    "INSERT INTO threads (id, project_id, creator_user_id, title) VALUES ('t', 'p', $1, 'T')",
    [alice.id],
  );
  await h.db.query(
    "INSERT INTO thread_members (thread_id, user_id) VALUES ('t', $1), ('t', $2)",
    [alice.id, bob.id],
  );
  await h.db.query(
    "INSERT INTO husks (id, thread_id, host_id, state) VALUES ($1, 't', 'host-1', 'running')",
    [HUSK],
  );
  return { alice, bob, carol, host1, host2, threadId: "t" };
}

type Message = { type: string; services?: unknown };

async function openStream(user: ActiveUser, threadId: string) {
  const ws = new WebSocket(
    `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
    {
      headers: {
        origin: WEB_ORIGIN,
        cookie: `__Host-hd_session=${user.client.session}`,
      },
    } as never,
  );
  const received: Message[] = [];
  ws.onmessage = (m) => received.push(JSON.parse(String(m.data)));
  await new Promise((resolve) => {
    ws.onopen = resolve;
  });
  const services = () => received.filter((m) => m.type === "services");
  return { ws, services };
}

const get = (user: ActiveUser, threadId: string) =>
  user.client.req("GET", `/api/threads/${threadId}/services`);

test("a member's stream gets the report when it opens and on each change", async () => {
  const { alice, bob, host1, threadId } = await setup();
  const first = await openStream(alice, threadId);
  await until(() => first.services().length === 1);
  expect(first.services()[0]?.services).toBeNull();
  expect((await get(bob, threadId)).body).toEqual({ services: null });

  host1.agent.reportServices(HUSK, servicesReportExamples.everyState);
  await until(() => first.services().length === 2);
  const view = {
    ...servicesReportExamples.everyState,
    updatedAt: new Date(h.clock.t).toISOString(),
  };
  expect(first.services()[1]?.services).toEqual(view);
  const reply = await get(bob, threadId);
  expect(reply.status).toBe(200);
  expect(reply.body).toEqual({ services: view });

  // A stream that opens later starts with the latest report.
  const later = await openStream(bob, threadId);
  await until(() => later.services().length === 1);
  expect(later.services()[0]?.services).toEqual(view);

  h.advance(1000);
  host1.agent.reportServices(HUSK, servicesReportExamples.configError);
  await until(
    () => first.services().length === 3 && later.services().length === 2,
  );
  const changed = {
    ...servicesReportExamples.configError,
    updatedAt: new Date(h.clock.t).toISOString(),
  };
  expect(first.services()[2]?.services).toEqual(changed);
  expect(later.services()[1]?.services).toEqual(changed);
  expect(h.app.services.huskServices.latest(HUSK)).toEqual(changed);
  first.ws.close();
  later.ws.close();
});

test("a husk.services for a husk on another host is ignored", async () => {
  const { alice, host1, host2, threadId } = await setup();
  const stream = await openStream(alice, threadId);
  await until(() => stream.services().length === 1);
  host2.agent.reportServices(HUSK, servicesReportExamples.everyState);
  // host-2 has its own connection, so give the hub time to handle the frame.
  await Bun.sleep(100);
  expect((await get(alice, threadId)).body).toEqual({ services: null });
  expect(h.app.services.huskServices.latest(HUSK)).toBeUndefined();
  expect(stream.services()).toHaveLength(1);

  host1.agent.reportServices(HUSK, servicesReportExamples.none);
  await until(() => stream.services().length === 2);
  expect((await get(alice, threadId)).body.services.services).toEqual([]);
  stream.ws.close();
});

test("a non-member gets 404 on GET", async () => {
  const { carol, host1, threadId } = await setup();
  host1.agent.reportServices(HUSK, servicesReportExamples.everyState);
  await until(() => h.app.services.huskServices.latest(HUSK) !== undefined);
  const reply = await get(carol, threadId);
  expect(reply.status).toBe(404);
  expect(reply.body.error.code).toBe("not-found");
  expect(JSON.stringify(reply.body)).not.toContain("worker");
  expect((await get(carol, "no-such-thread")).status).toBe(404);
});

test("a replaced husk's report leaves the thread, and its later reports are ignored", async () => {
  const { alice, host1, threadId } = await setup();
  host1.agent.reportServices(HUSK, servicesReportExamples.everyState);
  await until(() => h.app.services.huskServices.latest(HUSK) !== undefined);
  const stream = await openStream(alice, threadId);
  await until(() => stream.services().length === 1);
  expect(stream.services()[0]?.services).not.toBeNull();

  await h.app.services.turns.huskState("host-1", {
    type: "husk.state",
    huskId: HUSK,
    state: "failed",
    at: new Date(h.clock.t).toISOString(),
    reason: "test",
  });
  await until(() => stream.services().length === 2);
  expect(stream.services()[1]?.services).toBeNull();
  h.advance(1000);
  await h.db.query(
    "INSERT INTO husks (id, thread_id, host_id, state, created_at) VALUES ('husk-svc-2', 't', 'host-1', 'running', $1)",
    [new Date(h.clock.t)],
  );

  // A late report from the failed husk reaches neither the stream nor GET.
  host1.agent.reportServices(HUSK, servicesReportExamples.none);
  await Bun.sleep(100);
  expect(stream.services()).toHaveLength(2);
  expect(h.app.services.huskServices.latest(HUSK)).toBeUndefined();
  expect((await get(alice, threadId)).body).toEqual({ services: null });

  // The new husk's report shows on both.
  host1.agent.reportServices("husk-svc-2", servicesReportExamples.configError);
  await until(() => stream.services().length === 3);
  const view = (await get(alice, threadId)).body.services;
  expect(view.configError).toBe(servicesReportExamples.configError.configError);
  expect(stream.services()[2]?.services).toEqual(view);
  stream.ws.close();
});

test("a stopped husk's report is forgotten, as the host agent forgets it", async () => {
  const { alice, host1, threadId } = await setup();
  host1.agent.reportServices(HUSK, servicesReportExamples.everyState);
  await until(() => h.app.services.huskServices.latest(HUSK) !== undefined);
  const stream = await openStream(alice, threadId);
  await until(() => stream.services().length === 1);
  expect(stream.services()[0]?.services).not.toBeNull();

  await h.app.services.turns.huskState("host-1", {
    type: "husk.state",
    huskId: HUSK,
    state: "stopped",
    at: new Date(h.clock.t).toISOString(),
  });
  await until(() => stream.services().length === 2);
  expect(stream.services()[1]?.services).toBeNull();
  expect((await get(alice, threadId)).body).toEqual({ services: null });
  stream.ws.close();
});

test("a report sent during the wake of a stopped husk is kept", async () => {
  const { host1 } = await setup();
  // The host agent starts the services watcher before the wake job
  // returns, so the report comes while the row still says stopped.
  await h.db.query("UPDATE husks SET state = 'stopped' WHERE id = $1", [HUSK]);
  host1.agent.reportServices(HUSK, servicesReportExamples.everyState);
  await until(() => h.app.services.huskServices.latest(HUSK) !== undefined);
});

test("a deleted husk's report is forgotten", async () => {
  const { alice, host1, threadId } = await setup();
  host1.agent.reportServices(HUSK, servicesReportExamples.everyState);
  await until(() => h.app.services.huskServices.latest(HUSK) !== undefined);
  const stream = await openStream(alice, threadId);
  await until(() => stream.services().length === 1);
  expect(stream.services()[0]?.services).not.toBeNull();

  await h.app.services.turns.huskState("host-1", {
    type: "husk.state",
    huskId: HUSK,
    state: "deleted",
    at: new Date(h.clock.t).toISOString(),
  });
  await until(() => stream.services().length === 2);
  expect(stream.services()[1]?.services).toBeNull();
  expect(h.app.services.huskServices.latest(HUSK)).toBeUndefined();
  expect((await get(alice, threadId)).body).toEqual({ services: null });

  // A late report for the deleted husk does not bring it back.
  host1.agent.reportServices(HUSK, servicesReportExamples.none);
  await Bun.sleep(100);
  expect(h.app.services.huskServices.latest(HUSK)).toBeUndefined();
  expect(stream.services()).toHaveLength(2);
  stream.ws.close();
});
