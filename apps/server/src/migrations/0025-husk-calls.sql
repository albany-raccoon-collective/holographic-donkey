-- Husk calls (#370, #367 D5 A). A message that a husk call sends has
-- source 'agent', and the thread and turn of the call. A thread that a
-- husk call starts has the calling thread as its parent, for cleanup and
-- display only. Threads are soft-deleted, so the parent stays.
ALTER TABLE messages ADD COLUMN source_thread_id text REFERENCES threads(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN source_turn_id text;
ALTER TABLE threads ADD COLUMN parent_thread_id text REFERENCES threads(id) ON DELETE SET NULL;
