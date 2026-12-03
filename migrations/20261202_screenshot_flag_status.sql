-- Review queue status for screenshot flags. Also applied automatically by
-- ensureRoleFeatureSchema() in lib/schema.ts.
ALTER TABLE screenshot_flags ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open';
ALTER TABLE screenshot_flags ADD COLUMN IF NOT EXISTS resolved_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL;
ALTER TABLE screenshot_flags ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE screenshot_flags ADD COLUMN IF NOT EXISTS resolution_note TEXT;
