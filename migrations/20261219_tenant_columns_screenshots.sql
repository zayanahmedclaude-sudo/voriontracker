-- Phase 7.1 / M3, group 5 of 5: workspace_id on screenshots (~8M rows, 11 GB)
-- and screenshot_flags (read by every retention batch, so it waits too).
--
-- APPLY ONLY AFTER the screenshot backlog clean-up has logged DONE (see
-- HANDOVER.md) and after 20261213_runtime_schema.sql. The clean-up holds row
-- locks in 5,000-row batches; ADD COLUMN needs a brief ACCESS EXCLUSIVE lock and
-- would queue behind (and in front of) those batches and the agents' inserts.
--
-- Constant default = catalog-only on PG 17: no rewrite of the 11 GB table.
-- FK NOT VALID here; 20261220 validates it without blocking writes.
-- Safe to run more than once.
--
-- REVERT (only if abandoning):
--   BEGIN; SET LOCAL lock_timeout = '3s';
--   ALTER TABLE screenshots DROP COLUMN IF EXISTS workspace_id;
--   ALTER TABLE screenshot_flags DROP COLUMN IF EXISTS workspace_id;
--   COMMIT;

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE public.screenshots
  ADD COLUMN IF NOT EXISTS workspace_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
ALTER TABLE public.screenshot_flags
  ADD COLUMN IF NOT EXISTS workspace_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'screenshots_workspace_id_fkey'
                  AND conrelid = 'public.screenshots'::regclass) THEN
    ALTER TABLE public.screenshots ADD CONSTRAINT screenshots_workspace_id_fkey
      FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'screenshot_flags_workspace_id_fkey'
                  AND conrelid = 'public.screenshot_flags'::regclass) THEN
    ALTER TABLE public.screenshot_flags ADD CONSTRAINT screenshot_flags_workspace_id_fkey
      FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) NOT VALID;
  END IF;
END $$;

COMMIT;
