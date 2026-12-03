import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, withTransaction, wsId } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { canManageSecurity, normalizeRole } from '@/lib/roles';
import { getSettings, updateSettings } from '@/lib/settings';
import { getAllDailyRows } from '@/lib/reports-handler';
import { addDays, currentShiftDate, getTimelineWindowForDate } from '@/lib/shifts';
import { isValidZone, localOf } from '@/lib/shift-resolve';
import { suggestReportDay } from '@/lib/working-hours';
import { cached } from '@/lib/cache';
import { effectiveShifts, trackedPeople } from '@/lib/workforce';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Working hours (Get started and Settings → General → "Working hours").
//   GET                         everything the setup flow needs
//   GET ?view=check             Shift check: people whose real start differs from their shift (14+ tracked days)
//   POST { action: 'impact', timezone, dayStart, dayEnd, effectiveFrom }   what a zone change would affect
//   POST { action: 'finish', ... }   apply the whole flow at once (nothing is written before this)
//   PUT  { action: 'person-zone', employeeId, timeZone|null }   confirm or override a person's zone
//   PUT  { action: 'team-zone', departmentId, timeZone|null }
//   PUT  { action: 'template', templateId, start, end, workDays, effectiveFrom }   new template version
// Changes need Super Admin or Admin (same as Settings).

const MIGRATION = 'Run migrations/20261206_shift_timezones.sql on the database first.';
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const days = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort() : []);

async function manager(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!canManageSecurity(normalizeRole(user.role))) return err('Only Super Admins and Admins can change working hours', 403);
  return user;
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const canEdit = canManageSecurity(normalizeRole(user.role));
  if (!canEdit && normalizeRole(user.role) !== 'hr') return err('Your role can’t see working hours', 403);
  try {
    if (req.nextUrl.searchParams.get('view') === 'check') return ok(await cached(`working-hours:check:${currentShiftDate()}`, 6 * 3600, shiftCheck));
    const settings = await getSettings(true);
    const ws = wsId();
    const [templates, versions, assignments, depts, people] = await Promise.all([
      queryRows(`SELECT id::text, name, time_zone, kind, archived FROM shift_templates WHERE workspace_id = $1 ORDER BY created_at`, [ws]),
      queryRows(`SELECT template_id::text, effective_from::text, start_time, end_time, work_days FROM shift_template_versions WHERE workspace_id = $1 ORDER BY effective_from`, [ws]),
      queryRows(`SELECT a.id::text, a.template_id::text, a.employee_id::text, a.department_id::text, a.everyone, a.effective_from::text FROM shift_template_assignments a WHERE a.workspace_id = $1 ORDER BY a.effective_from`, [ws]),
      queryRows(`SELECT d.id::text, d.name, d.time_zone, COUNT(p.id)::int AS people
                   FROM departments d LEFT JOIN public.profiles p ON p.department_id = d.id AND p.workspace_id = d.workspace_id AND COALESCE(p.account_status, 'active') = 'active'
                  WHERE d.workspace_id = $1
                  GROUP BY d.id ORDER BY d.name`, [ws]),
      queryRows(`SELECT p.id::text, p.full_name AS name, p.department_id::text, p.time_zone, p.detected_time_zone, p.detected_time_zone_since
                   FROM public.profiles p WHERE p.workspace_id = $2 AND COALESCE(p.account_status, 'active') = 'active' AND p.role = ANY($1::text[]) ORDER BY p.full_name`,
                 [['employee', 'hr', 'qa_manager', 'qa_lead', 'qa'], ws]),
    ]);
    return ok({
      migrated: true, canEdit, today: currentShiftDate(),
      settings: {
        timezone: settings.timezone, dayStart: settings.shiftStart, dayEnd: settings.shiftEnd, workDays: settings.workDays,
        weekStart: settings.weekStart, clock24h: settings.clock24h, dateFormat: settings.dateFormat,
        workingHoursSetAt: settings.workingHoursSetAt, zoneHistory: settings.zoneHistory,
      },
      templates: templates.map((t: any) => ({
        ...t,
        versions: versions.filter((v: any) => v.template_id === t.id).map((v: any) => ({ effectiveFrom: v.effective_from, start: v.start_time, end: v.end_time, workDays: (v.work_days || []).map(Number) })),
        assignments: assignments.filter((a: any) => a.template_id === t.id),
      })),
      departments: depts,
      people,
    });
  } catch (e) {
    if (isMissingSchema(e)) return ok({ migrated: false, canEdit });
    console.error('GET /api/working-hours error:', (e as any)?.message || e);
    return err('Couldn’t load working hours', 500);
  }
});

