-- The expiry, repo, and login of a turn's sealed gh token (#269), so the
-- relay can serve the same token to the gh wrapper and mint a new one only
-- when it expires soon. A row from before #269 has null in all three, and
-- its first relay request mints a new token.
ALTER TABLE turn_tokens ADD COLUMN gh_expires_at timestamptz;
ALTER TABLE turn_tokens ADD COLUMN gh_repo text;
ALTER TABLE turn_tokens ADD COLUMN gh_login text;
