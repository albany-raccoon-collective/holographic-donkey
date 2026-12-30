-- An effort for each turn (#331). Each is null (Claude Code's default) or
-- an EffortSchema value; the API checks the value. old_runner_noticed is
-- true once the thread has the turn's old-runner effort notice.
ALTER TABLE users ADD COLUMN default_effort text;
ALTER TABLE turns ADD COLUMN effort text;
ALTER TABLE turns ADD COLUMN old_runner_noticed boolean NOT NULL DEFAULT false;
