-- Agent enrollment codes (HourKeepr Phase 7.0/7.4, decision D12).
--
-- Until now anyone could POST a pending device enrollment and wait for an
-- admin to approve it. A request now carries a per-company enrollment code
-- (`HourKeeprSetup.exe /S /ENROLL=<code>`), which names the workspace; an admin
-- still approves every device in Devices.
--
-- Only the SHA-256 hash of a code and its last four characters are stored.
-- No code is seeded here: a plain code must never sit in a migration. An admin
-- generates the first one on the Deploy agent page.
--
-- `required` starts FALSE so agents built before this change (which send no
-- code) can still enroll; turn it on in Deploy agent once every installer
-- carries a code.
--
-- pending_device_enrollments gains workspace_id (constant default: a catalog
-- only change on PG 11+, no table rewrite) and enrollment_code_hint (the last
-- four characters of the code the request used, NULL when it used none).
--
-- Additive only. Needs the workspaces table (20261206_shift_timezones.sql).
-- Safe to run more than once.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 1. One enrollment code per workspace.
CREATE TABLE IF NOT EXISTS agent_enrollment_codes (
  workspace_id UUID PRIMARY KEY DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  -- SHA-256 (hex) of the normalized code: upper case, no spaces or dashes.
  code_hash TEXT NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  -- Last four characters, so admins can tell which code an installer carries.
  code_hint TEXT CHECK (code_hint IS NULL OR char_length(code_hint) <= 8),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  rotated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  rotated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  -- TRUE: requests without a code are refused. FALSE: they still go to the
  -- default workspace's approval queue (older agents).
  required BOOLEAN NOT NULL DEFAULT FALSE
);

-- 2. Pending requests name their workspace.
ALTER TABLE pending_device_enrollments
  ADD COLUMN IF NOT EXISTS workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id);
ALTER TABLE pending_device_enrollments
  ADD COLUMN IF NOT EXISTS enrollment_code_hint TEXT;

-- The Devices page lists one workspace's pending requests that have not expired.
CREATE INDEX IF NOT EXISTS idx_pending_device_enrollments_ws_status
  ON pending_device_enrollments(workspace_id, status, expires_at);

COMMIT;
