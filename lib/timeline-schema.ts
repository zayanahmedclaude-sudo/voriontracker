import { checkRuntimeSchema } from './schema';

/**
 * Formerly created the timeline_* tables at request time. Phase 7.0 M1: they
 * come from migrations/20261213_runtime_schema.sql (and
 * 20260907_timeline_features.sql). Now a read-only, cached check (no DDL).
 */
export function ensureTimelineSchema(): Promise<void> {
  return checkRuntimeSchema();
}
