import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { getAccess, isMissingSchema } from '@/lib/access';
import { WEB_LOGIN_BLOCKED, getSettings, isWebLoginBlocked } from '@/lib/settings';
import { queryRows, wsId } from '@/lib/db';
import { tenantRoute } from '@/lib/tenant-context';
import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

// What the signed-in person can open, plus the workspace settings the app
// frame needs (session timeout, shift, company name).
export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  try {
    const [access, settings] = await Promise.all([getAccess(user.sub, user.role), getSettings()]);
    // Web dashboard sign-in turned off for this person: end sessions that were already open.
    // Support sessions (HourKeepr staff) are not affected.
    if (!(user as { support?: unknown }).support && isWebLoginBlocked(settings, user.sub, user.role)) {
      return NextResponse.json({ error: WEB_LOGIN_BLOCKED, code: 'web_login_disabled' }, { status: 403 });
    }
    let pendingRequests = 0;
    if (access.role === 'superadmin' && settings.migrated) {
      try {
        const rows = await queryRows(`SELECT count(*)::int AS n FROM public.access_requests WHERE status = 'pending' AND workspace_id = $1`, [wsId()]);
        pendingRequests = rows[0]?.n || 0;
      } catch (e) { if (!isMissingSchema(e)) throw e; }
    }
    // Employee requests waiting for a manager, and unread messages addressed to me.
    let pendingEmployeeRequests = 0;
    if (access.role === 'superadmin' || (access.permissions.requests || '').includes('r')) {
      try {
        // Data export/erasure requests are answered in Privacy & compliance, not Timesheets.
        const rows = await queryRows(`SELECT count(*)::int AS n FROM public.employee_requests WHERE status = 'pending' AND employee_id <> $1 AND kind NOT IN ('data_export', 'data_erasure') AND workspace_id = $2`, [user.sub, wsId()]);
        pendingEmployeeRequests = rows[0]?.n || 0;
      } catch (e) { if (!isMissingSchema(e)) throw e; }
    }
    const unread = await queryRows(`SELECT count(*)::int AS n FROM public.alerts WHERE employee_id = $1 AND workspace_id = $2 AND NOT COALESCE(is_read, false)`, [user.sub, wsId()]).catch(() => [{ n: 0 }]);
    // The person's own zone (confirmed, else detected by the desktop app) and display choice.
    const [me] = await queryRows(
      `SELECT p.time_zone, p.detected_time_zone, p.time_display, d.time_zone AS team_time_zone
         FROM public.profiles p LEFT JOIN departments d ON d.id = p.department_id WHERE p.id = $1 AND p.workspace_id = $2`,
      [user.sub, wsId()],
    ).catch(() => [] as any[]);
    return ok({
      ...access,
      pendingRequests,
      pendingEmployeeRequests,
      unreadMessages: unread[0]?.n || 0,
      me: {
        timeZone: me?.time_zone || null,
        detectedTimeZone: me?.detected_time_zone || null,
        teamTimeZone: me?.team_time_zone || null,
        timeDisplay: me?.time_display || null,
      },
      migrated: settings.migrated,
      settings: {
        companyName: settings.companyName,
        timezone: settings.timezone,
        shiftStart: settings.shiftStart,
        shiftEnd: settings.shiftEnd,
        workDays: settings.workDays,
        zoneHistory: settings.zoneHistory,
        weekStart: settings.weekStart,
        clock24h: settings.clock24h,
        dateFormat: settings.dateFormat,
        workingHoursSetAt: settings.workingHoursSetAt,
        sessionTimeoutMin: settings.sessionTimeoutMin,
        blurScreenshots: settings.blurScreenshots || access.blurScreenshots,
        privacyPageEnabled: settings.privacyPageEnabled,
      },
    });
  } catch (e: any) {
    console.error('GET /api/access/me error:', e?.message || e);
    return err('Couldn’t load your access', 500);
  }
});
