import { randomToken, sha256 } from "../crypto.ts";
import { type Db, one } from "../db.ts";
import { toUser, type User } from "./sessions.ts";

// Personal MCP tokens (#509). The user sees the value one time; Postgres
// holds only its SHA-256 hash, as for sessions. `/mcp` finds the token, its
// user, and its scope from a Bearer value with `resolve`. A token works only
// on `/mcp`: the browser API takes the session cookie and nothing else.

/** `read`: the read tools. `send`: the read tools and the send tools. */
export type McpScope = "read" | "send";
export const MCP_SCOPES = ["read", "send"] as const;
export const MCP_EXPIRY_DAYS = [7, 30, 90] as const;
export const MCP_TOKEN_PREFIX = "hd_mcp_";

const DAY_MS = 24 * 60 * 60 * 1000;
/** last_used_at is written at most this often, as for sessions. */
const TOUCH_MS = 60 * 1000;

export interface McpToken {
  id: string;
  userId: string;
  name: string;
  scope: McpScope;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date | null;
}

interface McpTokenRow {
  id: string;
  user_id: string;
  name: string;
  scope: McpScope;
  created_at: Date;
  expires_at: Date;
  last_used_at: Date | null;
}

const toToken = (row: McpTokenRow): McpToken => ({
  id: row.id,
  userId: row.user_id,
  name: row.name,
  scope: row.scope,
  createdAt: new Date(row.created_at),
  expiresAt: new Date(row.expires_at),
  lastUsedAt: row.last_used_at ? new Date(row.last_used_at) : null,
});

/** The list keeps an expired token this long, so the user sees why a client stopped. */
const EXPIRED_LISTED_MS = 7 * DAY_MS;

/** The token as the API shows it at `now`: never the value or the hash. */
export const mcpTokenView = (token: McpToken, now: Date) => ({
  id: token.id,
  name: token.name,
  scope: token.scope,
  createdAt: token.createdAt.toISOString(),
  expiresAt: token.expiresAt.toISOString(),
  lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
  expired: token.expiresAt <= now,
});

const COLUMNS =
  "id, user_id, name, scope, created_at, expires_at, last_used_at";

export class McpTokens {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Makes a token. The value is in the return only, never stored. */
  async create(
    userId: string,
    name: string,
    scope: McpScope,
    expiresInDays: number,
  ): Promise<{ value: string; token: McpToken }> {
    const value = `${MCP_TOKEN_PREFIX}${randomToken(32)}`;
    const now = this.now();
    const row = await one<McpTokenRow>(
      this.db,
      `INSERT INTO mcp_tokens (id, user_id, name, scope, token_hash, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLUMNS}`,
      [
        crypto.randomUUID(),
        userId,
        name,
        scope,
        sha256(value),
        now,
        new Date(now.getTime() + expiresInDays * DAY_MS),
      ],
    );
    return { value, token: toToken(row as McpTokenRow) };
  }

  /**
   * A user's tokens that are not revoked, newest first: the live tokens and
   * the tokens that expired in the last 7 days.
   */
  async list(userId: string): Promise<McpToken[]> {
    const rows = await this.db.query<McpTokenRow>(
      `SELECT ${COLUMNS} FROM mcp_tokens
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $2
       ORDER BY created_at DESC, id`,
      [userId, new Date(this.now().getTime() - EXPIRED_LISTED_MS)],
    );
    return rows.map(toToken);
  }

  /** Revokes a live token of this user. Undefined if it has none with this ID. */
  async revoke(userId: string, id: string): Promise<McpToken | undefined> {
    const now = this.now();
    const row = await one<McpTokenRow>(
      this.db,
      `UPDATE mcp_tokens SET revoked_at = $3
       WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > $3
       RETURNING ${COLUMNS}`,
      [id, userId, now],
    );
    return row && toToken(row);
  }

  /**
   * Finds the live token for a Bearer value, with its user, and marks it
   * used. `token.scope` is its scope. Undefined for a value that is unknown,
   * revoked, or expired.
   */
  async resolve(
    value: string | undefined,
  ): Promise<{ token: McpToken; user: User } | undefined> {
    if (!value) return undefined;
    const now = this.now();
    const row = await one<McpTokenRow & Record<string, unknown>>(
      this.db,
      `SELECT t.id, t.user_id, t.name, t.scope, t.created_at, t.expires_at,
         t.last_used_at, u.username, u.display_name, u.is_admin
       FROM mcp_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND t.expires_at > $2`,
      [sha256(value), now],
    );
    if (!row) return undefined;
    const token = toToken(row);
    if (
      token.lastUsedAt === null ||
      now.getTime() - token.lastUsedAt.getTime() > TOUCH_MS
    ) {
      await this.db.query(
        "UPDATE mcp_tokens SET last_used_at = $2 WHERE id = $1",
        [token.id, now],
      );
    }
    return { token, user: toUser({ ...row, id: row.user_id }) };
  }
}
