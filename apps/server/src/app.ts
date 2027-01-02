import type http from "node:http";
import { join, normalize, sep } from "node:path";
import { createModelProxy } from "@holographic-donkey/model-proxy";
import {
  type Frame,
  HOST_RELEASE_ENDPOINT,
  HostAutoUpdateReportSchema,
  TRANSCRIPT_ENDPOINT,
  type Transport,
} from "@holographic-donkey/protocol";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { HuskCallRates, PeerCallRates } from "./agent-limits.ts";
import { AuditLog } from "./audit.ts";
import { McpTokens } from "./auth/mcp-tokens.ts";
import { RateLimitedError, RateLimiter } from "./auth/rate-limit.ts";
import { Challenges, SecondFactors } from "./auth/second-factor.ts";
import { Sessions } from "./auth/sessions.ts";
import type { Config } from "./config.ts";
import { type SecretBox, safeEqual, sha256 } from "./crypto.ts";
import { type Db, one } from "./db.ts";
import { Discord } from "./discord.ts";
import { DiscordSubscriptions } from "./discord-events.ts";
import {
  DiscordGateway,
  type GatewayConnect,
  type GatewayTimers,
} from "./discord-gateway.ts";
import { DiscordLinks } from "./discord-link.ts";
import { DiscordRouter } from "./discord-router.ts";
import {
  type SocketHooks,
  type StreamMessage,
  type Subscriber,
  ThreadEvents,
} from "./events.ts";
import type { GithubApp } from "./github.ts";
import { GithubEventStore, GithubPoller } from "./github-events.ts";
import { GithubSubscriptions } from "./github-subscriptions.ts";
import { serveTranscript } from "./harness-switch.ts";
import {
  HOST_AUTO_UPDATE_ENDPOINT,
  HOST_AUTO_UPDATE_MAX_BODY_BYTES,
  HostAutoUpdates,
  limitedText,
} from "./host-auto-update.ts";
import { HostReleases, noticeUpdate } from "./host-release.ts";
import {
  type Auth,
  CSRF_COOKIE,
  type Ctx,
  HttpError,
  parseCookies,
  Router,
  SECURITY_HEADERS,
  SESSION_COOKIE,
} from "./http.ts";
import { HostHub } from "./hub.ts";
import { HuskMcpCalls } from "./husk-mcp.ts";
import { HuskServices } from "./husk-services.ts";
import { Integrations } from "./integrations.ts";
import type { Kv } from "./kv.ts";
import type { Logger } from "./log.ts";
import { createMcpEndpoint } from "./mcp.ts";
import { type McpTool, mcpTools, peerTools } from "./mcp-tools.ts";
import { PgModelProxyStore } from "./model-proxy-store.ts";
import { PeerInbox, resolvePeerToken } from "./peers.ts";
import { Portals } from "./portals.ts";
import { adminRoutes } from "./routes/admin.ts";
import { authRoutes } from "./routes/auth.ts";
import { githubConnections, githubRoutes } from "./routes/github.ts";
import { githubSubscriptionRoutes } from "./routes/github-subscriptions.ts";
import { integrationRoutes } from "./routes/integrations.ts";
import { meRoutes } from "./routes/me.ts";
import { peerRoutes } from "./routes/peers.ts";
import { projectRoutes } from "./routes/projects.ts";
import { secretRoutes } from "./routes/secrets.ts";
import { storeRoutes } from "./routes/store.ts";
import { storedEvents, threadRoutes, threadView } from "./routes/threads.ts";
import { Secrets } from "./secrets.ts";
import type { Services } from "./services.ts";
import { ObjectStore } from "./store.ts";
import { Templates } from "./templates.ts";
import { parseSize, type TerminalData, Terminals } from "./terminals.ts";
import { usableThread } from "./thread-access.ts";
import { Turns } from "./turns.ts";
import { Wakes } from "./wakes.ts";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const STREAM_PATH = /^\/api\/threads\/([^/]+)\/stream$/;
const TERMINAL_PATH = /^\/api\/threads\/([^/]+)\/terminal$/;

