import { NextRequest } from 'next/server';
import { ok, err, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { tenantRoute } from '@/lib/tenant-context';
import { normalizeRole } from '@/lib/roles';
import { forgetSupportSession, supportState } from '@/lib/support-access';

export const dynamic = 'force-dynamic';

// The customer's side of HourKeepr support access (Settings → Security).
// Super admins and admins see every request and decide:
// POST { id, action: 'approve' | 'deny' | 'end' }. Approving starts the clock.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const canDecide = (role: string) => ['superadmin', 'admin'].includes(normalizeRole(role));

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!canDecide(user.role)) return err('Forbidden', 403);
  try {
    const rows = await queryRows(
      `SELECT id::text, staff_name, reason, scope, duration_min, status, break_glass, requested_at, decided_by_name, decided_at, expires_at, ended_at, ended_by, opened_count
         FROM support_access WHERE workspace_id = $1 ORDER BY requested_at DESC LIMIT 50`,
      [wsId()]);
    return ok({ requests: rows.map((r: any) => ({ ...r, state: supportState(r) })), viewingAsSupport: !!user.support });
  } catch (e: any) {
    if (String(e?.code) === '42P01') return ok({ requests: [], viewingAsSupport: !!user.support });
    throw e;
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!canDecide(user.role) || user.support) return err('Only your own admins can decide on support access', 403);
  let body: any;
  try { body = await req.json(); } catch { return err('Invalid request', 400); }
  const id = String(body?.id || '');
  if (!UUID.test(id)) return err('Not found', 404);
  const by = user.name || 'an admin';
  if (body?.action === 'approve') {
    const rows = await queryRows(
      `UPDATE support_access SET status = 'approved', decided_by = $2, decided_by_name = $3, decided_at = now(),
              expires_at = now() + make_interval(mins => duration_min)
        WHERE id = $1 AND workspace_id = $4 AND status = 'pending' RETURNING id`,
      [id, user.sub, by, wsId()]);
    return rows.length ? ok({ ok: true }) : err('That request was already decided', 409);
  }
  if (body?.action === 'deny') {
    const rows = await queryRows(
      `UPDATE support_access SET status = 'denied', decided_by = $2, decided_by_name = $3, decided_at = now()
        WHERE id = $1 AND workspace_id = $4 AND status = 'pending' RETURNING id`,
      [id, user.sub, by, wsId()]);
    return rows.length ? ok({ ok: true }) : err('That request was already decided', 409);
  }
  if (body?.action === 'end') {
    await queryRows(
      `UPDATE support_access SET status = 'ended', ended_at = now(), ended_by = $2 WHERE id = $1 AND workspace_id = $3 AND status = 'approved'`,
      [id, by, wsId()]);
    forgetSupportSession(id);
    return ok({ ok: true });
  }
  return err('Unknown action', 400);
});
