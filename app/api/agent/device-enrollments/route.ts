import crypto from 'crypto';
import { NextRequest } from 'next/server';
import { err, ok } from '@/lib/api';
import { ensureMonitoringSchema } from '@/lib/schema';
import { sql } from '@/lib/db';
import { clientIp } from '@/lib/api-keys';
import { ENROLL_CODE_HEADER, checkEnrollRateLimit, codeFromRequest, codeRequired, decideEnrollment, enrollmentCodesMigrated, resolveEnrollmentCode } from '@/lib/enrollment-codes';
import { tenantRoute } from '@/lib/tenant-context';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Anyone can call POST (the agent has no credential yet). Since Phase 7.4 a
// request carries the company's enrollment code (body `enrollmentCode` or the
// X-Vorion-Enroll-Code header), which names the workspace; an admin still
// approves every device in Devices. See lib/enrollment-codes.ts for the rules.
export const POST = tenantRoute(async function POST(req:NextRequest){
  const limit=checkEnrollRateLimit(clientIp(req)||'unknown');
  if(!limit.allowed)return err('Too many enrollment requests; try again shortly',429,{'Retry-After':String(limit.retryAfterSec)});
  const body=await req.json().catch(()=>null);const deviceName=String(body?.deviceName||'').trim();const employeeName=String(body?.employeeName||'').trim();const publicKey=String(body?.publicKey||'').trim();
  if(!deviceName||deviceName.length>120)return err('Computer name is required',400);
  if(!employeeName||employeeName.length>120)return err('Employee name is required',400);
  if(publicKey.length>4096)return err('Invalid enrollment public key',400);
  try{const key=crypto.createPublicKey(publicKey);if(key.asymmetricKeyType!=='rsa')throw new Error();}catch{return err('Invalid enrollment public key',400);}
  await ensureMonitoringSchema();
  const migrated=await enrollmentCodesMigrated();
  if(!migrated){
    // tenant-sql: global (only before migration 20261214, when every enrollment went to the default workspace)
    const [pending]=await sql`INSERT INTO pending_device_enrollments(device_name,requested_employee_name,public_key) VALUES(${deviceName},${employeeName},${publicKey}) RETURNING id,device_name,requested_employee_name,status,expires_at`;
    return ok({request:pending},201);
  }
  const code=codeFromRequest(body,req.headers.get(ENROLL_CODE_HEADER));
  const decision=decideEnrollment({migrated,code,resolvedWorkspaceId:code?await resolveEnrollmentCode(code):null,codeRequired:code?false:await codeRequired()});
  if(!decision.ok)return err(decision.error,decision.status);
  const [pending]=await sql`INSERT INTO pending_device_enrollments(device_name,requested_employee_name,public_key,workspace_id,enrollment_code_hint) VALUES(${deviceName},${employeeName},${publicKey},${decision.workspaceId},${decision.codeHint}) RETURNING id,device_name,requested_employee_name,status,expires_at`;
  return ok({request:pending},201);
});

export const GET = tenantRoute(async function GET(req:NextRequest){
  const id=String(req.nextUrl.searchParams.get('id')||'');if(!UUID.test(id))return err('Invalid enrollment request',400);
  await ensureMonitoringSchema();
  // tenant-sql: global (anonymous poll by the unguessable request id the device holds)
  const [request]=await sql`UPDATE pending_device_enrollments SET status='expired' WHERE id=${id} AND status='pending' AND expires_at<=NOW() RETURNING id`;
  // tenant-sql: global (anonymous poll by the unguessable request id the device holds; it learns its workspace here)
  const [row]=await sql`SELECT id,status,expires_at,encrypted_token,workspace_id::text AS workspace_id FROM pending_device_enrollments WHERE id=${id}`;
  if(!row)return err('Enrollment request not found',404);
  const approved=row.status==='approved';
  return ok({request:{id:row.id,status:row.status,expires_at:row.expires_at,encrypted_token:approved?row.encrypted_token:null,workspace_id:approved?row.workspace_id:null}});
});
