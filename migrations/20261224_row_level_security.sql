-- Phase 7.2: Postgres row-level security as the backstop for tenant isolation.
--
-- How it works
--   * hourkeepr_app is a NOLOGIN role that can't bypass RLS. The app keeps
--     connecting as its current login; inside each transaction for a signed-in
--     request (or a per-workspace job) lib/db.ts runs
--         SET LOCAL ROLE hourkeepr_app;
--         SELECT set_config('app.workspace_id', '<workspace uuid>', true);
--     Both last only until COMMIT/ROLLBACK, so nothing leaks through PgBouncer's
--     transaction pooling.
--   * Every table with a workspace_id column gets the policy
--         workspace_id = app_ws()
--     for reads and writes. app_ws() reads app.workspace_id; when it's unset it
--     returns NULL, which matches no row (fail closed).
--   * workspaces: a tenant can see only its own row.
--   * Platform tables (platform_staff*, ...) are not granted at all.
--   * The login role (owner, superuser) is unaffected: unauthenticated paths
--     (sign-in lookups), the platform console and the cross-workspace job loops
--     run as the owner, exactly as before.
--
-- Applying this changes nothing by itself: enforcement starts only when the
-- app runs with HOURKEEPR_RLS=on. Turning that variable off is the rollback.
--
-- Safe to run more than once. New tables with workspace_id: re-run this file.
-- REVERT: see the bottom.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hourkeepr_app') THEN
    CREATE ROLE hourkeepr_app NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $$;

-- The login role must be a member to SET ROLE to it (a superuser already can).
DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'hourkeepr_app', 'MEMBER') THEN
    EXECUTE format('GRANT hourkeepr_app TO %I', current_user);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.app_ws() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $fn$ SELECT NULLIF(current_setting('app.workspace_id', true), '')::uuid $fn$;

GRANT USAGE ON SCHEMA public TO hourkeepr_app;
GRANT EXECUTE ON FUNCTION public.app_ws() TO hourkeepr_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO hourkeepr_app;

DO $$
DECLARE
  t text;
  platform_only text[] := ARRAY['platform_staff', 'platform_staff_roles', 'platform_staff_sessions'];
BEGIN
  -- 1. Tenant tables: everything with a workspace_id column.
  FOR t IN
    SELECT c.table_name::text
      FROM information_schema.columns c
      JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
     WHERE c.table_schema = 'public' AND c.column_name = 'workspace_id'
     ORDER BY 1
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO hourkeepr_app', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON public.%I AS PERMISSIVE FOR ALL TO hourkeepr_app USING (workspace_id = public.app_ws()) WITH CHECK (workspace_id = public.app_ws())',
        t);
    END IF;
    -- RESTRICTIVE twin: ANDed with every permissive policy, so an old
    -- "Allow all ... USING (true)" policy (4 tables carry one from the Supabase
    -- days) can never widen what hourkeepr_app sees.
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t AND policyname = 'tenant_guard') THEN
      EXECUTE format(
        'CREATE POLICY tenant_guard ON public.%I AS RESTRICTIVE FOR ALL TO hourkeepr_app USING (workspace_id = public.app_ws()) WITH CHECK (workspace_id = public.app_ws())',
        t);
    END IF;
  END LOOP;

  -- 2. workspaces: only the caller's own row (read, and rename from Settings → General).
  GRANT SELECT, UPDATE ON public.workspaces TO hourkeepr_app;
  ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'workspaces' AND policyname = 'tenant_own_row') THEN
    CREATE POLICY tenant_own_row ON public.workspaces FOR ALL TO hourkeepr_app USING (id = public.app_ws()) WITH CHECK (id = public.app_ws());
  END IF;

  -- 3. Shared, non-tenant tables the app reads or writes during a request
  --    (announcements, feature flags, platform settings, job leases, ...).
  FOR t IN
    SELECT tb.table_name::text
      FROM information_schema.tables tb
     WHERE tb.table_schema = 'public' AND tb.table_type = 'BASE TABLE'
       AND tb.table_name <> 'workspaces'
       AND NOT (tb.table_name = ANY (platform_only))
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns c
                        WHERE c.table_schema = 'public' AND c.table_name = tb.table_name AND c.column_name = 'workspace_id')
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO hourkeepr_app', t);
  END LOOP;
END $$;

-- Views the app reads (if any) need the same grant; views run with the
-- owner's rights unless security_invoker is set, so they are listed explicitly.
DO $$
DECLARE v text;
BEGIN
  FOR v IN SELECT table_name::text FROM information_schema.views WHERE table_schema = 'public' LOOP
    EXECUTE format('GRANT SELECT ON public.%I TO hourkeepr_app', v);
  END LOOP;
END $$;

COMMIT;

-- REVERT (all in one transaction):
--   DO $$ DECLARE r record; BEGIN
--     FOR r IN SELECT tablename, policyname FROM pg_policies WHERE schemaname = 'public' AND policyname IN ('tenant_isolation', 'tenant_guard', 'tenant_own_row') LOOP
--       EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
--     END LOOP; END $$;
--   (Leave ROW LEVEL SECURITY enabled: 20 tables had it on before this file, and
--    with no policy for hourkeepr_app nobody but the owner can read them anyway.)
--   REASSIGN OWNED BY hourkeepr_app TO CURRENT_USER; DROP OWNED BY hourkeepr_app; DROP ROLE hourkeepr_app;
