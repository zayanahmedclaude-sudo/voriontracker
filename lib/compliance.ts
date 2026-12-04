// Privacy & compliance (HourKeepr Phase 6): retention settings, legal holds,
// monitoring-notice versions and consent, employee data requests.
//
// Pure helpers come first (unit-tested in lib/retention.test.ts); the
// loaders below them read migrations/20261212_insights.sql tables and fall
// back to today's behaviour while that migration isn't applied: screenshots
// kept 14 days, activity and recordings kept, no holds, the built-in notice.

import { queryRows } from './db';
import { isMissingSchema } from './access';

export const COMPLIANCE_MIGRATION_NEEDED = 'Run migrations/20261212_insights.sql on the database first.';
export const COMPLIANCE_MIGRATION_FILE = 'migrations/20261212_insights.sql';

/** Choices offered in Privacy & compliance → Retention (null = keep everything). */
export const SCREENSHOT_DAY_OPTIONS = [7, 14, 30, 60, 90] as const;
export const ACTIVITY_DAY_OPTIONS = [30, 60, 90, 180, 365] as const;
export const RECORDING_DAY_OPTIONS = [7, 14, 30, 90] as const;

export type RetentionSettings = {
  screenshotsDays: number;
  /** App/idle timeline events, input statistics and AI-tool time. null = keep everything. */
  activityDays: number | null;
  /** Screen recordings. null = keep everything. */
  recordingsDays: number | null;
};

/** Today's behaviour, and what the migration starts with. */
export const DEFAULT_RETENTION: RetentionSettings = { screenshotsDays: 14, activityDays: null, recordingsDays: null };

/** The built-in notice the desktop app shows before the migration (version 1). */
export const LEGACY_NOTICE_VERSION = '2026-07-26';
export const LEGACY_NOTICE_TEXT = 'This company-owned device is monitored for company data protection purposes. Activity such as app usage, screenshots, file and transfer metadata, and device security events may be recorded and reviewed by authorized company personnel.';

export const DATA_REQUEST_KINDS = ['data_export', 'data_erasure'] as const;
export type DataRequestKind = typeof DATA_REQUEST_KINDS[number];
export const isDataRequestKind = (k: unknown): k is DataRequestKind => DATA_REQUEST_KINDS.includes(k as DataRequestKind);

/** A data request older than this is overdue (GDPR's one-month answer period). */
export const DATA_REQUEST_DUE_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

const pick = (v: unknown, options: readonly number[], allowNull: boolean): number | null | undefined => {
  if (v === null || v === '' || v === 'keep') return allowNull ? null : undefined;
  const n = Number(v);
  return options.includes(n) ? n : undefined;
};

/** Validates a Retention form. Returns the settings, or a message. */
export function cleanRetention(body: any): RetentionSettings | string {
  const screenshotsDays = pick(body?.screenshotsDays, SCREENSHOT_DAY_OPTIONS, false);
  if (screenshotsDays == null) return `Screenshots can be kept ${SCREENSHOT_DAY_OPTIONS.join(', ')} days`;
  const activityDays = pick(body?.activityDays, ACTIVITY_DAY_OPTIONS, true);
  if (activityDays === undefined) return `Activity can be kept ${ACTIVITY_DAY_OPTIONS.join(', ')} days, or everything`;
  const recordingsDays = pick(body?.recordingsDays, RECORDING_DAY_OPTIONS, true);
  if (recordingsDays === undefined) return `Recordings can be kept ${RECORDING_DAY_OPTIONS.join(', ')} days, or everything`;
  return { screenshotsDays, activityDays, recordingsDays };
}

/** Rows captured before this instant are past retention. Invalid days never cut anything. */
export function retentionCutoff(now: Date, days: number | null | undefined): Date | null {
  if (days == null || !Number.isFinite(days) || days < 1) return null;
  return new Date(now.getTime() - Math.floor(days) * DAY_MS);
}

/** For per-day tables (ai_tool_usage.day): days before this shift date are past retention. */
export function retentionCutoffDate(date: string, days: number | null | undefined): string | null {
  if (days == null || !Number.isFinite(days) || days < 1 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) - Math.floor(days) * DAY_MS).toISOString().slice(0, 10);
}

export type HoldRow = { employee_id: string; released_at?: string | Date | null };

/** People with at least one active (unreleased) hold, unique. */
export function activeHoldIds(holds: HoldRow[]): string[] {
  return [...new Set(holds.filter((h) => h && h.employee_id && !h.released_at).map((h) => String(h.employee_id)))];
}

/** Ids that may be cleaned up: everyone not on hold. */
export function withoutHeld(ids: string[], held: Iterable<string>): string[] {
  const h = new Set(held);
  return ids.filter((id) => !h.has(id));
}

