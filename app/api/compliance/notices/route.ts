import { NextRequest } from 'next/server';
import { err, ok } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { COMPLIANCE_MIGRATION_NEEDED, loadNotices } from '@/lib/compliance';
import { DEFAULT_WORKSPACE_ID, complianceUser } from '../_lib';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Monitoring notice versions.
//   GET          all versions, newest first
//   POST { body } publish the next version. The desktop app shows it and asks
//                 everyone to acknowledge it again (app/api/agent/disclosure).

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await complianceUser(req, 'r');
  if ('status' in user) return user;
  try {
    const notices = await loadNotices(DEFAULT_WORKSPACE_ID);
    return ok({ migrated: notices !== null, notices: notices || [] });
  } catch (e) {
    console.error('GET /api/compliance/notices error:', (e as any)?.message || e);
    return err('Couldn’t load notices', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await complianceUser(req, 'u');
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  const text = String(body?.body ?? '').replace(/\r\n/g, '\n').trim();
  if (text.length < 40) return err('Write the full notice (at least 40 characters)', 400);
  if (text.length > 5000) return err('Keep the notice under 5,000 characters', 400);
  try {
    const [row] = await queryRows(
      `INSERT INTO monitoring_notices (workspace_id, version, body, published_by)
       SELECT $1, COALESCE(MAX(version), 0) + 1, $2, $3 FROM monitoring_notices WHERE workspace_id = $1
       RETURNING version, published_at`,
      [DEFAULT_WORKSPACE_ID, text, user.sub],
    );
    return ok({ version: row.version, publishedAt: row.published_at }, 201);
  } catch (e: any) {
    if (isMissingSchema(e)) return err(COMPLIANCE_MIGRATION_NEEDED, 503);
    if (e?.code === '23505') return err('Someone published a version at the same moment. Reload and try again.', 409);
    console.error('POST /api/compliance/notices error:', e?.message || e);
    return err('Couldn’t publish the notice', 500);
  }
});
