import {
  FakeAgentRunner,
  type FakeAgentRunnerOptions,
  FakeHostAgent,
  type FakeHostAgentOptions,
  type Frame,
  type Transport,
} from "@holographic-donkey/protocol";
import { generate } from "otplib";
import { type App, type AppDeps, createApp } from "../app.ts";
import { hashPassword } from "../auth/passwords.ts";
import {
  type AgentLimits,
  type Config,
  DEFAULT_AGENT_LIMITS,
  DEFAULT_LIFECYCLE,
  type LifecycleSettings,
} from "../config.ts";
import { randomToken, SecretBox, sha256 } from "../crypto.ts";
import { createTestDb, type Db, prepareTestDb } from "../db.ts";
import type { SocketHooks } from "../events.ts";
import {
  ACTIONS_READ_PERMISSIONS,
  ACTIONS_WRITE_PERMISSIONS,
  type BranchProtection,
  type CommitStatus,
  type GithubApp,
  GithubError,
  type GithubRead,
  type ReachableRepo,
  type RepoAccess,
  STATUS_PERMISSIONS,
  type UserTokens,
} from "../github.ts";
import { SESSION_COOKIE } from "../http.ts";
import { MemoryKv } from "../kv.ts";
import { createLogger } from "../log.ts";

// Here, and not in a test or a hook, so that no test timeout counts the
// one start of PGlite.
await prepareTestDb();

export const WEB_ORIGIN = "https://hd.example.lan";
export const PASSWORD = "correct horse battery staple 42";

/** The base branch head of a repo that FakeGithub has no head for. */
export const DEFAULT_HEAD = "a".repeat(40);

/** A GitHub App in memory. Tokens look like GitHub's, so the log test can look for them. */
export class FakeGithub implements GithubApp {
  /** `now` is the clock that token expiry times count from. */
  constructor(private readonly now: () => number = Date.now) {}

  readonly botLogin = "hd-test[bot]";
  readonly installUrl = "https://github.test/apps/hd-test/installations/new";
  /** Repos each GitHub login can reach. */
  readonly reach = new Map<string, ReachableRepo[]>();
  /** Every installation token minted. */
  readonly minted: {
    installationId: number;
    repo: string;
    permission: string;
  }[] = [];
  private readonly tokens = new Map<string, string>();
  /** Every token revoked, with the identity it was revoked as. */
  readonly revoked: { token: string; identity: string }[] = [];
  /** Token kinds GitHub refuses to mint, as for a permission the app lacks. */
  readonly refuse = new Set<RepoAccess>();
  /**
   * When set, each mint of a token kind in `holdKinds` waits for it.
   * `holding` counts the waits.
   */
  hold?: Promise<void>;
  holdKinds = new Set<RepoAccess>(["gh"]);
  holding = 0;

  private async gh(permission: RepoAccess) {
    if (!this.holdKinds.has(permission) || !this.hold) return;
    this.holding++;
    await this.hold;
  }

  /**
   * The answers of `repoRead`, by repo and path, such as
   * `o/r /pulls/7` (#776). Any other read is a 404. The event poller's
   * tests use a fake GitHub server.
   */
  readonly reads = new Map<string, GithubRead>();
  /** Every `repoRead` path, with its repo. */
  readonly readCalls: string[] = [];

  async repoRead(
    _installationId: number,
    repo: string,
    path: string,
  ): Promise<GithubRead> {
    const key = `${repo} ${path}`;
    this.readCalls.push(key);
    return (
      this.reads.get(key) ?? {
        status: 404,
        headers: new Headers(),
        body: { message: "Not Found" },
      }
    );
  }

  /**
   * Every commit status set (#776), with the token that set it and its
   * permissions. The token is revoked in `revoked`.
   */
  readonly statuses: {
    installationId: number;
    repo: string;
    sha: string;
    status: CommitStatus;
    token: string;
    permissions: Record<string, string>;
  }[] = [];
  /** When set, the status mint fails with this status: 403 or 422 as for an app with no Commit statuses permission. */
  refuseStatus?: number;

