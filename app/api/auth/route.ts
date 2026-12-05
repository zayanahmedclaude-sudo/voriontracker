import { NextRequest } from 'next/server';
import { workspaceBlockResponse } from '@/lib/workspace-status';
const DEFAULT_WS = '00000000-0000-0000-0000-000000000001';
import { sql, wsId } from '@/lib/db';
import { signToken } from '@/lib/auth';
import { corsHeaders, requireAuth, ok, err, options } from '@/lib/api';
import { verifyPassword } from '@/lib/password';
import { canAccessWebApp, canUseDesktopAgent, isInactiveAccountStatus, normalizeRole } from '@/lib/roles';
import { ensureProfileSchema } from '@/lib/schema';
import { NextResponse } from 'next/server';
import { completeWebLogin, sessionBody } from '@/lib/login';
import { WEB_LOGIN_BLOCKED, getSettings, isWebLoginBlocked } from '@/lib/settings';
import { bindWorkspace, tenantRoute } from '@/lib/tenant-context';

// This route depends on runtime env/DB state — never statically evaluate it.
export const dynamic = 'force-dynamic';

const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;

type LoginAttemptState = {
  count: number;
  firstAttemptAt: number;
  lockedUntil: number;
};

const loginAttempts = new Map<string, LoginAttemptState>();

export const OPTIONS = tenantRoute(function OPTIONS(req: NextRequest) {
  return options(req);
});

function getClientIdentifier(req: NextRequest) {
  const forwardedFor = req.headers.get('x-forwarded-for');
  const firstForwarded = forwardedFor?.split(',')[0]?.trim();
  return firstForwarded || req.headers.get('x-real-ip') || 'unknown';
}

function getLoginKey(req: NextRequest, email: string) {
  return `${getClientIdentifier(req)}:${email}`;
}

function getActiveAttemptState(key: string, now: number) {
  const current = loginAttempts.get(key);
  if (!current) return null;
  if (current.lockedUntil > now) return current;
  if (now - current.firstAttemptAt > LOGIN_WINDOW_MS) {
    loginAttempts.delete(key);
    return null;
  }
  return current;
}

