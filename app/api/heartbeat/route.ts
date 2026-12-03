import { isValidZone } from '@/lib/shift-resolve';
import { NextRequest } from 'next/server';
import { sql, wsId } from '@/lib/db';
import { requireAuth, ok, err } from '@/lib/api';
import { emitSocketEvent } from '@/lib/socket';
import { normalizePresenceStatus } from '@/lib/status';
import { ensureMonitoringSchema } from '@/lib/schema';
import { requireAgentProtocol } from '@/lib/screenshot-protocol';
import { agentOk } from '@/lib/agent-version';
import { checkScreenshotSilence, raiseCaptureHealthAlert } from '@/lib/capture-health';
import { tenantRoute } from '@/lib/tenant-context';
import { agentRuntimePayload } from '@/lib/platform-runtime';

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const protocolError = requireAgentProtocol(req);
  if (protocolError) return protocolError;
  const user = await requireAuth(req);
  if ('status' in user) return user;
  await ensureMonitoringSchema();

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return err('Invalid or empty JSON body', 400);
  }
  const { currentApp, activityPct, status: currentStatus, deviceId, hostname, appVersion, osPlatform, osVersion, installScope, capture, timeZone } = body;
  // Presence freshness must use the server clock. Agent clocks can be skewed,
  // which otherwise makes one dashboard consider a heartbeat stale while
  // another has just received the corresponding live event.
  const now = new Date().toISOString();

  try {
    const statusValue = normalizePresenceStatus(currentStatus);

    // Agents from 1.2.0 report their unsent screenshot backlog; older ones send
    // nothing, which leaves the column NULL ("unknown").
    const queueDepth = Number(capture?.queueDepth);
    const pendingScreenshots = Number.isFinite(queueDepth) && queueDepth >= 0 ? Math.min(Math.round(queueDepth), 1_000_000) : null;
    await sql`
      INSERT INTO employee_status(workspace_id, employee_id, current_status, current_app, last_activity, updated_at, pending_screenshots)
      VALUES(${wsId()}, ${user.sub}, ${statusValue}, ${currentApp ?? null}, ${now}, NOW(), ${pendingScreenshots})
      ON CONFLICT (employee_id) DO UPDATE
      SET current_status = ${statusValue}, current_app = ${currentApp ?? null}, last_activity = ${now}, updated_at = NOW(),
          pending_screenshots = ${pendingScreenshots}
    `;

    // The desktop app sends the computer's time zone. Keep when it first differed,
    // so People can show "time zone changed: travelling?" after 24 hours.
    if (typeof timeZone === 'string' && timeZone.length <= 64 && isValidZone(timeZone)) {
      await sql`
        UPDATE public.profiles
           SET detected_time_zone = ${timeZone},
               detected_time_zone_since = CASE WHEN detected_time_zone IS DISTINCT FROM ${timeZone} THEN NOW() ELSE detected_time_zone_since END
         WHERE id = ${user.sub} AND workspace_id = ${wsId()} AND detected_time_zone IS DISTINCT FROM ${timeZone}
      `.catch(() => null);
    }

    if (deviceId) {
      await sql`
        INSERT INTO device_registrations (
          workspace_id, device_id, employee_id, hostname, os_platform, os_version, app_version,
          install_scope, is_company_device, last_seen_at, updated_at
        )
        VALUES (
          ${wsId()}, ${String(deviceId)}, ${user.sub}, ${hostname || null}, ${osPlatform || null}, ${osVersion || null},
          ${appVersion || null}, ${installScope || null}, TRUE, NOW(), NOW()
        )
        ON CONFLICT (workspace_id, device_id) DO UPDATE SET
          employee_id = EXCLUDED.employee_id,
          hostname = COALESCE(EXCLUDED.hostname, device_registrations.hostname),
          os_platform = COALESCE(EXCLUDED.os_platform, device_registrations.os_platform),
          os_version = COALESCE(EXCLUDED.os_version, device_registrations.os_version),
          app_version = COALESCE(EXCLUDED.app_version, device_registrations.app_version),
          install_scope = COALESCE(EXCLUDED.install_scope, device_registrations.install_scope),
          is_company_device = TRUE,
          last_seen_at = NOW(),
          updated_at = NOW()
      `;
    }

    const payload = {
      employeeId: user.sub,
      employeeName: user.name,
      status: statusValue,
      currentApp: currentApp || null,
      activityPct: activityPct ?? null,
      lastActivity: now,
      timestamp: now,
      pendingScreenshots,
    };

    await emitSocketEvent('employee-status', payload, { toAdmins: true });
    await emitSocketEvent('employee-activity-updated', payload, { toAdmins: true });

    // Capture-health checks must never break presence updates.
    // Only agents new enough to send a capture report are checked: older ones
    // don't say when the screen is locked, which would cause false alerts.
    if (deviceId && capture && typeof capture === 'object') {
      const captureReport = capture;
      const alertTarget = { employeeId: user.sub, employeeName: user.name || null, deviceId: String(deviceId), hostname: hostname || null };
      await checkScreenshotSilence({ ...alertTarget, presenceStatus: statusValue, agentReport: captureReport })
        .catch((error: any) => console.error('screenshot silence check failed:', error?.message || error));
      if (captureReport.deviceEnrollment === 'invalid_or_revoked') {
        await raiseCaptureHealthAlert({ ...alertTarget, type: 'device_enrollment_invalid', metadata: { agentReport: captureReport } })
          .catch((error: any) => console.error('device enrollment alert failed:', error?.message || error));
      }
    }

    // Phase 7.4: the agent learns (and stores) its company and the maintenance switch.
    return agentOk(req, user, { ok: true, ...(await agentRuntimePayload().catch(() => ({}))) });
  } catch (e: any) {
    console.error('POST /api/heartbeat error:', e?.message || e);
    return err(e?.message || 'Internal server error', 500);
  }
});
