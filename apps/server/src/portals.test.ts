import { afterEach, expect, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import type { Capacity, Job, JobError } from "@holographic-donkey/protocol";
import type { LifecycleSettings } from "./config.ts";
import {
  type ActiveUser,
  activeUser,
  Client,
  connectHost,
  type Harness,
  PASSWORD,
  readyTemplate,
  startServer,
  totp,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";

// Portals (#158) against FakeHostAgent. Each `portal` channel connects to a
// real HTTP server, the "husk server", except port 4999, where nothing
// listens. Each rule of #78 D5 has a case that fails without the rule.

const REPO = "scratch-org/scratch-repo";
const DOMAIN = "husks.example-portals.lan";
const NOTHING_LISTENS = 4999;
const SHORT: Partial<LifecycleSettings> = {
  pauseAfterWorkMs: 1_000,
  pauseAfterInteractionMs: 2_000,
  stopAfterMs: 30_000,
  deleteAfterMs: 60_000,
  evictionWindowMs: 5_000,
};

let h: Harness;
let huskServer: http.Server | undefined;
afterEach(async () => {
  slowGate.until = 0;
  slowGate.held = [];
  huskServer?.closeAllConnections();
  huskServer?.close();
  huskServer = undefined;
  await h?.close();
});

/**
 * The husk holds each `/slow` reply until `until` `/slow` requests have
 * arrived, then answers all of them, and answers later ones at once (#825).
 */
const slowGate: { until: number; held: (() => void)[] } = {
  until: 0,
  held: [],
};

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
}

/** The web server in the husk. It sets the portal cookie, which must not reach the browser. */
async function startHuskServer(seen: Seen[]): Promise<number> {
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    res.setHeader("set-cookie", [
      "__Host-hd_portal=from-husk; Path=/; Secure",
      "app=2; Path=/",
    ]);
    const reply = () => res.end(`hello ${req.url}`);
    // A slow page keeps its connection busy until `slowGate` opens.
    if (!req.url?.startsWith("/slow")) return reply();
    slowGate.held.push(reply);
    if (slowGate.held.length < slowGate.until) return;
    for (const held of slowGate.held.splice(0)) held();
    slowGate.until = 0;
  });
  server.on("upgrade", (req, socket) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
    );
    socket.on("data", (data) => socket.write(`echo:${data.toString()}`));
  });
  // Like a dev server, it keeps idle connections open, so only the control
  // plane frees portal slots.
  server.keepAliveTimeout = 120_000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  huskServer = server;
  return (server.address() as net.AddressInfo).port;
}

async function setup(
  options: {
    lifecycle?: Partial<LifecycleSettings>;
    /** When false, jobs wait for `agent.completeJobs()`. */
    hostAutoComplete?: boolean;
    /** When false, turns run until `finishTurns()`. */
    runnerAutoComplete?: boolean;
    /** When false, the project has no ready template. Default true. */
    template?: boolean;
    capacity?: () => Capacity;
    fail?: (job: Job) => JobError | undefined;
    /** How long a page load waits for a husk start. Default 500 ms. */
    startWaitMs?: number;
  } = {},
) {
  h = await startServer({
    lifecycle: options.lifecycle,
    portalStartWaitMs: options.startWaitMs,
  });
  const seen: Seen[] = [];
  const huskPort = await startHuskServer(seen);
  const alice = await activeUser(h, "alice", { admin: true });
  h.github.reach.set("alice-gh", [
    {
      id: 9001,
      repo: REPO,
      private: true,
      defaultBranch: "main",
      installationId: 77,
    },
  ]);
  const start = await alice.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state") as string;
  await alice.client.req(
    "GET",
    `/api/github/callback?code=alice-gh-oauthcode&state=${state}`,
  );
  await alice.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-test-token-not-real",
  });
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
  });
  expect(project.status).toBe(201);
  const jobs: Job[] = [];
  /** The port of each `portal` channel the host got. */
  const portalOpens: number[] = [];
  let connected: Awaited<ReturnType<typeof connectHost>> | undefined;
  connected = await connectHost(h, "host-1", {
    runner: { autoComplete: options.runnerAutoComplete },
    host: {
      autoComplete: options.hostAutoComplete,
      capacity: options.capacity,
      fail: (job) => {
        jobs.push(job);
        return options.fail?.(job);
      },
      onStream: (open, channel) => {
        if (open.kind === "agent-events") {
          connected?.runnerFor(open.huskId).attach(channel);
          return;
        }
        if (open.kind !== "portal") return channel.close("not supported");
        portalOpens.push(open.port);
        if (open.port === NOTHING_LISTENS) {
          channel.close(`nothing listens on port ${open.port}`);
          return;
        }
        const socket = net.connect(huskPort, "127.0.0.1");
        channel.onData = (data) => socket.write(data);
        channel.onClose = () => socket.destroy();
        socket.on("data", (data: Buffer) => {
          if (!channel.closed) channel.write(new Uint8Array(data));
        });
        socket.on("close", () => channel.close());
        socket.on("error", () => channel.close("connect failed"));
      },
    },
  });
  if (options.template !== false) {
    await readyTemplate(h, project.body.project.id, "host-1");
  }
  const newThread = async () => {
    const reply = await alice.client.req("POST", "/api/threads", {
      projectId: project.body.project.id,
    });
    return reply.body.thread.id as string;
  };
  return {
    alice,
    newThread,
    jobs,
    portalOpens,
    seen,
    agent: connected,
    projectRepo: REPO,
  };
}

const hostOf = (threadId: string, port: number) =>
  `${threadId}-p${port}.${DOMAIN}`;

async function register(user: ActiveUser, threadId: string, port: number) {
  const reply = await user.client.req(
    "POST",
    `/api/threads/${threadId}/portals`,
    { port },
  );
  expect([200, 201]).toContain(reply.status);
}

/** Runs one turn to its end, so the thread has a running husk. */
async function runningHusk(user: ActiveUser, threadId: string) {
  await user.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId: crypto.randomUUID(),
    text: "Go",
  });
  await until(async () => {
    const turns = (
      await user.client.req("GET", `/api/threads/${threadId}/turns`)
    ).body.turns;
    return turns.at(-1)?.status === "completed";
  });
}

const huskOf = async (threadId: string) =>
  (
    await h.db.query(
      "SELECT * FROM husks WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1",
      [threadId],
    )
  )[0];

interface PortalReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A browser request to the portal listener, as Caddy sends it. */
function portal(
  path: string,
  options: {
    host: string;
    cookie?: string;
    headers?: Record<string, string>;
    agent?: http.Agent;
  },
): Promise<PortalReply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: h.portalPort,
        path,
        agent: options.agent ?? false,
        headers: {
          host: options.host,
          ...(options.cookie ? { cookie: options.cookie } : {}),
          ...options.headers,
        },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (data) => {
          body += data;
        });
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** The /__hd/auth URL that `authorize` gives the user, on the portal host. */
async function authorize(
  user: ActiveUser,
  host: string,
  path = "/",
): Promise<{ status: number; next?: URL }> {
  const reply = await user.client.req(
    "GET",
    `/api/portals/authorize?host=${encodeURIComponent(host)}&path=${encodeURIComponent(path)}`,
  );
  const location = reply.headers.get("location");
  return {
    status: reply.status,
    next: location ? new URL(location) : undefined,
  };
}

