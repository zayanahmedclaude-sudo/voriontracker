-- Phase 7.3: customer-approved support access (decision D10, prototype Support
-- desk → Access requests).
--   Staff request access (reason, duration, read-only or full); the customer's
--   admins approve or deny it in Settings → Security; approved access opens the
--   workspace as "HourKeepr support" until expires_at. Platform owners can use
--   break-glass (read-only, 1 hour, customer owner told at once).
-- Additive; safe to run more than once.
-- REVERT: DROP TABLE support_access;

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.support_access (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  staff_id        uuid REFERENCES public.platform_staff(id) ON DELETE SET NULL,
  staff_name      text NOT NULL,
  reason          text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 300),
  scope           text NOT NULL DEFAULT 'read' CHECK (scope IN ('read', 'full')),
  duration_min    integer NOT NULL CHECK (duration_min BETWEEN 15 AND 1440),
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'ended', 'cancelled')),
  break_glass     boolean NOT NULL DEFAULT false,
  requested_at    timestamptz NOT NULL DEFAULT now(),
  decided_by      uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  decided_by_name text,
  decided_at      timestamptz,
  expires_at      timestamptz,
  ended_at        timestamptz,
  ended_by        text,
  opened_count    integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS support_access_ws_time ON public.support_access (workspace_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS support_access_open ON public.support_access (status, expires_at) WHERE status IN ('pending', 'approved');

-- Row-level security like every tenant table (20261224).
GRANT SELECT, INSERT, UPDATE, DELETE ON public.support_access TO hourkeepr_app;
ALTER TABLE public.support_access ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'support_access' AND policyname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON public.support_access AS PERMISSIVE FOR ALL TO hourkeepr_app
      USING (workspace_id = public.app_ws()) WITH CHECK (workspace_id = public.app_ws());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'support_access' AND policyname = 'tenant_guard') THEN
    CREATE POLICY tenant_guard ON public.support_access AS RESTRICTIVE FOR ALL TO hourkeepr_app
      USING (workspace_id = public.app_ws()) WITH CHECK (workspace_id = public.app_ws());
  END IF;
END $$;

COMMIT;
