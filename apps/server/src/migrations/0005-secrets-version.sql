-- Secrets for setup (#97). Each change to a project secret increments
-- projects.secrets_version. templates.secrets_version is the project's
-- version when the build started, or when it read the secrets with
-- env.request. A template with a lower version than its project is out of
-- date: a spawn never copies it.
ALTER TABLE projects ADD COLUMN secrets_version int NOT NULL DEFAULT 0;
ALTER TABLE templates ADD COLUMN secrets_version int NOT NULL DEFAULT 0;
