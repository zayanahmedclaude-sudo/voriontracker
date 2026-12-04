// lib/auth.ts
import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';
import { canManageUsers, canMonitorAll, canSendAlerts, normalizeRole, type Role } from './roles';
import { bindWorkspace } from './tenant-context';

const SECRET = process.env.JWT_SECRET!;

// The single workspace every account belongs to today. lib/tenant-context.ts
// did not exist when this was added; switch to its DEFAULT_WORKSPACE_ID once it
// does. Keep in sync with server/socket-rooms.js.
export const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001';

export interface TokenPayload {
  sub: string; role: Role; teamId: string | null; name: string;
  /** Workspace id. Optional: tokens issued before Phase 7.0 lack it (read them with tokenWorkspace). */
  ws?: string;
  /** Present on a HourKeepr support session (lib/support-access). */
  support?: { id: string; staff: string; scope: 'read' | 'full' };
}

export function signToken(payload: TokenPayload): string {
  // Callers don't pass `ws` yet; everyone is in the default workspace.
  return jwt.sign({ ...payload, ws: payload.ws || DEFAULT_WORKSPACE_ID }, SECRET, { expiresIn: '30d' });   // 8h se 30d kar diya
}

/** Workspace of a verified session token. Missing `ws` (older tokens) -> default workspace. */
export function tokenWorkspace(payload: Pick<TokenPayload, 'ws'> | null | undefined): string {
  const ws = typeof payload?.ws === 'string' ? payload.ws.trim() : '';
  return ws || DEFAULT_WORKSPACE_ID;
}

export function verifyToken(token: string): TokenPayload {
  const payload = jwt.verify(token, SECRET) as TokenPayload & { purpose?: string };
  if (payload.purpose) throw new Error('Not a session token');
  return { ...payload, role: normalizeRole(payload.role) };
}

// Short-lived token between the password step and the two-step code (or
// two-step setup), and for the SSO round trip. verifyToken rejects it, so it
// can never be used as a session.
export type StepPurpose = 'mfa' | 'sso_state';
export function signStepToken(payload: Record<string, unknown>, purpose: StepPurpose, expiresIn: `${number}m` = '10m') {
  return jwt.sign({ ...payload, purpose }, SECRET, { expiresIn });
}
export function verifyStepToken<T = Record<string, unknown>>(token: string, purpose: StepPurpose): T | null {
  try {
    const p = jwt.verify(String(token || ''), SECRET) as Record<string, unknown>;
    return p.purpose === purpose ? (p as T) : null;
  } catch { return null; }
}

export function getTokenFromRequest(req: NextRequest): TokenPayload | null {
  const auth = req.headers.get('authorization');
  if (!auth?.startsWith('Bearer ')) return null;
  let payload: TokenPayload;
  try { payload = verifyToken(auth.slice(7)); }
  catch { return null; }
  // Phase 7.1: the request now runs as the token's workspace (no-op outside tenantRoute).
  // Throws if the request was already bound to a different workspace (e.g. a device of another company).
  bindWorkspace(tokenWorkspace(payload));
  return payload;
}

// ── Role levels ────────────────────────────────────────────────────────────
const LEVELS: Record<Role, number> = {
  superadmin: 7,
  admin: 6,
  hr: 5,
  executive: 4,
  qa_manager: 3,
  qa_lead: 2,
  qa: 2,
  client: 1,
  employee: 0,
};

export const roleLevel    = (r: Role) => LEVELS[r] ?? 0;
export const isAtLeast     = (r: Role, min: Role) => roleLevel(r) >= roleLevel(min);
export { canMonitorAll, canManageUsers, canSendAlerts };