/** The whole login: portal → authorize → /__hd/auth. Returns the portal cookie. */
async function login(user: ActiveUser, host: string, path = "/page?x=1") {
  const first = await portal(path, { host });
  expect(first.status).toBe(302);
  const to = new URL(first.headers.location as string);
  expect(to.origin).toBe(WEB_ORIGIN);
  expect(to.pathname).toBe("/api/portals/authorize");
  const auth = await user.client.req("GET", `${to.pathname}${to.search}`);
  expect(auth.status).toBe(302);
  const next = new URL(auth.headers.get("location") as string);
  expect(next.host).toBe(host);
  expect(next.pathname).toBe("/__hd/auth");
  const done = await portal(`${next.pathname}${next.search}`, { host });
  expect(done.status).toBe(302);
  expect(done.headers.location).toBe(`https://${host}${path}`);
  const set = (done.headers["set-cookie"] ?? [])[0] as string;
  expect(set).toMatch(
    /^__Host-hd_portal=[^;]+; Secure; HttpOnly; SameSite=Lax; Path=\/$/,
  );
  return set.split(";")[0] as string;
}

/** A raw WebSocket upgrade to the portal listener. */
function upgrade(host: string, cookie?: string) {
  const socket = net.connect(h.portalPort, "127.0.0.1");
  let text = "";
  socket.on("data", (data) => {
    text += data.toString();
  });
  socket.write(
    `GET /live HTTP/1.1\r\nHost: ${host}\r\n${cookie ? `Cookie: ${cookie}\r\n` : ""}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
  );
  return { socket, text: () => text };
}

test("the portals API registers up to 16 ports of a thread, in port order", async () => {
  const { alice, newThread } = await setup();
  const eve = await activeUser(h, "eve");
  const threadId = await newThread();
  const base = `/api/threads/${threadId}/portals`;
  for (const port of [0, 65536, 1.5, "8080", null]) {
    const reply = await alice.client.req("POST", base, { port });
    expect(reply.status).toBe(400);
    expect(reply.body.error.code).toBe("invalid-port");
  }
  const created = await alice.client.req("POST", base, { port: 8080 });
  expect(created.status).toBe(201);
  expect(created.body.portal).toMatchObject({
    port: 8080,
    url: `https://${hostOf(threadId, 8080)}/`,
    createdBy: alice.id,
  });
  expect((await alice.client.req("POST", base, { port: 8080 })).status).toBe(
    200,
  );
  for (let port = 3000; port < 3015; port++)
    await register(alice, threadId, port);
  const limit = await alice.client.req("POST", base, { port: 9000 });
  expect(limit.status).toBe(409);
  expect(limit.body.error.code).toBe("portal-limit");
  const list = (await alice.client.req("GET", base)).body.portals;
  expect(list.map((p: { port: number }) => p.port)).toEqual([
    3000, 3001, 3002, 3003, 3004, 3005, 3006, 3007, 3008, 3009, 3010, 3011,
    3012, 3013, 3014, 8080,
  ]);
  expect((await alice.client.req("DELETE", `${base}/3000`)).status).toBe(204);
  // A port that is not registered is already gone.
  expect((await alice.client.req("DELETE", `${base}/3000`)).status).toBe(204);
  expect((await alice.client.req("POST", base, { port: 9000 })).status).toBe(
    201,
  );
  // A user who is not a member sees nothing and changes nothing.
  expect((await eve.client.req("GET", base)).status).toBe(404);
  expect((await eve.client.req("POST", base, { port: 1 })).status).toBe(404);
  expect((await eve.client.req("DELETE", `${base}/8080`)).status).toBe(404);
}, 30_000);

test("after the login, the request reaches the husk without the portal cookie or its Set-Cookie", async () => {
  const { alice, newThread, seen } = await setup();
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const cookie = await login(alice, host);
  // The login sent nothing to the husk: not the code, not the cookie.
  expect(seen).toEqual([]);

  const page = await portal("/page?x=1", {
    host,
    cookie: `app=1; ${cookie}; other=3`,
    headers: { "x-forwarded-host": "evil.example" },
  });
  expect(page.status).toBe(200);
  expect(page.body).toBe("hello /page?x=1");
  expect(page.headers["set-cookie"]).toEqual(["app=2; Path=/"]);
  const got = seen.at(-1) as Seen;
  expect(got.headers.cookie).toBe("app=1; other=3");
  expect(got.headers.host).toBe(host);
  expect(got.headers["x-forwarded-host"]).toBe(host);
  expect(got.headers["x-forwarded-proto"]).toBe("https");

  // /__hd/ belongs to the portal: it never goes to the husk.
  const before = seen.length;
  for (const path of ["/__hd/auth?code=x", "/__hd/other", "/__hd"]) {
    const reply = await portal(path, { host, cookie });
    expect(reply.status).not.toBe(200);
  }
  expect(seen.length).toBe(before);

  // Another portal page (DNS mode) is same-site: refused. Same-origin works.
  const sameSite = await portal("/", {
    host,
    cookie,
    headers: { "sec-fetch-site": "same-site" },
  });
  expect(sameSite.status).toBe(403);
  expect(seen.length).toBe(before);
  const sameOrigin = await portal("/", {
    host,
    cookie,
    headers: { "sec-fetch-site": "same-origin" },
  });
  expect(sameOrigin.status).toBe(200);

  // The cookie of one portal does not open another.
  await register(alice, threadId, NOTHING_LISTENS);
  const other = hostOf(threadId, NOTHING_LISTENS);
  expect((await portal("/", { host: other, cookie })).status).toBe(302);
  const nothing = await portal("/", {
    host: other,
    cookie: await login(alice, other, "/"),
  });
  expect(nothing.status).toBe(502);
  expect(nothing.body).toContain("Nothing answers on this port");
});

