-- Runtime schema moved into a migration (HourKeepr Phase 7.0 M1).
--
-- What: every CREATE / ALTER / DROP CONSTRAINT statement that the app used to
-- run at request time from the ensure*Schema() helpers in lib/schema.ts,
-- lib/security.ts, lib/timeline-schema.ts, lib/export-access.ts,
-- lib/screenshot-r2-schema.ts and app/api/live/request/route.ts. The
-- definitions are copied as the runtime code had them (types unchanged).
--
-- Why: the app must never run DDL at request time. Runtime DDL would recreate
-- tables without workspace_id (Phase 7.1) and fails once the app connects as a
-- restricted role without DDL rights. From this migration on, the helpers only
-- run a read-only check and log a warning if something here is missing.
--
-- On production (inventoried read-only on 2026-12-03) every object below
-- already exists, so the whole file is expected to be a no-op there. Two
-- known differences are left alone on purpose (IF NOT EXISTS keeps prod's):
--   * idx_screenshots_retention_regular on prod covers blob_url /
--     thumbnail_url / blob_path; the runtime definition below covers
--     file_url / thumbnail_url / r2_key.
--   * departments on prod has no UNIQUE (name) and name is VARCHAR.
--   * idx_screenshots_employee_time is INVALID on prod (see section 5).
--
-- blocked_websites, blocked_applications and policy_settings were never
-- created by the repo (the runtime code only altered them). Their CREATE
-- TABLE statements in section 7 copy the production definitions so the file
-- also works on an empty database; they are no-ops on prod.
--
-- Data backfills the runtime code used to run (UPDATE ...) are NOT here; they
-- matched zero rows on prod. Only the one-row policy_settings seed is kept,
-- because it only inserts a missing row.
--
-- Needs the base tables from scripts/migrate.js (profiles, screenshots,
-- employee_status). No workspace_id here (that is Phase 7.1).
-- Safe to run more than once. Nothing destructive: the only DROPs are
-- DROP NOT NULL and DROP CONSTRAINT IF EXISTS of legacy unique constraints.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 0. Extension (was lib/security.ts). No-op on prod.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Profiles (was ensureProfileSchema). No-op on prod.
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS shift_type TEXT NOT NULL DEFAULT 'full_time';
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS employment_type TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS account_status TEXT DEFAULT 'active';
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS reset_token TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS reset_token_expires_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_profiles_reset_token ON public.profiles (reset_token) WHERE reset_token IS NOT NULL;

-- 2. Departments (was ensureSecuritySchema). No-op on prod.
CREATE TABLE IF NOT EXISTS departments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE departments ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE departments ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE departments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 3. Screenshot storage columns (was ensureScreenshotR2Schema and
--    ensureScreenshotThumbnailSchema). No-op on prod.
ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS file_url TEXT;
ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS thumbnail_url TEXT;
ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS storage_expired_at TIMESTAMPTZ;
ALTER TABLE screenshots ALTER COLUMN file_url DROP NOT NULL;
DO $$
BEGIN
  -- Old installs stored the object URL in blob_url / blob_path.
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'screenshots'
               AND column_name = 'blob_url' AND is_nullable = 'NO') THEN
    ALTER TABLE screenshots ALTER COLUMN blob_url DROP NOT NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'screenshots'
               AND column_name = 'blob_path' AND is_nullable = 'NO') THEN
    ALTER TABLE screenshots ALTER COLUMN blob_path DROP NOT NULL;
  END IF;
END $$;

-- 4. Clients and screenshot flags (was ensureRoleFeatureSchema). No-op on prod.
CREATE TABLE IF NOT EXISTS client_assignments (
  client_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  shift_type TEXT NOT NULL DEFAULT 'full_time',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, employee_id)
);
ALTER TABLE client_assignments ADD COLUMN IF NOT EXISTS shift_type TEXT NOT NULL DEFAULT 'full_time';
-- Legacy one-client-per-employee constraint (absent on prod).
ALTER TABLE client_assignments DROP CONSTRAINT IF EXISTS client_assignments_employee_id_key;

