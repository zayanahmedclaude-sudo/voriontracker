// Database side of Activity integrity (rules live in lib/integrity.ts).
// Every query is scoped to the workspace. Callers catch isMissingSchema(e)
// while migrations/20261212_insights.sql isn't applied.

import type { PoolClient } from 'pg';
import { queryRows, withTransaction } from '@/lib/db';
import { DEFAULT_WORKSPACE_ID } from '@/lib/workforce-jobs';
import { emitWorkspaceEvent } from '@/lib/webhooks';
import {
  DEFAULT_SETTINGS, MAX_GAP_MS, buildEvidence, runConfidence, runQualifies, runSignals, scoreWindow, storedWindow,
  summarize, suspiciousRuns, windowStats, type InputWindow, type IntegritySettings, type ScoredWindow,
} from '@/lib/integrity';

export const INTEGRITY_MIGRATION = 'migrations/20261212_insights.sql';

export async function loadIntegritySettings(workspaceId = DEFAULT_WORKSPACE_ID): Promise<IntegritySettings> {
  const [row] = await queryRows(
    `SELECT integrity_threshold, integrity_ignore_calls, jiggler_processes FROM insights_settings WHERE workspace_id = $1`,
    [workspaceId],
  );
  if (!row) return DEFAULT_SETTINGS;
  return {
    threshold: Number(row.integrity_threshold) || DEFAULT_SETTINGS.threshold,
    ignoreCalls: row.integrity_ignore_calls !== false,
    jigglerProcesses: (Array.isArray(row.jiggler_processes) ? row.jiggler_processes : []).map((p: unknown) => String(p)),
  };
}

const iso = (t: number) => new Date(t).toISOString();

/**
 * Score and store a batch of cleaned windows for one person, then turn runs
 * of suspicious windows into integrity flags (or extend the person's open
 * flag). Windows already stored are skipped (ON CONFLICT DO NOTHING).
 */
