// Platform side of support access (lib/support-access.ts has the tenant side).
// Runs on the platform pool (owner role), across workspaces on purpose.

import { pq } from './db';
import { hasSmtpConfig, sendNoticeEmail } from '@/lib/mailer';

export const SUPPORT_COLUMNS = `a.id::text, a.workspace_id::text, w.name AS workspace_name, a.staff_name, a.reason, a.scope, a.duration_min,
  a.status, a.break_glass, a.requested_at, a.decided_by_name, a.decided_at, a.expires_at, a.ended_at, a.ended_by, a.opened_count`;

/** Tells the company: a bell message to each admin, and an email to the owner. Best effort. */
export async function notifyWorkspaceAdmins(workspaceId: string, title: string, text: string) {
  try {
    // tenant-sql: scoped (every row written and read here carries this workspace_id)
    const admins = await pq<{ id: string; email: string }>(
      `SELECT id::text, email FROM public.profiles WHERE workspace_id = $1 AND role IN ('superadmin', 'admin') AND COALESCE(account_status, 'active') = 'active'`,
      [workspaceId]);
    for (const a of admins) {
      await pq(
        `INSERT INTO public.alerts (workspace_id, employee_id, alert_type, title, description, severity, status, metadata)
         VALUES ($1, $2, 'support_access', $3, $4, 'medium', 'open', '{}'::jsonb)`,
        [workspaceId, a.id, title, text]);
    }
    const [owner] = await pq<{ email: string }>(`SELECT p.email FROM workspaces w JOIN public.profiles p ON p.id = w.owner_id WHERE w.id = $1`, [workspaceId]);
    if (owner?.email && hasSmtpConfig()) await sendNoticeEmail({ to: owner.email, subject: title, text });
  } catch (e: any) {
    console.warn('[support] notify failed:', e?.message || e);
  }
}
