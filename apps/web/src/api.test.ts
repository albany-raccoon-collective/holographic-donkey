import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AdminHostListResponseSchema,
  HuskViewSchema,
  ProjectViewSchema,
  UsageResponseSchema,
} from "@holographic-donkey/protocol";
import {
  createFakeApi,
  FAKE_PASSWORD,
  type StreamData,
} from "../dev/fake-api.ts";
import {
  type AnthropicCredential,
  Api,
  ApiError,
  type AuthResult,
  errorText,
  type Project,
  passkeyErrorText,
  type Thread,
} from "./api.ts";

const ORIGIN = "http://localhost";

/** An Api on the fake server, with a cookie jar in place of a browser's. */
function setup({
  githubApp = true,
  fake = createFakeApi({ webOrigin: ORIGIN, githubApp }),
} = {}) {
  const jar = new Map<string, string>();
  const sent: { path: string; csrf: string | null }[] = [];
  /** The text of each response body, in order. */
  const received: string[] = [];
  const api = new Api("", async (path, init) => {
    const headers = new Headers(init.headers);
    headers.set("Origin", ORIGIN);
    headers.set(
      "Cookie",
      [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
    );
    sent.push({ path, csrf: headers.get("X-CSRF-Token") });
    const response = await fake.handle(
      new Request(ORIGIN + path, { ...init, headers }),
      // Only the stream WebSocket uses the server.
      {} as never,
    );
    if (!response) throw new Error("unexpected upgrade");
    received.push(await response.clone().text());
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      if (value === "") jar.delete(name);
      else jar.set(name, value);
    }
    return response;
  });
  return { api, fake, jar, sent, received };
}

async function logIn(api: Api, username = "alice") {
  await api.post<AuthResult>("/api/auth/login", {
    username,
    password: FAKE_PASSWORD,
  });
  await api.post("/api/auth/second-factor/totp", { code: "123456" });
  await api.get("/api/session");
}

const credentialPath = "/api/me/anthropic-credential";
const putCredential = (api: Api, value: string) =>
  api.put<{ credential: AnthropicCredential }>(credentialPath, {
    kind: "api-key",
    value,
  });

test("each husk view of the fake API parses with the strict schema, and the fake has both kinds (#814, #759)", async () => {
  const { api } = setup();
  await logIn(api);
  const { threads } = await api.get<{
    threads: { title: string; husk: unknown }[];
  }>("/api/threads");
  const kinds = new Map(
    threads
      .filter((t) => t.husk !== null)
      .map((t) => [t.title, HuskViewSchema.parse(t.husk).kind]),
  );
  expect(kinds.size).toBeGreaterThan(1);
  // One husk is on a container host, for the note of #56 D8. The others are
  // on VM hosts.
  for (const [title, kind] of kinds)
    expect(kind).toBe(title === "Bob's long refactor" ? "container" : "vm");
});

describe("Api", () => {
  test("sends the right CSRF token on every request that changes data", async () => {
    const { api, sent } = setup();
    await logIn(api);
    // Before login there is no session, so the client gets the pre-login
    // token first. Each stage change gives a new token, and GETs send none.
    expect(sent.map((r) => r.path)).toEqual([
      "/api/auth/csrf",
      "/api/auth/login",
      "/api/auth/second-factor/totp",
      "/api/session",
    ]);
    const [csrf, login, totp, session] = sent;
    expect(csrf?.csrf).toBeNull();
    expect(login?.csrf).toBeString();
    expect(totp?.csrf).toBeString();
    expect(totp?.csrf).not.toBe(login?.csrf);
    expect(session?.csrf).toBeNull();
    await api.post("/api/threads/thread-1/members", { username: "carol" });
  });

  test("asks for reauthentication and retries a sensitive action", async () => {
    const { api, fake } = setup();
    await logIn(api);
    let prompts = 0;
    api.onReauthRequired = async () => {
      prompts++;
      await api.post("/api/auth/reauth", { password: FAKE_PASSWORD });
      return true;
    };

    // Login counts as recent authentication, so no prompt.
    await api.sensitive(() => putCredential(api, "sk-ant-first-1111"));
    expect(prompts).toBe(0);

    // The client still thinks it is fresh: the server's 403 asks and retries.
    fake.expireRecentAuth();
    const { credential } = await putCredential(api, "sk-ant-second-2222");
    expect(prompts).toBe(1);
    expect(credential.last4).toBe("2222");

    // The client knows it is stale after a reload: it asks before sending.
    fake.expireRecentAuth();
    await api.get("/api/session");
    await api.sensitive(() => api.delete(credentialPath));
    expect(prompts).toBe(2);
    const after = await api.get<{ credential: null }>(credentialPath);
    expect(after.credential).toBeNull();
  });

  test("fails with reauth-required when the user cancels the prompt", async () => {
    const { api, fake } = setup();
    await logIn(api);
    fake.expireRecentAuth();
    api.onReauthRequired = async () => false;
    const error = await putCredential(api, "sk-ant-third-3333").catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("reauth-required");
    const { credential } = await api.get<{ credential: AnthropicCredential }>(
      credentialPath,
    );
    expect(credential.last4).toBe("x9Qa");
  });
});

