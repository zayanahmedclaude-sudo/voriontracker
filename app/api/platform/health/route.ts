import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { pOk, requireStaff } from '@/lib/platform/auth';
import { getHealthReport } from '@/lib/health';

export const dynamic = 'force-dynamic';

// Platform health (prototype pPHealth). Reuses the workspace Health checks
// (database, cache, R2, realtime, LiveKit, desktop fleet) and adds platform
// numbers. One region for now; per-region rows come with data residency.

export async function GET(req: NextRequest) {
  const staff = await requireStaff(req, 'platform_health');
  if (!('id' in staff)) return staff;
  const [report, tenants, staffOnline] = await Promise.all([
    getHealthReport(),
    pq<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM workspaces WHERE deleted_at IS NULL GROUP BY status`),
    pq<{ n: number }>(`SELECT count(DISTINCT staff_id)::int AS n FROM platform_staff_sessions
                        WHERE revoked_at IS NULL AND expires_at > now() AND last_seen_at > now() - interval '30 minutes'`),
  ]);
  return pOk({
    status: report.status,
    checkedAt: report.checkedAt,
    checks: report.checks,
    fleet: report.fleet,
    runtime: { uptimeSeconds: report.runtime.uptimeSeconds, nodeVersion: report.runtime.nodeVersion, memoryRssMb: report.runtime.memoryRssMb,
      loggedErrors: report.runtime.loggedErrors, unhandledErrors: report.runtime.unhandledErrors },
    alerts: report.prometheus.alerts,
    tenants: Object.fromEntries(tenants.map((t) => [t.status, t.n])),
    staffOnline: staffOnline[0]?.n || 0,
  });
}
