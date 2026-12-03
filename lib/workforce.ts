// Workforce (Phase 4): schedules, attendance and project time.
// Every hour figure comes from the same daily report the Timeline and the
// employee portal use (getAllDailyRows), so the numbers agree everywhere.

import { queryRows, wsId } from './db';
import { getAccess, isMissingSchema } from './access';
import { getAllDailyRows } from './reports-handler';
import { AGENT_TRACKED_ROLES, normalizeRole } from './roles';
import type { ModuleKey, Op } from './access-model';
import { getSettings } from './settings';
import {
  SHIFT_END,
  SHIFT_START,
  WORK_DAYS,
  addDays,
  dayOfWeek,
  getTimelineWindowForDate,
  splitShiftWindow,
  weekStartDate,
  type ShiftWindow,
} from './shifts';
import { resolveShift, type ClientHours, type DayChange, type PersonContext, type ResolvedShift, type ShiftContext } from './shift-resolve';

export const WORKFORCE_MIGRATION_NEEDED = 'Run migrations/20261205_workforce.sql on the database first.';
export const LATE_GRACE_MIN = 10;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Superadmin, or the role's effective permissions include `op` on `module`. */
export async function canDo(userId: string, role: unknown, module: ModuleKey, op: Op) {
  if (normalizeRole(role) === 'superadmin') return true;
  const access = await getAccess(userId, role);
  return (access.permissions[module] || '').includes(op);
}

export type Person = { id: string; name: string; email: string; role: string; department: string | null; shiftType: string | null };

/** Active people the desktop agent tracks (the people who have shifts and pay). */
export async function trackedPeople(): Promise<Person[]> {
  const rows = await queryRows(
    `SELECT p.id, p.full_name AS name, p.email, p.role, p.shift_type, d.name AS department
       FROM public.profiles p LEFT JOIN departments d ON d.id = p.department_id AND d.workspace_id = p.workspace_id
      WHERE p.workspace_id = $2 AND p.role = ANY($1::text[]) AND COALESCE(p.account_status, 'active') = 'active'
      ORDER BY p.full_name`,
    [AGENT_TRACKED_ROLES, wsId()],
  );
  return rows.map((r: any) => ({ id: String(r.id), name: r.name || r.email, email: r.email, role: r.role, department: r.department || null, shiftType: r.shift_type || null }));
}

// ---------------------------------------------------------------- schedule

export type DayShift = {
  kind: 'shift' | 'off' | 'leave';
  /** HH:MM in `timeZone`. */
  start: string | null;
  end: string | null;
  /** Zone the hours are written in (template zone, the person's zone, or the workspace zone). */
  timeZone: string;
  startUtc: string | null;
  endUtc: string | null;
  overnight: boolean;
  /** Where the person sits. */
  personZone: string;
  templateId: string | null;
  templateName: string | null;
  source: ResolvedShift['source'];
  excused: boolean;
  note: string | null;
  /** The client whose hours these are ("Follow client hours"). */
  clientId: string | null;
  clientName: string | null;
};

const toDayShift = (r: ResolvedShift): DayShift => ({
  kind: r.kind, start: r.start, end: r.end, timeZone: r.timeZone,
  startUtc: r.startUtc ? r.startUtc.toISOString() : null, endUtc: r.endUtc ? r.endUtc.toISOString() : null,
  overnight: r.overnight, personZone: r.personZone, templateId: r.templateId, templateName: r.templateName,
  source: r.source, excused: r.excused, note: r.note,
  clientId: r.clientId ?? null, clientName: r.clientName ?? null,
});

