import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { getAccess, isMissingSchema } from '@/lib/access';
import { normalizeRole } from '@/lib/roles';
import { deleteScreenshotById } from '@/lib/screenshot-delete';
import { emitSocketEvent } from '@/lib/socket';
import { PORTAL_MIGRATION_NEEDED, isIsoDate, portalDay, todayShiftDate } from '@/lib/portal';
import { WORKFORCE_MIGRATION_NEEDED, effectiveShifts } from '@/lib/workforce';
import { addDays, toMinutes } from '@/lib/shifts';
import { AGENT_TRACKED_ROLES } from '@/lib/roles';
import { emitRequestDecision } from '@/lib/webhooks';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Employee requests for managers (Timesheets page).
//   GET ?status=pending|all
//   POST { employeeId, workDate, minutes, reason }   manual time, waits for someone else to approve
//   PATCH { id, status: 'approved'|'denied', note? }
// Needs the Timesheets permission (requests: r / c / u). Approving a
// screenshot deletion also needs Screenshots: delete.
// Approving changes things:
//   timesheet_correction  adjust_minutes = corrected span - tracked span (Timesheets add it)
//   manual_time           adjust_minutes = minutes
//   leave                 the day becomes leave on the schedule
//   shift_swap            the two people's shifts for that day are swapped

const KIND_LABEL: Record<string, string> = {
  timesheet_correction: 'timesheet correction',
  screenshot_delete: 'screenshot deletion',
  score_dispute: 'dispute',
  manual_time: 'manual time',
  leave: 'leave request',
  shift_swap: 'shift swap',
};

const spanMinutes = (start: string, end: string) => {
  const d = toMinutes(end) - toMinutes(start);
  return d > 0 ? d : d + 1440;
};

/** History entries shown under a request. */
const historyEntry = (t: string) => JSON.stringify([{ t, at: new Date().toISOString() }]);

