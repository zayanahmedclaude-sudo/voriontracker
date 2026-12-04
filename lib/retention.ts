// Per-workspace data retention and erasure (HourKeepr Phase 6).
//
// Who deletes what:
//   - Screenshots: lib/screenshot-retention.ts (GET /api/cron/screenshot-retention)
//     stays in charge. It now reads the workspace's retention_screenshots_days
//     (14 before the migration) and skips people on legal hold. It clears the
//     stored image references (the row and its report data stay). runRetention
//     does not call it, so the two never do the same work twice, and turning
//     on this nightly job doesn't start expiring screenshots where that cron
//     isn't scheduled.
//   - Activity (app/idle timeline events, input statistics, AI-tool time) and
//     recordings (rows and their video files in R2, plus recording files that
//     have no row — see lib/recording-files.ts): runRetention, once a night per workspace after the shift day
//     ends (lib/workforce-jobs.ts), only when the setting isn't "keep
//     everything" (NULL, which is also the state before the migration).
// People on an active legal hold are always skipped. Deletes run in batches
// inside a time budget; whatever is left is picked up the next night.

import { queryRows, withTransaction, getExistingColumns } from './db';
import { isMissingSchema } from './access';
import { deleteR2Objects, getR2KeyFromUrl } from './r2';
import { loadHeldIds, loadRetention, retentionCutoff, retentionCutoffDate, withoutHeld, type RetentionSettings } from './compliance';
import { previewScreenshotRetention } from './screenshot-retention';
import { deleteRecordingFilesBefore, deleteRecordingFilesFor, recordingKeyFromRow } from './recording-files';

const BATCH = 5000;
const DEFAULT_BUDGET_MS = 90_000;
/** Activity rows the retention removes from timeline_events (other kinds, e.g. location, stay). */
export const ACTIVITY_TIMELINE_KINDS = ['app', 'idle'];

type Deadline = { until: number };
const timeLeft = (d: Deadline) => Date.now() < d.until;

/** Runs a `DELETE ... (SELECT ... LIMIT BATCH)` statement until nothing is left or time runs out. */
async function deleteInBatches(sqlText: string, params: unknown[], deadline: Deadline): Promise<{ deleted: number; done: boolean }> {
  let deleted = 0;
  while (timeLeft(deadline)) {
    const n = await withTransaction(async (db) => (await db.query(sqlText, params)).rowCount || 0);
    deleted += n;
    if (n < BATCH) return { deleted, done: true };
  }
  return { deleted, done: false };
}

/** Same, but a table that doesn't exist yet (before the migration) counts as nothing to do. */
async function deleteOptional(sqlText: string, params: unknown[], deadline: Deadline) {
  try {
    return await deleteInBatches(sqlText, params, deadline);
  } catch (e) {
    if (isMissingSchema(e)) return { deleted: 0, done: true };
    throw e;
  }
}

async function countOptional(sqlText: string, params: unknown[]): Promise<number | null> {
  try {
    const [r] = await queryRows(sqlText, params);
    return Number(r?.n || 0);
  } catch (e) {
    if (isMissingSchema(e)) return null;
    throw e;
  }
}

/** Everyone who can own monitoring data and isn't on hold. */
async function peopleNotHeld(workspaceId: string, held: string[]) {
  const rows = await queryRows(`SELECT id::text AS id FROM public.profiles WHERE workspace_id = $1`, [workspaceId]);
  return withoutHeld(rows.map((r: any) => r.id), held);
}

// ---------------------------------------------------------------- nightly job