/** The version string the desktop app sees: the legacy date string for version 1, else "v<n>". */
export function noticeVersionLabel(n: { version: number; legacy_version?: string | null }) {
  return n.version === 1 && n.legacy_version ? n.legacy_version : `v${n.version}`;
}

/** Whole days since `at`. */
export const ageDays = (at: string | Date, now = new Date()) => Math.max(0, Math.floor((now.getTime() - new Date(at).getTime()) / DAY_MS));

export type Gap = { tone: 'r' | 'a' | 'g'; text: string };

/** The Summary checklist: plain rules, no scoring. */
export function complianceGaps(input: {
  activePeople: number;
  consentedCurrent: number;
  overdueRequests: number;
  openRequests: number;
  retention: RetentionSettings;
  noticeVersion: number;
}): Gap[] {
  const out: Gap[] = [];
  const missing = Math.max(0, input.activePeople - input.consentedCurrent);
  if (missing > 0) out.push({ tone: 'a', text: `${missing} ${missing === 1 ? 'person hasn’t' : 'people haven’t'} acknowledged notice version ${input.noticeVersion}. Send a reminder from Notices.` });
  if (input.overdueRequests > 0) out.push({ tone: 'r', text: `${input.overdueRequests} data ${input.overdueRequests === 1 ? 'request is' : 'requests are'} older than ${DATA_REQUEST_DUE_DAYS} days. Answer ${input.overdueRequests === 1 ? 'it' : 'them'} in Data requests.` });
  else if (input.openRequests > 0) out.push({ tone: 'a', text: `${input.openRequests} data ${input.openRequests === 1 ? 'request is' : 'requests are'} waiting for an answer.` });
  if (input.retention.activityDays == null) out.push({ tone: 'a', text: 'Activity (app and idle time, input statistics, AI-tool time) is kept forever. Choose a period in Retention.' });
  if (input.retention.recordingsDays == null) out.push({ tone: 'a', text: 'Screen recordings are kept forever. Choose a period in Retention.' });
  if (!out.length) out.push({ tone: 'g', text: 'Nothing to fix: everyone has acknowledged the current notice, no data requests are overdue and every data type has a retention period.' });
  return out;
}

// ---------------------------------------------------------------- loaders

/** The workspace's retention, or the defaults before the migration. */
export async function loadRetention(workspaceId: string): Promise<{ migrated: boolean; settings: RetentionSettings; updatedAt: string | null }> {
  try {
    const [r] = await queryRows(
      `SELECT retention_screenshots_days, retention_activity_days, retention_recordings_days, updated_at FROM insights_settings WHERE workspace_id = $1`,
      [workspaceId],
    );
    if (!r) return { migrated: true, settings: { ...DEFAULT_RETENTION }, updatedAt: null };
    return {
      migrated: true,
      settings: {
        screenshotsDays: Number(r.retention_screenshots_days) || DEFAULT_RETENTION.screenshotsDays,
        activityDays: r.retention_activity_days == null ? null : Number(r.retention_activity_days),
        recordingsDays: r.retention_recordings_days == null ? null : Number(r.retention_recordings_days),
      },
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
    };
  } catch (e) {
    if (isMissingSchema(e)) return { migrated: false, settings: { ...DEFAULT_RETENTION }, updatedAt: null };
    throw e;
  }
}

/** People on an active legal hold in the workspace ([] before the migration). */
export async function loadHeldIds(workspaceId: string): Promise<string[]> {
  try {
    const rows = await queryRows(`SELECT employee_id::text AS employee_id, released_at FROM legal_holds WHERE workspace_id = $1 AND released_at IS NULL`, [workspaceId]);
    return activeHoldIds(rows as HoldRow[]);
  } catch (e) {
    if (isMissingSchema(e)) return [];
    throw e;
  }
}

export type Notice = { version: number; label: string; body: string; publishedAt: string; publishedBy: string | null };

/** All notice versions, newest first; null before the migration. */
export async function loadNotices(workspaceId: string): Promise<Notice[] | null> {
  try {
    const rows = await queryRows(
      `SELECT n.version, n.body, n.legacy_version, n.published_at, p.full_name AS published_by
         FROM monitoring_notices n LEFT JOIN public.profiles p ON p.id = n.published_by
        WHERE n.workspace_id = $1 ORDER BY n.version DESC`,
      [workspaceId],
    );
    return rows.map((r: any) => ({
      version: Number(r.version), label: noticeVersionLabel({ version: Number(r.version), legacy_version: r.legacy_version }),
      body: r.body, publishedAt: new Date(r.published_at).toISOString(), publishedBy: r.published_by || null,
    }));
  } catch (e) {
    if (isMissingSchema(e)) return null;
    throw e;
  }
}
