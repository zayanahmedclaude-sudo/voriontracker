import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { isIsoDate } from '@/lib/portal';
import { addDays, currentShiftDate } from '@/lib/shifts';
import { canDo } from '@/lib/workforce';
import { CLIENTS_MIGRATION_NEEDED, amountFor, clientTime, loadClients } from '@/lib/clients';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Client invoices (Clients → Create invoice). An invoice keeps the numbers it
// was created with: hours per person, project and day are stored on it.
//   GET ?clientId=           invoices (all, or one client's)
//   POST { clientId, start, end }     create one for shift dates start..end (at most 62 days)
//   PATCH { id, status: 'void' }      void it (Clients d)

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'clients', 'r'))) return err('Your role can’t see invoices', 403);
  const clientId = req.nextUrl.searchParams.get('clientId');
  try {
    const rows = await queryRows(
      `SELECT i.id::text, i.number, i.client_id::text, c.name AS client_name, i.period_start::text, i.period_end::text, i.minutes,
              i.rate::float8 AS rate, i.amount::float8 AS amount, i.currency, i.basis, i.status, i.created_at
         FROM client_invoices i JOIN clients c ON c.id = i.client_id
        WHERE ($1::text IS NULL OR i.client_id::text = $1) AND i.workspace_id = $2 ORDER BY i.created_at DESC LIMIT 500`,
      [clientId || null, wsId()],
    );
    return ok({ invoices: rows });
  } catch (e) {
    if (isMissingSchema(e)) return ok({ invoices: [], migrated: false });
    console.error('GET /api/clients/invoices error:', (e as any)?.message || e);
    return err('Couldn’t load invoices', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'clients', 'c'))) return err('Your role can’t create invoices', 403);
  const body = await req.json().catch(() => ({}));
  const today = currentShiftDate();
  const start = String(body?.start ?? '');
  const end = String(body?.end ?? '');
  if (!isIsoDate(start) || !isIsoDate(end) || start > end) return err('Pick a period: a start date on or before the end date', 400);
  if (end > today) return err('The period can’t end after today', 400);
  if (start < addDays(end, -61)) return err('An invoice covers at most 62 days', 400);
  try {
    const [client] = await loadClients([String(body?.clientId ?? '')].filter((x) => /^[0-9a-f-]{36}$/i.test(x)));
    if (!client) return err('Client not found', 404);
    const t = (await clientTime([client], start, end)).get(client.id)!;
    const minutes = Math.round(t.billableMin);
    const names = new Map(client.members.map((m) => [m.id, m.name]));
    const perPerson = client.billBasis === 'projects' ? t.projectPeople : new Map([...t.people].map(([id, p]) => [id, p.min]));
    const lines = {
      timeZone: client.timeZone,
      people: [...perPerson.entries()].map(([id, m]) => ({ name: names.get(id) || 'Former staff member', minutes: Math.round(m) })).filter((x) => x.minutes > 0).sort((a, b) => b.minutes - a.minutes),
      projects: t.projects.filter((p) => p.min > 0).map((p) => ({ name: p.name, minutes: p.min })),
      days: client.billBasis === 'projects' ? [] : [...t.days.entries()].sort().map(([date, m]) => ({ date, minutes: Math.round(m) })),
    };
    // Numbers run CI-2001, CI-2002…; retry if two people create one at the same moment.
    for (let attempt = 0; attempt < 3; attempt++) {
      const [{ n }] = await queryRows(`SELECT COALESCE(MAX(NULLIF(regexp_replace(number, '\\D', '', 'g'), '')::int), 2000) + 1 AS n FROM client_invoices WHERE workspace_id = $1`, [wsId()]);
      try {
        const [row] = await queryRows(
          `INSERT INTO client_invoices (workspace_id, client_id, number, period_start, period_end, minutes, rate, amount, currency, basis, lines, created_by)
           SELECT workspace_id, id, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11 FROM clients WHERE id = $1 RETURNING id::text, number`,
          [client.id, `CI-${n}`, start, end, minutes, client.billRate, amountFor(minutes, client.billRate), client.currency, client.billBasis, JSON.stringify(lines), user.sub],
        );
        return ok({ id: row.id, number: row.number, minutes, amount: amountFor(minutes, client.billRate) }, 201);
      } catch (e: any) {
        if (e?.code !== '23505') throw e;
      }
    }
    return err('Couldn’t number the invoice, try again', 409);
  } catch (e) {
    if (isMissingSchema(e)) return err(CLIENTS_MIGRATION_NEEDED, 503);
    console.error('POST /api/clients/invoices error:', (e as any)?.message || e);
    return err('Couldn’t create the invoice', 500);
  }
});

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'clients', 'd'))) return err('Your role can’t void invoices', 403);
  const body = await req.json().catch(() => ({}));
  if (body?.status !== 'void') return err('Only voiding is supported', 400);
  try {
    const rows = await queryRows(`UPDATE client_invoices SET status = 'void' WHERE id::text = $1 AND workspace_id = $2 RETURNING id`, [String(body?.id ?? ''), wsId()]);
    if (!rows.length) return err('Invoice not found', 404);
    return ok({ ok: true });
  } catch (e) {
    if (isMissingSchema(e)) return err(CLIENTS_MIGRATION_NEEDED, 503);
    console.error('PATCH /api/clients/invoices error:', (e as any)?.message || e);
    return err('Couldn’t void the invoice', 500);
  }
});
