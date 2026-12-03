import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';
import { flagKeyFromName, invalidateFlags } from '@/lib/platform/flags';

export const dynamic = 'force-dynamic';

// Feature flags (prototype pFlags). GET the matrix; POST { name, description?, onForHome? } creates one.

export async function GET(req: NextRequest) {
  const staff = await requireStaff(req, 'feature_flags');
  if (!('id' in staff)) return staff;
  const [flags, overrides, tenants] = await Promise.all([
    pq(`SELECT key, name, description, default_enabled, created_at FROM feature_flags WHERE archived_at IS NULL ORDER BY created_at, key`),
    pq(`SELECT o.flag_key, o.workspace_id, o.enabled FROM feature_flag_overrides o JOIN feature_flags f ON f.key = o.flag_key WHERE f.archived_at IS NULL`),
    pq(`SELECT id, name, plan, is_platform_home FROM workspaces WHERE deleted_at IS NULL ORDER BY is_platform_home DESC, created_at`),
  ]);
  return pOk({ flags, overrides, tenants });
}

export async function POST(req: NextRequest) {
  const staff = await requireStaff(req, 'feature_flags');
  if (!('id' in staff)) return staff;
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  const name = String(body?.name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  const key = flagKeyFromName(name);
  if (!name || !key) return pErr('Give the flag a name');
  const description = String(body?.description || '').trim().slice(0, 300) || null;
  const [exists] = await pq<{ archived: boolean }>(`SELECT archived_at IS NOT NULL AS archived FROM feature_flags WHERE key = $1`, [key]);
  if (exists) return pErr(exists.archived ? 'An archived flag already uses that name' : 'A flag with that name already exists', 409);
  await pq(`INSERT INTO feature_flags (key, name, description, created_by) VALUES ($1, $2, $3, $4)`, [key, name, description, staff.id]);
  if (body?.onForHome) {
    await pq(`INSERT INTO feature_flag_overrides (flag_key, workspace_id, enabled, updated_by)
              SELECT $1, id, true, $2 FROM workspaces WHERE is_platform_home AND deleted_at IS NULL`, [key, staff.id]);
  }
  invalidateFlags();
  await platformAudit(req, { actor: staff, action: `Feature flag created: ${name}`, targetType: 'flag', targetId: key });
  return pOk({ key }, 201);
}
