import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { getAllDailyRows } from '@/lib/reports-handler';
import { emitSocketEvent } from '@/lib/socket';
import { isIsoDate } from '@/lib/portal';
import { SHIFT_END, SHIFT_START, WORK_DAYS, currentShiftDate, dayOfWeek } from '@/lib/shifts';
import {
  WORKFORCE_MIGRATION_NEEDED,
  attendanceOf,
  canDo,
  effectiveShifts,
  mondayOf,
  trackedPeople,
  weekDates,
} from '@/lib/workforce';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Schedule (Workforce → Schedule).
//   GET ?view=today&date=          attendance and adherence for one shift date
//   GET ?view=week&start=          the week's shifts (Monday start), publish state, leave and swap requests
//   PUT { employeeId, date, kind: 'shift'|'off'|'leave', start?, end? }   change one day
//   PUT { employeeId, date, reset: true }                                back to the person's usual shift
//   POST { action: 'publish', start }                                     publish the week and tell each person
//   POST { action: 'template', start, employeeIds, start_time, end_time, days }  fill the week
//   POST { action: 'excuse', employeeId, date, note? }                    late or early, excused
// Needs Schedule r (GET) / u (changes).

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'schedule', 'r'))) return err('Your role can’t see the schedule', 403);
  const sp = req.nextUrl.searchParams;
  const canEdit = await canDo(user.sub, user.role, 'schedule', 'u');
  const today = currentShiftDate();
  const workspace = { shiftStart: SHIFT_START, shiftEnd: SHIFT_END, workDays: WORK_DAYS };
  try {
    const people = await trackedPeople();
    const ids = people.map((p) => p.id);
    if (sp.get('view') === 'week') {
      const start = mondayOf(isIsoDate(sp.get('start')) ? String(sp.get('start')) : today);
      const dates = weekDates(start);
      const [{ shifts, migrated }, week, requests] = await Promise.all([
        effectiveShifts(ids, dates),
        queryRows(`SELECT published_at, p.full_name AS published_by FROM schedule_weeks w LEFT JOIN public.profiles p ON p.id = w.published_by WHERE week_start = $1 AND w.workspace_id = $2`, [start, wsId()]).catch(() => []),
        queryRows(
          `SELECT r.id, r.kind, r.work_date::text AS work_date, r.reason, r.status, r.created_at, r.decision_note,
                  r.employee_id::text AS employee_id, p.full_name AS employee_name, sp.full_name AS swap_with_name
             FROM employee_requests r JOIN public.profiles p ON p.id = r.employee_id LEFT JOIN public.profiles sp ON sp.id = r.swap_with
            WHERE r.kind IN ('leave', 'shift_swap') AND (r.status = 'pending' OR r.work_date BETWEEN $1 AND $2) AND r.workspace_id = $3
            ORDER BY r.status = 'pending' DESC, r.created_at DESC LIMIT 100`,
          [start, dates[6], wsId()],
        ).catch(() => []),
      ]);
      return ok({
        view: 'week', start, dates, today, canEdit, migrated, workspace,
        published: week[0]?.published_at ? { at: week[0].published_at, by: week[0].published_by } : null,
        people: people.map((p) => ({ ...p, days: dates.map((d) => shifts.get(p.id)!.get(d)) })),
        requests,
      });
    }
    const date = isIsoDate(sp.get('date')) ? String(sp.get('date')) : today;
    const [{ shifts, migrated }, rows] = await Promise.all([effectiveShifts(ids, [date]), getAllDailyRows(date)]);
    const byId = new Map(rows.map((r: any) => [String(r.id), r]));
    return ok({
      view: 'today', date, today, canEdit, migrated, workspace,
      people: people.map((p) => {
        const shift = shifts.get(p.id)!.get(date)!;
        return { ...p, shift, attendance: attendanceOf(date, shift, byId.get(p.id)) };
      }),
    });
  } catch (e) {
    console.error('GET /api/schedule error:', (e as any)?.message || e);
    return err('Couldn’t load the schedule', 500);
  }
});

