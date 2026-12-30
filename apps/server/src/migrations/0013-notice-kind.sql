-- A notice's kind (#111). The web app shows a different text for some
-- kinds to some readers. Null for a plain notice.
ALTER TABLE thread_notices ADD COLUMN kind text;
