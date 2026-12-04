// Platform staff sign-in (Phase 7, P2).
//
// Staff are HourKeepr's own team. They are never tenant profiles and never use
// tenant tokens:
//   - their token is signed with a different key (PLATFORM_JWT_SECRET, or a key
//     derived from JWT_SECRET that a tenant token can never verify against),
//     with its own audience;
//   - it lives in an HttpOnly, SameSite=Strict cookie, not in localStorage;
//   - every sign-in needs a two-step code;
//   - each sign-in is a row in platform_staff_sessions (8 h max, 30 min idle),
//     so it can be revoked, and token_version signs a person out everywhere.

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { NextResponse, type NextRequest } from 'next/server';
import { pq, isMissingPlatformSchema, PLATFORM_MIGRATION_NEEDED } from './db';

export const PLATFORM_COOKIE = 'hourkeepr_platform';
const AUDIENCE = 'hourkeepr-platform';
const SESSION_HOURS = 8;
const IDLE_MINUTES = 30;

export const STAFF_PERMISSIONS = [
  ['view_tenants', 'View tenants'],
  ['support_sessions', 'Support sessions'],
  ['feature_flags', 'Feature flags'],
  ['billing', 'Billing'],
  ['platform_health', 'Platform health'],
  ['manage_staff', 'Manage staff'],
] as const;
export type StaffPermission = (typeof STAFF_PERMISSIONS)[number][0];

export type Staff = {
  id: string;
  email: string;
  name: string;
  roleKey: string;
  roleName: string;
  permissions: StaffPermission[];
  sessionId: string;
};

function key() {
  const own = process.env.PLATFORM_JWT_SECRET;
  if (own) return own;
  const base = process.env.JWT_SECRET;
  if (!base) throw new Error('PLATFORM_JWT_SECRET or JWT_SECRET must be set');
  return crypto.createHash('sha256').update(`hourkeepr-platform-staff:${base}`).digest('hex');
}

type SessionClaims = { sub: string; sid: string; tv: number; purpose: 'platform' };
type StepClaims = { sub: string; purpose: 'platform_mfa' };

export function signStepToken(staffId: string) {
  return jwt.sign({ sub: staffId, purpose: 'platform_mfa' } satisfies StepClaims, key(), { audience: AUDIENCE, expiresIn: '10m' });
}
export function verifyStepToken(token: unknown): string | null {
  try {
    const p = jwt.verify(String(token || ''), key(), { audience: AUDIENCE }) as Partial<StepClaims>;
    return p.purpose === 'platform_mfa' && p.sub ? p.sub : null;
  } catch { return null; }
}

function verifySession(token: string): SessionClaims | null {
  try {
    const p = jwt.verify(token, key(), { audience: AUDIENCE }) as Partial<SessionClaims>;
    return p.purpose === 'platform' && p.sub && p.sid && typeof p.tv === 'number' ? (p as SessionClaims) : null;
  } catch { return null; }
}

export function clientIp(req: NextRequest) {
  const raw = req.headers.get('x-real-ip') || req.headers.get('x-forwarded-for')?.split(',')[0] || '';
  const ip = raw.trim().replace(/^::ffff:/, '');
  return /^[0-9a-f:.]+$/i.test(ip) ? ip : null;
}

const secureCookies = () => process.env.NODE_ENV === 'production';

/** Creates the session row and returns a response that sets the cookie. */
export async function startStaffSession(req: NextRequest, staffId: string, body: unknown) {
  const [row] = await pq<{ token_version: number }>(`SELECT token_version FROM platform_staff WHERE id = $1`, [staffId]);
  const [session] = await pq<{ id: string }>(
    `INSERT INTO platform_staff_sessions (staff_id, ip, user_agent, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(hours => $4)) RETURNING id`,
    [staffId, clientIp(req), (req.headers.get('user-agent') || '').slice(0, 300), SESSION_HOURS],
  );
  await pq(`UPDATE platform_staff SET last_sign_in_at = now() WHERE id = $1`, [staffId]);
  const token = jwt.sign({ sub: staffId, sid: session.id, tv: row.token_version, purpose: 'platform' } satisfies SessionClaims, key(),
    { audience: AUDIENCE, expiresIn: `${SESSION_HOURS}h` });
  const res = NextResponse.json(body, { headers: { 'Cache-Control': 'no-store' } });
  res.cookies.set(PLATFORM_COOKIE, token, { httpOnly: true, secure: secureCookies(), sameSite: 'strict', path: '/', maxAge: SESSION_HOURS * 3600 });
  return res;
}

export function clearStaffCookie(res: NextResponse) {
  res.cookies.set(PLATFORM_COOKIE, '', { httpOnly: true, secure: secureCookies(), sameSite: 'strict', path: '/', maxAge: 0 });
  return res;
}

export const pErr = (message: string, status = 400) =>
  NextResponse.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
export const pOk = (data: unknown, status = 200) =>
  NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

