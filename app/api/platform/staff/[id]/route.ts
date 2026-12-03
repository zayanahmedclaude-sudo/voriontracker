import { NextRequest } from 'next/server';
import { pq, ptx } from '@/lib/platform/db';
import { pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';
import { activeOwnerCount, issueInvite } from '@/lib/platform/staff';

export const dynamic = 'force-dynamic';

// One staff member. PATCH { role } changes their role;
// PATCH { action: 'disable' | 'enable' | 'reinvite' | 'signout' } does the rest.
// Disabling and signing out end every session at once (token_version++).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const staff = await requireStaff(req, 'manage_staff');
  if (!('id' in staff)) return staff;
  const { id } = await ctx.params;
  if (!UUID.test(id)) return pErr('Staff member not found', 404);
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  const [t] = await pq<any>(
    `SELECT s.id, s.full_name, s.role_key, s.status, s.password_hash IS NOT NULL AS has_password, r.name AS role_name
       FROM platform_staff s JOIN platform_staff_roles r ON r.key = s.role_key WHERE s.id = $1`, [id]);
  if (!t) return pErr('Staff member not found', 404);
  const self = t.id === staff.id;
  const touchesOwner = t.role_key === 'owner';
  if (touchesOwner && staff.roleKey !== 'owner') return pErr('Only a Platform owner can change another owner', 403);
  const lastOwner = touchesOwner && t.status === 'active' && (await activeOwnerCount()) <= 1;
  const endSessions = () => ptx(async (c) => {
    await c.query(`UPDATE platform_staff SET token_version = token_version + 1, updated_at = now() WHERE id = $1`, [id]);
    await c.query(`UPDATE platform_staff_sessions SET revoked_at = now() WHERE staff_id = $1 AND revoked_at IS NULL`, [id]);
  });

  if (body?.role !== undefined) {
    if (self) return pErr('You can’t change your own role');
    const [r] = await pq<{ key: string; name: string }>(`SELECT key, name FROM platform_staff_roles WHERE key = $1`, [String(body.role)]);
    if (!r) return pErr('Pick a role');
    if (r.key === t.role_key) return pOk({ ok: true });
    if (r.key === 'owner' && staff.roleKey !== 'owner') return pErr('Only a Platform owner can make someone an owner', 403);
    if (lastOwner) return pErr('There must always be at least one active Platform owner');
    await pq(`UPDATE platform_staff SET role_key = $2, token_version = token_version + 1, updated_at = now() WHERE id = $1`, [id, r.key]);
    await platformAudit(req, { actor: staff, action: `Staff role changed: ${t.full_name} ${t.role_name} to ${r.name}`, targetType: 'staff', targetId: id });
    return pOk({ ok: true });
  }

  const action = String(body?.action || '');
  if (action === 'disable') {
    if (self) return pErr('You can’t remove yourself');
    if (lastOwner) return pErr('There must always be at least one active Platform owner');
    await pq(`UPDATE platform_staff SET status = 'disabled', invite_token_hash = NULL, invite_expires_at = NULL, updated_at = now() WHERE id = $1`, [id]);
    await endSessions();
    await platformAudit(req, { actor: staff, action: `Staff removed: ${t.full_name}`, targetType: 'staff', targetId: id });
    return pOk({ ok: true });
  }
  if (action === 'enable') {
    if (t.status !== 'disabled') return pOk({ ok: true });
    await pq(`UPDATE platform_staff SET status = $2, updated_at = now() WHERE id = $1`, [id, t.has_password ? 'active' : 'invited']);
    await platformAudit(req, { actor: staff, action: `Staff access restored: ${t.full_name}`, targetType: 'staff', targetId: id });
    if (!t.has_password) return pOk({ ok: true, ...(await issueInvite(req, id)) });
    return pOk({ ok: true });
  }
  if (action === 'reinvite') {
    if (t.status !== 'invited') return pErr('They’ve already accepted their invite');
    const invite = await issueInvite(req, id);
    await platformAudit(req, { actor: staff, action: `Staff invite resent: ${t.full_name}`, targetType: 'staff', targetId: id });
    return pOk({ ok: true, ...invite });
  }
  if (action === 'signout') {
    await endSessions();
    await platformAudit(req, { actor: staff, action: `Staff signed out everywhere: ${t.full_name}`, targetType: 'staff', targetId: id });
    return pOk({ ok: true, self });
  }
  return pErr('Unknown action');
}
