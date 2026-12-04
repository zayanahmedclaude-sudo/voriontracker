// lib/api.ts
import { NextResponse } from 'next/server';
import { supportRefusal } from './support-access';
import { workspaceBlockResponse } from './workspace-status';
import { getTokenFromRequest, tokenWorkspace } from './auth';
import { CLAIMED_WORKSPACE_HEADER, claimedWorkspaceMismatch, getPlatformRuntime } from './platform-runtime';
import type { NextRequest } from 'next/server';
import type { TokenPayload } from './auth';
import { recordResponse } from './runtime-metrics';
import { checkRequestPermission } from './access';
import { moduleDef, opLabel } from './access-model';
import { getSettings } from './settings';

const noStoreHeaders = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
};

const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || 'https://tracker.vorionsystems.com')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

export function corsHeaders(req: NextRequest): HeadersInit {
  const origin = req.headers.get('origin');
  const headers: Record<string, string> = {
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type,X-Agent-Version,X-Vorion-Agent-Protocol,X-Vorion-Agent-Id,X-Vorion-Device-Token,X-Requested-With',
    'Access-Control-Max-Age': '86400',
    'Access-Control-Expose-Headers': 'Retry-After',
  };

  if (origin && allowedOrigins.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }

  return headers;
}

export function options(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: corsHeaders(req) });
}

export const ok  = (data: unknown, status = 200, headers: HeadersInit = {}) => {
  recordResponse(status);
  return NextResponse.json(data, { status, headers: { ...noStoreHeaders, ...headers } });
};
export const cachedOk = (data: unknown, seconds: number, status = 200) => (recordResponse(status), NextResponse.json(data, {
  status,
  headers: {
    'Cache-Control': `private, max-age=${seconds}, stale-while-revalidate=${seconds}`,
    // The browser cache is keyed by URL; without this, a response cached for
    // one signed-in person is served to the next person on the same browser.
    Vary: 'Authorization',
  },
}));
function errorMessage(msg: unknown) {
  if (typeof msg === 'string') return msg;
  if (msg instanceof Error) return msg.message;
  if (msg && typeof msg === 'object') {
    const record = msg as Record<string, unknown>;
    for (const key of ['message', 'error_description', 'error']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
  }
  return 'Internal server error';
}

export const err = (msg: unknown, status = 400, headers: HeadersInit = {}) => {
  recordResponse(status);
  return NextResponse.json({ error: errorMessage(msg) }, { status, headers: { ...noStoreHeaders, ...headers } });
};

export function getErrorMessage(error: unknown, fallback = 'Internal server error') {
  const message = errorMessage(error);
  return message === 'Internal server error' ? fallback : message;
};

// Roles & access: a route listed in lib/access-model.ts API_RULES is refused
// when the person's role had that operation removed in Roles & access.
async function permissionDenied(req: NextRequest, user: TokenPayload): Promise<NextResponse | null> {
  try {
    const refused = await checkRequestPermission(user.sub, user.role, req.nextUrl.pathname, req.method, req.nextUrl.search);
    if (!refused) return null;
    const [module, op] = refused;
    recordResponse(403);
    return NextResponse.json(
      { error: `Your role can’t ${opLabel(op).toLowerCase()} ${moduleDef(module)?.label.toLowerCase() || module}.`, code: 'permission_denied', module, op },
      { status: 403, headers: noStoreHeaders },
    );
  } catch (e) {
    // Never lock everyone out because the permissions table can't be read;
    // the route's own role checks still apply.
    console.error('[access] permission check failed:', (e as Error)?.message || e);
    return null;
  }
}

/**
 * Platform maintenance mode (Platform settings): the web app is read-only and
 * desktop apps keep their queue and sync afterwards. Reads still work.
 */
async function maintenanceRefusal(req: NextRequest): Promise<NextResponse | null> {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return null;
  const p = await getPlatformRuntime().catch(() => null);
  if (!p?.maintenance.on) return null;
  recordResponse(503);
  return NextResponse.json(
    { error: p.maintenance.message || 'HourKeepr is being updated. Changes can’t be saved right now; please try again shortly.', code: 'maintenance' },
    { status: 503, headers: { ...noStoreHeaders, 'Retry-After': '120' } },
  );
}

/** Loads the workspace shift into lib/shifts (settings are cached for 30 s). */
export async function syncWorkspaceShift() {
  await getSettings().catch(() => null);
}

/**
 * Phase 7.4: the desktop agent sends the workspace its device is enrolled in
 * (X-Vorion-Workspace). A person signed in with another company's account must
 * not use that computer: refuse instead of mixing the two companies' data.
 */
function workspaceMismatch(req: NextRequest, user: TokenPayload): NextResponse | null {
  if (!claimedWorkspaceMismatch(req.headers.get(CLAIMED_WORKSPACE_HEADER), tokenWorkspace(user))) return null;
  recordResponse(409);
  return NextResponse.json(
    { error: 'This computer is enrolled in another company’s HourKeepr. Ask your admin to enroll it for your company.', code: 'workspace_mismatch' },
    { status: 409, headers: noStoreHeaders },
  );
}

export async function requireAuth(req: NextRequest): Promise<TokenPayload | NextResponse> {
  const user = getTokenFromRequest(req);
  if (!user) return err('Unauthorized', 401);
  const mismatch = workspaceMismatch(req, user);
  if (mismatch) return mismatch;
  const suspended = await workspaceBlockResponse(tokenWorkspace(user), noStoreHeaders);
  if (suspended) return suspended;
  const maintenance = await maintenanceRefusal(req);
  if (maintenance) return maintenance;
  const support = await supportRefusal(user, req.method);
  if (support) return support;
  const [denied] = await Promise.all([permissionDenied(req, user), syncWorkspaceShift()]);
  return denied || user;
}

export async function requireRole(req: NextRequest, ...roles: string[]): Promise<TokenPayload | NextResponse> {
  const user = getTokenFromRequest(req);
  if (!user) return err('Unauthorized', 401);
  const mismatch = workspaceMismatch(req, user);
  if (mismatch) return mismatch;
  const suspended = await workspaceBlockResponse(tokenWorkspace(user), noStoreHeaders);
  if (suspended) return suspended;
  const maintenance = await maintenanceRefusal(req);
  if (maintenance) return maintenance;
  const support = await supportRefusal(user, req.method);
  if (support) return support;
  if (!roles.includes(user.role)) return err('Forbidden', 403);
  const [denied] = await Promise.all([permissionDenied(req, user), syncWorkspaceShift()]);
  return denied || user;
}
