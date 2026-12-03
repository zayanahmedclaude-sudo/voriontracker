import { NextRequest } from 'next/server';
import { syncWorkspaceShift } from '@/lib/api';
import { getAllDailyRows } from '@/lib/reports-handler';
import { currentShiftDate, getTimelineWindowForDate } from '@/lib/shifts';
import { activityMinutes } from '@/lib/timeline-view';
import { datesBetween } from '@/lib/workforce';
import { apiJson, authenticateApiKey, dateRange, decodeCursor, encodeCursor, pageSize } from '@/lib/api-keys';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Public API: GET /api/v1/hours?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=&cursor=
// Key scope: hours. One row per person per shift date with tracked time
// (days without any are left out), from the same daily report the Reports,
// Timesheets and client portal use (lib/reports-handler getAllDailyRows).
// At most 62 days per request; default the last 7 days.

type Seg = { type: string; startMinute: number; endMinute: number };

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const auth = await authenticateApiKey(req, 'hours');
  if (!auth.ok) return auth.response;
  await syncWorkspaceShift();
  const sp = req.nextUrl.searchParams;
  const today = currentShiftDate();
  const range = dateRange(sp, today);
  if (typeof range === 'string') return apiJson({ error: range }, 400, auth.headers);
  const limit = pageSize(sp.get('limit'));
  const offset = Math.max(0, Number(decodeCursor(sp.get('cursor'))?.o) || 0);
  const dates = datesBetween(range.from, range.to < today ? range.to : today);
  try {
    // Phase 7.1: filter by workspace (the daily report covers the single workspace today; auth.key.workspaceId).
    const out: any[] = [];
    for (let i = 0; i < dates.length; i += 4) {
      const chunk = dates.slice(i, i + 4);
      const days = await Promise.all(chunk.map((d) => getAllDailyRows(d)));
      chunk.forEach((date, j) => {
        const base = getTimelineWindowForDate(date).start.getTime();
        const rows = [...days[j]].sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)));
        for (const row of rows) {
          const segs: Seg[] = Array.isArray(row?.segments) ? row.segments : [];
          if (!segs.length) continue;
          const mins = activityMinutes(segs as any);
          const tracked = segs.filter((s) => s.type === 'work' || s.type === 'idle');
          const first = tracked.length ? Math.min(...tracked.map((s) => s.startMinute)) : null;
          const last = tracked.length ? Math.max(...tracked.map((s) => s.endMinute)) : null;
          out.push({
            personId: String(row.id), name: row.name || null, date,
            workedSeconds: Math.round(Number(row.total_seconds || 0)),
            idleSeconds: mins.idle * 60,
            breakSeconds: mins.break * 60,
            firstActivityAt: first == null ? null : new Date(base + first * 60_000).toISOString(),
            lastActivityAt: last == null ? null : new Date(base + last * 60_000).toISOString(),
          });
        }
      });
    }
    const page = out.slice(offset, offset + limit);
    return apiJson({
      from: range.from, to: range.to,
      data: page,
      ...(offset + limit < out.length ? { next: encodeCursor({ o: offset + limit }) } : {}),
    }, 200, auth.headers);
  } catch (e) {
    console.error('GET /api/v1/hours error:', (e as Error)?.message || e);
    return apiJson({ error: 'Couldn’t load hours' }, 500, auth.headers);
  }
});
