'use client';

// Shared team data for the prototype pages (Briefing, Live, Timeline):
// today's report rows with timeline segments, kept current by the
// live-status endpoint and the Socket.IO relay. Logic moved from the old
// dashboard page.

import { useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { apiFetch } from '@/lib/api-client';
import { getSocketServerUrl } from '@/lib/socket';
import { useAuthStore } from '@/store/auth';
import { isAgentTrackedRole, normalizeRole } from '@/lib/roles';
import { workspaceTimeZone, SHIFT_START, currentShiftDate, toMinutes, windowMinutes } from '@/lib/shifts';

export type Status = 'working' | 'idle' | 'on_break' | 'checked_out' | 'offline';

export type Segment = { type: 'work' | 'idle' | 'break'; startMinute: number; endMinute: number; project?: string };

export type TeamRow = {
  id: string;
  name: string;
  email?: string;
  department?: string | null;
  role?: string;
  current_status: Status;
  current_app?: string | null;
  last_active?: string | null;
  total_seconds: number;
  screenshot_count: number;
  avg_activity_pct: number | null;
  pending_screenshots?: number | null;
  segments: Segment[];
  logs?: Array<{ type: string; startMinute: number; endMinute: number; activityPct?: number; label?: string }>;
  [key: string]: unknown;
};

const REPORT_REFRESH_MS = 5 * 60_000;
const STATUS_REFRESH_MS = 120_000;

export const STATUS_LABEL: Record<Status, string> = {
  working: 'Working', idle: 'Idle', on_break: 'On break', checked_out: 'Checked out', offline: 'Offline',
};

export function normalizeStatus(value?: unknown): Status {
  const raw = String(value || '').toLowerCase();
  if (raw === 'active' || raw === 'working') return 'working';
  if (raw === 'idle') return 'idle';
  if (raw === 'break' || raw === 'on_break') return 'on_break';
  if (raw === 'checked_out' || raw === 'checkout' || raw === 'check_out') return 'checked_out';
  return 'offline';
}

export const shiftDate = () => currentShiftDate();

/** Minutes since the workspace shift started, 0 to the window length. */
export function shiftMinuteNow() {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: workspaceTimeZone(), hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date());
  const h = Number(parts.find((p) => p.type === 'hour')?.value) % 24;
  const m = Number(parts.find((p) => p.type === 'minute')?.value);
  const mins = (h * 60 + m - toMinutes(SHIFT_START) + 1440) % 1440;
  return Math.min(windowMinutes(), mins);
}

function normalizeRow(r: any): TeamRow {
  const segments: Segment[] = Array.isArray(r.segments) ? [...r.segments] : [];
  // Older report rows carry idle evidence only in app logs.
  if (!segments.some((s) => s.type === 'idle') && Array.isArray(r.logs)) {
    for (const l of r.logs) if (l?.type === 'app' && l.activityPct === 0) segments.push({ type: 'idle', startMinute: l.startMinute, endMinute: l.endMinute });
  }
  return {
    ...r,
    id: String(r.id),
    name: r.name || r.employee_name || r.email || 'Unknown',
    current_status: normalizeStatus(r.current_status),
    total_seconds: Number(r.total_seconds) || 0,
    screenshot_count: Number(r.screenshot_count) || 0,
    avg_activity_pct: r.avg_activity_pct == null ? null : Number(r.avg_activity_pct),
    segments,
  };
}

export function useTeam(opts: { date?: string } = {}) {
  const { token, user } = useAuthStore();
  const role = normalizeRole(user?.role);
  const date = opts.date || shiftDate();
  const [rows, setRows] = useState<TeamRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [syncedAt, setSyncedAt] = useState<Date | null>(null);
  const versionRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const params = new URLSearchParams({ date });
      if (role === 'client') params.set('tz', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
      const d = await apiFetch<any>(`/api/reports?${params}`, { token, expect: 'json' });
      const list = (Array.isArray(d?.rows) ? d.rows : [])
        .filter((r: any) => !r.role || isAgentTrackedRole(normalizeRole(r.role)))
        .map(normalizeRow);
      setRows(list);
      setError('');
      setSyncedAt(new Date());
    } catch {
      setError('Couldn’t refresh team data. Showing the last loaded data.');
    } finally {
      setLoading(false);
    }
  }, [token, date, role]);

  const applyStatus = useCallback((updates: any[]) => {
    if (!Array.isArray(updates) || !updates.length) return;
    const byId = new Map(updates.map((u) => [String(u.id ?? u.employeeId ?? u.userId), u]));
    setRows((prev) => prev.map((row) => {
      const u = byId.get(row.id);
      if (!u) return row;
      return {
        ...row,
        current_status: normalizeStatus(u.current_status ?? u.status ?? row.current_status),
        last_active: u.last_active || u.lastActivity || u.timestamp || row.last_active,
        current_app: u.current_app ?? u.currentApp ?? row.current_app,
        pending_screenshots: u.pending_screenshots ?? u.pendingScreenshots ?? row.pending_screenshots,
      };
    }));
  }, []);

  const loadStatus = useCallback(async () => {
    if (!token) return;
    try {
      const q = versionRef.current ? `?since=${encodeURIComponent(versionRef.current)}` : '';
      const d = await apiFetch<any>(`/api/dashboard/live-status${q}`, { token, expect: 'json' });
      applyStatus(d?.rows);
      if (d?.latestVersion) versionRef.current = String(d.latestVersion);
    } catch { /* next poll retries */ }
  }, [token, applyStatus]);

  useEffect(() => { setLoading(true); void load(); }, [load]);

  useEffect(() => {
    let reportTimer: ReturnType<typeof setTimeout> | null = null;
    let statusTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReport = () => { reportTimer = setTimeout(() => { if (!document.hidden) void load(); scheduleReport(); }, REPORT_REFRESH_MS + Math.random() * 30_000); };
    const scheduleStatus = () => { statusTimer = setTimeout(() => { if (!document.hidden) void loadStatus(); scheduleStatus(); }, STATUS_REFRESH_MS + Math.random() * 15_000); };
    scheduleReport();
    scheduleStatus();
    return () => { if (reportTimer) clearTimeout(reportTimer); if (statusTimer) clearTimeout(statusTimer); };
  }, [load, loadStatus]);

  useEffect(() => {
    if (!token || !user?.id) return;
    const url = getSocketServerUrl();
    if (!url) return;
    const socket = io(url, { auth: { token }, transports: ['websocket', 'polling'] });
    const onStatus = (payload: unknown) => {
      if (!payload || typeof payload !== 'object') return;
      const rec = payload as Record<string, unknown>;
      const id = rec.employeeId ?? rec.userId;
      if (typeof id !== 'string' || !id) return;
      if (rec.status != null && typeof rec.status !== 'string') return;
      applyStatus([rec]);
    };
    socket.on('connect', () => socket.emit('register', { token }));
    socket.on('employee-status', onStatus);
    socket.on('employee-activity-updated', onStatus);
    return () => { socket.off('employee-status', onStatus); socket.off('employee-activity-updated', onStatus); socket.disconnect(); };
  }, [token, user?.id, applyStatus]);

  return { rows, loading, error, syncedAt, date, reload: load };
}

/** Send a one-to-one alert (message) to an employee via /api/alerts. */
export async function sendMessage(token: string, employeeId: string, title: string, description: string, alertType = 'message') {
  await apiFetch('/api/alerts', {
    token,
    method: 'POST',
    body: JSON.stringify({ employee_id: employeeId, alert_type: alertType, title, description, severity: 'low' }),
    expect: 'json',
  });
}
