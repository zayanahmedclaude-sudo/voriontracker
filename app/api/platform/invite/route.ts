import { NextRequest } from 'next/server';
import { hashPassword } from '@/lib/password';
import { pq, isMissingPlatformSchema, PLATFORM_MIGRATION_NEEDED } from '@/lib/platform/db';
import { clientIp, hashToken, limited, noteFailure, pErr, pOk, platformAudit } from '@/lib/platform/auth';

export const dynamic = 'force-dynamic';

// Accepting a staff invite: GET ?token= shows who it's for; POST { token, password }
// sets the password. Two-step setup happens on the first sign-in.

async function find(token: string) {
  if (!token || token.length > 200) return null;
  const [s] = await pq<any>(
    `SELECT s.id, s.email, s.full_name, r.name AS role_name
       FROM platform_staff s JOIN platform_staff_roles r ON r.key = s.role_key
      WHERE s.invite_token_hash = $1 AND s.status = 'invited' AND s.invite_expires_at > now()`,
    [hashToken(token)]);
  return s || null;
}

const GONE = 'This invite link has expired or was already used. Ask a Platform owner for a new one.';

export async function GET(req: NextRequest) {
  try {
    const s = await find(String(req.nextUrl.searchParams.get('token') || ''));
    if (!s) return pErr(GONE, 404);
    return pOk({ email: s.email, name: s.full_name, role: s.role_name });
  } catch (e) {
    if (isMissingPlatformSchema(e)) return pErr(PLATFORM_MIGRATION_NEEDED, 503);
    throw e;
  }
}

export async function POST(req: NextRequest) {
  const k = `invite:${clientIp(req) || '?'}`;
  if (limited(k, 10)) return pErr('Too many attempts. Wait 15 minutes and try again.', 429);
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  const password = String(body?.password || '');
  if (password.length < 12) return pErr('Choose a password with at least 12 characters');
  if (password.length > 200) return pErr('That password is too long');
  const s = await find(String(body?.token || ''));
  if (!s) { noteFailure(k); return pErr(GONE, 404); }
  await pq(
    `UPDATE platform_staff SET password_hash = $2, status = 'active', invite_token_hash = NULL, invite_expires_at = NULL,
            totp_enabled = false, totp_secret = NULL, totp_recovery_codes = NULL, totp_last_step = NULL, updated_at = now()
      WHERE id = $1`,
    [s.id, await hashPassword(password)]);
  await platformAudit(req, { actor: { id: s.id, name: s.full_name }, action: `Staff invite accepted (${s.role_name})` });
  return pOk({ ok: true, email: s.email });
}
