-- Nested Incus for each project (#422). A template row keeps the setting
-- when its build started, so a spawn never copies a template built with
-- the other setting. Each earlier build had it off.
ALTER TABLE projects ADD COLUMN nested_incus boolean NOT NULL DEFAULT false;
ALTER TABLE templates ADD COLUMN nested_incus boolean NOT NULL DEFAULT false;
