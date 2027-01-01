-- The Discord gateway source and subscribe_discord (#1036 part 5, #1047).
--
-- discord_subscriptions: one row for each subscription of a thread to an
-- allowlisted channel. A thread has at most one active row for each
-- channel. The sender of each wake turn is subscriber_user_id, the
-- thread's creator. When ended_at is set, the trigger writes the
-- subscription.ended event, as for GitHub subscriptions.
CREATE TABLE discord_subscriptions (
  id text PRIMARY KEY,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  subscriber_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  guild_id text NOT NULL,
  channel_id text NOT NULL,
  kinds jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  end_reason text
);
CREATE UNIQUE INDEX discord_subscriptions_active
  ON discord_subscriptions(thread_id, channel_id) WHERE ended_at IS NULL;
CREATE INDEX discord_subscriptions_channel
  ON discord_subscriptions(channel_id) WHERE ended_at IS NULL;

CREATE FUNCTION hd_discord_subscription_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM hd_thread_event('subscription.ended', NEW.thread_id,
    'subscription:' || NEW.id || ':ended',
    jsonb_build_object('source', 'discord', 'subscriptionId', NEW.id,
      'reason', NEW.end_reason),
    NEW.ended_at);
  RETURN NULL;
END $$;
CREATE TRIGGER hd_discord_subscription_events AFTER UPDATE OF ended_at ON discord_subscriptions
  FOR EACH ROW WHEN (OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL)
  EXECUTE FUNCTION hd_discord_subscription_events();

-- The backfill cursor of each Discord channel and Discord thread: the ID of
-- the newest message that the server recorded in it. After a failed resume
-- or a restart, the backfill reads the messages after it.
CREATE TABLE discord_channel_cursors (
  channel_id text PRIMARY KEY,
  last_message_id text NOT NULL,
  updated_at timestamptz NOT NULL
);

-- The last time that the gateway was connected. A channel with no cursor
-- is backfilled from this time.
CREATE TABLE discord_gateway_state (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  seen_at timestamptz NOT NULL
);
