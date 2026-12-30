-- The Discord integration (#496). discord_bot keeps the one bot of the
-- server, which an admin sets: the bot token, sealed with the context
-- discord-bot-token, and the bot's user ID and name from Discord. It has at
-- most one row. project_discord_channels is the channel allowlist of each
-- project: the channel ID, and its name and guild ID as Discord gave them
-- when the owner set the list.
CREATE TABLE discord_bot (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  token_sealed text NOT NULL,
  bot_user_id text NOT NULL,
  bot_name text NOT NULL,
  set_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  set_at timestamptz NOT NULL
);
CREATE TABLE project_discord_channels (
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  channel_id text NOT NULL,
  name text NOT NULL,
  guild_id text NOT NULL,
  PRIMARY KEY (project_id, channel_id)
);
