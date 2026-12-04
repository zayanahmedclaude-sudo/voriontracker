import { randomUUID } from 'crypto';
import { currentWorkspaceId } from '@/lib/tenant-context';
import { getExistingColumns, queryRows, withTransaction } from '@/lib/db';
import { loadHeldIds, loadRetention } from '@/lib/compliance';
import { deleteR2Objects, getR2KeyFromUrl } from '@/lib/r2';
import { recordExpiredScreenshots } from '@/lib/usage-meter';

// Default, and the value before migrations/20261212_insights.sql: after it the
// workspace's insights_settings.retention_screenshots_days is used, and people
// on an active legal hold are skipped.
export const SCREENSHOT_RETENTION_DAYS = 14;
// One workspace today; Phase 7 passes each workspace's id (same value as lib/workforce-jobs.ts).
const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001';
export const DEFAULT_RETENTION_BATCH_SIZE = 5000;
export const DEFAULT_RETENTION_TIME_BUDGET_MS = 25000;
const JOB_ID = 'screenshot-retention';
const LEASE_SECONDS = 120;

export type ScreenshotRetentionResult = {
  success: boolean;
  dryRun: boolean;
  cutoff: string;
  batchesProcessed: number;
  rowsExpired: number;
  /** Stored files (R2) deleted before their links were cleared. */
  filesDeleted?: number;
  eligibleRowsRemaining: boolean;
  durationMs: number;
  lockAcquired: boolean;
  batchSize: number;
  retentionDays: number;
  heldPeople: number;
};

type RetentionOptions = {
  dryRun?: boolean;
  now?: Date;
  batchSize?: number;
  timeBudgetMs?: number;
  /** Retention in days; default: the workspace's setting (14 before the migration). */
  days?: number;
  /** People on legal hold (their screenshots are kept); default: the workspace's active holds. */
  heldEmployeeIds?: string[];
  workspaceId?: string;
};

type ScreenshotStorageColumns = {
  fullUrlColumns: string[];
  thumbnailUrlColumns: string[];
  objectKeyColumns: string[];
  providerColumn: string | null;
  expirationColumn: string | null;
  allowedUrlPrefixes: string[];
};

function clampPositiveInt(value: unknown, fallback: number, min: number, max: number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

export function getScreenshotRetentionCutoff(now = new Date(), days = SCREENSHOT_RETENTION_DAYS) {
  const d = Number.isFinite(days) && days >= 1 ? Math.floor(days) : SCREENSHOT_RETENTION_DAYS;
  return new Date(now.getTime() - d * 24 * 60 * 60 * 1000);
}

/**
 * `heldParam` (e.g. '$3') names a uuid[] parameter: people on legal hold, whose screenshots are kept.
 * `workspaceParam` (e.g. '$4') limits the clean-up to one workspace (Phase 7: every run is per workspace).
 */
export function buildScreenshotRetentionWhere(columns: ScreenshotStorageColumns, paramOffset = 0, heldParam?: string, workspaceParam?: string) {
  const cutoffParam = `$${paramOffset + 1}`;
  const storageChecks = [...columns.fullUrlColumns, ...columns.thumbnailUrlColumns]
    .concat(columns.objectKeyColumns)
    .map((column) => `s.${column} IS NOT NULL`)
    .join(' OR ');
  const notExpired = columns.expirationColumn ? `s.${columns.expirationColumn} IS NULL` : 'TRUE';
  const urlColumns = [...columns.fullUrlColumns, ...columns.thumbnailUrlColumns];
  const allowedHostChecks = urlColumns
    .flatMap((column) => columns.allowedUrlPrefixes.map((prefix) => `s.${column} LIKE '${prefix.replace(/'/g, "''")}%'`))
    .join(' OR ');
  const allPresentUrlsAreAllowed = urlColumns.length ? urlColumns
    .map((column) => `(s.${column} IS NULL OR ${columns.allowedUrlPrefixes.map((prefix) => `s.${column} LIKE '${prefix.replace(/'/g, "''")}%'`).join(' OR ') || 'FALSE'})`)
    .join(' AND ') : 'TRUE';
  const safeProvider = columns.providerColumn ? `(s.${columns.providerColumn} IS NULL OR lower(s.${columns.providerColumn}) = 'r2')` : 'TRUE';
  const allowedKeyChecks = columns.objectKeyColumns
    .map((column) => `(s.${column} LIKE 'screenshots/regular/default/%' OR s.${column} LIKE 'screenshots/thumbnails/default/%')`)
    .join(' OR ');
  return `
    s.captured_at < ${cutoffParam}${workspaceParam ? `
    AND s.workspace_id = ${workspaceParam}::uuid` : ''}
    AND ${notExpired}
    AND (${storageChecks || 'FALSE'})
    AND (${safeProvider})
    AND ((${allowedHostChecks || 'FALSE'}) OR (${allowedKeyChecks || 'FALSE'}))
    AND (${allPresentUrlsAreAllowed || 'FALSE'})
    AND NOT EXISTS (
      SELECT 1
      FROM screenshot_flags sf
      WHERE sf.screenshot_id = s.id
    )
    AND (
      ${columns.fullUrlColumns.map((column) => `s.${column} LIKE '%/screenshots/regular/%'`).join(' OR ') || 'FALSE'}
      OR ${columns.thumbnailUrlColumns.map((column) => `s.${column} LIKE '%/screenshots/thumbnails/%'`).join(' OR ') || 'FALSE'}
      OR ${columns.objectKeyColumns.map((column) => `s.${column} LIKE 'screenshots/regular/%'`).join(' OR ') || 'FALSE'}
      OR ${columns.objectKeyColumns.map((column) => `s.${column} LIKE 'screenshots/thumbnails/%'`).join(' OR ') || 'FALSE'}
    )
    AND NOT (
      ${[...columns.fullUrlColumns, ...columns.thumbnailUrlColumns].map((column) => `COALESCE(s.${column}, '') LIKE '%/evidence/%'`).join(' OR ') || 'FALSE'}
    )${heldParam ? `
    AND NOT (s.employee_id = ANY(${heldParam}::uuid[]))` : ''}
  `;
}

