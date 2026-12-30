-- The instance kind of each host (#56 D7, #758): the host agent sends it
-- in each register, and the server writes it there. A host row from
-- before this migration ran only VMs, so the default is vm.
ALTER TABLE hosts ADD COLUMN instance_kind text NOT NULL DEFAULT 'vm'
  CHECK (instance_kind IN ('vm', 'container'));
