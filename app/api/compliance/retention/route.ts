import { NextRequest } from 'next/server';
import { err, ok } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { COMPLIANCE_MIGRATION_NEEDED, cleanRetention, loadRetention } from '@/lib/compliance';
import { DEFAULT_WORKSPACE_ID, complianceUser } from '../_lib';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Retention per data type.
//   GET  the workspace's settings
//   PUT  { screenshotsDays: 7|14|30|60|90, activityDays: 30|60|90|180|365|null, recordingsDays: 7|14|30|90|null }
// null = keep everything. Enforced nightly (lib/retention.ts, screenshot-retention cron).

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await complianceUser(req, 'r');
  if ('status' in user) return user;
  try {
    return ok(await loadRetention(DEFAULT_WORKSPACE_ID));
  } catch (e) {
    console.error('GET /api/compliance/retention error:', (e as any)?.message || e);
    return err('Couldn’t load retention', 500);
  }
});

export const PUT = tenantRoute(async function PUT(req: NextRequest) {
  const user = await complianceUser(req, 'u');
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  const s = cleanRetention(body);
  if (typeof s === 'string') return err(s, 400);
  try {
    await queryRows(
      `INSERT INTO insights_settings (workspace_id, retention_screenshots_days, retention_activity_days, retention_recordings_days, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (workspace_id) DO UPDATE SET retention_screenshots_days = EXCLUDED.retention_screenshots_days,
         retention_activity_days = EXCLUDED.retention_activity_days, retention_recordings_days = EXCLUDED.retention_recordings_days,
         updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [DEFAULT_WORKSPACE_ID, s.screenshotsDays, s.activityDays, s.recordingsDays, user.sub],
    );
    return ok({ ok: true, retention: s });
  } catch (e) {
    if (isMissingSchema(e)) return err(COMPLIANCE_MIGRATION_NEEDED, 503);
    console.error('PUT /api/compliance/retention error:', (e as any)?.message || e);
    return err('Couldn’t save retention', 500);
  }
});
