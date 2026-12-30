-- The sidebar's "Your turn" and "Archived" groups (#460). last_seen_at is
-- when the member last opened the thread page. Existing members count as
-- having seen their threads now, so the first deploy puts no old thread
-- under "Your turn". archived_at is set by any member and cleared by
-- Unarchive or a new message.
ALTER TABLE thread_members ADD COLUMN last_seen_at timestamptz;
UPDATE thread_members SET last_seen_at = now();
ALTER TABLE threads ADD COLUMN archived_at timestamptz;
