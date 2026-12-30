-- The first cancel of a running turn (#513). A repeat cancel sends the
-- stop again but writes no second mcp.turn-cancelled audit row.
ALTER TABLE turns ADD COLUMN cancel_requested_at timestamptz;
