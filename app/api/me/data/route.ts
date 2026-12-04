import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { buildPersonDataExport } from '@/lib/data-export';
import { createExportAccessLog } from '@/lib/export-access';
import { isPortalRole } from '@/lib/portal';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// "Download my data": everything HourKeepr keeps about the signed-in person,
// as rows the page turns into a CSV (built by lib/data-export.ts, shared with
// Privacy & compliance data requests). The download is recorded in the audit log.

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!isPortalRole(user.role)) return err('Not available for your role', 403);
  try {
    const { profile, attendance, screenshots, devices, requests } = await buildPersonDataExport(user.sub);
    await createExportAccessLog({
      actorUserId: user.sub, actorName: user.name || null, actorEmail: profile?.email || null,
      exportType: 'my_data', target: 'employee_portal', details: { screenshots: screenshots.length, shifts: attendance.length },
    }).catch(() => {});
    return ok({ profile, attendance, screenshots, devices, requests });
  } catch (e: any) {
    console.error('GET /api/me/data error:', e?.message || e);
    return err('Couldn’t prepare your data', 500);
  }
});