async function deleteActivity(workspaceId: string, cutoff: Date, cutoffDay: string, held: string[], deadline: Deadline) {
  const out = { cutoff: cutoff.toISOString(), timelineEvents: 0, inputWindows: 0, aiToolUsage: 0, done: true };
  // timeline_events has no workspace column yet and is indexed by (employee_id, created_at): go person by person.
  for (const id of await peopleNotHeld(workspaceId, held)) {
    if (!timeLeft(deadline)) { out.done = false; break; }
    const r = await deleteInBatches(
      `DELETE FROM timeline_events WHERE id IN (
         SELECT id FROM timeline_events WHERE employee_id = $1 AND created_at < $2 AND kind = ANY($3::text[]) LIMIT ${BATCH})`,
      [id, out.cutoff, ACTIVITY_TIMELINE_KINDS], deadline,
    );
    out.timelineEvents += r.deleted;
    if (!r.done) out.done = false;
  }
  const iw = await deleteOptional(
    `DELETE FROM input_windows WHERE (workspace_id, employee_id, window_start) IN (
       SELECT workspace_id, employee_id, window_start FROM input_windows
        WHERE workspace_id = $1 AND window_start < $2 AND NOT (employee_id = ANY($3::uuid[])) LIMIT ${BATCH})`,
    [workspaceId, out.cutoff, held], deadline,
  );
  out.inputWindows = iw.deleted;
  const ai = await deleteOptional(
    `DELETE FROM ai_tool_usage WHERE (workspace_id, employee_id, tool_id, day) IN (
       SELECT workspace_id, employee_id, tool_id, day FROM ai_tool_usage
        WHERE workspace_id = $1 AND day < $2::date AND NOT (employee_id = ANY($3::uuid[])) LIMIT ${BATCH})`,
    [workspaceId, cutoffDay, held], deadline,
  );
  out.aiToolUsage = ai.deleted;
  out.done = out.done && iw.done && ai.done;
  return out;
}

/** Deletes recording rows in a batch, their stored files first (a failed file delete keeps the rows). */
async function deleteRecordingRows(workspaceId: string, whereSql: string, params: unknown[], deadline: Deadline) {
  let deleted = 0, files = 0;
  const ws = `$${params.length + 1}`;
  while (timeLeft(deadline)) {
    const rows = await queryRows(`SELECT id, blob_url, blob_path FROM recordings WHERE workspace_id = ${ws} AND (${whereSql}) LIMIT 500`, [...params, workspaceId]);
    if (!rows.length) return { deleted, files, done: true };
    const keys = [...new Set(rows.map((r: any) => recordingKeyFromRow(r)).filter((k): k is string => !!k))];
    if (keys.length) files += await deleteR2Objects(keys);
    deleted += await withTransaction(async (db) => (await db.query(`DELETE FROM recordings WHERE id = ANY($1::uuid[]) AND workspace_id = $2`, [rows.map((r: any) => r.id), workspaceId])).rowCount || 0);
    if (rows.length < 500) return { deleted, files, done: true };
  }
  return { deleted, files, done: false };
}

async function deleteRecordings(workspaceId: string, cutoff: Date, held: string[], deadline: Deadline) {
  // Rows (with their files), then any recording files in storage without a row.
  const rows = await deleteRecordingRows(workspaceId, `COALESCE(started_at, created_at) < $1 AND NOT (employee_id = ANY($2::uuid[]))`, [cutoff.toISOString(), held], deadline);
  const loose = timeLeft(deadline) ? await deleteRecordingFilesBefore(cutoff, held, deadline) : { files: 0, bytes: 0, done: false };
  return { cutoff: cutoff.toISOString(), recordings: rows.deleted, recordingFiles: rows.files + loose.files, bytesFreed: loose.bytes, done: rows.done && loose.done };
}

/**
 * Runs once per workspace per shift date (claimed through job_runs by the
 * caller). Deletes activity and recordings older than the workspace's
 * retention settings, skipping people on legal hold. Screenshots are handled
 * by the screenshot-retention cron with the same settings (see the top of this file).
 */
