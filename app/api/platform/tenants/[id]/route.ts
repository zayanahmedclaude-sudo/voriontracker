import { NextRequest } from 'next/server';
import { pq, ptx } from '@/lib/platform/db';
import { pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';
import { clearPlatformRuntimeCache } from '@/lib/platform-runtime';
import { clearEntitlementsCache } from '@/lib/entitlements';
import { FEATURES, PLANS, TENANT_COLUMNS, TENANT_FROM, workspaceUsage, type FeatureKey } from '@/lib/platform/tenants';

export const dynamic = 'force-dynamic';

// One tenant (prototype pTenant).
// GET needs View tenants. PATCH, one change per call:
//   { name }                                   Billing   rename (also Settings → Company name)
//   { plan, seatLimit, status, trialEndsAt }   Billing   plan, seats, trial/active
//   { action: 'suspend', reason, confirm } / 'resume'   Billing (confirm = the company's exact name)   users and agents of a suspended tenant are refused (lib/workspace-status)
//   { features: {...}, retentionDays }         Feature flags

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FEATURE_KEYS = FEATURES.map(([k]) => k) as string[];
const FEATURE_LABEL = Object.fromEntries(FEATURES.map(([k, l]) => [k, l])) as Record<string, string>;

async function load(id: string) {
  const [t] = await pq<any>(`SELECT ${TENANT_COLUMNS} ${TENANT_FROM} WHERE w.id = $1 AND w.deleted_at IS NULL`, [id]);
  return t || null;
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const staff = await requireStaff(req, 'view_tenants');
  if (!('id' in staff)) return staff;
  const { id } = await ctx.params;
  if (!UUID.test(id)) return pErr('Tenant not found', 404);
  const t = await load(id);
  if (!t) return pErr('Tenant not found', 404);
  const [usage, activity] = await Promise.all([
    workspaceUsage(id),
    pq(`SELECT id::text, at, actor_label, action FROM platform_audit WHERE workspace_id = $1 ORDER BY id DESC LIMIT 12`, [id]),
  ]);
  return pOk({
    tenant: { ...t, usage, activity },
    plans: PLANS,
    features: FEATURES.map(([key, label, hint]) => ({ key, label, hint })),
    can: { billing: staff.permissions.includes('billing'), features: staff.permissions.includes('feature_flags') },
  });
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const staff = await requireStaff(req, 'view_tenants');
  if (!('id' in staff)) return staff;
  const { id } = await ctx.params;
  if (!UUID.test(id)) return pErr('Tenant not found', 404);
  const t = await load(id);
  if (!t) return pErr('Tenant not found', 404);
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  const need = (p: 'billing' | 'feature_flags') => (staff.permissions.includes(p) ? null : pErr('Your staff role can’t do this', 403));
  const audit = (action: string, details?: Record<string, unknown>) =>
    platformAudit(req, { actor: staff, action, workspaceId: id, targetType: 'workspace', targetId: id, details });

  // Rename -------------------------------------------------------------------
  if (body?.name !== undefined) {
    const denied = need('billing'); if (denied) return denied;
    const name = String(body.name || '').trim().replace(/\s+/g, ' ');
    if (!name || name.length > 120) return pErr('Enter a company name (up to 120 characters)');
    if (name === t.name) return pOk({ ok: true });
    await ptx(async (c) => {
      await c.query(`UPDATE workspaces SET name = $2, updated_at = now() WHERE id = $1`, [id, name]);
      await c.query(`UPDATE public.workspace_settings SET company_name = $2, updated_at = now() WHERE workspace_id = $1`, [id, name]);
    });
    await audit(`Tenant renamed: ${t.name} to ${name}`);
    return pOk({ ok: true });
  }

  // Suspend / resume -----------------------------------------------------------
  if (body?.action === 'suspend' || body?.action === 'resume') {
    const denied = need('billing'); if (denied) return denied;
    if (body.action === 'suspend') {
      // Same safety as Close tenant: the request must repeat the company's exact name.
      if (String(body.confirm || '').trim() !== t.name) return pErr('Type the company’s exact name to confirm');
      const reason = String(body.reason || '').trim().slice(0, 300);
      if (!reason) return pErr('Say why the tenant is suspended');
      if (t.status === 'suspended') return pOk({ ok: true });
      await pq(`UPDATE workspaces SET status = 'suspended', suspended_at = now(), suspended_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
      clearPlatformRuntimeCache();
      await audit(`Tenant suspended: ${t.name}`, { reason });
    } else {
      if (t.status !== 'suspended') return pOk({ ok: true });
      await pq(`UPDATE workspaces SET status = 'active', suspended_at = NULL, suspended_reason = NULL, updated_at = now() WHERE id = $1`, [id]);
      clearPlatformRuntimeCache();
      await audit(`Tenant resumed: ${t.name}`);
    }
    return pOk({ ok: true });
  }

  // Plan, seats, trial ---------------------------------------------------------
  if (body?.plan !== undefined || body?.seatLimit !== undefined || body?.status !== undefined) {
    const denied = need('billing'); if (denied) return denied;
    // Fields that aren't sent keep their current value.
    const plan = body.plan === undefined ? (t.plan ?? null) : body.plan === null || body.plan === '' ? null : String(body.plan);
    if (plan !== null && !(PLANS as readonly string[]).includes(plan)) return pErr('Pick a plan');
    const seatRaw = body.seatLimit;
    const seatLimit = seatRaw === undefined ? (t.seat_limit ?? null) : seatRaw === null || seatRaw === '' ? null : Number(seatRaw);
    if (seatLimit !== null && (!Number.isInteger(seatLimit) || seatLimit < 0 || seatLimit > 100000)) return pErr('Seats must be a whole number');
    const status = String(body.status || t.status);
    if (!['trial', 'active'].includes(status) && status !== t.status) return pErr('Use Suspend or Resume to change that status');
    if (t.status === 'suspended' && status !== 'suspended') return pErr('Resume the tenant first');
    let trialEnds: string | null = null;
    if (status === 'trial') {
      const d = new Date(String(body.trialEndsAt || t.trial_ends_at || ''));
      if (Number.isNaN(d.getTime()) || d.getTime() < Date.now()) return pErr('Pick a trial end date in the future');
      trialEnds = d.toISOString();
    }
    await pq(`UPDATE workspaces SET plan = $2, seat_limit = $3, status = $4, trial_ends_at = $5, updated_at = now() WHERE id = $1`,
      [id, plan, seatLimit, status, trialEnds]);
    const changes: string[] = [];
    if ((t.plan || null) !== plan) changes.push(`plan ${t.plan || 'none'} to ${plan || 'none'}`);
    if ((t.seat_limit ?? null) !== seatLimit) changes.push(`seats ${t.seat_limit ?? 'no limit'} to ${seatLimit ?? 'no limit'}`);
    if (t.status !== status) changes.push(`status ${t.status} to ${status}`);
    if (status === 'trial' && String(t.trial_ends_at ? new Date(t.trial_ends_at).toISOString() : '') !== trialEnds) changes.push(`trial ends ${trialEnds!.slice(0, 10)}`);
    if (changes.length) await audit(`Tenant plan changed: ${t.name} (${changes.join(', ')})`);
    return pOk({ ok: true });
  }

  // Desktop agent update ring (migrations/20261225) -------------------------------
  if (body?.updateRing !== undefined) {
    const denied = need('feature_flags'); if (denied) return denied;
    const ring = String(body.updateRing);
    if (!['early', 'stable', 'paused'].includes(ring)) return pErr('Pick early, stable or paused');
    try {
      await pq(`INSERT INTO workspace_entitlements (workspace_id) VALUES ($1) ON CONFLICT (workspace_id) DO NOTHING`, [id]);
      await pq(`UPDATE workspace_entitlements SET update_ring = $2, updated_at = now(), updated_by = $3 WHERE workspace_id = $1`, [id, ring, staff.id]);
    } catch (e: any) {
      if (String(e?.code) === '42703') return pErr('Apply migrations/20261225_agent_update_rings.sql first', 503);
      throw e;
    }
    await audit(`Agent update ring for ${t.name}: ${ring}`);
    return pOk({ ok: true });
  }

  // Features and retention -----------------------------------------------------
  if (body?.features !== undefined || body?.retentionDays !== undefined) {
    const denied = need('feature_flags'); if (denied) return denied;
    const f = body.features && typeof body.features === 'object' ? body.features : {};
    const keys = Object.keys(f);
    if (keys.some((k) => !FEATURE_KEYS.includes(k) || typeof f[k] !== 'boolean')) return pErr('Unknown feature');
    let retention: number | null | undefined;
    if (body.retentionDays !== undefined) {
      retention = body.retentionDays === null || body.retentionDays === '' ? null : Number(body.retentionDays);
      if (retention !== null && (!Number.isInteger(retention) || retention < 1 || retention > 3650)) return pErr('Retention must be between 1 and 3650 days');
    }
    const sets: string[] = [];
    const vals: unknown[] = [id];
    for (const k of keys) { vals.push(f[k]); sets.push(`${k} = $${vals.length}`); }
    if (retention !== undefined) { vals.push(retention); sets.push(`screenshot_retention_days = $${vals.length}`); }
    if (!sets.length) return pOk({ ok: true });
    vals.push(staff.id);
    await pq(`INSERT INTO workspace_entitlements (workspace_id) VALUES ($1) ON CONFLICT (workspace_id) DO NOTHING`, [id]);
    await pq(`UPDATE workspace_entitlements SET ${sets.join(', ')}, updated_at = now(), updated_by = $${vals.length} WHERE workspace_id = $1`, vals);
    clearEntitlementsCache();
    for (const k of keys) if (f[k] !== t[k]) await audit(`Feature ${f[k] ? 'enabled' : 'disabled'}: ${FEATURE_LABEL[k as FeatureKey]} for ${t.name}`);
    if (retention !== undefined && retention !== (t.screenshot_retention_days ?? null)) {
      await audit(`Screenshot retention for ${t.name}: ${retention === null ? 'default' : `${retention} days`}`);
    }
    return pOk({ ok: true });
  }

  return pErr('Nothing to change');
}

// Close a tenant (prototype "Delete tenant"). Billing permission; the request
// must repeat the company's exact name. The workspace is marked closed: nobody
// can sign in and its agents stop (same enforcement as suspension). Its data is
// kept, so a mistake can be undone by platform engineering; permanent erasure
// is a separate, deliberate job.
export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const staff = await requireStaff(req, 'billing');
  if (!('id' in staff)) return staff;
  const { id } = await ctx.params;
  if (!UUID.test(id)) return pErr('Tenant not found', 404);
  const t = await load(id);
  if (!t) return pErr('Tenant not found', 404);
  let body: any = {};
  try { body = await req.json(); } catch { /* no body */ }
  if (String(body?.confirm || '').trim() !== t.name) return pErr('Type the company’s exact name to confirm');
  await pq(`UPDATE workspaces SET status = 'closed', deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL`, [id]);
  clearPlatformRuntimeCache();
  await platformAudit(req, { actor: staff, action: `Tenant closed: ${t.name}`, workspaceId: id, targetType: 'workspace', targetId: id });
  return pOk({ ok: true });
}
