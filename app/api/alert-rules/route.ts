import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { sql } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { canDo } from '@/lib/workforce';
import { DEFAULT_WORKSPACE_ID } from '@/lib/workforce-jobs';
import { getAlertRules, invalidateAlertRules, isRuleKey } from '@/lib/alert-rules';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Incidents → Alert rules: which security events notify admins.
//   GET                    { migrated, rules: [{ key, label, description, enabled }] }   Incidents r
//   PUT { key, enabled }   switch one rule                                               Incidents u
// Needs migrations/20261212_insights.sql for PUT; before it every rule is on.

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'incidents', 'r'))) return err('Your role can’t see incidents', 403);
  try {
    return ok(await getAlertRules());
  } catch (e: any) {
    console.error('GET /api/alert-rules error:', e?.message || e);
    return err('Internal server error', 500);
  }
});

export const PUT = tenantRoute(async function PUT(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'incidents', 'u'))) return err('Your role can’t change alert rules', 403);
  const body = await req.json().catch(() => null);
  const key = typeof body?.key === 'string' ? body.key : '';
  if (!isRuleKey(key) || typeof body?.enabled !== 'boolean') return err('Choose a rule and on or off', 400);
  try {
    await sql`
      INSERT INTO alert_rules (workspace_id, rule_key, enabled, updated_by, updated_at)
      VALUES (${DEFAULT_WORKSPACE_ID}, ${key}, ${body.enabled}, ${user.sub}, NOW())
      ON CONFLICT (workspace_id, rule_key) DO UPDATE
        SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = NOW()
    `;
    invalidateAlertRules();
    return ok(await getAlertRules());
  } catch (e: any) {
    if (isMissingSchema(e)) return err('Needs the Phase 6 database update (migrations/20261212_insights.sql)', 503);
    console.error('PUT /api/alert-rules error:', e?.message || e);
    return err('Internal server error', 500);
  }
});
