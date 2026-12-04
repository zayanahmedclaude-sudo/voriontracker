-- Workspace display name kept in one place (HourKeepr Phase 7, P3; decision D14).
-- workspaces.name is the company's name. The company owner still edits it as
-- "Company name" in Settings → General (workspace_settings.company_name); this
-- trigger copies that change to workspaces.name, so the tenant app needs no
-- code change. The platform console writes both columns itself.
-- Needs 20261209_platform_console.sql first. Safe to run more than once.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION workspace_settings_sync_name() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.workspace_id IS NOT NULL AND NULLIF(btrim(NEW.company_name), '') IS NOT NULL THEN
    UPDATE workspaces
       SET name = btrim(NEW.company_name), updated_at = now()
     WHERE id = NEW.workspace_id
       AND name IS DISTINCT FROM btrim(NEW.company_name);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS workspace_settings_name_sync ON public.workspace_settings;
CREATE TRIGGER workspace_settings_name_sync
  AFTER INSERT OR UPDATE OF company_name, workspace_id ON public.workspace_settings
  FOR EACH ROW EXECUTE FUNCTION workspace_settings_sync_name();

COMMIT;
