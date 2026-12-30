-- Portals from services (#161). A service with a portal entry registers
-- its port with the service's title, and with no created_by.
ALTER TABLE portals ADD COLUMN title text;
ALTER TABLE portals ALTER COLUMN created_by DROP NOT NULL;
