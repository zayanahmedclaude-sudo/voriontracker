import { NextRequest } from 'next/server';
import { pErr, pOk, requireStaff } from '@/lib/platform/auth';
import { usageReport, type UsagePeriod } from '@/lib/platform/usage';

export const dynamic = 'force-dynamic';

const PERIODS: UsagePeriod[] = ['30d', 'month', 'last_month'];

// Usage & cost per workspace (platform console). ?period=30d|month|last_month
export async function GET(req: NextRequest) {
  const staff = await requireStaff(req, 'view_tenants');
  if (!('id' in staff)) return staff;
  const raw = req.nextUrl.searchParams.get('period') || '30d';
  const period = (PERIODS as string[]).includes(raw) ? (raw as UsagePeriod) : '30d';
  try {
    return pOk(await usageReport(period));
  } catch (e: any) {
    console.error('[platform] usage report failed:', e?.message || e);
    return pErr('Couldn’t load usage', 500);
  }
}
