import { NextRequest } from 'next/server';
import { pOk, requireStaff } from '@/lib/platform/auth';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const staff = await requireStaff(req);
  if (!('id' in staff)) return staff;
  const { sessionId: _sid, ...me } = staff;
  return pOk({ staff: me });
}