export async function runRetention(workspaceId: string, date: string, now = new Date(), budgetMs = DEFAULT_BUDGET_MS): Promise<Record<string, unknown>> {
  const started = Date.now();
  const deadline: Deadline = { until: started + budgetMs };
  const { migrated, settings } = await loadRetention(workspaceId);
  if (!migrated) return { date, skipped: 'migration not applied', retention: settings };
  const held = await loadHeldIds(workspaceId);
  const details: Record<string, unknown> = { date, retention: settings, heldPeople: held.length, screenshots: 'screenshot-retention cron' };

  const activityCutoff = retentionCutoff(now, settings.activityDays);
  const activityDay = retentionCutoffDate(date, settings.activityDays);
  details.activity = activityCutoff && activityDay
    ? await deleteActivity(workspaceId, activityCutoff, activityDay, held, deadline)
    : 'kept (no retention period)';

  const recordingCutoff = retentionCutoff(now, settings.recordingsDays);
  details.recordings = recordingCutoff ? await deleteRecordings(workspaceId, recordingCutoff, held, deadline) : 'kept (no retention period)';

  details.durationMs = Date.now() - started;
  return details;
}

// ---------------------------------------------------------------- preview (read-only)

export type RetentionPreview = {
  retention: RetentionSettings;
  heldPeople: number;
  screenshots: { cutoff: string; eligible: number } | { error: string };
  activity: null | { cutoff: string; timelineEvents: number; inputWindows: number | null; aiToolUsage: number | null };
  recordings: null | { cutoff: string; recordings: number };
};

/** What a clean-up would remove right now. SELECT only. */
export async function previewRetention(workspaceId: string, date: string, now = new Date()): Promise<RetentionPreview> {
  const { settings } = await loadRetention(workspaceId);
  const held = await loadHeldIds(workspaceId);
  let screenshots: RetentionPreview['screenshots'];
  try {
    const p = await previewScreenshotRetention({ now, days: settings.screenshotsDays, heldEmployeeIds: held, workspaceId });
    screenshots = { cutoff: p.cutoff, eligible: p.eligible };
  } catch (e) {
    screenshots = { error: (e as Error)?.message || 'Couldn’t count screenshots' };
  }
  let activity: RetentionPreview['activity'] = null;
  const ac = retentionCutoff(now, settings.activityDays);
  const ad = retentionCutoffDate(date, settings.activityDays);
  if (ac && ad) {
    const cutoff = ac.toISOString();
    const [te, iw, ai] = await Promise.all([
      countOptional(`SELECT count(*)::bigint AS n FROM timeline_events WHERE created_at < $1 AND kind = ANY($2::text[]) AND NOT (employee_id = ANY($3::uuid[]))`, [cutoff, ACTIVITY_TIMELINE_KINDS, held]),
      countOptional(`SELECT count(*)::bigint AS n FROM input_windows WHERE workspace_id = $1 AND window_start < $2 AND NOT (employee_id = ANY($3::uuid[]))`, [workspaceId, cutoff, held]),
      countOptional(`SELECT count(*)::bigint AS n FROM ai_tool_usage WHERE workspace_id = $1 AND day < $2::date AND NOT (employee_id = ANY($3::uuid[]))`, [workspaceId, ad, held]),
    ]);
    activity = { cutoff, timelineEvents: te || 0, inputWindows: iw, aiToolUsage: ai };
  }
  let recordings: RetentionPreview['recordings'] = null;
  const rc = retentionCutoff(now, settings.recordingsDays);
  if (rc) {
    const n = await countOptional(`SELECT count(*)::bigint AS n FROM recordings WHERE COALESCE(started_at, created_at) < $1 AND NOT (employee_id = ANY($2::uuid[]))`, [rc.toISOString(), held]);
    recordings = { cutoff: rc.toISOString(), recordings: n || 0 };
  }
  return { retention: settings, heldPeople: held.length, screenshots, activity, recordings };
}

// ---------------------------------------------------------------- erasure (one person)