export interface AppDeps {
  config: Config;
  db: Db;
  kv: Kv;
  log: Logger;
  box: SecretBox;
  github?: GithubApp;
  /** Where the model proxy sends calls, and how. Tests stub Anthropic here. */
  anthropic?: { upstream?: string; fetch?: typeof fetch };
  now?: () => Date;
  heartbeatIntervalMs?: number;
  /** How long a turn waits for a host's job result. Default: `defaultJobTimeoutMs`. */
  jobTimeoutMs?: number;
  /** How long a turn waits for `turn.started` after each `turn.start`. */
  turnStartTimeoutMs?: number;
  /** How long a channel waits for the runner's `runner.accepts`. */
  runnerAcceptsTimeoutMs?: number;
  /** How long the server waits for each worktree `exec` job (#654). */
  worktreeExecWaitMs?: number;
  /** The delay of each host-away deadline timer (#763). */
  hostAwayTimerMs?: number;
  /** The MCP tools. Default: `mcpTools`. Tests add tools here. */
  mcpTools?: (s: Services) => McpTool[];
  /** Test hooks of the thread stream, terminal, and portal sockets. */
  socketHooks?: SocketHooks;
  /** How long a portal page load waits for a husk start (#1122). Default 500 ms. */
  portalStartWaitMs?: number;
  /** Where the integrations' OAuth and MCP requests go. Tests use a fake. */
  integrationFetch?: typeof fetch;
  /** The Discord gateway's socket, timers, and URL (#1047). Tests use fakes. */
  discordGateway?: {
    connect?: GatewayConnect;
    timers?: GatewayTimers;
    url?: string;
    random?: () => number;
  };
}

type ThreadStreamData = {
  kind: "thread";
  threadId: string;
  userId: string;
  sessionId: string;
  /** True if the user is a member of the thread at the open (#718). */
  member: boolean;
  afterSeq: number;
  unsubscribe?: () => void;
};
/** A web listener WebSocket: the thread stream or a terminal. */
type StreamData = ThreadStreamData | TerminalData;
type HostData = { kind: "host"; hostId: string; transport?: WsTransport };

/** A host agent's WebSocket as a protocol Transport. */
class WsTransport implements Transport {
  closed = false;
  onFrame?: (frame: Frame) => void;
  onClose?: () => void;

  constructor(private readonly ws: ServerWebSocket<HostData>) {}

  send(frame: Frame): void {
    if (!this.closed) this.ws.send(frame);
  }

  close(): void {
    if (this.closed) return;
    this.ws.close();
    this.ended();
  }

  ended(): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.onClose?.());
  }
}

export interface App {
  services: Services;
  modelProxyStore: PgModelProxyStore;
  /** The web UI and browser API. */
  web: {
    fetch(
      req: Request,
      server: Server<StreamData>,
    ): Promise<Response | undefined>;
    websocket: WebSocketHandler<StreamData>;
  };
  /** Host agents and the model proxy. Husks reach only this listener. */
  husk: {
    fetch(
      req: Request,
      server: Server<HostData>,
    ): Promise<Response | undefined>;
    websocket: WebSocketHandler<HostData>;
    /**
     * 0: no idle limit. A model stream can be quiet for longer than Bun's
     * 10 s default, such as while the model thinks (#553).
     */
    idleTimeout: 0;
  };
  /** Portal pages, through Caddy. Not listening yet: call `listen`. */
  portal: http.Server;
  /** `/tls-ask` and `/portal-names`, for Caddy and the machine's mDNS service. */
  internal: { fetch(req: Request): Promise<Response> };
  /**
   * Ends when the start-up check of the release commit and its notices
   * (#880) ends. It never rejects. For tests.
   */
  started: Promise<void>;
  close(): void;
}

/** The idle limit of a `/mcp` request, over the longest `peer_receive` wait. */
export const MCP_IDLE_SECONDS = 60;

