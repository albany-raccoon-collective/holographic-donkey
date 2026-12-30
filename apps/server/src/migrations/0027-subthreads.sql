-- Subthreads (#613, #608 stage 1). A subthread has no husk of its own: it
-- runs in the husk of husk_thread_id, the thread that owns the husk. That
-- thread is never a subthread. Null for a thread.
ALTER TABLE threads ADD COLUMN husk_thread_id text REFERENCES threads(id);
CREATE INDEX threads_husk_thread ON threads(husk_thread_id) WHERE husk_thread_id IS NOT NULL;
