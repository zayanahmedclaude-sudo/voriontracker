import { sql, wsId } from './db';
import { runWithWorkspace } from './tenant-context';
import { preferencesFor, timelineDetails, visibleEmployeeIds } from './timeline-service';
import { scheduledWindow, nextExportAt } from './timeline-policy';
import { addDays, workspaceTimeZone, currentShiftDate } from './shifts';
import { getSettings } from './settings';
import { makeTimelineExport } from './timeline-export';
import { sendScreenshotFlagReportEmail, hasSmtpConfig } from './mailer';
import { normalizeRole } from './roles';
import type { TokenPayload } from './auth';
import { ensureTimelineSchema } from './timeline-schema';

export async function collectTimelineNotifications(user: TokenPayload) {
  const prefs=await preferencesFor(user.sub), ids=await visibleEmployeeIds(user);
  if(!ids.length)return;
  await getSettings().catch(()=>null); // loads the workspace shift
  const date=currentShiftDate();
  const {configs}=await timelineDetails(ids);
  const ws=wsId();
  const employees=await sql`SELECT p.id,p.full_name,es.current_status,es.last_activity,
    (SELECT MIN(check_in) FROM attendance a WHERE a.workspace_id=p.workspace_id AND a.employee_id=p.id AND check_in>=${date}::date+INTERVAL '11 hours') AS check_in,
    (SELECT COALESCE(SUM(total_minutes),0) FROM attendance a WHERE a.workspace_id=p.workspace_id AND a.employee_id=p.id AND check_in>=${date}::date+INTERVAL '11 hours') AS minutes,
    (SELECT created_at FROM timeline_events e WHERE e.workspace_id=p.workspace_id AND e.employee_id=p.id AND e.label='Idle detected' ORDER BY created_at DESC LIMIT 1) AS idle_start
    FROM public.profiles p LEFT JOIN employee_status es ON es.employee_id=p.id AND es.workspace_id=p.workspace_id
    WHERE p.workspace_id=${ws} AND p.id=ANY(${ids}::uuid[])`;
  const add=async(employee:string,key:string,message:string,flagged=false)=>{
    await sql`INSERT INTO timeline_notifications(user_id,employee_id,event_key,message,flagged,workspace_id) VALUES(${user.sub},${employee},${key},${message},${flagged},${ws}) ON CONFLICT(user_id,event_key) DO NOTHING`;
  };
  for(const r of employees){
    const idle=r.current_status==='idle' && r.idle_start ? (Date.now()-new Date(r.idle_start).getTime())/60000:0;
    if(idle>=prefs.threshold)await add(r.id,`${date}:${r.id}:idle:${new Date(r.idle_start).toISOString()}`,`${r.full_name} has been idle for ${Math.floor(idle)} min, above the ${prefs.threshold} min threshold.`);
    const stale=r.last_activity ? (Date.now()-new Date(r.last_activity).getTime())/60000:Infinity;
    if(prefs.offlineAlerts && stale>=prefs.offlineMinutes)await add(r.id,`${date}:${r.id}:offline:${r.last_activity ? new Date(r.last_activity).toISOString():'never'}`,`${r.full_name} is offline; no update within ${prefs.offlineMinutes} minutes.`);
    const schedule=configs.find((c:any)=>c.employee_id===r.id)?.schedule || [];
    const window=scheduledWindow(schedule,date);
    if(prefs.missedAlerts && window && !r.check_in && Date.now()>=window.start.getTime()+prefs.missedMinutes*60000 && Date.now()<window.end.getTime())await add(r.id,`${date}:${r.id}:missed`,`${r.full_name} missed check-in by more than ${prefs.missedMinutes} minutes.`);
    if(Number(r.minutes)>=540)await add(r.id,`${date}:${r.id}:target`,`${r.full_name} reached 100% of the daily work target.`);
  }
  const flags=await sql`SELECT * FROM timeline_events WHERE workspace_id=${ws} AND employee_id=ANY(${ids}::uuid[]) AND flagged=TRUE AND created_at>NOW()-INTERVAL '24 hours'`;
  for(const event of flags){const employee=employees.find((r:any)=>r.id===event.employee_id);await add(event.employee_id,`flag:${event.id}`,`${employee?.full_name || 'Employee'}: ${event.label} at ${new Date(event.created_at).toLocaleTimeString('en-GB',{timeZone:workspaceTimeZone()})}. ${event.detail}`,true);}
  if(prefs.weeklyEmail && new Date(`${date}T12:00:00Z`).getUTCDay()===1) await add(user.sub,`weekly:${date}`,`Weekly timeline summary ending ${date}`);
}
export async function runTimelineWorker() {
  await ensureTimelineSchema();
  // Leases keep overlapping invocations from sending the same work concurrently.
  // Cross-tenant job: find everyone with timeline preferences in any company, then
  // handle each person inside their own workspace (settings, zone, visibility).
  // tenant-sql: global (job scan across workspaces; each owner runs in runWithWorkspace)
  const owners=await sql`SELECT p.id,p.full_name,p.email,p.role,p.department_id,p.workspace_id::text AS ws FROM timeline_preferences t JOIN public.profiles p ON p.id=t.user_id AND p.workspace_id=t.workspace_id WHERE COALESCE(p.account_status,'active')='active'`;
  let sent=0,failed=0;
  for(const owner of owners) await runWithWorkspace(owner.ws, async()=>{
    await getSettings().catch(()=>null);
    const user:TokenPayload={sub:owner.id,name:owner.full_name,role:normalizeRole(owner.role),teamId:owner.department_id,ws:owner.ws};
    await collectTimelineNotifications(user);
    const prefs=await preferencesFor(owner.id);
    const permittedIds=await visibleEmployeeIds(user);
    if(!hasSmtpConfig())return;
    const messages=await sql`UPDATE timeline_notifications SET lease_until=NOW()+INTERVAL '10 minutes'
      WHERE workspace_id=${owner.ws} AND id IN (SELECT id FROM timeline_notifications WHERE workspace_id=${owner.ws} AND user_id=${owner.id} AND email_sent_at IS NULL
        AND (employee_id=ANY(${permittedIds}::uuid[]) OR event_key LIKE 'weekly:%')
        AND (${prefs.channel!=='in-app'} OR event_key LIKE 'weekly:%') AND created_at>NOW()-INTERVAL '1 day'
        AND (lease_until IS NULL OR lease_until<NOW()) ORDER BY created_at LIMIT 30 FOR UPDATE SKIP LOCKED) RETURNING *`;
    for(const message of messages){try{
      const attachments=[];
      if(message.event_key.startsWith('weekly:')){const end=message.event_key.slice(7);attachments.push({filename:`timeline-weekly-${end}.pdf`,content:await makeTimelineExport(user,addDays(end,-7),addDays(end,-1),'pdf')});}
      await sendScreenshotFlagReportEmail({to:[owner.email],subject:message.flagged?'HourKeepr: flagged timeline event':'HourKeepr timeline notification',text:message.message,html:'',attachments});
      await sql`UPDATE timeline_notifications SET email_sent_at=NOW(),lease_until=NULL WHERE id=${message.id} AND workspace_id=${owner.ws}`;sent++;
    }catch(e:any){failed++;console.error('Timeline notification delivery failed',e.message);}}
  });
  if(hasSmtpConfig()){
    // tenant-sql: global (due exports across workspaces; each job then runs in its own workspace)
    const jobs=await sql`UPDATE timeline_exports SET lease_until=NOW()+INTERVAL '10 minutes' WHERE id IN
      (SELECT id FROM timeline_exports WHERE enabled=TRUE AND next_run<=NOW() AND (lease_until IS NULL OR lease_until<NOW()) ORDER BY next_run LIMIT 10 FOR UPDATE SKIP LOCKED) RETURNING *`;
    for(const job of jobs) await runWithWorkspace(String(job.workspace_id), async()=>{try{
      await getSettings().catch(()=>null);
      const [owner]=await sql`SELECT id,full_name,role,department_id FROM public.profiles WHERE id=${job.user_id} AND workspace_id=${job.workspace_id} AND COALESCE(account_status,'active')='active'`;
      if(!owner){await sql`UPDATE timeline_exports SET enabled=FALSE,lease_until=NULL WHERE id=${job.id} AND workspace_id=${job.workspace_id}`;return;}
      const user:TokenPayload={sub:owner.id,name:owner.full_name,role:normalizeRole(owner.role),teamId:owner.department_id,ws:String(job.workspace_id)};
      const end=addDays(currentShiftDate(),-1),start=addDays(end,job.frequency==='weekly'?-6:job.frequency==='monthly'?-29:0);
      const content=await makeTimelineExport(user,start,end,job.format);
      await sendScreenshotFlagReportEmail({to:[job.recipient],subject:`HourKeepr ${job.frequency} timeline report`,text:`Employee timeline for ${start} to ${end}.`,html:'',attachments:[{filename:`timeline-${start}-${end}.${job.format}`,content}]});
      await sql`UPDATE timeline_exports SET next_run=${nextExportAt(job.frequency)},last_sent=NOW(),last_error=NULL,lease_until=NULL WHERE id=${job.id} AND workspace_id=${job.workspace_id}`;sent++;
    }catch(e:any){failed++;await sql`UPDATE timeline_exports SET last_error=${String(e.message).slice(0,500)} WHERE id=${job.id} AND workspace_id=${job.workspace_id}`;}});
  }
  // Preserve attendance source records. Only the dedicated timeline evidence/feed expires.
  // Platform-wide 90-day housekeeping (same rule for every company; per-plan retention comes with 7.3).
  // tenant-sql: global (age-based housekeeping across workspaces)
  await sql`DELETE FROM timeline_notifications WHERE created_at<NOW()-INTERVAL '90 days'`;
  // tenant-sql: global (age-based housekeeping across workspaces)
  await sql`DELETE FROM timeline_events WHERE created_at<NOW()-INTERVAL '90 days'`;
  return {sent,failed};
}
