// Per-workspace usage metering (platform console → Usage & cost).
//
// SERVER ONLY. Writes public.workspace_usage_daily (migrations/20261229),
// one row per workspace per UTC day:
//   * screenshots: recordScreenshotUsage() after a commit inserts new rows;
//   * retention:   recordExpiredScreenshots() after a batch clears R2 objects;
//   * API traffic: every tenantRoute() response is counted in memory
//     (requests, request and response payload bytes) and flushed once a minute.
// Metering is best effort: a missing table or a failed write is logged once
// and never fails the request that triggered it.

import { queryRows } from './db';
import { registerRequestMeter } from './tenant-context';

const FLUSH_MS = 60_000;
const MAX_REPORTED_BYTES = 20 * 1024 * 1024; // a WebP screenshot is ~50 KB; anything past this is not a real report

type ApiCounter = { requests: number; bytesIn: number; bytesOut: number };
const pending = new Map<string, ApiCounter>(); // key: `${workspaceId}|${day}`
let started = false;
let warned = false;

const utcDay = (d: Date = new Date()) => d.toISOString().slice(0, 10);

function warnOnce(where: string, error: unknown) {
  if (warned) return;
  warned = true;
  const code = (error as { code?: string })?.code;
  console.warn(`[usage-meter] ${where} failed${code === '42P01' ? ' (run migrations/20261229_workspace_usage_daily.sql)' : ''}:`, (error as Error)?.message || error);
}

/** A byte count the agent reported, or null when absent or implausible. */
export function reportedBytes(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= MAX_REPORTED_BYTES ? Math.round(n) : null;
}

export type CommittedShot = { capturedAt: string; hasThumbnail: boolean; bytes: number | null; thumbnailBytes: number | null };

/** Group newly committed screenshots by UTC capture day. Exported for tests. */
export function summarizeShots(shots: CommittedShot[]) {
  const byDay = new Map<string, { screenshots: number; thumbnails: number; reportedBytes: number; reportedShots: number }>();
  for (const s of shots) {
    const at = new Date(s.capturedAt);
    if (Number.isNaN(at.getTime())) continue;
    const day = utcDay(at);
    const row = byDay.get(day) || { screenshots: 0, thumbnails: 0, reportedBytes: 0, reportedShots: 0 };
    row.screenshots += 1;
    if (s.hasThumbnail) row.thumbnails += 1;
    // Only count a report when it covers every object of the capture, so the
    // estimate for unreported screenshots stays a clean per-shot average.
    if (s.bytes != null && (!s.hasThumbnail || s.thumbnailBytes != null)) {
      row.reportedBytes += s.bytes + (s.thumbnailBytes || 0);
      row.reportedShots += 1;
    }
    byDay.set(day, row);
  }
  return byDay;
}

/** Count screenshots that a commit actually inserted (call after the transaction). */
export async function recordScreenshotUsage(workspaceId: string, shots: CommittedShot[]) {
  if (!shots.length) return;
  try {
    for (const [day, r] of summarizeShots(shots)) {
      await queryRows(
        `INSERT INTO workspace_usage_daily (workspace_id, day, screenshots, thumbnails, reported_bytes, reported_shots, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (workspace_id, day) DO UPDATE SET
           screenshots = workspace_usage_daily.screenshots + EXCLUDED.screenshots,
           thumbnails = workspace_usage_daily.thumbnails + EXCLUDED.thumbnails,
           reported_bytes = workspace_usage_daily.reported_bytes + EXCLUDED.reported_bytes,
           reported_shots = workspace_usage_daily.reported_shots + EXCLUDED.reported_shots,
           updated_at = now()`,
        [workspaceId, day, r.screenshots, r.thumbnails, r.reportedBytes, r.reportedShots],
      );
    }
  } catch (error) {
    warnOnce('screenshot usage', error);
  }
}

