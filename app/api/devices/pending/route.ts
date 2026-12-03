import crypto from 'crypto';
import { NextRequest } from 'next/server';
import { err, ok, requireRole } from '@/lib/api';
import { createDeviceToken, hashDeviceToken } from '@/lib/device-auth';
import { ensureMonitoringSchema } from '@/lib/schema';
import { sql, withTransaction, wsId } from '@/lib/db';
import { tenantRoute } from '@/lib/tenant-context';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireRole(req, 'superadmin', 'admin');
  if ('status' in user) return user;
  await ensureMonitoringSchema();
  // workspace_id / enrollment_code_hint arrive with 20261214_agent_enrollment_codes.sql;
  // read through to_jsonb so the list keeps working before that migration.
  return ok(await sql`SELECT p.id, p.device_name, p.requested_employee_name, p.status, p.created_at, p.expires_at,
      to_jsonb(p)->>'workspace_id' AS workspace_id, w.name AS workspace_name, to_jsonb(p)->>'enrollment_code_hint' AS code_hint
    FROM pending_device_enrollments p
    LEFT JOIN workspaces w ON w.id::text = to_jsonb(p)->>'workspace_id'
    WHERE p.status='pending' AND p.expires_at>NOW() ORDER BY p.created_at DESC`);
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireRole(req, 'superadmin', 'admin');
  if ('status' in user) return user;
  const body = await req.json().catch(() => null);
  const id = String(body?.id || '');
  const employee = String(body?.assignedEmployeeId || '') || null;
  // Re-installs of the same computer: the admin may retire the old enrollment
  // in the same step so the employee doesn't keep a stale duplicate.
  const replaceIds: string[] = Array.isArray(body?.replaceDeviceIds) ? body.replaceDeviceIds.map((v: unknown) => String(v || '')) : [];
  if (!UUID.test(id) || (employee && !UUID.test(employee)) || replaceIds.length > 20 || replaceIds.some(v => !UUID.test(v))) return err('Invalid approval request', 400);
  await ensureMonitoringSchema();

  try {
    const device = await withTransaction(async client => {
      const pending = (await client.query(
        `SELECT * FROM pending_device_enrollments WHERE id=$1 AND workspace_id=$2 AND status='pending' AND expires_at>NOW() FOR UPDATE`,
        [id, wsId()],
      )).rows[0];
      if (!pending) throw new Error('Pending request expired or was already handled');
      if (employee) {
        const assignable = await client.query(
          "SELECT id FROM public.profiles WHERE id=$1 AND workspace_id=$2 AND role NOT IN ('superadmin', 'super_admin', 'admin', 'executive')",
          [employee, wsId()],
        );
        if (!assignable.rowCount) throw new Error('The selected account cannot be assigned to a device');
      }
      const token = createDeviceToken();
      const encrypted = crypto.publicEncrypt({ key: pending.public_key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(token)).toString('base64');
      const created = (await client.query(
        `INSERT INTO devices(token_hash,device_name,assigned_employee_id,workspace_id) VALUES($1,$2,$3,$4) RETURNING id,device_name,status,assigned_employee_id`,
        [hashDeviceToken(token), pending.device_name, employee, wsId()],
      )).rows[0];
      await client.query(
        `UPDATE pending_device_enrollments SET status='approved',assigned_employee_id=$2,approved_by=$3,device_id=$4,encrypted_token=$5,approved_at=NOW() WHERE id=$1 AND workspace_id=$6`,
        [id, employee, user.sub, created.id, encrypted, wsId()],
      );
      if (replaceIds.length) {
        await client.query(
          `UPDATE devices SET status='revoked', revoked_at=NOW(), updated_at=NOW() WHERE id = ANY($1::uuid[]) AND id <> $2 AND workspace_id = $3 AND status <> 'revoked'`,
          [replaceIds, created.id, wsId()],
        );
      }
      return created;
    });
    return ok({ device });
  } catch (error: any) {
    return err(error.message || 'Unable to approve device', 409);
  }
});
