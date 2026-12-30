-- The integration gateway (#495). integration_clients keeps the OAuth
-- client that dynamic client registration gave for each issuer and
-- redirect URI, so the server registers one time (a new registration
-- orphans the grants of the old one). client_sealed is the client JSON,
-- sealed with the context integration-client:<issuer>|<redirect_uri>.
-- integration_grants keeps each user's grant: the access and refresh
-- tokens, sealed with the context integration-access:<integration>:<user>
-- and integration-refresh:<integration>:<user>. A grant in state
-- needs-sign-in has no tokens. A refresh takes the row FOR UPDATE.
-- integration_oauth_states keeps one pending sign-in: the SHA-256 of its
-- state, the user and the session that started it, and its PKCE
-- verifier, sealed with the context integration-verifier:<state_hash>. project_integrations lists the
-- integrations that the threads of a project can use; write is false for
-- read-only mode (#491 I4).
CREATE TABLE integration_clients (
  issuer text NOT NULL,
  redirect_uri text NOT NULL,
  client_sealed text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (issuer, redirect_uri)
);
CREATE TABLE integration_grants (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  integration text NOT NULL,
  issuer text NOT NULL,
  redirect_uri text NOT NULL,
  state text NOT NULL CHECK (state IN ('connected', 'needs-sign-in')),
  access_sealed text,
  refresh_sealed text,
  access_expires_at timestamptz,
  connected_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  last_used_at timestamptz,
  PRIMARY KEY (user_id, integration),
  CHECK ((state = 'connected') = (access_sealed IS NOT NULL)),
  CHECK (state = 'connected' OR refresh_sealed IS NULL)
);
CREATE TABLE integration_oauth_states (
  state_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id text NOT NULL,
  integration text NOT NULL,
  issuer text NOT NULL,
  redirect_uri text NOT NULL,
  verifier_sealed text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX integration_oauth_states_user
  ON integration_oauth_states (user_id, integration);
CREATE TABLE project_integrations (
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  integration text NOT NULL,
  write boolean NOT NULL DEFAULT false,
  PRIMARY KEY (project_id, integration)
);
