// app/api/recordings/route.ts
import { NextRequest } from 'next/server';
import { sql, wsId } from '@/lib/db';
import { requireAuth, ok, err } from '@/lib/api';
import { canMonitorAll, normalizeRole } from '@/lib/roles';
import { tenantRoute } from '@/lib/tenant-context';

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;

  return err('Legacy recording uploads are disabled. Upload video bytes directly to R2, then POST metadata to the recording-specific commit endpoint.', 410);
});

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  const role = normalizeRole(user.role);

  const { searchParams } = new URL(req.url);
  const filterUserId = searchParams.get('userId');
  const limit = parseInt(searchParams.get('limit') || '60');

  let rows;
  if (role === 'employee') {
    rows = await sql`
      SELECT r.*, p.full_name AS user_name
      FROM recordings r
      JOIN public.profiles p ON p.id = r.employee_id
      WHERE r.employee_id = ${user.sub} AND r.workspace_id = ${wsId()}
      ORDER BY r.created_at DESC
        LIMIT ${limit}
      `;
  } else if (canMonitorAll(role) && filterUserId) {
    rows = await sql`
      SELECT r.*, p.full_name AS user_name
      FROM recordings r
      JOIN public.profiles p ON p.id = r.employee_id
      WHERE r.employee_id = ${filterUserId} AND r.workspace_id = ${wsId()}
      ORDER BY r.created_at DESC
      LIMIT ${limit}
    `;
  } else if (canMonitorAll(role)) {
    rows = await sql`
      SELECT r.*, p.full_name AS user_name
      FROM recordings r
      JOIN public.profiles p ON p.id = r.employee_id
      WHERE r.workspace_id = ${wsId()}
      ORDER BY r.created_at DESC
      LIMIT ${limit}
    `;
  } else {
    return err('Forbidden', 403);
  }

  return ok(rows);
});
