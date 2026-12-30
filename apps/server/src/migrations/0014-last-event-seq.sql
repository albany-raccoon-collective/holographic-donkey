-- Per-turn runner event sequence number for restart replay (#305).
-- Tracks the highest turn.event seq stored (or accounted for by turn.dropped).
ALTER TABLE turns ADD COLUMN last_event_seq bigint NOT NULL DEFAULT 0;
