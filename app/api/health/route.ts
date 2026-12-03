import { NextResponse } from 'next/server';
import { tenantRoute } from '@/lib/tenant-context';

export const GET = tenantRoute(function GET() {
  return NextResponse.json({ ok: true });
});
