// Platform console → Usage & cost: what each workspace uses and costs.
//
// Built only from small tables, so the page stays fast:
//   * workspace_usage_daily (lib/usage-meter.ts, scripts/backfill-workspace-usage.cjs)
//     screenshots, thumbnails, reported bytes, expiries, API traffic;
//   * attendance (tracked hours, monitored people) and live_view_requests (minutes).
// Bytes the agent did not report are estimated from averages measured on
// production (2026-12-04: 300 random R2 objects); live-view bandwidth from the
// LiveKit load test (one 960x540 VP8 stream ≈ 0.6 Mbps, in to the server and
// out again to the viewer).

import { pq } from './db';

export const USAGE_ASSUMPTIONS = {
  avgScreenshotBytes: 52 * 1024,
  avgThumbnailBytes: 6 * 1024,
  liveStreamBitsPerSecond: 600_000,
  r2WriteUsdPerMillion: 4.5, // Class A (PUT)
  r2StorageUsdPerGbMonth: 0.015,
  vpsMonthlyUsd: Number(process.env.USAGE_VPS_MONTHLY_USD) || 9.88,
  // A workspace's own measured average replaces the defaults once agents have reported this many screenshots.
  minReportedShotsForAverage: 200,
} as const;

export type UsagePeriod = '30d' | 'month' | 'last_month';

export type WorkspaceUsageRow = {
  id: string; name: string; status: string; plan: string | null;
  seats: number; monitored: number; trackedHours: number;
  screenshots: number; thumbnails: number; r2Writes: number;
  uploadedBytes: number; uploadedMeasuredShare: number; // 0..1 of screenshots whose size the agent reported
  storedObjects: number; storedBytes: number;
  liveSessions: number; liveMinutes: number; liveBytes: number;
  apiRequests: number; apiBytes: number;
  serverBytes: number; // what passes through the VPS: live view + API payloads
  cost: { r2Writes: number; r2Storage: number; server: number; total: number; perSeat: number | null };
};

export type UsageReport = {
  period: UsagePeriod; from: string; to: string; days: number;
  rows: WorkspaceUsageRow[];
  totals: Omit<WorkspaceUsageRow, 'id' | 'name' | 'status' | 'plan' | 'uploadedMeasuredShare'>;
  assumptions: typeof USAGE_ASSUMPTIONS;
  meteringSince: string | null; // first day with API counters (live metering start)
  migrationNeeded?: boolean;
};

export function periodRange(period: UsagePeriod, now = new Date()) {
  const startOfMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 1));
  let from: Date; let to: Date;
  if (period === 'month') { from = startOfMonth(now.getUTCFullYear(), now.getUTCMonth()); to = now; }
  else if (period === 'last_month') { from = startOfMonth(now.getUTCFullYear(), now.getUTCMonth() - 1); to = startOfMonth(now.getUTCFullYear(), now.getUTCMonth()); }
  else { to = now; from = new Date(now.getTime() - 30 * 86400_000); }
  const days = Math.max(1 / 24, (to.getTime() - from.getTime()) / 86400_000);
  return { from, to, days };
}

