import { NextRequest } from 'next/server';
import { requireAuth, ok, err } from '@/lib/api';
import { sql, queryRows, wsId } from '@/lib/db';
import { ensureMonitoringSchema } from '@/lib/schema';
import { agentOk } from '@/lib/agent-version';
import { isMissingSchema } from '@/lib/access';
import { LEGACY_NOTICE_TEXT, LEGACY_NOTICE_VERSION, loadNotices } from '@/lib/compliance';

import { tenantRoute } from '@/lib/tenant-context';

// The monitoring notice the desktop app shows before tracking starts.
// After migrations/20261212_insights.sql the text is the latest version in
// Privacy & compliance → Notices (version 1 keeps the version string the app
// already knows); before it, the built-in notice below. Acknowledging also
// records the person's consent to that version (monitoring_consents).

const NOTICE_VERSION = LEGACY_NOTICE_VERSION;
const NOTICE_TEXT = LEGACY_NOTICE_TEXT;

type Shown = { text: string; label: string; version: number | null };

/** The notice to show: the latest published version, or the built-in one before the migration. */
async function currentNotice(asked?: unknown): Promise<Shown> {
  let notices = null;
  try {
    notices = await loadNotices(wsId());
  } catch (e) {
    console.warn('[disclosure] notice lookup failed:', (e as Error)?.message || e);
  }
  if (!notices?.length) return { text: NOTICE_TEXT, label: NOTICE_VERSION, version: null };
  // An acknowledgment names the version the app showed; fall back to the latest.
  const label = String(asked ?? '').trim();
  const n = (label && notices.find((x) => x.label === label)) || notices[0];
  return { text: n.body, label: n.label, version: n.version };
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  await ensureMonitoringSchema();

  const deviceId = String(new URL(req.url).searchParams.get('deviceId') || '').trim();
  if (!deviceId) return err('deviceId is required', 400);

  const notice = await currentNotice();
  const rows = await sql`
    SELECT disclosure_acknowledged_at, disclosure_version
    FROM device_registrations
    WHERE device_id = ${deviceId} AND workspace_id = ${wsId()}
    LIMIT 1
  `;
  const record = rows?.[0];

  return agentOk(req, user, {
    noticeText: notice.text,
    noticeVersion: notice.label,
    acknowledged: Boolean(record?.disclosure_acknowledged_at && record?.disclosure_version === notice.label),
    acknowledgedAt: record?.disclosure_acknowledged_at ?? null,
  });
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  await ensureMonitoringSchema();

  const body = await req.json().catch(() => null);
  const deviceId = String(body?.deviceId || '').trim();
  const hostname = String(body?.hostname || '').trim() || null;
  const appVersion = String(body?.appVersion || '').trim() || null;
  const osPlatform = String(body?.osPlatform || '').trim() || null;
  const osVersion = String(body?.osVersion || '').trim() || null;
  const installScope = String(body?.installScope || '').trim() || null;

  if (!deviceId) return err('deviceId is required', 400);

  const notice = await currentNotice(body?.noticeVersion);

  await sql`
    INSERT INTO device_registrations (
      workspace_id, device_id, employee_id, hostname, os_platform, os_version, app_version,
      install_scope, disclosure_acknowledged_at, disclosure_acknowledged_by,
      disclosure_version, is_company_device, last_seen_at, updated_at
    )
    VALUES (
      ${wsId()}, ${deviceId}, ${user.sub}, ${hostname}, ${osPlatform}, ${osVersion}, ${appVersion},
      ${installScope}, NOW(), ${user.sub}, ${notice.label}, TRUE, NOW(), NOW()
    )
    ON CONFLICT (workspace_id, device_id) DO UPDATE SET
      employee_id = EXCLUDED.employee_id,
      hostname = COALESCE(EXCLUDED.hostname, device_registrations.hostname),
      os_platform = COALESCE(EXCLUDED.os_platform, device_registrations.os_platform),
      os_version = COALESCE(EXCLUDED.os_version, device_registrations.os_version),
      app_version = COALESCE(EXCLUDED.app_version, device_registrations.app_version),
      install_scope = COALESCE(EXCLUDED.install_scope, device_registrations.install_scope),
      disclosure_acknowledged_at = NOW(),
      disclosure_acknowledged_by = EXCLUDED.disclosure_acknowledged_by,
      disclosure_version = EXCLUDED.disclosure_version,
      is_company_device = TRUE,
      last_seen_at = NOW(),
      updated_at = NOW()
  `;

  await sql`
    INSERT INTO device_monitoring_acknowledgments (
      workspace_id, device_id, employee_id, hostname, notice_text, notice_version
    )
    VALUES (${wsId()}, ${deviceId}, ${user.sub}, ${hostname}, ${notice.text}, ${notice.label})
  `;

  // Consent to this notice version (first acceptance per person and version is kept).
  if (notice.version != null) {
    try {
      await queryRows(
        `INSERT INTO monitoring_consents (workspace_id, employee_id, notice_version, device_id, source)
         VALUES ($1, $2, $3, $4, 'agent')
         ON CONFLICT (workspace_id, employee_id, notice_version)
         DO UPDATE SET device_id = COALESCE(monitoring_consents.device_id, EXCLUDED.device_id)`,
        [wsId(), user.sub, notice.version, deviceId],
      );
    } catch (e) {
      if (!isMissingSchema(e)) console.warn('[disclosure] consent not recorded:', (e as Error)?.message || e);
    }
  }

  return agentOk(req, user, { ok: true, noticeVersion: notice.label });
});
