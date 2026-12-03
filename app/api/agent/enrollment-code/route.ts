// The workspace's agent enrollment code (Deploy agent page, Phase 7.4 / D12).
//
// GET   → { migrated, hasCode, hint, required, rotatedAt, rotatedBy, canManage }
//         Needs Deploy agent → View. Never returns the code itself.
// POST  → generates or rotates the code; returns { code, hint, rotatedAt } once.
// PATCH { required: boolean } → refuse enrollment requests without a code.
//
// Writes need the same rights as approving a device in Devices (admin or
// superadmin, with Devices → Change). Devices already enrolled are unaffected
// by a rotation: their device token is separate from the enrollment code.

import { NextRequest } from 'next/server';
import { err, ok, requireAuth, requireRole } from '@/lib/api';
import { getAccess } from '@/lib/access';
import { tokenWorkspace, type TokenPayload } from '@/lib/auth';
import { ENROLLMENT_CODES_MIGRATION_NEEDED, getEnrollmentState, rotateEnrollmentCode, setCodeRequired } from '@/lib/enrollment-codes';
import { tenantRoute } from '@/lib/tenant-context';

const ADMIN_ROLES = ['superadmin', 'admin'];

async function can(user: TokenPayload, module: 'deploy' | 'devices', op: 'r' | 'u') {
  if (user.role === 'superadmin') return true;
  const access = await getAccess(user.sub, user.role);
  return (access.permissions[module] || '').includes(op);
}

async function requireManager(req: NextRequest) {
  const user = await requireRole(req, ...ADMIN_ROLES);
  if ('status' in user) return user;
  if (!(await can(user, 'devices', 'u'))) return err('Forbidden', 403);
  return user;
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await can(user, 'deploy', 'r'))) return err('Forbidden', 403);
  const state = await getEnrollmentState(tokenWorkspace(user));
  const canManage = ADMIN_ROLES.includes(user.role) && (await can(user, 'devices', 'u'));
  return ok({ ...state, canManage });
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireManager(req);
  if ('status' in user) return user;
  try {
    const r = await rotateEnrollmentCode(tokenWorkspace(user), user.sub);
    return ok(r, 201);
  } catch (e: any) {
    if (e?.message === ENROLLMENT_CODES_MIGRATION_NEEDED) return err(e.message, 409);
    console.error('[enrollment-code] rotate failed', e);
    return err('Couldn’t generate an enrollment code', 500);
  }
});

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireManager(req);
  if ('status' in user) return user;
  const body = await req.json().catch(() => null);
  if (typeof body?.required !== 'boolean') return err('Send { required: true | false }', 400);
  const r = await setCodeRequired(tokenWorkspace(user), body.required);
  if (!r.ok) return err(r.error, 409);
  return ok(await getEnrollmentState(tokenWorkspace(user)));
});
