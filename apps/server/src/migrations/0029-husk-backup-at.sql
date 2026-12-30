-- The archived husk delete (#667). backup_at is when a stop job of the
-- server wrote the husk's backup, set with backup_host_id. Null for a husk
-- with no such backup, such as one that a host reported as stopped.
ALTER TABLE husks ADD COLUMN backup_at timestamptz;
