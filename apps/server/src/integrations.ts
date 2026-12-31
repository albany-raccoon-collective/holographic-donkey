import {
  type HuskMcp,
  type HuskMcpResult,
  type IntegrationName,
  IntegrationNameSchema,
  type JsonRpcResponse,
  JsonRpcResponseSchema,
} from "@holographic-donkey/protocol";
import { z } from "zod";
import type { AuditLog } from "./audit.ts";
import type { IntegrationsConfig } from "./config.ts";
import { randomToken, type SecretBox, sha256 } from "./crypto.ts";
import { type Db, one } from "./db.ts";
import type { Discord } from "./discord.ts";
import type { Logger } from "./log.ts";

// The integration gateway (#495, #491 I1 A1). A husk calls an integration
// with `hd-mcp --server <name>`, and the host agent sends each JSON-RPC
// message as `husk.mcp` with that server name. The control plane sends the
// message on to the integration's own MCP server, with the OAuth grant of
// the sender of the call's running turn (#491 I2 A). No other grant is used,
// also not as a fallback.
//
// No grant value leaves this module: not into an answer to a husk, not into
// a log, an audit row, a turn event, or an error text. Grants are sealed at
// rest with the server's SecretBox, as the Anthropic credential is.
//
// Notion (#495) uses dynamic client registration with
// a redirect URI on the WEB_ORIGIN host, and one client for each issuer and
// redirect URI. Notion rotates the refresh token at each refresh, and a
// reuse of an old refresh token can end the grant. So one refresh of a grant
// runs at a time: it holds the grant row FOR UPDATE, and it stores the new
// access token and the new refresh token in one transaction. `invalid_grant`
// ends the grant, and the gateway never tries that refresh again.
//
// Amp (#979) has no dynamic client registration. Its client is the client ID
// metadata document (CIMD) at `OAUTH_CLIENT_ID_URL`: a public client with
// PKCE S256 and no secret, and the `client_id` is that URL. So Amp has no
// row in `integration_clients`. The sign-in asks for `openid
// offline_access`, and the callback must have `iss`. Each other step is the
// same as for Notion.

type Answer = HuskMcpResult["response"];
type Message = HuskMcp["message"];

/** The text of the JSON-RPC error for an integration that this server does not serve (#920). */
export const INTEGRATION_NOT_AVAILABLE = "integration not available";

/** The JSON-RPC error code of `INTEGRATION_NOT_AVAILABLE`: "Method not found". */
export const INTEGRATION_NOT_AVAILABLE_CODE = -32601;

/** The JSON-RPC error code when the sender has no usable grant. */
export const NOT_CONNECTED_CODE = -32001;

/** The JSON-RPC error code when the upstream server could not answer. */
export const UPSTREAM_FAILED_CODE = -32002;

/** The JSON-RPC error code of a method that read-only mode refuses. */
export const READ_ONLY_METHOD_CODE = -32601;

/**
 * The Notion tools that read-only mode shows and runs (#491 I4). Each other
 * tool, also a new upstream tool, is hidden and refused.
 */
export const NOTION_READ_TOOLS: readonly string[] = [
  "notion-search",
  "notion-fetch",
  "notion-get-comments",
  "notion-get-teams",
  "notion-get-users",
  "notion-get-user",
  "notion-get-self",
];

/**
 * The Amp tools that read-only mode shows and runs (#979, #1022). The source
 * is the Amp tool description, read 2026-12-31 (#1022). Only `orbs` reads and
 * changes nothing. `puck` and `new_puck_conversation` stay refused.
 */
export const AMP_READ_TOOLS: readonly string[] = ["orbs"];

/** The read list of each integration that a user connects. */
const READ_TOOLS: Record<string, readonly string[]> = {
  notion: NOTION_READ_TOOLS,
  amp: AMP_READ_TOOLS,
};

/** The OAuth scopes of the sign-in, for an integration that needs them. */
export const SIGN_IN_SCOPES: Record<string, string> = {
  amp: "openid offline_access",
};

/**
 * The MCP methods that read-only mode sends on. `tools/call` goes on only
 * for a tool on the read list. Each notification goes on.
 */
const READ_ONLY_METHODS = new Set([
  "initialize",
  "ping",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "prompts/list",
  "prompts/get",
  "completion/complete",
  "logging/setLevel",
]);

/** The integrations that a user connects with OAuth, in list order. */
export const USER_INTEGRATIONS = ["notion", "amp"] as const;

/** A grant is refreshed when its access token expires in less than this. */
export const REFRESH_MARGIN_MS = 5 * 60_000;

/** The life of an access token whose token response has no `expires_in`. */
export const DEFAULT_ACCESS_LIFE_MS = 60 * 60_000;

/** How long a pending sign-in stays valid. */
export const SIGN_IN_LIFE_MS = 10 * 60_000;

/** How long an upstream MCP session stays known after its last use. */
export const SESSION_IDLE_MS = 60 * 60_000;

/** The largest upstream answer, in bytes. */
export const MAX_UPSTREAM_BYTES = 1024 * 1024;

/** The limit of one request to an OAuth server. */
const OAUTH_TIMEOUT_MS = 15_000;

/** The limit of one request to an upstream MCP server. */
export const MCP_TIMEOUT_MS = 55_000;

/** The `client_name` of the dynamic client registration. */
export const CLIENT_NAME = "Holographic Donkey";

/** The state of one user's integration, as `GET /api/integrations` gives it. */
export type GrantState = "not-connected" | "connected" | "needs-sign-in";

export interface IntegrationView {
  name: (typeof USER_INTEGRATIONS)[number];
  /** True if this server serves the integration. */
  available: boolean;
  state: GrantState;
  connectedAt: string | null;
  lastUsedAt: string | null;
  /** Why the integration is off: a bad setting (#1024). Never a value. */
  problem?: string;
}

