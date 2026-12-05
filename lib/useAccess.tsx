'use client';

// The signed-in person's effective permissions and the workspace settings the
// app frame needs. Loaded once by the dashboard layout from /api/access/me.

import { setWorkspaceShift } from './shifts';
import { zoneShort } from './format';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { ApiError, apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/store/auth';
import { canUse, type ModuleKey, type Op, type PermissionMap } from '@/lib/access-model';
import type { Role } from '@/lib/roles';

export type AccessInfo = {
  role: Role;
  roleKey: string;
  roleName: string | null;
  permissions: PermissionMap;
  require2fa: boolean;
  blurScreenshots: boolean;
  pendingRequests: number;
  pendingEmployeeRequests: number;
  unreadMessages: number;
  me?: { timeZone: string | null; detectedTimeZone: string | null; teamTimeZone: string | null; timeDisplay: 'my' | 'workspace' | 'shift' | null };
  migrated: boolean;
  settings: {
    companyName: string | null;
    timezone: string;
    shiftStart: string;
    shiftEnd: string;
    workDays?: number[];
    zoneHistory?: Array<{ effectiveFrom: string; timeZone: string; dayStart: string; dayEnd: string }>;
    weekStart?: 0 | 1 | 6;
    clock24h?: boolean;
    dateFormat?: string;
    workingHoursSetAt?: string | null;
    sessionTimeoutMin: number;
    blurScreenshots: boolean;
    privacyPageEnabled: boolean;
  };
};

type Ctx = {
  access: AccessInfo | null;
  /** True until the first load finishes (or fails). */
  loading: boolean;
  can: (module: ModuleKey, op?: Op) => boolean;
  refresh: () => Promise<void>;
};

const AccessCtx = createContext<Ctx>({ access: null, loading: true, can: () => true, refresh: async () => {} });

export function AccessProvider({ token, children }: { token: string | null; children: ReactNode }) {
  const [access, setAccess] = useState<AccessInfo | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    if (!token) return;
    try {
      const next = await apiFetch<AccessInfo>('/api/access/me', { token, expect: 'json' });
      // Shift helpers (lib/shifts) follow the workspace shift from here on.
      setWorkspaceShift(next.settings);
      setAccess(next);
    } catch (e) {
      // A Super Admin turned off web sign-in for this person: end the session.
      if (e instanceof ApiError && e.code === 'web_login_disabled') {
        useAuthStore.getState().logout();
        window.location.replace(`/login?sso_error=${encodeURIComponent(e.message)}`);
        return;
      }
      // Otherwise keep the old role rules; the API still enforces access.
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const t = window.setInterval(() => { void refresh(); }, 60_000);
    return () => window.clearInterval(t);
  }, [refresh]);

  const can = useCallback((module: ModuleKey, op: Op = 'r') => canUse(access?.permissions, module, op), [access]);
  return <AccessCtx.Provider value={{ access, loading, can, refresh }}>{children}</AccessCtx.Provider>;
}

export const useAccess = () => useContext(AccessCtx);

/** Shift label from an HH:MM pair in `timeZone`, with "+1" when it ends the next day and the short zone name. */
export function shiftLabel(start: string, end: string, timeZone: string, clock24 = false) {
  const fmt = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    if (clock24) return `${String(h).padStart(2, '0')}:${String(m || 0).padStart(2, '0')}`;
    const hr = ((h + 11) % 12) + 1;
    return `${hr}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`;
  };
  const tz = timeZone ? zoneShort(timeZone) : '';
  const overnight = end <= start && end !== start;
  return `${fmt(start)} – ${fmt(end)}${overnight ? ' +1' : ''}${tz ? ` ${tz}` : ''}`;
}
