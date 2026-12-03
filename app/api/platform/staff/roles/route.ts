import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { STAFF_PERMISSIONS, pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';

export const dynamic = 'force-dynamic';

// What each staff role can do (the matrix on Staff & access).
// PATCH { key, permissions: string[] }. The Platform owner role is locked.

const ALL = STAFF_PERMISSIONS.map(([k]) => k) as string[];
const LABEL = Object.fromEntries(STAFF_PERMISSIONS) as Record<string, string>;

export async function PATCH(req: NextRequest) {
  const staff = await requireStaff(req, 'manage_staff');
  if (!('id' in staff)) return staff;
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  const key = String(body?.key || '');
  const next = Array.isArray(body?.permissions) ? [...new Set(body.permissions.map(String))] as string[] : null;
  if (!next || next.some((p) => !ALL.includes(p))) return pErr('Unknown permission');
  const [r] = await pq<{ name: string; permissions: string[]; is_locked: boolean }>(
    `SELECT name, permissions, is_locked FROM platform_staff_roles WHERE key = $1`, [key]);
  if (!r) return pErr('Role not found', 404);
  if (r.is_locked) return pErr('The Platform owner role always has every permission');
  if (key === staff.roleKey && r.permissions.includes('manage_staff') && !next.includes('manage_staff')) {
    return pErr('You can’t remove Manage staff from your own role');
  }
  await pq(`UPDATE platform_staff_roles SET permissions = $2, updated_at = now() WHERE key = $1`, [key, next]);
  const added = next.filter((p) => !r.permissions.includes(p)).map((p) => LABEL[p]);
  const removed = r.permissions.filter((p) => !next.includes(p)).map((p) => LABEL[p]);
  const parts = [added.length ? `granted ${added.join(', ')}` : '', removed.length ? `removed ${removed.join(', ')}` : ''].filter(Boolean);
  if (parts.length) await platformAudit(req, { actor: staff, action: `Staff permission ${parts.join('; ')}: ${r.name}`, targetType: 'staff_role', targetId: key });
  return pOk({ ok: true });
}
