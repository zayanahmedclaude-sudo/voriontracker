-- Workforce (HourKeepr Phase 4): schedules, timesheets, payroll, projects.
-- Additive only: new tables, new columns, and a wider kind check on employee_requests.
-- Safe to run more than once.

BEGIN;

-- 1. Timesheets: manual time, leave and shift swaps join the Phase 3 request table.
--    adjust_minutes is set when a correction or manual time is approved; payroll adds it to tracked time.
ALTER TABLE employee_requests ADD COLUMN IF NOT EXISTS minutes INTEGER CHECK (minutes IS NULL OR minutes BETWEEN 1 AND 1440);
ALTER TABLE employee_requests ADD COLUMN IF NOT EXISTS adjust_minutes INTEGER;
ALTER TABLE employee_requests ADD COLUMN IF NOT EXISTS swap_with UUID REFERENCES public.profiles(id) ON DELETE SET NULL;
ALTER TABLE employee_requests ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL;
ALTER TABLE employee_requests ADD COLUMN IF NOT EXISTS history JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE employee_requests DROP CONSTRAINT IF EXISTS employee_requests_kind_check;
ALTER TABLE employee_requests ADD CONSTRAINT employee_requests_kind_check
  CHECK (kind IN ('timesheet_correction', 'screenshot_delete', 'score_dispute', 'manual_time', 'leave', 'shift_swap'));
ALTER TABLE employee_requests DROP CONSTRAINT IF EXISTS employee_requests_workforce_check;
ALTER TABLE employee_requests ADD CONSTRAINT employee_requests_workforce_check CHECK (
  (kind <> 'manual_time' OR (work_date IS NOT NULL AND minutes IS NOT NULL))
  AND (kind <> 'leave' OR work_date IS NOT NULL)
  AND (kind <> 'shift_swap' OR (work_date IS NOT NULL AND swap_with IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS employee_requests_one_pending_leave
  ON employee_requests (employee_id, work_date) WHERE status = 'pending' AND kind IN ('leave', 'shift_swap');
CREATE INDEX IF NOT EXISTS employee_requests_approved_time_idx
  ON employee_requests (work_date) WHERE status = 'approved' AND kind IN ('timesheet_correction', 'manual_time');

-- 2. Schedule: one row per person per day that differs from the workspace shift.
--    No row = the workspace shift on a work day, a day off otherwise.
CREATE TABLE IF NOT EXISTS shift_assignments (
  employee_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  work_date DATE NOT NULL,
  kind TEXT NOT NULL DEFAULT 'shift' CHECK (kind IN ('shift', 'off', 'leave')),
  start_time TEXT CHECK (start_time IS NULL OR start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  end_time TEXT CHECK (end_time IS NULL OR end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  excused BOOLEAN NOT NULL DEFAULT FALSE,
  note TEXT,
  updated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (employee_id, work_date),
  CHECK (kind <> 'shift' OR (start_time IS NOT NULL AND end_time IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS shift_assignments_date_idx ON shift_assignments (work_date);

CREATE TABLE IF NOT EXISTS schedule_weeks (
  week_start DATE PRIMARY KEY,
  published_at TIMESTAMPTZ,
  published_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL
);

-- 3. Payroll.
ALTER TABLE public.workspace_settings ADD COLUMN IF NOT EXISTS pay_rules JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS pay_rates (
  employee_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  hourly_rate NUMERIC(12, 2) NOT NULL CHECK (hourly_rate >= 0),
  updated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A locked period keeps the numbers it was approved with (snapshot) so later edits don't change them.
CREATE TABLE IF NOT EXISTS pay_periods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'locked' CHECK (status IN ('locked', 'reopened')),
  snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  locked_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (start_date, end_date),
  CHECK (end_date >= start_date)
);

-- 4. Projects: time is matched from tracked app usage (timeline app events) by app name or keyword.
CREATE TABLE IF NOT EXISTS projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  client_name TEXT,
  code TEXT,
  match_apps TEXT[] NOT NULL DEFAULT '{}',
  member_ids UUID[] NOT NULL DEFAULT '{}',
  archived BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  code TEXT,
  name TEXT NOT NULL,
  match_apps TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS project_tasks_project_idx ON project_tasks (project_id);

COMMIT;
