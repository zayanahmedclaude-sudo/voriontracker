import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { canDo } from '@/lib/workforce';
import { DEFAULT_WORKSPACE_ID } from '@/lib/workforce-jobs';
import {
  WEBHOOKS_MIGRATION_NEEDED, WEBHOOK_EVENTS, WEBHOOK_EVENT_LABELS, newWebhookSecret, secretHint, secretsEncrypted, storeSecret,
  validateDeliveryUrl, type WebhookEvent,
} from '@/lib/webhooks';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Outgoing webhooks (Developers & API → Webhooks).
//   GET                                                         webhooks with last delivery and counts (secret: last 4 only)
//   POST { url, description?, events: [] }                      → { secret } shown once
//   PATCH { id, url?, description?, events?, active?, rotateSecret? }   rotateSecret → { secret } shown once
//   DELETE ?id=
// Needs Developers r / c / u / d. URLs must be https and public (checked again on every send).

const WORKSPACE = DEFAULT_WORKSPACE_ID; // Phase 7.1: the signed-in person's workspace

function cleanEvents(v: unknown): WebhookEvent[] | null {
  if (!Array.isArray(v)) return null;
  return [...new Set(v.map(String))].filter((e): e is WebhookEvent => (WEBHOOK_EVENTS as readonly string[]).includes(e));
}
const text = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max) || null;

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'developers', 'r'))) return err('Your role can’t see webhooks', 403);
  const [c, u, d] = await Promise.all([
    canDo(user.sub, user.role, 'developers', 'c'), canDo(user.sub, user.role, 'developers', 'u'), canDo(user.sub, user.role, 'developers', 'd'),
  ]);
  const meta = {
    can: { c, u, d }, encrypted: secretsEncrypted(),
    events: WEBHOOK_EVENTS.map((e) => ({ key: e, label: WEBHOOK_EVENT_LABELS[e] })),
  };
  try {
    const rows = await queryRows(
      `SELECT w.id::text, w.url, w.description, w.secret, w.events, w.active, w.created_at, w.updated_at,
              COALESCE(p.full_name, p.email) AS created_by_name,
              last.status AS last_status, last.response_status AS last_code, last.created_at AS last_at, last.event AS last_event,
              COALESCE(cnt.delivered, 0)::int AS delivered, COALESCE(cnt.failed, 0)::int AS failed, COALESCE(cnt.pending, 0)::int AS pending
         FROM webhooks w
         LEFT JOIN public.profiles p ON p.id = w.created_by
         LEFT JOIN LATERAL (
           SELECT status, response_status, created_at, event FROM webhook_deliveries
            WHERE workspace_id = w.workspace_id AND webhook_id = w.id ORDER BY created_at DESC LIMIT 1
         ) last ON true
         LEFT JOIN LATERAL (
           SELECT count(*) FILTER (WHERE status = 'delivered') AS delivered, count(*) FILTER (WHERE status = 'failed') AS failed,
                  count(*) FILTER (WHERE status = 'pending') AS pending
             FROM webhook_deliveries WHERE workspace_id = w.workspace_id AND webhook_id = w.id AND created_at > NOW() - INTERVAL '30 days'
         ) cnt ON true
        WHERE w.workspace_id = $1
        ORDER BY w.created_at DESC`,
      [WORKSPACE],
    );
    return ok({
      migrated: true, ...meta,
      webhooks: rows.map((w: any) => ({
        id: w.id, url: w.url, description: w.description, events: w.events || [], active: !!w.active,
        secretHint: secretHint(w.secret), createdAt: w.created_at, createdBy: w.created_by_name,
        last: w.last_at ? { status: w.last_status, code: w.last_code, at: w.last_at, event: w.last_event } : null,
        counts: { delivered: w.delivered, failed: w.failed, pending: w.pending },
      })),
    });
  } catch (e) {
    if (isMissingSchema(e)) return ok({ migrated: false, ...meta, webhooks: [] });
    console.error('GET /api/developers/webhooks error:', (e as Error)?.message || e);
    return err('Couldn’t load webhooks', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'developers', 'c'))) return err('Your role can’t add webhooks', 403);
  const body = await req.json().catch(() => ({}));
  const events = cleanEvents(body?.events);
  if (!events?.length) return err('Pick at least one event', 400);
  let url: string;
  try { url = await validateDeliveryUrl(String(body?.url ?? '')); } catch (e) { return err((e as Error).message, 400); }
  const secret = newWebhookSecret();
  try {
    const [count] = await queryRows(`SELECT count(*)::int AS n FROM webhooks WHERE workspace_id = $1`, [WORKSPACE]);
    if ((count?.n || 0) >= 20) return err('A workspace can have up to 20 webhooks', 409);
    const [row] = await queryRows(
      `INSERT INTO webhooks (workspace_id, url, description, secret, events, created_by)
       VALUES ($1, $2, $3, $4, $5::text[], $6) RETURNING id::text`,
      [WORKSPACE, url, text(body?.description, 200), storeSecret(secret), events, user.sub],
    );
    return ok({ id: row.id, url, secret }, 201);
  } catch (e) {
    if (isMissingSchema(e)) return err(WEBHOOKS_MIGRATION_NEEDED, 503);
    console.error('POST /api/developers/webhooks error:', (e as Error)?.message || e);
    return err('Couldn’t add the webhook', 500);
  }
});

