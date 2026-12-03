import { checkRuntimeSchema } from './schema';

/**
 * Formerly upgraded installations that stored R2 URLs in the old blob_url
 * field (added screenshots.file_url, dropped NOT NULL on blob_url/blob_path
 * and backfilled file_url). Phase 7.0 M1: no DDL at request time; the columns
 * come from migrations/20261213_runtime_schema.sql and the one-time backfill
 * lives in scripts/migrate-screenshot-r2-url.cjs. Now a read-only check.
 */
export function ensureScreenshotR2Schema(): Promise<void> {
  return checkRuntimeSchema();
}