/** Workspace-wide inputs for resolveShift (templates, assignments, zones). */
export async function loadShiftContext(): Promise<{ ctx: ShiftContext; migrated: boolean }> {
  const settings = await getSettings();
  const ctx: ShiftContext = {
    zones: settings.zoneHistory,
    defaultHours: { start: SHIFT_START, end: SHIFT_END, workDays: WORK_DAYS },
    templates: new Map(),
    assignments: [],
    departmentZones: new Map(),
  };
  try {
    // Phase 7.1: only this company's templates and assignments. (Before this, an "everyone"
    // template of another company would have applied to these people.)
    const ws = wsId();
    const [templates, versions, assignments, depts] = await Promise.all([
      // Archived templates are hidden in the UI but still apply to the days they were assigned.
      queryRows(`SELECT id::text, name, time_zone FROM shift_templates WHERE workspace_id = $1`, [ws]),
      queryRows(`SELECT template_id::text, effective_from::text, start_time, end_time, work_days FROM shift_template_versions WHERE workspace_id = $1`, [ws]),
      queryRows(`SELECT template_id::text, employee_id::text, department_id::text, everyone, effective_from::text FROM shift_template_assignments WHERE workspace_id = $1`, [ws]),
      queryRows(`SELECT id::text, time_zone FROM departments WHERE workspace_id = $1`, [ws]),
    ]);
    for (const t of templates) ctx.templates.set(t.id, { id: t.id, name: t.name, timeZone: t.time_zone, versions: [] });
    for (const v of versions) ctx.templates.get(v.template_id)?.versions.push({ effectiveFrom: v.effective_from, start: v.start_time, end: v.end_time, workDays: (v.work_days || []).map(Number) });
    ctx.assignments = assignments.filter((a: any) => ctx.templates.has(a.template_id)).map((a: any) => ({
      templateId: a.template_id, employeeId: a.employee_id, departmentId: a.department_id, everyone: !!a.everyone, effectiveFrom: a.effective_from,
    }));
    ctx.departmentZones = new Map(depts.map((d: any) => [d.id, d.time_zone || null]));
    return { ctx, migrated: true };
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
    return { ctx, migrated: false };
  }
}

/**
 * The shift each person works on each date, from resolveShift (see
 * lib/shift-resolve.ts for the order: day change, person template, weekly
 * schedule, team template, everyone template, workspace default).
 */
export async function effectiveShifts(ids: string[], dates: string[], _unused?: unknown) {
  const out = new Map<string, Map<string, DayShift>>();
  if (!ids.length || !dates.length) return { shifts: out, migrated: true };
  let migrated = true;
  let dayRows: any[] = [];
  try {
    dayRows = await queryRows(
      `SELECT employee_id::text AS id, work_date::text AS date, kind, start_time, end_time, time_zone, excused, note
         FROM shift_assignments WHERE workspace_id = $3 AND employee_id = ANY($1::uuid[]) AND work_date = ANY($2::date[])`,
      [ids, dates, wsId()],
    );
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
    migrated = false;
  }
  const [{ ctx, migrated: m2 }, weeklyRows, people, followed] = await Promise.all([
    loadShiftContext(),
    queryRows(`SELECT employee_id::text AS id, schedule FROM timeline_employee_config WHERE workspace_id = $2 AND employee_id = ANY($1::uuid[])`, [ids, wsId()]).catch(() => [] as any[]),
    queryRows(`SELECT id::text, department_id::text, time_zone FROM public.profiles WHERE workspace_id = $2 AND id = ANY($1::uuid[])`, [ids, wsId()]).catch(() => [] as any[]),
    followedClientHours(ids),
  ]);
  const weekly = new Map<string, any[]>(weeklyRows.map((r: any) => [r.id, Array.isArray(r.schedule) ? r.schedule : []]));
  const prof = new Map<string, any>(people.map((r: any) => [r.id, r]));
  const changes = new Map<string, Map<string, DayChange>>();
  for (const r of dayRows) {
    if (!changes.has(r.id)) changes.set(r.id, new Map());
    changes.get(r.id)!.set(r.date, { kind: r.kind, start: r.start_time, end: r.end_time, timeZone: r.time_zone, excused: !!r.excused, note: r.note });
  }
  for (const id of ids) {
    const person: PersonContext = {
      id, departmentId: prof.get(id)?.department_id || null, timeZone: prof.get(id)?.time_zone || null,
      weekly: weekly.get(id) || null, changes: changes.get(id), clientHours: followed.get(id) || null,
    };
    out.set(id, new Map(dates.map((d) => [d, toDayShift(resolveShift(ctx, person, d))])));
  }
  return { shifts: out, migrated: migrated && m2 };
}

