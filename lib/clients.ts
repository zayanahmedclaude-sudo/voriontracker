// Clients (HourKeepr Phase 5): client accounts, their working hours and time
// zone, assigned staff, portal users, hours per client and invoices.
// Every hour figure comes from the same daily report the Timeline uses
// (getAllDailyRows), and project time from the Projects rules, so the
// numbers agree everywhere. Rates live on the client, never on people.

import { queryRows, wsId } from './db';
import { isMissingSchema } from './access';
import { addDays, getTimelineWindowForDate } from './shifts';
import { datesBetween, projectTime, trackedPeople } from './workforce';
import { getAllDailyRows } from './reports-handler';
import { dayOfWeek, isValidZone, localOf, spanOf } from './shift-resolve';

export const CLIENTS_MIGRATION_NEEDED = 'Run migrations/20261208_clients.sql on the database first.';
export const DEFAULT_CLIENT_HOURS = { timeZone: 'America/New_York', start: '09:00', end: '17:00', workDays: [1, 2, 3, 4, 5] };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export type ClientContact = { name: string; email: string; phone: string };
export type HoursVersion = { effectiveFrom: string; timeZone: string; start: string; end: string; workDays: number[] };
export type ClientRow = {
  id: string;
  name: string;
  status: 'active' | 'paused' | 'archived';
  contacts: ClientContact[];
  timeZone: string;
  billRate: number;
  currency: string;
  billBasis: 'tracked' | 'projects';
  portalEnabled: boolean;
  shareScreenshots: boolean;
  notes: string | null;
  createdAt: string;
  versions: HoursVersion[];
  members: Array<{ id: string; name: string; follow: boolean; followFrom: string | null }>;
  users: Array<{ id: string; name: string; email: string }>;
  projects: Array<{ id: string; name: string }>;
};

/** Hours in force on a date (latest effective_from <= date), or the defaults. */
export function hoursOn(versions: HoursVersion[], date: string): HoursVersion {
  const hit = [...versions].sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1)).find((v) => v.effectiveFrom <= date && isValidZone(v.timeZone));
  return hit || { effectiveFrom: '2000-01-01', ...DEFAULT_CLIENT_HOURS };
}

/** Today's date in the client's zone (the date new hours and "follow" take effect). */
export const clientToday = (zone: string, at = new Date()) => localOf(at, isValidZone(zone) ? zone : 'UTC').date;

export function cleanContacts(v: unknown): ClientContact[] {
  const list = Array.isArray(v) ? v : [];
  return list.slice(0, 10).map((c: any) => ({
    name: String(c?.name ?? '').trim().slice(0, 120),
    email: String(c?.email ?? '').trim().slice(0, 200),
    phone: String(c?.phone ?? '').trim().slice(0, 40),
  })).filter((c) => c.name || c.email || c.phone);
}