describe("fake API secrets", () => {
  /** null if the request worked, else "<status> <code>". */
  const outcome = (request: Promise<unknown>) =>
    request.then(
      () => null,
      (error: ApiError) => `${error.status} ${error.code}`,
    );

  test("adds, replaces, and deletes secrets, and never sends a value back", async () => {
    const { api, received } = setup();
    await logIn(api);
    const names = async (base: string) =>
      (await api.get<{ secrets: { name: string }[] }>(base)).secrets.map(
        (s) => s.name,
      );
    for (const base of ["/api/me/secrets", "/api/projects/proj-1/secrets"]) {
      await api.put(`${base}/PROBE_TOKEN`, { value: "first-not-real" });
      await api.put(`${base}/PROBE_TOKEN`, { value: "second-not-real" });
      expect(await names(base)).toContain("PROBE_TOKEN");
      await api.delete(`${base}/PROBE_TOKEN`);
      expect(await names(base)).not.toContain("PROBE_TOKEN");
    }
    expect(received.join("\n")).not.toContain("not-real");
  });

  test("lists names in code point order, as ORDER BY name on the server", async () => {
    const { api } = setup();
    await logIn(api);
    for (const name of ["b", "B", "_a"]) {
      await api.put(`/api/me/secrets/${name}`, { value: "v-not-real" });
    }
    const { secrets } = await api.get<{ secrets: { name: string }[] }>(
      "/api/me/secrets",
    );
    expect(secrets.map((s) => s.name)).toEqual(["B", "_a", "b"]);
  });

  test("refuses names and values as the spec says", async () => {
    const { api } = setup();
    await logIn(api);
    const code = (path: string, value: unknown = "value-not-real") =>
      outcome(api.put(path, { value }));
    expect(await code("/api/me/secrets/1BAD")).toBe("400 invalid-name");
    expect(await code("/api/me/secrets/ANTHROPIC_API_KEY")).toBe(
      "400 reserved-name",
    );
    expect(await code("/api/me/secrets/PATH")).toBe("400 reserved-name");
    expect(await code("/api/me/secrets/OK", "")).toBe("400 invalid-value");
    expect(await code("/api/me/secrets/OK", "a\0b")).toBe("400 invalid-value");
    for (let i = 0; i < 100; i++) {
      expect(await code(`/api/me/secrets/S${i}`)).toBeNull();
    }
    expect(await code("/api/me/secrets/S100")).toBe("409 too-many-secrets");
    expect(await code("/api/me/secrets/S5")).toBeNull();
  });

  test("answers 404 to a user who does not own the project", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    const base = "/api/projects/proj-1/secrets";
    expect(await outcome(api.get(base))).toBe("404 not-found");
    expect(await outcome(api.put(`${base}/OK`, { value: "v-not-real" }))).toBe(
      "404 not-found",
    );
    expect(await outcome(api.delete(`${base}/NPM_TOKEN`))).toBe(
      "404 not-found",
    );
  });
});

describe("fake API portals (#78 D7)", () => {
  type PortalList = { portals: { port: number; url: string }[] };
  const base = "/api/threads/thread-2/portals";
  const outcome = (request: Promise<unknown>) =>
    request.then(
      () => null,
      (error: ApiError) => `${error.status} ${error.code}`,
    );
  const ports = async (api: Api, path = base) =>
    (await api.get<PortalList>(path)).portals.map((p) => p.port);

  test("lists, adds in port order, and deletes, with 204 for a port that is not registered", async () => {
    const { api } = setup();
    await logIn(api);
    expect(await ports(api)).toEqual([]);
    const added = await api.post<{ portal: { url: string } }>(base, {
      port: 8080,
    });
    expect(added.portal.url).toBe("https://thread-2-p8080.local/");
    await api.post(base, { port: 3000 });
    // The same port again is not a second portal.
    await api.post(base, { port: 3000 });
    expect(await ports(api)).toEqual([3000, 8080]);
    await api.delete(`${base}/3000`);
    expect(await ports(api)).toEqual([8080]);
    // Deleting twice, or a port that was never added, is 204 as well.
    await api.delete(`${base}/3000`);
    await api.delete(`${base}/9999`);
    expect(await ports(api)).toEqual([8080]);
  });

  test("refuses a port outside 1 to 65535, and a thread with 16 portals", async () => {
    const { api } = setup();
    await logIn(api);
    for (const port of [0, 65536, 1.5, "80", null]) {
      expect(await outcome(api.post(base, { port }))).toBe("400 invalid-port");
    }
    await api.post(base, { port: 1 });
    await api.post(base, { port: 65535 });
    for (let port = 3000; port < 3014; port++) {
      await api.post(base, { port });
    }
    expect(await ports(api)).toHaveLength(16);
    expect(await outcome(api.post(base, { port: 4000 }))).toBe(
      "409 portal-limit",
    );
    // A port that is already there is not over the limit.
    await api.post(base, { port: 3000 });
    expect(await ports(api)).toHaveLength(16);
  });

  test("answers 404 to a user who is not a member, and seeds the Codeword portals", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    expect(await outcome(api.get(base))).toBe("404 not-found");
    expect(await outcome(api.post(base, { port: 3000 }))).toBe("404 not-found");
    expect(await outcome(api.delete(`${base}/3000`))).toBe("404 not-found");
    expect(await ports(api, "/api/threads/thread-1/portals")).toEqual([
      4321, 5173, 6006, 8080, 20417,
    ]);
  });
});

describe("fake API services report (#79)", () => {
  type Report = { configError: string | null; services: { name: string }[] };
  type Reply = { services: (Report & { updatedAt: string }) | null };
  const outcome = (request: Promise<unknown>) =>
    request.then(
      () => null,
      (error: ApiError) => `${error.status} ${error.code}`,
    );
  const path = (id: string) => `/api/threads/${id}/services`;

  test("the GET route answers each thread's last report, or null before the first", async () => {
    const { api } = setup();
    await logIn(api);
    const names = async (id: string) =>
      (await api.get<Reply>(path(id))).services?.services.map((s) => s.name);
    expect((await names("thread-1"))?.slice(0, 5)).toEqual([
      "web",
      "api",
      "worker",
      "docs",
      "db-admin",
    ]);
    // A paused husk keeps its report.
    expect(await names("thread-3")).toEqual([
      "web",
      "api",
      "worker",
      "docs",
      "db-admin",
    ]);
    const broken = await api.get<Reply>(path("thread-5"));
    expect(broken.services?.configError).toContain(".amp/services.yaml");
    expect(broken.services?.services).toEqual([]);
    expect(await names("thread-6")).toEqual([]);
    expect((await api.get<Reply>(path("thread-6"))).services?.configError).toBe(
      null,
    );
    expect((await api.get<Reply>(path("thread-2"))).services).toBeNull();
    // `updatedAt` is a timestamp.
    const { services } = await api.get<Reply>(path("thread-1"));
    expect(new Date(services?.updatedAt ?? "").toISOString()).toBe(
      services?.updatedAt ?? "",
    );
  });

  test("answers 404 to a user who is not a member", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    expect(await outcome(api.get(path("thread-2")))).toBe("404 not-found");
    expect((await api.get<Reply>(path("thread-6"))).services?.services).toEqual(
      [],
    );
  });

  test("the stream sends the report as its last frame on open, and null when there is none", async () => {
    const { fake } = setup();
    const lastFrame = (threadId: string) => {
      const frames: unknown[] = [];
      const data: StreamData = {
        threadId,
        userId: "user-alice",
        sid: "sid",
        // Past every stored event, so only the report frame is left.
        afterSeq: Number.MAX_SAFE_INTEGER,
        terminal: null,
      };
      fake.websocket.open?.({
        data,
        send: (text: string) => frames.push(JSON.parse(text)),
      } as never);
      return frames;
    };
    const [web] = lastFrame("thread-1") as {
      type: string;
      services: Report & { updatedAt: string };
    }[];
    expect(web?.type).toBe("services");
    expect(web?.services.services[0]?.name).toBe("web");
    expect(typeof web?.services.updatedAt).toBe("string");
    expect(lastFrame("thread-2")).toEqual([
      { type: "services", services: null },
    ]);
    expect(lastFrame("thread-5")).toHaveLength(1);
  });
});

