-- Shift flow for any company, any time zone (HourKeepr, Phase 4 addendum).
-- Additive only. Tenant-ready: every new table and the settings row get a
-- workspace_id that defaults to the single current workspace, with indexes
-- that start with workspace_id. Phase 7 only has to fill and enforce it.
-- Safe to run more than once.

BEGIN;

-- 0. The single workspace that exists today.
CREATE TABLE IF NOT EXISTS workspaces (
  id UUID PRIMARY KEY,
  name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO workspaces (id, name) VALUES ('00000000-0000-0000-0000-000000000001', 'Default workspace') ON CONFLICT (id) DO NOTHING;

-- 1. Workspace settings: tenant id, locale, and when working hours were set up.
ALTER TABLE public.workspace_settings ADD COLUMN IF NOT EXISTS workspace_id UUID DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id);
UPDATE public.workspace_settings SET workspace_id = '00000000-0000-0000-0000-000000000001' WHERE workspace_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS workspace_settings_workspace_idx ON public.workspace_settings (workspace_id);
ALTER TABLE public.workspace_settings ADD COLUMN IF NOT EXISTS week_start SMALLINT NOT NULL DEFAULT 1 CHECK (week_start IN (0, 1, 6));
ALTER TABLE public.workspace_settings ADD COLUMN IF NOT EXISTS clock_24h BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.workspace_settings ADD COLUMN IF NOT EXISTS date_format TEXT NOT NULL DEFAULT 'd MMM yyyy'
  CHECK (date_format IN ('d MMM yyyy', 'MMM d, yyyy', 'dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd'));
ALTER TABLE public.workspace_settings ADD COLUMN IF NOT EXISTS working_hours_set_at TIMESTAMPTZ;

-- 2. Time zone and report-day history. Past days keep the boundaries they had.
CREATE TABLE IF NOT EXISTS workspace_time_zone_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  time_zone TEXT NOT NULL,
  day_start TEXT NOT NULL CHECK (day_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  day_end TEXT NOT NULL CHECK (day_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  effective_from DATE NOT NULL,
  changed_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, effective_from)
);
CREATE INDEX IF NOT EXISTS workspace_tz_history_idx ON workspace_time_zone_history (workspace_id, effective_from DESC);
-- What the workspace uses today has always applied.
INSERT INTO workspace_time_zone_history (workspace_id, time_zone, day_start, day_end, effective_from)
SELECT '00000000-0000-0000-0000-000000000001', timezone, shift_start, shift_end, DATE '2000-01-01'
  FROM public.workspace_settings WHERE id = 1
ON CONFLICT (workspace_id, effective_from) DO NOTHING;

-- 3. Shift templates with versions (hours are defined in the template's zone).
CREATE TABLE IF NOT EXISTS shift_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  name TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'office' CHECK (kind IN ('office', 'client', 'custom')),
  archived BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS shift_templates_workspace_idx ON shift_templates (workspace_id, archived);

CREATE TABLE IF NOT EXISTS shift_template_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  template_id UUID NOT NULL REFERENCES shift_templates(id) ON DELETE CASCADE,
  effective_from DATE NOT NULL,
  start_time TEXT NOT NULL CHECK (start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  end_time TEXT NOT NULL CHECK (end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  work_days SMALLINT[] NOT NULL DEFAULT '{1,2,3,4,5}',
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (template_id, effective_from)
);
CREATE INDEX IF NOT EXISTS shift_template_versions_idx ON shift_template_versions (workspace_id, template_id, effective_from DESC);

-- A template applies to a team or a person from a date (the latest one wins).
CREATE TABLE IF NOT EXISTS shift_template_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  template_id UUID NOT NULL REFERENCES shift_templates(id) ON DELETE CASCADE,
  department_id UUID REFERENCES departments(id) ON DELETE CASCADE,
  employee_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  everyone BOOLEAN NOT NULL DEFAULT FALSE,
  effective_from DATE NOT NULL,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((everyone)::int + (department_id IS NOT NULL)::int + (employee_id IS NOT NULL)::int = 1)
);
CREATE INDEX IF NOT EXISTS shift_assign_employee_idx ON shift_template_assignments (workspace_id, employee_id, effective_from DESC);
CREATE INDEX IF NOT EXISTS shift_assign_department_idx ON shift_template_assignments (workspace_id, department_id, effective_from DESC);

-- 4. Team / location zone, and each person's zone (confirmed by an admin, detected by the desktop app).
ALTER TABLE departments ADD COLUMN IF NOT EXISTS time_zone TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS time_zone TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS detected_time_zone TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS detected_time_zone_since TIMESTAMPTZ;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS time_display TEXT CHECK (time_display IS NULL OR time_display IN ('my', 'workspace', 'shift'));

-- 5. One-day changes can be written in a specific zone (null = the person's usual shift zone).
ALTER TABLE shift_assignments ADD COLUMN IF NOT EXISTS time_zone TEXT;

-- 6. Tenant column on the Phase 3/4 tables.
ALTER TABLE employee_requests ADD COLUMN IF NOT EXISTS workspace_id UUID DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id);
ALTER TABLE shift_assignments ADD COLUMN IF NOT EXISTS workspace_id UUID DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id);
ALTER TABLE schedule_weeks ADD COLUMN IF NOT EXISTS workspace_id UUID DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS workspace_id UUID DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id);
ALTER TABLE project_tasks ADD COLUMN IF NOT EXISTS workspace_id UUID DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id);
UPDATE employee_requests SET workspace_id = '00000000-0000-0000-0000-000000000001' WHERE workspace_id IS NULL;
UPDATE shift_assignments SET workspace_id = '00000000-0000-0000-0000-000000000001' WHERE workspace_id IS NULL;
UPDATE schedule_weeks SET workspace_id = '00000000-0000-0000-0000-000000000001' WHERE workspace_id IS NULL;
UPDATE projects SET workspace_id = '00000000-0000-0000-0000-000000000001' WHERE workspace_id IS NULL;
UPDATE project_tasks SET workspace_id = '00000000-0000-0000-0000-000000000001' WHERE workspace_id IS NULL;
CREATE INDEX IF NOT EXISTS employee_requests_ws_idx ON employee_requests (workspace_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS shift_assignments_ws_idx ON shift_assignments (workspace_id, work_date);
CREATE INDEX IF NOT EXISTS schedule_weeks_ws_idx ON schedule_weeks (workspace_id, week_start);
CREATE INDEX IF NOT EXISTS projects_ws_idx ON projects (workspace_id, archived);
CREATE INDEX IF NOT EXISTS project_tasks_ws_idx ON project_tasks (workspace_id, project_id);

-- 7. Background job markers: each job runs once per workspace (or person) per boundary.
CREATE TABLE IF NOT EXISTS job_runs (
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  job TEXT NOT NULL,
  run_key TEXT NOT NULL,
  ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (workspace_id, job, run_key)
);

COMMIT;