export type ErasureCounts = {
  screenshots: number; screenshotFiles: number; timelineEvents: number; inputWindows: number;
  aiToolUsage: number; integrityFlags: number; recordings: number; recordingFiles: number;
};
export const EMPTY_ERASURE: ErasureCounts = { screenshots: 0, screenshotFiles: 0, timelineEvents: 0, inputWindows: 0, aiToolUsage: 0, integrityFlags: 0, recordings: 0, recordingFiles: 0 };

/** Adds two count sets (pure). */
export const addCounts = (a: Partial<ErasureCounts> | null | undefined, b: Partial<ErasureCounts>): ErasureCounts =>
  Object.fromEntries((Object.keys(EMPTY_ERASURE) as Array<keyof ErasureCounts>).map((k) => [k, (Number(a?.[k]) || 0) + (Number(b[k]) || 0)])) as ErasureCounts;

/** What erasing a person would delete now (SELECT only), for the confirm dialog. */
export async function erasurePlan(workspaceId: string, employeeId: string) {
  const [shots, kept, te, iw, ai, fl, rec] = await Promise.all([
    countOptional(`SELECT count(*)::bigint AS n FROM screenshots s WHERE s.employee_id = $1 AND NOT EXISTS (SELECT 1 FROM screenshot_flags f WHERE f.screenshot_id = s.id)`, [employeeId]),
    countOptional(`SELECT count(DISTINCT f.screenshot_id)::bigint AS n FROM screenshot_flags f JOIN screenshots s ON s.id = f.screenshot_id WHERE s.employee_id = $1`, [employeeId]),
    countOptional(`SELECT count(*)::bigint AS n FROM timeline_events WHERE employee_id = $1`, [employeeId]),
    countOptional(`SELECT count(*)::bigint AS n FROM input_windows WHERE workspace_id = $1 AND employee_id = $2`, [workspaceId, employeeId]),
    countOptional(`SELECT count(*)::bigint AS n FROM ai_tool_usage WHERE workspace_id = $1 AND employee_id = $2`, [workspaceId, employeeId]),
    countOptional(`SELECT count(*)::bigint AS n FROM integrity_flags WHERE workspace_id = $1 AND employee_id = $2`, [workspaceId, employeeId]),
    countOptional(`SELECT count(*)::bigint AS n FROM recordings WHERE employee_id = $1`, [employeeId]),
  ]);
  return {
    screenshots: shots || 0, flaggedScreenshotsKept: kept || 0, timelineEvents: te || 0, inputWindows: iw, aiToolUsage: ai,
    integrityFlags: fl, recordings: rec || 0,
  };
}

const SHOT_BATCH = 500;

/**
 * Erases one person's screenshots: stored files (R2) first, then the rows.
 * Same key rules as lib/screenshot-delete.ts (file and thumbnail URLs inside
 * our bucket), but batched so thousands of captures don't take thousands of
 * round trips or emit one socket event each. If storage fails, the rows of
 * that batch are kept (nothing orphaned) and the error stops the erasure.
 * Screenshots under a flag review stay as evidence, like the retention job.
 */
async function eraseScreenshots(workspaceId: string, employeeId: string, deadline: Deadline, counts: ErasureCounts) {
  const cols = await getExistingColumns('screenshots', ['file_url', 'thumbnail_url', 'blob_url', 'r2_key']);
  const urlCols = ['file_url', 'thumbnail_url', 'blob_url'].filter((c) => cols.has(c));
  const select = ['s.id', ...urlCols.map((c) => `s.${c}`), ...(cols.has('r2_key') ? ['s.r2_key'] : [])].join(', ');
  let done = false;
  while (timeLeft(deadline)) {
    const batch = await queryRows(
      `SELECT ${select} FROM screenshots s WHERE s.employee_id = $1 AND s.workspace_id = $2
         AND NOT EXISTS (SELECT 1 FROM screenshot_flags f WHERE f.screenshot_id = s.id) LIMIT ${SHOT_BATCH}`,
      [employeeId, workspaceId],
    );
    if (!batch.length) { done = true; break; }
    const keys = new Set<string>();
    for (const r of batch) {
      for (const c of urlCols) { const k = getR2KeyFromUrl(r[c]); if (k) keys.add(k); }
      if (typeof r.r2_key === 'string' && r.r2_key.startsWith('screenshots/')) keys.add(r.r2_key);
    }
    if (keys.size) counts.screenshotFiles += await deleteR2Objects([...keys]);
    counts.screenshots += await withTransaction(async (db) => (await db.query(
      `DELETE FROM screenshots WHERE id = ANY($1::uuid[]) AND employee_id = $2 AND workspace_id = $3`, [batch.map((r: any) => r.id), employeeId, workspaceId],
    )).rowCount || 0);
    if (batch.length < SHOT_BATCH) { done = true; break; }
  }
  return { done };
}

