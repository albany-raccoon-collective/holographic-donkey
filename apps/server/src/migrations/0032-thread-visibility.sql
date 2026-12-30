-- Thread visibility (#718, #744). Each existing thread stays private. A
-- subthread uses the visibility of its owner thread. install_settings has
-- one row: the visibility that a new thread takes at creation.
ALTER TABLE threads ADD COLUMN visibility text NOT NULL DEFAULT 'private'
  CHECK (visibility IN ('private', 'public-read', 'public-read-write'));
CREATE INDEX threads_public ON threads(visibility) WHERE visibility <> 'private';
CREATE TABLE install_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  default_thread_visibility text NOT NULL DEFAULT 'private'
    CHECK (default_thread_visibility IN ('private', 'public-read', 'public-read-write'))
);
INSERT INTO install_settings (id) VALUES (true);
