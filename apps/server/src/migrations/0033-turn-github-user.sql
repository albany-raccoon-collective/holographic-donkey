-- The GitHub user of each turn and of each git token (#755). A turn of a
-- sender who is not the creator, on a public-read-write thread of a
-- creator project, acts on GitHub as its sender. A cached git token is
-- reused only for the same user. Null for a bot token, and for the rows
-- before this migration: a null turn user is the creator, and a null git
-- token user matches no creator user, so that token is minted again.
ALTER TABLE turn_tokens ADD COLUMN github_user_id text;
ALTER TABLE husk_git_tokens ADD COLUMN user_id text;
