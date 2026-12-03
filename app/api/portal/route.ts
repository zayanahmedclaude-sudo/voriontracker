import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { getAllDailyRows } from '@/lib/reports-handler';
import { isIsoDate } from '@/lib/portal';
import { addDays, currentShiftDate, getTimelineWindowForDate, weekStartDate } from '@/lib/shifts';
import { attendanceOf, canDo, effectiveShifts } from '@/lib/workforce';
import { amountFor, clientTime, clientToday, clientWindows, clip, hoursOn, loadClients, portalScope, type Span } from '@/lib/clients';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Client portal (prototype pPortal): a client's read-only view of the staff
// assigned to them: today, a timeline, the week, and their invoices. Times are
// shown in the client's zone by the page. A client-role user only ever sees
// the one client account they are linked to; staff with Clients → View can
// preview any client with ?client=.
//   GET ?client=&week=YYYY-MM-DD

const hoursText = (min: number) => `${Math.floor(min / 60)}h ${String(Math.round(min % 60)).padStart(2, '0')}m`;

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const sp = req.nextUrl.searchParams;
  const canClients = user.role !== 'client' && (await canDo(user.sub, user.role, 'clients', 'r'));
  try {
    const scope = await portalScope(user, sp.get('client'), canClients);
    if (!scope.ok) {
      if (scope.status !== 200) return err(scope.error || 'Forbidden', scope.status);
      return ok({ migrated: scope.migrated !== false, linked: false, portalOff: !!scope.portalOff, preview: user.role !== 'client' });
    }
    const [client] = await loadClients([scope.clientId]);
    const today = currentShiftDate();
    const weekStart = weekStartDate(isIsoDate(sp.get('week')) && String(sp.get('week')) <= today ? String(sp.get('week')) : today);
    const dates = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
    const past = dates.filter((d) => d <= today);
    const ids = client.members.map((m) => m.id);

    const rowsByDate = new Map(await Promise.all(past.map(async (d) => [d, (await getAllDailyRows(d)).filter((r: any) => ids.includes(String(r.id)))] as [string, any[]])));
    const todayRows = rowsByDate.get(today) || (await getAllDailyRows(today)).filter((r: any) => ids.includes(String(r.id)));
    const [time, { shifts }, shared] = await Promise.all([
      clientTime([client], weekStart, past[past.length - 1] || weekStart, rowsByDate),
      effectiveShifts(ids, [today]),
      queryRows(`SELECT employee_id::text AS id, count(*)::int AS n FROM client_members m JOIN clients c ON c.id = m.client_id AND c.status <> 'archived' WHERE employee_id = ANY($1::uuid[]) AND c.workspace_id = $2 GROUP BY 1`, [ids, wsId()]),
    ]);
    const t = time.get(client.id)!;
    const multi = new Set(shared.filter((r: any) => r.n > 1).map((r: any) => r.id));

    // Today's timeline: tracked work, idle and breaks; people shared with other clients only inside this client's hours.
    const win = getTimelineWindowForDate(today);
    const todayWindows: Span[] = clientWindows(client.versions, win.start, win.end);
    const now = Date.now();
    const people = client.members.map((m) => {
      const row = todayRows.find((r: any) => String(r.id) === m.id);
      const shift = shifts.get(m.id)?.get(today);
      const att = shift ? attendanceOf(today, shift, row) : null;
      const base = win.start.getTime();
      const segs = (row?.segments || [])
        .filter((s: any) => s.type === 'work' || s.type === 'idle' || s.type === 'break')
        .flatMap((s: any) => {
          const span = { start: base + s.startMinute * 60_000, end: Math.min(now, base + s.endMinute * 60_000) };
          if (span.end <= span.start) return [];
          return (multi.has(m.id) ? clip(span, todayWindows) : [span]).map((x) => ({ type: s.type, start: new Date(x.start).toISOString(), end: new Date(x.end).toISOString() }));
        });
      const p = t.people.get(m.id);
      const status = String(row?.current_status || 'offline');
      return {
        id: m.id,
        name: m.name,
        followsHours: m.follow,
        live: status === 'working' || status === 'idle' || status === 'on_break',
        attendance: att ? { status: att.status, tone: att.tone, checkIn: att.checkIn, lateMin: att.lateMin } : null,
        adherencePct: att?.adherencePct ?? null,
        todayMin: Math.round(p?.days.get(today) || 0),
        weekMin: Math.round(p?.min || 0),
        days: dates.map((d) => (d > today ? null : Math.round(p?.days.get(d) || 0))),
        shift: shift && shift.kind === 'shift' ? { startUtc: shift.startUtc, endUtc: shift.endUtc } : null,
        segments: segs,
      };
    });

    // Weekly summary in plain words (rule-based).
    const weekMin = Math.round(t.trackedMin);
    const billableMin = Math.round(t.billableMin);
    const summary: string[] = [];
    const worked = people.filter((p) => p.weekMin > 0);
    if (!people.length) summary.push('No staff are assigned to this account yet.');
    else {
      summary.push(`${worked.length} of ${people.length} ${people.length === 1 ? 'person' : 'people'} logged ${hoursText(weekMin)} this week${worked.length ? `, ${hoursText(weekMin / worked.length)} each on average` : ''}.`);
      const best = [...t.days.entries()].sort((a, b) => b[1] - a[1])[0];
      if (best) summary.push(`The busiest day was ${new Date(best[0] + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })} with ${hoursText(best[1])}.`);
      const none = people.filter((p) => !p.weekMin).map((p) => p.name);
      if (none.length && past.length) summary.push(`No tracked time yet from ${none.slice(0, 4).join(', ')}${none.length > 4 ? ` and ${none.length - 4} more` : ''}.`);
      if (dates.includes(today)) {
        const late = people.filter((p) => p.attendance?.status === 'Late').length;
        const due = people.filter((p) => p.attendance && !['Day off', 'On leave', 'Upcoming'].includes(p.attendance.status)).length;
        if (due) summary.push(late ? `${late} of ${due} scheduled today started late.` : `Everyone scheduled today so far started on time.`);
      }
      if (client.billBasis === 'projects') summary.push(`Billable time counts only work matched to your projects: ${hoursText(billableMin)}.`);
    }

    const invoices = await queryRows(
      `SELECT id::text, number, period_start::text, period_end::text, minutes, rate::float8 AS rate, amount::float8 AS amount, currency, status, created_at
         FROM client_invoices WHERE client_id = $1 AND workspace_id = $2 ORDER BY created_at DESC LIMIT 50`,
      [client.id, wsId()],
    );
    const hours = hoursOn(client.versions, clientToday(client.timeZone));
    const allClients = scope.preview ? await queryRows(`SELECT id::text, name FROM clients WHERE status <> 'archived' AND workspace_id = $1 ORDER BY lower(name)`, [wsId()]) : [];
    const canShots = client.shareScreenshots && (await canDo(user.sub, user.role, 'shots', 'r'));
    return ok({
      migrated: true, linked: true, preview: scope.preview, clients: allClients,
      client: {
        id: client.id, name: client.name, timeZone: client.timeZone, currency: client.currency, billRate: client.billRate, basis: client.billBasis,
        hours: { timeZone: hours.timeZone, start: hours.start, end: hours.end, workDays: hours.workDays },
      },
      today, week: { start: weekStart, dates, prev: addDays(weekStart, -7), next: addDays(weekStart, 7) <= today ? addDays(weekStart, 7) : null },
      window: { start: win.startIso, end: win.endIso },
      people,
      totals: { weekMin, billableMin, amount: amountFor(billableMin, client.billRate), onShift: people.filter((p) => p.live).length },
      summary,
      invoices,
      canShots,
    });
  } catch (e) {
    console.error('GET /api/portal error:', (e as any)?.message || e);
    return err('Couldn’t load the portal', 500);
  }
});
