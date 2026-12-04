import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { notifyIntegrations } from '@/lib/integrations';
import { addDays } from '@/lib/shifts';
import { AGENT_TRACKED_ROLES } from '@/lib/roles';
import { PORTAL_MIGRATION_NEEDED, isIsoDate, isPortalRole, todayShiftDate } from '@/lib/portal';
import { COMPLIANCE_MIGRATION_NEEDED, loadRetention } from '@/lib/compliance';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// The signed-in employee's own requests.
//   GET                      list (last 120 days)
//   POST { kind: 'timesheet_correction', workDate, start, end, reason }
//   POST { kind: 'screenshot_delete', screenshotId, reason? }
//   POST { kind: 'score_dispute', subject, reason }
//   POST { kind: 'leave', workDate, reason }                 (needs the Phase 4 migration)
//   POST { kind: 'shift_swap', workDate, swapWith, reason }  swap that day's shift with a colleague
//   POST { kind: 'data_export' | 'data_erasure', reason? }   a copy of my data / delete my monitoring data
//        (needs migrations/20261212_insights.sql; one pending of each kind; decided only in Privacy & compliance)
//   PATCH { id, cancel: true }  withdraw a pending request
// GET also returns the workspace's retention (Privacy & data page) and whether
// data requests are available yet (`dataRequests`).

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const clean = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!isPortalRole(user.role)) return err('Not available for your role', 403);
  try {
    const rows = await queryRows(
      `SELECT r.*, r.work_date::text AS work_date, sp.full_name AS swap_with_name
       FROM employee_requests r LEFT JOIN public.profiles sp ON sp.id = r.swap_with AND sp.workspace_id = r.workspace_id
       WHERE r.workspace_id = $2 AND r.employee_id = $1 AND r.created_at > NOW() - INTERVAL '120 days' ORDER BY r.created_at DESC`,
      [user.sub, wsId()],
    );
    const retention = await loadRetention(wsId()).catch(() => null);
    return ok({ migrated: true, rows, retention: retention?.settings ?? null, dataRequests: !!retention?.migrated });
  } catch (e) {
    if (isMissingSchema(e)) return ok({ migrated: false, rows: [] });
    console.error('GET /api/me/requests error:', (e as any)?.message || e);
    return err('Couldn’t load your requests', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!isPortalRole(user.role)) return err('Not available for your role', 403);
  const body = await req.json().catch(() => ({}));
  const kind = String(body?.kind || '');
  const reason = clean(body?.reason, 1000);

  try {
    let row: any;
    let summary = '';
    if (kind === 'timesheet_correction') {
      const workDate = body?.workDate;
      const start = clean(body?.start, 5);
      const end = clean(body?.end, 5);
      const today = todayShiftDate();
      if (!isIsoDate(workDate) || workDate > today || workDate < addDays(today, -31)) return err('Pick a day from the last 31 days', 400);
      if (!HHMM.test(start) || !HHMM.test(end)) return err('Use 24-hour times like 16:00 and 01:30', 400);
      if (!reason) return err('Add a short reason', 400);
      [row] = await queryRows(
        `INSERT INTO employee_requests (employee_id, kind, work_date, requested_start, requested_end, reason, workspace_id)
         VALUES ($1, 'timesheet_correction', $2, $3, $4, $5, $6)
         ON CONFLICT (employee_id, work_date) WHERE status = 'pending' AND kind = 'timesheet_correction'
         DO UPDATE SET requested_start = EXCLUDED.requested_start, requested_end = EXCLUDED.requested_end, reason = EXCLUDED.reason
         RETURNING id, status`,
        [user.sub, workDate, start, end, reason, wsId()],
      );
      summary = `asked to correct ${workDate}: ${start}–${end}`;
    } else if (kind === 'screenshot_delete') {
      const id = clean(body?.screenshotId, 64);
      // tenant-sql: scoped (only the caller's own screenshot; screenshots.workspace_id arrives with 20261219)
      const [shot] = await queryRows(`SELECT id, captured_at FROM screenshots WHERE id::text = $1 AND employee_id = $2`, [id, user.sub]);
      if (!shot) return err('Screenshot not found', 404);
      [row] = await queryRows(
        `INSERT INTO employee_requests (employee_id, kind, screenshot_id, screenshot_captured_at, reason, workspace_id)
         VALUES ($1, 'screenshot_delete', $2, $3, $4, $5)
         ON CONFLICT (screenshot_id) WHERE status = 'pending' AND kind = 'screenshot_delete'
         DO UPDATE SET reason = EXCLUDED.reason
         RETURNING id, status`,
        [user.sub, shot.id, shot.captured_at, reason, wsId()],
      );
      summary = 'asked to delete a screenshot';
    } else if (kind === 'score_dispute') {
      const subject = clean(body?.subject, 120);
      if (!subject) return err('Say what you’re disputing', 400);
      if (!reason) return err('Tell us what’s wrong', 400);
      [row] = await queryRows(
        `INSERT INTO employee_requests (employee_id, kind, subject, reason, workspace_id)
         VALUES ($1, 'score_dispute', $2, $3, $4)
         ON CONFLICT (employee_id, subject) WHERE status = 'pending' AND kind = 'score_dispute'
         DO UPDATE SET reason = EXCLUDED.reason
         RETURNING id, status`,
        [user.sub, subject, reason, wsId()],
      );
      summary = `disputed: ${subject}`;
    } else if (kind === 'leave' || kind === 'shift_swap') {
      const workDate = body?.workDate;
      const today = todayShiftDate();
      if (!isIsoDate(workDate) || workDate < today || workDate > addDays(today, 90)) return err('Pick a day from today to 90 days ahead', 400);
      if (!reason) return err('Add a short reason', 400);
      let swapWith: string | null = null;
      let swapName = '';
      if (kind === 'shift_swap') {
        swapWith = clean(body?.swapWith, 64);
        if (!swapWith || swapWith === user.sub) return err('Pick a colleague to swap with', 400);
        const [mate] = await queryRows(
          `SELECT id, full_name FROM public.profiles WHERE id::text = $1 AND workspace_id = $3 AND COALESCE(account_status, 'active') = 'active' AND role = ANY($2::text[])`,
          [swapWith, AGENT_TRACKED_ROLES, wsId()],
        );
        if (!mate) return err('That colleague can’t take shifts', 400);
        swapName = mate.full_name;
      }
      [row] = await queryRows(
        `INSERT INTO employee_requests (employee_id, kind, work_date, swap_with, reason, workspace_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (employee_id, work_date) WHERE status = 'pending' AND kind IN ('leave', 'shift_swap')
         DO UPDATE SET kind = EXCLUDED.kind, swap_with = EXCLUDED.swap_with, reason = EXCLUDED.reason
         RETURNING id, status`,
        [user.sub, kind, workDate, swapWith, reason, wsId()],
      );
      summary = kind === 'leave' ? `asked for leave on ${workDate}` : `asked to swap ${workDate} with ${swapName}`;
    } else if (kind === 'data_export' || kind === 'data_erasure') {
      // No day involved. One open request of each kind: asking again returns the open one.
      const [open] = await queryRows(
        `SELECT id, status FROM employee_requests WHERE workspace_id = $3 AND employee_id = $1 AND kind = $2 AND status = 'pending' LIMIT 1`,
        [user.sub, kind, wsId()],
      );
      if (open) return ok({ id: open.id, status: open.status, alreadyPending: true });
      [row] = await queryRows(
        `INSERT INTO employee_requests (employee_id, kind, reason, workspace_id) VALUES ($1, $2, $3, $4) RETURNING id, status`,
        [user.sub, kind, reason, wsId()],
      );
      summary = kind === 'data_export' ? 'asked for a copy of their data' : 'asked to delete their monitoring data';
      notifyIntegrations('employee_request', `${user.name || 'An employee'} ${summary}. Answer it in HourKeepr → Privacy & compliance → Data requests.`);
      return ok({ id: row.id, status: row.status }, 201);
    } else {
      return err('Unknown request type', 400);
    }
    notifyIntegrations('employee_request', `${user.name || 'An employee'} ${summary}. Review it in HourKeepr → Employee requests.`);
    return ok({ id: row.id, status: row.status }, 201);
  } catch (e) {
    const code = (e as any)?.code;
    // Before migrations/20261212_insights.sql the kind check rejects data requests.
    if ((kind === 'data_export' || kind === 'data_erasure') && code === '23514') return err(COMPLIANCE_MIGRATION_NEEDED, 503);
    if ((kind === 'data_export' || kind === 'data_erasure') && code === '23505') return err('You already have an open request of this kind', 409);
    if (isMissingSchema(e)) return err(PORTAL_MIGRATION_NEEDED, 503);
    console.error('POST /api/me/requests error:', (e as any)?.message || e);
    return err('Couldn’t send the request', 500);
  }
});

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!isPortalRole(user.role)) return err('Not available for your role', 403);
  const body = await req.json().catch(() => ({}));
  if (!body?.cancel) return err('Nothing to change', 400);
  try {
    const rows = await queryRows(
      `UPDATE employee_requests SET status = 'cancelled', decided_at = NOW() WHERE id::text = $1 AND employee_id = $2 AND workspace_id = $3 AND status = 'pending' RETURNING id`,
      [clean(body?.id, 64), user.sub, wsId()],
    );
    if (!rows.length) return err('That request is no longer pending', 409);
    return ok({ ok: true });
  } catch (e) {
    if (isMissingSchema(e)) return err(PORTAL_MIGRATION_NEEDED, 503);
    return err('Couldn’t withdraw the request', 500);
  }
});
