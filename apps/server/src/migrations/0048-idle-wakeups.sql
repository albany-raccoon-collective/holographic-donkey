-- Idle wakeups (#942). idle_for is the idleFor of schedule_wakeup, in
-- seconds. Each time another wake of the thread is queued or a turn of the
-- thread starts, fire_at moves to that time plus idle_for. Null for a
-- fixed wakeup, also for each wakeup from before this migration.
ALTER TABLE wakeups ADD COLUMN idle_for int CHECK (idle_for > 0);