export function createApp(deps: AppDeps): App {
  const now = deps.now ?? (() => new Date());
  const { db, log, config } = deps;
  const sessions = new Sessions(db, now);
  const challenges = new Challenges(db, now);
  const events = new ThreadEvents();
  const hub = new HostHub(db, deps.kv, log, {
    heartbeatIntervalMs: deps.heartbeatIntervalMs,
    now: () => now().getTime(),
  });
  const partial = {
    config,
    db,
    kv: deps.kv,
    log,
    box: deps.box,
    audit: new AuditLog(db),
    sessions,
    mcpTokens: new McpTokens(db, now),
    challenges,
    secondFactors: new SecondFactors(
      db,
      deps.box,
      challenges,
      config.webOrigin,
      now,
    ),
    limiter: new RateLimiter(deps.kv, () => now().getTime()),
    github: deps.github,
    hub,
    events,
    now,
  };
  const secrets = new Secrets({
    db,
    box: deps.box,
    audit: partial.audit,
    now,
  });
  const templates = new Templates({
    db,
    hub,
    log,
    github: deps.github,
    huskTemplate: config.huskTemplate,
    webOrigin: config.webOrigin,
    buildTimeoutMs: config.buildTimeoutMs,
    now,
    projectSecrets: (projectId) => secrets.projectValues(projectId),
  });
  const discord = new Discord({
    db,
    box: deps.box,
    log,
    audit: partial.audit,
    now,
    apiUrl: config.integrations?.discord?.apiUrl,
    fetch: deps.integrationFetch,
  });
  // A bad integration setting turns that integration off (#1024): one warn
  // line for each, with the setting name in the text and never its value.
  for (const [integration, problem] of Object.entries(
    config.integrations?.problems ?? {},
  )) {
    log.warn("integration not available", { integration, problem });
  }
  const integrations = new Integrations({
    db,
    box: deps.box,
    log,
    audit: partial.audit,
    webOrigin: config.webOrigin,
    config: config.integrations,
    now,
    fetch: deps.integrationFetch,
    discord,
  });
  const turns = new Turns({
    db,
    box: deps.box,
    hub,
    events,
    log,
    github: deps.github,
    githubConnections: githubConnections(partial),
    settings: config.lifecycle,
    agentLimits: config.agentLimits,
    templates,
    secretValues: (threadId) => secrets.valuesFor(threadId),
    integrations: (threadId, senderUserId) =>
      integrations.forTurn(threadId, senderUserId),
    jobTimeoutMs: deps.jobTimeoutMs,
    turnStartTimeoutMs: deps.turnStartTimeoutMs,
    runnerAcceptsTimeoutMs: deps.runnerAcceptsTimeoutMs,
    worktreeExecWaitMs: deps.worktreeExecWaitMs,
    hostAwayTimerMs: deps.hostAwayTimerMs,
    now,
  });
  templates.kick = (threadId) => turns.kick(threadId);
  const huskServices = new HuskServices({ db, events, now });
  turns.onHuskDown = (huskId) => huskServices.forget(huskId);
  const portals = new Portals({
    config,
    db,
    kv: deps.kv,
    log,
    hub,
    turns,
    huskServices,
    events,
    socketHooks: deps.socketHooks,
    now,
    startWaitMs: deps.portalStartWaitMs,
  });
  secrets.portalPattern = (threadId) => portals.urlPattern(threadId);
  huskServices.onReport = (threadId, reported) =>
    portals.registerServices(threadId, reported);
  const terminals = new Terminals({
    db,
    hub,
    turns,
    events,
    audit: partial.audit,
    log,
    jobTimeoutMs: deps.jobTimeoutMs,
    now,
  });
  const githubEvents = new GithubEventStore(db, now);
  const wakes = new Wakes({
    db,
    turns,
    log,
    agentLimits: () => config.agentLimits,
    now,
  });
  const discordLinks = new DiscordLinks({
    db,
    audit: partial.audit,
    log,
    now,
  });
  const discordRouter = new DiscordRouter({
    db,
    audit: partial.audit,
    log,
    now,
    botConfigured: () => discord.available(),
    cancelTurn: (threadId, turnId) => turns.cancel(threadId, turnId),
  });
  const discordGateway = new DiscordGateway({
    db,
    discord,
    links: discordLinks,
    webOrigin: config.webOrigin,
    log,
    now,
    onRecorded: () => wakes.kick(),
    ...deps.discordGateway,
  });
  discord.onBotChanged = () => discordGateway.restart();
  const discordSubscriptions = new DiscordSubscriptions({
    db,
    now,
    onThreadChanged: (threadId) => turns.onThreadChanged?.(threadId),
  });
  const githubSubscriptions = new GithubSubscriptions({
    db,
    turns,
    wakes,
    log,
    botLogin: () => deps.github?.botLogin,
    hasGithub: () => deps.github !== undefined,
    now,
  });
  // New events are matched and delivered soon, not at the next interval.
  githubEvents.onRecorded = () => githubSubscriptions.kick();
  const githubPoller = new GithubPoller({
    db,
    store: githubEvents,
    log,
    github: deps.github,
    watched: () => githubSubscriptions.watched(),
    intervalMs: config.githubEventPollMs,
    now,
  });
  turns.onTurnEnding = (tx, turnId, status) =>
    wakes.recordTurnEnding(tx, turnId, status);
  turns.onTurnEnded = () => wakes.kick();
  const services: Services = {
    ...partial,
    wakes,
    store: new ObjectStore({ db, now }),
    integrations,
    discord,
    discordGateway,
    discordSubscriptions,
    discordLinks,
    discordRouter,
    githubEvents,
    githubPoller,
    githubSubscriptions,
    turns,
    secrets,
    templates,
    huskServices,
    portals,
    peerInbox: new PeerInbox(),
  };
  sessions.onRevoke = (ids) => events.closeSessions(ids, 4401);
  hub.handlers = {
    token: async (hostId, request) =>
      (await templates.token(hostId, request)) ?? turns.token(hostId, request),
    env: (hostId, huskId) => secrets.envFor(hostId, huskId),
    mcp: (hostId, request) => huskMcp.answer(hostId, request),
    wake: (hostId, request) => wakes.huskWake(hostId, request),
    huskState: (hostId, report) => turns.huskState(hostId, report),
    huskServices: (hostId, report) => huskServices.report(hostId, report),
    registered: async (hostId) => {
      await templates.hostRegistered(hostId);
      await turns.hostRegistered(hostId);
    },
    capacity: (hostId) => turns.capacityReported(hostId),
    disconnected: (hostId) => turns.hostDisconnected(hostId),
    reconcileHusks: (hostId) => turns.husks.reconcile(hostId),
  };
  // A restart counts as a disconnect of each host with husks (#763).
  void turns
    .startAwayDeadlines()
    .catch((error) => log.error("host away deadlines not started", { error }));
  turns.onThreadChanged = (threadId) => {
    void events
      .publishThread(threadId, () =>
        threadView(
          db,
          threadId,
          config.lifecycle,
          null,
          turns.viewStatus,
          config.webOrigin,
          now(),
        ),
      )
      .catch((error) =>
        log.error("thread publish failed", { threadId, error }),
      );
  };
  secrets.onThreadChanged = turns.onThreadChanged;
  // An update that running turns rode through gives each thread a notice (#880).
  const started = noticeUpdate({ db, now, file: config.releaseFile }).then(
    (threads) => {
      for (const threadId of threads) turns.onThreadChanged?.(threadId);
      if (threads.length > 0) {
        log.info("update notices posted", { threads: threads.length });
      }
    },
    (error) => log.error("update notices not posted", { error }),
  );
  secrets.onBuildFailed = (projectId) => templates.kickProject(projectId);

  // The model proxy, on the husk listener only. A rejected credential fails
  // the turn, so Claude Code does not retry it forever.
  const modelProxyStore = new PgModelProxyStore(db, deps.box, now, (turnId) =>
    turns.usageRecorded(turnId),
  );
  const modelProxy = createModelProxy({
    store: modelProxyStore,
    basePath: "/model-proxy",
    onCredentialRejected: (rejection) =>
      turns.failForCredential(rejection.turnId, rejection.reason),
    log: (entry) => log.info("model proxy", { ...entry }),
    upstream: deps.anthropic?.upstream,
    fetch: deps.anthropic?.fetch,
    now,
  });

  const mcp = createMcpEndpoint({
    webOrigin: config.webOrigin,
    mcpTokens: services.mcpTokens,
    tools: (deps.mcpTools ?? mcpTools)(services),
    peerTools: peerTools(services),
    resolvePeer: (value) => resolvePeerToken(db, value, now()),
    peerRates: new PeerCallRates(
      () => config.agentLimits,
      () => now().getTime(),
    ),
    log,
  });
  // Husk calls (#370): the same handler and tools as /mcp.
  const huskMcp = new HuskMcpCalls({
    db,
    log,
    call: (caller, message) => mcp.call(caller, message),
    integration: (caller, name, message) =>
      integrations.call(caller, name, message),
    rates: new HuskCallRates(
      () => config.agentLimits,
      () => now().getTime(),
    ),
    now: () => now().getTime(),
  });

  const router = new Router();
  router.add(
    ...authRoutes(services),
    ...meRoutes(services),
    ...adminRoutes(services),
    ...githubRoutes(services),
    ...integrationRoutes(services),
    ...projectRoutes(services),
    ...secretRoutes(services),
    ...storeRoutes(services),
    ...threadRoutes(services),
    ...githubSubscriptionRoutes(services),
    ...peerRoutes(services),
    ...portals.routes(),
  );

  const clientIp = (req: Request, server: Server<unknown>) => {
    if (config.trustProxy) {
      const forwarded = req.headers.get("x-forwarded-for");
      const last = forwarded?.split(",").at(-1)?.trim();
      if (last) return last;
    }
    return server.requestIP(req)?.address ?? "";
  };

  const withHeaders = (
    response: Response,
    api: boolean,
    cookies: string[] = [],
  ) => {
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      headers.set(name, value);
    }
    if (api) headers.set("Cache-Control", "no-store");
    for (const cookie of cookies) headers.append("Set-Cookie", cookie);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };

  const resolveSession = async (req: Request): Promise<Auth | undefined> =>
    sessions.resolve(parseCookies(req.headers.get("cookie"))[SESSION_COOKIE]);

  const checkCsrf = (req: Request, auth: Auth | undefined) => {
    const header = req.headers.get("x-csrf-token") ?? "";
    const expected = auth
      ? auth.session.csrfToken
      : (parseCookies(req.headers.get("cookie"))[CSRF_COOKIE] ?? "");
    if (!header || !expected || !safeEqual(header, expected)) {
      throw new HttpError(
        "csrf-invalid",
        "The CSRF token is missing or wrong.",
      );
    }
  };

  const handleApi = async (
    req: Request,
    url: URL,
    server: Server<StreamData>,
  ): Promise<{ response?: Response; route: string }> => {
    const matched = router.match(req.method, url.pathname);
    // A wrong method gets the same 404 as an unknown path.
    if (matched === undefined || matched === "method-not-allowed") {
      return {
        response: new HttpError("not-found", "Not found.").toResponse(),
        route: "unmatched",
      };
    }
    const { route, params } = matched;
    const ctx: Ctx = {
      req,
      url,
      params,
      ip: clientIp(req, server),
      userAgent: req.headers.get("user-agent") ?? "",
      cookies: [],
    };
    try {
      if (MUTATING.has(req.method)) {
        if (req.headers.get("origin") !== config.webOrigin) {
          throw new HttpError(
            "origin-mismatch",
            "The request's Origin is not the web UI.",
          );
        }
        const length = req.headers.get("content-length");
        const hasBody =
          (length !== null && length !== "0") ||
          req.headers.has("transfer-encoding");
        const type = req.headers.get("content-type") ?? "";
        if (hasBody && !/^application\/json(;|$)/i.test(type)) {
          throw new HttpError("unsupported-media-type", "Send JSON.");
        }
      }
      ctx.auth = await resolveSession(req);
      if (MUTATING.has(req.method)) checkCsrf(req, ctx.auth);
      if (route.access !== "public") {
        if (!ctx.auth) throw new HttpError("unauthenticated", "Log in first.");
        if (!route.access.includes(ctx.auth.session.stage)) {
          throw new HttpError(
            "second-factor-required",
            ctx.auth.session.stage === "enroll"
              ? "Add a second factor first."
              : "Verify your second factor first.",
          );
        }
        if (route.admin && !ctx.auth.user.isAdmin) {
          throw new HttpError("forbidden", "Only an admin can do this.");
        }
        const reauth =
          typeof route.reauth === "function"
            ? route.reauth(ctx as Ctx & { auth: Auth })
            : route.reauth === true;
        if (reauth && !sessions.hasRecentAuth(ctx.auth.session)) {
          throw new HttpError(
            "reauth-required",
            "Confirm it is you, then try again.",
          );
        }
      }
      const response = await route.handler(ctx);
      return {
        response: withHeaders(response, true, ctx.cookies),
        route: route.pattern,
      };
    } catch (error) {
      let failure: HttpError;
      if (error instanceof HttpError) failure = error;
      else if (error instanceof RateLimitedError) {
        failure = new HttpError(
          "rate-limited",
          error.message,
          { retryAfterSeconds: error.retryAfterSeconds },
          { "Retry-After": String(error.retryAfterSeconds) },
        );
      } else {
        log.error("request failed", { route: route.pattern, error });
        failure = new HttpError("internal", "Something went wrong.");
      }
      // Cookies set before the failure still apply, such as a rotated session.
      return {
        response: withHeaders(failure.toResponse(), true, ctx.cookies),
        route: route.pattern,
      };
    }
  };

  /**
   * Opens a thread WebSocket (the stream or a terminal) after checking
   * Origin, the session, and membership.
   */
  const upgradeStream = async (
    req: Request,
    url: URL,
    server: Server<StreamData>,
    threadId: string,
    kind: "thread" | "terminal",
  ): Promise<Response | undefined> => {
    if (req.headers.get("origin") !== config.webOrigin) {
      return new HttpError(
        "origin-mismatch",
        "The request's Origin is not the web UI.",
      ).toResponse();
    }
    const auth = await resolveSession(req);
    if (auth?.session.stage !== "active") {
      return new HttpError("unauthenticated", "Log in first.").toResponse();
    }
    let member: boolean;
    try {
      // The page of a deleted thread still shows its history; its terminal
      // is a write, so it gets thread-deleted (#717). A public thread opens
      // its stream to each user, and its terminal only when it is
      // public-read-write (#718).
      ({ member } = await usableThread(
        db,
        auth.user.id,
        threadId,
        kind === "thread" ? "read" : "write",
      ));
    } catch (error) {
      if (error instanceof HttpError) return error.toResponse();
      throw error;
    }
    await deps.socketHooks?.afterCheck?.(kind, threadId, auth.user.id);
    const common = {
      threadId,
      userId: auth.user.id,
      sessionId: auth.session.id,
      member,
    };
    let data: StreamData;
    if (kind === "terminal") {
      const size = parseSize(url);
      if (!size) {
        return new HttpError(
          "invalid-request",
          "cols must be 1 to 1000 and rows 1 to 500.",
        ).toResponse();
      }
      data = { kind, ...common, size, ip: clientIp(req, server) };
    } else {
      const afterSeq = Math.max(
        0,
        Number(url.searchParams.get("afterSeq") ?? 0) || 0,
      );
      data = { kind, ...common, afterSeq };
    }
    const ok = server.upgrade(req, { data });
    return ok
      ? undefined
      : new HttpError(
          "invalid-request",
          "Expected a WebSocket upgrade.",
        ).toResponse();
  };

  const serveStatic = async (url: URL): Promise<Response> => {
    if (!config.webDistDir) return new Response("Not found", { status: 404 });
    const root = normalize(config.webDistDir);
    const path = normalize(join(root, decodeURIComponent(url.pathname)));
    if (path.startsWith(root + sep)) {
      const file = Bun.file(path);
      if ((await file.exists()) && !path.endsWith("/"))
        return new Response(file);
    }
    return new Response(Bun.file(join(root, "index.html")));
  };

  const web: App["web"] = {
    async fetch(req, server) {
      const started = performance.now();
      const url = new URL(req.url);
      let route = "static";
      let tool: string | undefined;
      let response: Response | undefined;
      if (url.pathname === "/mcp") {
        route = "/mcp";
        // `peer_receive` holds a request for up to 25 s (#706), longer than
        // Bun's 10 s idle limit.
        server?.timeout?.(req, MCP_IDLE_SECONDS);
        try {
          let served: Response;
          ({ response: served, tool } = await mcp.serve(req));
          response = withHeaders(served, true);
        } catch (error) {
          log.error("request failed", { route, error });
          response = withHeaders(
            new HttpError("internal", "Something went wrong.").toResponse(),
            true,
          );
        }
      } else if (
        url.pathname.startsWith("/hosts/") ||
        url.pathname.startsWith("/model-proxy") ||
        url.pathname.startsWith("/runner/") ||
        url.pathname === "/tls-ask" ||
        url.pathname === "/portal-names" ||
        // So that no MCP client reads index.html as OAuth metadata (#511).
        url.pathname.startsWith("/.well-known/oauth-")
      ) {
        // These live only on the husk and internal listeners, and the web
        // listener has no OAuth metadata.
        route = "unmatched";
        response = withHeaders(
          new HttpError("not-found", "Not found.").toResponse(),
          true,
        );
      } else if (url.pathname.startsWith("/api/")) {
        const stream =
          req.method === "GET" ? STREAM_PATH.exec(url.pathname) : null;
        const terminal =
          req.method === "GET" ? TERMINAL_PATH.exec(url.pathname) : null;
        const socket = stream ?? terminal;
        if (socket) {
          route = stream
            ? "/api/threads/:id/stream"
            : "/api/threads/:id/terminal";
          const refused = await upgradeStream(
            req,
            url,
            server,
            decodeURIComponent(socket[1] as string),
            stream ? "thread" : "terminal",
          );
          response = refused && withHeaders(refused, true);
        } else {
          ({ response, route } = await handleApi(req, url, server));
        }
      } else {
        response = withHeaders(await serveStatic(url), false);
      }
      // Log the route pattern only: paths and queries can hold secrets.
      log.info("request", {
        method: req.method,
        route,
        ...(tool !== undefined && { tool }),
        status: response?.status ?? 101,
        ms: Math.round(performance.now() - started),
      });
      return response;
    },
    websocket: {
      async open(ws) {
        if (ws.data.kind === "terminal") {
          terminals.opened(ws as ServerWebSocket<TerminalData>);
          return;
        }
        const data = ws.data;
        const { threadId, afterSeq } = data;
        const buffered: StreamMessage[] = [];
        let replaying = true;
        // The last seq the replay sent.
        let seq = afterSeq;
        // A live agent event that the replay already sent is skipped. The
        // server publishes each event after its commit, so a replay can read
        // the event before its publish comes, also after the replay (#559).
        const forward = (message: StreamMessage) => {
          if (message.type === "agent-event" && message.seq <= seq) return;
          ws.send(JSON.stringify(message));
        };
        const subscriber: Subscriber = {
          userId: data.userId,
          sessionId: data.sessionId,
          member: data.member,
          send: (message) => {
            if (replaying) buffered.push(message);
            else forward(message);
          },
          close: (code, reason) => ws.close(code, reason),
        };
        data.unsubscribe = events.subscribe(threadId, subscriber);
        try {
          // A visibility change or a member removal between the upgrade's
          // check and the subscribe closed no socket, so check again (#753).
          try {
            ({ member: subscriber.member } = await usableThread(
              db,
              data.userId,
              threadId,
              "read",
            ));
            data.member = subscriber.member;
          } catch (error) {
            if (!(error instanceof HttpError)) throw error;
            // The close handler unsubscribes, and touches no husk for a user
            // who lost access.
            data.member = false;
            ws.close(4403, "not a member");
            return;
          }
          // An open thread page is an interaction; the sweeper renews it. The
          // subscribe comes before the first await, so a sweep during this
          // touch sees the stream, and a close during it unsubscribes. A
          // non-member only reads, so the page is no interaction (#718). The
          // member value is the one of the second check.
          if (data.member) await turns.husks.touch(threadId);
          for (;;) {
            const page = await storedEvents(db, threadId, seq, 1000);
            for (const item of page) {
              ws.send(JSON.stringify({ type: "agent-event", ...item }));
              seq = item.seq;
            }
            if (page.length < 1000) break;
          }
          // The current services report follows the stored events. A buffered
          // report is the same or newer, so the browser ends on the latest.
          ws.send(
            JSON.stringify({
              type: "services",
              services: await huskServices.forThread(threadId),
            }),
          );
          replaying = false;
          for (const message of buffered) forward(message);
        } catch (error) {
          // The browser reconnects and replays. Log the error here and send
          // none of it to the browser.
          data.unsubscribe?.();
          buffered.length = 0;
          log.error("thread stream open failed", { threadId, error });
          ws.close(1011, "stream failed");
        }
      },
      message(ws, message) {
        // The browser sends nothing on the thread stream.
        if (ws.data.kind !== "terminal") return;
        const terminal = ws.data.terminal;
        if (typeof message === "string") terminal?.text(message);
        else terminal?.input(new Uint8Array(message));
      },
      drain(ws) {
        if (ws.data.kind === "terminal") ws.data.terminal?.drain();
      },
      close(ws, code) {
        if (ws.data.kind === "terminal") {
          ws.data.terminal?.closed(code);
          return;
        }
        ws.data.unsubscribe?.();
        if (!ws.data.member) return;
        void turns.husks
          .touch(ws.data.threadId)
          .catch((error) => log.error("husk touch failed", { error }));
      },
    },
  };

  const husk: App["husk"] = {
    async fetch(req, server) {
      const url = new URL(req.url);
      let route = "unmatched";
      let response: Response | undefined;
      if (url.pathname === "/hosts/connect") {
        route = "/hosts/connect";
        response = await upgradeHost(req, server);
      } else if (url.pathname === HOST_RELEASE_ENDPOINT.path) {
        route = HOST_RELEASE_ENDPOINT.path;
        response = await hostRelease(req);
      } else if (url.pathname === HOST_AUTO_UPDATE_ENDPOINT.path) {
        route = HOST_AUTO_UPDATE_ENDPOINT.path;
        response = await hostAutoUpdate(req);
      } else if (
        url.pathname === "/model-proxy" ||
        url.pathname.startsWith("/model-proxy/")
      ) {
        route = "/model-proxy/*";
        response = await modelProxy(req);
      } else if (url.pathname === TRANSCRIPT_ENDPOINT.path) {
        // The transcript of a seed turn (#1087), with its turn token only.
        route = TRANSCRIPT_ENDPOINT.path;
        try {
          response = await serveTranscript(req, {
            db,
            log,
            lookupToken: (token) => turns.lookupToken(token),
            maskFor: (threadId) => turns.maskFor(threadId),
          });
        } catch (error) {
          log.error("request failed", { route, error });
          response = new Response("Something went wrong.", { status: 500 });
        }
      } else {
        response = new Response("Not found", { status: 404 });
      }
      log.info("request", {
        method: req.method,
        route,
        status: response?.status ?? 101,
      });
      return response;
    },
    websocket: {
      open(ws) {
        const transport = new WsTransport(ws);
        ws.data.transport = transport;
        hub.accept(transport, ws.data.hostId);
      },
      message(ws, message) {
        const frame: Frame =
          typeof message === "string" ? message : new Uint8Array(message);
        ws.data.transport?.onFrame?.(frame);
      },
      close(ws) {
        ws.data.transport?.ended();
      },
    },
    idleTimeout: 0,
  };

  /**
   * The host of a request's host token, or the refusal: 403 for a request
   * from a browser (with `Origin`), 401 for a missing or unknown token.
   * `/hosts/connect`, `/hosts/release`, and `/hosts/auto-update` use it.
   */
  const authHost = async (
    req: Request,
  ): Promise<{ hostId: string } | { refused: Response }> => {
    if (req.headers.has("origin")) {
      return {
        refused: new Response("Browsers may not connect here.", {
          status: 403,
        }),
      };
    }
    const token = /^Bearer (\S+)$/.exec(
      req.headers.get("authorization") ?? "",
    )?.[1];
    const host = token
      ? await one<{ id: string }>(
          db,
          "SELECT id FROM hosts WHERE token_hash = $1",
          [sha256(token)],
        )
      : undefined;
    if (!host) {
      return {
        refused: new Response("Unknown host token.", { status: 401 }),
      };
    }
    return { hostId: host.id };
  };

  const hostReleases = new HostReleases({
    db,
    hub,
    log,
    now: () => now().getTime(),
    file: config.releaseFile,
  });

  const hostRelease = async (req: Request): Promise<Response> => {
    if (req.method !== HOST_RELEASE_ENDPOINT.method) {
      return new Response("Method not allowed.", {
        status: 405,
        headers: { allow: HOST_RELEASE_ENDPOINT.method },
      });
    }
    const auth = await authHost(req);
    if ("refused" in auth) return auth.refused;
    try {
      return Response.json(await hostReleases.forHost(auth.hostId), {
        headers: { "cache-control": "no-store" },
      });
    } catch (error) {
      log.error("request failed", { route: HOST_RELEASE_ENDPOINT.path, error });
      return new Response("Something went wrong.", { status: 500 });
    }
  };

  const hostAutoUpdates = new HostAutoUpdates({ db, now });

  /**
   * `PUT /hosts/auto-update` (#702): a host replaces its own auto-update
   * report. The host comes from the token, never from the body.
   */
  const hostAutoUpdate = async (req: Request): Promise<Response> => {
    if (req.method !== HOST_AUTO_UPDATE_ENDPOINT.method) {
      return new Response("Method not allowed.", {
        status: 405,
        headers: { allow: HOST_AUTO_UPDATE_ENDPOINT.method },
      });
    }
    const auth = await authHost(req);
    if ("refused" in auth) return auth.refused;
    try {
      const text = await limitedText(req, HOST_AUTO_UPDATE_MAX_BODY_BYTES);
      if (text === null) {
        return new Response("The body is larger than 8 KiB.", {
          status: 413,
        });
      }
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        return new Response("The body is not JSON.", { status: 400 });
      }
      const report = HostAutoUpdateReportSchema.safeParse(value);
      if (!report.success) {
        return new Response("The body is not an auto-update report.", {
          status: 400,
        });
      }
      await hostAutoUpdates.put(auth.hostId, report.data);
      return new Response(null, { status: 204 });
    } catch (error) {
      log.error("request failed", {
        route: HOST_AUTO_UPDATE_ENDPOINT.path,
        error,
      });
      return new Response("Something went wrong.", { status: 500 });
    }
  };

  const upgradeHost = async (
    req: Request,
    server: Server<HostData>,
  ): Promise<Response | undefined> => {
    const auth = await authHost(req);
    if ("refused" in auth) return auth.refused;
    const ok = server.upgrade(req, {
      data: { kind: "host", hostId: auth.hostId },
    });
    return ok
      ? undefined
      : new Response("Expected a WebSocket upgrade.", { status: 400 });
  };

  return {
    services,
    modelProxyStore,
    web,
    husk,
    portal: portals.server,
    internal: portals.internal,
    started,
    close() {
      void mcp.close();
      portals.close();
      turns.close();
      templates.close();
      githubPoller.close();
      githubSubscriptions.close();
      discordGateway.stop();
      wakes.close();
      hub.closeAll();
    },
  };
}
