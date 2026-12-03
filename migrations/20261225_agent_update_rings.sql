-- Phase 7.4: desktop agent update rings.
--   workspace_entitlements.update_ring   'early'  every release as soon as it's published
--                                         'stable' releases up to platform_settings.stable_agent_version (default)
--                                         'paused' no automatic updates
--   platform_settings.stable_agent_version  x.y.z; NULL = the stable ring takes every release too.
-- The agent asks GET /api/agent/update-policy?version=x.y.z before installing.
-- Additive only; safe to run more than once.
-- REVERT: ALTER TABLE workspace_entitlements DROP COLUMN update_ring;
--         ALTER TABLE platform_settings DROP COLUMN stable_agent_version;

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.workspace_entitlements
  ADD COLUMN IF NOT EXISTS update_ring text NOT NULL DEFAULT 'stable';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_entitlements_update_ring_check') THEN
    ALTER TABLE public.workspace_entitlements
      ADD CONSTRAINT workspace_entitlements_update_ring_check CHECK (update_ring IN ('early', 'stable', 'paused'));
  END IF;
END $$;

ALTER TABLE public.platform_settings
  ADD COLUMN IF NOT EXISTS stable_agent_version text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_settings_stable_agent_version_check') THEN
    ALTER TABLE public.platform_settings
      ADD CONSTRAINT platform_settings_stable_agent_version_check
      CHECK (stable_agent_version IS NULL OR stable_agent_version ~ '^\d+\.\d+\.\d+$');
  END IF;
END $$;

-- Every workspace gets an entitlements row (so its ring can be read and changed).
INSERT INTO public.workspace_entitlements (workspace_id)
SELECT id FROM public.workspaces ON CONFLICT (workspace_id) DO NOTHING;

COMMIT;
