import { NextRequest } from 'next/server';
import { corsHeaders, err, ok, options, requireAuth } from '@/lib/api';
import { verifyStepToken } from '@/lib/auth';
import { queryRows, wsId } from '@/lib/db';
import { bindWorkspace } from '@/lib/tenant-context';
import { isMissingSchema } from '@/lib/access';
import { getMfaState, loadLoginProfile, sessionBody } from '@/lib/login';
import { isInactiveAccountStatus } from '@/lib/roles';
import { MIGRATION_NEEDED, WEB_LOGIN_BLOCKED, getSettings, isWebLoginBlocked } from '@/lib/settings';
import { normalizeRole } from '@/lib/roles';
import { decryptSecret, encryptSecret, hashRecoveryCode, newRecoveryCodes, newTotpSecret, otpauthUri, verifyTotp } from '@/lib/totp';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Two-step sign-in.
//   GET                          → status for the signed-in person
//   POST {action:'setup'}        → new secret (QR) for the signed-in person or an mfaToken holder
//   POST {action:'enable', code} → confirm the secret; returns recovery codes (+ a session for mfaToken)
//   POST {action:'verify', code | recoveryCode, mfaToken} → finish sign-in
//   DELETE {code}                → turn it off (not allowed while it's required)

const attempts = new Map<string, { n: number; at: number }>();
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 10 * 60 * 1000;

function tooMany(userId: string) {
  const a = attempts.get(userId);
  return !!a && Date.now() - a.at < WINDOW_MS && a.n >= MAX_ATTEMPTS;
}
function fail(userId: string) {
  const a = attempts.get(userId);
  const fresh = !a || Date.now() - a.at > WINDOW_MS;
  attempts.set(userId, { n: fresh ? 1 : a!.n + 1, at: fresh ? Date.now() : a!.at });
}

export const OPTIONS = tenantRoute(function OPTIONS(req: NextRequest) { return options(req); });

async function who(req: NextRequest, body: any): Promise<{ userId: string; viaStep: boolean } | Response> {
  if (body?.mfaToken) {
    const step = verifyStepToken<{ sub: string }>(body.mfaToken, 'mfa');
    if (!step?.sub) return err('Your sign-in expired. Enter your password again.', 401, corsHeaders(req));
    // The half-signed-in person has no session token yet: bind the request to their company.
    // tenant-sql: global (find the workspace of the person the step token names)
    const [owner] = await queryRows(`SELECT workspace_id::text AS ws FROM public.profiles WHERE id = $1`, [step.sub]);
    if (!owner?.ws) return err('Your sign-in expired. Enter your password again.', 401, corsHeaders(req));
    bindWorkspace(owner.ws);
    return { userId: step.sub, viaStep: true };
  }
  const user = await requireAuth(req);
  if ('status' in user) return user;
  return { userId: user.sub, viaStep: false };
}

