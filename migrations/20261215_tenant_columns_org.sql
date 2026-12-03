-- Phase 7.1 / M3, group 1 of 5: workspace_id on people, org and config tables.
--
-- Every table here gets
--   workspace_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001'
-- On PG 11+ a constant default is stored in the catalog: no table rewrite, no
-- backfill, only a brief ACCESS EXCLUSIVE lock per table (lock_timeout 3s, so
-- a busy table makes the whole file fail fast and it can simply be re-run).
-- The FK to workspaces is added NOT VALID (no scan); 20261220 validates it.
--
-- Also finishes the tables that already had a nullable workspace_id
-- (group B in PHASE7_PLAN.md): they become NOT NULL. Each is tiny (<= 1 row
-- today), so SET NOT NULL's scan is instant.
--
-- Nothing reads the new column yet; the app keeps working unchanged.
-- Safe to run more than once.
--
-- REVERT (only if abandoning; drops the column again):
--   BEGIN; SET LOCAL lock_timeout = '3s';
--   ALTER TABLE <t> DROP COLUMN IF EXISTS workspace_id;   -- for each table in the list below
--   ALTER TABLE <b> ALTER COLUMN workspace_id DROP NOT NULL; -- for each group-B table
--   COMMIT;

BEGIN;
SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  t text;
  fk text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'profiles', 'departments', 'teams', 'access_roles', 'access_requests',
    'client_assignments', 'policy_settings', 'policy_scope_settings',
    'blocked_websites', 'blocked_applications', 'security_incident_status',
    'export_access_logs', 'live_view_requests', 'employee_status',
    'timeline_employee_config', 'timeline_preferences', 'timeline_locations',
    'timeline_exports', 'timeline_notifications'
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

  -- Group B: column exists but is still nullable.
  FOREACH t IN ARRAY ARRAY[
    'workspace_settings', 'employee_requests', 'shift_assignments',
    'schedule_weeks', 'projects', 'project_tasks'
  ] LOOP
    EXECUTE format('UPDATE public.%I SET workspace_id = %L WHERE workspace_id IS NULL',
      t, '00000000-0000-0000-0000-000000000001');
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN workspace_id SET NOT NULL', t);
  END LOOP;
END $$;

COMMIT;
