// Background worker: calls /api/cron/timeline once a minute. That route runs
// the timeline work and lib/workforce-jobs.ts (auto-checkout, daily roll-up,
// retention, hourly screenshot retention, webhook deliveries).
// In production it runs as the `worker` service in docker-compose.yml (same
// image as the backend, env from .env); locally it reads .env.local if dotenv is installed.
const path=require('node:path');
try{require('dotenv').config({path:path.join(__dirname,'../.env.local'),quiet:true});}catch{/* production image: env comes from the container */}
const base=process.env.TIMELINE_WORKER_URL || 'http://127.0.0.1:3000';
if(!process.env.CRON_SECRET)throw new Error('CRON_SECRET is required');
async function run(){
  try{const response=await fetch(`${base.replace(/\/$/,'')}/api/cron/timeline`,{headers:{Authorization:`Bearer ${process.env.CRON_SECRET}`},signal:AbortSignal.timeout(290000)});if(!response.ok)throw new Error(`Worker returned HTTP ${response.status}`);console.log('[timeline-worker]',JSON.stringify(await response.json()));}
  catch(e){console.error('[timeline-worker]',e.message);}
}
let stopping=false;
for(const sig of ['SIGTERM','SIGINT'])process.on(sig,()=>{stopping=true;console.log('[timeline-worker] stopping');process.exit(0);});
async function loop(){if(stopping)return;await run();setTimeout(loop,60000);}
void loop();
