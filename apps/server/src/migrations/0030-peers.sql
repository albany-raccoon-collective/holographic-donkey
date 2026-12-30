-- HD peers (#675, #706). A peer is a Claude Code session outside HD that
-- its owner registers. It is soft-deleted, so that its messages and the
-- sources of its turns stay. peer_senders and peer_threads hold the
-- allowed senders and the linked threads, in the owner's order. A peer has
-- at most one live token: only its SHA-256 hash is kept, as for MCP tokens.
-- peer_messages holds the text of each message in both directions:
-- `to-peer` from a thread, with the sending turn (null for a personal MCP
-- token) and its sender, and `from-peer` to a thread, with the turn that it
-- made. A message expires 24 h after it is made. A peer message's turn has
-- source 'peer', with the peer, the peer message, and the `to-peer` message
-- that it answers. source_peer_id is null after a delete of the peer row
-- (only through a delete of its owner's user row); source_peer_ref keeps
-- the peer's ID, with no foreign key, for the turn's source (#724).
CREATE TABLE peers (
  id text PRIMARY KEY,
  owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  mode text NOT NULL CHECK (mode IN ('off', 'reply-only', 'open')),
  created_at timestamptz NOT NULL,
  deleted_at timestamptz
);
CREATE UNIQUE INDEX peers_owner_name ON peers(owner_user_id, name) WHERE deleted_at IS NULL;
CREATE TABLE peer_senders (
  peer_id text NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  position int NOT NULL,
  PRIMARY KEY (peer_id, user_id)
);
CREATE TABLE peer_threads (
  peer_id text NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  position int NOT NULL,
  PRIMARY KEY (peer_id, thread_id)
);
CREATE INDEX peer_threads_thread ON peer_threads(thread_id);
CREATE TABLE peer_tokens (
  id text PRIMARY KEY,
  peer_id text NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX peer_tokens_peer ON peer_tokens(peer_id) WHERE revoked_at IS NULL;
CREATE TABLE peer_messages (
  id text PRIMARY KEY,
  peer_id text NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  direction text NOT NULL CHECK (direction IN ('to-peer', 'from-peer')),
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  turn_id text,
  sender_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  in_reply_to text REFERENCES peer_messages(id) ON DELETE SET NULL,
  hop_count int NOT NULL CHECK (hop_count >= 0),
  state text NOT NULL CHECK (state IN ('queued', 'delivered', 'acked', 'expired')),
  text text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX peer_messages_inbox ON peer_messages(peer_id, created_at) WHERE direction = 'to-peer' AND state IN ('queued', 'delivered');
CREATE INDEX peer_messages_peer ON peer_messages(peer_id, created_at);
CREATE INDEX peer_messages_reply ON peer_messages(in_reply_to) WHERE in_reply_to IS NOT NULL;
CREATE INDEX peer_messages_turn ON peer_messages(turn_id) WHERE turn_id IS NOT NULL;
ALTER TABLE messages ADD COLUMN source_peer_id text REFERENCES peers(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN source_peer_ref text;
ALTER TABLE messages ADD COLUMN source_peer_message_id text;
ALTER TABLE messages ADD COLUMN peer_in_reply_to text;
