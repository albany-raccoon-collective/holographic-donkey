-- Send now (#474). The thread's pump starts the queued turn with the
-- newest sent_now_at first, then the others in queue order.
ALTER TABLE turns ADD COLUMN sent_now_at timestamptz;