CREATE TABLE IF NOT EXISTS screenshot_flags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  screenshot_id UUID NOT NULL REFERENCES screenshots(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  flagged_by UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  comment TEXT NOT NULL DEFAULT '',
  pdf_url TEXT,
  pdf_name TEXT,
  email_to TEXT[] NOT NULL DEFAULT '{}',
  email_cc TEXT[] NOT NULL DEFAULT '{}',
  email_sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE screenshot_flags ADD COLUMN IF NOT EXISTS flagged_screenshot_url TEXT;
ALTER TABLE screenshot_flags ADD COLUMN IF NOT EXISTS flagged_screenshot_name TEXT;
-- Review queue status columns come from 20261202_screenshot_flag_status.sql.

-- 5. Devices and device telemetry (was ensureMonitoringSchema). No-op on prod.
CREATE TABLE IF NOT EXISTS devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), token_hash TEXT NOT NULL UNIQUE,
  device_name TEXT NOT NULL, assigned_employee_id UUID NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), revoked_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_devices_status ON devices(status);
CREATE INDEX IF NOT EXISTS idx_devices_employee ON devices(assigned_employee_id);

CREATE TABLE IF NOT EXISTS pending_device_enrollments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), device_name TEXT NOT NULL, requested_employee_name TEXT NOT NULL DEFAULT '', public_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','expired')),
  assigned_employee_id UUID NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  approved_by UUID NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  device_id UUID NULL REFERENCES devices(id) ON DELETE SET NULL, encrypted_token TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '15 minutes',
  approved_at TIMESTAMPTZ, claimed_at TIMESTAMPTZ
);
ALTER TABLE pending_device_enrollments ADD COLUMN IF NOT EXISTS requested_employee_name TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_pending_device_enrollments_status ON pending_device_enrollments(status, expires_at);

