-- The keys of a project in all its scopes (#854 review): the usage count
-- of each store write, and the purge with a project delete.
CREATE INDEX store_keys_project_all ON store_keys(project_id);
