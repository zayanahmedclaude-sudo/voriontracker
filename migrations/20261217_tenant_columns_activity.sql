-- Phase 7.1 / M3, group 3 of 5: workspace_id on activity / time tables
-- (everything the agent and the dashboard write continuously, except
-- screenshots and screenshot_flags, which are group 5: the screenshot backlog
-- clean-up reads screenshot_flags in every batch, so its lock would block).
-- Same pattern as 20261215 (constant default = catalog-only, FK NOT VALID,
-- validated by 20261220). timeline_events (~0.9M rows) is not rewritten.
-- These tables are written every few seconds; lock_timeout 3s means a busy
-- moment fails the whole file cleanly and it can be re-run.
-- Safe to run more than once.
--
-- REVERT (only if abandoning):
--   BEGIN; SET LOCAL lock_timeout = '3s';
--   ALTER TABLE <t> DROP COLUMN IF EXISTS workspace_id;  -- for each table below
--   COMMIT;

BEGIN;
SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  t text;
  fk text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'attendance', 'breaks', 'sessions', 'recordings', 'app_activity',
    'activity_events', 'website_activity', 'alerts', 'security_events',
    'timeline_events'
  ] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      RAISE NOTICE 'skip %: table does not exist', t;
      CONTINUE;
    END IF;
    EXECUTE format(
      'ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS workspace_id uuid NOT NULL DEFAULT %L',
      t, '00000000-0000-0000-0000-000000000001');
    fk := t || '_workspace_id_fkey';
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = fk AND conrelid = ('public.' || t)::regclass) THEN
      EXECUTE format(
        'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) NOT VALID',
        t, fk);
    END IF;
  END LOOP;
END $$;

COMMIT;
