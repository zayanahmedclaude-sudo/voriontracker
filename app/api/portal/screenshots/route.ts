import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { getExistingColumns, queryRows, wsId } from '@/lib/db';
import { getAccess } from '@/lib/access';
import { getSettings } from '@/lib/settings';
import { isIsoDate } from '@/lib/portal';
import { addDays, currentShiftDate, getTimelineWindowForDate, weekStartDate } from '@/lib/shifts';
import { canDo } from '@/lib/workforce';
import { clientWindowsForDates, loadClients, portalScope } from '@/lib/clients';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Approved screenshots for the client portal. Shown only when all of these hold:
//   - the client account has "Share screenshots in the portal" on,
//   - the Roles matrix gives this role Client portal → View and Screenshots → View
//     (Screenshots is enforced before this runs: strictPermissionForRequest),
//   - the screenshot is of staff assigned to the client, taken inside the client's
//     working hours, never flagged (a dismissed flag is fine), and not expired.
//   GET ?client=&week=

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'portal', 'r'))) return err('Your role can’t open the client portal', 403);
  const sp = req.nextUrl.searchParams;
  const canClients = user.role !== 'client' && (await canDo(user.sub, user.role, 'clients', 'r'));
  try {
    const scope = await portalScope(user, sp.get('client'), canClients);
    if (!scope.ok) return scope.status === 200 ? ok({ shared: false, items: [] }) : err(scope.error || 'Forbidden', scope.status);
    const [client] = await loadClients([scope.clientId]);
    if (!client.shareScreenshots || !client.members.length) return ok({ shared: client.shareScreenshots, items: [] });

    const today = currentShiftDate();
    const weekStart = weekStartDate(isIsoDate(sp.get('week')) && String(sp.get('week')) <= today ? String(sp.get('week')) : today);
    const dates = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)).filter((d) => d <= today);
    const windows = clientWindowsForDates(client.versions, dates);
    if (!windows.length) return ok({ shared: true, items: [] });

    const cols = await getExistingColumns('screenshots', ['file_url', 'thumbnail_url', 'storage_expired_at']);
    const url = cols.has('thumbnail_url') && cols.has('file_url') ? 'COALESCE(s.thumbnail_url, s.file_url)' : cols.has('file_url') ? 's.file_url' : 'NULL';
    const expired = cols.has('storage_expired_at') ? 'AND s.storage_expired_at IS NULL' : '';
    const rows = await queryRows(
      `SELECT s.id::text, s.employee_id::text, s.captured_at, ${url} AS url
         FROM screenshots s
        WHERE s.employee_id = ANY($1::uuid[]) AND s.workspace_id = $4 AND s.captured_at >= $2 AND s.captured_at < $3 ${expired}
          AND ${url} IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM screenshot_flags f WHERE f.screenshot_id = s.id AND COALESCE(f.status, 'open') <> 'dismissed')
        ORDER BY s.captured_at DESC LIMIT 400`,
      [client.members.map((m) => m.id), getTimelineWindowForDate(dates[0]).startIso, getTimelineWindowForDate(dates[dates.length - 1]).endIso, wsId()],
    );
    const names = new Map(client.members.map((m) => [m.id, m.name]));
    const items = rows
      .filter((r: any) => { const t = new Date(r.captured_at).getTime(); return windows.some((w) => t >= w.start && t < w.end); })
      .slice(0, 48)
      .map((r: any) => ({ id: r.id, name: names.get(r.employee_id) || '', capturedAt: r.captured_at, url: r.url }));
    const [settings, access] = await Promise.all([getSettings(), getAccess(user.sub, user.role)]);
    return ok({ shared: true, blur: !!settings.blurScreenshots || access.blurScreenshots, items });
  } catch (e) {
    console.error('GET /api/portal/screenshots error:', (e as any)?.message || e);
    return err('Couldn’t load screenshots', 500);
  }
});
