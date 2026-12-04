import { NextRequest } from 'next/server';
import { verifyPassword } from '@/lib/password';
import { pq, isMissingPlatformSchema, PLATFORM_MIGRATION_NEEDED } from '@/lib/platform/db';
import {
  PLATFORM_COOKIE, clearFailures, clearStaffCookie, clientIp, limited, noteFailure, pErr, pOk,
  platformAudit, requireStaff, signStepToken,
} from '@/lib/platform/auth';

export const dynamic = 'force-dynamic';

// Staff sign-in, step 1 (email + password). Always continues to a two-step
// code: { mfa: 'verify' | 'setup', mfaToken }. DELETE signs out.

const NO_MATCH = 'That email and password don’t match a HourKeepr staff account.';

export async function POST(req: NextRequest) {
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  const email = String(body?.email || '').trim().toLowerCase();
  const password = String(body?.password || '');
  if (!/@/.test(email) || !password) return pErr('Enter your staff email and password.');
  const k = `${clientIp(req) || '?'}:${email}`;
  if (limited(k)) return pErr('Too many attempts. Wait 15 minutes and try again.', 429);
  try {
    const [s] = await pq<any>(
      `SELECT id, full_name, status, password_hash, totp_enabled FROM platform_staff WHERE lower(email) = $1`, [email]);
    const good = !!s?.password_hash && (await verifyPassword(password, s.password_hash));
    if (!s || !good) {
      noteFailure(k);
      if (s) await platformAudit(req, { actor: { id: s.id, name: s.full_name }, action: 'Staff sign-in failed: wrong password' });
      return pErr(NO_MATCH, 401);
    }
    if (s.status !== 'active') return pErr('This staff account is disabled.', 403);
    clearFailures(k);
    return pOk({ mfa: s.totp_enabled ? 'verify' : 'setup', mfaToken: signStepToken(s.id) });
  } catch (e) {
    if (isMissingPlatformSchema(e)) return pErr(PLATFORM_MIGRATION_NEEDED, 503);
    console.error('POST /api/platform/auth:', (e as Error)?.message || e);
    return pErr('Couldn’t sign in', 500);
  }
}

export async function DELETE(req: NextRequest) {
  const staff = await requireStaff(req);
  if (!('id' in staff)) {
    const res = pOk({ ok: true });
    return req.cookies.get(PLATFORM_COOKIE) ? clearStaffCookie(res) : res;
  }
  await pq(`UPDATE platform_staff_sessions SET revoked_at = now() WHERE id = $1`, [staff.sessionId]);
  await platformAudit(req, { actor: staff, action: 'Staff signed out' });
  return clearStaffCookie(pOk({ ok: true }));
}
