import { createHash } from "node:crypto";

// A fake Notion for the integration gateway tests (#495): OAuth metadata
// (RFC 9728 and RFC 8414), dynamic client registration, the token endpoint
// with Notion's refresh token rotation, and a Streamable HTTP MCP server.
// It never calls the real Notion. Every token holds `test-token-not-real`.

export interface FakeNotionRequest {
  path: string;
  /** The form or JSON fields of the request. */
  fields: Record<string, unknown>;
  authorization: string | null;
  sessionId: string | null;
}

interface Grant {
  label: string;
  access: string;
  refresh: string;
  /** Refresh tokens that a refresh rotated away. A reuse ends the grant. */
  old: Set<string>;
  ended: boolean;
}

export const FAKE_TOOLS = [
  "notion-search",
  "notion-fetch",
  "notion-create-pages",
  "notion-update-page",
  "notion-new-write-tool",
];

export class FakeNotion {
  /** The tool names that `tools/list` shows. */
  protected readonly tools: readonly string[] = FAKE_TOOLS;
  /** The prefix of each token value, and the MCP server name. */
  protected readonly kind: string = "notion";
  /** The metadata has a registration endpoint, and `/register` works. */
  protected readonly dcr: boolean = true;
  /** The metadata says that the server takes CIMD clients. */
  cimd = false;
  readonly requests: FakeNotionRequest[] = [];
  readonly registrations: Record<string, unknown>[] = [];
  private readonly codes = new Map<
    string,
    {
      label: string;
      challenge: string;
      clientId: string;
      redirectUri: string;
      resource: string;
    }
  >();
  private readonly grants: Grant[] = [];
  private serial = 0;
  private server?: ReturnType<typeof Bun.serve>;
  /** How long each refresh waits before it answers, in ms. */
  refreshDelayMs = 0;
  /** The next refresh answers `invalid_grant`. */
  failRefresh = false;
  /** Access tokens that the MCP server refuses with 401 from now on. */
  readonly refused = new Set<string>();
  /** Metadata changes, for the tests of the metadata checks. */
  issParameter = true;
  /** A tool result that echoes the caller's access token. */
  echoToken = false;
  /** A tool result that echoes the caller's refresh token. */
  echoRefresh = false;
  /** The grant label of each MCP session ID that initialize gave. */
  readonly sessionOwners = new Map<string, string>();
  /** Requests that sent the session ID of another grant's session. */
  crossSessions = 0;
  /** The MCP server answers with an event stream. */
  sse = false;

  get origin(): string {
    return `http://127.0.0.1:${this.server?.port}`;
  }

  get mcpUrl(): string {
    return `${this.origin}/mcp`;
  }

  /** The refresh requests so far. */
  get refreshes(): number {
    return this.requests.filter(
      (r) => r.path === "/token" && r.fields.grant_type === "refresh_token",
    ).length;
  }

  /** The MCP requests so far. */
  get mcpCalls(): FakeNotionRequest[] {
    return this.requests.filter((r) => r.path === "/mcp");
  }

  /** Every token value the fake gave, also the rotated ones. */
  readonly values: string[] = [];

  /** The current access token of the grant of `label`. */
  access(label: string): string {
    const grant = this.grants.findLast((g) => g.label === label);
    if (!grant) throw new Error(`no grant for ${label}`);
    return grant.access;
  }

  /** True if the grant of `label` was ended by a reused refresh token. */
  ended(label: string): boolean {
    return this.grants.findLast((g) => g.label === label)?.ended ?? false;
  }

  /**
   * The user signs in on the authorize URL: the fake makes a code for that
   * sign-in, and gives the query of the callback.
   */
  approve(authorizeUrl: string, label: string): URLSearchParams {
    const url = new URL(authorizeUrl);
    const q = url.searchParams;
    if (url.origin !== this.origin || url.pathname !== "/authorize")
      throw new Error("not the fake's authorize URL");
    if (q.get("code_challenge_method") !== "S256")
      throw new Error("no S256 challenge");
    this.checkAuthorize(q);
    const code = `code-${label}-${++this.serial}`;
    this.codes.set(code, {
      label,
      challenge: q.get("code_challenge") ?? "",
      clientId: q.get("client_id") ?? "",
      redirectUri: q.get("redirect_uri") ?? "",
      resource: q.get("resource") ?? "",
    });
    return new URLSearchParams({
      code,
      state: q.get("state") ?? "",
      iss: this.origin,
    });
  }

  /** More checks of an authorize request, before the sign-in. */
  protected checkAuthorize(_q: URLSearchParams): void {}

