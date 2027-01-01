import http from "node:http";
import { Duplex } from "node:stream";
import {
  AddPortalRequestSchema,
  MAX_PORTALS,
  PORTAL_URL_PORT,
  type Portal,
  type PortalListResponse,
  PortalPortSchema,
  type PortalResponse,
  type PortalUrlPattern,
  PortalUrlPatternSchema,
  type ServiceState,
  type ServiceStatus,
  type StreamChannel,
} from "@holographic-donkey/protocol";
import { z } from "zod";
import { SESSION_IDLE_MS } from "./auth/sessions.ts";
import type { Config } from "./config.ts";
import { randomToken, sha256 } from "./crypto.ts";
import { type Db, one, type Row } from "./db.ts";
import type { SocketHooks, Subscriber, ThreadEvents } from "./events.ts";
import {
  body,
  HttpError,
  hostCookie,
  json,
  noContent,
  notFound,
  parseCookies,
  type Route,
} from "./http.ts";
import { type HostHub, MAX_PORTAL_CHANNELS, PortalBusyError } from "./hub.ts";
import type { HuskServices } from "./husk-services.ts";
import { currentHuskId } from "./husks.ts";
import type { Kv } from "./kv.ts";
import type { Logger } from "./log.ts";
import { canWriteSql, threadDeleted, usableThread } from "./thread-access.ts";
import type { StartOutcome, Turns } from "./turns.ts";

// Portals (#78, #158): a member opens a web server in the thread's husk at
// https://<thread id>-p<port>.<PORTAL_DOMAIN>. Caddy sends portal requests to
// the portal listener. Login: a request with no valid portal cookie goes to
// /api/portals/authorize on the web UI, which makes a one-time code bound to
// the user, the web session, and the portal host. /__hd/auth on the portal
// host exchanges the code for a portal session in the __Host-hd_portal
// cookie. The husk never sees the cookie or the code. Each request then goes
// to the husk over `portal` channels, with one keep-alive agent per husk and
// port, so one channel carries many requests.

export const PORTAL_COOKIE = "__Host-hd_portal";

const CODE_TTL_SECONDS = 60;
/** An idle keep-alive channel closes after this time. */
const IDLE_CHANNEL_MS = 30_000;
/**
 * While an open of a husk waits for a portal slot, the interval between two
 * looks for an idle socket to close. The look at `free` can run before the
 * agent puts the socket in its free list, and then it misses (#886).
 */
const RELEASE_IDLE_MS = 25;
/** How long a page load waits for a husk start before it shows the waiting page. */
const START_WAIT_MS = 500;
/** Paths on portal hosts that never go to the husk. */
const RESERVED = /^\/__hd(\/|$)/;
const LABEL =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-p([1-9][0-9]{0,4})$/;
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export interface PortalTarget {
  /** The canonical portal host name, in lowercase and with no port. */
  host: string;
  threadId: string;
  port: number;
}

interface Page {
  status: number;
  title: string;
  text: string;
  /** Load the page again after 2 seconds, while a husk starts or wakes. */
  refresh?: boolean;
}

export interface PortalsDeps {
  config: Config;
  db: Db;
  kv: Kv;
  log: Logger;
  hub: HostHub;
  turns: Turns;
  huskServices: HuskServices;
  /** Closes the open portal WebSockets of a user who loses access (#753). */
  events: ThreadEvents;
  socketHooks?: SocketHooks;
  now: () => Date;
  /**
   * How long a page load waits for a husk start before it shows the
   * waiting page. Default `START_WAIT_MS`. A test that checks the page of
   * a start outcome sets more, so that a stall of the process under load
   * does not give the waiting page (#1122).
   */
  startWaitMs?: number;
}

const codeKey = (code: string) => `hd:portal-code:${sha256(code)}`;

/**
 * A path that stays on the portal host: it starts with one `/`, not `//` or
 * `/\`, which browsers read as another host. Anything else becomes `/`.
 */
export function safePath(path: string | null | undefined): string {
  if (typeof path !== "string" || !/^\/(?![/\\])/.test(path)) return "/";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refuses control characters
  return /[\u0000-\u001f\u007f]/.test(path) ? "/" : path;
}

/** Whether a cookie pair or a Set-Cookie value is the portal cookie. */
const isPortalCookie = (text: string) =>
  text.split("=", 1)[0]?.trim().toLowerCase() === PORTAL_COOKIE.toLowerCase();

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function sendPage(res: http.ServerResponse, page: Page): void {
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(page.title)}</title>${
    page.refresh ? '<meta http-equiv="refresh" content="2">' : ""
  }</head>
