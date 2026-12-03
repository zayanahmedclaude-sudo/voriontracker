import { NextRequest } from 'next/server';
import { requireRole, err, ok } from '@/lib/api';
import { resendVerification, UserServiceError } from '@/lib/user';
import { sql, wsId } from '@/lib/db';
import { isHrRestrictedRole, normalizeRole } from '@/lib/roles';
import { invalidatesCache } from '@/lib/cache';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

async function postHandler(req: NextRequest) {
  const authUser = await requireRole(req, 'superadmin', 'admin', 'hr');
  if ('status' in authUser) return authUser;

  const { email } = await req.json();
  if (!email) return err('email is required', 400);
  const actorRole = normalizeRole(authUser.role);
  const [targetUser] = await sql`SELECT role FROM public.profiles WHERE LOWER(email) = ${String(email).trim().toLowerCase()} AND workspace_id = ${wsId()} LIMIT 1`;
  if (!targetUser) return err('User not found', 404);
  const targetRole = normalizeRole(targetUser.role);
  if (actorRole === 'admin' && targetRole === 'superadmin') {
    return err('Admins cannot modify a super admin account.', 403);
  }
  if (actorRole === 'hr' && isHrRestrictedRole(targetRole)) {
    return err('HR cannot modify super admin, admin, or executive accounts.', 403);
  }

  try {
    const data = await resendVerification(email);
    return ok({ ok: true, data });
  } catch (e: any) {
    console.error('[resend-verification] error', e);
    if (e instanceof UserServiceError) return err(e.message, e.status);
    return err(e?.message || 'Failed to resend verification', 500);
  }
}

// Users and departments feed the cached user lists; clear them after writes.
export const POST = tenantRoute(invalidatesCache(['users'], postHandler));