/** Refuses cross-site writes. The cookie is SameSite=Strict; this is the second lock. */
function sameOrigin(req: NextRequest) {
  if (['GET', 'HEAD'].includes(req.method.toUpperCase())) return true;
  const site = req.headers.get('sec-fetch-site');
  const origin = req.headers.get('origin');
  const allowed = (process.env.CORS_ALLOWED_ORIGINS || 'https://tracker.vorionsystems.com').split(',').map((o) => o.trim()).filter(Boolean);
  if (site === 'same-origin') return true;
  // The console (e.g. tracker.vorionsystems.com) calls the API host (api.vorionsystems.com): same site, listed origin.
  if (site === 'same-site') return !!origin && allowed.includes(origin);
  if (site) return false;
  try { return !!origin && (new URL(origin).host === req.headers.get('host') || allowed.includes(origin)); } catch { return false; }
}

async function ipAllowed(req: NextRequest) {
  const [s] = await pq<{ n: number }>(`SELECT cardinality(staff_ip_allow) AS n FROM platform_settings WHERE id = 1`);
  if (!s || !s.n) return true;
  const ip = clientIp(req);
  if (!ip) return false;
  const [hit] = await pq<{ ok: boolean }>(`SELECT $1::inet <<= ANY(staff_ip_allow) AS ok FROM platform_settings WHERE id = 1`, [ip]);
  return !!hit?.ok;
}

/** Signed-in staff member, or an error response. `need` checks a permission. */
export async function requireStaff(req: NextRequest, need?: StaffPermission): Promise<Staff | NextResponse> {
  if (!sameOrigin(req)) return pErr('Cross-site request refused', 403);
  const claims = verifySession(req.cookies.get(PLATFORM_COOKIE)?.value || '');
  if (!claims) return pErr('Sign in to the platform console', 401);
  try {
    const [row] = await pq<any>(
      `SELECT s.id, s.email, s.full_name, s.status, s.token_version, r.key AS role_key, r.name AS role_name, r.permissions,
              x.revoked_at, x.expires_at, x.last_seen_at
         FROM platform_staff s
         JOIN platform_staff_roles r ON r.key = s.role_key
         JOIN platform_staff_sessions x ON x.id = $2 AND x.staff_id = s.id
        WHERE s.id = $1`,
      [claims.sub, claims.sid],
    );
    const now = Date.now();
    if (!row || row.status !== 'active' || row.token_version !== claims.tv || row.revoked_at
      || new Date(row.expires_at).getTime() < now
      || now - new Date(row.last_seen_at).getTime() > IDLE_MINUTES * 60_000) {
      return clearStaffCookie(pErr('Your platform session ended. Sign in again.', 401));
    }
    if (!(await ipAllowed(req))) return pErr('The platform console isn’t available from this network', 403);
    if (now - new Date(row.last_seen_at).getTime() > 60_000) {
      await pq(`UPDATE platform_staff_sessions SET last_seen_at = now() WHERE id = $1`, [claims.sid]);
    }
    const staff: Staff = {
      id: row.id, email: row.email, name: row.full_name, roleKey: row.role_key, roleName: row.role_name,
      permissions: row.permissions, sessionId: claims.sid,
    };
    if (need && !staff.permissions.includes(need)) return pErr('Your staff role can’t do this', 403);
    return staff;
  } catch (e) {
    if (isMissingPlatformSchema(e)) return pErr(PLATFORM_MIGRATION_NEEDED, 503);
    throw e;
  }
}

export type AuditEntry = {
  actor?: Pick<Staff, 'id' | 'name'> | null;
  actorLabel?: string;
  action: string;
  workspaceId?: string | null;
  targetType?: string;
  targetId?: string;
  details?: Record<string, unknown>;
};

/** Appends to platform_audit. Never throws: a failed audit write is logged, not fatal. */
export async function platformAudit(req: NextRequest | null, e: AuditEntry) {
  try {
    await pq(
      `INSERT INTO platform_audit (actor_staff_id, actor_label, action, workspace_id, workspace_name, target_type, target_id, details, ip, user_agent)
       VALUES ($1, $2, $3, $4, (SELECT name FROM workspaces WHERE id = $4), $5, $6, $7, $8, $9)`,
      [e.actor?.id || null, e.actor?.name || e.actorLabel || 'System', e.action, e.workspaceId || null,
        e.targetType || null, e.targetId || null, JSON.stringify(e.details || {}),
        req ? clientIp(req) : null, req ? (req.headers.get('user-agent') || '').slice(0, 300) : null],
    );
  } catch (err) {
    console.error('[platform-audit] write failed:', (err as Error)?.message || err, e.action);
  }
}

/** Simple in-process limiter for sign-in attempts (per IP + email). */
const attempts = new Map<string, { n: number; at: number }>();
export function limited(k: string, max = 5, windowMs = 15 * 60_000) {
  const a = attempts.get(k);
  return !!a && Date.now() - a.at < windowMs && a.n >= max;
}
export function noteFailure(k: string, windowMs = 15 * 60_000) {
  const a = attempts.get(k);
  const fresh = !a || Date.now() - a.at > windowMs;
  attempts.set(k, { n: fresh ? 1 : a!.n + 1, at: fresh ? Date.now() : a!.at });
}
export const clearFailures = (k: string) => attempts.delete(k);

export const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
export const newInviteToken = () => crypto.randomBytes(32).toString('base64url');
