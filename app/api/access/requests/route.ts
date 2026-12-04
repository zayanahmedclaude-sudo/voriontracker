import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { getAccess, isMissingSchema } from '@/lib/access';
import { MODULE_KEYS, moduleDef, type ModuleKey } from '@/lib/access-model';
import { normalizeRole, roleLabel } from '@/lib/roles';
import { MIGRATION_NEEDED } from '@/lib/settings';
import { notifyIntegrations } from '@/lib/integrations';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// "Request access" from the no-access page.
//   GET    → Super Admin: every request (pending first); others: their own
//   POST   {module, page, reason}
//   PATCH  {id, status: 'approved' | 'denied', note}  (Super Admin)

const fail = (e: any, fallback: string) => {
  if (isMissingSchema(e)) return err(MIGRATION_NEEDED, 503);
  console.error(`[access/requests] ${fallback}:`, e?.message || e);
  return err(fallback, 500);
};

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const isSuper = normalizeRole(user.role) === 'superadmin';
  try {
    const rows = await queryRows(
      `SELECT r.id, r.module, r.page, r.reason, r.status, r.decision_note, r.created_at, r.decided_at,
              p.id AS requester_id, p.full_name AS requester_name, p.email AS requester_email, p.role AS requester_role,
              p.access_role AS requester_access_role, d.full_name AS decided_by_name
         FROM public.access_requests r
         JOIN public.profiles p ON p.id = r.requester_id
         LEFT JOIN public.profiles d ON d.id = r.decided_by
        WHERE ($1::boolean OR r.requester_id = $2) AND r.workspace_id = $3
        ORDER BY (r.status = 'pending') DESC, r.created_at DESC
        LIMIT 200`,
      [isSuper, user.sub, wsId()],
    );
    return ok(rows.map((r: any) => ({
      ...r,
      module_label: moduleDef(r.module)?.label || r.module,
      requester_role_label: roleLabel(normalizeRole(r.requester_role)),
    })));
  } catch (e) { return fail(e, 'Couldn’t load access requests'); }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  const module = String(body?.module || '') as ModuleKey;
  if (!MODULE_KEYS.includes(module)) return err('Unknown page', 400);
  const reason = String(body?.reason || '').trim().slice(0, 500) || null;
  try {
    const access = await getAccess(user.sub, user.role);
    if ((access.permissions[module] || '').includes('r')) return err('You already have access to this page', 400);
    const rows = await queryRows(
      `INSERT INTO public.access_requests (requester_id, module, page, reason, workspace_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (requester_id, module) WHERE status = 'pending' DO UPDATE SET reason = COALESCE(EXCLUDED.reason, access_requests.reason)
       RETURNING id, (xmax = 0) AS created`,
      [user.sub, module, String(body?.page || '').slice(0, 200) || null, reason, wsId()],
    );
    const label = moduleDef(module)?.label || module;
    const roleName = access.roleName || roleLabel(access.role);
    if (rows[0]?.created) {
      notifyIntegrations('access.requested', `${user.name} (${roleName}) asked for access to ${label}${reason ? `: “${reason}”` : ''}. Review it in HourKeepr → Roles & access.`);
    }
    return ok({ id: rows[0]?.id, alreadyPending: !rows[0]?.created }, rows[0]?.created ? 201 : 200);
  } catch (e) { return fail(e, 'Couldn’t send the request'); }
});

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (normalizeRole(user.role) !== 'superadmin') return err('Only Super Admins can decide access requests', 403);
  const body = await req.json().catch(() => ({}));
  const status = String(body?.status || '');
  if (status !== 'approved' && status !== 'denied') return err('Choose approve or deny', 400);
  const note = String(body?.note || '').trim().slice(0, 500) || null;
  try {
    const rows = await queryRows(
      `UPDATE public.access_requests SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4
        WHERE id = $1 AND status = 'pending' AND workspace_id = $5
        RETURNING requester_id, module`,
      [String(body?.id || ''), status, user.sub, note, wsId()],
    );
    if (!rows[0]) return err('This request was already decided', 409);
    const label = moduleDef(rows[0].module)?.label || rows[0].module;
    const message = status === 'approved'
      ? `Your request for ${label} was approved.${note ? ` ${note}` : ''} It appears in your menu once your Super Admin updates your role.`
      : `Your request for ${label} wasn’t approved.${note ? ` ${note}` : ''}`;
    // Tell the requester in their Messages (same table the desktop app reads).
    // Current alerts schema first (employee_id/title/description, as /api/alerts
    // writes it); the older from/to/message layout as a fallback.
    await queryRows(
      `INSERT INTO public.alerts (employee_id, alert_type, title, description, workspace_id) VALUES ($1, 'access_request', $2, $3, $4)`,
      [rows[0].requester_id, status === 'approved' ? 'Access request approved' : 'Access request not approved', message, wsId()],
    ).catch(() => queryRows(
      `INSERT INTO public.alerts (from_user_id, to_user_id, message, workspace_id) VALUES ($1, $2, $3, $4)`,
      [user.sub, rows[0].requester_id, message, wsId()],
    )).catch((e: any) => console.warn('[access/requests] alert not sent:', e?.message || e));
    return ok({ id: body.id, status });
  } catch (e) { return fail(e, 'Couldn’t update the request'); }
});