/** Discord in `GET /api/integrations` (#496): no state for each user. */
export interface DiscordView {
  name: "discord";
  /** True if an admin set the bot token. */
  available: boolean;
}

export interface ProjectIntegration {
  name: IntegrationName;
  /** False is read-only mode (#491 I4). */
  write: boolean;
}

/** The result of a sign-in callback, for the redirect to the web UI. */
export type CallbackResult = "connected" | "denied" | "failed";

/** The turn of one gateway call: its sender is the only grant owner used. */
export interface GatewayCaller {
  userId: string;
  threadId: string;
  turnId: string;
  huskId: string;
}

/** An error whose text is safe to show: it never holds a value. */
export class IntegrationError extends Error {
  override name = "IntegrationError";
}

const MetadataUrl = z.string().url();

const ProtectedResourceSchema = z.object({
  resource: z.string().optional(),
  authorization_servers: z.array(MetadataUrl).min(1),
});

const AuthServerSchema = z.object({
  issuer: MetadataUrl,
  authorization_endpoint: MetadataUrl,
  token_endpoint: MetadataUrl,
  registration_endpoint: MetadataUrl.optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
  client_id_metadata_document_supported: z.boolean().optional(),
});

interface AuthServer {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  issParameter: boolean;
  cimd: boolean;
}

const ClientSchema = z.object({
  client_id: z.string().min(1),
  client_secret: z.string().min(1).optional(),
});
type Client = z.infer<typeof ClientSchema>;

const TokenSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().refine((type) => type.toLowerCase() === "bearer"),
  expires_in: z.number().positive().optional(),
  refresh_token: z.string().min(1).optional(),
});
type Tokens = z.infer<typeof TokenSchema>;

/** The `error` of a token response, only if it is a plain OAuth error code. */
const OAuthErrorSchema = z.object({
  error: z.string().regex(/^[a-z_]{1,64}$/),
});

type TokenOutcome =
  | { kind: "ok"; tokens: Tokens }
  | { kind: "invalid-grant" }
  | { kind: "failed"; status: number | null; error?: string };

interface GrantRow {
  user_id: string;
  integration: string;
  issuer: string;
  redirect_uri: string;
  state: "connected" | "needs-sign-in";
  access_sealed: string | null;
  refresh_sealed: string | null;
  access_expires_at: Date | string | null;
}

type Access =
  | { kind: "ok"; token: string; sealed: string; refresh: string | null }
  | { kind: "not-connected" }
  | { kind: "needs-sign-in" }
  | { kind: "failed" };

interface Session {
  id?: string;
  protocolVersion?: string;
  usedAt: number;
}

const accessContext = (name: string, userId: string) =>
  `integration-access:${name}:${userId}`;
const refreshContext = (name: string, userId: string) =>
  `integration-refresh:${name}:${userId}`;
const clientContext = (issuer: string, redirectUri: string) =>
  `integration-client:${issuer}|${redirectUri}`;
const verifierContext = (stateHash: string) =>
  `integration-verifier:${stateHash}`;

/**
 * True for an `https` URL, or an `http` URL on a loopback host, as the MCP
 * authorization spec permits. No user name, password, or fragment.
 */
function safeUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  if (url.protocol === "https:") return true;
  return (
    url.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
  );
}

/** The JSON-RPC error answer for a request, or the drop of a notification. */
export function rpcError(message: Message, code: number, text: string): Answer {
  if (!("id" in message)) return { ok: true, accepted: true };
  return {
    ok: true,
    answer: { jsonrpc: "2.0", id: message.id, error: { code, message: text } },
  };
}

/** The answer to a call of an integration that this server does not serve (#920). */
export function integrationNotAvailable(message: Message): Answer {
  return rpcError(
    message,
    INTEGRATION_NOT_AVAILABLE_CODE,
    INTEGRATION_NOT_AVAILABLE,
  );
}

/** A tool error result, as MCP gives it: the call ran, and failed. */
export function toolRefused(message: Message, text: string): Answer {
  if (!("id" in message)) return { ok: true, accepted: true };
  return {
    ok: true,
    answer: {
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text }], isError: true },
    },
  };
}

/** The tool error of a write tool in read-only mode (#491 I4). */
export const readOnlyRefusal = (name: string) =>
  `The project uses ${name} in read-only mode, and this tool is not on the read list. The project owner can turn on writes.`;

/** The S256 PKCE challenge of a verifier. */
async function challengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return Buffer.from(digest).toString("base64url");
}

/** Reads at most `limit` bytes of a body, or undefined if it is longer. */
export async function readLimited(
  response: Response,
  limit: number,
): Promise<string | undefined> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The JSON value of a text, or undefined if it is not JSON. */
function parseOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The `data` of each event of a `text/event-stream` body. */
function sseData(text: string): string[] {
  const events: string[] = [];
  let data: string[] = [];
  for (const raw of text.split(/\r\n|\r|\n/)) {
    if (raw === "") {
      if (data.length > 0) events.push(data.join("\n"));
      data = [];
    } else if (raw.startsWith("data:")) {
      data.push(raw.slice(5).replace(/^ /, ""));
    }
  }
  if (data.length > 0) events.push(data.join("\n"));
  return events;
}

export interface IntegrationsDeps {
  db: Db;
  box: SecretBox;
  log: Logger;
  audit: AuditLog;
  /** The web UI origin, for the redirect URI and the result page. */
  webOrigin: string;
  config: IntegrationsConfig | undefined;
  now: () => Date;
  /** Tests send the OAuth and MCP requests to a fake here. */
  fetch?: typeof fetch;
  /** The Discord integration (#496): its own MCP server and bot. */
  discord?: Discord;
}

