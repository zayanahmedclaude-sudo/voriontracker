-- Platform console foundation (HourKeepr Phase 7, step P1).
-- Additive only: expands `workspaces` and creates the platform tables used by
-- the staff console (staff, roles, sessions, audit, settings, entitlements,
-- signup requests, feature flags). Nothing existing is renamed, dropped or
-- rewritten, and no existing query changes behaviour.
-- Plan: side-session-notes/.../PHASE7_PLAN.md, "Build order (revised)".
-- Needs 20261206_shift_timezones.sql first (creates `workspaces`).
-- Safe to run more than once. Take a database snapshot before running on prod.

BEGIN;

SET LOCAL lock_timeout = '5s';

-- 1. Workspaces become real tenants -------------------------------------------
-- name   = the company's display name (custom name field, editable by the owner
--          and by platform staff). Filled from workspace_settings.company_name
--          when that was set and the name is still the placeholder.
-- status = what the platform allows; enforcement comes with tenant auth (7.3).
-- plan / seat_limit are set by hand from the console until billing exists.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS plan TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS seat_limit INTEGER;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS region TEXT NOT NULL DEFAULT 'default';
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS is_platform_home BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS suspended_reason TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspaces_status_check') THEN
    ALTER TABLE workspaces ADD CONSTRAINT workspaces_status_check
      CHECK (status IN ('trial', 'active', 'suspended', 'closed'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspaces_slug_check') THEN
    ALTER TABLE workspaces ADD CONSTRAINT workspaces_slug_check
      CHECK (slug IS NULL OR slug ~ '^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspaces_seat_limit_check') THEN
    ALTER TABLE workspaces ADD CONSTRAINT workspaces_seat_limit_check
      CHECK (seat_limit IS NULL OR seat_limit >= 0);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS workspaces_slug_idx ON workspaces (slug) WHERE slug IS NOT NULL;
CREATE INDEX IF NOT EXISTS workspaces_status_idx ON workspaces (status) WHERE deleted_at IS NULL;

-- The workspace that exists today: the platform owner's own company.
UPDATE workspaces w
   SET name = COALESCE(NULLIF(btrim(s.company_name), ''), w.name)
  FROM public.workspace_settings s
 WHERE w.id = '00000000-0000-0000-0000-000000000001'
   AND s.id = 1
   AND (w.name IS NULL OR w.name = 'Default workspace');
UPDATE workspaces
   SET slug = COALESCE(slug, 'default'),
       is_platform_home = TRUE,
       owner_id = COALESCE(owner_id, (SELECT id FROM public.profiles WHERE role = 'superadmin' ORDER BY created_at ASC LIMIT 1))
 WHERE id = '00000000-0000-0000-0000-000000000001';
UPDATE workspaces SET name = 'Default workspace' WHERE name IS NULL OR btrim(name) = '';
ALTER TABLE workspaces ALTER COLUMN name SET NOT NULL;

-- 2. What each workspace may use (console: Tenant → Features) ------------------
-- NULL retention = keep the current global screenshot retention.
CREATE TABLE IF NOT EXISTS workspace_entitlements (
  workspace_id               UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  ai_enabled                 BOOLEAN NOT NULL DEFAULT TRUE,
  live_view_enabled          BOOLEAN NOT NULL DEFAULT TRUE,
  screenshots_enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  usb_monitoring_enabled     BOOLEAN NOT NULL DEFAULT TRUE,
  screenshot_retention_days  INTEGER CHECK (screenshot_retention_days IS NULL OR screenshot_retention_days BETWEEN 1 AND 3650),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by                 UUID
);
INSERT INTO workspace_entitlements (workspace_id) VALUES ('00000000-0000-0000-0000-000000000001')
ON CONFLICT (workspace_id) DO NOTHING;

-- 3. Platform staff (HourKeepr's own team; never a tenant profile) -------------
-- Permission keys match the prototype's Staff & access matrix.
CREATE TABLE IF NOT EXISTS platform_staff_roles (
  key          TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  permissions  TEXT[] NOT NULL DEFAULT '{}',
  is_locked    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT platform_staff_roles_perms_check CHECK (permissions <@ ARRAY[
    'view_tenants', 'support_sessions', 'feature_flags', 'billing', 'platform_health', 'manage_staff'
  ]::text[])
);
INSERT INTO platform_staff_roles (key, name, permissions, is_locked) VALUES
  ('owner',       'Platform owner', ARRAY['view_tenants','support_sessions','feature_flags','billing','platform_health','manage_staff'], TRUE),
  ('engineering', 'Engineering',    ARRAY['view_tenants','feature_flags','platform_health'], FALSE),
  ('support',     'Support',        ARRAY['view_tenants','support_sessions'], FALSE),
  ('billing',     'Billing',        ARRAY['view_tenants','billing'], FALSE)
ON CONFLICT (key) DO NOTHING;

-- totp_secret is AES-256-GCM encrypted by the app (lib/totp.ts), never plain.
-- token_version++ signs a staff member out everywhere.
CREATE TABLE IF NOT EXISTS platform_staff (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email                TEXT NOT NULL,
  full_name            TEXT NOT NULL,
  role_key             TEXT NOT NULL REFERENCES platform_staff_roles(key),
  status               TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'disabled')),
  password_hash        TEXT,
  totp_secret          TEXT,
  totp_enabled         BOOLEAN NOT NULL DEFAULT FALSE,
  totp_last_step       BIGINT,
  totp_recovery_codes  TEXT[],
  token_version        INTEGER NOT NULL DEFAULT 1,
  invite_token_hash    TEXT,
  invite_expires_at    TIMESTAMPTZ,
  invited_by           UUID REFERENCES platform_staff(id) ON DELETE SET NULL,
  last_sign_in_at      TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS platform_staff_email_idx ON platform_staff (lower(email));
CREATE UNIQUE INDEX IF NOT EXISTS platform_staff_invite_idx ON platform_staff (invite_token_hash) WHERE invite_token_hash IS NOT NULL;

-- One row per staff sign-in (console: Security center → Staff sessions).
CREATE TABLE IF NOT EXISTS platform_staff_sessions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id      UUID NOT NULL REFERENCES platform_staff(id) ON DELETE CASCADE,
  ip            INET,
  user_agent    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS platform_staff_sessions_staff_idx ON platform_staff_sessions (staff_id, created_at DESC);

-- 4. Platform audit: append-only, survives tenant deletion --------------------
-- workspace_name keeps the name at the time of the event.
CREATE TABLE IF NOT EXISTS platform_audit (
  id              BIGSERIAL PRIMARY KEY,
  at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_staff_id  UUID REFERENCES platform_staff(id) ON DELETE SET NULL,
  actor_label     TEXT NOT NULL,
  action          TEXT NOT NULL,
  workspace_id    UUID,
  workspace_name  TEXT,
  target_type     TEXT,
  target_id       TEXT,
  details         JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip              INET,
  user_agent      TEXT
);
CREATE INDEX IF NOT EXISTS platform_audit_at_idx ON platform_audit (at DESC);
CREATE INDEX IF NOT EXISTS platform_audit_ws_idx ON platform_audit (workspace_id, at DESC) WHERE workspace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS platform_audit_actor_idx ON platform_audit (actor_staff_id, at DESC) WHERE actor_staff_id IS NOT NULL;

CREATE OR REPLACE FUNCTION platform_audit_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'platform_audit is append-only';
END $$;
DROP TRIGGER IF EXISTS platform_audit_no_change ON platform_audit;
CREATE TRIGGER platform_audit_no_change
  BEFORE UPDATE OR DELETE ON platform_audit
  FOR EACH ROW EXECUTE FUNCTION platform_audit_append_only();
DROP TRIGGER IF EXISTS platform_audit_no_truncate ON platform_audit;
CREATE TRIGGER platform_audit_no_truncate
  BEFORE TRUNCATE ON platform_audit
  FOR EACH STATEMENT EXECUTE FUNCTION platform_audit_append_only();

-- 5. Platform settings (single row, id = 1) -----------------------------------
-- Self-serve signup stays OFF until tenant isolation (7.1–7.2) and the signup
-- flow (7.5) ship. Each new workspace needs approval by default.
CREATE TABLE IF NOT EXISTS platform_settings (
  id                      INTEGER PRIMARY KEY DEFAULT 1,
  product_name            TEXT NOT NULL DEFAULT 'HourKeepr',
  support_email           TEXT,
  default_region          TEXT NOT NULL DEFAULT 'default',
  default_plan            TEXT,
  signup_enabled          BOOLEAN NOT NULL DEFAULT FALSE,
  approve_new_workspaces  BOOLEAN NOT NULL DEFAULT TRUE,
  require_work_email      BOOLEAN NOT NULL DEFAULT TRUE,
  blocked_email_domains   TEXT[] NOT NULL DEFAULT ARRAY['gmail.com','yahoo.com','outlook.com','hotmail.com'],
  trial_days              INTEGER NOT NULL DEFAULT 14 CHECK (trial_days BETWEEN 0 AND 90),
  maintenance_mode        BOOLEAN NOT NULL DEFAULT FALSE,
  maintenance_message     TEXT NOT NULL DEFAULT 'HourKeepr is read-only for a short upgrade. Desktop apps keep recording and sync afterwards.',
  staff_ip_allow          CIDR[] NOT NULL DEFAULT '{}',
  min_agent_version       TEXT,
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by              UUID REFERENCES platform_staff(id) ON DELETE SET NULL,
  CONSTRAINT platform_settings_single_row CHECK (id = 1)
);
INSERT INTO platform_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- 6. Signup requests (console: Platform settings → Signup & trials) ----------
CREATE TABLE IF NOT EXISTS signup_requests (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_name       TEXT NOT NULL,
  owner_name         TEXT NOT NULL,
  owner_email        TEXT NOT NULL,
  seats_requested    INTEGER CHECK (seats_requested IS NULL OR seats_requested >= 0),
  region             TEXT,
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined', 'expired')),
  email_verified_at  TIMESTAMPTZ,
  details            JSONB NOT NULL DEFAULT '{}'::jsonb,
  workspace_id       UUID REFERENCES workspaces(id) ON DELETE SET NULL,
  decided_by         UUID REFERENCES platform_staff(id) ON DELETE SET NULL,
  decided_at         TIMESTAMPTZ,
  decision_note      TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS signup_requests_status_idx ON signup_requests (status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS signup_requests_one_pending_idx ON signup_requests (lower(owner_email)) WHERE status = 'pending';

-- 7. Feature flags (console: Feature flags) -----------------------------------
-- A flag is on for a workspace when an override says so, else default_enabled.
CREATE TABLE IF NOT EXISTS feature_flags (
  key              TEXT PRIMARY KEY CHECK (key ~ '^[a-z0-9][a-z0-9_.-]{0,62}$'),
  name             TEXT NOT NULL,
  description      TEXT,
  default_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
  created_by       UUID REFERENCES platform_staff(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  archived_at      TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS feature_flag_overrides (
  flag_key      TEXT NOT NULL REFERENCES feature_flags(key) ON DELETE CASCADE,
  workspace_id  UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled       BOOLEAN NOT NULL,
  updated_by    UUID REFERENCES platform_staff(id) ON DELETE SET NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (flag_key, workspace_id)
);
CREATE INDEX IF NOT EXISTS feature_flag_overrides_ws_idx ON feature_flag_overrides (workspace_id);

COMMIT;
