-- A spawn whose job timed out on the server (#902). The host job goes on,
-- so the next turn reads the stored result of the same job ID and applies
-- the spawn steps, then clears the column. Null for all other husks.
ALTER TABLE husks ADD COLUMN spawn_timed_out_at timestamptz;
