-- The path of a person's message (#939), from the auth of its request:
-- 'web' for a browser session, 'mcp' for an MCP token, with the token's ID
-- and its name at the time of the message. Never the token value or its
-- hash. Null for the messages before #939 and for the other sources: an
-- unknown path. No foreign key, so that the row keeps the token's ID.
ALTER TABLE messages ADD COLUMN via text CHECK (via IN ('web', 'mcp'));
ALTER TABLE messages ADD COLUMN via_token_id text;
ALTER TABLE messages ADD COLUMN via_token_name text;
ALTER TABLE messages ADD CONSTRAINT messages_via_token CHECK (
  (via = 'mcp') = (via_token_id IS NOT NULL AND via_token_name IS NOT NULL)
  AND (via IS NOT NULL OR (via_token_id IS NULL AND via_token_name IS NULL))
);
