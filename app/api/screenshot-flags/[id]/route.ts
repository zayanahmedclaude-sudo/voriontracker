import { NextRequest } from 'next/server';
import { sql, wsId } from '@/lib/db';
import { requireAuth, err, ok } from '@/lib/api';
import { ensureRoleFeatureSchema } from '@/lib/schema';
import { canViewFlags, normalizeRole } from '@/lib/roles';
import { tenantRoute } from '@/lib/tenant-context';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = new Set(['open', 'resolved', 'dismissed', 'escalated']);

// Review queue: change a flag's status (resolve, dismiss, escalate, reopen).
export const PATCH = tenantRoute(async function PATCH(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!canViewFlags(normalizeRole(user.role))) return err('Forbidden', 403);

  const { id } = await context.params;
  if (!UUID.test(id)) return err('Invalid flag id', 400);
  const body = await req.json().catch(() => null);
  const status = String(body?.status || '');
  if (!STATUSES.has(status)) return err('Invalid status', 400);
  const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 2000) : null;

  try {
    await ensureRoleFeatureSchema();
    const reopened = status === 'open';
    const rows = await sql`
      UPDATE screenshot_flags
      SET status = ${status},
          resolved_by = ${reopened ? null : user.sub},
          resolved_at = ${reopened ? null : new Date().toISOString()},
          resolution_note = ${reopened ? null : note},
          updated_at = NOW()
      WHERE id = ${id} AND workspace_id = ${wsId()}
      RETURNING id, status, resolved_at, resolution_note
    `;
    if (!rows.length) return err('Flag not found', 404);
    return ok(rows[0]);
  } catch (e: any) {
    console.error('PATCH /api/screenshot-flags/[id] error:', e?.message || e);
    return err('Internal server error', 500);
  }
});
