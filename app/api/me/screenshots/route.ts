import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { getExistingColumns, queryRows, wsId } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { getTimelineWindowForDate } from '@/lib/shifts';
import { isIsoDate, isPortalRole, todayShiftDate } from '@/lib/portal';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// The signed-in person's own screenshots for one shift day, newest first.
//   GET ?date=YYYY-MM-DD&before=<iso>&limit=24

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!isPortalRole(user.role)) return err('Not available for your role', 403);
  const sp = req.nextUrl.searchParams;
  const date = isIsoDate(sp.get('date')) ? String(sp.get('date')) : todayShiftDate();
  const limit = Math.min(Math.max(Number(sp.get('limit')) || 24, 1), 48);
  const before = sp.get('before');
  const beforeIso = before && !Number.isNaN(Date.parse(before)) ? new Date(before).toISOString() : '9999-12-31T00:00:00Z';
  const range = getTimelineWindowForDate(date);
  try {
    const cols = await getExistingColumns('screenshots', ['file_url', 'thumbnail_url']);
    const file = cols.has('file_url') ? (cols.has('thumbnail_url') ? 'COALESCE(s.file_url, s.thumbnail_url)' : 's.file_url') : 'NULL::text';
    const thumb = cols.has('thumbnail_url') ? (cols.has('file_url') ? 'COALESCE(s.thumbnail_url, s.file_url)' : 's.thumbnail_url') : file;
    const rows = await queryRows(
      `SELECT s.id, s.captured_at, s.active_app, s.activity_pct, ${file} AS file_url, ${thumb} AS thumbnail_url
       FROM screenshots s
       WHERE s.employee_id = $1 AND s.workspace_id = $6 AND s.captured_at >= $2 AND s.captured_at < $3 AND s.captured_at < $4
       ORDER BY s.captured_at DESC LIMIT $5`,
      [user.sub, range.startIso, range.endIso, beforeIso, limit + 1, wsId()],
    );
    let pending = new Map<string, string>();
    try {
      const reqs = await queryRows(
        // Latest request per screenshot, so a new request after a denial shows as pending.
        `SELECT DISTINCT ON (screenshot_id) screenshot_id::text AS id, status FROM employee_requests
          WHERE employee_id = $1 AND workspace_id = $3 AND kind = 'screenshot_delete' AND screenshot_id = ANY($2::uuid[]) AND status IN ('pending', 'denied')
          ORDER BY screenshot_id, (status = 'pending') DESC, created_at DESC`,
        [user.sub, rows.map((r: any) => r.id), wsId()],
      );
      pending = new Map(reqs.map((r: any) => [r.id, r.status]));
    } catch (e) { if (!isMissingSchema(e)) throw e; }
    const page = rows.slice(0, limit).map((r: any) => ({ ...r, id: String(r.id), deleteRequest: pending.get(String(r.id)) || null }));
    return ok({ date, rows: page, hasMore: rows.length > limit });
  } catch (e: any) {
    console.error('GET /api/me/screenshots error:', e?.message || e);
    return err('Couldn’t load your screenshots', 500);
  }
});