test("a code works one time, for 60 seconds, for its host and its session only, and the path stays on the portal", async () => {
  const { alice, newThread } = await setup();
  const threadId = await newThread();
  await register(alice, threadId, 3000);
  await register(alice, threadId, 3001);
  const host = hostOf(threadId, 3000);
  const exchange = (next: URL, on = host) =>
    portal(`${next.pathname}${next.search}`, { host: on });

  const once = (await authorize(alice, host)).next as URL;
  expect((await exchange(once)).status).toBe(302);
  expect((await exchange(once)).status).toBe(400);

  const late = (await authorize(alice, host)).next as URL;
  h.advance(61_000);
  expect((await exchange(late)).status).toBe(400);

  const elsewhere = (await authorize(alice, host)).next as URL;
  expect((await exchange(elsewhere, hostOf(threadId, 3001))).status).toBe(400);

  // An unregistered portal gets no code.
  expect((await authorize(alice, hostOf(threadId, 3002))).status).toBe(404);

  // The path cannot leave the portal host, in authorize or in /__hd/auth.
  for (const path of [
    "//evil.example",
    "https://evil.example",
    "/\\evil.example",
  ]) {
    const next = (await authorize(alice, host, path)).next as URL;
    expect(next.searchParams.get("path")).toBe("/");
    next.searchParams.set("path", path);
    expect((await exchange(next)).headers.location).toBe(`https://${host}/`);
  }

  // A character outside Latin-1 in the path is encoded, not a 500.
  const wide = (await authorize(alice, host, "/\u2028x")).next as URL;
  const encoded = await exchange(wide);
  expect(encoded.status).toBe(302);
  expect(encoded.headers.location).toBe(`https://${host}/%E2%80%A8x`);

  // Two exchanges of one code at the same time: only one works.
  const raced = (await authorize(alice, host)).next as URL;
  const both = await Promise.all([exchange(raced), exchange(raced)]);
  expect(both.map((r) => r.status).sort()).toEqual([302, 400]);

  // A code made for a session that then logs out does not work, even while
  // the same user has another live session.
  const other = new Client(h);
  await other.req("GET", "/api/auth/csrf");
  await other.req("POST", "/api/auth/login", {
    username: "alice",
    password: PASSWORD,
  });
  h.advance(30_000);
  const second = await other.req("POST", "/api/auth/second-factor/totp", {
    code: await totp(h, alice.totpSecret),
  });
  expect(second.body.stage).toBe("active");
  const revoked = (await authorize(alice, host)).next as URL;
  await alice.client.req("POST", "/api/auth/logout", {});
  expect((await exchange(revoked)).status).toBe(400);
  // Without a web session, authorize sends the person to log in.
  const out = await alice.client.req(
    "GET",
    `/api/portals/authorize?host=${host}&path=/`,
  );
  expect(out.status).toBe(302);
  expect(out.headers.get("location")).toStartWith(`${WEB_ORIGIN}/?next=`);
});

test("thread visibility (#718): a private thread is 404, public-read is 403, and public-read-write opens the portal until the thread is not public-read-write", async () => {
  const { alice, newThread, seen } = await setup();
  const eve = await activeUser(h, "eve");
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const visibility = (value: string) =>
    alice.client.req("PATCH", `/api/threads/${threadId}/visibility`, {
      visibility: value,
    });
  expect((await authorize(eve, host)).status).toBe(404);
  expect((await visibility("public-read")).status).toBe(200);
  expect((await authorize(eve, host)).status).toBe(403);
  expect(
    (await eve.client.req("GET", `/api/threads/${threadId}/portals`)).status,
  ).toBe(200);
  expect((await visibility("public-read-write")).status).toBe(200);
  const cookie = await login(eve, host);
  expect((await portal("/", { host, cookie })).status).toBe(200);
  // The portal session checks the visibility on each request.
  expect((await visibility("public-read")).status).toBe(200);
  const before = seen.length;
  expect((await portal("/", { host, cookie })).status).toBe(302);
  expect(seen.length).toBe(before);
  expect((await visibility("public-read-write")).status).toBe(200);
  expect((await portal("/", { host, cookie })).status).toBe(200);
  expect((await visibility("private")).status).toBe(200);
  expect((await portal("/", { host, cookie })).status).toBe(302);
  // A code that authorize gave while the thread was public-read-write does
  // not work after the change.
  expect((await visibility("public-read-write")).status).toBe(200);
  const next = (await authorize(eve, host)).next as URL;
  expect((await visibility("private")).status).toBe(200);
  const late = await portal(`${next.pathname}${next.search}`, { host });
  expect(late.headers["set-cookie"]).toBeUndefined();
});

test("a user who is not a member gets 404, and a removed member or ended session loses the portal on the next request", async () => {
  const { alice, newThread, seen } = await setup();
  const bob = await activeUser(h, "bob");
  const eve = await activeUser(h, "eve");
  const threadId = await newThread();
  await alice.client.req("POST", `/api/threads/${threadId}/members`, {
    username: "bob",
  });
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  expect((await authorize(eve, host)).status).toBe(404);

  const bobCookie = await login(bob, host);
  expect((await portal("/", { host, cookie: bobCookie })).status).toBe(200);
  await alice.client.req(
    "DELETE",
    `/api/threads/${threadId}/members/${bob.id}`,
  );
  const before = seen.length;
  const removed = await portal("/", { host, cookie: bobCookie });
  expect(removed.status).toBe(302);
  expect(seen.length).toBe(before);
  expect((await authorize(bob, host)).status).toBe(404);

  const aliceCookie = await login(alice, host);
  expect((await portal("/", { host, cookie: aliceCookie })).status).toBe(200);
  await alice.client.req("POST", "/api/auth/logout", {});
  expect((await portal("/", { host, cookie: aliceCookie })).status).toBe(302);
});

test("one browser connection keeps one portal channel, and a WebSocket goes both ways", async () => {
  const { alice, newThread, portalOpens } = await setup();
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const cookie = await login(alice, host);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  for (let i = 0; i < 3; i++) {
    const reply = await portal(`/r${i}`, { host, cookie, agent });
    expect(reply.body).toBe(`hello /r${i}`);
  }
  agent.destroy();
  expect(portalOpens).toEqual([3000]);

  const ws = upgrade(host, cookie);
  await until(() => ws.text().includes("\r\n\r\n"));
  expect(ws.text()).toStartWith("HTTP/1.1 101");
  ws.socket.write("ping");
  await until(() => ws.text().endsWith("echo:ping"));
  ws.socket.destroy();

  const anonymous = upgrade(host);
  await until(() => anonymous.text().includes("\r\n\r\n"));
  expect(anonymous.text()).toStartWith("HTTP/1.1 401");
});

test("a page load wakes a paused husk with one wake job; a WebSocket or a subresource does not", async () => {
  const { alice, newThread, jobs } = await setup({ lifecycle: SHORT });
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const cookie = await login(alice, host);
  h.advance(3_000);
  await h.app.services.turns.husks.sweep();
  expect((await huskOf(threadId))?.state).toBe("paused");
  const wakes = () => jobs.filter((job) => job.kind === "wake").length;

  const ws = upgrade(host, cookie);
  await until(() => ws.text().includes("\r\n\r\n"));
  expect(ws.text()).toStartWith("HTTP/1.1 503");
  ws.socket.destroy();
  const script = await portal("/app.js", {
    host,
    cookie,
    headers: { "sec-fetch-dest": "script" },
  });
  expect(script.status).toBe(503);
  expect(wakes()).toBe(0);

  const page = await portal("/", {
    host,
    cookie,
    headers: { "sec-fetch-dest": "document" },
  });
  expect(page.status).toBe(200);
  expect(page.body).toBe("hello /");
  expect(wakes()).toBe(1);
});