async function allowed(userId: string, role: unknown, op: 'r' | 'u' | 'c') {
  const access = await getAccess(userId, role);
  return { access, ok: normalizeRole(role) === 'superadmin' || (access.permissions.requests || '').includes(op) };
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const { ok: can, access } = await allowed(user.sub, user.role, 'r');
  if (!can) return err('Your role can’t see employee requests', 403);
  const all = req.nextUrl.searchParams.get('status') === 'all';
  try {
    const rows = await queryRows(
      `SELECT r.*, r.work_date::text AS work_date,
              p.full_name AS employee_name, p.email AS employee_email, dp.full_name AS decided_by_name,
              sp.full_name AS swap_with_name, cp.full_name AS created_by_name,
              s.active_app AS screenshot_app, COALESCE(s.thumbnail_url, s.file_url) AS screenshot_thumb
       FROM employee_requests r
       JOIN public.profiles p ON p.id = r.employee_id AND p.workspace_id = r.workspace_id
       LEFT JOIN public.profiles dp ON dp.id = r.decided_by AND dp.workspace_id = r.workspace_id
       LEFT JOIN public.profiles sp ON sp.id = r.swap_with AND sp.workspace_id = r.workspace_id
       LEFT JOIN public.profiles cp ON cp.id = r.created_by AND cp.workspace_id = r.workspace_id
       LEFT JOIN screenshots s ON s.id = r.screenshot_id -- keyed via the request; screenshots.workspace_id arrives with 20261219
       WHERE r.workspace_id = $1
         AND ${all ? `r.created_at > NOW() - INTERVAL '90 days'` : `r.status = 'pending'`}
         AND r.kind NOT IN ('data_export', 'data_erasure') -- handled in Privacy & compliance
       ORDER BY r.created_at DESC LIMIT 300`,
      [wsId()],
    );
    const canDeleteShots = normalizeRole(user.role) === 'superadmin' || (access.permissions.shots || '').includes('d');
    const canSeeShots = normalizeRole(user.role) === 'superadmin' || (access.permissions.shots || '').includes('r');
    return ok({
      migrated: true,
      canDecide: normalizeRole(user.role) === 'superadmin' || (access.permissions.requests || '').includes('u'),
      canAdd: normalizeRole(user.role) === 'superadmin' || (access.permissions.requests || '').includes('c'),
      canDeleteShots,
      rows: rows.map((r: any) => ({ ...r, screenshot_thumb: canSeeShots ? r.screenshot_thumb : null })),
    });
  } catch (e) {
    if (isMissingSchema(e)) return ok({ migrated: false, canDecide: false, canDeleteShots: false, rows: [] });
    console.error('GET /api/requests error:', (e as any)?.message || e);
    return err('Couldn’t load requests', 500);
  }
});

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const { ok: can, access } = await allowed(user.sub, user.role, 'u');
  if (!can) return err('Your role can’t decide employee requests', 403);
  const body = await req.json().catch(() => ({}));
  const status = body?.status;
  if (status !== 'approved' && status !== 'denied') return err('Choose approve or deny', 400);
  const note = String(body?.note ?? '').trim().slice(0, 500) || null;
  try {
    const [r] = await queryRows(`SELECT *, work_date::text AS work_date FROM employee_requests WHERE id::text = $1 AND workspace_id = $2`, [String(body?.id ?? ''), wsId()]);
    if (!r) return err('Request not found', 404);
    if (r.kind === 'data_export' || r.kind === 'data_erasure') return err('Data requests are answered in Privacy & compliance', 409);
    if (r.status !== 'pending') return err('Someone already decided this request', 409);
    if (String(r.employee_id) === user.sub) return err('You can’t decide your own request', 403);
    if (r.created_by && String(r.created_by) === user.sub && status === 'approved') return err('Someone else must approve time you added', 403);

    // Work out what approving changes before claiming the request.
    let adjust: number | null = null;
    if (status === 'approved' && r.kind === 'manual_time') adjust = Number(r.minutes) || 0;
    if (status === 'approved' && r.kind === 'timesheet_correction') {
      const date = String(r.work_date).slice(0, 10);
      const day = await portalDay(String(r.employee_id), date);
      const tracked = day.startedAt && day.endedAt ? Math.round((new Date(day.endedAt).getTime() - new Date(day.startedAt).getTime()) / 60000) : 0;
      adjust = spanMinutes(r.requested_start, r.requested_end) - tracked;
    }
    if (r.kind === 'screenshot_delete' && status === 'approved') {
      const canDelete = normalizeRole(user.role) === 'superadmin' || (access.permissions.shots || '').includes('d');
      if (!canDelete) return err('Approving a deletion needs the “delete screenshots” permission. Ask a Super Admin.', 403);
    }

    // Claim the request first so two managers can't both act on it.
    const claimed = await queryRows(
      `UPDATE employee_requests SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4,
              adjust_minutes = COALESCE($5, adjust_minutes), history = history || $6::jsonb
        WHERE id = $1 AND workspace_id = $7 AND status = 'pending' RETURNING id`,
      [r.id, status, user.sub, note, adjust, historyEntry(`${status === 'approved' ? 'Approved' : 'Not approved'} by ${user.name || 'a manager'}${adjust != null ? ` (${adjust >= 0 ? '+' : ''}${adjust} min)` : ''}`), wsId()],
    );
    if (!claimed.length) return err('Someone already decided this request', 409);

    if (r.kind === 'screenshot_delete' && status === 'approved' && r.screenshot_id) {
      try {
        await deleteScreenshotById(String(r.screenshot_id));
      } catch (e: any) {
        await queryRows(`UPDATE employee_requests SET status = 'pending', decided_by = NULL, decided_at = NULL, decision_note = NULL WHERE id = $1 AND workspace_id = $2`, [r.id, wsId()]);
        console.error('Deleting screenshot for request failed:', e?.message || e);
        return err('Couldn’t delete the screenshot. The request is still pending.', 500);
      }
    }

    if (status === 'approved' && (r.kind === 'leave' || r.kind === 'shift_swap')) {
      try {
        await applyScheduleChange(r, user.sub);
      } catch (e: any) {
        await queryRows(`UPDATE employee_requests SET status = 'pending', decided_by = NULL, decided_at = NULL, decision_note = NULL WHERE id = $1 AND workspace_id = $2`, [r.id, wsId()]);
        console.error('Applying schedule change failed:', e?.message || e);
        return err(isMissingSchema(e) ? WORKFORCE_MIGRATION_NEEDED : 'Couldn’t update the schedule. The request is still pending.', isMissingSchema(e) ? 503 : 500);
      }
    }

    // Tell the employee in Messages (and the desktop app).
    const date = r.work_date
      ? new Date(String(r.work_date).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
      : '';
    const what = r.kind === 'score_dispute' ? `dispute “${r.subject}”`
      : r.kind === 'screenshot_delete' ? KIND_LABEL[r.kind]
      : `${KIND_LABEL[r.kind] || 'request'} for ${date}`;
    const title = `Your ${what} was ${status === 'approved' ? 'approved' : 'not approved'}`;
    const description = note ? `${user.name || 'Your manager'}: ${note}` : `Decided by ${user.name || 'your manager'}.`;
    const metadata = { from_id: user.sub, from_name: user.name || null, request_id: String(r.id) };
    try {
      const [row] = await queryRows(
        `INSERT INTO alerts (employee_id, alert_type, title, description, severity, status, metadata, workspace_id) VALUES ($1, 'request_decision', $2, $3, 'low', 'open', $4, $5) RETURNING id, created_at`,
        [r.employee_id, title, description, metadata, wsId()],
      );
      await emitSocketEvent('new-alert', { id: row.id, employee_id: r.employee_id, alert_type: 'request_decision', title, description, severity: 'low', status: 'open', metadata, is_read: false, sent_at: row.created_at, created_at: row.created_at }, { toEmployeeId: String(r.employee_id) }).catch(() => {});
    } catch (e: any) {
      console.warn('Request decision message failed:', e?.message || e);
    }
    emitRequestDecision(r, status, user); // webhooks: request.approved / request.denied
    return ok({ ok: true, status });
  } catch (e) {
    if (isMissingSchema(e)) return err(PORTAL_MIGRATION_NEEDED, 503);
    console.error('PATCH /api/requests error:', (e as any)?.message || e);
    return err('Couldn’t save the decision', 500);
  }
});

