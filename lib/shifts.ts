// Workspace day boundaries and time-zone helpers.
//
// Nothing here is hard-coded to a place. The workspace's time zone and report
// day (Settings → General → Working hours) are loaded with setWorkspaceShift():
// on the server from getSettings(), in the browser from /api/access/me. Until a
// workspace is set up, the only fallback is UTC with a 24-hour day.
// Loaded values are stored per workspace (see "per-workspace state" below).
//
// Zone changes keep history: each shift date uses the zone and report day that
// were in force on that date, so past reports never move.

import type { ShiftType } from './roles';
import {
  UTC,
  addDays as addDaysPure,
  isValidZone,
  localOf,
  workspaceZoneOn,
  zonedToUtc,
  type WorkspaceZoneEntry,
} from './shift-resolve';

export type TimeWindow = { startIso: string; endIso: string };
export type ShiftWindow = { start: Date; end: Date };

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const toMinutes = (hhmm: string) => {
  const m = HHMM.exec(hhmm || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
const fromMinutes = (min: number) => {
  const v = ((min % 1440) + 1440) % 1440;
  return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
};

// ---------------------------------------------------------------- per-workspace state
// The loaded shift settings are kept per workspace (never one process-wide
// value), so two companies served at the same time each see their own zone,
// report day and history. The workspace comes from a resolver registered by
// lib/tenant-context (server). In the browser, or before that module is loaded,
// everything uses the default workspace key, which matches the single
// workspace that exists today.

type ShiftState = {
  zone: string;
  history: WorkspaceZoneEntry[];
  shiftStart: string;
  shiftEnd: string;
  workDays: number[];
  weekStart: 0 | 1 | 6;
};

const DEFAULT_STATE_KEY = '00000000-0000-0000-0000-000000000001';
// UTC with a 24-hour day until a workspace is set up (never a hard-coded zone).
const freshState = (): ShiftState => ({ zone: UTC, history: [], shiftStart: '00:00', shiftEnd: '00:00', workDays: [1, 2, 3, 4, 5], weekStart: 1 });
const FALLBACK_STATE: Readonly<ShiftState> = Object.freeze(freshState());
const STATES = new Map<string, ShiftState>();
let resolveWorkspace: () => string = () => DEFAULT_STATE_KEY;

/** Called by lib/tenant-context so this browser-safe module can follow the tenant context. */
export function registerWorkspaceResolver(fn: () => string) {
  resolveWorkspace = fn;
}

/** The shift state of the current workspace (read-only; defaults until setWorkspaceShift runs for it). */
function state(): Readonly<ShiftState> {
  return STATES.get(resolveWorkspace()) || FALLBACK_STATE;
}

/** Test helper: forget every workspace's loaded shift. */
export function clearWorkspaceShifts() {
  STATES.clear();
}

// Compatibility mirrors of the LAST loaded values (any workspace). `let`
// exports are live bindings read by client components, where there is only
// ever one workspace. Server code must use the getters below instead.
// Phase 7.1: move the remaining server readers (lib/reports-handler.ts,
// lib/workforce.ts, app/api/schedule/route.ts) to the getters.
export let SHIFT_START = '00:00';
export let SHIFT_END = '00:00';
export let WORK_DAYS: number[] = [1, 2, 3, 4, 5];
/** First day of the week (0 Sun, 1 Mon, 6 Sat), from Settings. */
export let WEEK_START: 0 | 1 | 6 = 1;
export let TRACKING_WINDOW_START_HOUR = 0;
export let TRACKING_WINDOW_END_HOUR = 0;
export let AUTO_CHECKOUT_HOUR = 1;

/** The workspace time zone in force today (UTC until the workspace is set up). */
export const workspaceTimeZone = () => state().zone;
/** Current workspace's report day start/end, work days and week start. */
export const workspaceShiftStart = () => state().shiftStart;
export const workspaceShiftEnd = () => state().shiftEnd;
export const workspaceWorkDays = () => [...state().workDays];
export const workspaceWeekStart = () => state().weekStart;

export type WorkspaceShift = {
  shiftStart?: string; shiftEnd?: string; timezone?: string; workDays?: number[]; weekStart?: number;
  zoneHistory?: Array<{ effectiveFrom: string; timeZone: string; dayStart: string; dayEnd: string }>;
};

/** Load the current workspace's zone, report day, work days and zone history. */
export function setWorkspaceShift(s: WorkspaceShift | null | undefined) {
  if (!s) return;
  const ws = resolveWorkspace();
  const prev = STATES.get(ws) || freshState();
  const next: ShiftState = { ...prev };
  if (Array.isArray(s.zoneHistory)) {
    next.history = s.zoneHistory.filter((h) => isValidZone(h.timeZone) && HHMM.test(h.dayStart) && HHMM.test(h.dayEnd));
  }
  const start = toMinutes(String(s.shiftStart || ''));
  const end = toMinutes(String(s.shiftEnd || ''));
  if (Number.isFinite(start) && Number.isFinite(end)) {
    next.shiftStart = fromMinutes(start);
    next.shiftEnd = fromMinutes(end);
  }
  if (isValidZone(s.timezone)) next.zone = s.timezone;
  if (s.weekStart === 0 || s.weekStart === 1 || s.weekStart === 6) next.weekStart = s.weekStart;
  if (Array.isArray(s.workDays) && s.workDays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) next.workDays = [...s.workDays];
  STATES.set(ws, next);
  // Mirrors (see above).
  SHIFT_START = next.shiftStart;
  SHIFT_END = next.shiftEnd;
  WORK_DAYS = [...next.workDays];
  WEEK_START = next.weekStart;
  if (Number.isFinite(start) && Number.isFinite(end)) {
    TRACKING_WINDOW_START_HOUR = Math.floor(start / 60);
    TRACKING_WINDOW_END_HOUR = Math.floor(end / 60);
    AUTO_CHECKOUT_HOUR = (TRACKING_WINDOW_END_HOUR + 1) % 24;
  }
}

/** Zone and report day in force on a shift date (history first, then today's values). */
export function dayRule(date: string) {
  const st = state();
  if (st.history.length) {
    const h = workspaceZoneOn({ zones: st.history }, date);
    if (h.effectiveFrom !== '1970-01-01') return { timeZone: h.timeZone, start: h.dayStart, end: h.dayEnd };
  }
  return { timeZone: st.zone, start: st.shiftStart, end: st.shiftEnd };
}

export function addDays(date: string, days: number) {
  return addDaysPure(date, days);
}

export function zonedDateTimeToUtc(date: string, time: string, timeZone: string) {
  return zonedToUtc(date, time.slice(0, 5), timeZone);
}

export function getLocalDateInTimeZone(date: Date, timeZone: string) {
  return localOf(date, timeZone).date;
}

export function isValidTimeZone(value: string) {
  return isValidZone(value);
}

/** Start/end of a span that starts on `date` at `start` and ends at `end` (next day when end <= start). */
export function shiftSpan(date: string, start: string, end: string, timeZone: string = state().zone) {
  const s = zonedToUtc(date, start, timeZone);
  const e = zonedToUtc(toMinutes(end) <= toMinutes(start) ? addDays(date, 1) : date, end, timeZone);
  return { start: s, end: e };
}

/**
 * The report window of a shift date, in the zone in force on that date.
 * The second argument is ignored (kept so older callers still compile):
 * a date's window always follows the workspace history.
 */
export function getTimelineWindowForDate(date: string, _timeZone?: string) {
  const r = dayRule(date);
  const { start, end } = shiftSpan(date, r.start, r.end, r.timeZone);
  return { start, end, startIso: start.toISOString(), endIso: end.toISOString() };
}

/** Shift date a moment belongs to: the latest date whose report window has started. */
export function currentShiftDate(at: Date = new Date()) {
  const local = localOf(at, dayRule(localOf(at, state().zone).date).timeZone).date;
  for (const d of [addDays(local, 1), local, addDays(local, -1)]) {
    if (getTimelineWindowForDate(d).start <= at) return d;
  }
  return addDays(local, -2);
}

/** Older name: the window date for "now" (startHour/zone ignored; follows the workspace). */
export function getWindowDateInTimeZone(date: Date, _startHour?: number, _timeZone?: string) {
  return currentShiftDate(date);
}

/** Older name used by the client views: same as the shift date. */
export function getShiftDateInTimeZone(date: Date, _timeZone?: string) {
  return currentShiftDate(date);
}

/** Minutes in a date's report window (e.g. 900 for 16:00 → 07:00). */
export function windowMinutes(date?: string) {
  const r = date ? dayRule(date) : { start: state().shiftStart, end: state().shiftEnd };
  const len = toMinutes(r.end) - toMinutes(r.start);
  return len > 0 ? len : len + 1440;
}

/** Hourly cells the window covers. */
export function windowHours(date?: string) {
  return Math.ceil(windowMinutes(date) / 60);
}

/** Short hour labels for the window cells: 4P, 5P … (12-hour) or 16, 17 … (24-hour). */
export function windowHourLabels(date?: string, clock24 = false) {
  const r = date ? dayRule(date) : { start: state().shiftStart };
  const start = Math.floor(toMinutes(r.start) / 60);
  return Array.from({ length: windowHours(date) }, (_, i) => {
    const h = (start + i) % 24;
    return clock24 ? String(h).padStart(2, '0') : `${h % 12 === 0 ? 12 : h % 12}${h < 12 ? 'A' : 'P'}`;
  });
}

export const dayOfWeek = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();

/** First day of the workspace week containing `date`. */
export const weekStartDate = (date: string) => addDays(date, -((dayOfWeek(date) - state().weekStart + 7) % 7));
export const isWorkDay = (date: string) => state().workDays.includes(dayOfWeek(date));

// Sessions are closed automatically one hour after the report window ends.
const AUTO_CHECKOUT_GRACE_MIN = 60;

export function getTimelineAutoCheckoutCutoffForDate(date: string, _timeZone?: string) {
  return new Date(getTimelineWindowForDate(date).end.getTime() + AUTO_CHECKOUT_GRACE_MIN * 60_000);
}

/** Auto check-out moment for a session that started at `timestamp`. */
export function getAutoCheckoutCutoffForTimestamp(timestamp: string | Date, _timeZone?: string) {
  return getTimelineAutoCheckoutCutoffForDate(currentShiftDate(new Date(timestamp)));
}

/** True between the auto check-out cutoff and the next window start (no tracking expected). */
export function isWithinForcedCheckoutWindow(date: Date, _timeZone?: string) {
  const d = currentShiftDate(date);
  const cutoff = getTimelineAutoCheckoutCutoffForDate(d);
  const next = getTimelineWindowForDate(addDays(d, 1)).start;
  return date >= cutoff && date < next;
}

/** Shift dates that overlap a UTC range (with a day of margin each side). */
export function getBusinessShiftDatesForUtcRange(start: Date, end: Date) {
  const dates = new Set<string>();
  for (const anchor of [start, end]) {
    if (Number.isNaN(anchor.getTime())) continue;
    const d = currentShiftDate(anchor);
    dates.add(addDays(d, -1)); dates.add(d); dates.add(addDays(d, 1));
  }
  return [...dates].sort();
}

export function getUtcRangeForLocalDate(date: string, timeZone: string) {
  const start = zonedToUtc(date, '00:00', timeZone);
  const end = zonedToUtc(addDays(date, 1), '00:00', timeZone);
  return { start, end, startIso: start.toISOString(), endIso: end.toISOString() };
}

// ---------------------------------------------------------------- client shift parts
// A client assignment covers the whole shift, or its first or second half.
// Windows are cut from a resolved shift span (see lib/workforce clientShiftWindows);
// these helpers only split a span and test membership.

export function splitShiftWindow(span: ShiftWindow, shiftType: ShiftType | string | null | undefined): ShiftWindow[] {
  const mid = new Date(Math.round((span.start.getTime() + span.end.getTime()) / 2 / 60_000) * 60_000);
  if (shiftType === 'first_half') return [{ start: span.start, end: mid }];
  if (shiftType === 'second_half') return [{ start: mid, end: span.end }];
  return [span];
}

/** "Full shift", "First half of the shift", "Second half of the shift". */
export function getClientShiftLabel(shiftType: ShiftType | string, _timeZone?: string, _anchor?: Date) {
  if (shiftType === 'first_half') return 'First half of the shift';
  if (shiftType === 'second_half') return 'Second half of the shift';
  return 'Full shift';
}

/** Fallback when no person is known: the report window of the date, split by shift part. */
export function getShiftWindowsForDate(date: string, shiftType: ShiftType): ShiftWindow[] {
  const w = getTimelineWindowForDate(date);
  return splitShiftWindow({ start: w.start, end: w.end }, shiftType);
}

export function getShiftRangeForDate(date: string, shiftType: ShiftType) {
  const windows = getShiftWindowsForDate(date, shiftType);
  const start = new Date(Math.min(...windows.map((w) => w.start.getTime())));
  const end = new Date(Math.max(...windows.map((w) => w.end.getTime())));
  return { start, end, startIso: start.toISOString(), endIso: end.toISOString() };
}

export function isTimestampWithinShiftWindows(timestamp: string | Date, windows: ShiftWindow[]) {
  const value = new Date(timestamp).getTime();
  return windows.some((w) => value >= w.start.getTime() && value < w.end.getTime());
}
