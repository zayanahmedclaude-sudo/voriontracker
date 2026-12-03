import { timingSafeEqual } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { runScreenshotRetention } from '@/lib/screenshot-retention';
import { jobWorkspaces } from '@/lib/workforce-jobs';
import { runWithWorkspace } from '@/lib/tenant-context';
import { tenantRoute } from '@/lib/tenant-context';

// Screenshot retention stays with this cron (see lib/retention.ts for the split).
// The period is the workspace's Privacy & compliance setting (14 days before
// migrations/20261212_insights.sql), and people on legal hold are skipped.
// The result also reports retentionDays and heldPeople.

export const runtime = 'nodejs';
export const maxDuration = 30;

function json(data: unknown, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function isAuthorized(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;

  const expected = `Bearer ${secret}`;
  const actual = req.headers.get('authorization') || '';
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(actual);
  return expectedBuffer.length === actualBuffer.length && timingSafeEqual(expectedBuffer, actualBuffer);
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  if (!isAuthorized(req)) return json({ error: 'Unauthorized' }, 401);
  if (!process.env.DATABASE_URL) return json({ error: 'Server misconfigured' }, 500);

  const dryRun = req.nextUrl.searchParams.get('dryRun') === 'true';

  try {
    // One pass per company: each uses its own retention period and legal holds.
    const results: Record<string, unknown> = {};
    for (const workspaceId of await jobWorkspaces()) {
      results[workspaceId] = await runWithWorkspace(workspaceId, () => runScreenshotRetention({ dryRun, workspaceId }));
    }
    return json({ success: true, workspaces: results });
  } catch (error: any) {
    console.error('[cron:screenshot-retention] failed', {
      category: error?.code || error?.name || 'unknown',
      message: error?.message || String(error),
    });
    return json({ success: false, error: 'Failed to run screenshot retention cleanup' }, 500);
  }
});
