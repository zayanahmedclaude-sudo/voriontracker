import { NextRequest } from 'next/server';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { clientToday, hoursOn, type HoursVersion } from '@/lib/clients';
import { apiJson, authenticateApiKey, decodeCursor, encodeCursor, pageSize } from '@/lib/api-keys';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Public API: GET /api/v1/clients?limit=&cursor=&status=
// Key scope: clients. Client accounts with time zone, the hours in force today
// (client time), status and assigned staff. Never bill rates, invoices,
// contacts or notes. Only the key's workspace.

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const auth = await authenticateApiKey(req, 'clients');
  if (!auth.ok) return auth.response;
  const ws = auth.key.workspaceId;
  const sp = req.nextUrl.searchParams;
  const limit = pageSize(sp.get('limit'));
  const after = String(decodeCursor(sp.get('cursor'))?.after ?? '');
  const status = sp.get('status') || '';
  try {
    const rows = await queryRows(
      `SELECT c.id::text, c.name, c.status, c.time_zone, c.created_at FROM clients c
        WHERE c.workspace_id = $1 AND ($2 = '' OR c.id::text > $2) AND ($3 = '' OR c.status = $3)
        ORDER BY c.id::text LIMIT $4`,
      [ws, after, status, limit + 1],
    );
    const page = rows.slice(0, limit);
    const ids = page.map((c: any) => c.id);
    const [versions, members] = ids.length ? await Promise.all([
      queryRows(`SELECT client_id::text, effective_from::text, time_zone, start_time, end_time, work_days
                   FROM client_hours_versions WHERE workspace_id = $1 AND client_id::text = ANY($2::text[])`, [ws, ids]),
      queryRows(`SELECT client_id::text, employee_id::text, follow_hours FROM client_members
                  WHERE workspace_id = $1 AND client_id::text = ANY($2::text[]) ORDER BY employee_id`, [ws, ids]),
    ]) : [[], []];
    return apiJson({
      data: page.map((c: any) => {
        const vs: HoursVersion[] = versions.filter((v: any) => v.client_id === c.id).map((v: any) => ({
          effectiveFrom: v.effective_from, timeZone: v.time_zone, start: v.start_time, end: v.end_time, workDays: (v.work_days || []).map(Number),
        }));
        const h = hoursOn(vs, clientToday(c.time_zone));
        const staff = members.filter((m: any) => m.client_id === c.id);
        return {
          id: c.id, name: c.name, status: c.status, timeZone: c.time_zone,
          hours: { timeZone: h.timeZone, start: h.start, end: h.end, workDays: h.workDays, since: h.effectiveFrom },
          staffIds: staff.map((m: any) => m.employee_id),
          followingHoursIds: staff.filter((m: any) => m.follow_hours).map((m: any) => m.employee_id),
          createdAt: c.created_at,
        };
      }),
      ...(rows.length > limit ? { next: encodeCursor({ after: page[page.length - 1].id }) } : {}),
    }, 200, auth.headers);
  } catch (e) {
    if (isMissingSchema(e)) return apiJson({ data: [] }, 200, auth.headers);
    console.error('GET /api/v1/clients error:', (e as Error)?.message || e);
    return apiJson({ error: 'Couldn’t load clients' }, 500, auth.headers);
  }
});
