import { NextRequest } from 'next/server';
import { sql, wsId } from '@/lib/db';
import { requireAuth, err, ok } from '@/lib/api';
import { canMonitorAll, normalizeRole } from '@/lib/roles';
import { tenantRoute } from '@/lib/tenant-context';

// Status of grouped security incidents (Incidents page). An incident is a
// group of security events with the same type, person/computer and day; the
// page builds the key, this table only remembers what a reviewer decided.
const STATUSES = new Set(['open', 'resolved', 'snoozed']);
// Table comes from migrations/20261202_security_incident_status.sql.

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!canMonitorAll(normalizeRole(user.role))) return err('Forbidden', 403);
  try {
    const rows = await sql`
      SELECT s.incident_key, s.status, s.note, s.snoozed_until, s.updated_at, p.full_name AS updated_by_name
      FROM security_incident_status s
      LEFT JOIN public.profiles p ON p.id = s.updated_by
      WHERE s.updated_at > NOW() - INTERVAL '120 days' AND s.workspace_id = ${wsId()}
    `;
    return ok(rows);
  } catch (e: any) {
    console.error('GET /api/incidents error:', e?.message || e);
    return err('Internal server error', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!canMonitorAll(normalizeRole(user.role))) return err('Forbidden', 403);
  const body = await req.json().catch(() => null);
  const key = typeof body?.key === 'string' ? body.key.slice(0, 300) : '';
  const status = String(body?.status || '');
  if (!key || !STATUSES.has(status)) return err('Invalid incident update', 400);
  const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 2000) : null;
  const snoozedUntil = status === 'snoozed' ? new Date(Date.now() + 24 * 3_600_000).toISOString() : null;
  try {
    const [row] = await sql`
      INSERT INTO security_incident_status (workspace_id, incident_key, status, note, snoozed_until, updated_by, updated_at)
      VALUES (${wsId()}, ${key}, ${status}, ${note}, ${snoozedUntil}, ${user.sub}, NOW())
      ON CONFLICT (workspace_id, incident_key) DO UPDATE
        SET status = EXCLUDED.status, note = EXCLUDED.note, snoozed_until = EXCLUDED.snoozed_until,
            updated_by = EXCLUDED.updated_by, updated_at = NOW()
      RETURNING incident_key, status, snoozed_until
    `;
    return ok(row);
  } catch (e: any) {
    console.error('POST /api/incidents error:', e?.message || e);
    return err('Internal server error', 500);
  }
});
