import { NextRequest } from 'next/server';
import { getEntitlements } from '@/lib/entitlements';
import { requireAuth, ok, err } from '@/lib/api';
import { createSecurityEvent } from '@/lib/security';
import { emitSocketEvent } from '@/lib/socket';
import { announceIncidentIfNew, isRuleEnabled } from '@/lib/alert-rules';
import { canMonitorAll, normalizeRole } from '@/lib/roles';
import { tenantRoute } from '@/lib/tenant-context';

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const role = normalizeRole(user.role);

  try {
    const body = await req.json();
    const targetEmployeeId =
      canMonitorAll(role)
        ? body?.employee_id || body?.employeeId || user.sub || null
        : user.sub || null;
    const eventType = String(body?.event_type || body?.eventType || '').trim();
    // Plan without USB monitoring: USB events aren't recorded.
    if (/usb/i.test(eventType) && !(await getEntitlements()).usb) return ok({ skipped: 'usb_monitoring_disabled' });
    const event = await createSecurityEvent({
      employeeId: targetEmployeeId,
      computerName: body?.computer_name || body?.computerName || null,
      eventType: String(body?.event_type || body?.eventType || '').trim(),
      value: body?.value ? String(body.value) : null,
      actionTaken: body?.action_taken || body?.actionTaken || null,
    });

    // Incidents → Alert rules: the event is stored above either way; a rule
    // that is off only stops admins being told.
    if (await isRuleEnabled(event.eventType)) try {
      announceIncidentIfNew({ eventType: event.eventType, employeeId: event.employeeId, computerName: event.computerName, createdAt: event.createdAt });
      await emitSocketEvent('security-event', {
        id: event.id,
        employeeId: event.employeeId,
        employeeName: null,
        computerName: event.computerName,
        eventType: event.eventType,
        value: event.value,
        actionTaken: event.actionTaken,
        createdAt: event.createdAt,
      }, { toAdmins: true });
    } catch (socketError) {
      console.warn('Socket security-event notification failed', socketError);
    }

    return ok(event, 201);
  } catch (e: any) {
    console.error('POST /api/security/events error:', e?.message || e);
    return err(e?.message || 'Internal server error', 500);
  }
});
