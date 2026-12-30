-- Portals (#158). A portal is a port of a thread's husk that members open
-- at <thread id>-p<port>.<PORTAL_DOMAIN>. A portal session is the
-- __Host-hd_portal cookie of one portal host; it works only while its web
-- session does. husks.last_portal_at is the last portal request.
CREATE TABLE portals (
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  port int NOT NULL CHECK (port BETWEEN 1 AND 65535),
  created_by text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (thread_id, port)
);

CREATE TABLE portal_sessions (
  id text PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  port int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX portal_sessions_session ON portal_sessions(session_id);

ALTER TABLE husks ADD COLUMN last_portal_at timestamptz;
