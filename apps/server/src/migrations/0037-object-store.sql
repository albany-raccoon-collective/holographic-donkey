-- The object store for husks (#773). store_keys has one row for each key:
-- thread_id is the thread of a thread scope key, and null for a project
-- scope key. store_versions keeps the last 10 versions of each key, with
-- the value as base64 (a text value can hold a NUL, which a Postgres text
-- cannot), its size in bytes, and its writer. The writer's IDs have no
-- foreign key, so that a version keeps them for the trace. store_projects
-- has one row for each project with a store: each write of the project's
-- store takes it FOR UPDATE, so that the key and byte limits hold. A thread
-- delete deletes the keys of its thread scope, and a project delete the
-- keys of the project.
CREATE TABLE store_projects (
  project_id text PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE
);
CREATE TABLE store_keys (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  thread_id text REFERENCES threads(id) ON DELETE CASCADE,
  key text NOT NULL,
  latest_version int NOT NULL CHECK (latest_version >= 1),
  created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX store_keys_project ON store_keys(project_id, key) WHERE thread_id IS NULL;
CREATE UNIQUE INDEX store_keys_thread ON store_keys(thread_id, key) WHERE thread_id IS NOT NULL;
CREATE TABLE store_versions (
  key_id bigint NOT NULL REFERENCES store_keys(id) ON DELETE CASCADE,
  version int NOT NULL CHECK (version >= 1),
  kind text NOT NULL CHECK (kind IN ('text', 'file')),
  data text NOT NULL,
  size int NOT NULL CHECK (size >= 0),
  writer_user_id text NOT NULL,
  writer_thread_id text,
  writer_turn_id text,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (key_id, version)
);
