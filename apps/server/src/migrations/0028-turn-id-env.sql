-- Turns at the same time in one husk (#617). turn_id_env is true once the
-- server sent the turn's turn.start with turnIdEnv, so the runner set
-- HD_TURN_ID and the turn's calls name it. A husk runs a second turn only
-- while each of its running turns has it.
ALTER TABLE turns ADD COLUMN turn_id_env boolean NOT NULL DEFAULT false;
