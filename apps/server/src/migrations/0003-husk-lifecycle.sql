-- Husk lifecycle (#115). The server always writes the two use times; the
-- defaults only fill rows from before this migration. backup_host_id is
-- the host that keeps the husk's backup, after a stop wrote one, until a
-- spawn restores it or a thread delete removes it. restored is null for a
-- husk that had nothing to restore, false when the agent lost its earlier
-- turns. waiting says why a queued turn has not started.
ALTER TABLE husks
  ADD COLUMN last_work_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN last_interaction_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN backup_host_id text REFERENCES hosts(id),
  ADD COLUMN restored boolean;
ALTER TABLE users ADD COLUMN max_concurrent_turns int CHECK (max_concurrent_turns > 0);
-- Why a queued turn waits: 'cap', 'room', or 'template'. #116 adds the
-- same column, so IF NOT EXISTS keeps one.
ALTER TABLE turns ADD COLUMN IF NOT EXISTS waiting text;
CREATE INDEX turns_sender_active ON turns(sender_user_id) WHERE status IN ('queued', 'running');
