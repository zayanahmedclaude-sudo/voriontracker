import { queryRows } from './db';

// Phase 7.0 M1: the app never runs DDL at request time. Every table, column
// and index the ensure*Schema() helpers used to create now comes from
// migrations/20261213_runtime_schema.sql (or earlier migrations). The helpers
// keep their names and signatures so call sites don't change; they only run
// one cached, read-only catalog check per process and log a warning when
// something is missing. They never throw because of the schema.

const MIGRATION = '20261213_runtime_schema.sql';

/** Columns the app needs, per table (a table counts as missing if none exist). */
const REQUIRED_COLUMNS: Record<string, string[]> = {
  profiles: ['shift_type', 'employment_type', 'account_status', 'password_hash', 'reset_token', 'reset_token_expires_at'],
  departments: ['id', 'name', 'description', 'created_at', 'updated_at'],
  screenshots: [
    'file_url', 'thumbnail_url', 'storage_expired_at', 'device_registration_id', 'capture_context',
    'capture_local_id', 'r2_key', 'device_captured_at', 'clock_skew_seconds',
  ],
  client_assignments: ['client_id', 'employee_id', 'shift_type', 'created_at'],
  screenshot_flags: ['id', 'screenshot_id', 'flagged_screenshot_url', 'flagged_screenshot_name'],
  devices: ['id', 'token_hash', 'device_name', 'assigned_employee_id', 'status', 'last_seen_at'],
  pending_device_enrollments: ['id', 'device_name', 'requested_employee_name', 'public_key', 'status', 'expires_at'],
  device_registrations: ['id', 'device_id', 'employee_id', 'is_company_device', 'last_seen_at'],
  device_monitoring_acknowledgments: ['id', 'device_id', 'notice_text', 'notice_version'],
  device_events: ['id', 'device_id', 'event_type', 'occurred_at', 'details'],
  device_alerts: ['id', 'device_id', 'alert_type', 'detected_at', 'resolved_at'],
  employee_status: ['pending_screenshots'],
  timeline_preferences: ['user_id', 'preferences'],
  timeline_employee_config: ['employee_id', 'schedule', 'geofence'],
  timeline_events: ['id', 'employee_id', 'event_key', 'kind', 'metadata'],
  timeline_locations: ['employee_id', 'latitude', 'longitude', 'within_bounds'],
  timeline_exports: ['id', 'user_id', 'frequency', 'format', 'next_run', 'lease_until'],
  timeline_notifications: ['id', 'user_id', 'event_key', 'dismissed', 'lease_until'],
  export_access_logs: ['id', 'actor_user_id', 'export_type', 'details', 'created_at'],
  live_view_requests: ['id', 'employee_id', 'attendance_id', 'requested_by', 'status', 'expires_at', 'last_viewer_at'],
  policy_scope_settings: [
    'id', 'scope_type', 'department_id', 'employee_email', 'block_websites', 'block_apps',
    'show_warning', 'kill_process', 'created_at', 'updated_at',
  ],
  blocked_applications: ['scope_type', 'department_id', 'employee_email'],
  blocked_websites: ['scope_type', 'department_id', 'employee_email'],
  policy_settings: ['id', 'block_websites', 'block_apps', 'show_warning', 'kill_process'],
};

/** Columns that must allow NULL (checked only where the column exists). */
const MUST_BE_NULLABLE: Record<string, string[]> = {
  screenshots: ['employee_id', 'file_url', 'blob_url', 'blob_path'],
};

const REQUIRED_INDEXES = [
  'idx_profiles_reset_token',
  'idx_devices_status',
  'idx_devices_employee',
  'idx_pending_device_enrollments_status',
  'idx_screenshots_device_time',
  'idx_screenshots_employee_captured',
  'idx_screenshots_capture_local_id_unique',
  'idx_screenshots_r2_key_unique',
  'idx_screenshots_retention_regular',
  'idx_device_events_device_time',
  'idx_device_alerts_device_time',
  'idx_employee_status_updated_at',
  'timeline_events_employee_at',
  'export_access_logs_created_at_idx',
  'live_view_requests_employee_status_idx',
  'blocked_websites_scope_domain_key',
  'blocked_applications_scope_process_key',
];

let runtimeSchemaChecked: Promise<void> | null = null;

async function checkRuntimeSchemaInternal() {
  const tables = Object.keys(REQUIRED_COLUMNS);
  const rows = await queryRows(
    `SELECT 'column' AS kind, table_name::text AS table_name, column_name::text AS name, is_nullable = 'YES' AS flag
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])
     UNION ALL
     SELECT 'index', NULL, c.relname::text, i.indisvalid
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($2::text[])`,
    [tables, REQUIRED_INDEXES],
  );

  const columns = new Map<string, Map<string, boolean>>();
  const indexes = new Map<string, boolean>();
  for (const row of rows as any[]) {
    if (row.kind === 'index') {
      indexes.set(row.name, Boolean(row.flag));
      continue;
    }
    if (!columns.has(row.table_name)) columns.set(row.table_name, new Map());
    columns.get(row.table_name)!.set(row.name, Boolean(row.flag));
  }

  const missing: string[] = [];
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    const present = columns.get(table);
    if (!present) {
      missing.push(`table ${table}`);
      continue;
    }
    for (const column of required) if (!present.has(column)) missing.push(`column ${table}.${column}`);
  }
  for (const [table, nullable] of Object.entries(MUST_BE_NULLABLE)) {
    const present = columns.get(table);
    for (const column of nullable) {
      if (present?.get(column) === false) missing.push(`DROP NOT NULL on ${table}.${column}`);
    }
  }
  const invalid: string[] = [];
  for (const index of REQUIRED_INDEXES) {
    if (!indexes.has(index)) missing.push(`index ${index}`);
    else if (!indexes.get(index)) invalid.push(index);
  }

  if (missing.length) {
    console.warn(`[schema] migration ${MIGRATION} (or earlier) not applied: missing ${missing.join(', ')}`);
  }
  if (invalid.length) {
    console.warn(
      `[schema] invalid index(es) ${invalid.join(', ')}: the planner ignores them. `
      + 'Repair outside a transaction with REINDEX INDEX CONCURRENTLY <name>.',
    );
  }
}

/**
 * Read-only check that the schema from migrations/20261213_runtime_schema.sql
 * is present. One catalog query per process, cached; never throws. If the
 * query itself fails, it is retried after a minute.
 */
export function checkRuntimeSchema(): Promise<void> {
  if (!runtimeSchemaChecked) {
    runtimeSchemaChecked = checkRuntimeSchemaInternal().catch((error: any) => {
      console.warn('[schema] could not verify the runtime schema:', error?.message || error);
      const retry = setTimeout(() => { runtimeSchemaChecked = null; }, 60_000);
      (retry as any).unref?.();
    });
  }
  return runtimeSchemaChecked;
}

/** Formerly added profile columns. Now a read-only check (no DDL). */
export async function ensureProfileSchema() {
  await checkRuntimeSchema();
}

/** Formerly added screenshot storage columns and indexes. Now a read-only check (no DDL). */
export async function ensureScreenshotThumbnailSchema() {
  await checkRuntimeSchema();
}

/** Formerly created client_assignments and screenshot_flags. Now a read-only check (no DDL). */
export async function ensureRoleFeatureSchema() {
  await checkRuntimeSchema();
}

/** Formerly created the device and telemetry tables. Now a read-only check (no DDL). */
export async function ensureMonitoringSchema() {
  await checkRuntimeSchema();
}