test("a page load starts a husk for a thread with none, once; a WebSocket or a subresource does not", async () => {
  const { alice, newThread, agent } = await setup({
    hostAutoComplete: false,
  });
  const threadId = await newThread();
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const cookie = await login(alice, host);
  // Jobs that started: the fake runs `fail` only when a job finishes.
  const spawns = () =>
    [...(agent?.agent.runs.keys() ?? [])].filter((id) =>
      id.startsWith("spawn:"),
    ).length;

  const ws = upgrade(host, cookie);
  await until(() => ws.text().includes("\r\n\r\n"));
  expect(ws.text()).toStartWith("HTTP/1.1 503");
  ws.socket.destroy();
  const image = await portal("/a.png", {
    host,
    cookie,
    headers: { "sec-fetch-dest": "image" },
  });
  expect(image.status).toBe(503);
  expect(spawns()).toBe(0);

  for (let i = 0; i < 2; i++) {
    const waiting = await portal("/", { host, cookie });
    expect(waiting.status).toBe(503);
    expect(waiting.body).toContain("Starting a husk now…");
    expect(waiting.body).toContain('http-equiv="refresh"');
  }
  expect(spawns()).toBe(1);
  agent?.agent.completeJobs();
  await until(async () => (await huskOf(threadId))?.state === "running");
  const page = await portal("/", { host, cookie });
  expect(page.status).toBe(200);
  expect(spawns()).toBe(1);
});

test("a member at the cap gets the waiting page with the reason, and no spawn", async () => {
  const { alice, newThread, jobs, agent } = await setup({
    runnerAutoComplete: false,
  });
  await h.db.query("UPDATE users SET max_concurrent_turns = 1 WHERE id = $1", [
    alice.id,
  ]);
  const busy = await newThread();
  const busyTurn = crypto.randomUUID();
  await alice.client.req("POST", `/api/threads/${busy}/messages`, {
    turnId: busyTurn,
    text: "Go",
  });
  await until(async () => {
    const turns = (await alice.client.req("GET", `/api/threads/${busy}/turns`))
      .body.turns;
    return turns.at(-1)?.status === "running";
  });
  const threadId = await newThread();
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const cookie = await login(alice, host);
  const spawns = () => jobs.filter((job) => job.kind === "spawn").length;
  expect(spawns()).toBe(1);

  const waiting = await portal("/", { host, cookie });
  expect(waiting.status).toBe(503);
  expect(waiting.body).toContain("cap of running turns");
  expect(spawns()).toBe(1);
  expect(await huskOf(threadId)).toBeUndefined();

  // When the turn ends, the slot is free, and the page loads. The turn is
  // running before turn.start reaches the runner, and finishTurns() ends only
  // the turns that the runner has (#894).
  const runners = () => [...(agent?.runners.values() ?? [])];
  await until(() => runners().some((runner) => runner.running.has(busyTurn)));
  for (const runner of runners()) runner.finishTurns();
  await until(async () => (await portal("/", { host, cookie })).status === 200);
  expect(spawns()).toBe(2);
});

test("portal requests to a running husk keep it from the idle pause", async () => {
  const { alice, newThread } = await setup({ lifecycle: SHORT });
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const cookie = await login(alice, host);
  for (let i = 0; i < 3; i++) {
    h.advance(1_500);
    expect((await portal("/", { host, cookie })).status).toBe(200);
    await h.app.services.turns.husks.sweep();
    expect((await huskOf(threadId))?.state).toBe("running");
  }
  const husk = await huskOf(threadId);
  expect(new Date(husk?.last_portal_at as string).getTime()).toBe(h.clock.t);
  // Control: with no portal request, the same timers pause it.
  h.advance(2_500);
  await h.app.services.turns.husks.sweep();
  expect((await huskOf(threadId))?.state).toBe("paused");
});

test("/tls-ask and /portal-names answer only for registered portals, and only on the internal listener", async () => {
  const { alice, newThread } = await setup();
  const threadId = await newThread();
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const ask = async (domain: string) =>
    (await fetch(`${h.internalBase}/tls-ask?domain=${domain}`)).status;
  expect(await ask(host)).toBe(200);
  expect(await ask(hostOf(threadId, 3001))).toBe(404);
  expect(await ask(hostOf(crypto.randomUUID(), 3000))).toBe(404);
  expect(await ask("evil.local")).toBe(404);
  expect(await ask(`${host}.evil.example`)).toBe(404);
  const names = await fetch(`${h.internalBase}/portal-names`);
  expect(await names.text()).toBe(`${host}\n`);

  for (const base of [h.base, h.huskBase]) {
    for (const path of [`/tls-ask?domain=${host}`, "/portal-names"]) {
      expect((await fetch(`${base}${path}`)).status).toBe(404);
    }
  }
  for (const path of [`/tls-ask?domain=${host}`, "/portal-names"]) {
    expect((await portal(path, { host })).status).toBe(302);
    expect((await portal(path, { host: "127.0.0.1" })).status).toBe(404);
  }

  await alice.client.req("DELETE", `/api/threads/${threadId}`);
  expect(await ask(host)).toBe(404);
  expect(await (await fetch(`${h.internalBase}/portal-names`)).text()).toBe("");
});

test("33 requests at the same time reuse the 32 channels of a husk, and an idle channel closes for another port", async () => {
  const { alice, newThread, portalOpens } = await setup();
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  await register(alice, threadId, 3001);
  const host = hostOf(threadId, 3000);
  const cookie = await login(alice, host);
  // The husk answers when 32 requests are in it, so every channel is busy at
  // the same time. The 33rd can arrive only after a reply, on a reused
  // channel: a gate of 33 would never open.
  slowGate.until = 32;
  const started = Date.now();
  const replies = await Promise.all(
    Array.from({ length: 33 }, (_, i) => portal(`/slow${i}`, { host, cookie })),
  );
  expect(replies.map((r) => r.status)).toEqual(Array(33).fill(200));
  // Without reuse, the 33rd waits 30 seconds for an idle channel to close.
  expect(Date.now() - started).toBeLessThan(3_000);
  expect(portalOpens.length).toBe(32);

  // 32 idle channels of port 3000 hold every slot. Port 3001 still opens.
  const other = hostOf(threadId, 3001);
  const otherCookie = await login(alice, other, "/");
  const opened = Date.now();
  expect((await portal("/", { host: other, cookie: otherCookie })).status).toBe(
    200,
  );
  expect(Date.now() - opened).toBeLessThan(3_000);
  expect(portalOpens.filter((port) => port === 3001)).toHaveLength(1);
}, 30_000);

test("an open that waits for a portal slot leaves the queue when its request goes away", async () => {
  const { alice, newThread, portalOpens } = await setup();
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  const husk = await huskOf(threadId);
  const hub = h.app.services.hub;
  const open = () => hub.openPortal("host-1", husk?.id as string, 3000);
  const channels = await Promise.all(Array.from({ length: 32 }, open));
  // `openPortal` returns when it sends the open. The host gets all 32 later.
  await until(() => portalOpens.length === 32);
  const abort = new AbortController();
  const waiting = hub.openPortal(
    "host-1",
    husk?.id as string,
    3000,
    abort.signal,
  );
  abort.abort();
  await expect(waiting).rejects.toThrow("aborted");
  (channels[0] as { close(): void }).close();
  await Bun.sleep(50);
  expect(portalOpens).toHaveLength(32);
  // The freed slot is free: the next open does not wait.
  await open();
  await until(() => portalOpens.length === 33);
  for (const channel of channels) channel.close();
});

