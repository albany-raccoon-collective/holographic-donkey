-- A spawn that a host agent restart cut (#937). spawn_retried_at is set
-- when the server spawns one more time after such a cut, and cleared by a
-- spawn that works or by the failure of the retry. So a server restart
-- does not give a second retry.
ALTER TABLE threads ADD COLUMN spawn_retried_at timestamptz;