describe("fake API re-point (#208)", () => {
  test("follows the same repo to a new name, and refuses like the server", async () => {
    const { api } = setup();
    await logIn(api);
    const path = "/api/projects/proj-2";
    const refused = (repo: string) =>
      api.patch(path, { repo }).then(
        () => null,
        (error: ApiError) => `${error.status} ${error.code}: ${error.message}`,
      );
    expect(await refused("ceceradio/holographic-donkey")).toBe(
      "409 repo-mismatch: ceceradio/holographic-donkey is another GitHub repo than alice-kim/notes. A project can only follow its own repo to a new name.",
    );
    expect(await refused("someone/else")).toBe(
      "403 repo-not-reachable: Your GitHub connection cannot reach this repo through the app.",
    );
    const { project } = await api.patch<{ project: Project }>(path, {
      repo: "Alice-Kim/Notebook",
    });
    expect(project.repo).toBe("alice-kim/notebook");
    expect(project.template?.state).toBe("building");

    await api.sensitive(() => api.delete("/api/github/connection"));
    expect(await refused("alice-kim/notes")).toBe(
      "409 github-not-connected: Connect GitHub first.",
    );

    const bob = setup().api;
    await logIn(bob, "bob");
    expect(
      await bob.patch(path, { repo: "alice-kim/notes" }).catch((e) => e.code),
    ).toBe("not-found");
  });
});

describe("fake API with no GitHub App", () => {
  test("answers like the server: no installUrl, and connect is 409", async () => {
    const { api } = setup({ githubApp: false });
    await logIn(api);
    const { installUrl } = await api.get<{ installUrl: string | null }>(
      "/api/github/connection",
    );
    expect(installUrl).toBeNull();
    const error = await api
      .post("/api/github/connect")
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 409,
      code: "github-not-connected",
      message: "No GitHub App is configured.",
    });
  });
});

