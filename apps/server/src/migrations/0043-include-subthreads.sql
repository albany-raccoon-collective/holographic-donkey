-- Thread subscriptions that cover subthreads (#924). include_subthreads:
-- true if a turn end in a subthread of watch_thread_id, at each depth,
-- also wakes the notify thread. False for the subscriptions before #924.
ALTER TABLE thread_subscriptions ADD COLUMN include_subthreads boolean NOT NULL DEFAULT false;