async function setDay(employeeId: string, date: string, kind: string, start: string | null, end: string | null, by: string, note: string | null = null) {
  await queryRows(
    `INSERT INTO shift_assignments (employee_id, work_date, kind, start_time, end_time, note, updated_by, updated_at, workspace_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8)
     ON CONFLICT (employee_id, work_date) DO UPDATE SET kind = EXCLUDED.kind, start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time,
       note = EXCLUDED.note, excused = FALSE, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [employeeId, date, kind, start, end, note, by, wsId()],
  );
}

/** A week stops being "published" once someone edits it. */
async function markDraft(date: string) {
  await queryRows(`UPDATE schedule_weeks SET published_at = NULL WHERE week_start = $1 AND workspace_id = $2`, [mondayOf(date), wsId()]);
}

async function isTracked(id: string) {
  const people = await trackedPeople();
  return people.some((p) => p.id === id);
}

export const PUT = tenantRoute(async function PUT(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'schedule', 'u'))) return err('Your role can’t change the schedule', 403);
  const body = await req.json().catch(() => ({}));
  const employeeId = String(body?.employeeId ?? '');
  const date = body?.date;
  if (!isIsoDate(date)) return err('Pick a day', 400);
  try {
    if (!(await isTracked(employeeId))) return err('Pick a tracked person', 400);
    if (body?.reset) {
      await queryRows(`DELETE FROM shift_assignments WHERE employee_id = $1 AND work_date = $2 AND workspace_id = $3`, [employeeId, date, wsId()]);
    } else {
      const kind = String(body?.kind || '');
      if (!['shift', 'off', 'leave'].includes(kind)) return err('Choose shift, day off or leave', 400);
      const start = kind === 'shift' ? String(body?.start || '') : null;
      const end = kind === 'shift' ? String(body?.end || '') : null;
      if (kind === 'shift' && (!HHMM.test(start!) || !HHMM.test(end!) || start === end)) return err('Use 24-hour times like 16:00 and 01:00', 400);
      await setDay(employeeId, date, kind, start, end, user.sub, body?.note ? String(body.note).slice(0, 200) : null);
    }
    await markDraft(date);
    return ok({ ok: true });
  } catch (e) {
    if (isMissingSchema(e)) return err(WORKFORCE_MIGRATION_NEEDED, 503);
    console.error('PUT /api/schedule error:', (e as any)?.message || e);
    return err('Couldn’t save the shift', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'schedule', 'u'))) return err('Your role can’t change the schedule', 403);
  const body = await req.json().catch(() => ({}));
  const action = String(body?.action || '');
  try {
    if (action === 'publish') {
      if (!isIsoDate(body?.start)) return err('Pick a week', 400);
      const start = mondayOf(body.start);
      const dates = weekDates(start);
      await queryRows(
        `INSERT INTO schedule_weeks (week_start, published_at, published_by, workspace_id) VALUES ($1, NOW(), $2, $3)
         ON CONFLICT (workspace_id, week_start) DO UPDATE SET published_at = NOW(), published_by = EXCLUDED.published_by`,
        [start, user.sub, wsId()],
      );
      // Tell everyone with at least one shift that week (Messages + desktop app).
      const people = await trackedPeople();
      const { shifts } = await effectiveShifts(people.map((p) => p.id), dates);
      const label = new Date(start + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
      let told = 0;
      for (const p of people) {
        const mine = dates.map((d) => shifts.get(p.id)!.get(d)!);
        if (!mine.some((s) => s.kind === 'shift')) continue;
        const title = `Your schedule for the week of ${label} is published`;
        const description = mine.map((s, i) => `${new Date(dates[i] + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' })} ${s.kind === 'shift' ? `${s.start}–${s.end}` : s.kind === 'leave' ? 'Leave' : 'Off'}`).join(' · ');
        const metadata = { from_id: user.sub, from_name: user.name || null, week_start: start };
        const [row] = await queryRows(
          `INSERT INTO alerts (employee_id, alert_type, title, description, severity, status, metadata, workspace_id) VALUES ($1, 'schedule_published', $2, $3, 'low', 'open', $4, $5) RETURNING id, created_at`,
          [p.id, title, description, metadata, wsId()],
        );
        await emitSocketEvent('new-alert', { id: row.id, employee_id: p.id, alert_type: 'schedule_published', title, description, severity: 'low', status: 'open', metadata, is_read: false, sent_at: row.created_at, created_at: row.created_at }, { toEmployeeId: p.id }).catch(() => {});
        told += 1;
      }
      return ok({ ok: true, told });
    }

    if (action === 'template') {
      if (!isIsoDate(body?.start)) return err('Pick a week', 400);
      const start = mondayOf(body.start);
      const ids: string[] = Array.isArray(body?.employeeIds) ? body.employeeIds.map(String) : [];
      const s = String(body?.startTime || ''), e = String(body?.endTime || '');
      const days: number[] = Array.isArray(body?.days) ? body.days.map(Number).filter((d: number) => d >= 0 && d <= 6) : [];
      if (!ids.length) return err('Pick at least one person', 400);
      if (!HHMM.test(s) || !HHMM.test(e) || s === e) return err('Use 24-hour times like 16:00 and 01:00', 400);
      const tracked = new Set((await trackedPeople()).map((p) => p.id));
      const targets = ids.filter((id) => tracked.has(id));
      for (const id of targets) {
        for (const d of weekDates(start)) {
          if (days.includes(dayOfWeek(d))) await setDay(id, d, 'shift', s, e, user.sub);
          else await setDay(id, d, 'off', null, null, user.sub);
        }
      }
      await markDraft(start);
      return ok({ ok: true, people: targets.length });
    }

    if (action === 'excuse') {
      const employeeId = String(body?.employeeId ?? '');
      const date = body?.date;
      if (!isIsoDate(date)) return err('Pick a day', 400);
      if (!(await isTracked(employeeId))) return err('Pick a tracked person', 400);
      const { shifts } = await effectiveShifts([employeeId], [date]);
      const s = shifts.get(employeeId)!.get(date)!;
      const note = String(body?.note || '').slice(0, 200) || 'Excused';
      await queryRows(
        `INSERT INTO shift_assignments (employee_id, work_date, kind, start_time, end_time, excused, note, updated_by, updated_at, workspace_id)
         VALUES ($1, $2, $3, $4, $5, TRUE, $6, $7, NOW(), $8)
         ON CONFLICT (employee_id, work_date) DO UPDATE SET excused = TRUE, note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [employeeId, date, s.kind, s.start, s.end, note, user.sub, wsId()],
      );
      return ok({ ok: true });
    }

    return err('Unknown action', 400);
  } catch (e) {
    if (isMissingSchema(e)) return err(WORKFORCE_MIGRATION_NEEDED, 503);
    console.error('POST /api/schedule error:', (e as any)?.message || e);
    return err('Couldn’t update the schedule', 500);
  }
});