  async setCommitStatus(
    installationId: number,
    repo: string,
    sha: string,
    status: CommitStatus,
  ) {
    if (this.refuseStatus) {
      throw new GithubError(
        `GitHub refused the status token: ${this.refuseStatus}`,
        this.refuseStatus,
        "mint",
      );
    }
    const token = `ghs_${crypto.randomUUID().replaceAll("-", "")}`;
    this.statuses.push({
      installationId,
      repo,
      sha,
      status,
      token,
      permissions: { ...STATUS_PERMISSIONS },
    });
    await this.revokeToken(token, "bot");
    return { revoked: true };
  }

  /**
   * The workflow runs of `workflowRun` (#940), by repo and run ID, such as
   * `o/r 42`. Any other run is a 404, as GitHub answers for a run of
   * another repo.
   */
  readonly runs = new Map<string, GithubRead>();
  /**
   * Every Actions call (#940): the method, the GitHub path, the token, and
   * its permissions. The token is revoked in `revoked`.
   */
  readonly actionsCalls: {
    method: "GET" | "POST";
    path: string;
    token: string;
    permissions: Record<string, string>;
  }[] = [];
  /**
   * The answers of `workflowRuns` (#1162), by repo and workflow ID, such as
   * `o/r 7`. Any other workflow has no runs: a 200 with an empty list.
   */
  readonly workflowRunLists = new Map<string, GithubRead>();
  /** GitHub's answer to each rerun. Default 201. */
  rerunStatus = 201;
  /** When set, the mint of an Actions token fails with this status, as for an app with no Actions permission. */
  refuseActions?: number;
  /** When set, each rerun waits for it, after its token mint. */
  holdRerun?: Promise<void>;
  /** When set, each rerun throws it after its token mint, as when GitHub gives no answer to the POST. */
  throwRerun?: Error;

  private actionsToken(
    method: "GET" | "POST",
    repo: string,
    path: string,
    permissions: Record<string, string>,
  ): string {
    if (this.refuseActions) {
      throw new GithubError(
        `GitHub POST /access_tokens returned ${this.refuseActions}`,
        this.refuseActions,
        "mint",
      );
    }
    const token = `ghs_${crypto.randomUUID().replaceAll("-", "")}`;
    this.actionsCalls.push({
      method,
      path: `/repos/${repo}${path}`,
      token,
      permissions,
    });
    return token;
  }

  async workflowRun(_installationId: number, repo: string, runId: number) {
    const token = this.actionsToken("GET", repo, `/actions/runs/${runId}`, {
      ...ACTIONS_READ_PERMISSIONS,
    });
    await this.revokeToken(token, "bot");
    return (
      this.runs.get(`${repo} ${runId}`) ?? {
        status: 404,
        headers: new Headers(),
        body: { message: "Not Found" },
      }
    );
  }

  async workflowRuns(
    _installationId: number,
    repo: string,
    workflowId: number,
    filter: { branch: string; event: string },
  ) {
    const query = new URLSearchParams(filter);
    const token = this.actionsToken(
      "GET",
      repo,
      `/actions/workflows/${workflowId}/runs?${query}`,
      { ...ACTIONS_READ_PERMISSIONS },
    );
    await this.revokeToken(token, "bot");
    return (
      this.workflowRunLists.get(`${repo} ${workflowId}`) ?? {
        status: 200,
        headers: new Headers(),
        body: { total_count: 0, workflow_runs: [] },
      }
    );
  }

  async rerunFailedJobs(_installationId: number, repo: string, runId: number) {
    const token = this.actionsToken(
      "POST",
      repo,
      `/actions/runs/${runId}/rerun-failed-jobs`,
      { ...ACTIONS_WRITE_PERMISSIONS },
    );
    await this.holdRerun;
    await this.revokeToken(token, "bot");
    if (this.throwRerun) throw this.throwRerun;
    return { status: this.rerunStatus, revoked: true };
  }

  authorizeUrl(state: string): string {
    return `https://github.test/login/oauth/authorize?client_id=x&state=${state}`;
  }

  /** The code is `<login>-<anything without a hyphen>`. */
  async exchangeCode(code: string): Promise<UserTokens> {
    const login = code.slice(0, code.lastIndexOf("-"));
    const accessToken = `ghu_${crypto.randomUUID().replaceAll("-", "")}`;
    this.tokens.set(accessToken, login);
    return {
      accessToken,
      accessExpiresAt: null,
      refreshToken: null,
      refreshExpiresAt: null,
    };
  }

