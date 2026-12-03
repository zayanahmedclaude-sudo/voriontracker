-- Phase 7.1 / M3, group 4 of 5: workspace_id on legacy tables that no code
-- reads or writes any more (checked 2026-12-03: no reference under app/, lib/,
-- server/, components/). They get the column anyway so the 7.2 RLS policies
-- cover every table uniformly. Candidates to drop later (ask the user first):
--   blocked_apps, employee_devices, agent_policies, role_permissions,
--   user_permissions, security_settings, recordings_backup, screenshots_backup
-- Same pattern as 20261215. Safe to run more than once.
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
    'blocked_apps', 'employee_devices', 'agent_policies', 'role_permissions',
    'user_permissions', 'security_settings', 'recordings_backup', 'screenshots_backup'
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
