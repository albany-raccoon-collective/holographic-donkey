-- Per-user thread pins (#784). A pin is only for its user. The pin of a
-- deleted thread stays, and the list does not show it while the thread is
-- deleted.
CREATE TABLE thread_pins (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  pinned_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, thread_id)
);
