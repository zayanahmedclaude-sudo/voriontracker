-- Phase 7.1 / M4b: retire the old global keys in favour of the per-workspace
-- keys built by 20261221.
--
-- APPLY AFTER 20261213_runtime_schema.sql: 13 (re)creates the old global
-- blocked_*_scope_*_key indexes with IF NOT EXISTS, so running 13 after this
-- file would bring the global keys back.
-- APPLY ONLY AFTER the 7.1 code is deployed: every ON CONFLICT on these tables
-- must already name the new key, e.g. ON CONFLICT (workspace_id, device_id).
-- Applying this first breaks heartbeat, disclosure, device events, schedule
-- publish, incident status, role saves and policy saves.
--
-- Covers:
--   device_registrations  UNIQUE (device_id)            -> (workspace_id, device_id)
--   blocked_websites      scope unique                  -> workspace-first copy
--   blocked_applications  scope unique                  -> workspace-first copy
--   schedule_weeks        PK (week_start)               -> PK (workspace_id, week_start)
--   security_incident_status PK (incident_key)          -> PK (workspace_id, incident_key)
--   access_roles          PK (key)                      -> PK (workspace_id, key), with
--                         profiles.access_role FK made composite (workspace_id, access_role)
--   policy_settings       PK (id) + CHECK (id = 1)      -> PK (workspace_id); id kept, nullable
--   workspace_settings    PK (id) + CHECK (id = 1)      -> PK (workspace_id); id kept, nullable
--
-- All tables are small; each step is a brief lock. Safe to run more than once.
--
-- REVERT (safe while only one workspace exists, because no duplicates exist):
--   recreate the old constraints from the names below, e.g.
--   ALTER TABLE device_registrations ADD CONSTRAINT device_registrations_device_id_key UNIQUE (device_id);

BEGIN;
SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  -- Needs the new indexes from 20261221.
  IF to_regclass('public.device_registrations_ws_device_key') IS NULL
     OR to_regclass('public.access_roles_ws_key') IS NULL
     OR to_regclass('public.schedule_weeks_ws_week_key') IS NULL
     OR to_regclass('public.security_incident_status_ws_key') IS NULL
     OR to_regclass('public.policy_settings_ws_key') IS NULL
     OR to_regclass('public.blocked_websites_ws_scope_domain_key') IS NULL
     OR to_regclass('public.blocked_applications_ws_scope_process_key') IS NULL THEN
    RAISE EXCEPTION 'apply 20261221_tenant_indexes.sql first';
  END IF;

  -- device_registrations
  ALTER TABLE public.device_registrations DROP CONSTRAINT IF EXISTS device_registrations_device_id_key;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'device_registrations_ws_device_key') THEN
    ALTER TABLE public.device_registrations
      ADD CONSTRAINT device_registrations_ws_device_key UNIQUE USING INDEX device_registrations_ws_device_key;
  END IF;

  -- blocked_* (expression indexes cannot become constraints; drop the old index only)
  DROP INDEX IF EXISTS public.blocked_websites_scope_domain_key;
  DROP INDEX IF EXISTS public.blocked_applications_scope_process_key;

  -- schedule_weeks
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'schedule_weeks_pkey'
              AND pg_get_constraintdef(oid) = 'PRIMARY KEY (week_start)') THEN
    ALTER TABLE public.schedule_weeks DROP CONSTRAINT schedule_weeks_pkey;
    ALTER TABLE public.schedule_weeks ADD CONSTRAINT schedule_weeks_pkey PRIMARY KEY USING INDEX schedule_weeks_ws_week_key;
  END IF;

  -- security_incident_status
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'security_incident_status_pkey'
              AND pg_get_constraintdef(oid) = 'PRIMARY KEY (incident_key)') THEN
    ALTER TABLE public.security_incident_status DROP CONSTRAINT security_incident_status_pkey;
    ALTER TABLE public.security_incident_status
      ADD CONSTRAINT security_incident_status_pkey PRIMARY KEY USING INDEX security_incident_status_ws_key;
  END IF;

  -- access_roles: composite FK from profiles first, then the PK swap.
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'access_roles_pkey'
              AND pg_get_constraintdef(oid) = 'PRIMARY KEY (key)') THEN
    ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_access_role_fkey;
    ALTER TABLE public.access_roles DROP CONSTRAINT access_roles_pkey;
    ALTER TABLE public.access_roles ADD CONSTRAINT access_roles_pkey PRIMARY KEY USING INDEX access_roles_ws_key;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profiles_ws_access_role_fkey') THEN
    -- MATCH SIMPLE: a NULL access_role skips the check, as before.
    -- ON DELETE SET NULL (access_role) needs PG 15+ column lists.
    ALTER TABLE public.profiles ADD CONSTRAINT profiles_ws_access_role_fkey
      FOREIGN KEY (workspace_id, access_role) REFERENCES public.access_roles (workspace_id, key)
      ON DELETE SET NULL (access_role) NOT VALID;
    ALTER TABLE public.profiles VALIDATE CONSTRAINT profiles_ws_access_role_fkey;
  END IF;

  -- policy_settings: one row per workspace.
  ALTER TABLE public.policy_settings DROP CONSTRAINT IF EXISTS policy_settings_id_check;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'policy_settings_pkey'
              AND pg_get_constraintdef(oid) = 'PRIMARY KEY (id)') THEN
    ALTER TABLE public.policy_settings DROP CONSTRAINT policy_settings_pkey;
    ALTER TABLE public.policy_settings ADD CONSTRAINT policy_settings_pkey PRIMARY KEY USING INDEX policy_settings_ws_key;
  END IF;
  ALTER TABLE public.policy_settings ALTER COLUMN id DROP NOT NULL;

  -- workspace_settings: one row per workspace (unique index from 20261206).
  ALTER TABLE public.workspace_settings DROP CONSTRAINT IF EXISTS workspace_settings_single_row;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_settings_pkey'
              AND pg_get_constraintdef(oid) = 'PRIMARY KEY (id)') THEN
    ALTER TABLE public.workspace_settings DROP CONSTRAINT workspace_settings_pkey;
    ALTER TABLE public.workspace_settings
      ADD CONSTRAINT workspace_settings_pkey PRIMARY KEY USING INDEX workspace_settings_workspace_idx;
  END IF;
  ALTER TABLE public.workspace_settings ALTER COLUMN id DROP NOT NULL;
END $$;

COMMIT;