const num = (v: unknown) => Number(v) || 0;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Pure cost/bandwidth arithmetic for one workspace. Exported for tests. */
export function computeUsage(input: {
  seats: number; monitored: number; trackedHours: number; days: number; monitoredTotal: number;
  period: { screenshots: number; thumbnails: number; reportedBytes: number; reportedShots: number; apiRequests: number; apiBytesIn: number; apiBytesOut: number };
  allTime: { screenshots: number; thumbnails: number; expiredScreenshots: number; expiredThumbnails: number; reportedBytes: number; reportedShots: number };
  live: { sessions: number; minutes: number };
}, a = USAGE_ASSUMPTIONS) {
  const p = input.period;
  // Per-screenshot bytes (image + its share of thumbnails): the workspace's own reports when there are enough.
  const measured = input.allTime.reportedShots >= a.minReportedShotsForAverage ? input.allTime.reportedBytes / input.allTime.reportedShots : null;
  const thumbShare = (s: number, t: number) => (s > 0 ? Math.min(1, t / s) : 0);
  const estPerShot = (thumbRatio: number) => measured ?? a.avgScreenshotBytes + thumbRatio * a.avgThumbnailBytes;

  const unreported = Math.max(0, p.screenshots - p.reportedShots);
  const uploadedBytes = p.reportedBytes + unreported * estPerShot(thumbShare(p.screenshots, p.thumbnails));

  const storedShots = Math.max(0, input.allTime.screenshots - input.allTime.expiredScreenshots);
  const storedThumbs = Math.max(0, input.allTime.thumbnails - input.allTime.expiredThumbnails);
  const storedBytes = storedShots * estPerShot(thumbShare(storedShots, storedThumbs));

  const liveBytes = input.live.minutes * 60 * (a.liveStreamBitsPerSecond / 8) * 2;
  const apiBytes = p.apiBytesIn + p.apiBytesOut;
  const monthFraction = input.days / 30;

  const r2Writes = p.screenshots + p.thumbnails;
  const cost = {
    r2Writes: round2((r2Writes / 1e6) * a.r2WriteUsdPerMillion),
    r2Storage: round2((storedBytes / 1e9) * a.r2StorageUsdPerGbMonth * monthFraction),
    // The server is shared: split it by people monitored in the period.
    server: round2(input.monitoredTotal > 0 ? a.vpsMonthlyUsd * monthFraction * (input.monitored / input.monitoredTotal) : 0),
    total: 0, perSeat: null as number | null,
  };
  cost.total = round2(cost.r2Writes + cost.r2Storage + cost.server);
  cost.perSeat = input.monitored > 0 ? round2(cost.total / input.monitored) : null;

  return {
    seats: input.seats, monitored: input.monitored, trackedHours: Math.round(input.trackedHours),
    screenshots: p.screenshots, thumbnails: p.thumbnails, r2Writes,
    uploadedBytes: Math.round(uploadedBytes), uploadedMeasuredShare: p.screenshots ? round2(p.reportedShots / p.screenshots) : 0,
    storedObjects: storedShots + storedThumbs, storedBytes: Math.round(storedBytes),
    liveSessions: input.live.sessions, liveMinutes: Math.round(input.live.minutes), liveBytes: Math.round(liveBytes),
    apiRequests: p.apiRequests, apiBytes, serverBytes: Math.round(liveBytes + apiBytes),
    cost,
  };
}