test("after a portal delete or a thread delete, a portal request does not reach the husk", async () => {
  const { alice, newThread, seen } = await setup();
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  await register(alice, threadId, 3001);
  const first = hostOf(threadId, 3000);
  const second = hostOf(threadId, 3001);
  const firstCookie = await login(alice, first, "/");
  const secondCookie = await login(alice, second, "/");
  expect((await portal("/", { host: first, cookie: firstCookie })).status).toBe(
    200,
  );
  const before = seen.length;
  await alice.client.req("DELETE", `/api/threads/${threadId}/portals/3000`);
  expect((await portal("/", { host: first, cookie: firstCookie })).status).toBe(
    302,
  );
  expect((await authorize(alice, first)).status).toBe(404);
  expect(seen.length).toBe(before);

  expect(
    (await portal("/", { host: second, cookie: secondCookie })).status,
  ).toBe(200);
  const afterSecond = seen.length;
  await alice.client.req("DELETE", `/api/threads/${threadId}`);
  expect(
    (await portal("/", { host: second, cookie: secondCookie })).status,
  ).toBe(302);
  expect((await authorize(alice, second)).status).toBe(409);
  expect(seen.length).toBe(afterSecond);
});

test("the start page says why it waits: the template builds, or no host has room; a failed start says why", async () => {
  // Each start below ends at once with its outcome, and the page of that
  // outcome is what the test checks. The page load waits for the start for
  // at most 500 ms. Under load, a stall of the process can pass that, and
  // the page is then the waiting page of a start that still runs (503, in
  // place of 502 for the failed spawn: #1122). So the page load here waits
  // for the outcome.
  const startWaitMs = 20_000;
  // No ready template: the start waits for the build.
  {
    const { alice, newThread, jobs } = await setup({
      template: false,
      hostAutoComplete: false,
      startWaitMs,
    });
    const threadId = await newThread();
    await register(alice, threadId, 3000);
    const host = hostOf(threadId, 3000);
    const page = await portal("/", { host, cookie: await login(alice, host) });
    expect(page.status).toBe(503);
    expect(page.body).toContain("setup template builds");
    expect(jobs.filter((job) => job.kind === "spawn")).toHaveLength(0);
    await h.close();
    huskServer?.close();
  }
  // No host has room.
  {
    const { alice, newThread } = await setup({
      capacity: () => ({
        cpus: { total: 1, free: 0 },
        memoryMiB: { total: 1024, free: 0 },
        diskGiB: { total: 1, free: 0 },
        gpus: [],
      }),
      startWaitMs,
    });
    const threadId = await newThread();
    await register(alice, threadId, 3000);
    const host = hostOf(threadId, 3000);
    const page = await portal("/", { host, cookie: await login(alice, host) });
    expect(page.status).toBe(503);
    expect(page.body).toContain("No host has room");
    expect(await huskOf(threadId)).toBeUndefined();
    await h.close();
    huskServer?.close();
  }
  // The spawn fails.
  {
    const { alice, newThread } = await setup({
      fail: (job) =>
        job.kind === "spawn"
          ? { code: "internal", message: "test-disk-full" }
          : undefined,
      startWaitMs,
    });
    const threadId = await newThread();
    await register(alice, threadId, 3000);
    const host = hostOf(threadId, 3000);
    const page = await portal("/", { host, cookie: await login(alice, host) });
    expect(page.status).toBe(502);
    expect(page.body).toContain("The husk did not start");
    expect(page.body).toContain("test-disk-full");
  }
}, 30_000);

test("a husk that a portal starts gets a read token for its clone, and nothing more", async () => {
  const { alice, newThread, agent, projectRepo } = await setup({
    hostAutoComplete: false,
  });
  const threadId = await newThread();
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const cookie = await login(alice, host);
  expect((await portal("/", { host, cookie })).status).toBe(503);
  const husk = await huskOf(threadId);
  expect(husk?.state).toBe("creating");
  const fake = agent?.agent;
  const read = await fake?.requestGithubToken(husk?.id as string, {
    repo: projectRepo,
    permission: "read",
  });
  expect(read?.ok).toBe(true);
  const write = await fake?.requestGithubToken(husk?.id as string, {
    repo: projectRepo,
    permission: "write",
  });
  expect(write?.ok).toBe(false);
  // After the start, with no turn, the husk gets no token.
  fake?.completeJobs();
  await until(async () => (await huskOf(threadId))?.state === "running");
  const later = await fake?.requestGithubToken(husk?.id as string, {
    repo: projectRepo,
    permission: "read",
  });
  expect(later?.ok).toBe(false);
});

test("a live-reload WebSocket and 40 requests at the same time on one port all get the page", async () => {
  const { alice, newThread } = await setup();
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const cookie = await login(alice, host);
  const ws = upgrade(host, cookie);
  await until(() => ws.text().includes("\r\n\r\n"));
  expect(ws.text()).toStartWith("HTTP/1.1 101");
  const started = Date.now();
  const replies = await Promise.all(
    Array.from({ length: 40 }, (_, i) => portal(`/slow${i}`, { host, cookie })),
  );
  expect(replies.map((r) => r.status)).toEqual(Array(40).fill(200));
  // Without the shared limit, one request waits 30 seconds and gets 503.
  expect(Date.now() - started).toBeLessThan(5_000);
  // The WebSocket still works.
  ws.socket.write("ping");
  await until(() => ws.text().endsWith("echo:ping"));
  ws.socket.destroy();
}, 30_000);

test("150 requests at the same time over two ports all get the page", async () => {
  const { alice, newThread } = await setup();
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  await register(alice, threadId, 3001);
  const hosts = [hostOf(threadId, 3000), hostOf(threadId, 3001)];
  const cookies = [
    await login(alice, hosts[0] as string, "/"),
    await login(alice, hosts[1] as string, "/"),
  ];
  const started = Date.now();
  const replies = await Promise.all(
    Array.from({ length: 150 }, async (_, i) => {
      const which = i % 3 === 0 ? 1 : 0;
      await Bun.sleep(i % 16);
      return portal(`/slow${i}`, {
        host: hosts[which] as string,
        cookie: cookies[which],
      });
    }),
  );
  expect(replies.filter((r) => r.status !== 200)).toEqual([]);
  // The 150 requests use only CPU, and no request waits on a timer, so under
  // load the time grows with the CPU share of this process (#935). A limit of
  // 10 s failed under load. 20 s stays far below the 30 s of PORTAL_WAIT_MS
  // and IDLE_CHANNEL_MS, so an open that waits for one of them still fails.
  // A request that never got a reply ran into the test timeout (#966).
  expect(Date.now() - started).toBeLessThan(20_000);
  // Above PORTAL_WAIT_MS (30 s): a stall shows as a 503, not as a timeout.
}, 40_000);