export class Integrations {
  private readonly fetch: typeof fetch;
  /** The authorization server of each MCP URL, after the first read. */
  private readonly servers = new Map<string, Promise<AuthServer>>();
  /** The upstream MCP session of each turn and integration. */
  private readonly sessions = new Map<string, Session>();
  /** One client registration at a time for each issuer and redirect URI. */
  private readonly registering = new Map<string, Promise<Client>>();

  constructor(private readonly deps: IntegrationsDeps) {
    this.fetch = deps.fetch ?? fetch;
  }

  /** The MCP URL of an integration that this server serves, or undefined. */
  private mcpUrl(name: string): string | undefined {
    if (name === "notion") return this.deps.config?.notion?.mcpUrl;
    if (name === "amp") return this.deps.config?.amp?.mcpUrl;
    return undefined;
  }

  /**
   * The CIMD client of an integration (#979), or undefined for an
   * integration that registers its client (Notion).
   */
  private cimdClient(name: string): Client | undefined {
    const url = name === "amp" ? this.deps.config?.amp?.clientIdUrl : undefined;
    return url ? { client_id: url } : undefined;
  }

  /**
   * The client of a sign-in, a refresh, or a callback: the CIMD client, or
   * the stored client of the issuer and redirect URI. Never registers one.
   */
  private async knownClient(
    name: string,
    issuer: string,
    redirectUri: string,
    db: Db = this.deps.db,
  ): Promise<Client | undefined> {
    return (
      this.cimdClient(name) ??
      (await this.storedClient(issuer, redirectUri, db))
    );
  }

  /** True if this server serves the integration. */
  available(name: string): boolean {
    return this.mcpUrl(name) !== undefined;
  }

  /** The redirect URI of an integration: on the WEB_ORIGIN host. */
  redirectUri(name: IntegrationName): string {
    return `${this.deps.webOrigin}/api/integrations/${name}/callback`;
  }

  // --- Storage views ---

  /** The integrations of one user, with their states. Never a value. */
  async list(userId: string): Promise<(IntegrationView | DiscordView)[]> {
    const rows = await this.deps.db.query<{
      integration: string;
      state: "connected" | "needs-sign-in";
      connected_at: Date | string;
      last_used_at: Date | string | null;
    }>(
      `SELECT integration, state, connected_at, last_used_at
       FROM integration_grants WHERE user_id = $1`,
      [userId],
    );
    const users = USER_INTEGRATIONS.map((name): IntegrationView => {
      const row = rows.find((r) => r.integration === name);
      const problem = this.available(name)
        ? undefined
        : this.deps.config?.problems?.[name];
      return {
        name,
        available: this.available(name),
        state: row?.state ?? "not-connected",
        connectedAt: row ? new Date(row.connected_at).toISOString() : null,
        lastUsedAt: row?.last_used_at
          ? new Date(row.last_used_at).toISOString()
          : null,
        ...(problem !== undefined && { problem }),
      };
    });
    const discord: DiscordView = {
      name: "discord",
      available: (await this.deps.discord?.available()) === true,
    };
    return [...users, discord];
  }

  /** The integrations that the threads of a project can use. */
  async projectIntegrations(projectId: string): Promise<ProjectIntegration[]> {
    const rows = await this.deps.db.query<{
      integration: string;
      write: boolean;
    }>(
      `SELECT integration, write FROM project_integrations
       WHERE project_id = $1 ORDER BY integration`,
      [projectId],
    );
    return rows.flatMap((row) => {
      const name = IntegrationNameSchema.safeParse(row.integration);
      return name.success ? [{ name: name.data, write: row.write }] : [];
    });
  }

  /** Replaces the integrations of a project. */
  async setProjectIntegrations(
    projectId: string,
    list: ProjectIntegration[],
  ): Promise<void> {
    await this.deps.db.transaction(async (tx) => {
      await tx.query("DELETE FROM project_integrations WHERE project_id = $1", [
        projectId,
      ]);
      for (const item of list) {
        await tx.query(
          `INSERT INTO project_integrations (project_id, integration, write)
           VALUES ($1, $2, $3)`,
          [projectId, item.name, item.write],
        );
      }
    });
  }

  /**
   * The integrations for the `turn.start` of a turn (#493): each one that
   * this server serves, that the thread's project turned on, and that the
   * sender has a connected grant for. Discord (#496) needs no grant: the bot
   * is set and the project's allowlist is not empty.
   */
  async forTurn(
    threadId: string,
    senderUserId: string,
  ): Promise<IntegrationName[]> {
    const discord = (await this.deps.discord?.forThread(threadId)) === true;
    const names = await this.grantedForTurn(threadId, senderUserId);
    return discord ? [...names, "discord"] : names;
  }

  private async grantedForTurn(
    threadId: string,
    senderUserId: string,
  ): Promise<IntegrationName[]> {
    if (!this.deps.config?.notion && !this.deps.config?.amp) return [];
    const rows = await this.deps.db.query<{ integration: string }>(
      `SELECT pi.integration FROM threads t
       JOIN project_integrations pi ON pi.project_id = t.project_id
       JOIN integration_grants g ON g.integration = pi.integration
         AND g.user_id = $2 AND g.state = 'connected'
       WHERE t.id = $1 ORDER BY pi.integration`,
      [threadId, senderUserId],
    );
    return rows.flatMap((row) => {
      const name = IntegrationNameSchema.safeParse(row.integration);
      return name.success && this.available(name.data) ? [name.data] : [];
    });
  }

  // --- OAuth: discovery, client registration, sign-in ---

  /** Fetches JSON with no redirect and a time limit. Never logs the body. */
  private async getJson(url: string): Promise<unknown> {
    const response = await this.fetch(url, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new IntegrationError(
        `The integration's OAuth metadata gave HTTP ${response.status}.`,
      );
    }
    const text = await readLimited(response, 64 * 1024);
    if (text === undefined) {
      throw new IntegrationError(
        "The integration's OAuth metadata is too large.",
      );
    }
    return JSON.parse(text);
  }

