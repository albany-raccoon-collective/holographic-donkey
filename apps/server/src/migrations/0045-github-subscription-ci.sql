-- The ci mode of a GitHub subscription (#925): 'each-run' (as before) or
-- 'settled'. github_poll_runs.head_sha is the head of a run that is not
-- completed; it is null for a row from before this migration until the
-- poller reads the run again. github_events.pending_runs is, for the
-- ci.completed of a run, the count of the other runs of the same head
-- that were not completed when the store recorded the event. It is null
-- for all other events.
ALTER TABLE github_subscriptions ADD COLUMN ci text NOT NULL DEFAULT 'each-run'
  CHECK (ci IN ('each-run', 'settled'));
ALTER TABLE github_poll_runs ADD COLUMN head_sha text;
ALTER TABLE github_events ADD COLUMN pending_runs int;