  async refresh(): Promise<UserTokens> {
    throw new Error("not used");
  }

  async user(accessToken: string) {
    const login = this.tokens.get(accessToken);
    if (!login) throw new Error("bad token");
    return { id: login.length * 1000 + 7, login };
  }

  async repos(accessToken: string) {
    return this.reach.get(this.tokens.get(accessToken) ?? "") ?? [];
  }

  /** Every scoped user token made, with the user token it came from. */
  readonly scoped: {
    from: string;
    token: string;
    repo: string;
    permission: string;
  }[] = [];

  async scopeUserToken(
    accessToken: string,
    repo: string,
    permission: RepoAccess,
  ) {
    if (!this.tokens.has(accessToken)) throw new Error("bad token");
    await this.gh(permission);
    if (this.refuse.has(permission)) {
      throw new GithubError("GitHub POST /token/scoped returned 422", 422);
    }
    const token = `ghu_${crypto.randomUUID().replaceAll("-", "")}`;
    this.scoped.push({ from: accessToken, token, repo, permission });
    return { token, expiresAt: new Date(this.now() + 3_600_000) };
  }

  /** Each repo's base branch head. Default: `DEFAULT_HEAD`. */
  readonly heads = new Map<string, string>();
  /** Every branchHead call, with the ETag it sent. */
  readonly headCalls: { repo: string; branch: string; etag?: string }[] = [];

  async branchHead(
    _installationId: number,
    repo: string,
    branch: string,
    etag?: string,
  ) {
    this.headCalls.push({ repo, branch, etag });
    const commit = this.heads.get(repo) ?? DEFAULT_HEAD;
    const current = `"${commit}"`;
    return etag === current
      ? ("not-modified" as const)
      : { commit, etag: current };
  }

  /**
   * Each repo's base branch ruleset rules. Default: ruleset 1 blocks
   * force-push and deletion. An Error value makes the read fail, as for a 403.
   */
  readonly rules = new Map<string, BranchProtection["rules"] | Error>();
  /** Each repo's classic protection. Default: none. Error: not read. */
  readonly classic = new Map<string, BranchProtection["classic"]>();
  /** Whether each ruleset ID has a bypass actor. Default: no. Error: not read. */
  readonly bypass = new Map<number, boolean | Error>();

  async branchProtection(
    _installationId: number,
    repo: string,
    _branch: string,
  ): Promise<BranchProtection> {
    const rules = this.rules.get(repo) ?? [
      { type: "deletion", rulesetId: 1 },
      { type: "non_fast_forward", rulesetId: 1 },
    ];
    if (rules instanceof Error) throw rules;
    const ids = new Set(rules.map((rule) => rule.rulesetId));
    return {
      rules,
      classic: this.classic.get(repo) ?? null,
      bypass: new Map([...ids].map((id) => [id, this.bypass.get(id) ?? false])),
    };
  }

  async revokeToken(token: string, identity: "bot" | "creator") {
    this.revoked.push({ token, identity });
  }

  async installationToken(
    installationId: number,
    repo: string,
    permission: RepoAccess,
  ) {
    await this.gh(permission);
    if (this.refuse.has(permission)) {
      throw new GithubError("GitHub POST /access_tokens returned 422", 422);
    }
    this.minted.push({ installationId, repo, permission });
    return {
      token: `ghs_${crypto.randomUUID().replaceAll("-", "")}`,
      expiresAt: new Date(this.now() + 3_600_000),
    };
  }
}

/** A stub of Anthropic's Messages API for the model proxy. */
export class FakeAnthropic {
  /** Each call's credential header and body, as the proxy forwarded them. */
  readonly calls: {
    apiKey: string | null;
    authorization: string | null;
    body: string;
  }[] = [];
  /** The next answers: `ok` streams one message with usage; `reject` is a 401. */
  answer: "ok" | "reject" = "ok";