describe("web UI source", () => {
  test("never stores tokens, reads cookies, or renders raw HTML", async () => {
    const forbidden =
      /sessionStorage|document\.cookie|dangerouslySetInnerHTML|innerHTML|srcDoc/;
    // Only the UI preferences helper may use localStorage (#609).
    const prefsOnly = /localStorage/;
    const glob = new Bun.Glob("**/*.{ts,tsx}");
    const offenders: string[] = [];
    let prefsUsesStorage = false;
    for await (const file of glob.scan(import.meta.dir)) {
      // Test files do not ship.
      if (/\.test\.tsx?$/.test(file)) continue;
      const text = await Bun.file(`${import.meta.dir}/${file}`).text();
      if (file === "prefs.ts") prefsUsesStorage = prefsOnly.test(text);
      if (forbidden.test(text) || (file !== "prefs.ts" && prefsOnly.test(text)))
        offenders.push(file);
    }
    expect(offenders).toEqual([]);
    // The glob found the helper, so the exception is not for a missing file.
    expect(prefsUsesStorage).toBe(true);
  });

  test("builds pages with no inline scripts or styles", async () => {
    const { build } = await import("../build.ts");
    // A folder of its own, so a dev server or another test process that
    // builds into `dist/` at the same time does not delete this output.
    const outdir = await mkdtemp(join(tmpdir(), "hd-web-build-"));
    try {
      await build(["index.html"], outdir);
      // Read the page that the build wrote to disk.
      const text = await Bun.file(join(outdir, "index.html")).text();
      expect(text).toContain('<script type="module"');
      // Every script loads from a file, and no element has a style attribute.
      expect(text).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
      expect(text).not.toMatch(/<style|\sstyle=/);
    } finally {
      await rm(outdir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("fake API hosts (#733)", () => {
  test("the hosts match the contract, and one host is refused for its protocol version", async () => {
    const { api } = setup();
    await logIn(api, "alice");
    const { hosts } = AdminHostListResponseSchema.parse(
      await api.get("/api/admin/hosts"),
    );
    expect(
      Object.fromEntries(hosts.map((host) => [host.id, host.registration])),
    ).toEqual({
      chocolate: "accepted",
      vanilla: "none",
      strawberry: "refused-protocol",
      mint: "accepted",
    });
  });
});

describe("fake API lifecycle", () => {
  test("an admin changes a cap, and a user who is not an admin cannot", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    const path = "/api/admin/users/user-bob/max-concurrent-turns";
    const error = await api
      .put(path, { maxConcurrentTurns: 5 })
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 403, code: "forbidden" });

    const admin = setup().api;
    await logIn(admin, "alice");
    expect(await admin.put(path, { maxConcurrentTurns: 5 })).toEqual({
      maxConcurrentTurns: 5,
      defaultMaxConcurrentTurns: 2,
    });
    const bad = await admin
      .put(path, { maxConcurrentTurns: 0 })
      .catch((cause: unknown) => cause);
    expect(bad).toMatchObject({ status: 400, code: "invalid-request" });
  });

  test("a higher cap starts a turn that waits for the cap", async () => {
    const { api } = setup();
    await logIn(api, "alice");
    type T = { id: string; status: string; waiting: string | null };
    const waitingTurn = async () =>
      (await api.get<{ turns: T[] }>("/api/threads/thread-7/turns")).turns.find(
        (t) => t.id === "turn-7",
      );
    expect(await waitingTurn()).toMatchObject({
      status: "queued",
      waiting: "cap",
    });
    await api.put("/api/admin/users/user-bob/max-concurrent-turns", {
      maxConcurrentTurns: 2,
    });
    expect(await waitingTurn()).toMatchObject({
      status: "running",
      waiting: null,
    });
  });
});

describe("fake API GitHub subscriptions (#580)", () => {
  type List = { subscriptions: { id: string; endReason: string | null }[] };
  const base = "/api/threads/thread-1/github-subscriptions";
  const ids = async (api: Api) =>
    (await api.get<List>(base)).subscriptions.map((s) => s.id);
  const outcome = (request: Promise<unknown>) =>
    request.then(
      () => null,
      (error: ApiError) => `${error.status} ${error.code}`,
    );

  test("lists the active seeds oldest first, and removes one as the server does", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    // sub-3 expired, so it is not in the list.
    expect(await ids(api)).toEqual(["sub-1", "sub-2"]);
    const removed = await api.delete<{ subscription: { endReason: string } }>(
      `${base}/sub-1`,
    );
    expect(removed.subscription.endReason).toBe("unsubscribed");
    expect(await ids(api)).toEqual(["sub-2"]);
    // An ended subscription comes back again with 200.
    await api.delete(`${base}/sub-1`);
    expect(await outcome(api.delete(`${base}/sub-9`))).toBe("404 not-found");
  });

  test("answers 404 to a user who is not a member, and an archive ends them", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    const other = "/api/threads/thread-2/github-subscriptions";
    expect(await outcome(api.get(other))).toBe("404 not-found");
    expect(await outcome(api.delete(`${other}/sub-1`))).toBe("404 not-found");
    await api.post("/api/threads/thread-1/archive", {});
    expect(await ids(api)).toEqual([]);
  });

  test("seeds one message from GitHub on Codeword notes", async () => {
    const { api } = setup();
    await logIn(api);
    const { turns } = await api.get<{
      turns: { id: string; source: unknown; senderUserId: string }[];
    }>("/api/threads/thread-1/turns");
    expect(turns.map((t) => [t.id, t.source, t.senderUserId] as const)).toEqual(
      [
        ["turn-1", "person", "user-alice"],
        ["turn-2", "person", "user-bob"],
        ["turn-3", "person", "user-alice"],
        ["turn-4", "github", "user-bob"],
        [
          "turn-1b",
          { kind: "agent", threadId: "thread-11", turnId: "turn-11" },
          "user-bob",
        ],
      ],
    );
  });
});

describe("fake API agent messages and threads (#372)", () => {
  type Listed = { id: string; parentThreadId: string | null };
  const listed = async (username: string) => {
    const { api } = setup();
    await logIn(api, username);
    const { threads } = await api.get<{ threads: Listed[] }>("/api/threads");
    return { api, threads };
  };

  test("Alice has the child of Codeword notes, and not Bob's private thread", async () => {
    const { api, threads } = await listed("alice");
    const parentOf = new Map(threads.map((t) => [t.id, t.parentThreadId]));
    expect(parentOf.get("thread-10")).toBe("thread-1");
    expect(parentOf.get("thread-12")).toBe("thread-11");
    expect(parentOf.get("thread-1")).toBeNull();
    expect(parentOf.has("thread-11")).toBe(false);
    const { turns } = await api.get<{ turns: { source: unknown }[] }>(
      "/api/threads/thread-10/turns",
    );
    expect(turns.map((t) => t.source)).toEqual([
      { kind: "agent", threadId: "thread-1", turnId: "turn-1" },
    ]);
  });

  test("Bob has his private thread", async () => {
    const { threads } = await listed("bob");
    expect(threads.map((t) => t.id)).toContain("thread-11");
  });
});

describe("fake API wakes (#771)", () => {
  type Listed = { id: string; pendingWakeups?: { id: string }[] };
  test("Watch the parser review has one wake turn of each kind, and its page has two pending wakeups", async () => {
    const { api } = setup();
    await logIn(api);
    const { turns } = await api.get<{
      turns: { id: string; source: unknown; text: string }[];
    }>("/api/threads/thread-20/turns");
    expect(turns.map((t) => t.source)).toEqual([
      {
        kind: "wake",
        wake: "turn-ended",
        threadId: "thread-13",
        turnId: "turn-13",
      },
      {
        kind: "wake",
        wake: "timer",
        wakeupId: "0b9a7f52-6c1d-4e3a-9f80-2d4c6b1a7e00",
      },
      { kind: "wake", wake: "husk" },
    ]);
    for (const t of turns) expect(t.text.startsWith("[Wake")).toBe(true);
    const { thread } = await api.get<{ thread: Listed }>(
      "/api/threads/thread-20",
    );
    expect(thread.pendingWakeups?.map((w) => w.id)).toEqual([
      "0b9a7f52-6c1d-4e3a-9f80-2d4c6b1a7e01",
      "0b9a7f52-6c1d-4e3a-9f80-2d4c6b1a7e02",
    ]);
    // As on the server, the thread list has no wakeups.
    const { threads } = await api.get<{ threads: Listed[] }>("/api/threads");
    const listed = threads.find((t) => t.id === "thread-20");
    expect(listed).toBeDefined();
    expect(listed?.pendingWakeups).toBeUndefined();
  });
});

describe("fake API subthreads (#615)", () => {
  type Listed = {
    id: string;
    kind: string;
    huskThreadId: string | null;
    husk: { state: string } | null;
  };
  type T = { id: string; status: string; waiting: string | null };
  const send = (api: Api, threadId: string) =>
    api.post<{ turn: T }>(`/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "hello",
    });
  const turnOf = async (api: Api, threadId: string, id: string) =>
    (
      await api.get<{ turns: T[] }>(`/api/threads/${threadId}/turns`)
    ).turns.find((t) => t.id === id);
  /** Waits for a condition of the fake's timers, at most 5 seconds. */
  const until = async (check: () => Promise<boolean>) => {
    for (let i = 0; i < 100 && !(await check()); i++) await Bun.sleep(50);
  };

  test("Codeword notes has a subthread that shows its husk", async () => {
    const { api } = setup();
    await logIn(api);
    const { threads } = await api.get<{ threads: Listed[] }>("/api/threads");
    const byId = new Map(threads.map((t) => [t.id, t]));
    expect(byId.get("thread-13")).toMatchObject({
      kind: "subthread",
      huskThreadId: "thread-1",
      husk: byId.get("thread-1")?.husk,
    });
    expect(byId.get("thread-10")).toMatchObject({
      kind: "thread",
      huskThreadId: null,
    });
    // It also uses the owner's services report.
    const services = (id: string) =>
      api.get<{ services: unknown }>(`/api/threads/${id}/services`);
    const ownerServices = await services("thread-1");
    expect(ownerServices.services).not.toBeNull();
    expect(await services("thread-13")).toEqual(ownerServices);
  });

  test("the owner's delete waits for its subthreads", async () => {
    const { api } = setup();
    await logIn(api);
    const refused = await api
      .delete("/api/threads/thread-1")
      .catch((cause: unknown) => cause);
    expect(refused).toMatchObject({
      status: 409,
      code: "thread-has-subthreads",
    });
    await api.delete("/api/threads/thread-13");
    await api.delete("/api/threads/thread-1");
    const { threads } = await api.get<{ threads: Listed[] }>("/api/threads");
    expect(threads.map((t) => t.id)).not.toContain("thread-1");
  });

  test("a subthread's turn waits for the husk while the owner's turn runs", async () => {
    const { api } = setup();
    await logIn(api);
    const ownerTurn = (await send(api, "thread-1")).turn;
    const subTurn = (await send(api, "thread-13")).turn;
    await until(
      async () =>
        (await turnOf(api, "thread-13", subTurn.id))?.waiting === "husk",
    );
    expect(await turnOf(api, "thread-1", ownerTurn.id)).toMatchObject({
      status: "running",
    });
    expect(await turnOf(api, "thread-13", subTurn.id)).toMatchObject({
      status: "queued",
      waiting: "husk",
    });
    await api.post(`/api/threads/thread-1/turns/${ownerTurn.id}/cancel`, {});
    await until(
      async () =>
        (await turnOf(api, "thread-13", subTurn.id))?.status !== "queued",
    );
    expect(await turnOf(api, "thread-13", subTurn.id)).toMatchObject({
      status: "running",
      waiting: null,
    });
    await api.post(`/api/threads/thread-13/turns/${subTurn.id}/cancel`, {});
  });

  test("an archive of the owner keeps the husk running while a subthread's turn runs", async () => {
    const { api } = setup();
    await logIn(api);
    const huskOf = async (id: string) =>
      (await api.get<{ thread: Listed }>(`/api/threads/${id}`)).thread.husk
        ?.state;
    // An archive of a subthread only hides it, also when the husk is idle.
    await api.post("/api/threads/thread-13/archive", {});
    expect(await huskOf("thread-1")).toBe("running");
    const subTurn = (await send(api, "thread-13")).turn;
    await until(
      async () =>
        (await turnOf(api, "thread-13", subTurn.id))?.status === "running",
    );
    await api.post("/api/threads/thread-1/archive", {});
    expect(await huskOf("thread-1")).toBe("running");
    await api.post(`/api/threads/thread-13/turns/${subTurn.id}/cancel`, {});
    await until(
      async () =>
        (await turnOf(api, "thread-13", subTurn.id))?.status === "cancelled",
    );
    // With no turn on any thread of the husk, an archive pauses it.
    await api.post("/api/threads/thread-1/archive", {});
    expect(await huskOf("thread-1")).toBe("paused");
    expect(await huskOf("thread-13")).toBe("paused");
  });

  test("a subthread's terminal opens the owner's running husk at once", async () => {
    const { api, fake, jar } = setup();
    await logIn(api);
    const server = Bun.serve({
      port: 0,
      fetch: (request, srv) => fake.handle(request, srv as never),
      websocket: fake.websocket,
    });
    try {
      const socket = new WebSocket(
        `ws://localhost:${server.port}/api/threads/thread-13/terminal?cols=80&rows=24`,
        {
          headers: {
            Origin: ORIGIN,
            Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
          },
        } as never,
      );
      const first = await new Promise<string>((resolve, reject) => {
        socket.onmessage = (event) => {
          if (typeof event.data === "string") resolve(event.data);
        };
        socket.onclose = (event) => reject(new Error(`closed ${event.code}`));
      });
      socket.close();
      // The owner's husk runs, so the terminal does not wait for a start.
      expect(JSON.parse(first)).toEqual({ type: "ready" });
    } finally {
      server.stop(true);
    }
  });
});

