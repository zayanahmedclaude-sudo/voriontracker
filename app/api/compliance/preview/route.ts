import { NextRequest } from 'next/server';
import { err, ok } from '@/lib/api';
import { currentShiftDate } from '@/lib/shifts';
import { previewRetention } from '@/lib/retention';
import { DEFAULT_WORKSPACE_ID, complianceUser } from '../_lib';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Preview clean-up: what retention would delete right now, people on legal
// hold excluded. Counts only (SELECT); nothing is changed.

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await complianceUser(req, 'r');
  if ('status' in user) return user;
  try {
    return ok(await previewRetention(DEFAULT_WORKSPACE_ID, currentShiftDate()));
  } catch (e) {
    console.error('GET /api/compliance/preview error:', (e as any)?.message || e);
    return err('Couldn’t count what a clean-up would delete', 500);
  }
});