  readonly fetch = (async (
    _url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const headers = new Headers(init?.headers);
    this.calls.push({
      apiKey: headers.get("x-api-key"),
      authorization: headers.get("authorization"),
      body: await new Response(init?.body).text(),
    });
    if (this.answer === "reject") {
      return Response.json(
        {
          type: "error",
          error: { type: "authentication_error", message: "invalid x-api-key" },
        },
        { status: 401 },
      );
    }
    const events = [
      {
        type: "message_start",
        message: {
          model: "claude-test",
          usage: {
            input_tokens: 7,
            output_tokens: 1,
            cache_creation_input_tokens: 3,
            cache_read_input_tokens: 2,
          },
        },
      },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 11 },
      },
      { type: "message_stop" },
    ];
    const body = events
      .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
      .join("");
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
}

export interface Harness {
  app: App;
  /** The app's socket hooks. A test sets `afterCheck` to make the gap of #753. */
  socketHooks: SocketHooks;
  db: Db;
  /** The server's secret box, for a test that writes a sealed row. */
  box: SecretBox;
  clock: { t: number };
  /** Every log line the server wrote. */
  lines: string[];
  /** Every key and value the server wrote to Redis. */
  kvWrites: string[];
  github: FakeGithub;
  anthropic: FakeAnthropic;
  base: string;
  huskBase: string;
  /** The portal listener's port. Send the portal name in `Host`. */
  portalPort: number;
  internalBase: string;
  advance(ms: number): void;
  /**
   * Restarts the server, as a new hd-server process does: the app and its
   * listeners stop, and a new app starts with the same database, Redis, key,
   * and clock. The new server has new ports and new GitHub and Anthropic
   * fakes. Do not use this harness after it; close the one it returns.
   */
  restart(): Promise<Harness>;
  /**
   * Waits for the pending requests of each `Client` (at most 1 s), then stops
   * the server and closes the database. After close, a request of a `Client`
   * never settles, and a request that the stop cuts never settles. A test that
   * timed out can still send requests after its afterEach closes the harness.
   * Without this, such a request fails with ECONNREFUSED as an unhandled error
   * between tests (#802).
   */
  close(): Promise<void>;
  /** Sends one request of a `Client` through the close rules above. */
  send<T>(request: () => Promise<T>): Promise<T>;
}

/** A promise that never settles, for a request after close. */
const never = <T>() => new Promise<T>(() => {});

/** What a restarted server keeps from the server before it. */
interface Kept {
  db: Db;
  kv: MemoryKv;
  box: SecretBox;
  clock: { t: number };
}