describe("fake API deleted threads (#717)", () => {
  type Listed = {
    id: string;
    title: string;
    deletedAt: string | null;
    husk: unknown;
    notices: { message: string }[];
  };
  const ids = async (api: Api, query = "") =>
    (await api.get<{ threads: Listed[] }>(`/api/threads${query}`)).threads.map(
      (t) => t.id,
    );
  const refusal = (request: Promise<unknown>) =>
    request.catch((cause: unknown) => cause);

  test("lists a deleted thread only with deleted=true, for each member", async () => {
    const { api } = setup();
    await logIn(api);
    expect(await ids(api)).not.toContain("thread-16");
    expect(await ids(api, "?deleted=false")).not.toContain("thread-16");
    expect(await ids(api, "?deleted=true")).toEqual(["thread-16"]);
    expect(await refusal(ids(api, "?deleted=yes"))).toMatchObject({
      status: 400,
      code: "invalid-request",
    });
    const bob = setup().api;
    await logIn(bob, "bob");
    expect(await ids(bob, "?deleted=true")).toEqual(["thread-16"]);
    // Its members can read it.
    const { thread } = await bob.get<{ thread: Listed }>(
      "/api/threads/thread-16",
    );
    expect(thread.deletedAt).not.toBeNull();
  });

  test("every write gets 409 thread-deleted, except seen", async () => {
    const { api } = setup();
    await logIn(api);
    for (const request of [
      api.post("/api/threads/thread-16/messages", {
        turnId: crypto.randomUUID(),
        text: "hello",
      }),
      api.post("/api/threads/thread-16/archive", {}),
      api.patch("/api/threads/thread-16", { title: "New" }),
      api.delete("/api/threads/thread-16"),
      api.post("/api/threads/thread-16/portals", { port: 5173 }),
    ])
      expect(await refusal(request)).toMatchObject({
        status: 409,
        code: "thread-deleted",
      });
    await api.post("/api/threads/thread-16/seen", {});
    // A member cannot leave a deleted thread.
    const bob = setup().api;
    await logIn(bob, "bob");
    expect(
      await refusal(bob.delete("/api/threads/thread-16/members/user-bob")),
    ).toMatchObject({ status: 409, code: "thread-deleted" });
    // Only the creator can undelete.
    expect(
      await refusal(bob.post("/api/threads/thread-16/undelete", {})),
    ).toMatchObject({ status: 403, code: "forbidden" });
  });

  test("a delete hides the thread, and an undelete brings it back with no husk", async () => {
    const { api } = setup();
    await logIn(api);
    await api.delete("/api/threads/thread-3");
    expect(await ids(api)).not.toContain("thread-3");
    expect(await ids(api, "?deleted=true")).toContain("thread-3");
    const gone = (await api.get<{ thread: Listed }>("/api/threads/thread-3"))
      .thread;
    expect(gone.husk).toBeNull();
    await api.post("/api/threads/thread-3/undelete", {});
    // An undelete of a thread that is not deleted changes nothing.
    await api.post("/api/threads/thread-3/undelete", {});
    const back = (await api.get<{ thread: Listed }>("/api/threads/thread-3"))
      .thread;
    expect(back).toMatchObject({ deletedAt: null, husk: null });
    expect(back.notices.map((n) => n.message)).toEqual([
      "alice undeleted the thread. The next message starts a fresh husk from the default branch.",
    ]);
    expect(await ids(api)).toContain("thread-3");
  });

  test("a deleted subthread cannot be undeleted, with the server's messages", async () => {
    const { api } = setup();
    await logIn(api);
    await api.delete("/api/threads/thread-13");
    expect(
      await refusal(api.post("/api/threads/thread-13/undelete", {})),
    ).toMatchObject({
      status: 409,
      code: "thread-deleted",
      message: "A subthread cannot be undeleted.",
    });
    await api.delete("/api/threads/thread-1");
    expect(
      await refusal(api.post("/api/threads/thread-13/undelete", {})),
    ).toMatchObject({
      message: "Undelete the subthread's owner thread first",
    });
  });

  test("each usage row has the thread's title and state", async () => {
    const { api } = setup();
    await logIn(api);
    await api.post("/api/threads/thread-5/archive", {});
    const usage = UsageResponseSchema.parse(await api.get("/api/me/usage"));
    const rows = new Map(
      usage.byThread.map((row) => [row.threadId, [row.title, row.state]]),
    );
    expect(rows.get("thread-1")).toEqual(["Codeword notes", "open"]);
    expect(rows.get("thread-5")).toEqual(["Speed up the tests", "archived"]);
    expect(rows.get("thread-16")).toEqual([
      "Draft the release notes",
      "deleted",
    ]);
    expect(rows.get("thread-17")).toEqual(["Bob's old spike", "left"]);
  });

  test("the usage state comes in the order of API.md: left, else deleted, archived, or open", async () => {
    const { api, fake } = setup();
    await logIn(api);
    // Archived and then deleted: deleted comes before archived.
    await api.post("/api/threads/thread-5/archive", {});
    await api.delete("/api/threads/thread-5");
    // Left and then deleted by its creator: left comes first. Bob uses the
    // same fake.
    const bob = setup({ fake }).api;
    await logIn(bob, "bob");
    await bob.delete("/api/threads/thread-17");
    const usage = UsageResponseSchema.parse(await api.get("/api/me/usage"));
    const state = (id: string) =>
      usage.byThread.find((row) => row.threadId === id)?.state;
    expect(state("thread-5")).toBe("deleted");
    expect(state("thread-17")).toBe("left");
  });
});

