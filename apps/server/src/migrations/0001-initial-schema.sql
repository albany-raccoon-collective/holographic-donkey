CREATE TABLE users (
  id text PRIMARY KEY,
  username text NOT NULL UNIQUE,
  display_name text NOT NULL,
  password_hash text NOT NULL,
  is_admin boolean NOT NULL DEFAULT false,
  totp_secret_sealed text,
  totp_last_step bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE recovery_codes (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash text NOT NULL UNIQUE,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE passkeys (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE,
  public_key text NOT NULL,
  counter bigint NOT NULL,
  transports jsonb NOT NULL DEFAULT '[]',
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

CREATE TABLE sessions (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  csrf_token text NOT NULL,
  stage text NOT NULL,
  reauth_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  user_agent text NOT NULL DEFAULT '',
  ip text NOT NULL DEFAULT ''
);
CREATE INDEX sessions_user ON sessions(user_id);

-- Single-use, short-lived values: WebAuthn challenges, pending TOTP
-- secrets, and GitHub OAuth state. Bound to a session, or before login to
-- the hash of the browser's CSRF cookie.
CREATE TABLE auth_challenges (
  id text PRIMARY KEY,
  kind text NOT NULL,
  session_id text REFERENCES sessions(id) ON DELETE CASCADE,
  anon_hash text,
  lookup_hash text,
  data jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE invites (
  id text PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  created_by text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  used_by text REFERENCES users(id)
);

CREATE TABLE audit_log (
  id serial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  action text NOT NULL,
  actor_user_id text,
  subject_user_id text,
  ip text NOT NULL DEFAULT '',
  details jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE github_connections (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  github_user_id bigint NOT NULL,
  login text NOT NULL,
  access_token_sealed text NOT NULL,
  access_expires_at timestamptz,
  refresh_token_sealed text,
  refresh_expires_at timestamptz,
  connected_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE anthropic_credentials (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  value_sealed text NOT NULL,
  last4 text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE projects (
  id text PRIMARY KEY,
  owner_user_id text NOT NULL REFERENCES users(id),
  repo text NOT NULL,
  base_branch text NOT NULL,
  husk_size jsonb NOT NULL,
  github_identity text NOT NULL,
  installation_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE TABLE threads (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects(id),
  creator_user_id text NOT NULL REFERENCES users(id),
  title text NOT NULL,
  claude_session_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE TABLE thread_members (
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, user_id)
);

CREATE TABLE hosts (
  id text PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  capacity jsonb
);

CREATE TABLE husks (
  id text PRIMARY KEY,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  host_id text REFERENCES hosts(id),
  state text NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX husks_thread ON husks(thread_id);

-- The turn ID is the message's idempotency key: one message, one turn.
CREATE TABLE messages (
  turn_id text PRIMARY KEY,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  sender_user_id text NOT NULL REFERENCES users(id),
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE turns (
  id text PRIMARY KEY REFERENCES messages(turn_id) ON DELETE CASCADE,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  sender_user_id text NOT NULL REFERENCES users(id),
  husk_id text REFERENCES husks(id),
  status text NOT NULL,
  reason text,
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  ended_at timestamptz
);
CREATE INDEX turns_thread ON turns(thread_id, queued_at);

CREATE TABLE turn_events (
  seq bigserial PRIMARY KEY,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  turn_id text NOT NULL,
  event jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX turn_events_thread ON turn_events(thread_id, seq);

-- Claims follow TurnTokenClaimsSchema. The token itself is sealed so the
-- control plane can hand it to the husk's apiKeyHelper while the turn runs,
-- and is wiped when the turn ends.
CREATE TABLE turn_tokens (
  token_hash text PRIMARY KEY,
  turn_id text NOT NULL UNIQUE REFERENCES turns(id) ON DELETE CASCADE,
  thread_id text NOT NULL,
  sender_user_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  token_sealed text,
  revoked_at timestamptz
);

CREATE TABLE usage (
  id serial PRIMARY KEY,
  turn_id text NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id),
  input_tokens bigint NOT NULL,
  output_tokens bigint NOT NULL,
  cache_creation_input_tokens bigint NOT NULL DEFAULT 0,
  cache_read_input_tokens bigint NOT NULL DEFAULT 0,
  model text,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX usage_user ON usage(user_id);
CREATE INDEX usage_turn ON usage(turn_id);
