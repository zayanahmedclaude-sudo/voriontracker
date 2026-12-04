-- Per-workspace usage metering for the platform console (Usage & cost).
--
-- One row per workspace per UTC day, incremented on the write path:
--   * /api/agent/screenshots/commit adds newly inserted screenshots (retries of
--     an already-committed capture are not counted again) and the bytes the
--     agent reports for the uploaded objects (agents from 2026-12 on);
--   * the screenshot retention job adds what it removed from R2 (expired_*);
--   * lib/usage-meter.ts flushes API request counts and payload bytes.
-- Counting at write time keeps the console fast: totalling 30 days of
-- screenshots on the fly reads ~10 GB and takes ~95 s.
-- History is rebuilt with: node scripts/backfill-workspace-usage.cjs
--
-- Safe to run more than once.
-- REVERT: DROP TABLE IF EXISTS public.workspace_usage_daily;

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.workspace_usage_daily (
  workspace_id        uuid    NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  day                 date    NOT NULL,
  screenshots         integer NOT NULL DEFAULT 0,
  thumbnails          integer NOT NULL DEFAULT 0,
  -- Bytes agents reported (full image + thumbnail) and how many screenshots
  -- that covers; screenshots without a report are estimated from averages.
  reported_bytes      bigint  NOT NULL DEFAULT 0,
  reported_shots      integer NOT NULL DEFAULT 0,
  expired_screenshots integer NOT NULL DEFAULT 0,
  expired_thumbnails  integer NOT NULL DEFAULT 0,
  api_requests        bigint  NOT NULL DEFAULT 0,
  api_bytes_in        bigint  NOT NULL DEFAULT 0,
  api_bytes_out       bigint  NOT NULL DEFAULT 0,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, day)
);

-- Same tenant isolation as every other workspace_id table (20261224).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hourkeepr_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.workspace_usage_daily TO hourkeepr_app;
    ALTER TABLE public.workspace_usage_daily ENABLE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'workspace_usage_daily' AND policyname = 'tenant_isolation') THEN
      CREATE POLICY tenant_isolation ON public.workspace_usage_daily AS PERMISSIVE FOR ALL TO hourkeepr_app
        USING (workspace_id = public.app_ws()) WITH CHECK (workspace_id = public.app_ws());
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'workspace_usage_daily' AND policyname = 'tenant_guard') THEN
      CREATE POLICY tenant_guard ON public.workspace_usage_daily AS RESTRICTIVE FOR ALL TO hourkeepr_app
        USING (workspace_id = public.app_ws()) WITH CHECK (workspace_id = public.app_ws());
    END IF;
  END IF;
END $$;

COMMIT;