test("a request does not get an idle portal socket that closed in the same tick (#966)", async () => {
  const { alice, newThread } = await setup();
  const portals = h.app.services.portals as unknown as {
    agentFor(...args: unknown[]): http.Agent;
    agents: Map<string, { agent: http.Agent }>;
  };
  const idle = () =>
    [...portals.agents.values()].flatMap(({ agent }) =>
      Object.values(agent.freeSockets).flat(),
    );
  // As when `releaseIdle` closes the idle socket of a port for an open of
  // another port, in the tick in which a request of this port asks the agent
  // for a socket. The agent sees the `close` only one tick later.
  let closeIdle = false;
  const agentFor = portals.agentFor.bind(portals);
  portals.agentFor = (...args) => {
    const agent = agentFor(...args) as http.Agent & {
      addRequest(...args: unknown[]): void;
    };
    const addRequest = agent.addRequest.bind(agent);
    agent.addRequest = (...args) => {
      if (closeIdle) {
        closeIdle = false;
        // The agent looks for a closed socket only at the start of its free
        // list, but takes the last one.
        const free = idle();
        expect(free).toHaveLength(2);
        free.at(-1)?.destroy();
      }
      addRequest(...args);
    };
    return agent;
  };
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const cookie = await login(alice, host);
  // The husk holds both replies until both requests arrive, so the two
  // requests use two sockets.
  slowGate.until = 2;
  const first = await Promise.all([
    portal("/slow-a", { host, cookie }),
    portal("/slow-b", { host, cookie }),
  ]);
  expect(first.map((r) => r.status)).toEqual([200, 200]);
  // A socket goes to the free list a tick after its reply.
  await until(() => idle().length === 2);
  closeIdle = true;
  // Without `agentRemove`, the agent gives the closed socket, and the
  // request never gets a reply.
  const reply = await Promise.race([
    portal("/second", { host, cookie }),
    Bun.sleep(5_000).then(() => "no reply in 5 s"),
  ]);
  expect(typeof reply === "string" ? reply : reply.status).toBe(200);
  expect(closeIdle).toBe(false);
});

test("the close of the portals destroys every idle portal socket", async () => {
  const { alice, newThread } = await setup();
  const portals = h.app.services.portals as unknown as {
    agents: Map<string, { agent: http.Agent }>;
    sockets: Map<string, Set<{ destroyed: boolean }>>;
    close(): void;
  };
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const cookie = await login(alice, host);
  // The husk holds the replies until all 4 requests arrive, so the
  // requests use 4 sockets.
  slowGate.until = 4;
  const replies = await Promise.all(
    [0, 1, 2, 3].map((i) => portal(`/slow-${i}`, { host, cookie })),
  );
  expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200]);
  const idle = () =>
    [...portals.agents.values()].flatMap(({ agent }) =>
      Object.values(agent.freeSockets).flat(),
    );
  await until(() => idle().length === 4);
  const sockets = [...portals.sockets.values()].flatMap((set) => [...set]);
  expect(sockets).toHaveLength(4);
  portals.close();
  // Each destroyed socket leaves its agent at once. A loop over the agent's
  // own list by index skips every second socket.
  expect(sockets.filter((socket) => !socket.destroyed)).toHaveLength(0);
});

test("an open that waits for a portal slot gets one when the look at `free` misses the idle socket (#886)", async () => {
  const { alice, newThread } = await setup();
  const portals = h.app.services.portals as unknown as {
    connect(...args: unknown[]): { onIdle?: () => void };
    releaseTimers: Map<string, unknown>;
  };
  // Each look at `free` misses, as when it runs before the agent puts the
  // socket in its free list. Only the timer of the waiting opens is left.
  const connect = portals.connect.bind(portals);
  portals.connect = (...args) => {
    const socket = connect(...args);
    socket.onIdle = undefined;
    return socket;
  };
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  await register(alice, threadId, 3001);
  const hosts = [hostOf(threadId, 3000), hostOf(threadId, 3001)];
  const cookies = [
    await login(alice, hosts[0] as string, "/"),
    await login(alice, hosts[1] as string, "/"),
  ];
  expect(portals.releaseTimers.size).toBe(0);
  const started = Date.now();
  const replies = await Promise.all(
    Array.from({ length: 150 }, async (_, i) => {
      const which = i % 3 === 0 ? 1 : 0;
      await Bun.sleep(i % 16);
      return portal(`/slow${i}`, {
        host: hosts[which] as string,
        cookie: cookies[which],
      });
    }),
  );
  expect(replies.filter((r) => r.status !== 200)).toEqual([]);
  // Without the timer, the waiting opens stay until PORTAL_WAIT_MS (30 s).
  // The limit is 15 s: a loaded parallel run can take more than 5 s (#926),
  // and 15 s stays far below 30 s, so the test still fails without the timer.
  expect(Date.now() - started).toBeLessThan(15_000);
  // No timer runs while no open waits.
  await until(() => portals.releaseTimers.size === 0);
}, 40_000);

test("a page load on a thread that a failed restore blocks gets the reason, and sends no spawn", async () => {
  const { alice, newThread, jobs } = await setup();
  const threadId = await newThread();
  await register(alice, threadId, 3000);
  await h.db.query(
    `UPDATE threads SET restore_failed_message = 'test-restore-broken',
       restore_failed_at = now() WHERE id = $1`,
    [threadId],
  );
  const host = hostOf(threadId, 3000);
  const page = await portal("/", { host, cookie: await login(alice, host) });
  expect(page.status).toBe(502);
  expect(page.body).toContain("The husk did not start");
  expect(page.body).toContain("test-restore-broken");
  expect(page.body).toContain("Start fresh");
  expect(jobs.filter((job) => job.kind === "spawn")).toHaveLength(0);
  expect(await huskOf(threadId)).toBeUndefined();
});

/** A service in a report, as `hd-services watch` sends it. */
const service = (
  name: string,
  port: number | null,
  portal: { title: string } | null,
  state: "starting" | "ready" | "failed" = "ready",
) => ({
  name,
  state,
  port,
  restarts: 0,
  message: null,
  since: "2026-12-12T00:00:00.000Z",
  portal,
});

