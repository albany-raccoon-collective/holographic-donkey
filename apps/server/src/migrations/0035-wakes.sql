-- Wakes (#771). A wake turn has messages.source 'wake' and wake_kind
-- 'turn-ended' (with wake_thread_id and wake_turn_id: the watched turn),
-- 'timer' (with wake_wakeup_id), or 'husk'. wake_turns holds the kept lines
-- of each wake turn: later wakes join a queued wake turn (W4). turns.
-- notify_thread_id is the notify thread of a call with notify (W1).
-- wake_outbox holds the turn-end wakes that the transaction of a turn end
-- wrote, until the delivery queues them; it has no foreign key, so that a
-- turn end takes no lock on the notify thread's row. thread_subscriptions
-- has one row for each pair of threads; unsubscribe deletes it. A wakeup
-- is pending until it fires, is cancelled, or is dropped. husk_wakes keeps
-- the answer of each hd-wake call by husk and wake ID, and counts the
-- queued ones for the rate limit (W6). github_poll_deployments holds the
-- deployments that the poller reads until their status is final, for
-- deploy.completed (W3).
ALTER TABLE messages ADD COLUMN wake_kind text;
ALTER TABLE messages ADD COLUMN wake_thread_id text;
ALTER TABLE messages ADD COLUMN wake_turn_id text;
ALTER TABLE messages ADD COLUMN wake_wakeup_id text;
ALTER TABLE turns ADD COLUMN notify_thread_id text;
CREATE TABLE wake_turns (
  turn_id text PRIMARY KEY,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  lines int NOT NULL,
  dropped int NOT NULL DEFAULT 0,
  body text NOT NULL
);
CREATE INDEX wake_turns_thread ON wake_turns(thread_id);
CREATE TABLE wake_outbox (
  id bigserial PRIMARY KEY,
  thread_id text NOT NULL,
  watch_thread_id text NOT NULL,
  turn_id text NOT NULL,
  outcome text NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (thread_id, turn_id)
);
CREATE TABLE thread_subscriptions (
  id text PRIMARY KEY,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  watch_thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  subscriber_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  UNIQUE (thread_id, watch_thread_id)
);
CREATE INDEX thread_subscriptions_watch ON thread_subscriptions(watch_thread_id);
CREATE TABLE wakeups (
  id text PRIMARY KEY,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  creator_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text text NOT NULL,
  fire_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  hop_count int NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'fired', 'cancelled', 'dropped')),
  ended_at timestamptz,
  turn_id text
);
CREATE INDEX wakeups_pending ON wakeups(fire_at) WHERE state = 'pending';
CREATE INDEX wakeups_thread ON wakeups(thread_id) WHERE state = 'pending';
CREATE TABLE husk_wakes (
  husk_id text NOT NULL,
  wake_id text NOT NULL,
  queued boolean NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (husk_id, wake_id)
);
CREATE INDEX husk_wakes_rate ON husk_wakes(husk_id, created_at) WHERE queued;
CREATE TABLE github_poll_deployments (
  repo text NOT NULL,
  deployment_id bigint NOT NULL,
  environment text NOT NULL,
  sha text,
  etag text,
  added_at timestamptz NOT NULL,
  PRIMARY KEY (repo, deployment_id)
);
