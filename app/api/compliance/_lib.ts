// Shared by the /api/compliance routes (not a route itself).

import { NextRequest } from 'next/server';
import { err, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { emitSocketEvent } from '@/lib/socket';
import { canDo } from '@/lib/workforce';
import type { TokenPayload } from '@/lib/auth';

export { DEFAULT_WORKSPACE_ID } from '@/lib/workforce-jobs';

/** Signed-in user with Privacy & compliance `op`, or the error response. */
export async function complianceUser(req: NextRequest, op: 'r' | 'u') {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'compliance', op))) {
    return err(op === 'r' ? 'Your role can’t see Privacy & compliance' : 'Your role can’t change Privacy & compliance', 403);
  }
  return user as TokenPayload;
}

/** A message in the person's Messages (and the desktop app), like request decisions. */
export async function messageEmployee(employeeId: string, from: TokenPayload, title: string, description: string, extra: Record<string, unknown> = {}) {
  const metadata = { from_id: from.sub, from_name: from.name || null, ...extra };
  try {
    const [row] = await queryRows(
      `INSERT INTO alerts (employee_id, alert_type, title, description, severity, status, metadata, workspace_id) VALUES ($1, 'message', $2, $3, 'low', 'open', $4, $5) RETURNING id, created_at`,
      [employeeId, title, description, metadata, wsId()],
    );
    await emitSocketEvent('new-alert', {
      id: row.id, employee_id: employeeId, alert_type: 'message', title, description, severity: 'low', status: 'open', metadata,
      is_read: false, sent_at: row.created_at, created_at: row.created_at,
    }, { toEmployeeId: employeeId }).catch(() => {});
    return true;
  } catch (e: any) {
    console.warn('[compliance] message failed:', e?.message || e);
    return false;
  }
}

export const historyEntry = (t: string, extra: Record<string, unknown> = {}) => JSON.stringify([{ t, at: new Date().toISOString(), ...extra }]);
