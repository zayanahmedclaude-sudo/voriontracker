'use client';

// Shared bits for the employee portal pages (/me…).

import { windowHourLabels } from '@/lib/shifts';
import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { downloadText, toCsv } from '@/components/ui';
import { csvTimestamp, fmtClock, fmtDay, fmtTime, type LocalePrefs } from '@/lib/format';

/** Hour labels for the workspace report window of a date (12- or 24-hour). */
export const hourLabels = (date?: string, clock24 = false) => windowHourLabels(date, clock24);
export const HC: Record<string, string> = { work: 'var(--lime)', idle: 'var(--amber)', break: '#9B87F5', offline: 'var(--line2)' };

export type PortalSettings = {
  timezone: string; shiftStart: string; shiftEnd: string; screenshotIntervalSec: number;
  idleAfterSec: number; blurScreenshots: boolean; privacyPageEnabled: boolean;
};

export type PortalDay = {
  date: string; startedAt: string | null; endedAt: string | null; inProgress: boolean;
  workedMin: number; idleMin: number; breakMin: number; breaks: number; longestStretchMin: number;
  activityPct: number | null; screenshots: number; heat: string[]; status: string; currentApp: string | null;
  future?: boolean;
};

export type EmployeeRequest = {
  id: string; kind: 'timesheet_correction' | 'screenshot_delete' | 'score_dispute' | 'manual_time' | 'leave' | 'shift_swap';
  swap_with_name?: string | null; adjust_minutes?: number | null; minutes?: number | null;
  work_date: string | null; requested_start: string | null; requested_end: string | null;
  screenshot_id: string | null; screenshot_captured_at: string | null; subject: string | null;
  reason: string; status: 'pending' | 'approved' | 'denied' | 'cancelled'; decision_note: string | null; created_at: string;
};

/** GET a portal endpoint with the signed-in token. */
export function usePortal<T>(path: string | null) {
  const { token } = useAuthStore();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const reload = useCallback(async () => {
    if (!token || !path) return;
    setLoading(true);
    try {
      setData(await apiFetch<T>(path, { token, expect: 'json' }));
      setError('');
    } catch (e: any) {
      setError(e?.message || 'Couldn’t load this page');
    } finally {
      setLoading(false);
    }
  }, [path, token]);
  useEffect(() => { void reload(); }, [reload]);
  return { data, error, loading, reload, token };
}

/** Time of an instant in a zone, in the workspace clock style. */
export const timeIn = (iso: string | null | undefined, timeZone: string, prefs: LocalePrefs = {}) =>
  iso ? fmtTime(iso, timeZone, prefs) : '—';

/** "Mon 23" for a YYYY-MM-DD shift date. */
export const dayLabel = (date: string) => fmtDay(date, {}, { short: true }).split(' ').slice(0, 2).join(' ');
/** "Mon 23 Nov" for a YYYY-MM-DD shift date. */
export const longDate = (date: string, prefs: LocalePrefs = {}) => fmtDay(date, prefs, { weekday: true, short: true });

/** Shift hours from HH:MM pairs, e.g. "4:00 PM – 7:00 AM +1" (the "+1" marks an end on the next day). */
export const shiftText = (start: string, end: string, prefs: LocalePrefs = {}) =>
  `${fmtClock(start, prefs)} – ${fmtClock(end, prefs)}${end <= start && end !== start ? ' +1' : ''}`;

export const captureText = (sec: number) =>
  sec <= 0 ? 'No screenshots' : sec < 60 ? `A screenshot every ${sec} seconds` : `A screenshot every ${Math.round(sec / 60)} minute${sec >= 120 ? 's' : ''}`;

export function MigrationNote({ file }: { file: string }) {
  return (
    <div className="card row" style={{ gap: 12, padding: '12px 16px' }}>
      <span className="pill a">Migration needed</span>
      <span className="sub" style={{ flex: 1 }}>This page needs <span className="mono">{file}</span> applied to the database before changes can be saved.</span>
    </div>
  );
}

/** "Download my data" (CSV of everything kept about the person). */
export async function downloadMyData(token: string | null) {
  const d = await apiFetch<any>('/api/me/data', { token: token || undefined, expect: 'json' });
  const p = d.profile || {};
  const rows: unknown[][] = [
    ['Section', 'When', 'Detail', 'Value', 'Time zone'],
    ['Profile', '', 'Name', p.full_name], ['Profile', '', 'Email', p.email], ['Profile', '', 'Role', p.role],
    ['Profile', '', 'Employee code', p.employee_code || ''], ['Profile', '', 'Team', p.department || ''],
    ...(d.devices || []).map((x: any) => ['Device', csvTimestamp(x.last_seen_at), `${x.hostname || ''} · ${x.os_platform || ''} ${x.os_version || ''}`.trim(), `agent ${x.app_version || ''}`]),
    ...(d.attendance || []).map((x: any) => ['Shift', csvTimestamp(x.check_in), `ended ${csvTimestamp(x.check_out) || 'not yet'}`, `${x.total_minutes ?? ''} min`]),
    ...(d.screenshots || []).map((x: any) => ['Screenshot', csvTimestamp(x.captured_at), x.active_app || '', x.activity_pct == null ? '' : `${x.activity_pct}% active`]),
    ...(d.requests || []).map((x: any) => ['Request', csvTimestamp(x.created_at), `${x.kind}${x.work_date ? ' ' + x.work_date : ''}${x.subject ? ' ' + x.subject : ''}`, x.status]),
  ].map((r, i) => (i === 0 || r.length > 4 ? r : [...r, r[1] ? 'UTC' : '']));
  downloadText('my-hourkeepr-data.csv', toCsv(rows));
}
