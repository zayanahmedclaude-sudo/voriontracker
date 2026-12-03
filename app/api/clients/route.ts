import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, withTransaction, wsId } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { isIsoDate } from '@/lib/portal';
import { addDays, currentShiftDate, weekStartDate } from '@/lib/shifts';
import { canDo } from '@/lib/workforce';
import {
  CLIENTS_MIGRATION_NEEDED, DEFAULT_CLIENT_HOURS, amountFor, assignablePeople, cleanContacts, cleanHours, clientTime, clientToday, hoursOn, loadClients,
} from '@/lib/clients';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Clients (Workforce → Clients, prototype pClients).
//   GET ?start=&end=      clients with hours, staff, portal users, projects and time (default: this week)
//   POST { name, contacts?, rate?, currency?, basis?, hours? }                      new client (default 9–5 New York, Mon–Fri)
//   PATCH { id, name?, status?, contacts?, rate?, currency?, basis?, portal?, shareScreenshots?, notes?,
//           hours?: { timeZone, start, end, workDays },        new hours from today (client zone); past days keep theirs
//           members?: [{ employeeId, follow }],                 assigned staff, "Follow client hours"
//           users?: [userId] }                                  portal users (role "client")
//   DELETE { id }   only a client without invoices (archive it otherwise)
// Needs Clients r / c / u / d. Rates are stored on the client only.

const text = (v: unknown, max: number) => (String(v ?? '').trim().slice(0, max) || null);
const rateOf = (v: unknown) => {
  const n = Math.round(Number(v) * 100) / 100;
  return Number.isFinite(n) && n >= 0 && n <= 100000 ? n : null;
};
const currencyOf = (v: unknown) => (/^[A-Z]{3}$/.test(String(v ?? '').toUpperCase()) ? String(v).toUpperCase() : null);

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'clients', 'r'))) return err('Your role can’t see clients', 403);
  const sp = req.nextUrl.searchParams;
  const today = currentShiftDate();
  const end = isIsoDate(sp.get('end')) && String(sp.get('end')) <= today ? String(sp.get('end')) : today;
  const start = isIsoDate(sp.get('start')) && String(sp.get('start')) <= end && String(sp.get('start')) >= addDays(end, -61) ? String(sp.get('start')) : weekStartDate(end);
  const [cc, cu, cd] = await Promise.all([
    canDo(user.sub, user.role, 'clients', 'c'), canDo(user.sub, user.role, 'clients', 'u'), canDo(user.sub, user.role, 'clients', 'd'),
  ]);
  const can = { c: cc, u: cu, d: cd };
  try {
    let clients;
    try {
      clients = await loadClients();
    } catch (e) {
      if (isMissingSchema(e)) return ok({ migrated: false, clients: [], invoices: [], people: [], clientUsers: [], start, end, today, can });
      throw e;
    }
    const [time, invoices, people, clientUsers] = await Promise.all([
      clientTime(clients.filter((c) => c.status !== 'archived'), start, end),
      queryRows(`SELECT i.id::text, i.number, i.client_id::text, c.name AS client_name, i.period_start::text, i.period_end::text, i.minutes,
                        i.rate::float8 AS rate, i.amount::float8 AS amount, i.currency, i.basis, i.status, i.created_at
                   FROM client_invoices i JOIN clients c ON c.id = i.client_id WHERE i.workspace_id = $1 ORDER BY i.created_at DESC LIMIT 200`, [wsId()]),
      assignablePeople(),
      // Portal users can only be people with the "client" role.
      queryRows(`SELECT p.id::text, COALESCE(p.full_name, p.email) AS name, p.email FROM public.profiles p
                  WHERE p.role = 'client' AND COALESCE(p.account_status, 'active') = 'active' AND p.workspace_id = $1 ORDER BY 2`, [wsId()]),
    ]);
    return ok({
      migrated: true, start, end, today, can,
      people: people.map((p) => ({ id: p.id, name: p.name, department: p.department })),
      clientUsers,
      invoices,
      clients: clients.map((c) => {
        const t = time.get(c.id);
        const hours = hoursOn(c.versions, clientToday(c.timeZone));
        return {
          ...c,
          hours: { timeZone: hours.timeZone, start: hours.start, end: hours.end, workDays: hours.workDays, since: hours.effectiveFrom },
          trackedMin: Math.round(t?.trackedMin || 0),
          projectMin: Math.round(t?.projectMin || 0),
          billableMin: Math.round(t?.billableMin || 0),
          amount: amountFor(Math.round(t?.billableMin || 0), c.billRate),
          projectTime: t?.projects || [],
          peopleTime: [...(t?.people || new Map()).entries()].map(([id, p]) => ({ id, min: Math.round(p.min) })),
        };
      }),
    });
  } catch (e) {
    console.error('GET /api/clients error:', (e as any)?.message || e);
    return err('Couldn’t load clients', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'clients', 'c'))) return err('Your role can’t add clients', 403);
  const body = await req.json().catch(() => ({}));
  const name = text(body?.name, 120);
  if (!name) return err('Name the client', 400);
  const hours = cleanHours(body?.hours ?? DEFAULT_CLIENT_HOURS);
  if (typeof hours === 'string') return err(hours, 400);
  const rate = body?.rate === undefined || body?.rate === '' ? 0 : rateOf(body.rate);
  if (rate === null) return err('The bill rate must be a number of 0 or more', 400);
  const currency = body?.currency ? currencyOf(body.currency) : 'USD';
  if (!currency) return err('Currency must be a 3-letter code such as USD', 400);
  try {
    const id = await withTransaction(async (db) => {
      const { rows: [row] } = await db.query(
        `INSERT INTO clients (workspace_id, name, contacts, time_zone, bill_rate, currency, bill_basis, created_by)
         VALUES ($8, $1, $2::jsonb, $3, $4, $5, $6, $7) RETURNING id::text`,
        [name, JSON.stringify(cleanContacts(body?.contacts)), hours.timeZone, rate, currency, body?.basis === 'projects' ? 'projects' : 'tracked', user.sub, wsId()],
      );
      // The first hours apply to every past day too.
      await db.query(
        `INSERT INTO client_hours_versions (workspace_id, client_id, effective_from, time_zone, start_time, end_time, work_days, created_by)
         SELECT workspace_id, id, DATE '2000-01-01', $2, $3, $4, $5::smallint[], $6 FROM clients WHERE id = $1`,
        [row.id, hours.timeZone, hours.start, hours.end, hours.workDays, user.sub],
      );
      return row.id;
    });
    return ok({ id }, 201);
  } catch (e: any) {
    if (isMissingSchema(e)) return err(CLIENTS_MIGRATION_NEEDED, 503);
    if (e?.code === '23505') return err('A client with that name already exists', 409);
    console.error('POST /api/clients error:', e?.message || e);
    return err('Couldn’t save the client', 500);
  }
});

