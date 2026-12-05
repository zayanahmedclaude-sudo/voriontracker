import { NextRequest, NextResponse } from 'next/server';
import { verifyStepToken } from '@/lib/auth';
import { WEB_LOGIN_BLOCKED, getSettings, isWebLoginBlocked } from '@/lib/settings';
import { appOrigin, callbackUrl, domainAllowed, exchangeCode, verifyIdToken } from '@/lib/sso';
import { loadLoginProfile, sessionBody } from '@/lib/login';
import { canAccessWebApp, isInactiveAccountStatus, normalizeRole } from '@/lib/roles';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// The identity provider sends the browser here. On success the session token
// goes to /login/sso in the URL fragment (never sent to a server or logged).
export const GET = tenantRoute(async function GET(req: NextRequest) {
  const origin = appOrigin(req);
  const fail = (msg: string) => {
    const res = NextResponse.redirect(new URL(`/login?sso_error=${encodeURIComponent(msg)}`, origin));
    res.cookies.delete({ name: 'hourkeepr_sso', path: '/api/auth/sso' });
    return res;
  };

  const params = req.nextUrl.searchParams;
  if (params.get('error')) return fail(params.get('error_description') || 'Sign-in was cancelled.');
  const saved = verifyStepToken<{ state: string; nonce: string; verifier: string }>(req.cookies.get('hourkeepr_sso')?.value || '', 'sso_state');
  if (!saved || !params.get('code') || params.get('state') !== saved.state) return fail('Sign-in expired. Please try again.');

  try {
    const settings = await getSettings();
    if (!settings.sso.issuer || !settings.sso.clientId) return fail('Single sign-on isn’t set up for this workspace.');
    const { idToken, doc } = await exchangeCode(settings.sso, params.get('code')!, saved.verifier, callbackUrl(req));
    const { email } = await verifyIdToken(settings.sso, doc, idToken, saved.nonce);
    if (!domainAllowed(settings.sso, email)) return fail(`${email} isn’t in an allowed domain for this workspace.`);

    const profile = await loadLoginProfile({ email });
    if (!profile) return fail(`There’s no HourKeepr account for ${email}. Ask your admin to invite you.`);
    if (isInactiveAccountStatus(profile.account_status)) return fail('This account is inactive. Please contact a super admin.');
    if (!canAccessWebApp(normalizeRole(profile.role))) return fail('Your role signs in through the desktop app, not the web.');
    if (isWebLoginBlocked(settings, String(profile.id), normalizeRole(profile.role))) return fail(WEB_LOGIN_BLOCKED);

    // The identity provider handles its own second factor, so no HourKeepr code is asked here.
    const { token } = sessionBody(profile);
    const res = NextResponse.redirect(new URL(`/login/sso#token=${encodeURIComponent(token)}`, origin));
    res.cookies.delete({ name: 'hourkeepr_sso', path: '/api/auth/sso' });
    console.log('[auth:sso] Signed in', { email, role: profile.role });
    return res;
  } catch (e: any) {
    console.error('[auth:sso] callback error:', e?.message || e);
    return fail(e?.message || 'Single sign-on failed.');
  }
});
