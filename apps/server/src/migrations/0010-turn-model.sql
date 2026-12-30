-- A model for each turn (#223). Each is null (Claude Code's default) or a
-- ModelChoiceSchema value; the API checks the value.
ALTER TABLE users ADD COLUMN default_model text;
ALTER TABLE turns ADD COLUMN model text;
