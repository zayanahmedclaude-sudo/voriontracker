-- migrate:no-transaction
-- idx_screenshots_employee (employee_id) is a strict prefix of
-- idx_screenshots_employee_captured (employee_id, captured_at), which serves
-- every lookup the single-column index could. screenshots takes ~50k inserts a
-- day and carries 15 indexes; this removes 127 MB and one index write per insert.
-- scripts/migrate.js no longer creates it.
--
-- Run with: node scripts/run-migration.cjs 20261228_drop_redundant_screenshot_index.sql apply
--
-- REVERT: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_screenshots_employee ON public.screenshots (employee_id);

DROP INDEX CONCURRENTLY IF EXISTS idx_screenshots_employee;
