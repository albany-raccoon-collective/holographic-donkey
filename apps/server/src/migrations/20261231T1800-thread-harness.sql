-- The harness of a thread (#1067, #1035): the CLI in the husk that runs the
-- thread's turns. It is fixed when the thread starts. Each existing thread
-- runs Claude Code, so it gets `claude-code`.
ALTER TABLE threads ADD COLUMN harness text NOT NULL DEFAULT 'claude-code';