export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'developers', 'u'))) return err('Your role can’t change webhooks', 403);
  const body = await req.json().catch(() => ({}));
  const sets: string[] = [];
  const vals: unknown[] = [String(body?.id ?? ''), WORKSPACE];
  const set = (col: string, v: unknown, cast = '') => { vals.push(v); sets.push(`${col} = $${vals.length}${cast}`); };
  if (body?.url !== undefined) {
    try { set('url', await validateDeliveryUrl(String(body.url))); } catch (e) { return err((e as Error).message, 400); }
  }
  if (body?.description !== undefined) set('description', text(body.description, 200));
  if (body?.events !== undefined) {
    const events = cleanEvents(body.events);
    if (!events?.length) return err('Pick at least one event', 400);
    set('events', events, '::text[]');
  }
  if (body?.active !== undefined) set('active', !!body.active);
  const secret = body?.rotateSecret ? newWebhookSecret() : null;
  if (secret) set('secret', storeSecret(secret));
  if (!sets.length) return err('Nothing to change', 400);
  try {
    const rows = await queryRows(
      `UPDATE webhooks SET ${sets.join(', ')}, updated_at = NOW() WHERE id::text = $1 AND workspace_id = $2 RETURNING id::text`,
      vals,
    );
    if (!rows.length) return err('Webhook not found', 404);
    return ok(secret ? { ok: true, secret } : { ok: true });
  } catch (e) {
    if (isMissingSchema(e)) return err(WEBHOOKS_MIGRATION_NEEDED, 503);
    console.error('PATCH /api/developers/webhooks error:', (e as Error)?.message || e);
    return err('Couldn’t save the webhook', 500);
  }
});

export const DELETE = tenantRoute(async function DELETE(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'developers', 'd'))) return err('Your role can’t delete webhooks', 403);
  const id = req.nextUrl.searchParams.get('id') || String((await req.json().catch(() => ({})))?.id ?? '');
  if (!id) return err('Which webhook?', 400);
  try {
    // Deliveries go with it (ON DELETE CASCADE).
    const rows = await queryRows(`DELETE FROM webhooks WHERE id::text = $1 AND workspace_id = $2 RETURNING id`, [id, WORKSPACE]);
    if (!rows.length) return err('Webhook not found', 404);
    return ok({ ok: true });
  } catch (e) {
    if (isMissingSchema(e)) return err(WEBHOOKS_MIGRATION_NEEDED, 503);
    console.error('DELETE /api/developers/webhooks error:', (e as Error)?.message || e);
    return err('Couldn’t delete the webhook', 500);
  }
});