ALTER TABLE screenshots ALTER COLUMN employee_id DROP NOT NULL;
ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS device_registration_id UUID NULL REFERENCES devices(id) ON DELETE SET NULL;
ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS capture_context TEXT NOT NULL DEFAULT 'employee_session';
ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS capture_local_id TEXT;
ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS r2_key TEXT;
ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS device_captured_at TIMESTAMPTZ;
ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS clock_skew_seconds INTEGER;
CREATE INDEX IF NOT EXISTS idx_screenshots_device_time ON screenshots(device_registration_id, captured_at DESC);
-- The runtime built this one CONCURRENTLY in the background. On a database
-- without it this plain build locks screenshots writes while it runs, so on
-- a big table build it by hand with CONCURRENTLY first.
-- On prod (2026-12-03) the index EXISTS BUT IS INVALID (a failed concurrent
-- build; the planner ignores it, writes still maintain it), so this line
-- skips it. Repair it by hand, outside a transaction:
--   REINDEX INDEX CONCURRENTLY idx_screenshots_employee_time;
CREATE INDEX IF NOT EXISTS idx_screenshots_employee_time ON screenshots(employee_id, captured_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_screenshots_capture_local_id_unique ON screenshots(capture_local_id) WHERE capture_local_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_screenshots_r2_key_unique ON screenshots(r2_key) WHERE r2_key IS NOT NULL;
-- Retention scan index. The runtime only listed the storage columns that
-- existed; after section 3 and above all three do. Prod keeps its own
-- definition (see header).
CREATE INDEX IF NOT EXISTS idx_screenshots_retention_regular
  ON screenshots(captured_at ASC, id ASC)
  WHERE storage_expired_at IS NULL
    AND (file_url IS NOT NULL OR thumbnail_url IS NOT NULL OR r2_key IS NOT NULL);

-- Legacy-named telemetry inventory keyed by the agent instance id. Not an
-- authentication source; devices is the canonical machine identity.
CREATE TABLE IF NOT EXISTS device_registrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id TEXT NOT NULL UNIQUE,
  employee_id UUID NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  hostname TEXT,
  os_platform TEXT,
  os_version TEXT,
  app_version TEXT,
  install_scope TEXT,
  device_label TEXT,
  disclosure_acknowledged_at TIMESTAMPTZ,
  disclosure_acknowledged_by UUID NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  disclosure_version TEXT,
  is_company_device BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS device_monitoring_acknowledgments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id TEXT NOT NULL,
  employee_id UUID NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  hostname TEXT,
  notice_text TEXT NOT NULL,
  notice_version TEXT NOT NULL DEFAULT '2026-07-26',
  acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS device_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id UUID NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  device_id TEXT NOT NULL,
  hostname TEXT,
  event_type TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'monitoring',
  severity TEXT NOT NULL DEFAULT 'info',
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS device_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id UUID NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  device_id TEXT NOT NULL,
  hostname TEXT,
  alert_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'medium',
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE employee_status ADD COLUMN IF NOT EXISTS pending_screenshots INTEGER;
CREATE INDEX IF NOT EXISTS idx_device_events_device_time ON device_events(device_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_device_alerts_device_time ON device_alerts(device_id, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_employee_status_updated_at ON employee_status(updated_at DESC);

-- 6. Timeline (was ensureTimelineSchema). No-op on prod.
CREATE TABLE IF NOT EXISTS timeline_preferences (
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  preferences JSONB NOT NULL DEFAULT '{}', updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS timeline_employee_config (
  employee_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  schedule JSONB NOT NULL DEFAULT '[]', geofence JSONB, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS timeline_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), employee_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  event_key TEXT, kind TEXT NOT NULL, label TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
  flagged BOOLEAN NOT NULL DEFAULT FALSE, duration_minutes DOUBLE PRECISION,
  metadata JSONB NOT NULL DEFAULT '{}', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(employee_id,event_key)
);
CREATE INDEX IF NOT EXISTS timeline_events_employee_at ON timeline_events(employee_id,created_at);
CREATE TABLE IF NOT EXISTS timeline_locations (
  employee_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  latitude DOUBLE PRECISION NOT NULL, longitude DOUBLE PRECISION NOT NULL, accuracy DOUBLE PRECISION NOT NULL,
  label TEXT NOT NULL DEFAULT '', within_bounds BOOLEAN, captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS timeline_exports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  frequency TEXT NOT NULL CHECK(frequency IN ('daily','weekly','monthly')), format TEXT NOT NULL CHECK(format IN ('csv','pdf')),
  recipient TEXT NOT NULL, next_run TIMESTAMPTZ NOT NULL, enabled BOOLEAN NOT NULL DEFAULT TRUE,
  lease_until TIMESTAMPTZ, last_sent TIMESTAMPTZ, last_error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS timeline_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  employee_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE, event_key TEXT NOT NULL, message TEXT NOT NULL,
  flagged BOOLEAN NOT NULL DEFAULT FALSE, dismissed BOOLEAN NOT NULL DEFAULT FALSE, read_at TIMESTAMPTZ,
  email_sent_at TIMESTAMPTZ, lease_until TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(user_id,event_key)
);

-- 7. Export access log (was ensureExportAccessSchema). No-op on prod.
CREATE TABLE IF NOT EXISTS export_access_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id UUID NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  actor_name TEXT NULL,
  actor_email TEXT NULL,
  export_type TEXT NOT NULL,
  target TEXT NULL,
  start_date DATE NULL,
  end_date DATE NULL,
  details JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS export_access_logs_created_at_idx ON export_access_logs (created_at DESC);

-- 8. Live view requests (was app/api/live/request/route.ts). No-op on prod.
CREATE TABLE IF NOT EXISTS live_view_requests (
  id text PRIMARY KEY,
  employee_id uuid NOT NULL,
  attendance_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  requested_at timestamptz NOT NULL DEFAULT NOW(),
  accepted_at timestamptz,
  last_viewer_at timestamptz,
  stopped_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS live_view_requests_employee_status_idx ON live_view_requests(employee_id, status, expires_at);

-- 9. Security policy (was ensureSecuritySchema). No-op on prod.
CREATE TABLE IF NOT EXISTS policy_scope_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_type TEXT NOT NULL DEFAULT 'global',
  department_id UUID NULL REFERENCES departments(id) ON DELETE CASCADE,
  employee_email TEXT NULL,
  block_websites BOOLEAN NULL,
  block_apps BOOLEAN NULL,
  show_warning BOOLEAN NULL,
  kill_process BOOLEAN NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE policy_scope_settings ADD COLUMN IF NOT EXISTS department_id UUID NULL REFERENCES departments(id) ON DELETE CASCADE;
ALTER TABLE policy_scope_settings ADD COLUMN IF NOT EXISTS employee_email TEXT NULL;
ALTER TABLE policy_scope_settings ADD COLUMN IF NOT EXISTS block_websites BOOLEAN NULL;
ALTER TABLE policy_scope_settings ADD COLUMN IF NOT EXISTS block_apps BOOLEAN NULL;
ALTER TABLE policy_scope_settings ADD COLUMN IF NOT EXISTS show_warning BOOLEAN NULL;
ALTER TABLE policy_scope_settings ADD COLUMN IF NOT EXISTS kill_process BOOLEAN NULL;
ALTER TABLE policy_scope_settings ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE policy_scope_settings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- These three tables were never defined in the repo; the definitions below
-- copy production (2026-12-03) so an empty database also works.
CREATE TABLE IF NOT EXISTS blocked_applications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  process_name TEXT NOT NULL,
  display_name TEXT,
  reason TEXT,
  enabled BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_blocked_applications_process ON blocked_applications (process_name);
CREATE TABLE IF NOT EXISTS blocked_websites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain TEXT NOT NULL,
  reason TEXT,
  enabled BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_blocked_websites_domain ON blocked_websites (domain);
CREATE TABLE IF NOT EXISTS policy_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  block_websites BOOLEAN NOT NULL DEFAULT TRUE,
  block_apps BOOLEAN NOT NULL DEFAULT TRUE,
  show_warning BOOLEAN NOT NULL DEFAULT TRUE,
  kill_process BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE blocked_applications ADD COLUMN IF NOT EXISTS scope_type TEXT NOT NULL DEFAULT 'global';
ALTER TABLE blocked_applications ADD COLUMN IF NOT EXISTS department_id UUID NULL REFERENCES departments(id) ON DELETE CASCADE;
ALTER TABLE blocked_applications ADD COLUMN IF NOT EXISTS employee_email TEXT NULL;
ALTER TABLE blocked_websites ADD COLUMN IF NOT EXISTS scope_type TEXT NOT NULL DEFAULT 'global';
ALTER TABLE blocked_websites ADD COLUMN IF NOT EXISTS department_id UUID NULL REFERENCES departments(id) ON DELETE CASCADE;
ALTER TABLE blocked_websites ADD COLUMN IF NOT EXISTS employee_email TEXT NULL;
-- Legacy global uniques, replaced by the scoped unique indexes below (absent on prod).
ALTER TABLE blocked_websites DROP CONSTRAINT IF EXISTS blocked_websites_domain_key;
ALTER TABLE blocked_applications DROP CONSTRAINT IF EXISTS blocked_applications_process_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS blocked_websites_scope_domain_key
  ON blocked_websites (
    scope_type,
    COALESCE(department_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(employee_email, ''),
    domain
  );
CREATE UNIQUE INDEX IF NOT EXISTS blocked_applications_scope_process_key
  ON blocked_applications (
    scope_type,
    COALESCE(department_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(employee_email, ''),
    process_name
  );

-- Seed the single policy row if it is missing (the row exists on prod).
INSERT INTO policy_settings (id, block_websites, block_apps, show_warning, kill_process, updated_at)
SELECT 1, true, true, true, true, NOW()
WHERE NOT EXISTS (SELECT 1 FROM policy_settings WHERE id = 1);

COMMIT;
