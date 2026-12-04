'use client';

// Which zone times are shown in: "My time", "Workspace time" or "Shift time".
// Saved per person (profiles.time_display via /api/me/preferences, plus this
// browser). Defaults: employees my time, clients their own (browser) zone,
// everyone else workspace time. In "Shift time", pages pass each row's shift
// zone to zoneFor(); elsewhere it falls back to the person's shift zone or the
// workspace zone.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from './api-client';
import { useAccess } from './useAccess';
import { useAuthStore } from '@/store/auth';
import { fmtDate, fmtDateTime, fmtDay, fmtSpan, fmtTime, fmtClock, type LocalePrefs } from './format';
import { workspaceTimeZone } from './shifts';

export type TimeDisplay = 'my' | 'workspace' | 'shift';
const KEY = 'hourkeepr-time-display';

const browserZone = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
};

export function useTimeDisplay() {
  const { access } = useAccess();
  const { user, token } = useAuthStore();
  const role = String(user?.role || '');
  const fallback: TimeDisplay = role === 'employee' || role === 'client' ? 'my' : 'workspace';
  const [local, setLocal] = useState<TimeDisplay | null>(null);
  useEffect(() => {
    try { const v = localStorage.getItem(KEY); if (v === 'my' || v === 'workspace' || v === 'shift') setLocal(v); } catch { /* storage blocked */ }
  }, []);
  const mode: TimeDisplay = (access?.me?.timeDisplay as TimeDisplay) || local || fallback;

  const workspaceZone = access?.settings.timezone || workspaceTimeZone();
  const myZone = access?.me?.timeZone || access?.me?.detectedTimeZone || browserZone();
  const shiftZone = access?.me?.teamTimeZone || myZone;
  const zone = mode === 'my' ? myZone : mode === 'shift' ? shiftZone : workspaceZone;

  const prefs: LocalePrefs = useMemo(() => ({
    dateFormat: access?.settings.dateFormat, clock24h: access?.settings.clock24h, weekStart: access?.settings.weekStart,
  }), [access?.settings.dateFormat, access?.settings.clock24h, access?.settings.weekStart]);

  const setMode = useCallback(async (v: TimeDisplay) => {
    setLocal(v);
    try { localStorage.setItem(KEY, v); } catch { /* storage blocked */ }
    if (token) await apiFetch('/api/me/preferences', { token, method: 'PATCH', expect: 'json', body: JSON.stringify({ timeDisplay: v }) }).catch(() => {});
  }, [token]);

  /** Zone for a row: its own shift zone in "Shift time", otherwise the chosen zone. */
  const zoneFor = useCallback((rowShiftZone?: string | null) => (mode === 'shift' && rowShiftZone ? rowShiftZone : zone), [mode, zone]);

  return {
    mode, setMode, zone, zoneFor, workspaceZone, myZone, prefs,
    time: (at: Date | string | number, z = zone) => fmtTime(at, z, prefs),
    date: (at: Date | string | number, z = zone, o?: { weekday?: boolean; short?: boolean }) => fmtDate(at, z, prefs, o),
    dateTime: (at: Date | string | number, z = zone) => fmtDateTime(at, z, prefs),
    day: (d: string, o?: { weekday?: boolean; short?: boolean }) => fmtDay(d, prefs, o),
    span: (a: Date | string | number, b: Date | string | number, z = zone, fromDate?: string) => fmtSpan(a, b, z, prefs, fromDate),
    clock: (hhmm: string) => fmtClock(hhmm, prefs),
  };
}