/** What changing the workspace zone or report day from a date would affect. */
async function impact(timezone: string, dayStart: string, dayEnd: string, from: string) {
  const s = await getSettings(true);
  const [people, templates] = await Promise.all([
    queryRows(`SELECT COUNT(*)::int AS n FROM public.profiles WHERE workspace_id = $2 AND COALESCE(account_status, 'active') = 'active' AND role = ANY($1::text[])`, [['employee', 'hr', 'qa_manager', 'qa_lead', 'qa'], wsId()]),
    queryRows(`SELECT COUNT(*)::int AS n FROM shift_templates WHERE workspace_id = $2 AND NOT archived AND time_zone = $1`, [s.timezone, wsId()]).catch(() => [{ n: 0 }]),
  ]);
  const day = new Date(from + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const city = timezone === 'UTC' ? 'UTC' : timezone.split('/').pop()!.replace(/_/g, ' ');
  return {
    effectiveFrom: from,
    people: people[0]?.n || 0,
    templates: templates[0]?.n || 0,
    zoneChanged: timezone !== s.timezone,
    message: timezone !== s.timezone
      ? `From ${day}, days start at ${dayStart} ${city}. ${people[0]?.n || 0} people and ${templates[0]?.n || 0} template${templates[0]?.n === 1 ? '' : 's'} in the old zone are affected. Past reports don’t change.`
      : `From ${day}, report days run ${dayStart} to ${dayEnd} ${city} time. ${people[0]?.n || 0} people are affected. Past reports don’t change.`,
  };
}

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await manager(req);
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  const nextDay = addDays(currentShiftDate(), 1);
  try {
    if (body?.action === 'impact') {
      if (!isValidZone(body.timezone) || !HHMM.test(body.dayStart) || !HHMM.test(body.dayEnd)) return err('Pick a time zone and day boundary', 400);
      const from = isDate(body.effectiveFrom) && body.effectiveFrom >= currentShiftDate() ? body.effectiveFrom : nextDay;
      return ok(await impact(body.timezone, body.dayStart, body.dayEnd, from));
    }
    if (body?.action !== 'finish') return err('Unknown action', 400);

    // ---- validate everything first; nothing is written until it all checks out
    const timezone = String(body.timezone || '');
    if (!isValidZone(timezone)) return err('Pick your company’s time zone', 400);
    const workDays = days(body.workDays);
    if (!workDays.length) return err('Pick at least one work day', 400);
    const weekStart = [0, 1, 6].includes(Number(body.weekStart)) ? Number(body.weekStart) : 1;
    const templates: Array<{ key: string; name: string; timeZone: string; kind: string; start: string; end: string; workDays: number[] }> = (Array.isArray(body.templates) ? body.templates : []).map((t: any, i: number) => ({
      key: String(t.key ?? i), name: String(t.name || '').trim().slice(0, 80), timeZone: String(t.timeZone || ''),
      kind: ['office', 'client', 'custom'].includes(t.kind) ? t.kind : 'custom', start: String(t.start || ''), end: String(t.end || ''), workDays: days(t.workDays),
    }));
    if (!templates.length) return err('Add at least one shift', 400);
    for (const t of templates) {
      if (!t.name) return err('Name every shift', 400);
      if (!isValidZone(t.timeZone)) return err(`Pick a time zone for ${t.name}`, 400);
      if (!HHMM.test(t.start) || !HHMM.test(t.end) || t.start === t.end) return err(`Use times like 09:00 and 17:00 for ${t.name}`, 400);
      if (!t.workDays.length) return err(`Pick work days for ${t.name}`, 400);
    }
    const assign = body.assign || {};
    const everyoneKey = assign.everyone != null ? String(assign.everyone) : null;
    const teamMap: Record<string, string> = assign.teams && typeof assign.teams === 'object' ? assign.teams : {};
    const keys = new Set(templates.map((t) => t.key));
    if (everyoneKey != null && !keys.has(everyoneKey)) return err('Pick the shift that applies to everyone', 400);
    if (everyoneKey == null && !Object.values(teamMap).some((k) => keys.has(String(k)))) return err('Assign the shifts to everyone or to teams', 400);
    const effectiveFrom = isDate(body.effectiveFrom) && body.effectiveFrom >= currentShiftDate() ? body.effectiveFrom : nextDay;
    const report = HHMM.test(body.dayStart) && HHMM.test(body.dayEnd)
      ? { dayStart: body.dayStart, dayEnd: body.dayEnd }
      : suggestReportDay(templates.map((t) => ({ start: t.start, end: t.end, zone: t.timeZone })), timezone, effectiveFrom);

    // ---- apply
    await updateSettings({ timezone, shiftStart: report.dayStart, shiftEnd: report.dayEnd, workDays, weekStart: weekStart as any }, user.sub, effectiveFrom);
    const created: Record<string, string> = {};
    const ws = wsId();
    await withTransaction(async (client) => {
      // Older shifts of THIS company are archived (hidden from the setup flow); their assignments still
      // cover past days, and the new assignments below win from effectiveFrom.
      await client.query(`UPDATE shift_templates SET archived = TRUE WHERE workspace_id = $1 AND NOT archived`, [ws]);
      for (const t of templates) {
        const r = await client.query(`INSERT INTO shift_templates (name, time_zone, kind, created_by, workspace_id) VALUES ($1, $2, $3, $4, $5) RETURNING id::text`, [t.name, t.timeZone, t.kind, user.sub, ws]);
        created[t.key] = r.rows[0].id;
        await client.query(
          `INSERT INTO shift_template_versions (template_id, effective_from, start_time, end_time, work_days, created_by, workspace_id) VALUES ($1, $2, $3, $4, $5::smallint[], $6, $7)`,
          [r.rows[0].id, effectiveFrom, t.start, t.end, t.workDays, user.sub, ws],
        );
      }
      if (everyoneKey != null) {
        await client.query(`INSERT INTO shift_template_assignments (template_id, everyone, effective_from, created_by, workspace_id) VALUES ($1, TRUE, $2, $3, $4)`, [created[everyoneKey], effectiveFrom, user.sub, ws]);
      } else {
        for (const [dept, key] of Object.entries(teamMap)) {
          if (!created[String(key)]) continue;
          // The team id comes from the request: only teams of this company are assigned.
          await client.query(
            `INSERT INTO shift_template_assignments (template_id, department_id, effective_from, created_by, workspace_id)
             SELECT $1, d.id, $3, $4, $5 FROM departments d WHERE d.id::text = $2 AND d.workspace_id = $5`,
            [created[String(key)], dept, effectiveFrom, user.sub, ws],
          );
        }
      }
      const teamZones = body.teamZones && typeof body.teamZones === 'object' ? body.teamZones : {};
      for (const [dept, zone] of Object.entries(teamZones)) {
        if (zone == null || zone === '' || isValidZone(zone)) await client.query(`UPDATE departments SET time_zone = $2 WHERE id::text = $1 AND workspace_id = $3`, [dept, zone || null, ws]);
      }
      await client.query(`UPDATE public.workspace_settings SET working_hours_set_at = NOW() WHERE workspace_id = $1`, [ws]);
    });
    return ok({ ok: true, effectiveFrom, templates: created, report });
  } catch (e) {
    if (isMissingSchema(e)) return err(MIGRATION, 503);
    console.error('POST /api/working-hours error:', (e as any)?.message || e);
    return err((e as any)?.message?.startsWith('Unknown') ? (e as any).message : 'Couldn’t save working hours', 500);
  }
});

