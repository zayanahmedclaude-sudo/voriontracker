import { NextRequest } from 'next/server';
import { pq, isMissingPlatformSchema, PLATFORM_MIGRATION_NEEDED } from '@/lib/platform/db';
import {
  clearFailures, limited, noteFailure, pErr, pOk, platformAudit, startStaffSession, verifyStepToken,
} from '@/lib/platform/auth';
import { decryptSecret, encryptSecret, hashRecoveryCode, newRecoveryCodes, newTotpSecret, otpauthUri, verifyTotp } from '@/lib/totp';

export const dynamic = 'force-dynamic';

// Staff sign-in, step 2. Needs the mfaToken from POST /api/platform/auth.
//   {action:'setup'}            → new authenticator secret (first sign-in only)
//   {action:'enable', code}     → confirms it, returns recovery codes, signs in
//   {action:'verify', code | recoveryCode} → signs in

export async function POST(req: NextRequest) {
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  const staffId = verifyStepToken(body?.mfaToken);
  if (!staffId) return pErr('Your sign-in expired. Enter your password again.', 401);
  const action = String(body?.action || '');
  const k = `mfa:${staffId}`;
  try {
    const [s] = await pq<any>(
      `SELECT id, email, full_name, status, totp_secret, totp_enabled, totp_recovery_codes, totp_last_step FROM platform_staff WHERE id = $1`,
      [staffId]);
    if (!s || s.status !== 'active') return pErr('This staff account is disabled.', 403);
    const actor = { id: s.id, name: s.full_name };

    if (action === 'setup') {
      if (s.totp_enabled) return pErr('Two-step sign-in is already set up for this account.', 409);
      const secret = newTotpSecret();
      await pq(`UPDATE platform_staff SET totp_secret = $2, updated_at = now() WHERE id = $1`, [staffId, encryptSecret(secret)]);
      return pOk({ secret, uri: otpauthUri(secret, s.email, 'HourKeepr Platform') });
    }

    if (limited(k)) return pErr('Too many wrong codes. Wait 15 minutes and try again.', 429);

    if (action === 'enable') {
      if (s.totp_enabled) return pErr('Two-step sign-in is already set up for this account.', 409);
      if (!s.totp_secret) return pErr('Start setup first.');
      const step = verifyTotp(decryptSecret(s.totp_secret), body.code);
      if (step == null) { noteFailure(k); return pErr('That code didn’t match. Check the time on your phone and try the newest code.'); }
      const { codes, hashes } = newRecoveryCodes();
      await pq(`UPDATE platform_staff SET totp_enabled = true, totp_recovery_codes = $2, totp_last_step = $3, updated_at = now() WHERE id = $1`,
        [staffId, hashes, step]);
      clearFailures(k);
      await platformAudit(req, { actor, action: 'Staff two-step sign-in set up' });
      await platformAudit(req, { actor, action: 'Staff signed in' });
      return startStaffSession(req, staffId, { ok: true, recoveryCodes: codes });
    }

    if (action === 'verify') {
      if (!s.totp_enabled || !s.totp_secret) return pErr('Two-step sign-in isn’t set up for this account.');
      let how = 'app code';
      if (body.recoveryCode) {
        const hash = hashRecoveryCode(body.recoveryCode);
        const list: string[] = Array.isArray(s.totp_recovery_codes) ? s.totp_recovery_codes : [];
        if (!list.includes(hash)) { noteFailure(k); return pErr('That recovery code isn’t valid or was already used.'); }
        await pq(`UPDATE platform_staff SET totp_recovery_codes = array_remove(totp_recovery_codes, $2) WHERE id = $1`, [staffId, hash]);
        how = 'recovery code';
      } else {
        const step = verifyTotp(decryptSecret(s.totp_secret), body.code, s.totp_last_step == null ? null : Number(s.totp_last_step));
        if (step == null) { noteFailure(k); return pErr('That code didn’t match. Try the newest code in your app.'); }
        await pq(`UPDATE platform_staff SET totp_last_step = $2 WHERE id = $1`, [staffId, step]);
      }
      clearFailures(k);
      await platformAudit(req, { actor, action: 'Staff signed in', details: { with: how } });
      return startStaffSession(req, staffId, { ok: true });
    }

    return pErr('Unknown action');
  } catch (e) {
    if (isMissingPlatformSchema(e)) return pErr(PLATFORM_MIGRATION_NEEDED, 503);
    console.error('POST /api/platform/auth/mfa:', (e as Error)?.message || e);
    return pErr('Couldn’t complete two-step sign-in', 500);
  }
}
