-- A harness switch (#1087, #1061 part 2). The harness of a thread can change
-- between turns.
--
-- - `threads.seed_from_harness`: the harness that made the last part of the
--   transcript, when the next turn must rebuild its session from the
--   transcript (a seed turn): after a switch, or after a lost backup. Null
--   when the next turn resumes `claude_session_id`, or starts a new session.
-- - `thread_harness_sessions`: one session ID for each harness of the thread.
--   `claude_session_id` stays the session of the thread's current harness.
-- - `turns.seed_ref` and `turns.seed_from_harness`: the seed of one turn. The
--   runner gets the transcript with the turn token of that turn and this ref.
ALTER TABLE threads ADD COLUMN seed_from_harness text;
ALTER TABLE turns ADD COLUMN seed_ref text;
ALTER TABLE turns ADD COLUMN seed_from_harness text;
CREATE TABLE thread_harness_sessions (
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  harness text NOT NULL,
  session_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, harness)
);
INSERT INTO thread_harness_sessions (thread_id, harness, session_id)
  SELECT id, harness, claude_session_id FROM threads
  WHERE claude_session_id IS NOT NULL;
-- One notice for each seed turn that a runner cannot seed.
ALTER TABLE turns ADD COLUMN seed_noticed boolean NOT NULL DEFAULT false;
-- Start fresh until the next session of the thread: the spawn after it has
-- no backup, but its next turn is not a seed turn.
ALTER TABLE threads ADD COLUMN fresh_started boolean NOT NULL DEFAULT false;
-- The `turn.start.text` that the control plane sent for the turn (#1142): the
-- `seq` 0 prompt item of the turn in a transcript page.
ALTER TABLE turns ADD COLUMN start_text text;
