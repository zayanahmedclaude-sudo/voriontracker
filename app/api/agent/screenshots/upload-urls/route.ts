import { NextRequest } from 'next/server';
import { requireAuth, err } from '@/lib/api';
import { tenantRoute } from '@/lib/tenant-context';

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;

  return err('Legacy screenshot upload endpoint is disabled. Use /api/r2/screenshot-upload-urls.', 410);
});
