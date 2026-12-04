-- Employee portal requests (HourKeepr Phase 3).
-- One table for everything an employee asks a manager to decide:
--   timesheet_correction  work_date + requested_start/requested_end (HH:MM, workspace time zone)
--   screenshot_delete     screenshot_id (+ captured_at kept for the record after the capture is deleted)
--   score_dispute         subject (what is disputed)
-- Approving a screenshot_delete deletes the capture; the row stays as the audit trail.
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS employee_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('timesheet_correction', 'screenshot_delete', 'score_dispute')),
  work_date DATE,
  requested_start TEXT CHECK (requested_start IS NULL OR requested_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  requested_end TEXT CHECK (requested_end IS NULL OR requested_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  screenshot_id UUID REFERENCES public.screenshots(id) ON DELETE SET NULL,
  screenshot_captured_at TIMESTAMPTZ,
  subject TEXT,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'cancelled')),
  decided_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  decision_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (kind <> 'timesheet_correction' OR (work_date IS NOT NULL AND requested_start IS NOT NULL AND requested_end IS NOT NULL)),
  CHECK (kind <> 'screenshot_delete' OR screenshot_captured_at IS NOT NULL),
  CHECK (kind <> 'score_dispute' OR subject IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS employee_requests_employee_idx ON employee_requests (employee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS employee_requests_pending_idx ON employee_requests (created_at DESC) WHERE status = 'pending';

-- One open request per day / capture / subject.
CREATE UNIQUE INDEX IF NOT EXISTS employee_requests_one_pending_day
  ON employee_requests (employee_id, work_date) WHERE status = 'pending' AND kind = 'timesheet_correction';
CREATE UNIQUE INDEX IF NOT EXISTS employee_requests_one_pending_shot
  ON employee_requests (screenshot_id) WHERE status = 'pending' AND kind = 'screenshot_delete';
CREATE UNIQUE INDEX IF NOT EXISTS employee_requests_one_pending_dispute
  ON employee_requests (employee_id, subject) WHERE status = 'pending' AND kind = 'score_dispute';