const portalsOf = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}/portals`)).body
    .portals as { port: number; title: string | null; createdBy: unknown }[];

test("a report with a portal service registers its port one time, with the service's title", async () => {
  const { alice, newThread, agent } = await setup();
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  const huskId = (await huskOf(threadId))?.id as string;
  // A manual portal keeps its creator, and takes the title of a service on it.
  await register(alice, threadId, 3000);
  const report = {
    configError: null,
    services: [
      service("web", 5173, { title: "App" }),
      service("api", 3000, { title: "API" }),
      // No portal entry, and a portal entry with no port: neither registers.
      service("db", 5432, null),
      service("cli", null, { title: "CLI" }),
    ],
  };
  agent?.agent.reportServices(huskId, report);
  await until(async () => (await portalsOf(alice, threadId)).length === 2);
  expect(await portalsOf(alice, threadId)).toMatchObject([
    { port: 3000, title: "API", createdBy: alice.id },
    { port: 5173, title: "App", createdBy: null },
  ]);
  // A second report with a change does not add the port again.
  agent?.agent.reportServices(huskId, {
    configError: null,
    services: [
      service("web", 5173, { title: "App v2" }, "starting"),
      ...report.services.slice(1),
    ],
  });
  await until(
    async () => (await portalsOf(alice, threadId))[1]?.title === "App v2",
  );
  const rows = await h.db.query(
    "SELECT port FROM portals WHERE thread_id = $1 ORDER BY port",
    [threadId],
  );
  expect(rows.map((r) => Number(r.port))).toEqual([3000, 5173]);
  // The portal works: /tls-ask answers for it.
  const ask = await fetch(
    `${h.internalBase}/tls-ask?domain=${hostOf(threadId, 5173)}`,
  );
  expect(ask.status).toBe(200);
});

test("a 17th portal from a report is not added, and the server logs it", async () => {
  const { alice, newThread, agent } = await setup();
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  const huskId = (await huskOf(threadId))?.id as string;
  for (let port = 3000; port < 3010; port++)
    await register(alice, threadId, port);
  // 10 manual portals and 7 services: the last service is the 17th portal.
  const services = Array.from({ length: 7 }, (_, i) =>
    service(`svc-${i}`, 4000 + i, { title: `S${i}` }),
  );
  agent?.agent.reportServices(huskId, { configError: null, services });
  await until(async () => (await portalsOf(alice, threadId)).length === 16);
  await until(() =>
    h.lines.some((line) => line.includes("service portal not registered")),
  );
  const ports = (await portalsOf(alice, threadId)).map((p) => p.port);
  expect(ports).toContain(4005);
  expect(ports).not.toContain(4006);
  const logged = h.lines
    .map((line) => JSON.parse(line))
    .filter((line) => line.message.includes("service portal not registered"));
  expect(logged).toHaveLength(1);
  expect(logged[0]).toMatchObject({
    level: "warn",
    threadId,
    service: "svc-6",
    port: 4006,
  });
});

test("a request to a port with nothing on it shows the state of the service on that port", async () => {
  const { alice, newThread, agent } = await setup();
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  const huskId = (await huskOf(threadId))?.id as string;
  await register(alice, threadId, NOTHING_LISTENS);
  const host = hostOf(threadId, NOTHING_LISTENS);
  const cookie = await login(alice, host);
  // Control: before a report, the page is the plain 502.
  const plain = await portal("/", { host, cookie });
  expect(plain.status).toBe(502);
  expect(plain.body).toContain("Nothing answers on this port");

  agent?.agent.reportServices(huskId, {
    configError: null,
    services: [service("vite", NOTHING_LISTENS, null, "starting")],
  });
  await until(() => h.app.services.huskServices.latest(huskId) !== undefined);
  const starting = await portal("/", { host, cookie });
  expect(starting.status).toBe(503);
  expect(starting.body).toContain("The service vite is starting");
  expect(starting.body).toContain('http-equiv="refresh"');
  // A WebSocket upgrade to the port gets the same state.
  const ws = upgrade(host, cookie);
  await until(() => ws.text().includes("starts now"));
  expect(ws.text()).toStartWith("HTTP/1.1 503");
  ws.socket.destroy();

  agent?.agent.reportServices(huskId, {
    configError: null,
    services: [
      {
        ...service("vite", NOTHING_LISTENS, null, "failed"),
        message: "The command exited with status <3>.",
      },
    ],
  });
  await until(
    () =>
      h.app.services.huskServices.latest(huskId)?.services[0]?.state ===
      "failed",
  );
  const failed = await portal("/", { host, cookie });
  expect(failed.status).toBe(502);
  expect(failed.body).toContain("The service vite is failed");
  // The husk's text is escaped.
  expect(failed.body).toContain("status &#60;3&#62;.");
  expect(failed.body).not.toContain('http-equiv="refresh"');
});

test("a throw while a portal socket takes its channel closes the channel, logs it, and keeps the server up", async () => {
  const { alice, newThread, portalOpens } = await setup();
  const threadId = await newThread();
  await runningHusk(alice, threadId);
  await register(alice, threadId, 3000);
  const host = hostOf(threadId, 3000);
  const cookie = await login(alice, host);

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  // The first channel the hub opens throws when the socket sets `onData`.
  const hub = h.app.services.hub;
  const openPortal = hub.openPortal.bind(hub);
  const opened: { closed: boolean }[] = [];
  let throwOnce = true;
  hub.openPortal = async (...args) => {
    const channel = await openPortal(...args);
    opened.push(channel);
    if (throwOnce) {
      throwOnce = false;
      Object.defineProperty(channel, "onData", {
        set() {
          throw new Error("attach failed on purpose");
        },
      });
    }
    return channel;
  };
  try {
    const failed = await portal("/page", { host, cookie }).catch(
      () => undefined,
    );
    expect(failed?.status).not.toBe(200);
    await until(() =>
      h.lines.some((line) => line.includes("portal channel attach failed")),
    );
    const logged = h.lines
      .map((line) => JSON.parse(line))
      .filter((line) => line.message === "portal channel attach failed");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: "error" });
    expect(logged[0].error.message).toBe("attach failed on purpose");
    // The channel closes, so the husk end of it sees the close too.
    await until(() => opened[0]?.closed === true);

    // The server still answers, on a new channel.
    const next = await portal("/again", { host, cookie });
    expect(next.status).toBe(200);
    expect(next.body).toBe("hello /again");
    expect(portalOpens).toEqual([3000, 3000]);
    await Bun.sleep(20);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    hub.openPortal = openPortal;
  }
});

/** The client side of a portal WebSocket, after its 101. */
async function openSocket(host: string, cookie: string) {
  const ws = upgrade(host, cookie);
  const closed = new Promise<void>((resolve) => ws.socket.on("close", resolve));
  await until(() => ws.text().includes("\r\n\r\n"));
  expect(ws.text()).toStartWith("HTTP/1.1 101");
  ws.socket.write("ping");
  await until(() => ws.text().endsWith("echo:ping"));
  return { ...ws, closed, isClosed: () => ws.socket.destroyed };
}

/** A user who is not a member of alice's thread, with an Anthropic key. */
async function outsider(name: string) {
  const user = await activeUser(h, name);
  await user.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-test-token-not-real",
  });
  return user;
}

/** A thread with a running husk and a portal on port 3000. */
async function publicPortal(visibility: string) {
  const env = await setup();
  const threadId = await env.newThread();
  await runningHusk(env.alice, threadId);
  await register(env.alice, threadId, 3000);
  const setVisibility = (value: string) =>
    env.alice.client.req("PATCH", `/api/threads/${threadId}/visibility`, {
      visibility: value,
    });
  expect((await setVisibility(visibility)).status).toBe(200);
  return { ...env, threadId, host: hostOf(threadId, 3000), setVisibility };
}

/** The user sends to the thread, and so becomes a member (#718). */
async function join(user: ActiveUser, threadId: string) {
  const sent = await user.client.req(
    "POST",
    `/api/threads/${threadId}/messages`,
    { turnId: crypto.randomUUID(), text: "Hi" },
  );
  expect(sent.status).toBe(202);
}

test("an open portal WebSocket closes when its user loses write access: a member removal, a change to public-read, a change to private, a logout, and a thread delete (#753)", async () => {
  const { alice, threadId, host, setVisibility } =
    await publicPortal("public-read-write");
  const eve = await outsider("eve");
  const frank = await outsider("frank");
  await join(eve, threadId);
  const eveWs = await openSocket(host, await login(eve, host));
  const frankWs = await openSocket(host, await login(frank, host));
  // public-read closes the non-member's socket, not the member's.
  expect((await setVisibility("public-read")).status).toBe(200);
  await frankWs.closed;
  expect(eveWs.isClosed()).toBe(false);
  await alice.client.req(
    "DELETE",
    `/api/threads/${threadId}/members/${eve.id}`,
  );
  await eveWs.closed;

  expect((await setVisibility("public-read-write")).status).toBe(200);
  const frankAgain = await openSocket(host, await login(frank, host));
  expect((await setVisibility("private")).status).toBe(200);
  await frankAgain.closed;

  const aliceCookie = await login(alice, host);
  const first = await openSocket(host, aliceCookie);
  await alice.client.req("POST", "/api/auth/logout", {});
  await first.closed;
});

test("a thread delete closes an open portal WebSocket (#753)", async () => {
  const { alice, threadId, host } = await publicPortal("private");
  const ws = await openSocket(host, await login(alice, host));
  expect(
    (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
  ).toBe(204);
  await ws.closed;
});

test("a non-member who sends after the open keeps the portal WebSocket on a change to public-read (#753)", async () => {
  const { threadId, host, setVisibility } =
    await publicPortal("public-read-write");
  const eve = await outsider("eve");
  const ws = await openSocket(host, await login(eve, host));
  // eve's thread stream gets the same publishes as the portal socket.
  const stream = new WebSocket(
    `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
    {
      headers: {
        origin: WEB_ORIGIN,
        cookie: `__Host-hd_session=${eve.client.session}`,
      },
    } as never,
  );
  let member = false;
  stream.onmessage = (m) => {
    const frame = JSON.parse(String(m.data));
    if (frame.type === "thread" && frame.thread.member) member = true;
  };
  await join(eve, threadId);
  // The publish of the send gives the socket member true.
  await until(() => member);
  stream.close();
  expect((await setVisibility("public-read")).status).toBe(200);
  ws.socket.write("again");
  await until(() => ws.text().endsWith("echo:again"));
  expect(ws.isClosed()).toBe(false);
  ws.socket.destroy();
});

