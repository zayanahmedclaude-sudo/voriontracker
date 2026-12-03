import { NextRequest } from 'next/server';
import { err, ok } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { trackedPeople } from '@/lib/workforce';
import { COMPLIANCE_MIGRATION_NEEDED, loadNotices } from '@/lib/compliance';
import { DEFAULT_WORKSPACE_ID, complianceUser, messageEmployee } from '../_lib';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// POST: message every active tracked person who hasn't acknowledged the
// current notice version. Goes to their Messages (portal and desktop app),
// the same channel as request decisions.

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await complianceUser(req, 'u');
  if ('status' in user) return user;
  try {
    const notices = await loadNotices(DEFAULT_WORKSPACE_ID);
    if (!notices?.length) return err(COMPLIANCE_MIGRATION_NEEDED, 503);
    const current = notices[0];
    const consented = new Set((await queryRows(
      `SELECT employee_id::text AS id FROM monitoring_consents WHERE workspace_id = $1 AND notice_version = $2`,
      [DEFAULT_WORKSPACE_ID, current.version],
    )).map((r: any) => r.id));
    const pending = (await trackedPeople()).filter((p) => !consented.has(p.id));
    let sent = 0;
    for (const p of pending) {
      if (await messageEmployee(p.id, user, 'Please acknowledge the monitoring notice',
        `Please read and acknowledge the ${current.version > 1 ? 'updated ' : ''}monitoring notice in the Shiftora desktop app.`,
        { notice_version: current.version })) sent += 1;
    }
    return ok({ sent, pending: pending.length });
  } catch (e) {
    if (isMissingSchema(e)) return err(COMPLIANCE_MIGRATION_NEEDED, 503);
    console.error('POST /api/compliance/remind error:', (e as any)?.message || e);
    return err('Couldn’t send the reminders', 500);
  }
});
