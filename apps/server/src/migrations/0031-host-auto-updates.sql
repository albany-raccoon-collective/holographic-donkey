-- The auto-update report of a host (#702, option A and 2a of #691): only
-- the last report of each host, and when the server got it. A new report
-- replaces the row.
CREATE TABLE host_auto_updates (
  host_id text PRIMARY KEY REFERENCES hosts(id) ON DELETE CASCADE,
  report jsonb NOT NULL,
  received_at timestamptz NOT NULL
);