/** "Follow client hours": the client hours each person follows (empty before the Clients migration). */
export async function followedClientHours(ids: string[]): Promise<Map<string, ClientHours>> {
  const out = new Map<string, ClientHours>();
  if (!ids.length) return out;
  try {
    const rows = await queryRows(
      `SELECT m.employee_id::text AS employee_id, m.follow_from::text AS follow_from, c.id::text AS client_id, c.name,
              v.effective_from::text AS effective_from, v.time_zone, v.start_time, v.end_time, v.work_days
         FROM client_members m
         JOIN clients c ON c.id = m.client_id AND c.workspace_id = m.workspace_id AND c.status <> 'archived'
         JOIN client_hours_versions v ON v.client_id = c.id AND v.workspace_id = m.workspace_id
        WHERE m.workspace_id = $2 AND m.follow_hours AND m.employee_id = ANY($1::uuid[])`,
      [ids, wsId()],
    );
    for (const r of rows) {
      if (!out.has(r.employee_id)) out.set(r.employee_id, { clientId: r.client_id, name: r.name, from: r.follow_from, versions: [] });
      out.get(r.employee_id)!.versions.push({ effectiveFrom: r.effective_from, timeZone: r.time_zone, start: r.start_time, end: r.end_time, workDays: (r.work_days || []).map(Number) });
    }
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
  }
  return out;
}

/** Windows a client assignment covers on a date: the person's resolved shift, or its first / second half. */
export async function clientShiftWindows(employeeId: string, date: string, shiftType: string | null | undefined): Promise<ShiftWindow[]> {
  const { shifts } = await effectiveShifts([employeeId], [date]);
  const s = shifts.get(employeeId)?.get(date);
  if (!s || s.kind !== 'shift' || !s.startUtc || !s.endUtc) return [];
  return splitShiftWindow({ start: new Date(s.startUtc), end: new Date(s.endUtc) }, shiftType);
}

export const weekDates = (start: string) => Array.from({ length: 7 }, (_, i) => addDays(start, i));

/** Monday of the week containing `date`. */
export function mondayOf(date: string) {
  // Name kept for older callers: the week starts on the workspace's week start day.
  return weekStartDate(date);
}

// ---------------------------------------------------------------- attendance

export type Attendance = {
  status: 'On time' | 'Late' | 'Left early' | 'Absent' | 'Day off' | 'On leave' | 'Upcoming' | 'In progress';
  tone: 'g' | 'a' | 'r' | 'n' | 'b' | 'vv';
  checkIn: string | null;   // ISO
  checkOut: string | null;  // ISO
  lateMin: number;
  earlyMin: number;
  workedMin: number;
  breakMin: number;
  adherencePct: number | null;
  live: boolean;
};

type Seg = { type: string; startMinute: number; endMinute: number };

/** Tracked minutes [start,end) on the workspace window's minute scale, by kind. */
function trackedIn(segs: Seg[], from: number, to: number) {
  let on = 0;
  const cuts = [...new Set([from, to, ...segs.flatMap((s) => [s.startMinute, s.endMinute])])].filter((n) => n >= from && n <= to).sort((a, b) => a - b);
  for (let i = 1; i < cuts.length; i++) {
    const a = cuts[i - 1], b = cuts[i];
    if (segs.some((s) => s.startMinute < b && s.endMinute > a && s.type !== 'offline')) on += b - a;
  }
  return on;
}

/**
 * Attendance for one person on one shift date, judged against their shift.
 * `row` is their daily report row (undefined when nothing was tracked).
 */
