-- No company belongs to the platform. 20261209 marked workspace
-- 00000000-0000-0000-0000-000000000001 as the platform's "home" company, which
-- hid Suspend, Close tenant and Support access for it. The code no longer reads
-- workspaces.is_platform_home: every tenant gets the same actions, and Suspend
-- and Close tenant ask for the company's exact name instead.
-- This only clears the flag. The column stays for now so older code still
-- running during a deploy keeps working; drop it in a later migration:
--   ALTER TABLE workspaces DROP COLUMN is_platform_home;
-- Needs 20261209_platform_console.sql first. Safe to run more than once.
-- REVERT: UPDATE workspaces SET is_platform_home = TRUE
--          WHERE id = '00000000-0000-0000-0000-000000000001';

BEGIN;
SET LOCAL lock_timeout = '5s';

UPDATE workspaces SET is_platform_home = FALSE WHERE is_platform_home;

COMMIT;