/**
 * Deletes one person's monitoring data: screenshots (and their stored files),
 * timeline events, input statistics, AI-tool time, integrity flags and
 * recordings with their video files. Never their profile, attendance, timesheets or requests.
 * Works in batches until `budgetMs` runs out; call again until `done`.
 */
export async function erasePersonData(workspaceId: string, employeeId: string, budgetMs = 40_000): Promise<{ done: boolean; counts: ErasureCounts; error?: string }> {
  const deadline: Deadline = { until: Date.now() + budgetMs };
  const counts = { ...EMPTY_ERASURE };
  try {
    return await eraseSteps(workspaceId, employeeId, deadline, counts);
  } catch (e) {
    // Whatever was deleted before the failure is still reported.
    console.error('[erasure] stopped:', (e as Error)?.message || e);
    return { done: false, counts, error: (e as Error)?.message || 'unknown error' };
  }
}

async function eraseSteps(workspaceId: string, employeeId: string, deadline: Deadline, counts: ErasureCounts) {
  const shots = await eraseScreenshots(workspaceId, employeeId, deadline, counts);
  let done = shots.done;
  const steps: Array<[keyof ErasureCounts, string, unknown[]]> = [
    ['timelineEvents', `DELETE FROM timeline_events WHERE id IN (SELECT id FROM timeline_events WHERE employee_id = $1 LIMIT ${BATCH})`, [employeeId]],
    ['inputWindows', `DELETE FROM input_windows WHERE (workspace_id, employee_id, window_start) IN (
       SELECT workspace_id, employee_id, window_start FROM input_windows WHERE workspace_id = $1 AND employee_id = $2 LIMIT ${BATCH})`, [workspaceId, employeeId]],
    ['aiToolUsage', `DELETE FROM ai_tool_usage WHERE (workspace_id, employee_id, tool_id, day) IN (
       SELECT workspace_id, employee_id, tool_id, day FROM ai_tool_usage WHERE workspace_id = $1 AND employee_id = $2 LIMIT ${BATCH})`, [workspaceId, employeeId]],
    ['integrityFlags', `DELETE FROM integrity_flags WHERE id IN (SELECT id FROM integrity_flags WHERE workspace_id = $1 AND employee_id = $2 LIMIT ${BATCH})`, [workspaceId, employeeId]],
  ];
  for (const [key, text, params] of steps) {
    if (!timeLeft(deadline)) { done = false; break; }
    const r = await deleteOptional(text, params, deadline);
    counts[key] = r.deleted;
    if (!r.done) done = false;
  }
  // Recordings: rows with their files, then every recording file stored under the person.
  if (timeLeft(deadline)) {
    const rows = await deleteRecordingRows(workspaceId, `employee_id = $1`, [employeeId], deadline);
    counts.recordings = rows.deleted;
    counts.recordingFiles = rows.files;
    if (!rows.done) done = false;
  } else done = false;
  if (timeLeft(deadline)) {
    const files = await deleteRecordingFilesFor(employeeId, deadline);
    counts.recordingFiles += files.files;
    if (!files.done) done = false;
  } else done = false;
  return { done, counts };
}
