-- Payroll was removed from HourKeepr. Drops only what 20261205_workforce.sql
-- added for payroll: the pay_rates and pay_periods tables and the
-- workspace_settings.pay_rules column. Schedule, Timesheets, leave/swaps and
-- Projects don't use any of them. Both tables were empty when this was written
-- (checked 2026-12-03). Safe to run more than once.

BEGIN;

DROP TABLE IF EXISTS pay_periods;
DROP TABLE IF EXISTS pay_rates;
ALTER TABLE public.workspace_settings DROP COLUMN IF EXISTS pay_rules;

COMMIT;
