import { NextRequest } from 'next/server';
import { queryRows } from '@/lib/db';
import { syncWorkspaceShift } from '@/lib/api';
import { currentShiftDate } from '@/lib/shifts';
import { apiJson, authenticateApiKey, dateRange, decodeCursor, encodeCursor, pageSize } from '@/lib/api-keys';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Public API: GET /api/v1/timesheets?from=YYYY-MM-DD&to=YYYY-MM-DD&status=&kind=&limit=&cursor=
// Key scope: timesheets. Employee requests whose work date is in the range:
// manual time, timesheet corrections, leave and shift swaps, with their status
// and who decided them. Privacy requests (data export / erasure), screenshot
// deletions and score disputes are never returned, nor are free-text reasons
// and decision notes. At most 62 days per request; default the last 7 days.

const KINDS = ['manual_time', 'timesheet_correction', 'leave', 'shift_swap'];
const STATUSES = ['pending', 'approved', 'denied', 'cancelled'];

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const auth = await authenticateApiKey(req, 'timesheets');
  if (!auth.ok) return auth.response;
  await syncWorkspaceShift();
  const sp = req.nextUrl.searchParams;
  const range = dateRange(sp, currentShiftDate());
  if (typeof range === 'string') return apiJson({ error: range }, 400, auth.headers);
  const kind = sp.get('kind') || '';
  if (kind && !KINDS.includes(kind)) return apiJson({ error: `kind must be one of ${KINDS.join(', ')}` }, 400, auth.headers);
  const status = sp.get('status') || '';
  if (status && !STATUSES.includes(status)) return apiJson({ error: `status must be one of ${STATUSES.join(', ')}` }, 400, auth.headers);
  const limit = pageSize(sp.get('limit'));
  const offset = Math.max(0, Number(decodeCursor(sp.get('cursor'))?.o) || 0);
  try {
    // Phase 7.1: filter profiles by workspace (employee_requests is filtered by the key's workspace).
    const rows = await queryRows(
      `SELECT r.id::text, r.kind, r.status, r.work_date::text AS work_date, r.requested_start, r.requested_end, r.minutes, r.adjust_minutes,
              r.employee_id::text, COALESCE(p.full_name, p.email) AS employee_name,
              r.swap_with::text, COALESCE(sp.full_name, sp.email) AS swap_with_name,
              r.decided_by::text, COALESCE(dp.full_name, dp.email) AS decided_by_name, r.decided_at, r.created_at
         FROM employee_requests r
         JOIN public.profiles p ON p.id = r.employee_id
         LEFT JOIN public.profiles sp ON sp.id = r.swap_with
         LEFT JOIN public.profiles dp ON dp.id = r.decided_by
        WHERE r.workspace_id = $1 AND r.kind = ANY($2::text[]) AND r.work_date BETWEEN $3::date AND $4::date
          AND ($5 = '' OR r.status = $5)
        ORDER BY r.work_date, r.created_at, r.id
        LIMIT $6 OFFSET $7`,
      [auth.key.workspaceId, kind ? [kind] : KINDS, range.from, range.to, status, limit + 1, offset],
    );
    const page = rows.slice(0, limit);
    return apiJson({
      from: range.from, to: range.to,
      data: page.map((r: any) => ({
        id: r.id, kind: r.kind, status: r.status, workDate: r.work_date,
        employee: { id: r.employee_id, name: r.employee_name },
        requestedStart: r.requested_start || null, requestedEnd: r.requested_end || null,
        minutes: r.minutes ?? null, adjustMinutes: r.adjust_minutes ?? null,
        swapWith: r.swap_with ? { id: r.swap_with, name: r.swap_with_name } : null,
        decidedBy: r.decided_by ? { id: r.decided_by, name: r.decided_by_name } : null,
        decidedAt: r.decided_at, createdAt: r.created_at,
      })),
      ...(rows.length > limit ? { next: encodeCursor({ o: offset + limit }) } : {}),
    }, 200, auth.headers);
  } catch (e) {
    console.error('GET /api/v1/timesheets error:', (e as Error)?.message || e);
    return apiJson({ error: 'Couldn’t load timesheets' }, 500, auth.headers);
  }
});
