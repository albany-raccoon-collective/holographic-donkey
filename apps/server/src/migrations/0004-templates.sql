-- Setup templates (#81 part E). One row per build of a project on a host.
-- `build_job_id` is the build-template job's ID, which the host agent puts
-- in token.request and env.request. A row is `gone` when the host deleted
-- its template. `head_*` on projects is the base branch's head commit as
-- the last poll saw it, with GitHub's ETag for that branch.
CREATE TABLE templates (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  host_id text NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  base_commit text,
  name text,
  build_job_id text UNIQUE,
  state text NOT NULL CHECK (state IN ('building', 'ready', 'failed', 'gone')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- A build still running at this time fails (BUILD_TIMEOUT_MINUTES).
  expires_at timestamptz,
  built_at timestamptz
);
CREATE INDEX templates_project_host ON templates(project_id, host_id, created_at);
-- One build per project per host at a time.
CREATE UNIQUE INDEX templates_one_build ON templates(project_id, host_id)
  WHERE state = 'building';

ALTER TABLE projects ADD COLUMN head_branch text;
ALTER TABLE projects ADD COLUMN head_commit text;
ALTER TABLE projects ADD COLUMN head_etag text;