export function cleanHours(v: any): Omit<HoursVersion, 'effectiveFrom'> | string {
  const timeZone = String(v?.timeZone ?? '').trim();
  const start = String(v?.start ?? '').trim();
  const end = String(v?.end ?? '').trim();
  const raw: unknown[] = Array.isArray(v?.workDays) ? v.workDays : String(v?.workDays ?? '').split(',');
  const workDays: number[] = [...new Set(raw.filter((x) => String(x ?? '').trim() !== '').map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
  if (!isValidZone(timeZone)) return 'Pick a valid time zone';
  if (!HHMM.test(start) || !HHMM.test(end)) return 'Hours must be HH:MM';
  if (start === end) return 'Start and end can’t be the same';
  if (!workDays.length) return 'Pick at least one working day';
  return { timeZone, start, end, workDays };
}

/** Every client (or the given ones) with hours, staff, portal users and projects. Throws a missing-schema error before the migration. */
export async function loadClients(ids?: string[]): Promise<ClientRow[]> {
  const where = ids ? 'AND c.id = ANY($2::uuid[])' : '';
  const args = ids ? [wsId(), ids] : [wsId()];
  const [clients, versions, members, users, projects] = await Promise.all([
    queryRows(`SELECT c.id::text, c.name, c.status, c.contacts, c.time_zone, c.bill_rate::float8 AS bill_rate, c.currency, c.bill_basis,
                      c.portal_enabled, c.share_screenshots, c.notes, c.created_at
                 FROM clients c WHERE c.workspace_id = $1 ${where} ORDER BY lower(c.name)`, args),
    queryRows(`SELECT v.client_id::text, v.effective_from::text, v.time_zone, v.start_time, v.end_time, v.work_days
                 FROM client_hours_versions v JOIN clients c ON c.id = v.client_id WHERE c.workspace_id = $1 ${where}`, args),
    queryRows(`SELECT m.client_id::text, m.employee_id::text, m.follow_hours, m.follow_from::text, COALESCE(p.full_name, p.email) AS name
                 FROM client_members m JOIN clients c ON c.id = m.client_id JOIN public.profiles p ON p.id = m.employee_id WHERE c.workspace_id = $1 ${where}
                ORDER BY 5`, args),
    queryRows(`SELECT u.client_id::text, u.user_id::text, COALESCE(p.full_name, p.email) AS name, p.email
                 FROM client_users u JOIN clients c ON c.id = u.client_id JOIN public.profiles p ON p.id = u.user_id WHERE c.workspace_id = $1 ${where}
                ORDER BY 3`, args),
    queryRows(`SELECT p.client_id::text, p.id::text, p.name FROM projects p JOIN clients c ON c.id = p.client_id AND NOT p.archived WHERE c.workspace_id = $1 ${where} ORDER BY p.created_at`, args),
  ]);
  return clients.map((c: any) => ({
    id: c.id, name: c.name, status: c.status, contacts: cleanContacts(c.contacts), timeZone: c.time_zone,
    billRate: Number(c.bill_rate || 0), currency: c.currency, billBasis: c.bill_basis, portalEnabled: !!c.portal_enabled,
    shareScreenshots: !!c.share_screenshots, notes: c.notes, createdAt: c.created_at,
    versions: versions.filter((v: any) => v.client_id === c.id).map((v: any) => ({
      effectiveFrom: v.effective_from, timeZone: v.time_zone, start: v.start_time, end: v.end_time, workDays: (v.work_days || []).map(Number),
    })),
    members: members.filter((m: any) => m.client_id === c.id).map((m: any) => ({ id: m.employee_id, name: m.name, follow: !!m.follow_hours, followFrom: m.follow_from })),
    users: users.filter((u: any) => u.client_id === c.id).map((u: any) => ({ id: u.user_id, name: u.name, email: u.email })),
    projects: projects.filter((p: any) => p.client_id === c.id).map((p: any) => ({ id: p.id, name: p.name })),
  }));
}

/** The client account a client-role user belongs to (null when not linked, or the portal is off). */
export async function clientIdForUser(userId: string): Promise<{ id: string | null; migrated: boolean; portalOff?: boolean }> {
  try {
    const [row] = await queryRows(
      `SELECT c.id::text, c.portal_enabled, c.status FROM client_users u JOIN clients c ON c.id = u.client_id WHERE u.user_id = $1 AND c.workspace_id = $2`,
      [userId, wsId()],
    );
    if (!row) return { id: null, migrated: true };
    if (!row.portal_enabled || row.status === 'archived') return { id: null, migrated: true, portalOff: true };
    return { id: row.id, migrated: true };
  } catch (e) {
    if (isMissingSchema(e)) return { id: null, migrated: false };
    throw e;
  }
}

// ---------------------------------------------------------------- time

type Seg = { type: string; startMinute: number; endMinute: number };
export type Span = { start: number; end: number }; // epoch ms

/** Working windows of a client that overlap a workspace report day (client hours, client zone). */
export function clientWindows(versions: HoursVersion[], reportStart: Date, reportEnd: Date): Span[] {
  const out: Span[] = [];
  const zoneDate = (at: Date, z: string) => localOf(at, z).date;
  const zone = hoursOn(versions, '9999-12-31').timeZone;
  // Client dates that can overlap: the day before the report day starts (client zone) to the day it ends.
  for (let d = addDays(zoneDate(reportStart, zone), -1); d <= addDays(zoneDate(reportEnd, zone), 1); d = addDays(d, 1)) {
    const h = hoursOn(versions, d);
    if (!h.workDays.includes(dayOfWeek(d))) continue;
    const s = spanOf(d, h.start, h.end, h.timeZone);
    const a = Math.max(s.startUtc.getTime(), reportStart.getTime());
    const b = Math.min(s.endUtc.getTime(), reportEnd.getTime());
    if (b > a) out.push({ start: a, end: b });
  }
  return out;
}

const overlap = (a: Span, list: Span[]) => list.reduce((n, w) => n + Math.max(0, Math.min(a.end, w.end) - Math.max(a.start, w.start)), 0);

/** Clip a span to windows (pieces inside them). */
export const clip = (a: Span, list: Span[]) => list
  .map((w) => ({ start: Math.max(a.start, w.start), end: Math.min(a.end, w.end) }))
  .filter((x) => x.end > x.start);

export type ClientTime = {
  trackedMin: number;
  projectMin: number;
  billableMin: number;
  /** Tracked minutes per person, and per person per date. */
  people: Map<string, { min: number; days: Map<string, number> }>;
  days: Map<string, number>;
  projects: Array<{ id: string; name: string; min: number }>;
  projectPeople: Map<string, number>;
};

/**
 * Hours per client over shift dates [start, end] (at most 62 days).
 * Tracked time: a person assigned to one client counts in full for it (the
 * Timeline's worked time). A person shared by several clients counts only
 * inside each client's working hours, so nothing is billed twice.
 * Project time: Projects rules over every project; projects linked to the client add up.
 */
export async function clientTime(clients: ClientRow[], start: string, end: string, rowsByDate?: Map<string, any[]>) {
  const dates = datesBetween(start, end);
  const byDate = rowsByDate || new Map(await Promise.all(dates.map(async (d) => [d, await getAllDailyRows(d)] as [string, any[]])));
  const owners = new Map<string, number>();
  // Count every client a person is assigned to (all clients, not just the ones asked for).
  try {
    for (const r of await queryRows(`SELECT employee_id::text AS id, count(*)::int AS n FROM client_members m JOIN clients c ON c.id = m.client_id AND c.status <> 'archived' WHERE c.workspace_id = $1 GROUP BY 1`, [wsId()])) owners.set(r.id, r.n);
  } catch (e) { if (!isMissingSchema(e)) throw e; }

  const out = new Map<string, ClientTime>();
  for (const c of clients) {
    const t: ClientTime = { trackedMin: 0, projectMin: 0, billableMin: 0, people: new Map(), days: new Map(), projects: [], projectPeople: new Map() };
    const memberIds = new Set(c.members.map((m) => m.id));
    for (const d of dates) {
      const win = getTimelineWindowForDate(d);
      let windows: Span[] | null = null;
      for (const row of byDate.get(d) || []) {
        const id = String(row.id);
        if (!memberIds.has(id)) continue;
        let min: number;
        if ((owners.get(id) || 1) <= 1) {
          min = Number(row.total_seconds || 0) / 60;
        } else {
          windows ||= clientWindows(c.versions, win.start, win.end);
          const base = win.start.getTime();
          min = (row.segments || []).filter((s: Seg) => s.type === 'work' || s.type === 'idle')
            .reduce((n: number, s: Seg) => n + overlap({ start: base + s.startMinute * 60_000, end: base + s.endMinute * 60_000 }, windows!), 0) / 60_000;
        }
        if (!min) continue;
        const p = t.people.get(id) || { min: 0, days: new Map<string, number>() };
        p.min += min;
        p.days.set(d, (p.days.get(d) || 0) + min);
        t.people.set(id, p);
        t.days.set(d, (t.days.get(d) || 0) + min);
        t.trackedMin += min;
      }
    }
    out.set(c.id, t);
  }

  // Project time, with the same rules (and first-match order) as the Projects page.
  if (clients.some((c) => c.projects.length)) {
    const [projects, tasks] = await Promise.all([
      queryRows(`SELECT id::text, name, client_id::text, match_apps, member_ids::text[] AS member_ids FROM projects WHERE NOT archived AND workspace_id = $1 ORDER BY created_at`, [wsId()]),
      queryRows(`SELECT id::text, project_id::text, name, match_apps FROM project_tasks WHERE workspace_id = $1 ORDER BY created_at`, [wsId()]),
    ]);
    const rules = projects.map((p: any) => ({
      id: p.id, name: p.name, apps: p.match_apps || [], members: p.member_ids || [],
      tasks: tasks.filter((x: any) => x.project_id === p.id).map((x: any) => ({ id: x.id, name: x.name, apps: x.match_apps || [] })),
    }));
    const { result } = await projectTime(rules, start, end);
    for (const c of clients) {
      const t = out.get(c.id)!;
      for (const p of projects.filter((x: any) => x.client_id === c.id)) {
        const r = result.get(p.id);
        const min = r ? r.total : 0;
        t.projects.push({ id: p.id, name: p.name, min: Math.round(min) });
        t.projectMin += min;
        for (const [pid, m] of r?.people || []) t.projectPeople.set(pid, (t.projectPeople.get(pid) || 0) + m);
      }
    }
  }
  for (const c of clients) {
    const t = out.get(c.id)!;
    t.billableMin = c.billBasis === 'projects' ? t.projectMin : t.trackedMin;
  }
  return out;
}

export const amountFor = (minutes: number, rate: number) => Math.round((minutes / 60) * rate * 100) / 100;

/** Active people who can be assigned to a client (tracked by the desktop app). */
export const assignablePeople = trackedPeople;

// ---------------------------------------------------------------- portal scope

export type PortalScope =
  | { ok: true; clientId: string; preview: boolean }
  | { ok: false; status: number; error?: string; migrated?: boolean; linked?: boolean; portalOff?: boolean };

/**
 * Which client a portal request may read. A client-role user only ever gets
 * the one account they are linked to (any ?client= is ignored). Staff with
 * Clients → View may preview any client.
 */
export async function portalScope(user: { sub: string; role: string }, requested: string | null, canViewClients: boolean): Promise<PortalScope> {
  if (user.role === 'client') {
    const mine = await clientIdForUser(user.sub);
    if (!mine.migrated) return { ok: false, status: 200, migrated: false };
    if (!mine.id) return { ok: false, status: 200, linked: false, portalOff: !!mine.portalOff };
    return { ok: true, clientId: mine.id, preview: false };
  }
  if (!canViewClients) return { ok: false, status: 403, error: 'Your role can’t preview client portals' };
  try {
    const rows = await queryRows(`SELECT id::text FROM clients WHERE status <> 'archived' AND workspace_id = $1 ORDER BY lower(name)`, [wsId()]);
    const hit = rows.find((r: any) => r.id === requested) || rows[0];
    if (!hit) return { ok: false, status: 200, linked: false };
    return { ok: true, clientId: hit.id, preview: true };
  } catch (e) {
    if (isMissingSchema(e)) return { ok: false, status: 200, migrated: false };
    throw e;
  }
}

/** Working windows of a client across a range of shift dates (for screenshots and timelines). */
export function clientWindowsForDates(versions: HoursVersion[], dates: string[]): Span[] {
  const out: Span[] = [];
  for (const d of dates) {
    const w = getTimelineWindowForDate(d);
    out.push(...clientWindows(versions, w.start, w.end));
  }
  return out;
}
