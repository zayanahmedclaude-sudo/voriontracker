import { NextRequest } from 'next/server';
import { requireRole, err, ok } from '@/lib/api';
import { sql, wsId } from '@/lib/db';
import { isHrRestrictedRole, isInactiveAccountStatus, normalizeRole } from '@/lib/roles';
import { invalidatesCache } from '@/lib/cache';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

async function postHandler(req: NextRequest) {
  const authUser = await requireRole(req, 'superadmin', 'admin', 'hr');
  if ('status' in authUser) return authUser;

  const { id, disable } = await req.json();
  if (!id) return err('id is required', 400);
  if (authUser.sub === id) return err('You cannot change your own account status.', 403);
  const actorRole = normalizeRole(authUser.role);
  const [targetUser] = await sql`SELECT role, account_status FROM public.profiles WHERE id = ${id} AND workspace_id = ${wsId()} LIMIT 1`;
  if (!targetUser) return err('User not found', 404);
  if (actorRole === 'admin' && normalizeRole(targetUser.role) === 'superadmin') {
    return err('Admins cannot modify a super admin account.', 403);
  }
  if (!disable && actorRole !== 'superadmin' && isInactiveAccountStatus(targetUser?.account_status)) {
    return err('Only super admin can reactivate left or terminated accounts.', 403);
  }
  if (normalizeRole(authUser.role) === 'hr') {
    if (isHrRestrictedRole(normalizeRole(targetUser?.role))) {
      return err('HR cannot modify super admin, admin, or executive accounts.', 403);
    }
  }

  try {
    const nextStatus = Boolean(disable) ? 'terminated' : 'active';
    await sql`
      UPDATE public.profiles
      SET account_status = ${nextStatus}, updated_at = NOW()
      WHERE id = ${id} AND workspace_id = ${wsId()}
    `;
    return ok({ ok: true, disabled: Boolean(disable) });
  } catch (e: any) {
    console.error('[toggle-status] error', e);
    return err(e?.message || 'Failed to toggle status', 500);
  }
}

// Users and departments feed the cached user lists; clear them after writes.
export const POST = tenantRoute(invalidatesCache(['users'], postHandler));
