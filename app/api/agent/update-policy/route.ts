import { NextRequest } from 'next/server';
import { ok, err } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { getTokenFromRequest } from '@/lib/auth';
import { getDevicePrincipal } from '@/lib/device-auth';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Desktop agent update rings (migrations/20261225_agent_update_rings.sql).
// GET ?version=x.y.z  (employee or device token) -> { allowed, ring, maxVersion }
//   early   every release
//   stable  up to Platform settings → Stable agent version (no value = every release)
//   paused  no automatic updates
// Before the migration everything is allowed, as before rings existed.

const VERSION = /^\d+\.\d+\.\d+$/;
const cmp = (a: string, b: string) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = getTokenFromRequest(req);
  const device = user ? null : await getDevicePrincipal(req);
  if (!user && !device) return err('Unauthorized', 401);
  const version = String(req.nextUrl.searchParams.get('version') || '').trim().replace(/^v/, '');
  if (!VERSION.test(version)) return err('version must be x.y.z', 400);
  let ring = 'stable';
  let maxVersion: string | null = null;
  try {
    const [row] = await queryRows(
      `SELECT e.update_ring, (SELECT stable_agent_version FROM platform_settings LIMIT 1) AS stable
         FROM workspace_entitlements e WHERE e.workspace_id = $1`,
      [wsId()],
    );
    ring = String(row?.update_ring || 'stable');
    maxVersion = row?.stable && VERSION.test(String(row.stable)) ? String(row.stable) : null;
    if (!row) {
      // tenant-sql: global (platform setting, no workspace)
      const [p] = await queryRows(`SELECT stable_agent_version FROM platform_settings LIMIT 1`);
      maxVersion = p?.stable_agent_version && VERSION.test(String(p.stable_agent_version)) ? String(p.stable_agent_version) : null;
    }
  } catch (e: any) {
    if (!['42703', '42P01'].includes(String(e?.code))) throw e;
    return ok({ allowed: true, ring: 'stable', maxVersion: null }); // before the migration
  }
  const allowed = ring === 'early' ? true : ring === 'paused' ? false : !maxVersion || cmp(version, maxVersion) <= 0;
  return ok({ allowed, ring, maxVersion: ring === 'early' ? null : ring === 'paused' ? null : maxVersion });
});