  /**
   * The authorization server of an MCP URL, from its protected resource
   * metadata (RFC 9728) and the server's metadata (RFC 8414). The issuer in
   * the metadata must be the server's URL, every endpoint must be `https`
   * (or loopback `http`), and the server must support PKCE S256.
   */
  private authServer(mcpUrl: string): Promise<AuthServer> {
    let found = this.servers.get(mcpUrl);
    if (!found) {
      found = this.readAuthServer(mcpUrl);
      this.servers.set(mcpUrl, found);
      // A failed read is tried again at the next sign-in.
      found.catch(() => this.servers.delete(mcpUrl));
    }
    return found;
  }

  private async readAuthServer(mcpUrl: string): Promise<AuthServer> {
    const resource = new URL(mcpUrl);
    const path = resource.pathname === "/" ? "" : resource.pathname;
    const prm = ProtectedResourceSchema.safeParse(
      await this.getJson(
        `${resource.origin}/.well-known/oauth-protected-resource${path}`,
      ),
    );
    if (!prm.success) {
      throw new IntegrationError(
        "The integration's protected resource metadata is not valid.",
      );
    }
    if (prm.data.resource !== undefined && prm.data.resource !== mcpUrl) {
      throw new IntegrationError(
        "The integration's protected resource metadata names another resource.",
      );
    }
    const issuer = prm.data.authorization_servers[0] as string;
    if (!safeUrl(issuer)) {
      throw new IntegrationError(
        "The integration's authorization server does not use https.",
      );
    }
    const issuerUrl = new URL(issuer);
    const issuerPath = issuerUrl.pathname === "/" ? "" : issuerUrl.pathname;
    const meta = AuthServerSchema.safeParse(
      await this.getJson(
        `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`,
      ),
    );
    if (!meta.success) {
      throw new IntegrationError(
        "The integration's authorization server metadata is not valid.",
      );
    }
    const m = meta.data;
    if (m.issuer.replace(/\/$/, "") !== issuer.replace(/\/$/, "")) {
      throw new IntegrationError(
        "The integration's authorization server metadata names another issuer.",
      );
    }
    const endpoints = [
      m.authorization_endpoint,
      m.token_endpoint,
      ...(m.registration_endpoint ? [m.registration_endpoint] : []),
    ];
    if (!endpoints.every(safeUrl)) {
      throw new IntegrationError(
        "An endpoint of the integration's authorization server does not use https.",
      );
    }
    if (!m.code_challenge_methods_supported?.includes("S256")) {
      throw new IntegrationError(
        "The integration's authorization server does not support PKCE S256.",
      );
    }
    return {
      issuer: m.issuer,
      authorizationEndpoint: m.authorization_endpoint,
      tokenEndpoint: m.token_endpoint,
      registrationEndpoint: m.registration_endpoint,
      issParameter: m.authorization_response_iss_parameter_supported === true,
      cimd: m.client_id_metadata_document_supported === true,
    };
  }

  /** The stored client of an issuer and redirect URI, or undefined. */
  private async storedClient(
    issuer: string,
    redirectUri: string,
    db: Db = this.deps.db,
  ): Promise<Client | undefined> {
    const row = await one<{ client_sealed: string }>(
      db,
      `SELECT client_sealed FROM integration_clients
       WHERE issuer = $1 AND redirect_uri = $2`,
      [issuer, redirectUri],
    );
    if (!row) return undefined;
    return ClientSchema.parse(
      JSON.parse(
        await this.deps.box.open(
          row.client_sealed,
          clientContext(issuer, redirectUri),
        ),
      ),
    );
  }

  /**
   * The client of an issuer and redirect URI. The first sign-in registers
   * it with dynamic client registration (RFC 7591), as a public client with
   * PKCE, and stores it. Later sign-ins reuse it, because a new registration
   * orphans the grants of the old one.
   */
  private async client(
    server: AuthServer,
    redirectUri: string,
  ): Promise<Client> {
    const stored = await this.storedClient(server.issuer, redirectUri);
    if (stored) return stored;
    const key = `${server.issuer}|${redirectUri}`;
    let pending = this.registering.get(key);
    if (!pending) {
      pending = this.register(server, redirectUri).finally(() =>
        this.registering.delete(key),
      );
      this.registering.set(key, pending);
    }
    return pending;
  }

