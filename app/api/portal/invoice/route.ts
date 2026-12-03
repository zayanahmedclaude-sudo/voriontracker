import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { canDo } from '@/lib/workforce';
import { clientIdForUser } from '@/lib/clients';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// One invoice for the printable page (/invoice/[id]) and the CSV proof pack.
// A client-role user can only open invoices of the account they are linked
// to; staff need Clients → View. Unknown and other clients' invoices are both 404.
//   GET ?id=

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const id = String(req.nextUrl.searchParams.get('id') || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return err('Invoice not found', 404);
  try {
    let only: string | null = null;
    if (user.role === 'client') {
      const mine = await clientIdForUser(user.sub);
      if (!mine.id) return err('Invoice not found', 404);
      only = mine.id;
    } else if (!(await canDo(user.sub, user.role, 'clients', 'r'))) {
      return err('Your role can’t see invoices', 403);
    }
    const [row] = await queryRows(
      `SELECT i.id::text, i.number, i.client_id::text, c.name AS client_name, c.contacts, c.time_zone, i.period_start::text, i.period_end::text,
              i.minutes, i.rate::float8 AS rate, i.amount::float8 AS amount, i.currency, i.basis, i.lines, i.status, i.created_at,
              ws.company_name
         FROM client_invoices i JOIN clients c ON c.id = i.client_id
         LEFT JOIN public.workspace_settings ws ON ws.workspace_id = i.workspace_id
        WHERE i.id::text = $1 AND ($2::text IS NULL OR i.client_id::text = $2)`,
      [id, only],
    );
    if (!row) return err('Invoice not found', 404);
    return ok({ invoice: row });
  } catch (e) {
    if (isMissingSchema(e)) return err('Invoice not found', 404);
    console.error('GET /api/portal/invoice error:', (e as any)?.message || e);
    return err('Couldn’t load the invoice', 500);
  }
});
