import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { ok } from '@/lib/api';
import { signStepToken } from '@/lib/auth';
import { getSettings } from '@/lib/settings';
import { appOrigin, callbackUrl, discover, newPkce } from '@/lib/sso';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

const enabled = (s: Awaited<ReturnType<typeof getSettings>>) => !!(s.sso.issuer && s.sso.clientId);

// GET /api/auth/sso            → { enabled, label, required } for the sign-in page
// GET /api/auth/sso?start=1    → redirect to the identity provider
export const GET = tenantRoute(async function GET(req: NextRequest) {
  const settings = await getSettings().catch(() => null);
  if (!req.nextUrl.searchParams.get('start')) {
    return ok({
      enabled: !!settings && enabled(settings),
      label: settings?.sso.label || 'your company account',
      required: !!settings?.requireSso && !!settings && enabled(settings),
    });
  }
  const back = (msg: string) => NextResponse.redirect(new URL(`/login?sso_error=${encodeURIComponent(msg)}`, appOrigin(req)));
  if (!settings || !enabled(settings)) return back('Single sign-on isn’t set up for this workspace.');

  try {
    const doc = await discover(settings.sso.issuer!);
    const state = crypto.randomBytes(16).toString('base64url');
    const nonce = crypto.randomBytes(16).toString('base64url');
    const { verifier, challenge } = newPkce();
    const url = new URL(doc.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: settings.sso.clientId!,
      redirect_uri: callbackUrl(req),
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...(req.nextUrl.searchParams.get('email') ? { login_hint: String(req.nextUrl.searchParams.get('email')) } : {}),
    }).toString();
    const res = NextResponse.redirect(url.toString());
    res.cookies.set('hourkeepr_sso', signStepToken({ state, nonce, verifier }, 'sso_state'), {
      httpOnly: true, secure: req.nextUrl.protocol === 'https:', sameSite: 'lax', path: '/api/auth/sso', maxAge: 600,
    });
    return res;
  } catch (e: any) {
    return back(e?.message || 'Couldn’t reach your identity provider.');
  }
});
