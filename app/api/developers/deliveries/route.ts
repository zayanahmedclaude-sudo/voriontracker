import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { canDo } from '@/lib/workforce';
import { DEFAULT_WORKSPACE_ID } from '@/lib/workforce-jobs';
import { WEBHOOKS_MIGRATION_NEEDED, retryDelivery } from '@/lib/webhooks';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Webhook delivery log (Developers & API → Webhooks).
//   GET ?webhookId=&status=pending|delivered|failed     last 100 deliveries
//   POST { id }                                          retry now → { status, ms, error }
// Needs Developers r (GET) / u (POST).

const WORKSPACE = DEFAULT_WORKSPACE_ID; // Phase 7.1: the signed-in person's workspace

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'developers', 'r'))) return err('Your role can’t see webhook deliveries', 403);
  const sp = req.nextUrl.searchParams;
  const webhookId = sp.get('webhookId') || '';
  const status = ['pending', 'delivered', 'failed'].includes(sp.get('status') || '') ? String(sp.get('status')) : '';
  try {
    const rows = await queryRows(
      `SELECT d.id::text, d.webhook_id::text, w.url, d.event, d.status, d.attempts, d.response_status, d.response_ms, d.error,
              d.created_at, d.delivered_at, CASE WHEN d.status = 'pending' THEN d.next_attempt_at END AS next_attempt_at
         FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
        WHERE d.workspace_id = $1 AND ($2 = '' OR d.webhook_id::text = $2) AND ($3 = '' OR d.status = $3)
        ORDER BY d.created_at DESC LIMIT 100`,
      [WORKSPACE, webhookId, status],
    );
    return ok({
      migrated: true,
      deliveries: rows.map((d: any) => ({
        id: d.id, webhookId: d.webhook_id, url: d.url, event: d.event, status: d.status, attempts: d.attempts,
        responseStatus: d.response_status, responseMs: d.response_ms, error: d.error,
        createdAt: d.created_at, deliveredAt: d.delivered_at, nextAttemptAt: d.next_attempt_at,
      })),
    });
  } catch (e) {
    if (isMissingSchema(e)) return ok({ migrated: false, deliveries: [] });
    console.error('GET /api/developers/deliveries error:', (e as Error)?.message || e);
    return err('Couldn’t load deliveries', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'developers', 'u'))) return err('Your role can’t retry deliveries', 403);
  const body = await req.json().catch(() => ({}));
  try {
    const r = await retryDelivery(String(body?.id ?? ''), WORKSPACE);
    if (!r) return err('Delivery not found, or it was already delivered', 404);
    return ok({ ok: r.ok, status: r.status, ms: r.ms, error: r.error });
  } catch (e) {
    if (isMissingSchema(e)) return err(WEBHOOKS_MIGRATION_NEEDED, 503);
    console.error('POST /api/developers/deliveries error:', (e as Error)?.message || e);
    return err('Couldn’t retry the delivery', 500);
  }
});
