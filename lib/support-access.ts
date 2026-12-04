// Customer-approved support access (Phase 7.3, decision D10).
// migrations/20261226_support_access.sql. SERVER ONLY.
//
// A support session is an ordinary tenant session token with a `support`
// claim: { id, staff, scope }. requireAuth (lib/api.ts) checks the access row
// on every request: once it's ended, denied or past expires_at the token stops
// working, and a read-only session can't change anything. The token can't be
// renewed (app/api/auth GET).

import jwt from 'jsonwebtoken';
import { NextResponse } from 'next/server';
import { queryRows } from './db';
import { DEFAULT_WORKSPACE_ID, type TokenPayload } from './auth';

export type SupportClaim = { id: string; staff: string; scope: 'read' | 'full' };
export type SupportRow = {
  id: string; workspace_id: string; staff_name: string; reason: string; scope: 'read' | 'full'; duration_min: number;
  status: 'pending' | 'approved' | 'denied' | 'ended' | 'cancelled'; break_glass: boolean; requested_at: string;
  decided_by_name: string | null; decided_at: string | null; expires_at: string | null; ended_at: string | null; ended_by: string | null; opened_count: number;
};

export const DURATIONS = [30, 60, 120, 240, 1440];

/** Effective state: 'approved' past its end time reads as 'expired'. */
export function supportState(r: Pick<SupportRow, 'status' | 'expires_at'>) {
  if (r.status === 'approved' && r.expires_at && new Date(r.expires_at).getTime() <= Date.now()) return 'expired' as const;
  return r.status;
}

/** Tenant session token for an approved access, valid until it expires. */
export function mintSupportToken(row: SupportRow, owner: { id: string }) {
  const seconds = Math.max(60, Math.floor((new Date(row.expires_at!).getTime() - Date.now()) / 1000));
  const payload: TokenPayload & { support: SupportClaim } = {
    sub: owner.id, role: 'superadmin', teamId: null, name: `HourKeepr support · ${row.staff_name}`,
    ws: row.workspace_id || DEFAULT_WORKSPACE_ID,
    support: { id: row.id, staff: row.staff_name, scope: row.scope },
  };
  return jwt.sign(payload, process.env.JWT_SECRET!, { expiresIn: seconds });
}

const live = new Map<string, { at: number; ok: boolean }>();

/**
 * For a token with a support claim: null when the access is still approved and
 * unexpired (and, for read-only, the request only reads), else the refusal.
 */
export async function supportRefusal(user: TokenPayload & { support?: SupportClaim }, method: string): Promise<NextResponse | null> {
  const s = user.support;
  if (!s) return null;
  const hit = live.get(s.id);
  let ok = hit && Date.now() - hit.at < 15_000 ? hit.ok : null;
  if (ok === null) {
    const [r] = await queryRows(`SELECT status, expires_at FROM support_access WHERE id = $1 AND workspace_id = $2`, [s.id, user.ws || DEFAULT_WORKSPACE_ID]).catch(() => [] as any[]);
    ok = !!r && supportState(r) === 'approved';
    live.set(s.id, { at: Date.now(), ok });
    if (live.size > 2000) live.clear();
  }
  if (!ok) return NextResponse.json({ error: 'This support session has ended.', code: 'support_ended' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
  if (s.scope === 'read' && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    return NextResponse.json({ error: 'This support session is read-only. Ask the customer for full access to change anything.', code: 'support_read_only' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  return null;
}

export function forgetSupportSession(id: string) { live.delete(id); }