describe("fake API model (#220)", () => {
  type Sent = { turn: { model: string | null } };
  const message = (api: Api, body: object) =>
    api.post<Sent>("/api/threads/thread-1/messages", {
      turnId: crypto.randomUUID(),
      text: "hello",
      ...body,
    });

  test("a message without model uses the sender's default, as the server does", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    expect(await api.get("/api/me/default-model")).toEqual({
      defaultModel: null,
      observedDefaultModel: "claude-sonnet-5-5",
    });
    expect((await message(api, {})).turn.model).toBeNull();
    expect(
      await api.put("/api/me/default-model", { defaultModel: "haiku" }),
    ).toEqual({ defaultModel: "haiku" });
    expect((await message(api, {})).turn.model).toBe("haiku");
    expect((await message(api, { model: "opus" })).turn.model).toBe("opus");
    expect((await message(api, { model: null })).turn.model).toBeNull();
  });

  test("refuses a model that is not a choice", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    for (const bad of [
      api.put("/api/me/default-model", { defaultModel: "claude-opus-5-5" }),
      api.put("/api/me/default-model", {}),
      message(api, { model: "gpt" }),
    ]) {
      expect(await bad.catch((cause: unknown) => cause)).toMatchObject({
        status: 400,
        code: "invalid-request",
      });
    }
  });
});

describe("fake API effort (#225)", () => {
  type Sent = { turn: { model: string | null; effort: string | null } };
  const message = (api: Api, body: object) =>
    api.post<Sent>("/api/threads/thread-1/messages", {
      turnId: crypto.randomUUID(),
      text: "hello",
      ...body,
    });

  test("a message without effort uses the sender's default, as the server does", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    expect(await api.get("/api/me/default-effort")).toEqual({
      defaultEffort: null,
    });
    expect((await message(api, {})).turn.effort).toBeNull();
    expect(
      await api.put("/api/me/default-effort", { defaultEffort: "xhigh" }),
    ).toEqual({ defaultEffort: "xhigh" });
    expect((await message(api, {})).turn).toMatchObject({
      model: null,
      effort: "xhigh",
    });
    expect((await message(api, { effort: "low" })).turn.effort).toBe("low");
    expect((await message(api, { effort: null })).turn.effort).toBeNull();
  });

  test("refuses an effort that is not a level", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    for (const bad of [
      api.put("/api/me/default-effort", { defaultEffort: "ultracode" }),
      api.put("/api/me/default-effort", {}),
      message(api, { effort: "bogus" }),
    ]) {
      expect(await bad.catch((cause: unknown) => cause)).toMatchObject({
        status: 400,
        code: "invalid-request",
      });
    }
  });
});

