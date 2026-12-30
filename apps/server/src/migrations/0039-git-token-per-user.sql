-- One cached git token for each GitHub user of a husk (#765): the key
-- gets user_id, so a mint for one user does not replace and revoke the
-- token of another user. A bot token has the user '' (a key column cannot
-- be null). A row from before this migration with a null user gets '':
-- a bot row stays valid, and a creator row matches no user, as before.
--
-- The GitHub logins that count as the thread's own account (#764): each
-- login for which the server gave a user token to a turn of the thread,
-- in lower case. They stay for the life of the thread.
UPDATE husk_git_tokens SET user_id = '' WHERE user_id IS NULL;
ALTER TABLE husk_git_tokens ALTER COLUMN user_id SET DEFAULT '';
ALTER TABLE husk_git_tokens ALTER COLUMN user_id SET NOT NULL;
ALTER TABLE husk_git_tokens DROP CONSTRAINT husk_git_tokens_pkey;
ALTER TABLE husk_git_tokens ADD PRIMARY KEY (husk_id, permission, user_id);
CREATE TABLE thread_github_logins (
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  login text NOT NULL,
  PRIMARY KEY (thread_id, login)
);
