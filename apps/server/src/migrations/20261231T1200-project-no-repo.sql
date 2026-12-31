-- A project with no repo (#1032): `repo` and `base_branch` are null for it,
-- and `name` is the label that the creator gives. A project with a repo can
-- also have a name. `github_identity` keeps its value. The other tables that
-- have `repo NOT NULL` do not change, because the server refuses each write
-- for a project with no repo before the write.
ALTER TABLE projects ALTER COLUMN repo DROP NOT NULL;
ALTER TABLE projects ALTER COLUMN base_branch DROP NOT NULL;
ALTER TABLE projects ADD COLUMN name text;
