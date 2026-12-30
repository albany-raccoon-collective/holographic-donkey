-- One git token for each husk and permission (#43): sealed, reused across
-- turns until it nears expiry, and revoked on GitHub when the husk pauses,
-- stops, fails, or is deleted, or its thread is deleted. repo and identity
-- are the project's when it was minted; a token for another one is not
-- reused. No foreign key: a row must outlive its husk row until revoked.
CREATE TABLE husk_git_tokens (
  husk_id text NOT NULL,
  permission text NOT NULL,
  token_sealed text NOT NULL,
  identity text NOT NULL,
  login text NOT NULL,
  repo text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (husk_id, permission)
);