/** Count screenshots the retention job removed from R2, by the day they were captured. */
export async function recordExpiredScreenshots(workspaceId: string, rows: Array<{ capturedAt: string | Date; hadThumbnail: boolean }>) {
  if (!rows.length) return;
  const byDay = new Map<string, { shots: number; thumbs: number }>();
  for (const r of rows) {
    const at = new Date(r.capturedAt);
    if (Number.isNaN(at.getTime())) continue;
    const day = utcDay(at);
    const v = byDay.get(day) || { shots: 0, thumbs: 0 };
    v.shots += 1;
    if (r.hadThumbnail) v.thumbs += 1;
    byDay.set(day, v);
  }
  try {
    for (const [day, v] of byDay) {
      await queryRows(
        `INSERT INTO workspace_usage_daily (workspace_id, day, expired_screenshots, expired_thumbnails, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (workspace_id, day) DO UPDATE SET
           expired_screenshots = workspace_usage_daily.expired_screenshots + EXCLUDED.expired_screenshots,
           expired_thumbnails = workspace_usage_daily.expired_thumbnails + EXCLUDED.expired_thumbnails,
           updated_at = now()`,
        [workspaceId, day, v.shots, v.thumbs],
      );
    }
  } catch (error) {
    warnOnce('retention usage', error);
  }
}

function addApi(workspaceId: string, bytesIn: number, bytesOut: number) {
  const key = `${workspaceId}|${utcDay()}`;
  const c = pending.get(key) || { requests: 0, bytesIn: 0, bytesOut: 0 };
  c.requests += 1;
  c.bytesIn += bytesIn;
  c.bytesOut += bytesOut;
  pending.set(key, c);
}

/** tenantRoute() calls this with every finished response of a bound request. */
export function meterRequest(workspaceId: string, req: any, res: any) {
  const bytesIn = Number(req?.headers?.get?.('content-length')) || 0;
  const declared = res?.headers?.get?.('content-length');
  if (declared != null) return addApi(workspaceId, bytesIn, Number(declared) || 0);
  const type = String(res?.headers?.get?.('content-type') || '');
  if (res?.body && typeof res.clone === 'function' && type.includes('json')) {
    // JSON bodies are small; measure a clone so the original stream is untouched.
    res.clone().arrayBuffer().then((b: ArrayBuffer) => addApi(workspaceId, bytesIn, b.byteLength), () => addApi(workspaceId, bytesIn, 0));
    return;
  }
  addApi(workspaceId, bytesIn, 0);
}

export async function flushApiUsage() {
  if (!pending.size) return;
  const batch = [...pending.entries()];
  pending.clear();
  const values: unknown[] = [];
  const tuples = batch.map(([key, c], i) => {
    const [workspaceId, day] = key.split('|');
    values.push(workspaceId, day, c.requests, c.bytesIn, c.bytesOut);
    const b = i * 5;
    return `($${b + 1}::uuid, $${b + 2}::date, $${b + 3}::bigint, $${b + 4}::bigint, $${b + 5}::bigint, now())`;
  });
  try {
    // Runs outside any request (timer), so as the owner role across workspaces.
    // tenant-sql: global (one flush covers every workspace's counters; each row carries its workspace_id)
    await queryRows(
      `INSERT INTO workspace_usage_daily (workspace_id, day, api_requests, api_bytes_in, api_bytes_out, updated_at)
       VALUES ${tuples.join(', ')}
       ON CONFLICT (workspace_id, day) DO UPDATE SET
         api_requests = workspace_usage_daily.api_requests + EXCLUDED.api_requests,
         api_bytes_in = workspace_usage_daily.api_bytes_in + EXCLUDED.api_bytes_in,
         api_bytes_out = workspace_usage_daily.api_bytes_out + EXCLUDED.api_bytes_out,
         updated_at = now()`,
      values,
    );
  } catch (error) {
    warnOnce('API usage flush', error);
  }
}

/** Called once per server process from instrumentation.ts. */
export function startUsageMeter() {
  if (started) return;
  started = true;
  registerRequestMeter(meterRequest);
  const timer = setInterval(() => { void flushApiUsage(); }, FLUSH_MS);
  // No SIGTERM listener on purpose: adding one disables Node's default exit on
  // that signal. A restart loses at most one minute of API counters.
  timer.unref?.();
}