export const PUT = tenantRoute(async function PUT(req: NextRequest) {
  const user = await manager(req);
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  const zoneOrNull = body?.timeZone == null || body.timeZone === '' ? null : String(body.timeZone);
  if (zoneOrNull && !isValidZone(zoneOrNull)) return err('Unknown time zone', 400);
  try {
    if (body?.action === 'person-zone') {
      const r = await queryRows(`UPDATE public.profiles SET time_zone = $2 WHERE id::text = $1 AND workspace_id = $3 RETURNING id`, [String(body.employeeId || ''), zoneOrNull, wsId()]);
      return r.length ? ok({ ok: true }) : err('Person not found', 404);
    }
    if (body?.action === 'team-zone') {
      const r = await queryRows(`UPDATE departments SET time_zone = $2 WHERE id::text = $1 AND workspace_id = $3 RETURNING id`, [String(body.departmentId || ''), zoneOrNull, wsId()]);
      return r.length ? ok({ ok: true }) : err('Team not found', 404);
    }
    if (body?.action === 'template') {
      const wd = days(body.workDays);
      if (!HHMM.test(body.start) || !HHMM.test(body.end) || body.start === body.end || !wd.length) return err('Use times like 09:00 and 17:00 and pick work days', 400);
      const from = isDate(body.effectiveFrom) && body.effectiveFrom >= currentShiftDate() ? body.effectiveFrom : addDays(currentShiftDate(), 1);
      const r = await queryRows(
        `INSERT INTO shift_template_versions (template_id, effective_from, start_time, end_time, work_days, created_by, workspace_id)
         SELECT id, $2, $3, $4, $5::smallint[], $6, workspace_id FROM shift_templates WHERE id::text = $1 AND workspace_id = $7
         ON CONFLICT (template_id, effective_from) DO UPDATE SET start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time, work_days = EXCLUDED.work_days
         RETURNING id`,
        [String(body.templateId || ''), from, body.start, body.end, wd, user.sub, wsId()],
      );
      return r.length ? ok({ ok: true, effectiveFrom: from }) : err('Shift not found', 404);
    }
    return err('Unknown action', 400);
  } catch (e) {
    if (isMissingSchema(e)) return err(MIGRATION, 503);
    console.error('PUT /api/working-hours error:', (e as any)?.message || e);
    return err('Couldn’t save', 500);
  }
});

