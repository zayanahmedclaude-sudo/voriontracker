import { sql, wsId } from '@/lib/db';
import { checkRuntimeSchema } from '@/lib/schema';

export type ExportAccessLogRecord = {
  id: string;
  actorUserId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  exportType: string;
  target: string | null;
  startDate: string | null;
  endDate: string | null;
  details: Record<string, any> | null;
  createdAt: string;
};

/**
 * Formerly created export_access_logs at request time. Phase 7.0 M1: the table
 * comes from migrations/20261213_runtime_schema.sql. Now a read-only, cached
 * check (no DDL).
 */
export function ensureExportAccessSchema(): Promise<void> {
  return checkRuntimeSchema();
}

function mapRow(row: any): ExportAccessLogRecord {
  return {
    id: row.id,
    actorUserId: row.actor_user_id,
    actorName: row.actor_name,
    actorEmail: row.actor_email,
    exportType: row.export_type,
    target: row.target,
    startDate: row.start_date ? String(row.start_date).slice(0, 10) : null,
    endDate: row.end_date ? String(row.end_date).slice(0, 10) : null,
    details: row.details && typeof row.details === 'object' ? row.details : null,
    createdAt: row.created_at,
  };
}

export async function createExportAccessLog(input: {
  actorUserId?: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  exportType: string;
  target?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  details?: Record<string, any> | null;
}) {
  await ensureExportAccessSchema();
  const rows = await sql`
    INSERT INTO export_access_logs (
      workspace_id,
      actor_user_id,
      actor_name,
      actor_email,
      export_type,
      target,
      start_date,
      end_date,
      details
    )
    VALUES (
      ${wsId()},
      ${input.actorUserId ?? null},
      ${input.actorName ?? null},
      ${input.actorEmail ?? null},
      ${input.exportType},
      ${input.target ?? null},
      ${input.startDate ?? null},
      ${input.endDate ?? null},
      ${input.details ? JSON.stringify(input.details) : null}::jsonb
    )
    RETURNING id, actor_user_id, actor_name, actor_email, export_type, target, start_date, end_date, details, created_at
  `;
  return mapRow(rows?.[0]);
}

export async function listExportAccessLogs(limit = 100) {
  await ensureExportAccessSchema();
  const rows = await sql`
    SELECT
      id,
      actor_user_id,
      actor_name,
      actor_email,
      export_type,
      target,
      start_date,
      end_date,
      details,
      created_at
    FROM export_access_logs
    WHERE workspace_id = ${wsId()}
    ORDER BY created_at DESC
    LIMIT ${Math.min(Math.max(limit, 1), 500)}
  `;
  return (rows || []).map(mapRow);
}