/** Approved leave or swap: write the day(s) onto the schedule. */
async function applyScheduleChange(r: any, by: string) {
  const date = String(r.work_date).slice(0, 10);
  if (r.kind === 'leave') {
    await queryRows(
      `INSERT INTO shift_assignments (employee_id, work_date, kind, start_time, end_time, note, updated_by, updated_at, workspace_id)
       VALUES ($1, $2, 'leave', NULL, NULL, $3, $4, NOW(), $5)
       ON CONFLICT (employee_id, work_date) DO UPDATE SET kind = 'leave', start_time = NULL, end_time = NULL, note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [r.employee_id, date, (r.reason || '').slice(0, 200) || 'Leave', by, wsId()],
    );
    return;
  }
  const a = String(r.employee_id), b = String(r.swap_with);
  const { shifts } = await effectiveShifts([a, b], [date]);
  const sa = shifts.get(a)!.get(date)!, sb = shifts.get(b)!.get(date)!;
  for (const [who, s] of [[a, sb], [b, sa]] as const) {
    await queryRows(
      `INSERT INTO shift_assignments (employee_id, work_date, kind, start_time, end_time, note, updated_by, updated_at, workspace_id)
       VALUES ($1, $2, $3, $4, $5, 'Shift swap', $6, NOW(), $7)
       ON CONFLICT (employee_id, work_date) DO UPDATE SET kind = EXCLUDED.kind, start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time, note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [who, date, s.kind, s.kind === 'shift' ? s.start : null, s.kind === 'shift' ? s.end : null, by, wsId()],
    );
  }
}

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const { ok: can } = await allowed(user.sub, user.role, 'c');
  if (!can) return err('Your role can’t add time', 403);
  const body = await req.json().catch(() => ({}));
  const employeeId = String(body?.employeeId ?? '').slice(0, 64);
  const workDate = body?.workDate;
  const minutes = Math.round(Number(body?.minutes));
  const reason = String(body?.reason ?? '').trim().slice(0, 1000);
  const today = todayShiftDate();
  if (!isIsoDate(workDate) || workDate > today || workDate < addDays(today, -62)) return err('Pick a day from the last two months', 400);
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) return err('Minutes must be between 1 and 1440', 400);
  if (!reason) return err('Add a reason', 400);
  try {
    const [person] = await queryRows(
      `SELECT id FROM public.profiles WHERE id::text = $1 AND workspace_id = $3 AND role = ANY($2::text[]) AND COALESCE(account_status, 'active') = 'active'`,
      [employeeId, AGENT_TRACKED_ROLES, wsId()],
    );
    if (!person) return err('Pick a tracked person', 400);
    const [row] = await queryRows(
      `INSERT INTO employee_requests (employee_id, kind, work_date, minutes, reason, created_by, history, workspace_id)
       VALUES ($1, 'manual_time', $2, $3, $4, $5, $6::jsonb, $7) RETURNING id, status`,
      [person.id, workDate, minutes, reason, user.sub, historyEntry(`Added by ${user.name || 'a manager'}`), wsId()],
    );
    return ok({ id: row.id, status: row.status }, 201);
  } catch (e) {
    if (isMissingSchema(e) || /employee_requests_kind_check|minutes/.test(String((e as any)?.message))) return err(WORKFORCE_MIGRATION_NEEDED, 503);
    console.error('POST /api/requests error:', (e as any)?.message || e);
    return err('Couldn’t add the time', 500);
  }
});
