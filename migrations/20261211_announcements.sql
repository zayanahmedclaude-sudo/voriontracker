-- Platform announcements (HourKeepr Phase 7, P5; prototype pAnnounce).
-- Staff publish a message to every tenant, the tenants on one plan, or one
-- tenant. Shown as an in-app banner; email delivery comes later.
-- Needs 20261209_platform_console.sql first. Additive. Safe to run more than once.

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS announcements (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title           TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  body            TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  audience_type   TEXT NOT NULL DEFAULT 'all' CHECK (audience_type IN ('all', 'plan', 'tenant')),
  audience_value  TEXT,
  channel         TEXT NOT NULL DEFAULT 'banner' CHECK (channel IN ('banner', 'email', 'banner_email')),
  tone            TEXT NOT NULL DEFAULT 'info' CHECK (tone IN ('info', 'warning')),
  starts_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at         TIMESTAMPTZ,
  retracted_at    TIMESTAMPTZ,
  retracted_by    UUID REFERENCES platform_staff(id) ON DELETE SET NULL,
  created_by      UUID REFERENCES platform_staff(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT announcements_audience_check CHECK ((audience_type = 'all') = (audience_value IS NULL)),
  CONSTRAINT announcements_window_check CHECK (ends_at IS NULL OR ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS announcements_live_idx ON announcements (starts_at DESC) WHERE retracted_at IS NULL;

COMMIT;
