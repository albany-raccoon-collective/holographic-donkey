-- The reruns of the failed jobs of each GitHub Actions run with the tool
-- rerun_failed_jobs (#940), so that the limit of 2 holds across a restart
-- of the server. run_id is GitHub's run ID, which is unique on GitHub, so
-- a rename of the repo does not reset the count. repo is the project's
-- repo at the first rerun, in lower case. A row has no foreign keys, so
-- that a thread or project delete does not reset the count.
CREATE TABLE ci_reruns (
  run_id bigint PRIMARY KEY,
  repo text NOT NULL,
  reruns int NOT NULL CHECK (reruns >= 0),
  updated_at timestamptz NOT NULL
);
