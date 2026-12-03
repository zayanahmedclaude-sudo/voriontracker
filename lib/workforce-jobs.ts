// Per-workspace background jobs, run by the timeline worker every minute (or
// any scheduler that calls it at least every 15 minutes).
//
// Each job runs once per workspace per shift date, after that date's boundary
// in the zone that was in force on that date. A run is claimed by inserting a
// marker into job_runs first (ON CONFLICT DO NOTHING), so overlapping workers,
// repeated wake-ups and daylight-saving changes never run a date twice, and a
// late or missed wake-up catches up on the dates it skipped (up to 7 days).
//
// Jobs:
//   auto-checkout  one hour after the report day ends: close sessions left open
//   daily-rollup   one hour after the report day ends: build and cache the day's report
//   retention      once per day: delete data past the workspace's retention (lib/retention.ts)
//   screenshot-retention  once per UTC hour: delete expired screenshot files and clear their links
// Every call also sends due webhook deliveries (lib/webhooks.ts), with retries.
// The daily timeline export keeps its own schedule (timeline_export_jobs.next_run).

import { queryRows } from './db';
import { isMissingSchema } from './access';
import { getSettings } from './settings';
import { getAllDailyRows } from './reports-handler';
import { reconcileWorkspaceAutomaticCheckouts } from './attendance';
import { addDays, currentShiftDate, getTimelineAutoCheckoutCutoffForDate } from './shifts';
import { runRetention } from './retention';
import { runScreenshotRetention } from './screenshot-retention';
import { deliverDueWebhooks } from './webhooks';
import { runWithWorkspace } from './tenant-context';

export const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001';
const CATCH_UP_DAYS = 7;

/** Shift dates whose job boundary has passed by `now`, oldest first (pure). */
export function boundariesPassed(now: Date, boundaryFor: (date: string) => Date, today: string, days = CATCH_UP_DAYS) {
  const out: string[] = [];
  for (let i = days; i >= 0; i--) {
    const d = addDays(today, -i);
    if (boundaryFor(d) <= now) out.push(d);
  }
  return out;
}

/** Claim a run; true when this caller should do the work. */
async function claim(workspaceId: string, job: string, key: string) {
  const rows = await queryRows(
    `INSERT INTO job_runs (workspace_id, job, run_key) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING run_key`,
    [workspaceId, job, key],
  );
  return rows.length > 0;
}

async function note(workspaceId: string, job: string, key: string, details: object) {
  await queryRows(`UPDATE job_runs SET details = $4 WHERE workspace_id = $1 AND job = $2 AND run_key = $3`, [workspaceId, job, key, details]).catch(() => {});
}

/** Workspaces the jobs run for: not deleted. Suspended companies still get retention. */
export async function jobWorkspaces(): Promise<string[]> {
  try {
    const rows = await queryRows(`SELECT id::text FROM workspaces WHERE deleted_at IS NULL ORDER BY created_at`);
    return rows.length ? rows.map((r: any) => r.id) : [DEFAULT_WORKSPACE_ID];
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
    return [DEFAULT_WORKSPACE_ID]; // before 20261209 (no deleted_at): the single workspace
  }
}

export async function runWorkforceJobs(now = new Date()) {
  const ran: Array<{ job: string; date: string; details: object }> = [];
  // Phase 7.1: each company runs in its own tenant context (its zone, its people,
  // its job_runs markers). One company failing doesn't stop the others.
  for (const workspaceId of await jobWorkspaces()) {
    await runWithWorkspace(workspaceId, () => runWorkspaceJobs(workspaceId, now, ran)).catch((e) => {
      console.warn(`[workforce-jobs] workspace ${workspaceId} failed:`, (e as Error)?.message || e);
    });
  }
  // Webhook deliveries are due every minute, not once a day. Each delivery row
  // carries its own workspace, so one pass covers every company.
  try {
    const sent = await deliverDueWebhooks(now);
    if (sent.sent || sent.failed) ran.push({ job: 'webhooks', date: currentShiftDate(now), details: sent });
  } catch (e) {
    if (!isMissingSchema(e)) console.warn('[workforce-jobs] webhook delivery failed:', (e as Error)?.message || e);
  }
  return ran;
}

async function runWorkspaceJobs(workspaceId: string, now: Date, ran: Array<{ job: string; date: string; details: object }>) {
  try {
    await getSettings(true); // loads this workspace's zone history into lib/shifts
    const due = boundariesPassed(now, (d) => getTimelineAutoCheckoutCutoffForDate(d), currentShiftDate(now));
    for (const date of due) {
      if (await claim(workspaceId, 'auto-checkout', date)) {
        const closed = await reconcileWorkspaceAutomaticCheckouts();
        await note(workspaceId, 'auto-checkout', date, { closed });
        ran.push({ job: 'auto-checkout', date, details: { closed } });
      }
      if (await claim(workspaceId, 'daily-rollup', date)) {
        const rows = await getAllDailyRows(date);
        await note(workspaceId, 'daily-rollup', date, { people: rows.length });
        ran.push({ job: 'daily-rollup', date, details: { people: rows.length } });
      }
    }
    // Retention only needs the latest passed date: each run deletes everything past the cut-off.
    const latest = due[due.length - 1];
    if (latest && await claim(workspaceId, 'retention', latest)) {
      const details = await runRetention(workspaceId, latest).catch((e) => ({ error: String((e as Error)?.message || e) }));
      await note(workspaceId, 'retention', latest, details);
      ran.push({ job: 'retention', date: latest, details });
    }
    // Screenshot retention once an hour (UTC hour key): each run deletes up to ~25 s
    // of expired files and clears their links; its own lease stops overlaps with
    // a manual /api/cron/screenshot-retention call.
    const hourKey = now.toISOString().slice(0, 13);
    if (await claim(workspaceId, 'screenshot-retention', hourKey)) {
      const details = await runScreenshotRetention({ now, workspaceId })
        .then((r) => ({ cleared: r.rowsExpired, filesDeleted: r.filesDeleted || 0, more: r.eligibleRowsRemaining, lock: r.lockAcquired, cutoff: r.cutoff, days: r.retentionDays }))
        .catch((e) => ({ error: String((e as Error)?.message || e) }));
      await note(workspaceId, 'screenshot-retention', hourKey, details);
      ran.push({ job: 'screenshot-retention', date: hourKey, details });
    }
  } catch (e) {
    if (!isMissingSchema(e)) throw e; // before the migration there is nothing to mark runs with
  }
}
