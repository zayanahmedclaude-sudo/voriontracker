import { NextRequest } from 'next/server';
import { pq } from '@/lib/platform/db';
import { pOk, requireStaff } from '@/lib/platform/auth';
import { TENANT_COLUMNS, TENANT_FROM, workspaceUsage } from '@/lib/platform/tenants';

export const dynamic = 'force-dynamic';

// Tenants list (prototype pTenants). Closed workspaces are left out.

export async function GET(req: NextRequest) {
  const staff = await requireStaff(req, 'view_tenants');
  if (!('id' in staff)) return staff;
  const rows = await pq<any>(`SELECT ${TENANT_COLUMNS} ${TENANT_FROM} WHERE w.deleted_at IS NULL ORDER BY w.is_platform_home DESC, w.created_at`);
  const usage = await Promise.all(rows.map((r) => workspaceUsage(r.id)));
  return pOk({ tenants: rows.map((r, i) => ({ ...r, usage: usage[i] })) });
}