export function attendanceOf(date: string, shift: DayShift, row: any, now = new Date()): Attendance {
  const segs: Seg[] = Array.isArray(row?.segments) ? row.segments : [];
  const tracked = segs.filter((s) => s.type === 'work' || s.type === 'idle');
  const workedMin = Math.round(Number(row?.total_seconds || 0) / 60);
  const breakMin = Math.round(segs.filter((s) => s.type === 'break').reduce((a, s) => a + (s.endMinute - s.startMinute), 0));
  const base = getTimelineWindowForDate(date).start.getTime();
  const first = tracked.length ? Math.min(...tracked.map((s) => s.startMinute)) : null;
  const last = tracked.length ? Math.max(...tracked.map((s) => s.endMinute)) : null;
  const checkIn = first == null ? null : new Date(base + first * 60_000).toISOString();
  const checkOut = last == null ? null : new Date(base + last * 60_000).toISOString();
  const status = String(row?.current_status || 'offline');
  const live = status === 'working' || status === 'idle' || status === 'on_break';
  const blank = { checkIn, checkOut, lateMin: 0, earlyMin: 0, workedMin, breakMin, adherencePct: null, live };

  if (shift.kind === 'leave') return { ...blank, status: 'On leave', tone: 'vv' };
  if (shift.kind === 'off' || !shift.start || !shift.end) return { ...blank, status: 'Day off', tone: 'n' };

  if (!shift.startUtc || !shift.endUtc) return { ...blank, status: 'Day off', tone: 'n' };
  const span = { start: new Date(shift.startUtc), end: new Date(shift.endUtc) };
  if (now < span.start && first == null) return { ...blank, status: 'Upcoming', tone: 'n' };
  if (first == null) {
    return now < span.end
      ? { ...blank, status: 'Late', tone: 'a', lateMin: Math.round((now.getTime() - span.start.getTime()) / 60000) }
      : { ...blank, status: 'Absent', tone: 'r' };
  }
  const sFrom = Math.round((span.start.getTime() - base) / 60000);
  const sTo = Math.round((Math.min(span.end.getTime(), now.getTime()) - base) / 60000);
  const scheduled = Math.max(1, Math.round((span.end.getTime() - span.start.getTime()) / 60000));
  const elapsed = Math.max(0, sTo - sFrom);
  const adherencePct = elapsed > 0 ? Math.round((trackedIn(segs, sFrom, sTo) / elapsed) * 100) : null;
  const lateMin = Math.max(0, Math.round((new Date(checkIn!).getTime() - span.start.getTime()) / 60000));
  const ended = now >= span.end;
  const earlyMin = ended && !live ? Math.max(0, Math.round((span.end.getTime() - new Date(checkOut!).getTime()) / 60000)) : 0;
  void scheduled;
  if (lateMin > LATE_GRACE_MIN && !shift.excused) return { ...blank, status: 'Late', tone: 'a', lateMin, earlyMin, adherencePct };
  if (earlyMin > LATE_GRACE_MIN && !shift.excused) return { ...blank, status: 'Left early', tone: 'a', lateMin, earlyMin, adherencePct };
  if (!ended && live) return { ...blank, status: 'In progress', tone: 'b', lateMin, earlyMin, adherencePct };
  return { ...blank, status: 'On time', tone: 'g', lateMin, earlyMin, adherencePct };
}

/** Every date from start to end, inclusive (at most 62). */
export function datesBetween(start: string, end: string) {
  const out: string[] = [];
  for (let d = start; d <= end && out.length < 62; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------------------------------------------------------------- projects

export type ProjectRule = { id: string; name: string; apps: string[] };

const norm = (s: string) => s.toLowerCase().replace(/\.exe$/, '').trim();

/** Does an app name (from a work segment) match any of the rule's app names or keywords? */
export function appMatches(app: string, patterns: string[]) {
  const a = norm(app || '');
  return !!a && patterns.some((p) => {
    const q = norm(p);
    return !!q && (a === q || a.includes(q));
  });
}

/**
 * Minutes per project, task and person over a date range, from tracked work
 * segments. A segment counts once, for the first project (and task) it matches.
 */
export async function projectTime(
  projects: Array<ProjectRule & { members: string[]; tasks: ProjectRule[] }>,
  start: string,
  end: string,
) {
  const dates = datesBetween(start, end);
  const dayRows = await Promise.all(dates.map((d) => getAllDailyRows(d)));
  const result = new Map<string, { total: number; tasks: Map<string, number>; people: Map<string, number>; unassigned: number }>();
  for (const p of projects) result.set(p.id, { total: 0, tasks: new Map(), people: new Map(), unassigned: 0 });
  const apps = new Map<string, number>();
  for (const rows of dayRows) {
    for (const row of rows) {
      for (const s of row.segments || []) {
        if (s.type !== 'work') continue;
        const min = Math.max(0, Number(s.endMinute) - Number(s.startMinute));
        const app = String(s.project || '');
        if (!min || !app) continue;
        apps.set(app, (apps.get(app) || 0) + min);
        const pj = projects.find((p) => (!p.members.length || p.members.includes(String(row.id))) && appMatches(app, p.apps));
        if (!pj) continue;
        const acc = result.get(pj.id)!;
        acc.total += min;
        acc.people.set(String(row.id), (acc.people.get(String(row.id)) || 0) + min);
        const task = pj.tasks.find((t) => appMatches(app, t.apps));
        if (task) acc.tasks.set(task.id, (acc.tasks.get(task.id) || 0) + min);
        else acc.unassigned += min;
      }
    }
  }
  const topApps = [...apps.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([name, min]) => ({ name, min: Math.round(min) }));
  return { result, topApps };
}
