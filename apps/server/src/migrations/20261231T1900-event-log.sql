-- The event log (#1036 part 2, #1044). hd_events holds one row for each
-- event. The transaction of each change writes its row: the triggers below
-- for turns, threads, husks, notices, GitHub subscriptions, and GitHub
-- events, and the server for the end of a thread subscription (wakes.ts).
-- A row has no seq when it is written. The server gives the seqs in order,
-- under the row lock of hd_event_state (event-log.ts), so that a row with a
-- lower seq is never visible after a row with a higher seq. A reader with a
-- cursor then misses no event. key is unique, so a source writes an event
-- only one time.
CREATE TABLE hd_events (
  id bigserial PRIMARY KEY,
  seq bigint UNIQUE,
  kind text NOT NULL,
  project_id text NOT NULL,
  thread_id text,
  key text NOT NULL UNIQUE,
  data jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hd_events_unsequenced ON hd_events(id) WHERE seq IS NULL;
CREATE INDEX hd_events_thread ON hd_events(thread_id, seq);
CREATE INDEX hd_events_created ON hd_events(created_at);
CREATE TABLE hd_event_state (
  id int PRIMARY KEY CHECK (id = 1),
  last_seq bigint NOT NULL
);
INSERT INTO hd_event_state (id, last_seq) VALUES (1, 0);

-- The events that wake a thread, from the match when the seq is given,
-- until the delivery queues them in a wake turn. A restart keeps them.
CREATE TABLE event_wakes (
  thread_id text NOT NULL,
  event_seq bigint NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (thread_id, event_seq)
);

-- The cursor of each thread subscription: the seq of the last event that
-- it queued, or the last seq when it started. on_events and notify_on are
-- the ThreadWakeEvent values that a subscription and a notify ask for. Until
-- #1095 they are always ["ended"].
ALTER TABLE thread_subscriptions ADD COLUMN after_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE thread_subscriptions ADD COLUMN on_events jsonb NOT NULL DEFAULT '["ended"]';
ALTER TABLE turns ADD COLUMN notify_on jsonb NOT NULL DEFAULT '["ended"]';

-- A wake turn of an event (wake_kind 'event'), and the events that did not
-- fit in a full wake turn: they stay in the log after overflow_after.
ALTER TABLE messages ADD COLUMN wake_event_kind text;
ALTER TABLE messages ADD COLUMN wake_event_seq bigint;
ALTER TABLE wake_turns ADD COLUMN overflow int NOT NULL DEFAULT 0;
ALTER TABLE wake_turns ADD COLUMN overflow_after bigint;

-- Writes one event of a thread, in the project of the thread.
CREATE FUNCTION hd_thread_event(
  p_kind text, p_thread_id text, p_key text, p_data jsonb, p_at timestamptz
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO hd_events (kind, project_id, thread_id, key, data, created_at)
  SELECT p_kind, t.project_id, t.id, p_key, p_data, coalesce(p_at, now())
  FROM threads t WHERE t.id = p_thread_id
  ON CONFLICT (key) DO NOTHING;
END $$;

CREATE FUNCTION hd_turn_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'queued' AND NEW.status = 'running' THEN
    PERFORM hd_thread_event('turn.started', NEW.thread_id,
      'turn:' || NEW.id || ':started',
      jsonb_build_object('turnId', NEW.id), NEW.started_at);
  END IF;
  IF NEW.status IN ('completed', 'failed', 'cancelled')
     AND OLD.status NOT IN ('completed', 'failed', 'cancelled') THEN
    PERFORM hd_thread_event('turn.ended', NEW.thread_id,
      'turn:' || NEW.id || ':ended',
      jsonb_build_object('turnId', NEW.id, 'outcome', NEW.status), NEW.ended_at);
  END IF;
  -- One event for each reason: a turn that waits for the same reason again
  -- gives no new event.
  IF NEW.status = 'queued' AND NEW.waiting IS NOT NULL
     AND OLD.waiting IS DISTINCT FROM NEW.waiting THEN
    PERFORM hd_thread_event('turn.waiting', NEW.thread_id,
      'turn:' || NEW.id || ':waiting:' || NEW.waiting,
      jsonb_build_object('turnId', NEW.id, 'waiting', NEW.waiting), NULL);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER hd_turn_events AFTER UPDATE OF status, waiting ON turns
  FOR EACH ROW EXECUTE FUNCTION hd_turn_events();

CREATE FUNCTION hd_subthread_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM hd_thread_event('subthread.created', NEW.parent_thread_id,
    'thread:' || NEW.id || ':created',
    jsonb_build_object('subthreadId', NEW.id), NEW.created_at);
  RETURN NULL;
END $$;
CREATE TRIGGER hd_subthread_events AFTER INSERT ON threads
  FOR EACH ROW WHEN (NEW.parent_thread_id IS NOT NULL)
  EXECUTE FUNCTION hd_subthread_events();

-- A husk can get the same state again, so the key has the row's own id.
CREATE FUNCTION hd_husk_events() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  n bigint;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.state IS NOT DISTINCT FROM NEW.state THEN
    RETURN NULL;
  END IF;
  n := nextval(pg_get_serial_sequence('hd_events', 'id'));
  INSERT INTO hd_events (id, kind, project_id, thread_id, key, data, created_at)
  SELECT n, 'husk.state', t.project_id, t.id, 'husk:' || NEW.id || ':' || n,
    jsonb_build_object('huskId', NEW.id, 'state', NEW.state), now()
  FROM threads t WHERE t.id = NEW.thread_id;
  RETURN NULL;
END $$;
CREATE TRIGGER hd_husk_events AFTER INSERT OR UPDATE OF state ON husks
  FOR EACH ROW EXECUTE FUNCTION hd_husk_events();

CREATE FUNCTION hd_notice_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM hd_thread_event('thread.notice', NEW.thread_id,
    'notice:' || NEW.id,
    jsonb_build_object('noticeKind', NEW.kind, 'message', left(NEW.message, 4000)),
    NEW.created_at);
  RETURN NULL;
END $$;
CREATE TRIGGER hd_notice_events AFTER INSERT ON thread_notices
  FOR EACH ROW EXECUTE FUNCTION hd_notice_events();

CREATE FUNCTION hd_github_subscription_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM hd_thread_event('subscription.ended', NEW.thread_id,
    'subscription:' || NEW.id || ':ended',
    jsonb_build_object('source', 'github', 'subscriptionId', NEW.id,
      'reason', NEW.end_reason),
    NEW.ended_at);
  RETURN NULL;
END $$;
CREATE TRIGGER hd_github_subscription_events AFTER UPDATE OF ended_at ON github_subscriptions
  FOR EACH ROW WHEN (OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL)
  EXECUTE FUNCTION hd_github_subscription_events();

-- A GitHub event is an event of each project of its repo. The row keeps
-- only the seq of github_events, which has the text.
CREATE FUNCTION hd_github_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO hd_events (kind, project_id, thread_id, key, data, created_at)
  SELECT NEW.kind, p.id, NULL, 'github:' || NEW.seq || ':' || p.id,
    jsonb_build_object('githubSeq', NEW.seq), NEW.recorded_at
  FROM projects p WHERE p.repo IS NOT NULL AND lower(p.repo) = lower(NEW.repo)
  ON CONFLICT (key) DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER hd_github_events AFTER INSERT ON github_events
  FOR EACH ROW EXECUTE FUNCTION hd_github_events();