export async function usageReport(period: UsagePeriod): Promise<UsageReport> {
  const { from, to, days } = periodRange(period);
  const range = [from.toISOString(), to.toISOString()];
  const base = { period, from: range[0], to: range[1], days: round2(days), assumptions: USAGE_ASSUMPTIONS };

  let daily: any[]; let allTime: any[]; let since: any[];
  try {
    // tenant-sql: global (platform console: usage of every workspace)
    daily = await pq(
      `SELECT workspace_id, sum(screenshots) s, sum(thumbnails) t, sum(reported_bytes) rb, sum(reported_shots) rs,
              sum(api_requests) ar, sum(api_bytes_in) ai, sum(api_bytes_out) ao
         FROM workspace_usage_daily WHERE day >= $1::timestamptz::date AND day <= $2::timestamptz::date GROUP BY workspace_id`, range);
    // tenant-sql: global (platform console: stored objects of every workspace)
    allTime = await pq(
      `SELECT workspace_id, sum(screenshots) s, sum(thumbnails) t, sum(expired_screenshots) es, sum(expired_thumbnails) et,
              sum(reported_bytes) rb, sum(reported_shots) rs
         FROM workspace_usage_daily GROUP BY workspace_id`);
    // tenant-sql: global (platform console)
    since = await pq(`SELECT min(day)::text AS d FROM workspace_usage_daily WHERE api_requests > 0`);
  } catch (e: any) {
    if (e?.code === '42P01') return { ...base, rows: [], totals: emptyTotals(), meteringSince: null, migrationNeeded: true };
    throw e;
  }

  const [workspaces, seats, attendance, live] = await Promise.all([
    // tenant-sql: global (platform console: every workspace)
    pq(`SELECT id, name, status, plan FROM workspaces WHERE deleted_at IS NULL ORDER BY created_at`),
    // tenant-sql: global (platform console: seats per workspace)
    pq(`SELECT workspace_id, count(*)::int n FROM profiles WHERE COALESCE(account_status, 'active') = 'active' AND role <> 'client' GROUP BY workspace_id`),
    // Sessions nobody checked out (auto-checkout not running) would count up to
    // now; cap each at 16 h (p95 on production is 12 h).
    // tenant-sql: global (platform console: tracked time per workspace)
    pq(`SELECT workspace_id, count(DISTINCT employee_id)::int people,
               sum(GREATEST(0, extract(epoch FROM (LEAST(COALESCE(check_out, now()), check_in + interval '16 hours', $2::timestamptz) - GREATEST(check_in, $1::timestamptz))))) / 3600 hours
          FROM attendance
         WHERE check_in < $2::timestamptz AND COALESCE(check_out, now()) > $1::timestamptz
         GROUP BY workspace_id`, range),
    // tenant-sql: global (platform console: live view per workspace)
    pq(`SELECT workspace_id, count(*)::int sessions,
               sum(GREATEST(0, extract(epoch FROM (
                 LEAST(COALESCE(stopped_at, last_viewer_at, expires_at), now(), $2::timestamptz) - GREATEST(accepted_at, $1::timestamptz))))) / 60 minutes
          FROM live_view_requests
         WHERE accepted_at IS NOT NULL AND accepted_at < $2::timestamptz
           AND COALESCE(stopped_at, last_viewer_at, expires_at) > $1::timestamptz
         GROUP BY workspace_id`, range),
  ]);

  const by = (rows: any[]) => new Map(rows.map((r) => [String(r.workspace_id), r]));
  const D = by(daily); const A = by(allTime); const S = by(seats); const T = by(attendance); const L = by(live);
  const monitoredTotal = workspaces.reduce((sum, w: any) => sum + num(T.get(w.id)?.people), 0);

  const rows: WorkspaceUsageRow[] = workspaces.map((w: any) => {
    const d = D.get(w.id); const at = A.get(w.id); const t = T.get(w.id); const l = L.get(w.id);
    return {
      id: w.id, name: w.name, status: w.status, plan: w.plan,
      ...computeUsage({
        seats: num(S.get(w.id)?.n), monitored: num(t?.people), trackedHours: num(t?.hours), days, monitoredTotal,
        period: { screenshots: num(d?.s), thumbnails: num(d?.t), reportedBytes: num(d?.rb), reportedShots: num(d?.rs), apiRequests: num(d?.ar), apiBytesIn: num(d?.ai), apiBytesOut: num(d?.ao) },
        allTime: { screenshots: num(at?.s), thumbnails: num(at?.t), expiredScreenshots: num(at?.es), expiredThumbnails: num(at?.et), reportedBytes: num(at?.rb), reportedShots: num(at?.rs) },
        live: { sessions: num(l?.sessions), minutes: num(l?.minutes) },
      }),
    };
  });
  rows.sort((x, y) => y.cost.total - x.cost.total || x.name.localeCompare(y.name));
  return { ...base, rows, totals: sumRows(rows), meteringSince: since[0]?.d || null };
}

function emptyTotals(): UsageReport['totals'] {
  return {
    seats: 0, monitored: 0, trackedHours: 0, screenshots: 0, thumbnails: 0, r2Writes: 0, uploadedBytes: 0,
    storedObjects: 0, storedBytes: 0, liveSessions: 0, liveMinutes: 0, liveBytes: 0, apiRequests: 0, apiBytes: 0, serverBytes: 0,
    cost: { r2Writes: 0, r2Storage: 0, server: 0, total: 0, perSeat: null },
  };
}

function sumRows(rows: WorkspaceUsageRow[]): UsageReport['totals'] {
  const t = emptyTotals();
  for (const r of rows) {
    for (const k of ['seats', 'monitored', 'trackedHours', 'screenshots', 'thumbnails', 'r2Writes', 'uploadedBytes', 'storedObjects', 'storedBytes', 'liveSessions', 'liveMinutes', 'liveBytes', 'apiRequests', 'apiBytes', 'serverBytes'] as const) t[k] += r[k];
    t.cost.r2Writes += r.cost.r2Writes; t.cost.r2Storage += r.cost.r2Storage; t.cost.server += r.cost.server;
  }
  t.cost.r2Writes = round2(t.cost.r2Writes); t.cost.r2Storage = round2(t.cost.r2Storage); t.cost.server = round2(t.cost.server);
  t.cost.total = round2(t.cost.r2Writes + t.cost.r2Storage + t.cost.server);
  t.cost.perSeat = t.monitored > 0 ? round2(t.cost.total / t.monitored) : null;
  return t;
}