export async function startServer(
  options: {
    jobTimeoutMs?: number;
    turnStartTimeoutMs?: number;
    runnerAcceptsTimeoutMs?: number;
    worktreeExecWaitMs?: number;
    hostAwayTimerMs?: number;
    webDistDir?: string;
    autoUpdateStatusFile?: string;
    releaseFile?: string;
    lifecycle?: Partial<LifecycleSettings>;
    agentLimits?: Partial<AgentLimits>;
    portalDomain?: string;
    mcpTools?: AppDeps["mcpTools"];
    /** The integrations that the server serves (#495). Default: none. */
    integrations?: Config["integrations"];
    /** The Discord gateway's fakes (#1047). Default: a socket that refuses, so no test reaches Discord. */
    discordGateway?: AppDeps["discordGateway"];
    /** How long a portal page load waits for a husk start (#1122). Default 500 ms. */
    portalStartWaitMs?: number;
  } = {},
  kept?: Kept,
): Promise<Harness> {
  const clock = kept?.clock ?? { t: Date.parse("2026-12-10T12:00:00Z") };
  const now = () => new Date(clock.t);
  const lines: string[] = [];
  const db = kept?.db ?? (await createTestDb());
  const kv = kept?.kv ?? new MemoryKv();
  kv.now = () => clock.t;
  const kvWrites: string[] = [];
  const set = kv.set.bind(kv);
  const hset = kv.hset.bind(kv);
  kv.set = (key, value, ttl) => {
    kvWrites.push(key, value);
    return set(key, value, ttl);
  };
  kv.hset = (key, field, value) => {
    kvWrites.push(key, field, value);
    return hset(key, field, value);
  };
  const config: Config = {
    webOrigin: WEB_ORIGIN,
    portalDomain: options.portalDomain ?? "husks.example-portals.lan",
    webListen: { hostname: "127.0.0.1", port: 0 },
    huskListen: { hostname: "127.0.0.1", port: 0 },
    portalListen: { hostname: "127.0.0.1", port: 0 },
    internalListen: { hostname: "127.0.0.1", port: 0 },
    trustProxy: false,
    huskTemplate: "husk-template",
    lifecycle: { ...DEFAULT_LIFECYCLE, ...options.lifecycle },
    agentLimits: { ...DEFAULT_AGENT_LIMITS, ...options.agentLimits },
    basePollIntervalMs: 300_000,
    githubEventPollMs: 30_000,
    buildTimeoutMs: 3_600_000,
    webDistDir: options.webDistDir,
    autoUpdateStatusFile: options.autoUpdateStatusFile,
    releaseFile: options.releaseFile,
    integrations: options.integrations,
  };
  const github = new FakeGithub(() => clock.t);
  const anthropic = new FakeAnthropic();
  const box =
    kept?.box ??
    (await SecretBox.fromKey(crypto.getRandomValues(new Uint8Array(32))));
  const socketHooks: SocketHooks = {};
  const app = createApp({
    socketHooks,
    config,
    db,
    kv,
    log: createLogger((line) => lines.push(line)),
    box,
    github,
    now,
    heartbeatIntervalMs: 3_600_000,
    jobTimeoutMs: options.jobTimeoutMs,
    turnStartTimeoutMs: options.turnStartTimeoutMs,
    runnerAcceptsTimeoutMs: options.runnerAcceptsTimeoutMs,
    worktreeExecWaitMs: options.worktreeExecWaitMs,
    hostAwayTimerMs: options.hostAwayTimerMs,
    mcpTools: options.mcpTools,
    portalStartWaitMs: options.portalStartWaitMs,
    anthropic: { upstream: "https://anthropic.test", fetch: anthropic.fetch },
    discordGateway: options.discordGateway ?? {
      connect: () => {
        throw new Error("No test reaches the real Discord gateway.");
      },
    },
  });
  const web = Bun.serve({ hostname: "127.0.0.1", port: 0, ...app.web });
  const husk = Bun.serve({ hostname: "127.0.0.1", port: 0, ...app.husk });
  const internal = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    ...app.internal,
  });
  await new Promise<void>((resolve) =>
    app.portal.listen(0, "127.0.0.1", resolve),
  );
  const portalAddress = app.portal.address();
  let closed = false;
  const pending = new Set<Promise<unknown>>();
  const stop = () => {
    app.close();
    web.stop(true);
    husk.stop(true);
    internal.stop(true);
  };
  return {
    app,
    socketHooks,
    db,
    box,
    clock,
    lines,
    kvWrites,
    github,
    anthropic,
    base: `http://127.0.0.1:${web.port}`,
    huskBase: `http://127.0.0.1:${husk.port}`,
    portalPort:
      typeof portalAddress === "object" && portalAddress
        ? portalAddress.port
        : 0,
    internalBase: `http://127.0.0.1:${internal.port}`,
    advance: (ms) => {
      clock.t += ms;
    },
    async restart() {
      stop();
      return startServer(options, { db, kv, box, clock });
    },
    async close() {
      closed = true;
      await Promise.race([Promise.allSettled(pending), Bun.sleep(1000)]);
      stop();
      await db.close();
    },
    send<T>(request: () => Promise<T>): Promise<T> {
      if (closed) return never<T>();
      const sent = request();
      pending.add(sent);
      return sent.then(
        (value) => {
          pending.delete(sent);
          return value;
        },
        (error: unknown) => {
          pending.delete(sent);
          if (closed) return never<T>();
          throw error;
        },
      );
    },
  };
}

export interface Reply {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: test responses are read loosely
  body: any;
  headers: Headers;
}

/** A browser: keeps cookies and the CSRF token, and sends the web UI's Origin. */
export class Client {
  readonly cookies = new Map<string, string>();
  csrf?: string;
  /** Every Set-Cookie header received. */
  readonly setCookies: string[] = [];

  constructor(private readonly h: Harness) {}

