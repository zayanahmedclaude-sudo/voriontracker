import { NextRequest } from 'next/server';
import { pq, ptx } from '@/lib/platform/db';
import { pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';
import { invalidateFlags } from '@/lib/platform/flags';

export const dynamic = 'force-dynamic';

// One flag. PATCH, one change per call:
//   { workspaceId, enabled }   on/off for one tenant
//   { all: boolean }           on/off for every tenant (sets the default, clears overrides)
//   { archive: true }          removes it from the matrix (treated as off everywhere)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ key: string }> }) {
  const staff = await requireStaff(req, 'feature_flags');
  if (!('id' in staff)) return staff;
  const { key } = await ctx.params;
  const [flag] = await pq<{ name: string }>(`SELECT name FROM feature_flags WHERE key = $1 AND archived_at IS NULL`, [key]);
  if (!flag) return pErr('Flag not found', 404);
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }

  if (body?.workspaceId !== undefined) {
    const ws = String(body.workspaceId);
    if (!UUID.test(ws) || typeof body.enabled !== 'boolean') return pErr('Invalid request');
    const [t] = await pq<{ name: string }>(`SELECT name FROM workspaces WHERE id = $1 AND deleted_at IS NULL`, [ws]);
    if (!t) return pErr('Tenant not found', 404);
    await pq(`INSERT INTO feature_flag_overrides (flag_key, workspace_id, enabled, updated_by) VALUES ($1, $2, $3, $4)
              ON CONFLICT (flag_key, workspace_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [key, ws, body.enabled, staff.id]);
    invalidateFlags();
    await platformAudit(req, { actor: staff, action: `Flag ${body.enabled ? 'on' : 'off'}: ${flag.name} for ${t.name}`, workspaceId: ws, targetType: 'flag', targetId: key });
    return pOk({ ok: true });
  }

  if (typeof body?.all === 'boolean') {
    await ptx(async (c) => {
      await c.query(`UPDATE feature_flags SET default_enabled = $2 WHERE key = $1`, [key, body.all]);
      await c.query(`DELETE FROM feature_flag_overrides WHERE flag_key = $1`, [key]);
    });
    invalidateFlags();
    await platformAudit(req, { actor: staff, action: `Flag ${body.all ? 'enabled' : 'disabled'} for all tenants: ${flag.name}`, targetType: 'flag', targetId: key });
    return pOk({ ok: true });
  }

  if (body?.archive === true) {
    await pq(`UPDATE feature_flags SET archived_at = now() WHERE key = $1`, [key]);
    invalidateFlags();
    await platformAudit(req, { actor: staff, action: `Feature flag archived: ${flag.name}`, targetType: 'flag', targetId: key });
    return pOk({ ok: true });
  }

  return pErr('Nothing to change');
}