async function getStorageColumns(): Promise<ScreenshotStorageColumns> {
  const columns = await getExistingColumns('screenshots', ['file_url', 'thumbnail_url', 'r2_key', 'storage_provider', 'storage_expired_at']);
  const fullUrlColumns = ['file_url'].filter((column) => columns.has(column));
  const thumbnailUrlColumns = ['thumbnail_url'].filter((column) => columns.has(column));
  const objectKeyColumns = ['r2_key'].filter((column) => columns.has(column));
  if (!fullUrlColumns.length && !thumbnailUrlColumns.length && !objectKeyColumns.length) {
    throw new Error('screenshots table is missing screenshot storage reference columns');
  }
  const allowedUrlPrefixes = [
    process.env.R2_PUBLIC_URL,
    process.env.R2_ENDPOINT && process.env.R2_BUCKET_NAME ? `${String(process.env.R2_ENDPOINT).replace(/\/$/, '')}/${process.env.R2_BUCKET_NAME}` : '',
  ].map((value) => String(value || '').replace(/\/$/, '')).filter(Boolean);
  if (!allowedUrlPrefixes.length) {
    throw new Error('R2_PUBLIC_URL or R2_ENDPOINT/R2_BUCKET_NAME is required for retention URL safety');
  }
  return {
    fullUrlColumns,
    thumbnailUrlColumns,
    objectKeyColumns,
    providerColumn: columns.has('storage_provider') ? 'storage_provider' : null,
    expirationColumn: columns.has('storage_expired_at') ? 'storage_expired_at' : null,
    allowedUrlPrefixes,
  };
}

async function acquireLease(ownerId: string) {
  const rows = await queryRows(
    `INSERT INTO scheduled_job_leases (job_name, owner_id, locked_until, heartbeat_at, created_at, updated_at)
     VALUES ($1, $2, NOW() + ($3::text || ' seconds')::interval, NOW(), NOW(), NOW())
     ON CONFLICT (job_name) DO UPDATE
     SET owner_id = EXCLUDED.owner_id,
         locked_until = EXCLUDED.locked_until,
         heartbeat_at = NOW(),
         updated_at = NOW()
     WHERE scheduled_job_leases.locked_until < NOW()
     RETURNING owner_id`,
    [JOB_ID, ownerId, LEASE_SECONDS],
  );
  return rows[0]?.owner_id === ownerId;
}

