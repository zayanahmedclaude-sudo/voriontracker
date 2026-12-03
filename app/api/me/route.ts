import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { getSettings } from '@/lib/settings';
import { getAccess, isMissingSchema, loadStoredRoles } from '@/lib/access';
import { BUILT_IN_ROLES, DEFAULT_PERMISSIONS, effectivePermissions } from '@/lib/access-model';
import { roleLabel as getRoleLabel, normalizeRole } from '@/lib/roles';
import { SCREENSHOT_RETENTION_DAYS } from '@/lib/screenshot-retention';
import { loadRetention } from '@/lib/compliance';

import { addDays, getTimelineWindowForDate } from '@/lib/shifts';
import { TARGET_MINUTES, isIsoDate, isPortalRole, portalDay, portalWeek, todayShiftDate, weekStart } from '@/lib/portal';
import { effectiveShifts, trackedPeople } from '@/lib/workforce';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Employee portal data for the signed-in person only.
//   ?view=day      My day (default)
//   ?view=week     Timesheet: ?start=YYYY-MM-DD (any day in the week)
//   ?view=score    My score
//   ?view=privacy  Privacy & data

async function myRequests(userId: string, sinceDays = 60) {
  try {
    const rows = await queryRows(
      `SELECT r.*, r.work_date::text AS work_date, sp.full_name AS swap_with_name
       FROM employee_requests r LEFT JOIN public.profiles sp ON sp.id = r.swap_with
       WHERE r.employee_id = $1 AND r.created_at > NOW() - ($2 * INTERVAL '1 day') AND r.workspace_id = $3 ORDER BY r.created_at DESC`,
      [userId, sinceDays, wsId()],
    );
    return { migrated: true, rows };
  } catch (e) {
    if (isMissingSchema(e)) return { migrated: false, rows: [] as any[] };
    throw e;
  }
}