function recordFailedLogin(key: string, now: number) {
  const existing = getActiveAttemptState(key, now);
  const nextCount = (existing?.count || 0) + 1;
  const nextState: LoginAttemptState = {
    count: nextCount,
    firstAttemptAt: existing?.firstAttemptAt || now,
    lockedUntil: nextCount >= MAX_LOGIN_ATTEMPTS ? now + LOGIN_LOCKOUT_MS : 0,
  };
  loginAttempts.set(key, nextState);
  return nextState;
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  // A support session can't be turned into an ordinary (30-day) session.
  if ((user as { support?: unknown }).support) return err('Support sessions can’t be renewed', 403, corsHeaders(req));
  await ensureProfileSchema();

  try {
    const rows = await sql`
      SELECT id, email, full_name, role, department_id, employee_code, account_status, workspace_id
      FROM public.profiles
      WHERE id = ${user.sub} AND workspace_id = ${wsId()}
      LIMIT 1
    `;

    const profile = rows?.[0];
    if (!profile) return err('Profile not found', 404, corsHeaders(req));
    if (isInactiveAccountStatus(profile.account_status)) {
      return err('This account is inactive. Please contact a super admin.', 403, corsHeaders(req));
    }
    const suspendedRenew = await workspaceBlockResponse(String(profile.workspace_id || DEFAULT_WS), corsHeaders(req));
    if (suspendedRenew) return suspendedRenew;

    // Sliding renewal: long-running desktop agents call this periodically and
    // replace their stored token so an active install never hits JWT expiry.
    const token = signToken({
      sub:    profile.id,
      role:   profile.role,
      name:   profile.full_name,
      teamId: profile.department_id,
      ws:     profile.workspace_id,
    });

    return ok({
      token,
      user: {
        id:            profile.id,
        email:         profile.email,
        full_name:     profile.full_name,
        role:          normalizeRole(profile.role),
        department_id: profile.department_id,
        employee_code: profile.employee_code,
        name:          profile.full_name,
      },
    }, 200, corsHeaders(req));
  } catch (e: any) {
    console.error('GET /api/auth error:', e?.message || e);
    return err('Service unavailable: database error', 503, corsHeaders(req));
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  let body;
  try {
    body = await req.json();
  } catch {
    return err('Invalid JSON payload', 400, corsHeaders(req));
  }

  const { email: rawEmail, password, context } = body;
  const email = String(rawEmail || '').trim().toLowerCase();
  const loginContext = String(context || 'web').toLowerCase();
  if (!email || !password) return err('Email and password required', 400, corsHeaders(req));
  await ensureProfileSchema();
  const now = Date.now();
  const loginKey = getLoginKey(req, email);
  const currentAttempt = getActiveAttemptState(loginKey, now);
  if (currentAttempt?.lockedUntil && currentAttempt.lockedUntil > now) {
    return err('Too many login attempts. Please try again later.', 429, corsHeaders(req));
  }

  let profile;
  try {
    // tenant-sql: global (sign-in by email, unique across workspaces, D2; the person decides the workspace)
    const rows = await sql`
      SELECT id, email, full_name, role, department_id, employee_code, account_status, password_hash, workspace_id
      FROM public.profiles
      WHERE LOWER(email) = ${email}
      LIMIT 1
    `;
    profile = rows?.[0];
  } catch (e: any) {
    console.error('Database query failed in /api/auth:', e?.message || e);
    return err('Service unavailable: database error', 503, corsHeaders(req));
  }

  const passwordHash = String(profile?.password_hash || '');
  const passwordMatches = profile && passwordHash ? await verifyPassword(String(password), passwordHash) : false;
  if (!profile || !passwordMatches) {
    recordFailedLogin(loginKey, now);
    await new Promise((resolve) => setTimeout(resolve, 350));
    return err('Invalid credentials', 401, corsHeaders(req));
  }
  loginAttempts.delete(loginKey);

  if (isInactiveAccountStatus(profile.account_status)) {
    return err('This account is inactive. Please contact a super admin.', 403, corsHeaders(req));
  }
  const suspended = await workspaceBlockResponse(String(profile.workspace_id || DEFAULT_WS), corsHeaders(req));
  if (suspended) return suspended;

  profile.role = normalizeRole(profile.role);
  // Phase 7.1: from here on the request (settings, 2FA, SSO rules) runs as the person's company.
  if (profile.workspace_id) bindWorkspace(String(profile.workspace_id));
  console.log('[auth:login] Successful password check', { email, role: profile.role, context: loginContext });

  if (loginContext === 'web' && !canAccessWebApp(profile.role)) {
    return err('You are not allowed to use the web app. Please sign in using the Desktop Agent.', 403, corsHeaders(req));
  }

  if (!canUseDesktopAgent(profile.role) && loginContext === 'agent') {
    return err('This account is only allowed to use the Web Dashboard.', 403, corsHeaders(req));
  }

  if (loginContext !== 'web') return ok(sessionBody(profile), 200, corsHeaders(req));

  try {
    // Single sign-on required: passwords stop working on the web, except for
    // Super Admins so nobody is locked out if the identity provider breaks.
    const settings = await getSettings();
    if (isWebLoginBlocked(settings, String(profile.id), profile.role)) {
      return NextResponse.json({ error: WEB_LOGIN_BLOCKED, code: 'web_login_disabled' }, { status: 403, headers: corsHeaders(req) });
    }
    if (settings.requireSso && settings.sso.issuer && profile.role !== 'superadmin') {
      return NextResponse.json({ error: 'Your company signs in with single sign-on. Use the SSO button.', code: 'sso_required' }, { status: 403, headers: corsHeaders(req) });
    }
    return ok(await completeWebLogin(profile), 200, corsHeaders(req));
  } catch (e: any) {
    console.error('POST /api/auth second-step error:', e?.message || e);
    return err('Service unavailable: database error', 503, corsHeaders(req));
  }
});