async function renewLease(ownerId: string) {
  const rows = await queryRows(
    `UPDATE scheduled_job_leases
     SET locked_until = NOW() + ($3::text || ' seconds')::interval,
         heartbeat_at = NOW(),
         updated_at = NOW()
     WHERE job_name = $1 AND owner_id = $2
     RETURNING owner_id`,
    [JOB_ID, ownerId, LEASE_SECONDS],
  );
  return rows[0]?.owner_id === ownerId;
}

async function releaseLease(ownerId: string) {
  await queryRows(
    `UPDATE scheduled_job_leases
     SET locked_until = NOW(), updated_at = NOW()
     WHERE job_name = $1 AND owner_id = $2`,
    [JOB_ID, ownerId],
  ).catch(() => undefined);
}

async function countEligible(cutoff: string, columns: ScreenshotStorageColumns, held: string[], workspaceId: string) {
  const where = buildScreenshotRetentionWhere(columns, 0, '$2', '$3');
  // tenant-sql: scoped (the WHERE built above filters s.workspace_id = $3)
  const rows = await queryRows(`SELECT COUNT(*)::bigint AS count FROM screenshots s WHERE ${where}`, [cutoff, held, workspaceId]);
  return Number(rows[0]?.count || 0);
}

/** Retention days and held people: explicit options win, else the workspace's settings. */
async function resolvePolicy(options: RetentionOptions) {
  const workspaceId = options.workspaceId || currentWorkspaceId();
  const days = options.days ?? (await loadRetention(workspaceId)).settings.screenshotsDays;
  const held = options.heldEmployeeIds ?? await loadHeldIds(workspaceId);
  return { days, held, workspaceId };
}

/**
 * Read-only: how many screenshots would lose their stored image now. No lease
 * and no writes (Privacy & compliance → Preview clean-up).
 */
export async function previewScreenshotRetention(options: Pick<RetentionOptions, 'now' | 'days' | 'heldEmployeeIds' | 'workspaceId'> = {}) {
  const { days, held, workspaceId } = await resolvePolicy(options);
  const cutoff = getScreenshotRetentionCutoff(options.now, days).toISOString();
  const columns = await getStorageColumns();
  return { cutoff, retentionDays: days, eligible: await countEligible(cutoff, columns, held, workspaceId) };
}

