import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';
import { SignupError, createWorkspace, inviteIntoWorkspace, loadSignupSettings } from '@/lib/workspace-create';
import { hasSmtpConfig, sendInviteEmail } from '@/lib/mailer';
import { appOrigin } from '@/lib/platform/staff';

export const dynamic = 'force-dynamic';

// A signup waiting for approval. POST { action: 'approve' } creates the
// workspace from what the person entered (lib/workspace-create) and emails
// them; POST { action: 'decline', note? } closes it.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const staff = await requireStaff(req, 'view_tenants');
  if (!('id' in staff)) return staff;
  const { id } = await ctx.params;
  if (!UUID.test(id)) return pErr('Signup not found', 404);
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  if (body?.action === 'approve') {
    if (!staff.permissions.includes('billing') && staff.roleKey !== 'owner') return pErr('Your staff role can’t approve workspaces', 403);
    // Claim it first so two staff can't approve the same request twice.
    const [r] = await pq<any>(
      `UPDATE signup_requests SET decided_by = $2, decided_at = now()
        WHERE id = $1 AND status = 'pending' AND decided_by IS NULL RETURNING company_name, owner_name, owner_email, details`, [id, staff.id]);
    if (!r) return pErr('That signup was already decided', 409);
    const d = r.details || {};
    try {
      const settings = await loadSignupSettings();
      const created = await createWorkspace({
        company: r.company_name, ownerName: r.owner_name, ownerEmail: String(r.owner_email).toLowerCase(),
        ownerPasswordHash: d.passwordHash || null, region: d.region || settings.default_region, plan: d.plan || settings.default_plan,
        seatLimit: d.seatLimit ?? null, status: 'trial', trialDays: settings.trial_days ?? 14,
        timezone: d.timezone, shiftStart: d.shiftStart, shiftEnd: d.shiftEnd, workDays: d.workDays,
        screenshotIntervalSec: d.screenshotIntervalSec ?? 600, blurScreenshots: d.blurScreenshots !== false, aiEnabled: d.aiEnabled !== false,
        createdBy: `${staff.name} (approved signup)`,
      });
      const invites = Array.isArray(d.invites) && d.invites.length ? await inviteIntoWorkspace(created.workspaceId, d.invites, d.inviteRole || 'employee') : [];
      // The password hash isn't needed any more.
      await pq(`UPDATE signup_requests SET status = 'approved', workspace_id = $2, details = details - 'passwordHash' WHERE id = $1`, [id, created.workspaceId]);
      let emailed = false;
      if (hasSmtpConfig()) {
        const base = appOrigin(req);
        await sendInviteEmail({ to: r.owner_email, name: r.owner_name, role: `owner of ${r.company_name}`, actionUrl: `${base}/login` })
          .then(() => { emailed = true; }).catch((e) => console.warn('[signup approve] email failed:', e?.message || e));
      }
      await platformAudit(req, { actor: staff, action: `Signup approved: ${r.company_name}`, workspaceId: created.workspaceId, targetType: 'signup', targetId: id, details: { invited: invites.filter((i) => i.ok).length } });
      return pOk({ ok: true, workspaceId: created.workspaceId, enrollmentCode: created.enrollmentCode, emailed });
    } catch (e: any) {
      await pq(`UPDATE signup_requests SET decided_by = NULL, decided_at = NULL WHERE id = $1 AND status = 'pending'`, [id]).catch(() => undefined);
      return pErr(e instanceof SignupError ? e.message : 'Couldn’t create the workspace', e instanceof SignupError ? e.status : 500);
    }
  }
  if (body?.action !== 'decline') return pErr('Unknown action');
  const note = String(body.note || '').trim().slice(0, 300) || null;
  const [r] = await pq<{ company_name: string }>(
    `UPDATE signup_requests SET status = 'declined', decided_by = $2, decided_at = now(), decision_note = $3
      WHERE id = $1 AND status = 'pending' AND decided_by IS NULL RETURNING company_name`, [id, staff.id, note]);
  if (!r) return pErr('That signup was already decided', 409);
  await platformAudit(req, { actor: staff, action: `Signup declined: ${r.company_name}`, targetType: 'signup', targetId: id, details: note ? { note } : {} });
  return pOk({ ok: true });
}
