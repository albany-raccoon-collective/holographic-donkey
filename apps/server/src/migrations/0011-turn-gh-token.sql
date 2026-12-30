-- A gh token for each turn (#264): sealed until the turn ends, then
-- revoked on GitHub. gh_identity is the GithubIdentityKind it acts as.
ALTER TABLE turn_tokens ADD COLUMN gh_token_sealed text;
ALTER TABLE turn_tokens ADD COLUMN gh_identity text;