  start(): this {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => this.handle(req),
    });
    return this;
  }

  stop(): void {
    this.server?.stop(true);
  }

  private newGrant(label: string): Grant {
    const n = ++this.serial;
    const grant: Grant = {
      label,
      access: `${this.kind}-access-${label}-${n}-test-token-not-real`,
      refresh: `${this.kind}-refresh-${label}-${n}-test-token-not-real`,
      old: new Set(),
      ended: false,
    };
    this.grants.push(grant);
    return grant;
  }

  private tokens(grant: Grant): Response {
    this.values.push(grant.access, grant.refresh);
    return Response.json({
      access_token: grant.access,
      token_type: "bearer",
      expires_in: 3600,
      refresh_token: grant.refresh,
    });
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const text = req.method === "POST" ? await req.text() : "";
    const type = req.headers.get("content-type") ?? "";
    const fields: Record<string, unknown> = type.includes("json")
      ? JSON.parse(text || "{}")
      : Object.fromEntries(new URLSearchParams(text));
    this.requests.push({
      path: url.pathname,
      fields,
      authorization: req.headers.get("authorization"),
      sessionId: req.headers.get("mcp-session-id"),
    });
    const invalidGrant = () =>
      Response.json({ error: "invalid_grant" }, { status: 400 });
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource/mcp":
        return Response.json({
          resource: this.mcpUrl,
          authorization_servers: [this.origin],
        });
      case "/.well-known/oauth-authorization-server":
        return Response.json({
          issuer: this.origin,
          authorization_endpoint: `${this.origin}/authorize`,
          token_endpoint: `${this.origin}/token`,
          ...(this.dcr && { registration_endpoint: `${this.origin}/register` }),
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: this.issParameter,
          client_id_metadata_document_supported: this.cimd,
        });
      case "/register": {
        if (!this.dcr) return new Response("not found", { status: 404 });
        this.registrations.push(fields);
        return Response.json(
          {
            client_id: `client-${this.registrations.length}-test-token-not-real`,
            ...fields,
          },
          { status: 201 },
        );
      }
      case "/token": {
        if (fields.grant_type === "authorization_code") {
          const code = this.codes.get(String(fields.code));
          this.codes.delete(String(fields.code));
          const challenge = createHash("sha256")
            .update(String(fields.code_verifier))
            .digest("base64url");
          if (
            !code ||
            code.challenge !== challenge ||
            code.clientId !== fields.client_id ||
            code.redirectUri !== fields.redirect_uri ||
            code.resource !== fields.resource
          ) {
            return invalidGrant();
          }
          return this.tokens(this.newGrant(code.label));
        }
        if (fields.grant_type === "refresh_token") {
          if (this.refreshDelayMs > 0) await Bun.sleep(this.refreshDelayMs);
          const value = String(fields.refresh_token);
          const grant = this.grants.find(
            (g) => g.refresh === value || g.old.has(value),
          );
          if (!grant || grant.ended) return invalidGrant();
          if (grant.old.has(value)) {
            // Notion: a reuse of a rotated refresh token ends the grant.
            grant.ended = true;
            return invalidGrant();
          }
          if (this.failRefresh) {
            this.failRefresh = false;
            grant.ended = true;
            return invalidGrant();
          }
          const n = ++this.serial;
          grant.old.add(grant.refresh);
          grant.access = `${this.kind}-access-${grant.label}-${n}-test-token-not-real`;
          grant.refresh = `${this.kind}-refresh-${grant.label}-${n}-test-token-not-real`;
          return this.tokens(grant);
        }
        return Response.json(
          { error: "unsupported_grant_type" },
          { status: 400 },
        );
      }
      case "/mcp":
        return this.mcp(req, fields);
      default:
        return new Response("not found", { status: 404 });
    }
  }

  private mcp(req: Request, message: Record<string, unknown>): Response {
    const bearer = (req.headers.get("authorization") ?? "").replace(
      /^Bearer /,
      "",
    );
    const grant = this.grants.find((g) => g.access === bearer && !g.ended);
    if (!grant || this.refused.has(bearer)) {
      return new Response("unauthorized", { status: 401 });
    }
    const session = req.headers.get("mcp-session-id");
    const owner = session ? this.sessionOwners.get(session) : undefined;
    if (session && owner !== grant.label) {
      // A session of another user, or an unknown one.
      this.crossSessions++;
      return new Response("unknown session", { status: 404 });
    }
    if (!("id" in message)) return new Response(null, { status: 202 });
    const answer = (result: Record<string, unknown>, headers = {}) => {
      const body = { jsonrpc: "2.0", id: message.id, result };
      if (!this.sse) return Response.json(body, { headers });
      return new Response(
        `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\nevent: message\ndata: ${JSON.stringify(body)}\n\n`,
        { headers: { ...headers, "content-type": "text/event-stream" } },
      );
    };
    const params = (message.params ?? {}) as Record<string, unknown>;
    switch (message.method) {
      case "initialize": {
        const id = `session-${grant.label}-${++this.serial}`;
        this.sessionOwners.set(id, grant.label);
        return answer(
          {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: `fake-${this.kind}`, version: "1" },
          },
          { "mcp-session-id": id },
        );
      }
      case "tools/list":
        return answer({
          tools: this.tools.map((name) => ({
            name,
            inputSchema: { type: "object" },
          })),
        });
      case "tools/call":
        return answer({
          content: [
            {
              type: "text",
              text: this.echoToken
                ? `ran ${params.name} for ${grant.label} with ${bearer}`
                : this.echoRefresh
                  ? `ran ${params.name} for ${grant.label} with ${grant.refresh}`
                  : `ran ${params.name} for ${grant.label}`,
            },
          ],
        });
      default:
        return answer({});
    }
  }
}
