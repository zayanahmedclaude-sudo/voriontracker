import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';
import { SUPPORT_COLUMNS } from '@/lib/platform/support';
import { forgetSupportSession, mintSupportToken, supportState, type SupportRow } from '@/lib/support-access';

export const dynamic = 'force-dynamic';

// One support access. POST { action }:
//   open    approved and not expired -> a tenant session for the staff member's browser
//   end     approved -> ended now (the session stops working within 15 s)
//   cancel  pending -> cancelled

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const staff = await requireStaff(req, 'support_sessions');
  if (!('id' in staff)) return staff;
  const { id } = await ctx.params;
  if (!UUID.test(id)) return pErr('Not found', 404);
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  const [row] = await pq<SupportRow & { workspace_name: string }>(`SELECT ${SUPPORT_COLUMNS} FROM support_access a JOIN workspaces w ON w.id = a.workspace_id WHERE a.id = $1`, [id]);
  if (!row) return pErr('Not found', 404);
  const state = supportState(row);
  const audit = (action: string) => platformAudit(req, { actor: staff, action, workspaceId: row.workspace_id, targetType: 'support_access', targetId: id });

  if (body?.action === 'open') {
    if (state !== 'approved') return pErr(state === 'pending' ? 'The customer hasn’t approved this yet' : 'This access has ended', 409);
    const [w] = await pq<{ owner_id: string | null; status: string }>(`SELECT owner_id::text, status FROM workspaces WHERE id = $1`, [row.workspace_id]);
    if (!w?.owner_id) return pErr('This tenant has no owner account to open the workspace as', 409);
    if (w.status === 'suspended' || w.status === 'closed') return pErr('Resume the tenant before opening it', 409);
    await pq(`UPDATE support_access SET opened_count = opened_count + 1 WHERE id = $1`, [id]);
    await audit(`Support session opened: ${row.workspace_name} (${row.scope === 'full' ? 'full' : 'read-only'})`);
    const token = mintSupportToken(row, { id: w.owner_id });
    return pOk({
      token,
      user: { id: w.owner_id, name: `HourKeepr support · ${staff.name}`, email: staff.email, role: 'superadmin', teamId: null },
      expiresAt: row.expires_at,
    });
  }
  if (body?.action === 'end') {
    if (state !== 'approved') return pOk({ ok: true });
    await pq(`UPDATE support_access SET status = 'ended', ended_at = now(), ended_by = $2 WHERE id = $1 AND status = 'approved'`, [id, staff.name]);
    forgetSupportSession(id);
    await audit(`Support access ended: ${row.workspace_name}`);
    return pOk({ ok: true });
  }
  if (body?.action === 'cancel') {
    await pq(`UPDATE support_access SET status = 'cancelled', ended_at = now(), ended_by = $2 WHERE id = $1 AND status = 'pending'`, [id, staff.name]);
    await audit(`Access request cancelled: ${row.workspace_name}`);
    return pOk({ ok: true });
  }
  return pErr('Unknown action');
}
