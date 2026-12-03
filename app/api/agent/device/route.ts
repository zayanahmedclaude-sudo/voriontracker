import { NextRequest } from 'next/server';
import { err, ok } from '@/lib/api';
import { getDevicePrincipal } from '@/lib/device-auth';
import { sql } from '@/lib/db';
import { createSecurityEvent } from '@/lib/security';
import { tenantRoute } from '@/lib/tenant-context';
import { getWorkspaceRuntime } from '@/lib/platform-runtime';

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const device = await getDevicePrincipal(req);
  if (!device) return err('Unknown or revoked device token', 401);
  // The supervisor and the agent store the company this device belongs to.
  const workspace = await getWorkspaceRuntime(device.workspaceId);
  return ok({ device, workspace: { id: workspace.id, name: workspace.name, status: workspace.status } });
});

// Called by the supervisor during a full (Control Panel) uninstall: the
// computer revokes its own credential so it leaves the active device list.
export const DELETE = tenantRoute(async function DELETE(req: NextRequest) {
  const device = await getDevicePrincipal(req);
  if (!device) return err('Unknown or revoked device token', 401);
  await sql`UPDATE devices SET status='revoked', revoked_at=NOW(), updated_at=NOW() WHERE id=${device.id} AND workspace_id=${device.workspaceId} AND status <> 'revoked'`;
  await createSecurityEvent({ employeeId: device.assignedEmployeeId, computerName: device.deviceName, eventType: 'device_uninstalled', value: device.id, actionTaken: 'revoked' })
    .catch(error => console.error('Device uninstall audit failed', error));
  return ok({ revoked: true, id: device.id });
});