  private async register(
    server: AuthServer,
    redirectUri: string,
  ): Promise<Client> {
    const again = await this.storedClient(server.issuer, redirectUri);
    if (again) return again;
    if (!server.registrationEndpoint) {
      throw new IntegrationError(
        "The integration's authorization server has no client registration.",
      );
    }
    const response = await this.fetch(server.registrationEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        client_name: CLIENT_NAME,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      redirect: "error",
      signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
    });
    const text = await readLimited(response, 64 * 1024);
    const parsed =
      response.ok && text !== undefined
        ? ClientSchema.safeParse(parseOrUndefined(text))
        : undefined;
    if (!parsed?.success) {
      this.deps.log.warn("integration client registration refused", {
        issuer: server.issuer,
        status: response.status,
      });
      throw new IntegrationError(
        `The integration refused the client registration (HTTP ${response.status}).`,
      );
    }
    const client: Client = {
      client_id: parsed.data.client_id,
      ...(parsed.data.client_secret && {
        client_secret: parsed.data.client_secret,
      }),
    };
    await this.deps.db.query(
      `INSERT INTO integration_clients (issuer, redirect_uri, client_sealed, created_at)
       VALUES ($1, $2, $3, $4) ON CONFLICT (issuer, redirect_uri) DO NOTHING`,
      [
        server.issuer,
        redirectUri,
        await this.deps.box.seal(
          JSON.stringify(client),
          clientContext(server.issuer, redirectUri),
        ),
        this.deps.now(),
      ],
    );
    this.deps.log.info("integration client registered", {
      issuer: server.issuer,
    });
    // Another server process can have stored its client first: use that one.
    return (await this.storedClient(server.issuer, redirectUri)) ?? client;
  }

  /**
   * Starts a sign-in for a user: the URL of the authorization server's
   * sign-in page, with PKCE S256, a new `state`, and the `resource`. The
   * state and the PKCE verifier stay on the control plane for
   * `SIGN_IN_LIFE_MS`, and only a callback in this user's session can use
   * them.
   */
  async connect(
    userId: string,
    sessionId: string,
    name: IntegrationName,
  ): Promise<string> {
    const mcpUrl = this.mcpUrl(name);
    if (!mcpUrl) throw new IntegrationError(INTEGRATION_NOT_AVAILABLE);
    const server = await this.authServer(mcpUrl);
    const redirectUri = this.redirectUri(name);
    const cimd = this.cimdClient(name);
    if (cimd && !server.cimd) {
      throw new IntegrationError(
        "The integration's authorization server does not take a client ID metadata document.",
      );
    }
    const client = cimd ?? (await this.client(server, redirectUri));
    const state = randomToken(32);
    const stateHash = sha256(state);
    const verifier = randomToken(48);
    const now = this.deps.now();
    await this.deps.db.transaction(async (tx) => {
      // One pending sign-in for each user and integration.
      await tx.query(
        `DELETE FROM integration_oauth_states
         WHERE (user_id = $1 AND integration = $2) OR expires_at <= $3`,
        [userId, name, now],
      );
      await tx.query(
        `INSERT INTO integration_oauth_states
           (state_hash, user_id, session_id, integration, issuer, redirect_uri, verifier_sealed, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          stateHash,
          userId,
          sessionId,
          name,
          server.issuer,
          redirectUri,
          await this.deps.box.seal(verifier, verifierContext(stateHash)),
          new Date(now.getTime() + SIGN_IN_LIFE_MS),
        ],
      );
    });
    const url = new URL(server.authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", client.client_id);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("code_challenge", await challengeOf(verifier));
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", state);
    url.searchParams.set("resource", mcpUrl);
    const scope = SIGN_IN_SCOPES[name];
    if (scope) url.searchParams.set("scope", scope);
    return url.href;
  }

  /**
   * Ends a sign-in: checks `state` (one use, this user's session only, not
   * expired)
   * and `iss`, then changes the code for tokens with the PKCE verifier, and
   * stores the grant. Each failure gives `failed` or `denied`, and no text
   * from the request or the server.
   */
  async callback(
    userId: string,
    sessionId: string,
    name: IntegrationName,
    params: URLSearchParams,
    ip: string,
  ): Promise<CallbackResult> {
    const mcpUrl = this.mcpUrl(name);
    const state = params.get("state");
    if (!mcpUrl || !state) return "failed";
    const stateHash = sha256(state);
    const pending = await one<{
      issuer: string;
      redirect_uri: string;
      verifier_sealed: string;
      expires_at: Date | string;
    }>(
      this.deps.db,
      `DELETE FROM integration_oauth_states
       WHERE state_hash = $1 AND user_id = $2 AND session_id = $3
         AND integration = $4
       RETURNING issuer, redirect_uri, verifier_sealed, expires_at`,
      [stateHash, userId, sessionId, name],
    );
    if (!pending) return "failed";
    if (new Date(pending.expires_at) <= this.deps.now()) return "failed";
    if (params.has("error")) return "denied";
    const code = params.get("code");
    if (!code) return "failed";
    let server: AuthServer;
    try {
      server = await this.authServer(mcpUrl);
    } catch (error) {
      this.logFailure("integration metadata read failed", name, error);
      return "failed";
    }
    if (server.issuer !== pending.issuer) return "failed";
    // RFC 9207: the issuer in the callback must be the sign-in's issuer.
    // A CIMD client (Amp) always needs it.
    const iss = params.get("iss");
    const issRequired =
      server.issParameter || this.cimdClient(name) !== undefined;
    if (iss !== null ? iss !== server.issuer : issRequired) {
      return "failed";
    }
    const client = await this.knownClient(
      name,
      pending.issuer,
      pending.redirect_uri,
    );
    if (!client) return "failed";
    const verifier = await this.deps.box.open(
      pending.verifier_sealed,
      verifierContext(stateHash),
    );
    const outcome = await this.tokenRequest(server, client, {
      grant_type: "authorization_code",
      code,
      redirect_uri: pending.redirect_uri,
      code_verifier: verifier,
      resource: mcpUrl,
    });
    if (outcome.kind !== "ok") {
      this.deps.log.warn("integration sign-in refused", {
        integration: name,
        status: outcome.kind === "failed" ? outcome.status : 400,
        oauthError:
          outcome.kind === "invalid-grant" ? "invalid_grant" : outcome.error,
      });
      return "failed";
    }
    const now = this.deps.now();
    const { tokens } = outcome;
    await this.deps.db.query(
      `INSERT INTO integration_grants (user_id, integration, issuer, redirect_uri,
         state, access_sealed, refresh_sealed, access_expires_at, connected_at, updated_at)
       VALUES ($1, $2, $3, $4, 'connected', $5, $6, $7, $8, $8)
       ON CONFLICT (user_id, integration) DO UPDATE SET issuer = $3,
         redirect_uri = $4, state = 'connected', access_sealed = $5,
         refresh_sealed = $6, access_expires_at = $7, connected_at = $8,
         updated_at = $8`,
      [
        userId,
        name,
        pending.issuer,
        pending.redirect_uri,
        await this.deps.box.seal(
          tokens.access_token,
          accessContext(name, userId),
        ),
        tokens.refresh_token
          ? await this.deps.box.seal(
              tokens.refresh_token,
              refreshContext(name, userId),
            )
          : null,
        this.expiresAt(tokens, now),
        now,
      ],
    );
    await this.deps.audit.record({
      action: "integration.connected",
      actorUserId: userId,
      subjectUserId: userId,
      ip,
      details: { integration: name },
    });
    return "connected";
  }

  /** Removes a user's grant. True if there was one. */
  async disconnect(
    userId: string,
    name: IntegrationName,
    ip: string,
  ): Promise<boolean> {
    const removed = await this.deps.db.query(
      `DELETE FROM integration_grants WHERE user_id = $1 AND integration = $2
       RETURNING user_id`,
      [userId, name],
    );
    await this.deps.db.query(
      "DELETE FROM integration_oauth_states WHERE user_id = $1 AND integration = $2",
      [userId, name],
    );
    for (const key of this.sessions.keys()) {
      if (key.startsWith(`${userId}\u0000${name}\u0000`)) {
        this.sessions.delete(key);
      }
    }
    if (removed.length === 0) return false;
    await this.deps.audit.record({
      action: "integration.removed",
      actorUserId: userId,
      subjectUserId: userId,
      ip,
      details: { integration: name },
    });
    return true;
  }

  private expiresAt(tokens: Tokens, now: Date): Date {
    const life =
      tokens.expires_in !== undefined
        ? tokens.expires_in * 1000
        : DEFAULT_ACCESS_LIFE_MS;
    return new Date(now.getTime() + life);
  }

  /**
   * One request to the token endpoint, form-encoded, with the client ID
   * (and its secret, if the registration gave one). The answer's body never
   * goes into a log or an error: only the status and a plain OAuth error code.
   */
  private async tokenRequest(
    server: AuthServer,
    client: Client,
    fields: Record<string, string>,
  ): Promise<TokenOutcome> {
    const form = new URLSearchParams({
      ...fields,
      client_id: client.client_id,
    });
    if (client.client_secret) form.set("client_secret", client.client_secret);
    let response: Response;
    try {
      response = await this.fetch(server.tokenEndpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: form.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
      });
    } catch {
      return { kind: "failed", status: null };
    }
    const text = await readLimited(response, 64 * 1024).catch(() => undefined);
    let body: unknown;
    try {
      body = text === undefined ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (response.ok) {
      const tokens = TokenSchema.safeParse(body);
      return tokens.success
        ? { kind: "ok", tokens: tokens.data }
        : { kind: "failed", status: response.status };
    }
    const error = OAuthErrorSchema.safeParse(body);
    if (error.success && error.data.error === "invalid_grant") {
      return { kind: "invalid-grant" };
    }
    return {
      kind: "failed",
      status: response.status,
      ...(error.success && { error: error.data.error }),
    };
  }

  /** Logs a failure with only the error's name and a safe text. */
  private logFailure(text: string, name: string, error: unknown): void {
    this.deps.log.warn(text, {
      integration: name,
      errorName: error instanceof Error ? error.name : "unknown",
      ...(error instanceof IntegrationError && { reason: error.message }),
    });
  }

  // --- Grants: read and refresh ---

  private async grantRow(
    db: Db,
    userId: string,
    name: string,
    lock = false,
  ): Promise<GrantRow | undefined> {
    return one<GrantRow>(
      db,
      `SELECT user_id, integration, issuer, redirect_uri, state, access_sealed,
         refresh_sealed, access_expires_at
       FROM integration_grants WHERE user_id = $1 AND integration = $2
       ${lock ? "FOR UPDATE" : ""}`,
      [userId, name],
    );
  }

  private fresh(row: GrantRow): boolean {
    return (
      row.access_expires_at !== null &&
      new Date(row.access_expires_at).getTime() - this.deps.now().getTime() >
        REFRESH_MARGIN_MS
    );
  }

  private async opened(row: GrantRow): Promise<Access> {
    const sealed = row.access_sealed as string;
    return {
      kind: "ok",
      sealed,
      token: await this.deps.box.open(
        sealed,
        accessContext(row.integration, row.user_id),
      ),
      refresh: row.refresh_sealed
        ? await this.deps.box.open(
            row.refresh_sealed,
            refreshContext(row.integration, row.user_id),
          )
        : null,
    };
  }

  /**
   * The access token of the user's grant. A token that expires in less
   * than `REFRESH_MARGIN_MS` is refreshed first.
   */
  private async access(userId: string, name: string): Promise<Access> {
    const row = await this.grantRow(this.deps.db, userId, name);
    if (!row) return { kind: "not-connected" };
    if (row.state !== "connected") return { kind: "needs-sign-in" };
    if (this.fresh(row)) return this.opened(row);
    return this.refresh(userId, name, row.access_sealed as string);
  }

  /**
   * Refreshes the user's grant, one refresh at a time for each grant: the
   * transaction holds the grant row FOR UPDATE. If the row has another
   * access token than `seen` and it is still fresh, another call refreshed
   * the grant, so this call uses that token and sends no refresh. The new
   * access token and the new refresh token are stored in the same
   * transaction. `invalid_grant` ends the grant: the tokens are cleared, the
   * state is `needs-sign-in`, and no refresh is tried again. Another failure
   * changes nothing.
   */
  private refresh(userId: string, name: string, seen: string): Promise<Access> {
    return this.deps.db.transaction(async (tx): Promise<Access> => {
      const row = await this.grantRow(tx, userId, name, true);
      if (!row) return { kind: "not-connected" };
      if (row.state !== "connected") return { kind: "needs-sign-in" };
      if (row.access_sealed !== seen && this.fresh(row))
        return this.opened(row);
      const mcpUrl = this.mcpUrl(name);
      if (!mcpUrl) return { kind: "failed" };
      const end = async (): Promise<Access> => {
        await tx.query(
          `UPDATE integration_grants SET state = 'needs-sign-in',
             access_sealed = NULL, refresh_sealed = NULL,
             access_expires_at = NULL, updated_at = $3
           WHERE user_id = $1 AND integration = $2`,
          [userId, name, this.deps.now()],
        );
        this.deps.log.warn("integration grant ended", { integration: name });
        return { kind: "needs-sign-in" };
      };
      if (!row.refresh_sealed) return end();
      let server: AuthServer;
      let client: Client | undefined;
      try {
        server = await this.authServer(mcpUrl);
        client = await this.knownClient(name, row.issuer, row.redirect_uri, tx);
      } catch (error) {
        this.logFailure("integration metadata read failed", name, error);
        return { kind: "failed" };
      }
      if (!client || server.issuer !== row.issuer) return end();
      const outcome = await this.tokenRequest(server, client, {
        grant_type: "refresh_token",
        refresh_token: await this.deps.box.open(
          row.refresh_sealed,
          refreshContext(name, userId),
        ),
        resource: mcpUrl,
      });
      if (outcome.kind === "invalid-grant") return end();
      if (outcome.kind === "failed") {
        this.deps.log.warn("integration refresh failed", {
          integration: name,
          status: outcome.status,
          oauthError: outcome.error,
        });
        return { kind: "failed" };
      }
      const now = this.deps.now();
      const { tokens } = outcome;
      const accessSealed = await this.deps.box.seal(
        tokens.access_token,
        accessContext(name, userId),
      );
      // Notion sends a new refresh token at each refresh. A server that
      // sends none keeps the old one valid (RFC 6749 6).
      const refreshSealed = tokens.refresh_token
        ? await this.deps.box.seal(
            tokens.refresh_token,
            refreshContext(name, userId),
          )
        : row.refresh_sealed;
      await tx.query(
        `UPDATE integration_grants SET access_sealed = $3, refresh_sealed = $4,
           access_expires_at = $5, updated_at = $6
         WHERE user_id = $1 AND integration = $2`,
        [
          userId,
          name,
          accessSealed,
          refreshSealed,
          this.expiresAt(tokens, now),
          now,
        ],
      );
      return {
        kind: "ok",
        sealed: accessSealed,
        token: tokens.access_token,
        refresh:
          tokens.refresh_token ??
          (await this.deps.box.open(
            row.refresh_sealed,
            refreshContext(name, userId),
          )),
      };
    });
  }

  // --- The gateway ---

  /**
   * Runs one JSON-RPC message of a husk for an integration, as the sender
   * of the call's running turn. The caller (`HuskMcpCalls`) checked the turn.
   */
  async call(
    caller: GatewayCaller,
    name: IntegrationName,
    message: Message,
  ): Promise<Answer> {
    if (name === "discord") {
      return this.deps.discord
        ? this.deps.discord.call(caller, message)
        : integrationNotAvailable(message);
    }
    try {
      return await this.run(caller, name, message);
    } catch (error) {
      // Only the error's name: no message can carry a value.
      this.logFailure("integration call failed", name, error);
      return rpcError(
        message,
        UPSTREAM_FAILED_CODE,
        `The control plane could not run the ${name} call.`,
      );
    }
  }

  private async run(
    caller: GatewayCaller,
    name: IntegrationName,
    message: Message,
  ): Promise<Answer> {
    const mcpUrl = this.mcpUrl(name);
    if (!mcpUrl) return integrationNotAvailable(message);
    const project = await one<{ write: boolean }>(
      this.deps.db,
      `SELECT pi.write FROM threads t
       JOIN project_integrations pi ON pi.project_id = t.project_id
       WHERE t.id = $1 AND pi.integration = $2`,
      [caller.threadId, name],
    );
    if (!project) return integrationNotAvailable(message);
    const tool =
      message.method === "tools/call" &&
      typeof message.params?.name === "string"
        ? message.params.name.slice(0, 200)
        : undefined;
    const audit = (status: string) =>
      message.method === "tools/call" && "id" in message
        ? this.deps.audit.record({
            action: "integration.call",
            actorUserId: caller.userId,
            subjectUserId: caller.userId,
            details: {
              integration: name,
              tool: tool ?? null,
              threadId: caller.threadId,
              turnId: caller.turnId,
              huskId: caller.huskId,
              status,
            },
          })
        : Promise.resolve();

    // Read-only mode (#491 I4).
    if (!project.write) {
      const notification = !("id" in message);
      if (!notification && !READ_ONLY_METHODS.has(message.method)) {
        return rpcError(
          message,
          READ_ONLY_METHOD_CODE,
          `In read-only mode, ${name} does not take the method ${message.method}.`,
        );
      }
      if (
        message.method === "tools/call" &&
        !(tool !== undefined && READ_TOOLS[name]?.includes(tool) === true)
      ) {
        await audit("refused");
        return toolRefused(message, readOnlyRefusal(name));
      }
    }

    const access = await this.access(caller.userId, name);
    if (access.kind !== "ok") {
      await audit(access.kind);
      return rpcError(
        message,
        access.kind === "failed" ? UPSTREAM_FAILED_CODE : NOT_CONNECTED_CODE,
        access.kind === "not-connected"
          ? `The sender of this turn has not connected ${name}. They can connect it in Settings, then send the message again.`
          : access.kind === "needs-sign-in"
            ? `The sender of this turn must sign in to ${name} again in Settings.`
            : `The control plane could not refresh the sender's ${name} sign-in. Try again later.`,
      );
    }

    let sent = await this.forward(caller, name, mcpUrl, access.token, message);
    if (sent.kind === "unauthorized") {
      // The token can end before its time: refresh one time, and send again.
      const again = await this.refresh(caller.userId, name, access.sealed);
      if (again.kind !== "ok") {
        await audit(again.kind);
        return rpcError(
          message,
          again.kind === "failed" ? UPSTREAM_FAILED_CODE : NOT_CONNECTED_CODE,
          again.kind === "failed"
            ? `The control plane could not refresh the sender's ${name} sign-in. Try again later.`
            : `The sender of this turn must sign in to ${name} again in Settings.`,
        );
      }
      sent = await this.forward(caller, name, mcpUrl, again.token, message);
      if (sent.kind === "ok") {
        sent = this.withoutValues(sent, [again.token, again.refresh]);
      }
    } else if (sent.kind === "ok") {
      sent = this.withoutValues(sent, [access.token, access.refresh]);
    }
    if (sent.kind !== "ok") {
      await audit(sent.kind === "unauthorized" ? "unauthorized" : "failed");
      return rpcError(
        message,
        UPSTREAM_FAILED_CODE,
        sent.kind === "unauthorized"
          ? `${name} refused the sender's sign-in.`
          : sent.text,
      );
    }
    await this.deps.db.query(
      `UPDATE integration_grants SET last_used_at = $3
       WHERE user_id = $1 AND integration = $2`,
      [caller.userId, name, this.deps.now()],
    );
    let answer = sent.answer;
    if (answer === undefined) return { ok: true, accepted: true };
    if (!project.write && message.method === "tools/list") {
      answer = readOnlyList(answer, READ_TOOLS[name] ?? []);
    }
    const isError =
      "result" in answer && (answer.result as { isError?: unknown }).isError;
    await audit("error" in answer || isError === true ? "error" : "ok");
    return { ok: true, answer };
  }

  /**
   * Refuses an upstream answer that holds a grant value. A server should
   * never echo a token, but the hard line must hold also if it does.
   */
  private withoutValues(sent: Sent, values: (string | null)[]): Sent {
    if (sent.kind !== "ok" || sent.answer === undefined) return sent;
    const text = JSON.stringify(sent.answer);
    if (values.some((value) => value && text.includes(value))) {
      this.deps.log.warn("integration answer dropped: it held a grant value");
      return {
        kind: "failed",
        text: "The integration's answer was dropped, because it was not safe to send on.",
      };
    }
    return sent;
  }

  /** Sends one message to the upstream MCP server (Streamable HTTP). */
  private async forward(
    caller: GatewayCaller,
    name: string,
    mcpUrl: string,
    token: string,
    message: Message,
  ): Promise<Sent> {
    const now = this.deps.now().getTime();
    for (const [key, session] of this.sessions) {
      if (now - session.usedAt > SESSION_IDLE_MS) this.sessions.delete(key);
    }
    const key = `${caller.userId}\u0000${name}\u0000${caller.turnId}`;
    const initialize = message.method === "initialize";
    if (initialize) this.sessions.delete(key);
    const session = this.sessions.get(key);
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (session?.id) headers["mcp-session-id"] = session.id;
    if (session?.protocolVersion) {
      headers["mcp-protocol-version"] = session.protocolVersion;
    }
    let response: Response;
    try {
      response = await this.fetch(mcpUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(message),
        redirect: "error",
        signal: AbortSignal.timeout(MCP_TIMEOUT_MS),
      });
    } catch (error) {
      this.logFailure("integration call failed", name, error);
      return { kind: "failed", text: `${name} could not be reached.` };
    }
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      return { kind: "unauthorized" };
    }
    if (response.status === 404 && session?.id) {
      await response.body?.cancel().catch(() => {});
      this.sessions.delete(key);
      return {
        kind: "failed",
        text: `The ${name} session ended. Start the MCP server again.`,
      };
    }
    if (!("id" in message)) {
      await response.body?.cancel().catch(() => {});
      return response.ok
        ? { kind: "ok" }
        : { kind: "failed", text: `${name} gave HTTP ${response.status}.` };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      this.deps.log.warn("integration call refused", {
        integration: name,
        status: response.status,
      });
      return { kind: "failed", text: `${name} gave HTTP ${response.status}.` };
    }
    const text = await readLimited(response, MAX_UPSTREAM_BYTES).catch(
      () => null,
    );
    if (text === null) {
      return { kind: "failed", text: `${name} could not be read.` };
    }
    if (text === undefined) {
      return { kind: "failed", text: `The ${name} answer is too large.` };
    }
    const type = response.headers.get("content-type") ?? "";
    const bodies = type.includes("text/event-stream") ? sseData(text) : [text];
    let answer: JsonRpcResponse | undefined;
    for (const body of bodies) {
      let value: unknown;
      try {
        value = JSON.parse(body);
      } catch {
        continue;
      }
      const parsed = JsonRpcResponseSchema.safeParse(value);
      if (parsed.success && parsed.data.id === message.id) {
        answer = parsed.data;
        break;
      }
    }
    if (!answer) {
      return { kind: "failed", text: `${name} gave no valid answer.` };
    }
    if (initialize) {
      const version =
        "result" in answer && typeof answer.result.protocolVersion === "string"
          ? answer.result.protocolVersion
          : undefined;
      const id = response.headers.get("mcp-session-id") ?? undefined;
      this.sessions.set(key, {
        ...(id && /^[\x21-\x7e]{1,256}$/.test(id) && { id }),
        ...(version && { protocolVersion: version }),
        usedAt: now,
      });
    } else if (session) {
      session.usedAt = now;
    }
    return { kind: "ok", answer };
  }
}

type Sent =
  | { kind: "ok"; answer?: JsonRpcResponse }
  | { kind: "unauthorized" }
  | { kind: "failed"; text: string };

/** A `tools/list` answer with only the tools on the read list (#491 I4). */
function readOnlyList(
  answer: JsonRpcResponse,
  readTools: readonly string[],
): JsonRpcResponse {
  if (!("result" in answer)) return answer;
  const tools = answer.result.tools;
  if (!Array.isArray(tools)) return answer;
  return {
    ...answer,
    result: {
      ...answer.result,
      tools: tools.filter(
        (tool) =>
          typeof (tool as { name?: unknown })?.name === "string" &&
          readTools.includes((tool as { name: string }).name),
      ),
    },
  };
}