async function loadMfa(userId: string) {
  const rows = await queryRows(`SELECT email, role, totp_secret, totp_enabled, totp_recovery_codes, totp_last_step FROM public.profiles WHERE id = $1 AND workspace_id = $2`, [userId, wsId()]);
  return rows[0] || null;
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  try {
    const state = await getMfaState(user.sub, user.role);
    let recoveryLeft = 0;
    if (state.migrated && state.enabled) {
      const row = await loadMfa(user.sub);
      recoveryLeft = Array.isArray(row?.totp_recovery_codes) ? row.totp_recovery_codes.length : 0;
    }
    return ok({ ...state, recoveryLeft });
  } catch (e: any) {
    return err(e?.message || 'Couldn’t read two-step status', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  let body: any;
  try { body = await req.json(); } catch { return err('Invalid JSON payload', 400, corsHeaders(req)); }
  const id = await who(req, body);
  if (id instanceof Response) return id;
  const { userId, viaStep } = id;
  const action = String(body?.action || '');

  try {
    const row = await loadMfa(userId);
    if (!row) return err('Account not found', 404, corsHeaders(req));

    if (action === 'setup') {
      if (row.totp_enabled) return err('Two-step sign-in is already on. Turn it off first to switch apps.', 409, corsHeaders(req));
      const secret = newTotpSecret();
      await queryRows(`UPDATE public.profiles SET totp_secret = $2, totp_enabled = false WHERE id = $1 AND workspace_id = $3`, [userId, encryptSecret(secret), wsId()]);
      return ok({ secret, uri: otpauthUri(secret, row.email) }, 200, corsHeaders(req));
    }

    if (tooMany(userId)) return err('Too many wrong codes. Wait 10 minutes and try again.', 429, corsHeaders(req));

    if (action === 'enable') {
      if (row.totp_enabled) return err('Two-step sign-in is already on.', 409, corsHeaders(req));
      if (!row.totp_secret) return err('Start setup first.', 400, corsHeaders(req));
      const step = verifyTotp(decryptSecret(row.totp_secret), body.code);
      if (step == null) { fail(userId); return err('That code didn’t match. Check the time on your phone and try the newest code.', 400, corsHeaders(req)); }
      const { codes, hashes } = newRecoveryCodes();
      await queryRows(
        `UPDATE public.profiles SET totp_enabled = true, totp_enabled_at = now(), totp_recovery_codes = $2, totp_last_step = $3 WHERE id = $1 AND workspace_id = $4`,
        [userId, hashes, step, wsId()],
      );
      attempts.delete(userId);
      const session = viaStep ? await finish(req, userId) : null;
      if (session instanceof Response) return session;
      return ok({ enabled: true, recoveryCodes: codes, ...(session || {}) }, 200, corsHeaders(req));
    }

    if (action === 'verify') {
      if (!viaStep) return err('Nothing to verify', 400, corsHeaders(req));
      if (!row.totp_enabled || !row.totp_secret) return err('Two-step sign-in isn’t set up for this account.', 400, corsHeaders(req));
      if (body.recoveryCode) {
        const hash = hashRecoveryCode(body.recoveryCode);
        const codes: string[] = Array.isArray(row.totp_recovery_codes) ? row.totp_recovery_codes : [];
        if (!codes.includes(hash)) { fail(userId); return err('That recovery code isn’t valid or was already used.', 400, corsHeaders(req)); }
        await queryRows(`UPDATE public.profiles SET totp_recovery_codes = array_remove(totp_recovery_codes, $2) WHERE id = $1 AND workspace_id = $3`, [userId, hash, wsId()]);
      } else {
        const step = verifyTotp(decryptSecret(row.totp_secret), body.code, row.totp_last_step == null ? null : Number(row.totp_last_step));
        if (step == null) { fail(userId); return err('That code didn’t match. Try the newest code in your app.', 400, corsHeaders(req)); }
        await queryRows(`UPDATE public.profiles SET totp_last_step = $2 WHERE id = $1 AND workspace_id = $3`, [userId, step, wsId()]);
      }
      attempts.delete(userId);
      const session = await finish(req, userId);
      if (session instanceof Response) return session;
      return ok(session, 200, corsHeaders(req));
    }

    return err('Unknown action', 400, corsHeaders(req));
  } catch (e: any) {
    if (isMissingSchema(e)) return err(MIGRATION_NEEDED, 503, corsHeaders(req));
    console.error('POST /api/auth/mfa error:', e?.message || e);
    return err('Couldn’t complete two-step sign-in', 500, corsHeaders(req));
  }
});

async function finish(req: NextRequest, userId: string) {
  const profile = await loadLoginProfile({ id: userId });
  if (!profile) return err('Account not found', 404, corsHeaders(req));
  if (isInactiveAccountStatus(profile.account_status)) return err('This account is inactive. Please contact a super admin.', 403, corsHeaders(req));
  if (isWebLoginBlocked(await getSettings(), profile.id, normalizeRole(profile.role))) return err(WEB_LOGIN_BLOCKED, 403, corsHeaders(req));
  return sessionBody(profile);
}

export const DELETE = tenantRoute(async function DELETE(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  let body: any = {};
  try { body = await req.json(); } catch { /* code is required below */ }
  try {
    const state = await getMfaState(user.sub, user.role);
    if (state.required) return err('Your workspace requires two-step sign-in for your role, so it can’t be turned off.', 403);
    const row = await loadMfa(user.sub);
    if (!row?.totp_enabled) return ok({ enabled: false });
    if (tooMany(user.sub)) return err('Too many wrong codes. Wait 10 minutes and try again.', 429);
    if (verifyTotp(decryptSecret(row.totp_secret), body?.code) == null) { fail(user.sub); return err('Enter a current code from your app to turn this off.', 400); }
    await queryRows(
      `UPDATE public.profiles SET totp_enabled = false, totp_secret = NULL, totp_recovery_codes = NULL, totp_enabled_at = NULL, totp_last_step = NULL WHERE id = $1 AND workspace_id = $2`,
      [user.sub, wsId()],
    );
    return ok({ enabled: false });
  } catch (e: any) {
    if (isMissingSchema(e)) return err(MIGRATION_NEEDED, 503);
    return err(e?.message || 'Couldn’t turn off two-step sign-in', 500);
  }
});
