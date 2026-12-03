// Server helpers for the employee portal (/me pages). Every number here comes
// from the same daily report the Timeline uses, scoped to the signed-in person.

import { getDailyReportData } from './reports-handler';
import { activityMinutes, hourlyHeatmap, type ActivitySegment } from './timeline-view';
import {
  workspaceTimeZone,
  addDays,
  currentShiftDate,
  weekStartDate,
  getTimelineWindowForDate,
  windowHours,
  windowMinutes,
} from './shifts';
import { isAgentTrackedRole, normalizeRole } from './roles';

export const PORTAL_MIGRATION_NEEDED = 'Run migrations/20261204_employee_requests.sql on the database first.';
export const TARGET_MINUTES = 540; // 9h a shift, as in the prototype

export const isPortalRole = (role: unknown) => isAgentTrackedRole(normalizeRole(role));

/** Shift date (YYYY-MM-DD) the current moment belongs to. */
export const todayShiftDate = () => currentShiftDate();

export type PortalDay = {
  date: string;
  startedAt: string | null;   // ISO, first tracked minute
  endedAt: string | null;     // ISO, last tracked minute
  inProgress: boolean;
  workedMin: number;
  idleMin: number;
  breakMin: number;
  breaks: number;
  longestStretchMin: number;  // longest run of tracked time without a break
  activityPct: number | null;
  screenshots: number;
  heat: string[];             // one cell per shift hour: work | idle | break | offline
  status: string;
  currentApp: string | null;
};

const emptyHeat = () => Array.from({ length: windowHours() }, () => 'offline');

export async function portalDay(userId: string, date: string): Promise<PortalDay> {
  const report = await getDailyReportData(date, { userSub: userId, isEmployee: true, isClient: false, summaryOnly: true });
  const row: any = (report.rows || []).find((r: any) => String(r.id) === String(userId));
  const window = getTimelineWindowForDate(date, workspaceTimeZone());
  const base = window.start.getTime();
  if (!row) {
    return { date, startedAt: null, endedAt: null, inProgress: false, workedMin: 0, idleMin: 0, breakMin: 0, breaks: 0, longestStretchMin: 0, activityPct: null, screenshots: 0, heat: emptyHeat(), status: 'offline', currentApp: null };
  }
  const segments: ActivitySegment[] = [...(row.segments || [])];
  // Same rule as the Timeline: idle evidence comes from 0% activity samples when
  // the attendance data has no idle segments of its own.
  if (!segments.some((s) => s.type === 'idle')) {
    segments.push(...(row.logs || [])
      .filter((l: any) => l.type === 'app' && l.activityPct === 0)
      .map((l: any) => ({ type: 'idle' as const, startMinute: l.startMinute, endMinute: l.endMinute })));
  }
  const totals = activityMinutes(segments);
  const tracked = segments.filter((s) => s.type === 'work' || s.type === 'idle');
  const first = tracked.length ? Math.min(...tracked.map((s) => s.startMinute)) : null;
  const last = tracked.length ? Math.max(...tracked.map((s) => s.endMinute)) : null;

  // Longest stretch without a break, minute by minute across the shift window.
  const len = windowMinutes();
  const minutes = new Array(len).fill(0);
  for (const s of tracked) for (let m = Math.max(0, Math.floor(s.startMinute)); m < Math.min(len, Math.ceil(s.endMinute)); m++) minutes[m] = 1;
  for (const s of segments) if (s.type === 'break') for (let m = Math.max(0, Math.floor(s.startMinute)); m < Math.min(len, Math.ceil(s.endMinute)); m++) minutes[m] = 0;
  let longest = 0; let run = 0;
  for (const v of minutes) { run = v ? run + 1 : 0; if (run > longest) longest = run; }

  const status = String(row.current_status || 'offline');
  const live = status === 'working' || status === 'idle' || status === 'on_break';
  return {
    date,
    startedAt: first == null ? null : new Date(base + first * 60_000).toISOString(),
    endedAt: last == null ? null : new Date(base + last * 60_000).toISOString(),
    inProgress: live && date === todayShiftDate(),
    workedMin: Math.round(Number(row.total_seconds || 0) / 60),
    idleMin: Math.round(totals.idle),
    breakMin: Math.round(totals.break),
    breaks: segments.filter((s) => s.type === 'break').length,
    longestStretchMin: longest,
    activityPct: row.avg_activity_pct == null ? null : Math.round(Number(row.avg_activity_pct)),
    screenshots: Number(row.screenshot_count || 0),
    heat: hourlyHeatmap(segments),
    status,
    currentApp: row.current_app || null,
  };
}

/** Seven shift days starting at `start` (oldest first). */
export async function portalWeek(userId: string, start: string) {
  const dates = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  const today = todayShiftDate();
  return Promise.all(dates.map((d) => (d > today ? Promise.resolve(null) : portalDay(userId, d))))
    .then((days) => days.map((d, i) => d || { date: dates[i], future: true }));
}

/** First day (workspace week start) of the week that contains `date`. */
export function weekStart(date: string) {
  return weekStartDate(date);
}

export const isIsoDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00Z'));
