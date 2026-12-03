import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';
import { SUPPORT_COLUMNS, notifyWorkspaceAdmins } from '@/lib/platform/support';
import { DURATIONS } from '@/lib/support-access';

export const dynamic = 'force-dynamic';

// Support access (prototype Support desk → Access requests).
// GET   every request, newest first (Support sessions permission).
// POST  { workspaceId, reason, durationMin, scope: 'read'|'full' }  -> waits for the customer
//       { workspaceId, reason, breakGlass: true }  Platform owner only: read-only, 1 hour, starts now,
//       and the customer's admins and owner are told immediately.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest) {
  const staff = await requireStaff(req, 'support_sessions');
  if (!('id' in staff)) return staff;
  try {
    const rows = await pq(`SELECT ${SUPPORT_COLUMNS} FROM support_access a JOIN workspaces w ON w.id = a.workspace_id ORDER BY a.requested_at DESC LIMIT 200`);
    return pOk({ requests: rows, canBreakGlass: staff.roleKey === 'owner', durations: DURATIONS });
  } catch (e: any) {
    if (String(e?.code) === '42P01') return pOk({ requests: [], canBreakGlass: false, durations: DURATIONS, migrationNeeded: true });
    throw e;
  }
}

export async function POST(req: NextRequest) {
  const staff = await requireStaff(req, 'support_sessions');
  if (!('id' in staff)) return staff;
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  const workspaceId = String(body?.workspaceId || '');
  if (!UUID.test(workspaceId)) return pErr('Pick a tenant');
  const [w] = await pq<{ name: string; is_platform_home: boolean; status: string }>(`SELECT name, is_platform_home, status FROM workspaces WHERE id = $1 AND deleted_at IS NULL`, [workspaceId]);
  if (!w) return pErr('Tenant not found', 404);
  const reason = String(body?.reason || '').trim().replace(/\s+/g, ' ').slice(0, 300);
  if (reason.length < 3) return pErr('Add a reason the customer will see');
  const breakGlass = body?.breakGlass === true;
  if (breakGlass && staff.roleKey !== 'owner') return pErr('Only a Platform owner can use break-glass access', 403);
  const duration = breakGlass ? 60 : Number(body?.durationMin);
  if (!DURATIONS.includes(duration)) return pErr('Pick how long access is needed');
  const scope = breakGlass ? 'read' : body?.scope === 'full' ? 'full' : 'read';
  try {
    const [row] = await pq<{ id: string }>(
      `INSERT INTO support_access (workspace_id, staff_id, staff_name, reason, scope, duration_min, status, break_glass, decided_by_name, decided_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id::text`,
      [workspaceId, staff.id, staff.name, reason, scope, duration,
        breakGlass ? 'approved' : 'pending', breakGlass,
        breakGlass ? `Break-glass by ${staff.name}` : null, breakGlass ? new Date().toISOString() : null,
        breakGlass ? new Date(Date.now() + 60 * 60_000).toISOString() : null]);
    const human = duration >= 60 ? `${duration / 60} hour${duration === 60 ? '' : 's'}` : `${duration} minutes`;
    if (breakGlass) {
      await notifyWorkspaceAdmins(workspaceId, 'Emergency Shiftora support access started',
        `${staff.name} from Shiftora opened your workspace ${w.name} in an emergency (read-only, 1 hour).\nReason: ${reason}\nYou can end it now in Settings → Security → Shiftora support access.`);
      await platformAudit(req, { actor: staff, action: `Break-glass access started: ${w.name}`, workspaceId, targetType: 'support_access', targetId: row.id, details: { reason } });
    } else {
      await notifyWorkspaceAdmins(workspaceId, 'Shiftora support is asking for access',
        `${staff.name} from Shiftora asks for ${scope === 'full' ? 'full' : 'read-only'} access to ${w.name} for ${human}.\nReason: ${reason}\nApprove or deny it in Settings → Security → Shiftora support access. Nothing is opened until you approve.`);
      await platformAudit(req, { actor: staff, action: `Access requested: ${w.name} (${human}, ${scope === 'full' ? 'full' : 'read-only'})`, workspaceId, targetType: 'support_access', targetId: row.id, details: { reason } });
    }
    return pOk({ ok: true, id: row.id, status: breakGlass ? 'approved' : 'pending' }, 201);
  } catch (e: any) {
    if (String(e?.code) === '42P01') return pErr('Apply migrations/20261226_support_access.sql first', 503);
    throw e;
  }
}
