-- Personal MCP tokens (#509). Only the SHA-256 hash of the value is kept,
-- as for sessions. last_used_at is null until the first use.
CREATE TABLE mcp_tokens (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('read', 'send')),
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX mcp_tokens_user ON mcp_tokens(user_id);