export async function runScreenshotRetention(options: RetentionOptions = {}): Promise<ScreenshotRetentionResult> {
  const startedAt = Date.now();
  const { days: retentionDays, held, workspaceId } = await resolvePolicy(options);
  const heldPeople = held.length;
  const cutoff = getScreenshotRetentionCutoff(options.now, retentionDays).toISOString();
  const batchSize = clampPositiveInt(options.batchSize ?? process.env.SCREENSHOT_RETENTION_BATCH_SIZE, DEFAULT_RETENTION_BATCH_SIZE, 1, 10000);
  const timeBudgetMs = clampPositiveInt(options.timeBudgetMs ?? process.env.SCREENSHOT_RETENTION_TIME_BUDGET_MS, DEFAULT_RETENTION_TIME_BUDGET_MS, 1000, 28000);
  const dryRun = Boolean(options.dryRun);
  const columns = await getStorageColumns();
  const ownerId = randomUUID();

  console.info('[screenshot-retention] start', { cutoff, retentionDays, heldPeople, dryRun, batchSize, timeBudgetMs });

  const lockAcquired = await acquireLease(ownerId);
    let batchesProcessed = 0;
    let rowsExpired = 0;
    let filesDeleted = 0;

    if (!lockAcquired) {
      console.info('[screenshot-retention] lock not acquired', { cutoff, dryRun });
      return {
        success: true,
        dryRun,
        cutoff,
        batchesProcessed: 0,
        rowsExpired: 0,
        eligibleRowsRemaining: true,
        durationMs: Date.now() - startedAt,
        lockAcquired: false,
        batchSize,
        retentionDays,
        heldPeople,
      };
    }

    try {
    if (dryRun) {
      rowsExpired = await countEligible(cutoff, columns, held, workspaceId);
      return {
        success: true,
        dryRun,
        cutoff,
        batchesProcessed: 0,
        rowsExpired,
        eligibleRowsRemaining: rowsExpired > 0,
        durationMs: Date.now() - startedAt,
        lockAcquired,
        batchSize,
        retentionDays,
        heldPeople,
      };
    }

    const assignments = [
      ...columns.fullUrlColumns.map((column) => `${column} = NULL`),
      ...columns.thumbnailUrlColumns.map((column) => `${column} = NULL`),
      ...columns.objectKeyColumns.map((column) => `${column} = NULL`),
      ...(columns.expirationColumn ? [`${columns.expirationColumn} = NOW()`] : []),
    ].join(', ');
    const where = buildScreenshotRetentionWhere(columns, 0, '$3', '$4');

    const refColumns = [...columns.fullUrlColumns, ...columns.thumbnailUrlColumns, ...columns.objectKeyColumns];
    let lastBatchFull = false;
    while (Date.now() - startedAt < timeBudgetMs - 1500) {
      // Lock a batch, delete its stored files (regular and thumbnail keys only,
      // never evidence/), then clear the links. A storage error rolls the batch
      // back, so no link is cleared while its file still exists.
      const expiredRows: Array<{ capturedAt: string | Date; hadThumbnail: boolean }> = [];
      const updated = await withTransaction(async (client) => {
        // tenant-sql: scoped (the WHERE built above filters s.workspace_id = $4)
        const candidates = await client.query(
          `SELECT s.id, s.captured_at, ${refColumns.map((c) => `s.${c}`).join(', ')}
           FROM screenshots s
           WHERE ${where}
           ORDER BY s.captured_at ASC, s.id ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED`,
          [cutoff, batchSize, held, workspaceId],
        );
        if (!candidates.rows.length) return 0;
        const keys = new Set<string>();
        for (const row of candidates.rows) {
          for (const c of [...columns.fullUrlColumns, ...columns.thumbnailUrlColumns]) {
            const key = getR2KeyFromUrl(row[c]);
            if (key) keys.add(key);
          }
          for (const c of columns.objectKeyColumns) if (typeof row[c] === 'string') keys.add(row[c]);
        }
        const deletable = [...keys].filter((k) => k.startsWith('screenshots/regular/') || k.startsWith('screenshots/thumbnails/'));
        if (deletable.length) filesDeleted += await deleteR2Objects(deletable);
        const result = await client.query(
          `UPDATE screenshots SET ${assignments} WHERE id = ANY($1::uuid[]) AND workspace_id = $2 RETURNING id`,
          [candidates.rows.map((r: any) => r.id), workspaceId],
        );
        const expiredIds = new Set(result.rows.map((r: any) => String(r.id)));
        for (const row of candidates.rows) {
          if (!expiredIds.has(String(row.id))) continue;
          expiredRows.push({ capturedAt: row.captured_at, hadThumbnail: columns.thumbnailUrlColumns.some((c) => Boolean(row[c])) });
        }
        return result.rowCount || 0;
      });
      // Usage metering (platform console): stored R2 objects drop by what this batch cleared.
      await recordExpiredScreenshots(workspaceId, expiredRows);

      lastBatchFull = updated >= batchSize;
      if (!updated) break;
      batchesProcessed += 1;
      rowsExpired += updated;
      const renewed = await renewLease(ownerId);
      if (!renewed) throw new Error('Retention lease lost');
      console.info('[screenshot-retention] batch expired', { batch: batchesProcessed, rowsExpired, filesDeleted });
      if (!lastBatchFull) break;
    }

    // No full-table count here (it takes seconds on millions of rows): a full last batch means more may be left.
    console.info('[screenshot-retention] complete', {
      cutoff,
      batchesProcessed,
      rowsExpired,
      filesDeleted,
      durationMs: Date.now() - startedAt,
      eligibleRowsRemaining: lastBatchFull,
    });

    return {
      success: true,
      dryRun,
      cutoff,
      batchesProcessed,
      rowsExpired,
      filesDeleted,
      eligibleRowsRemaining: lastBatchFull,
      durationMs: Date.now() - startedAt,
      lockAcquired,
      batchSize,
      retentionDays,
      heldPeople,
    };
    } catch (error: any) {
      console.error('[screenshot-retention] failed', { category: error?.code || error?.name || 'unknown', message: error?.message || String(error) });
      throw error;
    } finally {
      await releaseLease(ownerId);
    }
}

export async function deleteExpiredScreenshots(options: RetentionOptions = {}) {
  return runScreenshotRetention(options);
}
