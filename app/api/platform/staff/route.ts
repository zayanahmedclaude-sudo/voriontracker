import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { STAFF_PERMISSIONS, pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';
import { issueInvite } from '@/lib/platform/staff';

export const dynamic = 'force-dynamic';

// Staff & access (prototype pStaff). GET lists staff and roles; POST invites.

export async function GET(req: NextRequest) {
  const staff = await requireStaff(req, 'manage_staff');
  if (!('id' in staff)) return staff;
  const [people, roles] = await Promise.all([
    pq(`SELECT s.id, s.email, s.full_name AS name, s.role_key, s.status, s.totp_enabled, s.last_sign_in_at, s.created_at,
               (s.invite_expires_at IS NOT NULL AND s.invite_expires_at < now()) AS invite_expired,
               (SELECT count(*)::int FROM platform_staff_sessions x
                 WHERE x.staff_id = s.id AND x.revoked_at IS NULL AND x.expires_at > now()) AS open_sessions
          FROM platform_staff s ORDER BY (s.role_key = 'owner') DESC, s.created_at`),
    pq(`SELECT key, name, permissions, is_locked FROM platform_staff_roles ORDER BY array_position(ARRAY['owner','engineering','support','billing'], key) NULLS LAST, name`),
  ]);
  return pOk({ me: staff.id, staff: people, roles, permissions: STAFF_PERMISSIONS.map(([key, label]) => ({ key, label })) });
}

export async function POST(req: NextRequest) {
  const staff = await requireStaff(req, 'manage_staff');
  if (!('id' in staff)) return staff;
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  const name = String(body?.name || '').trim().slice(0, 120);
  const email = String(body?.email || '').trim().toLowerCase();
  const role = String(body?.role || '');
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return pErr('Add a name and a valid email');
  const [r] = await pq<{ key: string; name: string }>(`SELECT key, name FROM platform_staff_roles WHERE key = $1`, [role]);
  if (!r) return pErr('Pick a role');
  if (r.key === 'owner' && staff.roleKey !== 'owner') return pErr('Only a Platform owner can invite another owner', 403);
  const [exists] = await pq(`SELECT 1 FROM platform_staff WHERE lower(email) = $1`, [email]);
  if (exists) return pErr('That email is already on the platform team', 409);
  const [row] = await pq<{ id: string }>(
    `INSERT INTO platform_staff (email, full_name, role_key, status, invited_by) VALUES ($1, $2, $3, 'invited', $4) RETURNING id`,
    [email, name, r.key, staff.id]);
  const invite = await issueInvite(req, row.id);
  await platformAudit(req, { actor: staff, action: `Staff invited: ${name} (${r.name})`, targetType: 'staff', targetId: row.id, details: { email } });
  return pOk({ id: row.id, ...invite }, 201);
}
