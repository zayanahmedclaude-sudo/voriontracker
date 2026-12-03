-- Phase 7.1 / M3 follow-up: validate every NOT VALID workspace_id foreign key
-- added by 20261215-20261219.
--
-- VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE on the table (reads and
-- writes continue) and ROW SHARE on workspaces. It scans the table once; on
-- screenshots that is the 11 GB heap, so run it off-peak and AFTER the
-- screenshot backlog clean-up. Every row has the default workspace, so it
-- cannot fail on data.
--
-- One transaction per table would be ideal for the big ones; this runner
-- applies a file as one transaction, so the file only validates constraints
-- that are still NOT VALID and is safe to re-run until everything is valid.
-- (statement_timeout is not set: the screenshots scan can take minutes.)
--
-- REVERT: nothing to revert (validation only marks the constraint as checked).

BEGIN;
SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT conrelid::regclass AS tbl, conname
      FROM pg_constraint
     WHERE contype = 'f'
       AND confrelid = 'public.workspaces'::regclass
       AND NOT convalidated
     ORDER BY pg_total_relation_size(conrelid)
  LOOP
    RAISE NOTICE 'validating %.%', r.tbl, r.conname;
    EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;

COMMIT;
