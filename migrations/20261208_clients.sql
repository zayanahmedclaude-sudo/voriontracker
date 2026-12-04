-- Clients (HourKeepr Phase 5): client accounts, their working hours and time
-- zone, assigned staff, portal users, per-client billable rate and invoices.
-- Additive only. Tenant-ready like 20261206_shift_timezones.sql: every new
-- table has a workspace_id that defaults to the single current workspace and
-- indexes that start with workspace_id. Rates live on the client, never on people.
-- Needs 20261205_workforce.sql and 20261206_shift_timezones.sql first.
-- Safe to run more than once.

BEGIN;

-- 1. Client accounts. Hours default to 9:00–17:00 America/New_York, Mon–Fri.
CREATE TABLE IF NOT EXISTS clients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  -- [{ "name": "...", "email": "...", "phone": "..." }]
  contacts JSONB NOT NULL DEFAULT '[]'::jsonb,
  time_zone TEXT NOT NULL DEFAULT 'America/New_York',
  bill_rate NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (bill_rate >= 0),
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  -- What an invoice counts: all tracked time of the assigned staff, or only time matched to the client's projects.
  bill_basis TEXT NOT NULL DEFAULT 'tracked' CHECK (bill_basis IN ('tracked', 'projects')),
  portal_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  -- Approved for the portal: screenshots of assigned staff (never flagged ones), if the role matrix also allows it.
  share_screenshots BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS clients_ws_name_idx ON clients (workspace_id, lower(name));
CREATE INDEX IF NOT EXISTS clients_ws_status_idx ON clients (workspace_id, status);

-- 2. Working hours with versions, so past days keep the hours they had.
--    Hours are wall-clock times in time_zone; end <= start finishes the next day.
CREATE TABLE IF NOT EXISTS client_hours_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  effective_from DATE NOT NULL,
  time_zone TEXT NOT NULL,
  start_time TEXT NOT NULL CHECK (start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  end_time TEXT NOT NULL CHECK (end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  work_days SMALLINT[] NOT NULL DEFAULT '{1,2,3,4,5}',
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, effective_from)
);
CREATE INDEX IF NOT EXISTS client_hours_versions_idx ON client_hours_versions (workspace_id, client_id, effective_from DESC);

-- 3. Staff assigned to a client. follow_hours = this person works the client's
--    hours (a shift source between their own settings and their team template).
CREATE TABLE IF NOT EXISTS client_members (
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  follow_hours BOOLEAN NOT NULL DEFAULT FALSE,
  follow_from DATE,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (client_id, employee_id),
  CHECK (NOT follow_hours OR follow_from IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS client_members_ws_client_idx ON client_members (workspace_id, client_id);
CREATE INDEX IF NOT EXISTS client_members_ws_employee_idx ON client_members (workspace_id, employee_id);
-- A person follows at most one client's hours.
CREATE UNIQUE INDEX IF NOT EXISTS client_members_one_follow_idx ON client_members (workspace_id, employee_id) WHERE follow_hours;

-- 4. Portal users: people with the "client" role and the one account they see.
CREATE TABLE IF NOT EXISTS client_users (
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS client_users_ws_client_idx ON client_users (workspace_id, client_id);

-- 5. Invoices keep the numbers they were created with (lines snapshot).
CREATE TABLE IF NOT EXISTS client_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  number TEXT NOT NULL,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  minutes INTEGER NOT NULL CHECK (minutes >= 0),
  rate NUMERIC(12, 2) NOT NULL CHECK (rate >= 0),
  amount NUMERIC(14, 2) NOT NULL CHECK (amount >= 0),
  currency TEXT NOT NULL DEFAULT 'USD',
  basis TEXT NOT NULL DEFAULT 'tracked' CHECK (basis IN ('tracked', 'projects')),
  -- { "people": [{ "name", "minutes" }], "projects": [{ "name", "minutes" }], "days": [{ "date", "minutes" }], "timeZone": "..." }
  lines JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'void')),
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, number),
  CHECK (period_end >= period_start)
);
CREATE INDEX IF NOT EXISTS client_invoices_ws_client_idx ON client_invoices (workspace_id, client_id, created_at DESC);

-- 6. Projects get a real client link (Phase 4 stored only a name).
ALTER TABLE projects ADD COLUMN IF NOT EXISTS client_id UUID REFERENCES clients(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS projects_ws_client_idx ON projects (workspace_id, client_id);

-- Every client name used on a project becomes a client account (default hours), then projects link to it.
INSERT INTO clients (workspace_id, name)
SELECT DISTINCT ON (lower(btrim(p.client_name))) COALESCE(p.workspace_id, '00000000-0000-0000-0000-000000000001'), btrim(p.client_name)
  FROM projects p
 WHERE NULLIF(btrim(p.client_name), '') IS NOT NULL AND lower(btrim(p.client_name)) <> 'internal'
ORDER BY lower(btrim(p.client_name))
ON CONFLICT DO NOTHING;

UPDATE projects p SET client_id = c.id
  FROM clients c
 WHERE p.client_id IS NULL
   AND c.workspace_id = COALESCE(p.workspace_id, '00000000-0000-0000-0000-000000000001')
   AND lower(c.name) = lower(btrim(p.client_name));

-- Every client has hours from the start (clients created above, or by an older run).
INSERT INTO client_hours_versions (workspace_id, client_id, effective_from, time_zone, start_time, end_time, work_days)
SELECT c.workspace_id, c.id, DATE '2000-01-01', c.time_zone, '09:00', '17:00', '{1,2,3,4,5}'
  FROM clients c
 WHERE NOT EXISTS (SELECT 1 FROM client_hours_versions v WHERE v.client_id = c.id)
ON CONFLICT (client_id, effective_from) DO NOTHING;

COMMIT;
