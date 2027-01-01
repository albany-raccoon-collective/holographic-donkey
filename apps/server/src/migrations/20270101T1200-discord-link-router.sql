-- The Discord account link and the router thread (#1036 part 6, #1048).
--
-- discord_link_codes: the one-time codes of `/hd link`. The server keeps
-- only the SHA-256 of a code, never the code. A code is for the Discord
-- user who ran the command, is good until expires_at (10 minutes), and
-- works one time: a link sets used_at. A new code of the same Discord user
-- replaces the old one.
CREATE TABLE discord_link_codes (
  code_hash text PRIMARY KEY,
  discord_user_id text NOT NULL,
  discord_name text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX discord_link_codes_user ON discord_link_codes(discord_user_id);

-- discord_links: one Discord user for each HD user, and one HD user for
-- each Discord user. A new link replaces the old one.
CREATE TABLE discord_links (
  discord_user_id text PRIMARY KEY,
  user_id text NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  discord_name text NOT NULL,
  linked_at timestamptz NOT NULL
);

-- discord_router: one row. project_id is the Discord project that the
-- integration made (no repo, #1032). thread_id is the router thread, which
-- the first enable made; its creator pays for each router turn. enabled is
-- the admin switch.
CREATE TABLE discord_router (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  enabled boolean NOT NULL DEFAULT false,
  project_id text REFERENCES projects(id),
  thread_id text REFERENCES threads(id),
  updated_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL
);
