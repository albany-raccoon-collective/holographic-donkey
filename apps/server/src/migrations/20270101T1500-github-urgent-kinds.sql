-- The urgent kinds of a GitHub subscription (#1108). While a turn of the
-- thread is queued or running, only a batch with an event of an urgent kind
-- goes as its own turn after 5 minutes. A row from before this migration
-- gets the default of the protocol, DEFAULT_URGENT_GITHUB_KINDS.
ALTER TABLE github_subscriptions
  ADD COLUMN urgent_kinds jsonb NOT NULL DEFAULT '["deploy.waiting"]';
