import { NextRequest } from 'next/server';
import { getEntitlements } from '@/lib/entitlements';
import { requireAuth, ok, err } from '@/lib/api';
import { getEffectivePolicyForEmployee, listEffectiveBlockedApps, listEffectiveBlockedWebsites } from '@/lib/security';
import { sql, wsId } from '@/lib/db';
import { requireAgentProtocol } from '@/lib/screenshot-protocol';
import { agentOk } from '@/lib/agent-version';
import { getSettings } from '@/lib/settings';
import { effectiveShifts } from '@/lib/workforce';
import { addDays, currentShiftDate } from '@/lib/shifts';
import { getAgentInsightsBundle } from '@/lib/agent-insights';
import { tenantRoute } from '@/lib/tenant-context';

// One small, agent-only read replaces the three independently-polled policy routes.
export const GET = tenantRoute(async function GET(req: NextRequest) {
  const protocolError = requireAgentProtocol(req);
  if (protocolError) return protocolError;
  const user = await requireAuth(req);
  if ('status' in user) return user;

  try {
    const rows = await sql`SELECT email, department_id FROM public.profiles WHERE id = ${user.sub} AND workspace_id = ${wsId()} LIMIT 1`;
    const profile = rows?.[0];
    const context = { employeeId: user.sub, employeeEmail: profile?.email || null, departmentId: profile?.department_id || null };
    // This person's shift windows (today's shift date and the next one), resolved on the server.
    // The desktop app uses them as-is and never works out shifts itself.
    const shiftDate = currentShiftDate();
    const shiftWindows = await effectiveShifts([user.sub], [addDays(shiftDate, -1), shiftDate, addDays(shiftDate, 1)])
      .then(({ shifts }) => [...(shifts.get(user.sub)?.entries() || [])]
        .filter(([, s]) => s.kind === 'shift' && s.startUtc && s.endUtc)
        .map(([date, s]) => ({ date, startUtc: s.startUtc, endUtc: s.endUtc, timeZone: s.timeZone, start: s.start, end: s.end })))
      .catch(() => [] as any[]);
    const [policy, blockedApps, blockedWebsites, settings, insights] = await Promise.all([
      getEffectivePolicyForEmployee(context),
      listEffectiveBlockedApps({ departmentId: context.departmentId, employeeEmail: context.employeeEmail }),
      listEffectiveBlockedWebsites({ departmentId: context.departmentId, employeeEmail: context.employeeEmail }),
      getSettings().catch(() => null),
      getAgentInsightsBundle().catch(() => null),
    ]);
    const ent = await getEntitlements();
    return agentOk(req, user, {
      policy: { blockApps: policy.blockApps, blockWebsites: policy.blockWebsites, killProcess: policy.killProcess, showWarning: policy.showWarning, updatedAt: policy.updatedAt },
      blockedApps,
      blockedWebsites,
      // Workspace settings (Settings → Tracking). Agents before 1.3 ignore this.
      tracking: settings ? {
        captureIntervalSec: settings.screenshotIntervalSec,
        // Plan switch (Platform console): false = take no screenshots at all.
        screenshotsEnabled: ent.screenshots,
        usbMonitoring: ent.usb,
        idleAfterSec: settings.idleAfterSec,
        timezone: settings.timezone,
        // Workspace shift (Settings → General), e.g. 16:00 → 07:00 crosses midnight. workDays: 0 = Sunday.
        shiftStart: settings.shiftStart,
        shiftEnd: settings.shiftEnd,
        workDays: settings.workDays,
        shiftWindows,
      } : null,
      // Phase 6 (agents before it ignore these): AI tools matched on the device, and integrity settings.
      aiTools: insights?.aiTools || [],
      integrity: insights?.integrity || null,
    });
  } catch (error: any) {
    console.error('GET /api/agent/policy-bundle error:', error?.message || error);
    return err('Internal server error', 500);
  }
});