<body><h1>${escapeHtml(page.title)}</h1><p>${escapeHtml(page.text)}</p></body></html>
`;
  res.writeHead(page.status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...(page.refresh ? { "retry-after": "2" } : {}),
  });
  res.end(html);
}

/** The husk's response headers without hop-by-hop headers and the portal cookie. */
function responseHeaders(
  headers: http.IncomingHttpHeaders,
  upgrade = false,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (
      HOP_BY_HOP.has(name) &&
      !(upgrade && /^(connection|upgrade)$/.test(name))
    )
      continue;
    if (name === "set-cookie") {
      const kept = (value as string[]).filter((c) => !isPortalCookie(c));
      if (kept.length > 0) out[name] = kept;
      continue;
    }
    out[name] = value;
  }
  return out;
}

/**
 * A `portal` channel as a socket for `node:http`. The channel may wait for
 * a free slot (MAX_PORTAL_CHANNELS); writes before it opens are kept. The
 * reader grants the husk credit only as it reads. A keep-alive socket that is
 * idle for IDLE_CHANNEL_MS closes its channel.
 */
class ChannelSocket extends Duplex {
  /**
   * Whether no request has the socket. The agent sets it from its free
   * list, which changes at the moment it gives the socket to a request.
   */
  isIdle: () => boolean = () => false;
  /** Called after a request ends and the socket may be idle. */
  onIdle?: () => void;
  private channel?: StreamChannel;
  private readonly abort = new AbortController();
  private owed = 0;
  private readonly writes: {
    chunk: Uint8Array;
    callback: (error?: Error | null) => void;
  }[] = [];
  private drained?: (error?: Error) => void;
  private idleTimer?: ReturnType<typeof setTimeout>;

  constructor(
    open: (signal: AbortSignal) => Promise<StreamChannel>,
    log: Logger,
  ) {
    super({ allowHalfOpen: false });
    open(this.abort.signal)
      .then(
        (channel) => this.attach(channel),
        (error: Error) => this.destroy(error),
      )
      // A throw in `attach` would be an unhandled rejection, which stops Bun.
      .catch((error) => {
        log.error("portal channel attach failed", { error });
        this.destroy(error instanceof Error ? error : undefined);
      });
    // node:http emits `free` when a keep-alive request ends.
    this.on("free", () => {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        if (this.isIdle()) this.destroy();
      }, IDLE_CHANNEL_MS);
      // After the agent's own `free` handler, which may give it a request.
      setImmediate(() => this.onIdle?.());
    });
  }

  private attach(channel: StreamChannel): void {
    if (this.destroyed) {
      channel.close();
      return;
    }
    this.channel = channel;
    channel.onData = (data) => {
      this.owed += data.length;
      if (this.push(Buffer.from(data))) this.repay();
    };
    channel.onDrain = () => {
      const drained = this.drained;
      this.drained = undefined;
      drained?.();
    };
    channel.onClose = () => {
      this.drained?.(new Error("the portal channel closed"));
      this.drained = undefined;
      this.push(null);
    };
    for (const { chunk, callback } of this.writes.splice(0)) {
      this._write(chunk, "binary", callback);
    }
  }

  private repay(): void {
    if (this.owed > 0 && this.channel && !this.channel.closed) {
      this.channel.credit(this.owed);
    }
    this.owed = 0;
  }

  override _read(): void {
    this.repay();
  }

  override _write(
    chunk: Uint8Array,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const channel = this.channel;
    if (!channel) {
      this.writes.push({ chunk, callback });
      return;
    }
    if (channel.closed) {
      callback(new Error("the portal channel closed"));
      return;
    }
    channel.write(new Uint8Array(chunk));
    if (channel.bufferedBytes === 0) callback();
    else this.drained = (error) => callback(error);
  }

  override _final(callback: (error?: Error | null) => void): void {
    callback();
  }

  override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    clearTimeout(this.idleTimer);
    // An open that still waits for a portal slot leaves the queue.
    this.abort.abort();
    this.channel?.close();
    for (const write of this.writes.splice(0)) {
      write.callback(new Error("the portal socket closed"));
    }
    // The agent forgets a socket only on its `close`, one tick later, and
    // until then `addRequest` can give this destroyed socket from its free
    // list to a new request. That request then waits forever, because it
    // missed the `close` (#966). `agentRemove` takes the socket out of the
    // agent now.
    this.emit("agentRemove");
    callback(error);
  }

  // node:http calls these on a socket. A channel has nothing to set.
  setKeepAlive() {
    return this;
  }
  setNoDelay() {
    return this;
  }
  setTimeout() {
    return this;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}

/** The user of a valid portal session (see `Portals.user`). */
interface PortalUser {
  userId: string;
  /** The web session of the portal session. */
  sessionId: string;
  member: boolean;
}

export class Portals {
  /** The portal listener. A `node:http` server, for raw WebSocket upgrades. */
  readonly server: http.Server;
  private readonly domain: string;
  /** One keep-alive agent per husk and port, while it has a socket. */
  private readonly agents = new Map<
    string,
    { agent: http.Agent; sockets: number }
  >();
  /** The open portal sockets of each husk. */
  private readonly sockets = new Map<string, Set<ChannelSocket>>();
  /** Husk starts that portal page loads sent, by thread. */
  private readonly starts = new Map<string, Promise<StartOutcome>>();
  /**
   * For each husk with an open that waits for a portal slot, the timer that
   * looks for an idle socket to close. It stops when no open waits.
   */
  private readonly releaseTimers = new Map<
    string,
    ReturnType<typeof setInterval>
  >();

  constructor(private readonly deps: PortalsDeps) {
    this.domain = deps.config.portalDomain.replace(/^\*\./, "").toLowerCase();
    deps.hub.onPortalWait = (huskId) => this.portalWait(huskId);
    this.server = http.createServer((req, res) => {
      const started = performance.now();
      res.on("finish", () =>
        // Log no path or query: they can hold the one-time code.
        deps.log.info("portal request", {
          method: req.method,
          status: res.statusCode,
          ms: Math.round(performance.now() - started),
        }),
      );
      this.request(req, res).catch((error) => {
        deps.log.error("portal request failed", { error });
        if (!res.headersSent) {
          sendPage(res, {
            status: 500,
            title: "Something went wrong",
            text: "The control plane could not serve this portal request.",
          });
        } else res.destroy();
      });
    });
    this.server.on("upgrade", (req, socket, head) => {
      this.upgrade(req, socket, head).catch((error) => {
        deps.log.error("portal upgrade failed", { error });
        socket.destroy();
      });
    });
  }

  hostFor(threadId: string, port: number | typeof PORTAL_URL_PORT): string {
    return `${threadId}-p${port}.${this.domain}`;
  }

  /**
   * The thread's portal URL pattern for `env.response` (#162), from
   * `hostFor`, so it gives the same URLs as `view`. Null when portals are
   * off: the last label of `PORTAL_DOMAIN` is `invalid` (RFC 6761), as in
   * `PORTALS_OFF` in `deploy/lib.sh`. Also null, with a log line, for a
   * domain that `PortalUrlPatternSchema` refuses, such as a Unicode domain.
   */
  urlPattern(threadId: string): PortalUrlPattern | null {
    if (this.domain.split(".").at(-1) === "invalid") return null;
    const pattern = `https://${this.hostFor(threadId, PORTAL_URL_PORT)}/`;
    if (PortalUrlPatternSchema.safeParse(pattern).success) return pattern;
    this.deps.log.warn("no portal URL pattern for husks", {
      reason: "PORTAL_DOMAIN does not give a canonical portal URL",
      portalDomain: this.domain,
    });
    return null;
  }

  /** The portal of a `Host` header or a name, if it has the portal form. */
  parseHost(value: string | null | undefined): PortalTarget | undefined {
    if (!value) return undefined;
    const host = value.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
    const suffix = `.${this.domain}`;
    if (!host.endsWith(suffix)) return undefined;
    const match = LABEL.exec(host.slice(0, -suffix.length));
    if (!match) return undefined;
    const port = Number(match[2]);
    if (port > 65535) return undefined;
    return { host, threadId: match[1] as string, port };
  }

  /**
   * The portals of a thread that the user can read, in port order: `GET
   * /api/threads/:id/portals` and the MCP tool `list_portals`. To open one,
   * the user must be able to write the thread (#718).
   */
  async list(userId: string, threadId: string): Promise<Portal[]> {
    const { row: thread } = await usableThread(
      this.deps.db,
      userId,
      threadId,
      "read",
    );
    const rows = await this.deps.db.query(
      "SELECT * FROM portals WHERE thread_id = $1 ORDER BY port",
      [thread.id],
    );
    return rows.map((row) => this.view(row));
  }

  /** The browser API routes. */
  routes(): Route[] {
    const { db } = this.deps;
    const userOf = (ctx: { auth?: { user: { id: string } } }) =>
      ctx.auth?.user.id as string;
    return [
      {
        method: "GET",
        pattern: "/api/threads/:id/portals",
        access: ["active"],
        handler: async (ctx) =>
          json({
            portals: await this.list(userOf(ctx), ctx.params.id as string),
          } satisfies PortalListResponse),
      },
      {
        method: "POST",
        pattern: "/api/threads/:id/portals",
        access: ["active"],
        handler: async (ctx) => {
          // The port is checked here, so that a bad one gets invalid-port.
          const input = await body(
            ctx,
            AddPortalRequestSchema.extend({ port: z.unknown() }),
          );
          const checked = PortalPortSchema.safeParse(input.port);
          if (!checked.success) {
            throw new HttpError(
              "invalid-port",
              "The port must be a whole number from 1 to 65535.",
            );
          }
          const port = checked.data;
          const { row: thread } = await usableThread(
            db,
            userOf(ctx),
            ctx.params.id as string,
          );
          const { row, created } = await db.transaction(async (tx) => {
            // One registration of a thread at a time, so the limit holds.
            const locked = await one(
              tx,
              "SELECT deleted_at FROM threads WHERE id = $1 FOR UPDATE",
              [thread.id],
            );
            // A delete takes the same row lock (#717).
            if (locked?.deleted_at) throw threadDeleted();
            const found = await one(
              tx,
              "SELECT * FROM portals WHERE thread_id = $1 AND port = $2",
              [thread.id, port],
            );
            if (found) return { row: found, created: false };
            const count = await one(
              tx,
              "SELECT count(*)::int AS n FROM portals WHERE thread_id = $1",
              [thread.id],
            );
            if (Number(count?.n) >= MAX_PORTALS) {
              throw new HttpError(
                "portal-limit",
                `A thread can have at most ${MAX_PORTALS} portals. Delete one first.`,
              );
            }
            const inserted = await one(
              tx,
              `INSERT INTO portals (thread_id, port, created_by, created_at)
               VALUES ($1, $2, $3, $4) RETURNING *`,
              [thread.id, port, userOf(ctx), this.deps.now()],
            );
            return { row: inserted as Row, created: true };
          });
          return json(
            { portal: this.view(row) } satisfies PortalResponse,
            created ? 201 : 200,
          );
        },
      },
      {
        method: "DELETE",
        pattern: "/api/threads/:id/portals/:port",
        access: ["active"],
        handler: async (ctx) => {
          const { row: thread } = await usableThread(
            db,
            userOf(ctx),
            ctx.params.id as string,
          );
          // A port that is not registered is already gone: 204 as well.
          const port = ctx.params.port as string;
          if (!/^[0-9]{1,5}$/.test(port)) return noContent();
          await db.query(
            "DELETE FROM portals WHERE thread_id = $1 AND port = $2",
            [thread.id, Number(port)],
          );
          await db.query(
            "DELETE FROM portal_sessions WHERE thread_id = $1 AND port = $2",
            [thread.id, Number(port)],
          );
          return noContent();
        },
      },
      {
        // Public, because without a session it sends the person to log in.
        method: "GET",
        pattern: "/api/portals/authorize",
        access: "public",
        handler: async (ctx) => {
          const target = this.parseHost(ctx.url.searchParams.get("host"));
          const path = safePath(ctx.url.searchParams.get("path"));
          if (ctx.auth?.session.stage !== "active") {
            const back = `${ctx.url.pathname}${ctx.url.search}`;
            return redirect(
              `${this.deps.config.webOrigin}/?next=${encodeURIComponent(back)}`,
            );
          }
          if (!target) throw notFound();
          // Opening a portal is a write (#718).
          await usableThread(db, ctx.auth.user.id, target.threadId);
          if (!(await this.registered(target))) throw notFound();
          const code = randomToken(32);
          await this.deps.kv.set(
            codeKey(code),
            JSON.stringify({
              userId: ctx.auth.user.id,
              sessionId: ctx.auth.session.id,
              host: target.host,
            }),
            CODE_TTL_SECONDS,
          );
          return redirect(
            `https://${target.host}/__hd/auth?code=${code}&path=${encodeURIComponent(path)}`,
          );
        },
      },
    ];
  }

  /** The internal listener: Caddy's certificate check and the mDNS name list. */
  readonly internal = {
    fetch: async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/tls-ask") {
        const target = this.parseHost(url.searchParams.get("domain"));
        const ok = target !== undefined && (await this.registered(target));
        return new Response(null, { status: ok ? 200 : 404 });
      }
      if (req.method === "GET" && url.pathname === "/portal-names") {
        const rows = await this.deps.db.query(
          `SELECT p.thread_id, p.port FROM portals p JOIN threads t ON t.id = p.thread_id
           WHERE t.deleted_at IS NULL ORDER BY p.thread_id, p.port`,
        );
        const names = rows.map(
          (row) =>
            `${this.hostFor(row.thread_id as string, Number(row.port))}\n`,
        );
        return new Response(names.join(""), {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response("Not found", { status: 404 });
    },
  };

  close(): void {
    for (const timer of this.releaseTimers.values()) clearInterval(timer);
    this.releaseTimers.clear();
    // Each destroyed socket leaves its agent at once (`agentRemove`). The
    // agent's `destroy` loops over its own lists by index, so it would skip
    // every second socket. Thus destroy the sockets from a copy first.
    for (const set of this.sockets.values()) {
      for (const socket of [...set]) socket.destroy();
    }
    for (const { agent } of this.agents.values()) agent.destroy();
    this.agents.clear();
    this.server.close();
    this.server.closeAllConnections();
  }

  /**
   * Registers the port of each service with a portal entry (#161), with the
   * service's title, within MAX_PORTALS. A port that is registered already
   * only takes the service's title. The URL never comes from the husk.
   */
  async registerServices(
    threadId: string,
    services: ServiceStatus[],
  ): Promise<void> {
    const wanted = services.filter((s) => s.portal && s.port !== null);
    if (wanted.length === 0) return;
    try {
      await this.deps.db.transaction(async (tx) => {
        // One registration of a thread at a time, so the limit holds.
        await tx.query("SELECT id FROM threads WHERE id = $1 FOR UPDATE", [
          threadId,
        ]);
        const rows = await tx.query(
          "SELECT port, title FROM portals WHERE thread_id = $1",
          [threadId],
        );
        const titles = new Map(rows.map((r) => [Number(r.port), r.title]));
        for (const service of wanted) {
          const port = service.port as number;
          const title = service.portal?.title as string;
          if (titles.has(port)) {
            if (titles.get(port) !== title) {
              await tx.query(
                "UPDATE portals SET title = $3 WHERE thread_id = $1 AND port = $2",
                [threadId, port, title],
              );
              titles.set(port, title);
            }
            continue;
          }
          if (titles.size >= MAX_PORTALS) {
            this.deps.log.warn("service portal not registered: portal limit", {
              threadId,
              service: service.name,
              port,
              limit: MAX_PORTALS,
            });
            continue;
          }
          await tx.query(
            `INSERT INTO portals (thread_id, port, title, created_at)
             VALUES ($1, $2, $3, $4)`,
            [threadId, port, title, this.deps.now()],
          );
          titles.set(port, title);
        }
      });
    } catch (error) {
      this.deps.log.error("service portal registration failed", {
        threadId,
        error,
      });
    }
  }

  private view(row: Row): Portal {
    const port = Number(row.port);
    return {
      port,
      url: `https://${this.hostFor(row.thread_id as string, port)}/`,
      title: (row.title as string | null) ?? null,
      createdBy: (row.created_by as string | null) ?? null,
      createdAt: new Date(row.created_at as string).toISOString(),
    };
  }

  private async registered(target: PortalTarget): Promise<boolean> {
    return (
      (await one(
        this.deps.db,
        `SELECT 1 FROM portals p JOIN threads t ON t.id = p.thread_id
         WHERE p.thread_id = $1 AND p.port = $2 AND t.deleted_at IS NULL`,
        [target.threadId, target.port],
      )) !== undefined
    );
  }

  /** The SQL condition for a web session that still works, with $1 = now. */
  private liveSession(now: Date): [string, Date[]] {
    return [
      `s.revoked_at IS NULL AND s.stage = 'active' AND s.expires_at > $1
       AND s.last_used_at > $2`,
      [now, new Date(now.getTime() - SESSION_IDLE_MS)],
    ];
  }

  /**
   * The user of the request's portal session, if the portal session, its web
   * session, the user's write access to the thread (a member, or any user
   * of a `public-read-write` thread, #718), and the portal are all still
   * valid.
   */
  private async user(
    req: http.IncomingMessage,
    target: PortalTarget,
  ): Promise<PortalUser | undefined> {
    const token = parseCookies(req.headers.cookie ?? null)[PORTAL_COOKIE];
    if (!token) return undefined;
    const [live, params] = this.liveSession(this.deps.now());
    const row = await one(
      this.deps.db,
      `SELECT s.user_id, s.id AS session_id,
         EXISTS (SELECT 1 FROM thread_members m
                 WHERE m.thread_id = t.id AND m.user_id = s.user_id) AS is_member
       FROM portal_sessions ps
       JOIN sessions s ON s.id = ps.session_id
       JOIN threads t ON t.id = ps.thread_id
       JOIN portals p ON p.thread_id = ps.thread_id AND p.port = ps.port
       WHERE ${live} AND ps.token_hash = $3 AND ps.thread_id = $4 AND ps.port = $5
         AND t.deleted_at IS NULL AND ${canWriteSql("t", "s.user_id")}`,
      [...params, sha256(token), target.threadId, target.port],
    );
    return (
      row && {
        userId: row.user_id as string,
        sessionId: row.session_id as string,
        member: row.is_member === true,
      }
    );
  }

  /** The checks every portal request and upgrade passes first. */
  private async gate(
    req: http.IncomingMessage,
  ): Promise<
    | { target: PortalTarget; pathname: string }
    | { status: number; text: string }
  > {
    const target = this.parseHost(req.headers.host);
    if (!target) return { status: 404, text: "This is not a portal." };
    // Only another portal sends same-site (DNS mode); never trust it.
    if (req.headers["sec-fetch-site"] === "same-site") {
      return {
        status: 403,
        text: "A page on another portal may not call this portal.",
      };
    }
    if (!req.url?.startsWith("/")) {
      return { status: 400, text: "The request has no valid path." };
    }
    return { target, pathname: new URL(req.url, "https://portal").pathname };
  }

  private async request(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const gate = await this.gate(req);
    if ("status" in gate) {
      sendPage(res, { ...gate, title: http.STATUS_CODES[gate.status] ?? "" });
      return;
    }
    const { target, pathname } = gate;
    if (pathname === "/__hd/auth" && req.method === "GET") {
      await this.exchange(req, res, target);
      return;
    }
    if (RESERVED.test(pathname)) {
      sendPage(res, {
        status: 404,
        title: "Not found",
        text: "Paths that start with /__hd/ belong to the portal.",
      });
      return;
    }
    const userId = (await this.user(req, target))?.userId;
    if (!userId) {
      res.writeHead(302, {
        location: `${this.deps.config.webOrigin}/api/portals/authorize?host=${encodeURIComponent(target.host)}&path=${encodeURIComponent(req.url as string)}`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      res.end();
      return;
    }
    const dest = req.headers["sec-fetch-dest"];
    const husk = await this.ready(
      target,
      userId,
      dest === undefined || dest === "document",
    );
    if ("status" in husk) {
      sendPage(res, husk);
      return;
    }
    const proxyReq = http.request({
      agent: this.agentFor(husk.hostId, husk.huskId, target.port),
      method: req.method,
      path: req.url,
      headers: this.forwardHeaders(req, target),
    });
    proxyReq.on("response", (up) => {
      res.writeHead(
        up.statusCode ?? 502,
        up.statusMessage,
        responseHeaders(up.headers),
      );
      up.pipe(res);
    });
    proxyReq.on("error", (error) => {
      if (res.headersSent) res.destroy();
      else if (error instanceof PortalBusyError) sendPage(res, BUSY_PAGE);
      else sendPage(res, this.noServer(target, husk.huskId));
    });
    res.on("close", () => {
      if (!res.writableFinished) proxyReq.destroy();
    });
    req.pipe(proxyReq);
  }

  /**
   * The page when nothing answers on the port. If the husk's latest services
   * report has a service on the port, the page shows its name and state.
   */
  private noServer(target: PortalTarget, huskId: string): Page {
    const service = this.deps.huskServices
      .latest(huskId)
      ?.services.find((s) => s.port === target.port);
    if (service) {
      const starting = service.state === "starting";
      return {
        status: starting ? 503 : 502,
        title: `The service ${service.name} is ${service.state}`,
        text: [
          SERVICE_STATE_TEXT[service.state],
          service.message && `The husk says: ${service.message}`,
        ]
          .filter(Boolean)
          .join(" "),
        refresh: starting,
      };
    }
    return {
      status: 502,
      title: "Nothing answers on this port",
      text: `No server in the husk answered on port ${target.port}. Start it, then load this page again.`,
    };
  }

  /** `/__hd/auth`: exchanges a one-time code for a portal session. */
  private async exchange(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    target: PortalTarget,
  ): Promise<void> {
    const url = new URL(req.url as string, "https://portal");
    const code = url.searchParams.get("code");
    const expired: Page = {
      status: 400,
      title: "This login link does not work",
      text: "It expired, or it was already used. Open the portal link again.",
    };
    // Deleted as it is read, so a code works one time only.
    const text = code ? await this.deps.kv.take(codeKey(code)) : null;
    if (!text) return sendPage(res, expired);
    const record = JSON.parse(text) as {
      userId: string;
      sessionId: string;
      host: string;
    };
    if (record.host !== target.host) return sendPage(res, expired);
    const [live, params] = this.liveSession(this.deps.now());
    const allowed = await one(
      this.deps.db,
      `SELECT 1 FROM sessions s
       JOIN threads t ON t.id = $4
       JOIN portals p ON p.thread_id = t.id AND p.port = $5
       WHERE ${live} AND s.id = $3 AND s.user_id = $6 AND t.deleted_at IS NULL
         AND ${canWriteSql("t", "s.user_id")}`,
      [
        ...params,
        record.sessionId,
        target.threadId,
        target.port,
        record.userId,
      ],
    );
    if (!allowed) return sendPage(res, expired);
    const token = randomToken(32);
    await this.deps.db.query(
      `INSERT INTO portal_sessions (id, token_hash, session_id, thread_id, port, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        crypto.randomUUID(),
        sha256(token),
        record.sessionId,
        target.threadId,
        target.port,
        this.deps.now(),
      ],
    );
    res.writeHead(302, {
      location: portalUrl(target.host, url.searchParams.get("path")),
      "set-cookie": hostCookie(PORTAL_COOKIE, token),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
    res.end();
  }

  /**
   * The running husk to send the request to, or the page to show. Only a
   * page load wakes a paused or stopped husk, or starts one for a thread
   * with none. Each request to a running husk counts as an interaction.
   */
  private async ready(
    target: PortalTarget,
    userId: string,
    pageLoad: boolean,
  ): Promise<{ huskId: string; hostId: string } | Page> {
    const { threadId } = target;
    const husks = this.deps.turns.husks;
    const husk = await one(
      this.deps.db,
      // A subthread's portal uses its owner's husk (#613).
      `SELECT id, host_id, state FROM husks WHERE id = (${currentHuskId("$1")})`,
      [threadId],
    );
    if (husk?.state === "running" && husk.host_id) {
      await husks.touch(threadId, true);
      return { huskId: husk.id as string, hostId: husk.host_id as string };
    }
    if (!pageLoad) {
      return {
        status: 503,
        title: "The husk is not running",
        text: "Load the page to start the husk.",
      };
    }
    if (husk?.state === "paused" || husk?.state === "stopped") {
      const awake = await husks.ensureAwake(threadId);
      if (awake) {
        await husks.touch(threadId, true);
        return awake;
      }
      return {
        status: 503,
        title: "Waking the husk…",
        text: "The husk does not run yet. This page loads again by itself.",
        refresh: true,
      };
    }
    let start = this.starts.get(threadId);
    if (!start) {
      const started = this.deps.turns
        .startHusk(threadId, userId)
        .catch((error): StartOutcome => {
          this.deps.log.error("portal husk start failed", { threadId, error });
          return { error: "The control plane could not start it." };
        });
      start = started;
      this.starts.set(threadId, started);
      void started.then(() => {
        if (this.starts.get(threadId) === started) this.starts.delete(threadId);
      });
    }
    const outcome = await Promise.race([
      start,
      Bun.sleep(this.deps.startWaitMs ?? START_WAIT_MS).then(() => undefined),
    ]);
    // A quick start serves the page at once.
    if (outcome === "running") return this.ready(target, userId, false);
    return startPage(outcome);
  }

  /**
   * The keep-alive agent of a husk and port. It opens at most
   * MAX_PORTAL_CHANNELS sockets, so a request above that waits for a socket
   * that a finished request frees. The map forgets an agent when its last
   * socket closes, as when the husk or the portal goes away.
   */
  private agentFor(hostId: string, huskId: string, port: number): http.Agent {
    const key = `${hostId}/${huskId}/${port}`;
    const found = this.agents.get(key);
    if (found) return found.agent;
    const entry = {
      agent: new http.Agent({
        keepAlive: true,
        maxSockets: MAX_PORTAL_CHANNELS,
      }),
      sockets: 0,
    };
    (
      entry.agent as unknown as { createConnection: () => Duplex }
    ).createConnection = () => {
      const socket = this.connect(hostId, huskId, port);
      socket.isIdle = () =>
        Object.values(entry.agent.freeSockets).some((free) =>
          free?.includes(socket as never),
        );
      entry.sockets++;
      socket.on("close", () => {
        entry.sockets--;
        if (entry.sockets === 0 && this.agents.get(key) === entry) {
          this.agents.delete(key);
          entry.agent.destroy();
        }
      });
      return socket;
    };
    this.agents.set(key, entry);
    return entry.agent;
  }

  /**
   * An open of the husk waits for a portal slot. Closes an idle socket now,
   * and again every RELEASE_IDLE_MS while an open of the husk waits, so that
   * a missed look at `free` does not keep the open waiting (#886).
   */
  private portalWait(huskId: string): void {
    this.releaseIdle(huskId);
    if (this.releaseTimers.has(huskId)) return;
    const timer = setInterval(() => {
      if (!this.deps.hub.portalWaiting(huskId)) {
        clearInterval(timer);
        this.releaseTimers.delete(huskId);
        return;
      }
      this.releaseIdle(huskId);
    }, RELEASE_IDLE_MS);
    this.releaseTimers.set(huskId, timer);
  }

  /**
   * Closes one idle keep-alive socket of the husk, of any port, so that an
   * open that waits for a portal slot gets its slot.
   */
  private releaseIdle(huskId: string): void {
    for (const socket of this.sockets.get(huskId) ?? []) {
      if (socket.isIdle()) {
        socket.destroy();
        return;
      }
    }
  }

  /**
   * A new portal socket. The 32 slots of a husk are shared by every port
   * and WebSocket. While an open waits for a slot, a socket that goes idle
   * closes at once, and the hub's `onPortalWait` closes one that is idle.
   */
  private connect(hostId: string, huskId: string, port: number): ChannelSocket {
    let set = this.sockets.get(huskId);
    const socket = new ChannelSocket(
      (signal) => this.deps.hub.openPortal(hostId, huskId, port, signal),
      this.deps.log,
    );
    socket.onIdle = () => {
      if (this.deps.hub.portalWaiting(huskId) && socket.isIdle()) {
        socket.destroy();
      }
    };
    if (!set) {
      set = new Set();
      this.sockets.set(huskId, set);
    }
    const sockets = set;
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      if (sockets.size === 0 && this.sockets.get(huskId) === sockets) {
        this.sockets.delete(huskId);
      }
    });
    return socket;
  }

  /**
   * The browser's headers for the husk: the public portal name in `Host`,
   * the forwarded headers, and no portal cookie.
   */
  private forwardHeaders(
    req: http.IncomingMessage,
    target: PortalTarget,
  ): Record<string, string | string[]> {
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP_BY_HOP.has(name)) continue;
      if (name === "cookie" || name === "forwarded") continue;
      if (name.startsWith("x-forwarded-")) continue;
      headers[name] = value;
    }
    const cookie = (req.headers.cookie ?? "")
      .split(";")
      .filter((pair) => pair.trim() !== "" && !isPortalCookie(pair))
      .map((pair) => pair.trim())
      .join("; ");
    if (cookie) headers.cookie = cookie;
    const forwardedFor = req.headers["x-forwarded-for"];
    const last =
      typeof forwardedFor === "string"
        ? forwardedFor.split(",").at(-1)?.trim()
        : undefined;
    headers.host = target.host;
    headers["x-forwarded-host"] = target.host;
    headers["x-forwarded-proto"] = "https";
    headers["x-forwarded-for"] =
      (this.deps.config.trustProxy && last) || req.socket.remoteAddress || "";
    return headers;
  }

  /** A WebSocket upgrade: the same checks, then bytes both ways. */
  private async upgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const refuse = (status: number, text: string) => {
      socket.end(
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n${text}`,
      );
    };
    socket.on("error", () => socket.destroy());
    const gate = await this.gate(req);
    if ("status" in gate) return refuse(gate.status, gate.text);
    const { target, pathname } = gate;
    if (RESERVED.test(pathname)) {
      return refuse(404, "Paths that start with /__hd/ belong to the portal.");
    }
    const login = () => refuse(401, "Load the portal page first to log in.");
    const user = await this.user(req, target);
    if (!user) return login();
    await this.deps.socketHooks?.afterCheck?.(
      "portal",
      target.threadId,
      user.userId,
    );
    // The socket closes when the user loses write access, as a terminal does
    // (#753). It relays raw bytes, so it ends with no close frame.
    const subscriber: Subscriber = {
      userId: user.userId,
      sessionId: user.sessionId,
      member: user.member,
      close: () => socket.destroy(),
    };
    const unsubscribe = this.deps.events.subscribe(target.threadId, subscriber);
    socket.on("close", unsubscribe);
    // A socket that closed in the gap already had its close event.
    if (socket.destroyed) {
      unsubscribe();
      return;
    }
    // A loss of access between the check and the subscribe closed no socket.
    const again = await this.user(req, target);
    if (!again) return login();
    subscriber.member = again.member;
    const husk = await this.ready(target, user.userId, false);
    if ("status" in husk) return refuse(husk.status, husk.text);
    if (socket.destroyed) return;
    const channel = this.connect(husk.hostId, husk.huskId, target.port);
    const headers = this.forwardHeaders(req, target);
    headers.connection = "Upgrade";
    if (req.headers.upgrade) headers.upgrade = req.headers.upgrade;
    const proxyReq = http.request({
      createConnection: () => channel,
      method: req.method,
      path: req.url,
      headers,
    } as http.RequestOptions);
    const writeHead = (up: http.IncomingMessage, upgraded: boolean) => {
      const lines = [`HTTP/1.1 ${up.statusCode} ${up.statusMessage ?? ""}`];
      const out = responseHeaders(up.headers, upgraded);
      if (!upgraded) out.connection = "close";
      for (const [name, value] of Object.entries(out)) {
        for (const item of Array.isArray(value) ? value : [value]) {
          lines.push(`${name}: ${item}`);
        }
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    };
    proxyReq.on("upgrade", (up, upSocket: Duplex, upHead: Buffer) => {
      writeHead(up, true);
      if (upHead.length > 0) socket.write(upHead);
      if (head.length > 0) upSocket.write(head);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
      upSocket.on("error", () => socket.destroy());
      upSocket.on("close", () => socket.destroy());
      socket.on("close", () => upSocket.destroy());
    });
    proxyReq.on("response", (up) => {
      writeHead(up, false);
      up.pipe(socket);
    });
    proxyReq.on("error", () => {
      const page = this.noServer(target, husk.huskId);
      refuse(page.status, page.text);
    });
    socket.on("close", () => proxyReq.destroy());
    proxyReq.end();
  }
}

/** What each service state means on the page for a port with no answer. */
const SERVICE_STATE_TEXT: Record<ServiceState, string> = {
  stopped: "The service does not run in the husk.",
  starting: "The service starts now. This page loads again by itself.",
  ready:
    "The husk reported the service as ready, but nothing answered. Load the page again.",
  unhealthy: "The service runs, but its health check fails.",
  failed: "The service stopped, and the husk does not restart it.",
};

const BUSY_PAGE: Page = {
  status: 503,
  title: "The husk is busy",
  text: "Too many connections to this husk are open. Load the page again soon.",
};

/**
 * The URL of a safe path on a portal host, with percent-encoding, so that a
 * character outside Latin-1 cannot break the Location header.
 */
export function portalUrl(host: string, path: string | null): string {
  const url = new URL(safePath(path), `https://${host}`);
  return url.host === host ? url.href : `https://${host}/`;
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

/** The page a page load shows while the thread's husk starts. */
function startPage(outcome: StartOutcome | undefined): Page {
  const wait = (text: string): Page => ({
    status: 503,
    title: "Starting a husk now…",
    text,
    refresh: true,
  });
  if (outcome === undefined || outcome === "running") {
    return wait("This page loads again by itself when the husk runs.");
  }
  if (outcome === "cap") {
    return wait(
      "You have your cap of running turns. The husk starts when one of your turns ends.",
    );
  }
  if (outcome === "room") {
    return wait("No host has room for the husk now. The page tries again.");
  }
  if (outcome === "template") {
    return wait(
      "The project's setup template builds now. The husk starts when it is ready.",
    );
  }
  return {
    status: 502,
    title: "The husk did not start",
    text: `${outcome.error} Load the page again to try again.`,
  };
}
