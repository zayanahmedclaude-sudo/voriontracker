-- migrate:no-transaction
-- Phase 7.1 / M4a: workspace-first indexes, built CONCURRENTLY (reads and
-- writes continue). Needs 20261215-20261218 applied. Screenshots are in
-- 20261222 (after the backlog clean-up).
--
-- Run with: node scripts/run-migration.cjs 20261221_tenant_indexes.sql apply
-- (the runner executes one statement at a time outside a transaction and
-- drops an INVALID leftover of the same name before retrying it).
--
-- Part 2 builds the NEW per-workspace unique indexes NEXT TO the old global
-- keys. Both hold while there is only one workspace. Code switches its
-- ON CONFLICT targets to the new keys in 7.1; 20261223 drops the old keys only
-- after that code is deployed.
--
-- REVERT: DROP INDEX CONCURRENTLY IF EXISTS <name>; for any index below.

-- Part 1: lookup indexes that lead with workspace_id.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_profiles_ws_role ON public.profiles (workspace_id, role);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_profiles_ws_department ON public.profiles (workspace_id, department_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_profiles_ws_status ON public.profiles (workspace_id, account_status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_departments_ws_name ON public.departments (workspace_id, lower(name));
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_teams_ws ON public.teams (workspace_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sessions_ws_user_started ON public.sessions (workspace_id, user_id, started_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_attendance_ws_checkin ON public.attendance (workspace_id, check_in DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_attendance_ws_employee_checkin ON public.attendance (workspace_id, employee_id, check_in DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_breaks_ws_attendance ON public.breaks (workspace_id, attendance_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_recordings_ws_created ON public.recordings (workspace_id, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_app_activity_ws_employee_start ON public.app_activity (workspace_id, employee_id, start_time DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_activity_events_ws_employee_at ON public.activity_events (workspace_id, employee_id, occurred_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_website_activity_ws_employee_start ON public.website_activity (workspace_id, employee_id, start_time DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_alerts_ws_created ON public.alerts (workspace_id, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_alerts_ws_employee_created ON public.alerts (workspace_id, employee_id, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_devices_ws_status ON public.devices (workspace_id, status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_device_events_ws_at ON public.device_events (workspace_id, occurred_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_device_alerts_ws_detected ON public.device_alerts (workspace_id, detected_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_security_events_ws_created ON public.security_events (workspace_id, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_export_access_logs_ws_created ON public.export_access_logs (workspace_id, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_live_view_requests_ws_employee ON public.live_view_requests (workspace_id, employee_id, status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_timeline_events_ws_employee_at ON public.timeline_events (workspace_id, employee_id, created_at);

-- Part 2: new per-workspace unique keys (coexist with the old global ones).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS device_registrations_ws_device_key ON public.device_registrations (workspace_id, device_id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS blocked_websites_ws_scope_domain_key ON public.blocked_websites (workspace_id, scope_type, COALESCE(department_id, '00000000-0000-0000-0000-000000000000'::uuid), COALESCE(employee_email, ''::text), domain);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS blocked_applications_ws_scope_process_key ON public.blocked_applications (workspace_id, scope_type, COALESCE(department_id, '00000000-0000-0000-0000-000000000000'::uuid), COALESCE(employee_email, ''::text), process_name);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS schedule_weeks_ws_week_key ON public.schedule_weeks (workspace_id, week_start);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS access_roles_ws_key ON public.access_roles (workspace_id, key);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS security_incident_status_ws_key ON public.security_incident_status (workspace_id, incident_key);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS policy_settings_ws_key ON public.policy_settings (workspace_id);