async function myMessages(userId: string, limit: number) {
  return queryRows(
    `SELECT id, alert_type, title, description, metadata, is_read, created_at FROM alerts
     WHERE employee_id = $1 AND workspace_id = $3 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit, wsId()],
  );
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!isPortalRole(user.role)) return err('The employee portal is for people tracked by the desktop app.', 403);
  const view = req.nextUrl.searchParams.get('view') || 'day';
  const settings = await getSettings();
  const common = {
    target: TARGET_MINUTES,
    today: todayShiftDate(),
    settings: {
      timezone: settings.timezone,
      shiftStart: settings.shiftStart,
      shiftEnd: settings.shiftEnd,
      screenshotIntervalSec: settings.screenshotIntervalSec,
      idleAfterSec: settings.idleAfterSec,
      blurScreenshots: settings.blurScreenshots,
      privacyPageEnabled: settings.privacyPageEnabled,
    },
  };

  try {
    if (view === 'day') {
      const date = common.today;
      const [day, messages, lastShot] = await Promise.all([
        portalDay(user.sub, date),
        myMessages(user.sub, 3),
        queryRows(`SELECT MAX(captured_at) AS at FROM screenshots WHERE employee_id = $1 AND workspace_id = $2 AND captured_at > NOW() - INTERVAL '2 days'`, [user.sub, wsId()]),
      ]);
      // Average activity over the 7 shift days before today, for "above/below your average".
      const todayStart = getTimelineWindowForDate(date).startIso;
      const avg = await queryRows(
        `SELECT ROUND(AVG(activity_pct))::int AS pct FROM screenshots
         WHERE employee_id = $1 AND workspace_id = $3 AND activity_pct IS NOT NULL AND captured_at >= $2::timestamptz - INTERVAL '7 days' AND captured_at < $2::timestamptz`,
        [user.sub, todayStart, wsId()],
      );
      return ok({
        ...common,
        day,
        averageActivityPct: avg[0]?.pct ?? null,
        lastScreenshotAt: lastShot[0]?.at || null,
        messages,
        unread: (await queryRows(`SELECT COUNT(*)::int AS n FROM alerts WHERE employee_id = $1 AND workspace_id = $2 AND NOT COALESCE(is_read, false)`, [user.sub, wsId()]))[0]?.n || 0,
      });
    }

    if (view === 'week') {
      const asked = req.nextUrl.searchParams.get('start');
      const start = weekStart(isIsoDate(asked) ? asked : common.today);
      // Future weeks (up to four) are open so people can ask for leave or a swap.
      if (start > addDays(common.today, 28)) return err('Pick a week in the next month', 400);
      const dates = Array.from({ length: 7 }, (_, i) => addDays(start, i));
      const [days, requests, { shifts }, people] = await Promise.all([
        portalWeek(user.sub, start), myRequests(user.sub, 120), effectiveShifts([user.sub], dates), trackedPeople(),
      ]);
      const inWeek = (r: any) => r.work_date >= start && r.work_date <= addDays(start, 6);
      const corrections = requests.rows.filter((r: any) => r.kind === 'timesheet_correction' && inWeek(r));
      // Approved corrections and manual time, as Timesheets count them.
      const adjustments: Record<string, number> = {};
      for (const r of requests.rows) {
        if (r.status === 'approved' && (r.kind === 'timesheet_correction' || r.kind === 'manual_time') && inWeek(r) && r.adjust_minutes != null) {
          adjustments[r.work_date] = (adjustments[r.work_date] || 0) + Number(r.adjust_minutes);
        }
      }
      const leave = requests.rows.filter((r: any) => (r.kind === 'leave' || r.kind === 'shift_swap') && r.status !== 'cancelled' && r.work_date >= start);
      return ok({
        ...common, start, end: addDays(start, 6), days, corrections, leave, adjustments, migrated: requests.migrated,
        shifts: dates.map((d) => shifts.get(user.sub)!.get(d)),
        // Colleagues a shift can be swapped with (names only).
        colleagues: people.filter((p) => p.id !== user.sub).map((p) => ({ id: p.id, name: p.name })),
      });
    }

    if (view === 'score') {
      const end = common.today;
      const days = await Promise.all(Array.from({ length: 7 }, (_, i) => portalDay(user.sub, addDays(end, -i))));
      const worked = days.filter((d) => d.workedMin > 0);
      const acts = worked.map((d) => d.activityPct).filter((v): v is number => typeof v === 'number');
      const activity = acts.length ? Math.round(acts.reduce((a, b) => a + b, 0) / acts.length) : 0;
      const tracked = worked.reduce((a, d) => a + d.workedMin, 0);
      const idle = worked.reduce((a, d) => a + d.idleMin, 0);
      const focus = tracked ? Math.max(0, Math.min(100, Math.round(100 - (idle / tracked) * 100))) : 0;
      // On schedule: started within 15 minutes of the shift they were scheduled for.
      const { shifts } = await effectiveShifts([user.sub], worked.map((d) => d.date));
      const onTime = worked.filter((d) => {
        const s = shifts.get(user.sub)?.get(d.date);
        if (!d.startedAt || !s || s.kind !== 'shift' || !s.startUtc) return false;
        return new Date(d.startedAt).getTime() - new Date(s.startUtc).getTime() <= 15 * 60_000;
      }).length;
      const adherence = worked.length ? Math.round((onTime / worked.length) * 100) : 0;
      const parts = [
        { key: 'activity', label: 'Activity (active versus idle samples)', weight: 40, value: activity },
        { key: 'focus', label: 'Focus (tracked time that wasn’t idle)', weight: 30, value: focus },
        { key: 'adherence', label: 'Schedule adherence (started on time)', weight: 30, value: adherence },
      ];
      const score = worked.length ? Math.round(parts.reduce((a, p) => a + p.weight * p.value, 0) / 100) : null;
      const flags = await queryRows(
        `SELECT f.id, f.created_at, COALESCE(f.status, 'open') AS status, s.captured_at, s.active_app
         FROM screenshot_flags f LEFT JOIN screenshots s ON s.id = f.screenshot_id
         WHERE f.employee_id = $1 AND f.workspace_id = $2 ORDER BY f.created_at DESC LIMIT 20`,
        [user.sub, wsId()],
      ).catch(() => []);
      const requests = await myRequests(user.sub, 120);
      return ok({
        ...common,
        score,
        parts,
        daysWorked: worked.length,
        wellbeing: {
          breaksTaken: worked.reduce((a, d) => a + d.breaks, 0),
          longestStretchMin: Math.max(0, ...worked.map((d) => d.longestStretchMin)),
          averageShiftMin: worked.length ? Math.round(tracked / worked.length) : 0,
        },
        flags,
        disputes: requests.rows.filter((r: any) => r.kind === 'score_dispute'),
        migrated: requests.migrated,
      });
    }

    if (view === 'privacy') {
      // Which roles can open screenshots (built-in and custom), from the live permissions.
      const stored = await loadStoredRoles();
      const viewers = new Set<string>();
      for (const r of BUILT_IN_ROLES) {
        if (r === 'employee') continue;
        const row = stored.get(r);
        const perms = effectivePermissions(r, row ? row.permissions : null);
        if ((perms.shots || '').includes('r')) viewers.add(r === 'client' ? 'Clients (only for people assigned to them)' : getRoleLabel(r));
      }
      for (const row of stored.values()) {
        if (!row.is_custom || row.base_role === 'employee') continue;
        if ((effectivePermissions(row.base_role, row.permissions).shots || '').includes('r') && (DEFAULT_PERMISSIONS[row.base_role]?.shots || '').includes('r')) viewers.add(row.name);
      }
      const [devices, access, retention] = await Promise.all([
        queryRows(
          `SELECT hostname, os_platform, app_version, last_seen_at FROM device_registrations WHERE employee_id = $1 AND workspace_id = $2 ORDER BY last_seen_at DESC NULLS LAST LIMIT 3`,
          [user.sub, wsId()],
        ).catch(() => []),
        getAccess(user.sub, user.role),
        loadRetention(wsId()).catch(() => null),
      ]);
      return ok({
        ...common,
        viewers: [...viewers],
        retentionDays: retention?.settings.screenshotsDays ?? SCREENSHOT_RETENTION_DAYS,
        blurForMe: settings.blurScreenshots || access.blurScreenshots,
        devices,
        role: getRoleLabel(normalizeRole(user.role)),
      });
    }

    return err('Unknown view', 400);
  } catch (e: any) {
    console.error('GET /api/me error:', e?.message || e);
    return err('Couldn’t load your data', 500);
  }
});
