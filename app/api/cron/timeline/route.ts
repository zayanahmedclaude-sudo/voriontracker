import { timingSafeEqual } from 'crypto';
import { NextRequest } from 'next/server';
import { ok, err } from '@/lib/api';
import { runTimelineWorker } from '@/lib/timeline-worker';
import { runWorkforceJobs } from '@/lib/workforce-jobs';
import { tenantRoute } from '@/lib/tenant-context';
export const runtime='nodejs';
export const maxDuration=300;
export const GET = tenantRoute(async function GET(req:NextRequest){
  const secret=process.env.CRON_SECRET, actual=Buffer.from(req.headers.get('authorization')||''),expected=Buffer.from(`Bearer ${secret}`);
  if(!secret||actual.length!==expected.length||!timingSafeEqual(actual,expected))return err('Unauthorized',401);
  try{const timeline=await runTimelineWorker();
    // Per-workspace jobs (auto check-out, daily rollup) in each workspace's time zone; once per shift date.
    const workforce=await runWorkforceJobs().catch((e:any)=>{console.error('Workforce jobs failed',e?.message);return {error:'failed'};});
    return ok({...(timeline as any),workforce});}catch(e:any){console.error('Timeline worker failed',e.message);return err('Timeline worker failed',500);}
});
