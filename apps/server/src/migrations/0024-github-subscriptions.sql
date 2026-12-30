-- GitHub subscriptions of threads (#579). A subscription matches the
-- events of its thread's project repo with seq > after_seq. The matcher
-- reads github_events after github_match_state.matched_seq, and adds one
-- github_deliveries row for each thread and event, in the transaction
-- that moves the cursor. A delivery row waits (turn_id null) until the
-- server sends it in a message; turn_id is set in the transaction that
-- inserts that message. messages.source is 'person' or 'github'; #370
-- adds 'agent'.
-- subject_author and subject_association are the author of the issue or
-- pull request of an event, whose text a title or branch is. head_repo
-- is the head repo of a CI result, such as a fork.
CREATE TABLE github_subscriptions (
  id text PRIMARY KEY,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  subscriber_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repo text NOT NULL,
  kinds jsonb NOT NULL,
  filter_type text NOT NULL CHECK (filter_type IN ('repo', 'number', 'branch')),
  filter_number int,
  filter_branch text,
  include_outside boolean NOT NULL DEFAULT false,
  after_seq bigint NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  end_reason text
);
CREATE INDEX github_subscriptions_thread ON github_subscriptions(thread_id) WHERE ended_at IS NULL;
CREATE INDEX github_subscriptions_user ON github_subscriptions(subscriber_user_id) WHERE ended_at IS NULL;
CREATE TABLE github_match_state (
  id int PRIMARY KEY CHECK (id = 1),
  matched_seq bigint NOT NULL
);
INSERT INTO github_match_state (id, matched_seq)
  SELECT 1, coalesce(max(seq), 0) FROM github_events;
CREATE TABLE github_deliveries (
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  event_seq bigint NOT NULL REFERENCES github_events(seq) ON DELETE CASCADE,
  subscription_id text NOT NULL REFERENCES github_subscriptions(id) ON DELETE CASCADE,
  queued_at timestamptz NOT NULL,
  turn_id text,
  delivered_at timestamptz,
  PRIMARY KEY (thread_id, event_seq)
);
CREATE INDEX github_deliveries_waiting ON github_deliveries(thread_id) WHERE turn_id IS NULL;
ALTER TABLE messages ADD COLUMN source text NOT NULL DEFAULT 'person';
ALTER TABLE github_events ADD COLUMN subject_author text;
ALTER TABLE github_events ADD COLUMN subject_association text;
ALTER TABLE github_events ADD COLUMN head_repo text;
ALTER TABLE github_poll_prs ADD COLUMN author text;
ALTER TABLE github_poll_prs ADD COLUMN author_association text;
ALTER TABLE github_poll_prs ADD COLUMN head_repo text;
