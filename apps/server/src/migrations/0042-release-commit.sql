-- The release commit at the last start of the server (#880). At each start
-- the server compares it with the commit of the release file. If both are
-- known and differ, each thread with a running turn gets a notice. Null
-- until a start reads a valid commit.
ALTER TABLE install_settings ADD COLUMN release_commit text;
