import { NextRequest } from 'next/server';
import { getPlatformRuntime } from '@/lib/platform-runtime';
import { ok, requireAuth } from '@/lib/api';
import { liveAnnouncementsFor } from '@/lib/platform/announcements';
import { DEFAULT_WORKSPACE_ID } from '@/lib/platform/tenants';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Tenant side: announcements from HourKeepr for the signed-in person's company.
// Tokens carry no workspace yet (that's step 7.3), so everyone is in the
// default workspace until then. Never fails the page: errors return [].

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const ws = String((user as { ws?: string }).ws || DEFAULT_WORKSPACE_ID);
  try {
    const [announcements, platform] = await Promise.all([liveAnnouncementsFor(ws), getPlatformRuntime().catch(() => null)]);
    return ok({ announcements, maintenance: platform?.maintenance.on ? platform.maintenance : null });
  } catch {
    return ok({ announcements: [] });
  }
});
