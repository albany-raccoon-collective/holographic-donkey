-- Each write git token that the relay served, for each thread that the
-- request covered (#776): the threads of the named turn, or of all running
-- turns of the husk. `submit_review` matches the pushes to a pull request
-- branch against these rows. A row has no foreign keys, so that it stays
-- after its thread or husk is deleted. The token sweep deletes rows that
-- expired more than 90 days ago. A cached token served again to the same
-- turn adds no row: the first grant of a token gives the earliest time.
CREATE TABLE git_write_grants (
  husk_id text NOT NULL,
  thread_id text NOT NULL,
  turn_id text NOT NULL,
  repo text NOT NULL,
  granted_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (husk_id, thread_id, turn_id, repo, expires_at)
);
CREATE INDEX git_write_grants_repo ON git_write_grants(repo, expires_at);
