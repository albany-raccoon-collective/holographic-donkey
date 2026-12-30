-- Re-point a project (#208). github_repo_id is GitHub's numeric repo ID,
-- null for a project made before this migration until its first re-point.
-- previous_repos holds the project's earlier names: husks cloned before a
-- re-point still ask for tokens with them.
ALTER TABLE projects ADD COLUMN github_repo_id bigint;
ALTER TABLE projects ADD COLUMN previous_repos jsonb NOT NULL DEFAULT '[]';
