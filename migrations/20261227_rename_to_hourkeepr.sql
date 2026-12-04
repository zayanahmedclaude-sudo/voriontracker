-- Product renamed Shiftora -> HourKeepr.
--   * The RLS role shiftora_app becomes hourkeepr_app (lib/db.ts RLS_ROLE).
--     Grants and policies follow the role's OID, so a rename keeps them all.
--     Run this before turning HOURKEEPR_RLS on with the new code.
--   * The BYPASSRLS platform role, if one was created, is renamed too.
--   * Platform settings that still carry the old product name are updated.
-- Safe to run more than once.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shiftora_app')
     AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hourkeepr_app') THEN
    ALTER ROLE shiftora_app RENAME TO hourkeepr_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shiftora_platform')
     AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hourkeepr_platform') THEN
    ALTER ROLE shiftora_platform RENAME TO hourkeepr_platform;
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.platform_settings') IS NOT NULL THEN
    ALTER TABLE public.platform_settings ALTER COLUMN product_name SET DEFAULT 'HourKeepr';
    ALTER TABLE public.platform_settings ALTER COLUMN maintenance_message
      SET DEFAULT 'HourKeepr is read-only for a short upgrade. Desktop apps keep recording and sync afterwards.';
    UPDATE public.platform_settings SET product_name = 'HourKeepr' WHERE product_name = 'Shiftora';
    UPDATE public.platform_settings
       SET maintenance_message = replace(maintenance_message, 'Shiftora', 'HourKeepr')
     WHERE maintenance_message LIKE '%Shiftora%';
  END IF;
END $$;