test("a loss of access between the upgrade's check and the subscribe refuses the portal WebSocket; a member removed there on a public-read-write thread is a non-member (#753)", async () => {
  const { alice, threadId, host, setVisibility, portalOpens } =
    await publicPortal("public-read-write");
  const eve = await outsider("eve");
  const cookie = await login(eve, host);
  const inTheGap = (change: () => Promise<unknown>) => {
    h.socketHooks.afterCheck = async (kind, _threadId, userId) => {
      if (kind !== "portal" || userId !== eve.id) return;
      h.socketHooks.afterCheck = undefined;
      await change();
    };
  };
  const refused = async () => {
    const ws = upgrade(host, cookie);
    await until(() => ws.text().includes("\r\n\r\n"));
    expect(ws.text()).toStartWith("HTTP/1.1 401");
    ws.socket.destroy();
  };
  const opens = portalOpens.length;
  inTheGap(() => setVisibility("private"));
  await refused();
  expect(portalOpens.length).toBe(opens);

  expect((await setVisibility("public-read-write")).status).toBe(200);
  await join(eve, threadId);
  expect((await setVisibility("private")).status).toBe(200);
  inTheGap(() =>
    alice.client.req("DELETE", `/api/threads/${threadId}/members/${eve.id}`),
  );
  await refused();
  expect(portalOpens.length).toBe(opens);

  expect((await setVisibility("public-read-write")).status).toBe(200);
  await join(eve, threadId);
  // The turn of the send ends first, so no later publish of it can give the
  // socket its member value: only the second check gives it.
  await until(async () =>
    (
      await alice.client.req("GET", `/api/threads/${threadId}/turns`)
    ).body.turns.every((t: { status: string }) => t.status === "completed"),
  );
  inTheGap(() =>
    alice.client.req("DELETE", `/api/threads/${threadId}/members/${eve.id}`),
  );
  const ws = await openSocket(host, cookie);
  expect((await setVisibility("public-read")).status).toBe(200);
  await ws.closed;
});

test("a portal WebSocket that closes while its husk check runs opens no channel (#753)", async () => {
  const { alice, host, seen, portalOpens } = await publicPortal("private");
  const cookie = await login(alice, host);
  let server: net.Socket | undefined;
  h.app.portal.once("connection", (socket: net.Socket) => {
    server = socket;
  });
  const opens = portalOpens.length;
  const ws = upgrade(host, cookie);
  h.socketHooks.afterCheck = async (kind) => {
    if (kind !== "portal") return;
    h.socketHooks.afterCheck = undefined;
    // As the subscriber's close does when access goes while `ready` runs.
    server?.destroy();
  };
  await until(() => h.socketHooks.afterCheck === undefined);
  // Later requests have the same checks, so they end after the closed
  // socket's upgrade gave up. They share one keep-alive channel: only they
  // open a channel.
  for (const path of ["/a", "/b"]) {
    expect((await portal(path, { host, cookie })).status).toBe(200);
  }
  expect(portalOpens.length).toBe(opens + 1);
  expect(seen.some((s) => s.url === "/live")).toBe(false);
  ws.socket.destroy();
});

/** The number of `ThreadEvents` subscribers of the thread. */
const subscribers = (threadId: string) =>
  (
    h.app.services.events as unknown as {
      subscribers: Map<string, Set<unknown>>;
    }
  ).subscribers.get(threadId)?.size ?? 0;

test("a portal WebSocket that the client resets in the gap leaves no subscriber (#753)", async () => {
  const { alice, threadId, host } = await publicPortal("private");
  const cookie = await login(alice, host);
  let server: net.Socket | undefined;
  h.app.portal.once("connection", (socket: net.Socket) => {
    server = socket;
  });
  const ws = upgrade(host, cookie);
  let done = false;
  h.socketHooks.afterCheck = async (kind) => {
    if (kind !== "portal") return;
    h.socketHooks.afterCheck = undefined;
    // The close event of the server socket comes before the subscribe.
    const closed = new Promise((resolve) => server?.once("close", resolve));
    ws.socket.resetAndDestroy();
    await closed;
    done = true;
  };
  await until(() => done);
  // A later request has the same checks, so it ends after the upgrade.
  expect((await portal("/", { host, cookie })).status).toBe(200);
  expect(subscribers(threadId)).toBe(0);
});

test("a portal WebSocket that the client resets after the open leaves no subscriber (#753)", async () => {
  const { alice, threadId, host } = await publicPortal("private");
  const ws = await openSocket(host, await login(alice, host));
  expect(subscribers(threadId)).toBe(1);
  ws.socket.resetAndDestroy();
  await until(() => subscribers(threadId) === 0);
});
