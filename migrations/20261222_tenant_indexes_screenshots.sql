-- migrate:no-transaction
-- Phase 7.1 / M4a for screenshots (~8M rows, 11 GB): workspace-first indexes,
-- built CONCURRENTLY. Needs 20261219. Run off-peak, AFTER the backlog clean-up
-- and its VACUUM; each build reads the whole heap (minutes, extra I/O) but does
-- not block inserts. The old employee/time indexes stay until 7.1 code uses
-- the new ones and pg_stat_user_indexes shows the old ones unused.
--
-- Run with: node scripts/run-migration.cjs 20261222_tenant_indexes_screenshots.sql apply
--
-- REVERT: DROP INDEX CONCURRENTLY IF EXISTS <name>; for any index below.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_screenshots_ws_time ON public.screenshots (workspace_id, captured_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_screenshots_ws_employee_time ON public.screenshots (workspace_id, employee_id, captured_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_screenshots_ws_retention_regular ON public.screenshots (workspace_id, captured_at, id) WHERE ((storage_expired_at IS NULL) AND ((blob_url IS NOT NULL) OR (thumbnail_url IS NOT NULL) OR (blob_path IS NOT NULL)));
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_screenshot_flags_ws_status ON public.screenshot_flags (workspace_id, status, created_at DESC);
-- Repair: on 2026-12-03 prod had an INVALID idx_screenshots_employee_time (an
-- earlier concurrent build failed). It duplicates idx_screenshots_employee_captured
-- (employee_id, captured_at), which a backward scan already serves, so it is
-- dropped instead of rebuilt (598 MB less to maintain on every insert).
DROP INDEX CONCURRENTLY IF EXISTS idx_screenshots_employee_time;