describe("error texts (#625)", () => {
  test("weak-password shows the server message, which says the reason", () => {
    for (const message of [
      "Use at least 12 characters.",
      "Use at most 128 characters.",
      "This password is too common. Choose another one.",
    ]) {
      expect(errorText(new ApiError(400, "weak-password", message))).toBe(
        message,
      );
    }
  });

  test("a refused passkey gets a passkey message, not the password one", () => {
    const refused = new ApiError(
      401,
      "invalid-credentials",
      "The passkey was not accepted.",
    );
    expect(passkeyErrorText(refused)).toBe(
      "The passkey was not accepted. Try again, or use another passkey.",
    );
    expect(errorText(refused)).toBe(
      "The username, password, or code is not correct.",
    );
    expect(passkeyErrorText(new ApiError(403, "forbidden", "x"))).toBe(
      errorText(new ApiError(403, "forbidden", "x")),
    );
  });
});

describe("error texts (#1032)", () => {
  test("project-has-no-repo says that the project has no repo", () => {
    expect(
      errorText(
        new ApiError(409, "project-has-no-repo", "The project has no repo."),
      ),
    ).toBe(
      "This project has no GitHub repository, so this action is not available.",
    );
  });
});

describe("fake API projects with no repo (#1032)", () => {
  test("bob, with no GitHub, makes one; the routes that need a repo refuse it", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    const { project, branchRules } = await api.post<{
      project: Project;
      branchRules: unknown;
    }>("/api/projects", { name: "Scratch" });
    expect(project.name).toBe("Scratch");
    expect(project.repo).toBeNull();
    expect(project.baseBranch).toBeNull();
    expect(project.template).toBeNull();
    expect(branchRules).toBeNull();
    expect(ProjectViewSchema.parse(project)).toEqual(project);
    const code = (call: Promise<unknown>) =>
      call.then(
        () => null,
        (cause: unknown) => (cause as ApiError).code,
      );
    const path = `/api/projects/${project.id}`;
    expect(await code(api.get(`${path}/branch-rules`))).toBe(
      "project-has-no-repo",
    );
    expect(await code(api.post(`${path}/rebuild`, {}))).toBe(
      "project-has-no-repo",
    );
    expect(await code(api.patch(path, { nestedIncus: true }))).toBe(
      "project-has-no-repo",
    );
    expect(await code(api.post("/api/projects", {}))).toBe("invalid-request");
    const { thread } = await api.post<{ thread: Thread }>("/api/threads", {
      projectId: project.id,
    });
    expect(thread.repo).toBeNull();
    expect(thread.title).toBe("New thread on Scratch");
  });
});

describe("fake API passwords (#625)", () => {
  test("refuses a new password like the server: code points after NFC, with the server's messages", async () => {
    const { api } = setup();
    await logIn(api);
    const change = (newPassword: string) =>
      api
        .put("/api/me/password", {
          currentPassword: FAKE_PASSWORD,
          newPassword,
        })
        .then(
          () => null,
          (error: ApiError) => [error.code, error.message],
        );
    expect(await change("😀".repeat(11))).toEqual([
      "weak-password",
      "Use at least 12 characters.",
    ]);
    expect(await change("e\u0301".repeat(11))).toEqual([
      "weak-password",
      "Use at least 12 characters.",
    ]);
    expect(await change("x".repeat(129))).toEqual([
      "weak-password",
      "Use at most 128 characters.",
    ]);
    expect(await change("😀".repeat(128))).toBeNull();
  });
});