export async function ingestInputWindows(employeeId: string, windows: InputWindow[], settings: IntegritySettings, workspaceId = DEFAULT_WORKSPACE_ID) {
  if (!windows.length) return { stored: 0, flagged: 0, extended: 0 };
  const newFlags: Array<{ id: string; startedAt: string; endedAt: string; confidence: number; signals: string[]; summary: string }> = [];
  const result = await withTransaction(async (db) => {
    // One person's windows are processed one request at a time.
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('integrity:' || $1::text))`, [employeeId]);
    const stored: ScoredWindow[] = [];
    for (const w of windows) {
      const s = scoreWindow(w, settings);
      const { rows } = await db.query(
        `INSERT INTO input_windows (workspace_id, employee_id, window_start, window_end, device_id, stats, score, signals)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::text[])
         ON CONFLICT DO NOTHING RETURNING window_start`,
        [workspaceId, employeeId, w.start, w.end, w.deviceId, JSON.stringify(windowStats(w)), s.score, s.signals],
      );
      if (rows.length) stored.push({ window: w, score: s.score, signals: s.signals });
    }
    if (!stored.length) return { stored: 0, flagged: 0, extended: 0 };
    const r = await detectFlags(db, employeeId, stored, settings.threshold, workspaceId, newFlags);
    return { stored: stored.length, ...r };
  });
  // Outside the transaction, so a slow webhook never holds the lock.
  for (const f of newFlags) {
    emitWorkspaceEvent('integrity.flagged', { flagId: f.id, employeeId, startedAt: f.startedAt, endedAt: f.endedAt, confidence: f.confidence, signals: f.signals, summary: f.summary }, workspaceId);
  }
  return result;
}

async function detectFlags(
  db: PoolClient, employeeId: string, fresh: ScoredWindow[], threshold: number, workspaceId: string,
  newFlags: Array<{ id: string; startedAt: string; endedAt: string; confidence: number; signals: string[]; summary: string }>,
) {
  const starts = fresh.map((w) => new Date(w.window.start).getTime());
  const ends = fresh.map((w) => new Date(w.window.end).getTime());
  const from = Math.min(...starts) - 12 * 60 * 60 * 1000;
  const to = Math.max(...ends) + 60 * 60 * 1000;
  const { rows } = await db.query(
    `SELECT window_start, window_end, device_id, stats, score, signals FROM input_windows
      WHERE workspace_id = $1 AND employee_id = $2 AND window_start >= $3 AND window_start <= $4
      ORDER BY window_start`,
    [workspaceId, employeeId, iso(from), iso(to)],
  );
  const freshStarts = new Set(fresh.map((w) => new Date(w.window.start).toISOString()));
  const runs = suspiciousRuns(rows.map(storedWindow), threshold)
    .filter((run) => run.some((w) => freshStarts.has(w.window.start)));
  let flagged = 0;
  let extended = 0;

  for (let run of runs) {
    const runStart = new Date(run[0].window.start).getTime();
    const runEnd = new Date(run[run.length - 1].window.end).getTime();
    // Flags this run touches: overlapping, or one that ended at most 6 minutes before it.
    const { rows: near } = await db.query(
      `SELECT id::text, status, started_at, ended_at FROM integrity_flags
        WHERE workspace_id = $1 AND employee_id = $2 AND started_at <= $3 AND ended_at >= $4
        ORDER BY started_at`,
      [workspaceId, employeeId, iso(runEnd), iso(runStart - MAX_GAP_MS)],
    );
    // Windows a reviewed flag already covers stay with that decision.
    const reviewedEnd = Math.max(0, ...near.filter((f: any) => f.status !== 'open').map((f: any) => new Date(f.ended_at).getTime()));
    if (reviewedEnd) run = run.filter((w) => new Date(w.window.start).getTime() >= reviewedEnd);
    if (!run.length) continue;
    const open = near.filter((f: any) => f.status === 'open' && new Date(f.ended_at).getTime() >= reviewedEnd).pop();

    if (open) {
      // Extend the open flag: its evidence covers every suspicious window from its start.
      const openStart = new Date(open.started_at).getTime();
      const { rows: prior } = await db.query(
        `SELECT window_start, window_end, device_id, stats, score, signals FROM input_windows
          WHERE workspace_id = $1 AND employee_id = $2 AND window_start >= $3 AND window_start < $4 AND score >= $5
          ORDER BY window_start`,
        [workspaceId, employeeId, iso(openStart), run[0].window.start, threshold],
      );
      const seen = new Set(run.map((w) => w.window.start));
      const all = [...prior.map(storedWindow).filter((w) => !seen.has(w.window.start)), ...run]
        .sort((a, b) => a.window.start.localeCompare(b.window.start));
      const endedAt = Math.max(new Date(open.ended_at).getTime(), runEnd);
      await db.query(
        `UPDATE integrity_flags SET ended_at = $2, signals = $3::text[], confidence = $4, summary = $5,
                evidence = $6::jsonb || jsonb_build_object('asks', COALESCE(evidence->'asks', '[]'::jsonb)), updated_at = NOW()
          WHERE id = $1 AND workspace_id = $7`,
        [open.id, iso(endedAt), runSignals(all), runConfidence(all), summarize(all), JSON.stringify(buildEvidence(all)), workspaceId],
      );
      extended += 1;
      continue;
    }

    if (!runQualifies(run)) continue;
    const signals = runSignals(run);
    const confidence = runConfidence(run);
    const summary = summarize(run);
    const { rows: ins } = await db.query(
      `INSERT INTO integrity_flags (workspace_id, employee_id, device_id, started_at, ended_at, signals, confidence, summary, evidence)
       VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9::jsonb)
       ON CONFLICT (workspace_id, employee_id, started_at) DO NOTHING RETURNING id::text`,
      [workspaceId, employeeId, run[run.length - 1].window.deviceId, run[0].window.start, run[run.length - 1].window.end, signals, confidence, summary, JSON.stringify(buildEvidence(run))],
    );
    if (ins.length) {
      flagged += 1;
      newFlags.push({ id: ins[0].id, startedAt: run[0].window.start, endedAt: run[run.length - 1].window.end, confidence, signals, summary });
    }
  }
  return { flagged, extended };
}
