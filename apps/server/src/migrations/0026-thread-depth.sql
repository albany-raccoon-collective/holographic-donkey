-- Depth and limits (#371, #367 D3). depth: 0 for a thread that a person
-- started, else the parent's depth plus 1. parent_turn_id: the turn whose
-- husk call started the thread, for the starts-per-turn limit. hop_count:
-- 0 for a message from a person or from GitHub events, else the sending
-- turn's count plus 1. Existing agent messages keep hop count 0.
ALTER TABLE threads ADD COLUMN depth integer NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN parent_turn_id text;
ALTER TABLE messages ADD COLUMN hop_count integer NOT NULL DEFAULT 0;
CREATE INDEX threads_parent_turn ON threads(parent_turn_id) WHERE parent_turn_id IS NOT NULL;
CREATE INDEX threads_agent_started ON threads(creator_user_id) WHERE parent_thread_id IS NOT NULL;
CREATE INDEX messages_source_turn ON messages(source_turn_id) WHERE source_turn_id IS NOT NULL;
WITH RECURSIVE d(id, depth) AS (
  SELECT id, 0 FROM threads WHERE parent_thread_id IS NULL
  UNION ALL
  SELECT t.id, d.depth + 1 FROM threads t JOIN d ON t.parent_thread_id = d.id
)
UPDATE threads SET depth = d.depth FROM d WHERE threads.id = d.id AND d.depth > 0;
UPDATE threads SET parent_turn_id = m.source_turn_id FROM messages m
WHERE threads.parent_thread_id IS NOT NULL AND m.thread_id = threads.id
  AND m.source = 'agent'
  AND m.turn_id = (SELECT f.id FROM turns f WHERE f.thread_id = threads.id
                   ORDER BY f.queued_at, f.id LIMIT 1);
