import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';
import { PLANS, TENANT_COLUMNS, TENANT_FROM, workspaceUsage } from '@/lib/platform/tenants';
import { SignupError, checkOwnerEmail, cleanWorkspaceInput, createWorkspace, loadSignupSettings, sendOwnerInvite } from '@/lib/workspace-create';

export const dynamic = 'force-dynamic';

// Tenants list (prototype pTenants). Closed workspaces are left out.
// POST (Billing): create a tenant for a customer (prototype "Create tenant").
//   { company, ownerName, ownerEmail, plan, seatLimit, status: 'trial'|'active', timezone, shiftStart, shiftEnd }
//   The owner gets an invitation email to set their password.

export async function GET(req: NextRequest) {
  const staff = await requireStaff(req, 'view_tenants');
  if (!('id' in staff)) return staff;
  const rows = await pq<any>(`SELECT ${TENANT_COLUMNS} ${TENANT_FROM} WHERE w.deleted_at IS NULL ORDER BY w.created_at`);
  const usage = await Promise.all(rows.map((r) => workspaceUsage(r.id)));
  return pOk({ tenants: rows.map((r, i) => ({ ...r, usage: usage[i] })), plans: PLANS, canCreate: staff.permissions.includes('billing'), can: { billing: staff.permissions.includes('billing') } });
}

export async function POST(req: NextRequest) {
  const staff = await requireStaff(req, 'billing');
  if (!('id' in staff)) return staff;
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  try {
    const input = cleanWorkspaceInput(body);
    if (input.plan && !(PLANS as readonly string[]).includes(input.plan)) return pErr('Pick a plan');
    const settings = await loadSignupSettings();
    // Staff may create a workspace for any domain (e.g. a customer on Gmail), but never a duplicate email.
    await checkOwnerEmail(input.ownerEmail, { ...settings, require_work_email: false, blocked_email_domains: [] });
    const status = body?.status === 'active' ? 'active' : 'trial';
    const created = await createWorkspace({
      ...input, ownerPasswordHash: null, plan: input.plan || settings.default_plan, region: input.region || settings.default_region,
      status, trialDays: Number(body?.trialDays) || settings.trial_days || 14, createdBy: staff.name,
    });
    let invited = true;
    await sendOwnerInvite(created.workspaceId, input.ownerEmail).catch((e) => { invited = false; console.warn('[platform] owner invite failed:', e?.message || e); });
    await platformAudit(req, { actor: staff, action: `Tenant created: ${input.company}`, workspaceId: created.workspaceId, targetType: 'workspace', targetId: created.workspaceId, details: { owner: input.ownerEmail, status } });
    return pOk({ ok: true, id: created.workspaceId, enrollmentCode: created.enrollmentCode, invited }, 201);
  } catch (e: any) {
    if (e instanceof SignupError) return pErr(e.message, e.status);
    console.error('[platform] create tenant failed:', e?.message || e);
    return pErr('Couldn’t create the tenant', 500);
  }
}
