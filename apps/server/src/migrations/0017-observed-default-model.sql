-- The model that Claude Code's default ran last for each user (#386): the
-- `system`/`init` model of the user's latest turn with a null model.
ALTER TABLE users ADD COLUMN observed_default_model text;
