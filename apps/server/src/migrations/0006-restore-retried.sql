-- A failed restore (#132). restore_retried_at is set after the first
-- restore-failed spawn, and cleared by a spawn that works. The thread is
-- blocked while restore_failed_at is set: its turns fail at once until a
-- member chooses Start fresh. A notice is a line the server posts in a
-- thread, such as after Start fresh.
ALTER TABLE threads ADD COLUMN restore_retried_at timestamptz;
ALTER TABLE threads ADD COLUMN restore_failed_message text;
ALTER TABLE threads ADD COLUMN restore_failed_at timestamptz;
CREATE TABLE thread_notices (
  id bigserial PRIMARY KEY,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX thread_notices_thread ON thread_notices(thread_id, id);
