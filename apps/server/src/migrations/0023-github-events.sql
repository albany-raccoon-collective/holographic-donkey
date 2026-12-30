-- GitHub events of watched repos (#578). github-events.ts stores each
-- event one time by its key, and deletes it 7 days after recorded_at.
-- github_poll_lists keeps the ETag and the cursor (the newest updated_at
-- read) of each list of a repo. started_at is the time of the first read:
-- no event before it is stored. github_poll_runs holds the Actions runs
-- that are not completed, each read with its own ETag until it completes.
-- github_poll_prs holds the pull requests whose reviews and head commit
-- statuses the poller reads, with an ETag for each. seen_updated_at is
-- the issues list updated_at that the poller last handled. A closed pull
-- request is read one more time (done), and its row stays for 1 day, so
-- that the list overlap does not read it again.
CREATE TABLE github_events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key text NOT NULL UNIQUE,
  kind text NOT NULL,
  repo text NOT NULL,
  number int,
  sha text,
  branch text,
  pr_numbers jsonb NOT NULL DEFAULT '[]',
  actor text,
  author_association text,
  url text NOT NULL,
  at timestamptz NOT NULL,
  excerpt text NOT NULL DEFAULT '' CHECK (char_length(excerpt) <= 500),
  recorded_at timestamptz NOT NULL
);
CREATE INDEX github_events_recorded ON github_events(recorded_at);
CREATE INDEX github_events_repo ON github_events(repo, seq);
CREATE TABLE github_poll_lists (
  repo text NOT NULL,
  list text NOT NULL,
  etag text,
  cursor timestamptz NOT NULL,
  started_at timestamptz NOT NULL,
  PRIMARY KEY (repo, list)
);
CREATE TABLE github_poll_runs (
  repo text NOT NULL,
  run_id bigint NOT NULL,
  etag text,
  added_at timestamptz NOT NULL,
  PRIMARY KEY (repo, run_id)
);
CREATE TABLE github_poll_prs (
  repo text NOT NULL,
  number int NOT NULL,
  url text NOT NULL,
  head_sha text NOT NULL,
  branch text NOT NULL,
  reviews_etag text,
  reviews_since timestamptz NOT NULL,
  status_etag text,
  status_since timestamptz NOT NULL,
  started_at timestamptz NOT NULL,
  seen_updated_at timestamptz,
  closed boolean NOT NULL DEFAULT false,
  done boolean NOT NULL DEFAULT false,
  changed_at timestamptz NOT NULL,
  PRIMARY KEY (repo, number)
);
