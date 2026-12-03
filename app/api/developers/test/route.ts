import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { isMissingSchema } from '@/lib/access';
import { canDo } from '@/lib/workforce';
import { DEFAULT_WORKSPACE_ID } from '@/lib/workforce-jobs';
import { WEBHOOKS_MIGRATION_NEEDED, sendTestPing } from '@/lib/webhooks';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Send test event (Developers & API → Webhooks).
//   POST { webhookId }   sends a signed test.ping now (not retried) → { ok, status, ms, error }
// Needs Developers u.

const WORKSPACE = DEFAULT_WORKSPACE_ID; // Phase 7.1: the signed-in person's workspace

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'developers', 'u'))) return err('Your role can’t send test events', 403);
  const body = await req.json().catch(() => ({}));
  try {
    const r = await sendTestPing(String(body?.webhookId ?? ''), WORKSPACE, { id: user.sub, name: user.name || null });
    if (!r) return err('Webhook not found', 404);
    return ok({ ok: r.ok, status: r.status, ms: r.ms, error: r.error });
  } catch (e) {
    if (isMissingSchema(e)) return err(WEBHOOKS_MIGRATION_NEEDED, 503);
    console.error('POST /api/developers/test error:', (e as Error)?.message || e);
    return err('Couldn’t send the test event', 500);
  }
});
