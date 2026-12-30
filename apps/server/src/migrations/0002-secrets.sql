-- Secrets for husks (#80). A value is sealed with the context
-- secret:<scope>:<owner_id>:<name>. owner_id is a user ID or a project ID,
-- so the triggers delete a user's or a project's secrets with it.
CREATE TABLE secrets (
  id text PRIMARY KEY,
  scope text NOT NULL CHECK (scope IN ('user', 'project')),
  owner_id text NOT NULL,
  name text NOT NULL,
  value_sealed text NOT NULL,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (scope, owner_id, name)
);

CREATE FUNCTION delete_user_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM secrets WHERE scope = 'user' AND owner_id = OLD.id;
  RETURN OLD;
END $$;
CREATE TRIGGER users_delete_secrets AFTER DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION delete_user_secrets();

-- A project is deleted with deleted_at, or with DELETE.
CREATE FUNCTION delete_project_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM secrets WHERE scope = 'project' AND owner_id = OLD.id;
  RETURN OLD;
END $$;
CREATE TRIGGER projects_delete_secrets AFTER DELETE ON projects
  FOR EACH ROW EXECUTE FUNCTION delete_project_secrets();
CREATE TRIGGER projects_soft_delete_secrets AFTER UPDATE OF deleted_at ON projects
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION delete_project_secrets();