/**
 * Shift check: for people with at least 14 tracked days in the last 21, compare
 * their median real start with their scheduled start. Differences of 30
 * minutes or more are suggested fixes (never applied automatically).
 */
async function shiftCheck() {
  const end = addDays(currentShiftDate(), -1);
  const dates = Array.from({ length: 21 }, (_, i) => addDays(end, -i)).reverse();
  const [rows, people] = await Promise.all([Promise.all(dates.map((d) => getAllDailyRows(d))), trackedPeople()]);
  const ids = people.map((p) => p.id);
  const { shifts } = await effectiveShifts(ids, dates);
  const out: any[] = [];
  for (const p of people) {
    const diffs: number[] = [];
    const starts: number[] = [];
    dates.forEach((d, i) => {
      const row = rows[i].find((r: any) => String(r.id) === p.id);
      const tracked = (row?.segments || []).filter((s: any) => s.type === 'work' || s.type === 'idle');
      const s = shifts.get(p.id)?.get(d);
      if (!tracked.length || !s || s.kind !== 'shift' || !s.startUtc) return;
      const first = Math.min(...tracked.map((x: any) => x.startMinute));
      const at = getTimelineWindowForDate(d).start.getTime() + first * 60_000;
      diffs.push(Math.round((at - new Date(s.startUtc).getTime()) / 60000));
      starts.push(localOf(new Date(at), s.timeZone).minutes);
    });
    if (diffs.length < 14) continue;
    const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
    const diff = med(diffs);
    if (Math.abs(diff) < 30) continue;
    const sample = shifts.get(p.id)?.get(dates[dates.length - 1]);
    out.push({ id: p.id, name: p.name, department: p.department, days: diffs.length, medianDiffMin: diff, usualStartMin: med(starts), shiftZone: sample?.timeZone, scheduledStart: sample?.start || null });
  }
  return { from: dates[0], to: end, people: out.sort((a, b) => Math.abs(b.medianDiffMin) - Math.abs(a.medianDiffMin)) };
}