  async req(
    method: string,
    path: string,
    payload?: unknown,
    options: {
      origin?: string | null;
      csrf?: string | null;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Reply> {
    return this.h.send(() => this.send(method, path, payload, options));
  }

  private async send(
    method: string,
    path: string,
    payload: unknown,
    options: {
      origin?: string | null;
      csrf?: string | null;
      headers?: Record<string, string>;
    },
  ): Promise<Reply> {
    const headers: Record<string, string> = { ...options.headers };
    const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (cookie) headers.cookie = cookie;
    if (method !== "GET") {
      const origin = options.origin === undefined ? WEB_ORIGIN : options.origin;
      if (origin !== null) headers.origin = origin;
      const csrf = options.csrf === undefined ? this.csrf : options.csrf;
      if (csrf) headers["x-csrf-token"] = csrf;
    }
    if (payload !== undefined) headers["content-type"] ??= "application/json";
    const response = await fetch(`${this.h.base}${path}`, {
      method,
      headers,
      body: payload === undefined ? undefined : JSON.stringify(payload),
      redirect: "manual",
    });
    for (const set of response.headers.getSetCookie()) {
      this.setCookies.push(set);
      const [pair] = set.split(";");
      const at = (pair as string).indexOf("=");
      const name = (pair as string).slice(0, at);
      const value = (pair as string).slice(at + 1);
      if (/Max-Age=0/.test(set)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await response.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {}
    const reply: Reply = {
      status: response.status,
      body,
      headers: response.headers,
    };
    if (reply.body?.csrfToken && typeof reply.body.csrfToken === "string") {
      this.csrf = reply.body.csrfToken;
    }
    return reply;
  }

  get session(): string | undefined {
    return this.cookies.get("__Host-hd_session");
  }
}

/**
 * The hash of `PASSWORD`, made once for the whole test run with the real
 * Argon2id cost, and shared by every test user.
 */
let passwordHash: Promise<string> | undefined;
const testPasswordHash = () => {
  passwordHash ??= hashPassword(PASSWORD);
  return passwordHash;
};

export async function createUser(
  h: Harness,
  username: string,
  options: { admin?: boolean } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  await h.db.query(
    "INSERT INTO users (id, username, display_name, password_hash, is_admin) VALUES ($1, $2, $3, $4, $5)",
    [
      id,
      username,
      username.toUpperCase(),
      await testPasswordHash(),
      options.admin ?? false,
    ],
  );
  return id;
}

/** The TOTP code at the harness clock's time. */
export function totp(h: Harness, secret: string): Promise<string> {
  return generate({ secret, epoch: Math.floor(h.clock.t / 1000) });
}

export interface ActiveUser {
  id: string;
  client: Client;
  totpSecret: string;
  recoveryCodes: string[];
}

/**
 * Makes a user with an active session and TOTP enrolled, without a login.
 * It makes the session with `Sessions.create()`, so no Argon2id check runs.
 * A test that needs a real login makes its own `Client` and logs in.
 */
export async function activeUser(
  h: Harness,
  username: string,
  options: { admin?: boolean } = {},
): Promise<ActiveUser> {
  // This copies the steps of `afterAdd()` in routes/me.ts (new recovery
  // codes, then an active session with the reauth mark). If `afterAdd()`
  // gets a new step, change this function too.
  const id = await createUser(h, username, options);
  const { sessions, secondFactors } = h.app.services;
  const { token, session } = await sessions.create(
    id,
    "active",
    { userAgent: "hd-test", ip: "127.0.0.1" },
    true,
  );
  const client = new Client(h);
  client.cookies.set(SESSION_COOKIE, token);
  client.csrf = session.csrfToken;
  const { secret } = await secondFactors.startTotp(id, username, session.id);
  if (!(await secondFactors.confirmTotp(id, session.id, await totp(h, secret))))
    throw new Error("TOTP enrollment failed");
  return {
    id,
    client,
    totpSecret: secret,
    recoveryCodes: await secondFactors.newRecoveryCodes(id),
  };
}

/** Moves the clock to the next TOTP step and reauthenticates with a code. */
export async function reauth(
  h: Harness,
  user: Pick<ActiveUser, "client" | "totpSecret">,
): Promise<void> {
  h.advance(30_000);
  const reply = await user.client.req("POST", "/api/auth/reauth", {
    totpCode: await totp(h, user.totpSecret),
  });
  if (reply.status !== 200) throw new Error(JSON.stringify(reply.body));
}

/** Registers a host and returns its token, as `hd host add` does. */
export async function addHost(h: Harness, hostId: string): Promise<string> {
  const token = `hdh_${randomToken(32)}`;
  await h.db.query("INSERT INTO hosts (id, token_hash) VALUES ($1, $2)", [
    hostId,
    sha256(token),
  ]);
  return token;
}

/** A real WebSocket to the husk listener, as a protocol Transport. */
export async function hostSocket(
  h: Harness,
  token: string,
): Promise<Transport> {
  const ws = new WebSocket(
    `${h.huskBase.replace("http", "ws")}/hosts/connect`,
    {
      headers: { authorization: `Bearer ${token}` },
    } as never,
  );
  ws.binaryType = "arraybuffer";
  const transport: Transport & { closed: boolean } = {
    closed: false,
    send(frame: Frame) {
      if (!this.closed) ws.send(frame);
    },
    close() {
      ws.close();
    },
  };
  ws.onmessage = (event) => {
    const data = event.data;
    transport.onFrame?.(
      typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer),
    );
  };
  ws.onclose = () => {
    if (transport.closed) return;
    transport.closed = true;
    transport.onClose?.();
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("host socket failed"));
  });
  return transport;
}

/**
 * A FakeHostAgent connected over a real WebSocket, serving each husk's
 * `agent-events` channels with one FakeAgentRunner per husk.
 */
export async function connectHost(
  h: Harness,
  hostId: string,
  options: {
    runner?: FakeAgentRunnerOptions;
    host?: Partial<FakeHostAgentOptions>;
  } = {},
) {
  const token = await addHost(h, hostId);
  const runners = new Map<string, FakeAgentRunner>();
  const runnerFor = (huskId: string) => {
    let runner = runners.get(huskId);
    if (!runner) {
      runner = new FakeAgentRunner(options.runner);
      runners.set(huskId, runner);
    }
    return runner;
  };
  const agent = new FakeHostAgent({
    hostId,
    onStream: (open, channel) => {
      if (open.kind === "agent-events") runnerFor(open.huskId).attach(channel);
      else channel.close("not supported");
    },
    ...options.host,
  });
  const connect = async () => agent.connect(await hostSocket(h, token));
  const reply = await connect();
  return { agent, token, runners, runnerFor, reply, connect };
}

/**
 * Gives a project a ready template on a host, as a finished build would, so
 * a spawn does not wait for a build.
 */
export async function readyTemplate(
  h: Harness,
  projectId: string,
  hostId: string,
  name = `tpl-${projectId}`,
): Promise<string> {
  const id = crypto.randomUUID();
  await h.db.query(
    `INSERT INTO templates (id, project_id, host_id, base_commit, name, build_job_id, state, built_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'ready', $7)`,
    [
      id,
      projectId,
      hostId,
      DEFAULT_HEAD,
      name,
      `build:${id}`,
      new Date(h.clock.t),
    ],
  );
  return id;
}

/**
 * Waits for `check` to be true, polling the event loop. When the deadline
 * passes, it yields once more and checks again before it throws, so that a
 * stall of the process does not fail a wait whose event is in a socket
 * buffer (#912).
 *
 * The default is 10 s, half of the 20 s test timeout. With 3 s, a wait for
 * 4 real turns took up to 2.8 s in a parallel `bun run test`, and it timed
 * out under more load (#964). No test waits for `until` to throw, so the
 * longer default makes only a failing wait slower.
 */
export async function until(
  check: () => boolean | Promise<boolean>,
  ms = 10_000,
) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) {
      await Bun.sleep(5);
      if (await check()) return;
      throw new Error(`timed out after ${ms} ms`);
    }
    await Bun.sleep(5);
  }
}

/**
 * Waits until the fake runner of `huskId` runs `turnId`. The server sets a
 * turn to `running` before `turn.start` reaches the runner, and the runner
 * ignores a `turn.stop` for a turn that it does not have (#894, #895). Use
 * this before a step that needs the runner to have the turn, such as a cancel.
 */
export function untilRunnerHas(
  host: { runners: Map<string, FakeAgentRunner> },
  huskId: string,
  turnId: string,
  ms?: number,
) {
  return until(
    () => host.runners.get(huskId)?.running.has(turnId) === true,
    ms,
  );
}
