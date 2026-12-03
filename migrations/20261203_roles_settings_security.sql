-- Phase 2: editable roles, custom roles, access requests, workspace settings,
-- two-step sign-in and single sign-on.
--
-- Safe to run more than once. Nothing here changes existing rows: until a
-- role is edited or a setting saved, the app keeps its current behaviour
-- (lib/access-model.ts DEFAULT_PERMISSIONS, lib/settings.ts DEFAULTS).
-- Apply before deploying the Phase 2 code; the code also runs without it and
-- shows "migration needed" on the new pages.

BEGIN;

-- Roles & access ------------------------------------------------------------
-- One row per edited built-in role (key = role name, e.g. 'qa') and one per
-- custom role (key = 'custom_<slug>'). permissions = {"module": "crud"}; it can
-- only remove operations that base_role has by default.
CREATE TABLE IF NOT EXISTS public.access_roles (
  key               text PRIMARY KEY,
  name              text NOT NULL,
  description       text,
  base_role         text NOT NULL,
  is_custom         boolean NOT NULL DEFAULT false,
  permissions       jsonb NOT NULL DEFAULT '{}'::jsonb,
  require_2fa       boolean NOT NULL DEFAULT false,
  blur_screenshots  boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        uuid,
  CONSTRAINT access_roles_base_role_check CHECK (base_role IN
    ('superadmin','admin','hr','executive','client','qa_manager','qa_lead','qa','employee')),
  CONSTRAINT access_roles_custom_key_check CHECK (NOT is_custom OR key LIKE 'custom\_%')
);

-- A person's custom role. profiles.role stays their built-in (base) role, so
-- every existing check keeps working; NULL means "use the built-in role".
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS access_role text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profiles_access_role_fkey') THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_access_role_fkey
      FOREIGN KEY (access_role) REFERENCES public.access_roles(key) ON DELETE SET NULL;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS profiles_access_role_idx ON public.profiles(access_role) WHERE access_role IS NOT NULL;

-- Request access (from the no-access page) -----------------------------------
CREATE TABLE IF NOT EXISTS public.access_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_id  uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  module        text NOT NULL,
  page          text,
  reason        text,
  status        text NOT NULL DEFAULT 'pending',
  decided_by    uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  decided_at    timestamptz,
  decision_note text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT access_requests_status_check CHECK (status IN ('pending','approved','denied'))
);
CREATE INDEX IF NOT EXISTS access_requests_status_idx ON public.access_requests(status, created_at DESC);
-- One open request per person and module.
CREATE UNIQUE INDEX IF NOT EXISTS access_requests_one_pending
  ON public.access_requests(requester_id, module) WHERE status = 'pending';

-- Workspace settings (single row, id = 1) ------------------------------------
CREATE TABLE IF NOT EXISTS public.workspace_settings (
  id                       integer PRIMARY KEY DEFAULT 1,
  company_name             text,
  timezone                 text NOT NULL DEFAULT 'Asia/Karachi',
  shift_start              text NOT NULL DEFAULT '16:00',
  shift_end                text NOT NULL DEFAULT '07:00',
  work_days                integer[] NOT NULL DEFAULT '{1,2,3,4,5}',
  screenshot_interval_sec  integer NOT NULL DEFAULT 5,
  blur_screenshots         boolean NOT NULL DEFAULT false,
  idle_after_sec           integer NOT NULL DEFAULT 60,
  privacy_page_enabled     boolean NOT NULL DEFAULT true,
  require_sso              boolean NOT NULL DEFAULT false,
  require_2fa              boolean NOT NULL DEFAULT false,
  session_timeout_min      integer NOT NULL DEFAULT 30,
  sso                      jsonb NOT NULL DEFAULT '{}'::jsonb,
  integrations             jsonb NOT NULL DEFAULT '{}'::jsonb,
  onboarding               jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at               timestamptz NOT NULL DEFAULT now(),
  updated_by               uuid,
  CONSTRAINT workspace_settings_single_row CHECK (id = 1),
  CONSTRAINT workspace_settings_interval_check CHECK (screenshot_interval_sec BETWEEN 5 AND 3600),
  CONSTRAINT workspace_settings_idle_check CHECK (idle_after_sec BETWEEN 30 AND 3600),
  CONSTRAINT workspace_settings_timeout_check CHECK (session_timeout_min BETWEEN 5 AND 10080)
);
INSERT INTO public.workspace_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Two-step sign-in (TOTP) ----------------------------------------------------
-- totp_secret is AES-256-GCM encrypted by the app (lib/totp.ts), never plain.
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS totp_secret text;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS totp_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS totp_enabled_at timestamptz;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS totp_recovery_codes text[];
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS totp_last_step bigint;

COMMIT;
