-- The project's repo when a template build started (#228). A build that
-- ends after a re-point builds once more with the new remote. Null for a
-- row from before this migration.
ALTER TABLE templates ADD COLUMN repo text;