class Refused extends Error { constructor(msg: string, public status = 400) { super(msg); } }

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'clients', 'u'))) return err('Your role can’t change clients', 403);
  const body = await req.json().catch(() => ({}));
  try {
    const [c] = await queryRows(`SELECT id::text, name, time_zone FROM clients WHERE id::text = $1 AND workspace_id = $2`, [String(body?.id ?? ''), wsId()]);
    if (!c) return err('Client not found', 404);

    const sets: string[] = [];
    const vals: any[] = [c.id];
    const set = (col: string, v: unknown, cast = '') => { vals.push(v); sets.push(`${col} = $${vals.length}${cast}`); };
    if (body?.name !== undefined) { const n = text(body.name, 120); if (!n) return err('Name the client', 400); set('name', n); }
    if (body?.status !== undefined) { if (!['active', 'paused', 'archived'].includes(body.status)) return err('Unknown status', 400); set('status', body.status); }
    if (body?.contacts !== undefined) set('contacts', JSON.stringify(cleanContacts(body.contacts)), '::jsonb');
    if (body?.rate !== undefined) { const r = rateOf(body.rate); if (r === null) return err('The bill rate must be a number of 0 or more', 400); set('bill_rate', r); }
    if (body?.currency !== undefined) { const cur = currencyOf(body.currency); if (!cur) return err('Currency must be a 3-letter code such as USD', 400); set('currency', cur); }
    if (body?.basis !== undefined) set('bill_basis', body.basis === 'projects' ? 'projects' : 'tracked');
    if (body?.portal !== undefined) set('portal_enabled', !!body.portal);
    if (body?.shareScreenshots !== undefined) set('share_screenshots', !!body.shareScreenshots);
    if (body?.notes !== undefined) set('notes', text(body.notes, 2000));
    const hours = body?.hours !== undefined ? cleanHours(body.hours) : null;
    if (typeof hours === 'string') return err(hours, 400);
    if (hours) set('time_zone', hours.timeZone);

    const tracked = new Set((await assignablePeople()).map((p) => p.id));
    const members: Array<{ employeeId: string; follow: boolean }> | null = Array.isArray(body?.members)
      ? body.members.slice(0, 500).map((m: any) => ({ employeeId: String(m?.employeeId ?? ''), follow: !!m?.follow })).filter((m: any) => tracked.has(m.employeeId))
      : null;
    const users: string[] | null = Array.isArray(body?.users) ? body.users.slice(0, 100).map(String) : null;

    await withTransaction(async (db) => {
      // tenant-sql: scoped (c.id was looked up in this workspace above)
      if (sets.length) await db.query(`UPDATE clients SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1`, vals);
      const zone = hours?.timeZone || c.time_zone;
      const today = clientToday(zone);
      if (hours) {
        await db.query(
          `INSERT INTO client_hours_versions (workspace_id, client_id, effective_from, time_zone, start_time, end_time, work_days, created_by)
           SELECT workspace_id, id, $2::date, $3, $4, $5, $6::smallint[], $7 FROM clients WHERE id = $1
           ON CONFLICT (client_id, effective_from) DO UPDATE SET time_zone = EXCLUDED.time_zone, start_time = EXCLUDED.start_time,
             end_time = EXCLUDED.end_time, work_days = EXCLUDED.work_days, created_by = EXCLUDED.created_by, created_at = NOW()`,
          [c.id, today, hours.timeZone, hours.start, hours.end, hours.workDays, user.sub],
        );
      }
      if (members) {
        const ids = members.map((m) => m.employeeId);
        await db.query(`DELETE FROM client_members WHERE client_id = $1 AND workspace_id = $3 AND NOT (employee_id::text = ANY($2::text[]))`, [c.id, ids, wsId()]);
        const followers = members.filter((m) => m.follow).map((m) => m.employeeId);
        if (followers.length) {
          const { rows: clash } = await db.query(
            `SELECT COALESCE(p.full_name, p.email) AS person, c.name AS client FROM client_members m
               JOIN clients c ON c.id = m.client_id JOIN public.profiles p ON p.id = m.employee_id
              WHERE m.follow_hours AND m.client_id <> $1 AND m.employee_id::text = ANY($2::text[]) AND c.workspace_id = $3 LIMIT 1`,
            [c.id, followers, wsId()],
          );
          if (clash[0]) throw new Refused(`${clash[0].person} already follows ${clash[0].client}’s hours. Turn that off first.`, 409);
        }
        for (const m of members) {
          // Following starts today in the client's zone; an existing follower keeps their start date.
          await db.query(
            `INSERT INTO client_members (workspace_id, client_id, employee_id, follow_hours, follow_from, created_by)
             SELECT workspace_id, id, $2::uuid, $3, CASE WHEN $3 THEN $4::date END, $5 FROM clients WHERE id = $1
             ON CONFLICT (client_id, employee_id) DO UPDATE SET follow_hours = EXCLUDED.follow_hours,
               follow_from = CASE WHEN EXCLUDED.follow_hours THEN COALESCE(client_members.follow_from, EXCLUDED.follow_from) END`,
            [c.id, m.employeeId, m.follow, today, user.sub],
          );
        }
      }
      if (users) {
        const { rows: valid } = await db.query(`SELECT id::text FROM public.profiles WHERE role = 'client' AND id::text = ANY($1::text[]) AND workspace_id = $2`, [users, wsId()]);
        const ok = valid.map((r: any) => r.id);
        const { rows: clash } = await db.query(
          `SELECT COALESCE(p.full_name, p.email) AS person, c.name AS client FROM client_users u
             JOIN clients c ON c.id = u.client_id JOIN public.profiles p ON p.id = u.user_id
            WHERE u.client_id <> $1 AND u.user_id::text = ANY($2::text[]) AND c.workspace_id = $3 LIMIT 1`,
          [c.id, ok, wsId()],
        );
        if (clash[0]) throw new Refused(`${clash[0].person} already has portal access to ${clash[0].client}. Remove them there first.`, 409);
        await db.query(`DELETE FROM client_users WHERE client_id = $1 AND workspace_id = $3 AND NOT (user_id::text = ANY($2::text[]))`, [c.id, ok, wsId()]);
        for (const id of ok) {
          await db.query(
            `INSERT INTO client_users (workspace_id, user_id, client_id, created_by) SELECT workspace_id, $2::uuid, id, $3 FROM clients WHERE id = $1
             ON CONFLICT (user_id) DO NOTHING`,
            [c.id, id, user.sub],
          );
        }
      }
    });
    return ok({ ok: true });
  } catch (e: any) {
    if (e instanceof Refused) return err(e.message, e.status);
    if (isMissingSchema(e)) return err(CLIENTS_MIGRATION_NEEDED, 503);
    if (e?.code === '23505') return err('That conflicts with another client (name, or someone already follows another client’s hours)', 409);
    console.error('PATCH /api/clients error:', e?.message || e);
    return err('Couldn’t save the client', 500);
  }
});

export const DELETE = tenantRoute(async function DELETE(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'clients', 'd'))) return err('Your role can’t delete clients', 403);
  const body = await req.json().catch(() => ({}));
  try {
    const [inv] = await queryRows(`SELECT count(*)::int AS n FROM client_invoices WHERE client_id::text = $1 AND workspace_id = $2`, [String(body?.id ?? ''), wsId()]);
    if (inv?.n) return err('This client has invoices. Archive it instead so the invoices are kept.', 409);
    const rows = await queryRows(`DELETE FROM clients WHERE id::text = $1 AND workspace_id = $2 RETURNING id`, [String(body?.id ?? ''), wsId()]);
    if (!rows.length) return err('Client not found', 404);
    return ok({ ok: true });
  } catch (e) {
    if (isMissingSchema(e)) return err(CLIENTS_MIGRATION_NEEDED, 503);
    console.error('DELETE /api/clients error:', (e as any)?.message || e);
    return err('Couldn’t delete the client', 500);
  }
});