describe("fake API thread visibility (#718)", () => {
  type Listed = {
    id: string;
    visibility: string;
    member: boolean;
    yourTurn?: boolean;
    members: { id: string }[];
  };
  const list = async (api: Api, query = "") =>
    (await api.get<{ threads: Listed[] }>(`/api/threads${query}`)).threads;
  const refusal = (request: Promise<unknown>) =>
    request.catch((cause: unknown) => cause);
  async function as(username: string) {
    const { api, fake } = setup();
    await logIn(api, username);
    return { api, fake };
  }

  test("every thread view has visibility and member, and a seeded thread is public", async () => {
    const { api } = await as("alice");
    const threads = await list(api);
    for (const t of threads) expect(t.member).toBe(true);
    const byId = new Map(threads.map((t) => [t.id, t]));
    expect(byId.get("thread-3")?.visibility).toBe("public-read");
    expect(byId.get("thread-1")?.visibility).toBe("private");
  });

  test("public=true lists other users' public threads only, with member false and yourTurn false", async () => {
    const alice = (await as("alice")).api;
    const shown = await list(alice, "?public=true");
    expect(
      shown.map((t) => [t.id, t.visibility, t.member, t.yourTurn]),
    ).toEqual([
      ["thread-18", "public-read", false, false],
      ["thread-19", "public-read-write", false, false],
    ]);
    // Bob's private thread is in neither list of Alice.
    expect((await list(alice)).map((t) => t.id)).not.toContain("thread-11");
    const bob = (await as("bob")).api;
    expect((await list(bob, "?public=true")).map((t) => t.id)).toEqual([
      "thread-3",
    ]);
    expect(
      await refusal(list(alice, "?public=true&deleted=true")),
    ).toMatchObject({ status: 400, code: "invalid-request" });
    expect(await refusal(list(alice, "?public=yes"))).toMatchObject({
      status: 400,
      code: "invalid-request",
    });
  });

  test("a user who is not a member reads a public-read thread, and each write gets 403", async () => {
    const { api } = await as("alice");
    const { thread } = await api.get<{ thread: Listed }>(
      "/api/threads/thread-18",
    );
    expect(thread.member).toBe(false);
    await api.get("/api/threads/thread-18/turns");
    await api.get("/api/threads/thread-18/events");
    await api.get("/api/threads/thread-18/portals");
    // Seen is a read, and changes nothing.
    await api.post("/api/threads/thread-18/seen", {});
    for (const request of [
      api.post("/api/threads/thread-18/messages", {
        turnId: crypto.randomUUID(),
        text: "hello",
      }),
      api.post("/api/threads/thread-18/archive", {}),
      api.post("/api/threads/thread-18/portals", { port: 5173 }),
      api.get("/api/threads/thread-18/terminal?cols=80&rows=24"),
    ])
      expect(await refusal(request)).toMatchObject({
        status: 403,
        code: "forbidden",
      });
    // Creator-only routes get 403 too.
    for (const request of [
      api.patch("/api/threads/thread-18", { title: "Mine" }),
      api.patch("/api/threads/thread-18/visibility", { visibility: "private" }),
    ])
      expect(await refusal(request)).toMatchObject({
        status: 403,
        code: "forbidden",
      });
    // A private thread of another user stays 404, also for its stream.
    expect(await refusal(api.get("/api/threads/thread-11"))).toMatchObject({
      status: 404,
    });
    expect(
      await refusal(api.get("/api/threads/thread-11/stream")),
    ).toMatchObject({ status: 404 });
  });

  test("a send to a public-read-write thread makes the sender a member", async () => {
    const { api } = await as("alice");
    await api.post("/api/threads/thread-19/messages", {
      turnId: crypto.randomUUID(),
      text: "An idea",
    });
    const { thread } = await api.get<{ thread: Listed }>(
      "/api/threads/thread-19",
    );
    expect(thread.member).toBe(true);
    expect(thread.members.map((m) => m.id)).toContain("user-alice");
    expect((await list(api)).map((t) => t.id)).toContain("thread-19");
    expect((await list(api, "?public=true")).map((t) => t.id)).toEqual([
      "thread-18",
    ]);
  });

  test("the creator changes the visibility with reauth, and a subthread gets 409", async () => {
    const { api, fake } = await as("alice");
    const reply = await api.patch<{ thread: Listed }>(
      "/api/threads/thread-1/visibility",
      { visibility: "public-read-write" },
    );
    expect(reply.thread.visibility).toBe("public-read-write");
    // Its subthread takes the owner's level.
    const sub = await api.get<{ thread: Listed }>("/api/threads/thread-13");
    expect(sub.thread.visibility).toBe("public-read-write");
    expect(
      await refusal(
        api.patch("/api/threads/thread-13/visibility", {
          visibility: "private",
        }),
      ),
    ).toMatchObject({ status: 409, code: "conflict" });
    expect(
      await refusal(
        api.patch("/api/threads/thread-1/visibility", { visibility: "open" }),
      ),
    ).toMatchObject({ status: 400, code: "invalid-request" });
    fake.expireRecentAuth();
    expect(
      await refusal(
        api.patch("/api/threads/thread-1/visibility", {
          visibility: "private",
        }),
      ),
    ).toMatchObject({ status: 403, code: "reauth-required" });
  });

  test("the admin default applies to new threads only", async () => {
    const { api } = await as("alice");
    expect(
      await api.get<{ defaultVisibility: string }>(
        "/api/admin/thread-visibility",
      ),
    ).toEqual({ defaultVisibility: "private" });
    await api.put("/api/admin/thread-visibility", {
      defaultVisibility: "public-read",
    });
    const { thread } = await api.post<{ thread: Listed }>("/api/threads", {
      projectId: "proj-1",
    });
    expect(thread.visibility).toBe("public-read");
    const old = await api.get<{ thread: Listed }>("/api/threads/thread-1");
    expect(old.thread.visibility).toBe("private");
    expect(
      await refusal(
        api.put("/api/admin/thread-visibility", { defaultVisibility: "open" }),
      ),
    ).toMatchObject({ status: 400, code: "invalid-request" });
    const bob = (await as("bob")).api;
    expect(
      await refusal(bob.get("/api/admin/thread-visibility")),
    ).toMatchObject({ status: 403, code: "forbidden" });
  });
});

describe("fake API thread pins (#784)", () => {
  type Listed = {
    id: string;
    member: boolean;
    pinned?: boolean;
    pinnedAt?: string | null;
  };
  const list = async (api: Api, query = "") =>
    (await api.get<{ threads: Listed[] }>(`/api/threads${query}`)).threads;
  const refusal = (request: Promise<unknown>) =>
    request.catch((cause: unknown) => cause);

  test("a pin is per user, and adds a pinned public thread to the list", async () => {
    const { api } = setup();
    await logIn(api, "alice");
    expect((await list(api)).every((t) => t.pinned === false)).toBe(true);
    await api.put("/api/threads/thread-1/pin");
    await api.put("/api/threads/thread-18/pin");
    const listed = new Map((await list(api)).map((t) => [t.id, t]));
    expect(listed.get("thread-1")?.pinned).toBe(true);
    expect(listed.get("thread-1")?.pinnedAt).toEqual(expect.any(String));
    expect(listed.get("thread-18")).toMatchObject({
      member: false,
      pinned: true,
    });
    // Bob's private thread cannot be pinned.
    expect(await refusal(api.put("/api/threads/thread-11/pin"))).toMatchObject({
      status: 404,
    });
    await api.delete("/api/threads/thread-18/pin");
    expect((await list(api)).map((t) => t.id)).not.toContain("thread-18");
  });
});

describe("fake API harness switch (#1092)", () => {
  type Reply = {
    thread: { harness: string; notices: { kind: string | null }[] };
    estimate: { inputTokens: number | null; billedToUserId: string };
    changed: boolean;
  };
  const path = "/api/threads/thread-1/harness";

  test("a dry run changes nothing, and a switch changes the harness and posts a notice", async () => {
    const { api } = setup();
    await logIn(api, "alice");
    const dry = await api.patch<Reply>(path, {
      harness: "opencode",
      dryRun: true,
    });
    expect(dry.changed).toBe(false);
    expect(dry.thread.harness).toBe("claude-code");
    expect(dry.estimate.billedToUserId).toBe("user-alice");
    expect(dry.estimate.inputTokens).toBeGreaterThan(0);
    const done = await api.patch<Reply>(path, { harness: "opencode" });
    expect(done.changed).toBe(true);
    expect(done.thread.harness).toBe("opencode");
    expect(done.thread.notices.at(-1)?.kind).toBe("harness-changed");
  });

  test("a user with a subscription gets 409 harness-needs-api-key", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    const { threads } = await api.get<{
      threads: { id: string; activeTurnId: string | null }[];
    }>("/api/threads");
    const idle = threads.find((t) => t.activeTurnId === null);
    if (!idle) throw new Error("no idle thread");
    expect(
      await api
        .patch(`/api/threads/${idle.id}/harness`, {
          harness: "opencode",
          dryRun: true,
        })
        .catch((cause: unknown) => cause),
    ).toMatchObject({ status: 409, code: "harness-needs-api-key" });
  });
});
