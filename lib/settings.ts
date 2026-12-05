// Workspace settings (single row in public.workspace_settings). Defaults are
// what the app did before settings existed, so an unapplied migration or an
// untouched row changes nothing.

import { queryRows } from './db';
import { isMissingSchema } from './access';
import { addDays, currentShiftDate, setWorkspaceShift } from './shifts';
import { DEFAULT_WORKSPACE_ID, currentWorkspaceId } from './tenant-context';

export type SsoConfig = {
  issuer?: string;        // OIDC issuer, e.g. https://login.microsoftonline.com/<tenant>/v2.0
  clientId?: string;
  clientSecret?: string;  // never sent to the browser
  label?: string;         // button text, e.g. "Microsoft"
  domains?: string[];     // allowed email domains; empty = any existing user
};

export type Integrations = {
  slack?: { url: string; channel?: string; connectedAt?: string };
  teams?: { url: string; connectedAt?: string };
  webhook?: { url: string; events?: string; connectedAt?: string };
};

/** Who may sign in to the web dashboard. Super Admins are never blocked. */
export type WebLogin = {
  blockedRoles: string[];   // roles that can't sign in on the web (desktop agent unaffected)
  allowUsers: string[];     // profile ids let in even though their role is blocked
};

export type WorkspaceSettings = {
  companyName: string | null;
  timezone: string;
  shiftStart: string;
  shiftEnd: string;
  workDays: number[];          // 0 = Sunday … 6 = Saturday
  screenshotIntervalSec: number;
  blurScreenshots: boolean;
  idleAfterSec: number;
  privacyPageEnabled: boolean;
  requireSso: boolean;
  require2fa: boolean;
  sessionTimeoutMin: number;
  sso: SsoConfig;
  integrations: Integrations;
  onboarding: Record<string, boolean>;
  webLogin: WebLogin;
  /** Locale: first day of the week (0 Sun, 1 Mon, 6 Sat), 24-hour clock, date pattern. */
  weekStart: 0 | 1 | 6;
  clock24h: boolean;
  dateFormat: string;
  /** When the working-hours setup was finished (null = not set up yet). */
  workingHoursSetAt: string | null;
  /** Zone and report-day history, oldest first. */
  zoneHistory: Array<{ effectiveFrom: string; timeZone: string; dayStart: string; dayEnd: string }>;
  updatedAt: string | null;
  migrated: boolean;           // false until the Phase 2 migration is applied
};

export const SETTINGS_DEFAULTS: WorkspaceSettings = {
  companyName: null,
  // Before setup the only fallback is UTC with a 24-hour report day.
  timezone: 'UTC',
  shiftStart: '00:00',
  shiftEnd: '00:00',
  workDays: [1, 2, 3, 4, 5],
  screenshotIntervalSec: 5,
  blurScreenshots: false,
  idleAfterSec: 60,
  privacyPageEnabled: true,
  requireSso: false,
  require2fa: false,
  sessionTimeoutMin: 30,
  sso: {},
  integrations: {},
  onboarding: {},
  webLogin: { blockedRoles: [], allowUsers: [] },
  weekStart: 1,
  clock24h: false,
  dateFormat: 'd MMM yyyy',
  workingHoursSetAt: null,
  zoneHistory: [],
  updatedAt: null,
  migrated: false,
};

export const DATE_FORMATS = ['d MMM yyyy', 'MMM d, yyyy', 'dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd'];

// One cache entry per workspace (keyed by currentWorkspaceId()), never a
// single process-wide object, so one company's settings can't serve another.
const cache = new Map<string, { at: number; value: WorkspaceSettings }>();
const TTL_MS = 30_000;

/** Drop the current workspace's cached settings. */
export function invalidateSettingsCache() {
  cache.delete(currentWorkspaceId());
}

/** Tests: drop every workspace's cached settings. */
export function clearAllSettingsCache() {
  cache.clear();
}

type SettingsLoader = () => Promise<WorkspaceSettings>;
let loaderOverride: SettingsLoader | null = null;
/** Tests only: replace the database read (null restores it). */
export function setSettingsLoaderForTests(fn: SettingsLoader | null) {
  loaderOverride = fn;
}

function fromRow(r: any): WorkspaceSettings {
  return {
    companyName: r.company_name ?? null,
    timezone: r.timezone || SETTINGS_DEFAULTS.timezone,
    shiftStart: r.shift_start || SETTINGS_DEFAULTS.shiftStart,
    shiftEnd: r.shift_end || SETTINGS_DEFAULTS.shiftEnd,
    workDays: Array.isArray(r.work_days) ? r.work_days.map(Number) : SETTINGS_DEFAULTS.workDays,
    screenshotIntervalSec: Number(r.screenshot_interval_sec) || SETTINGS_DEFAULTS.screenshotIntervalSec,
    blurScreenshots: !!r.blur_screenshots,
    idleAfterSec: Number(r.idle_after_sec) || SETTINGS_DEFAULTS.idleAfterSec,
    privacyPageEnabled: r.privacy_page_enabled !== false,
    requireSso: !!r.require_sso,
    require2fa: !!r.require_2fa,
    sessionTimeoutMin: Number(r.session_timeout_min) || SETTINGS_DEFAULTS.sessionTimeoutMin,
    sso: r.sso && typeof r.sso === 'object' ? r.sso : {},
    integrations: r.integrations && typeof r.integrations === 'object' ? r.integrations : {},
    onboarding: r.onboarding && typeof r.onboarding === 'object' ? r.onboarding : {},
    webLogin: cleanWebLogin(r.web_login),
    weekStart: [0, 1, 6].includes(Number(r.week_start)) ? (Number(r.week_start) as 0 | 1 | 6) : 1,
    clock24h: !!r.clock_24h,
    dateFormat: DATE_FORMATS.includes(r.date_format) ? r.date_format : 'd MMM yyyy',
    workingHoursSetAt: r.working_hours_set_at ? new Date(r.working_hours_set_at).toISOString() : null,
    zoneHistory: [],
    updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
    migrated: true,
  };
}

async function loadSettings(): Promise<WorkspaceSettings> {
  let value = SETTINGS_DEFAULTS;
  try {
    const ws = currentWorkspaceId();
    const rows = await queryRows(`SELECT * FROM public.workspace_settings WHERE workspace_id = $1`, [ws]);
    value = rows[0] ? fromRow(rows[0]) : { ...SETTINGS_DEFAULTS, migrated: true };
    value.zoneHistory = await queryRows(
      `SELECT effective_from::text AS "effectiveFrom", time_zone AS "timeZone", day_start AS "dayStart", day_end AS "dayEnd"
         FROM workspace_time_zone_history WHERE workspace_id = $1 ORDER BY effective_from`,
      [ws],
    ).catch(() => []);
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
  }
  return value;
}

export async function getSettings(fresh = false): Promise<WorkspaceSettings> {
  const ws = currentWorkspaceId();
  const hit = cache.get(ws);
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = await (loaderOverride || loadSettings)();
  cache.set(ws, { at: Date.now(), value });
  // Writes this workspace's entry in lib/shifts (the tenant context follows the awaits above).
  setWorkspaceShift(value);
  return value;
}

/** Settings the browser may see (no SSO secret, no webhook URLs). */
export function publicSettings(s: WorkspaceSettings) {
  const { sso, integrations, ...rest } = s;
  return {
    ...rest,
    sso: { issuer: sso.issuer || '', clientId: sso.clientId || '', label: sso.label || '', domains: sso.domains || [], hasSecret: !!sso.clientSecret },
    integrations: Object.fromEntries(Object.entries(integrations).map(([k, v]) => [k, v ? {
      connected: true,
      channel: (v as any).channel || null,
      events: (v as any).events || null,
      connectedAt: (v as any).connectedAt || null,
      target: maskUrl((v as any).url),
    } : null])),
  };
}

function maskUrl(url?: string) {
  if (!url) return '';
  try { const u = new URL(url); return `${u.host}/…`; } catch { return '…'; }
}

const COLUMNS: Record<string, string> = {
  companyName: 'company_name', timezone: 'timezone', shiftStart: 'shift_start', shiftEnd: 'shift_end',
  workDays: 'work_days', screenshotIntervalSec: 'screenshot_interval_sec', blurScreenshots: 'blur_screenshots',
  idleAfterSec: 'idle_after_sec', privacyPageEnabled: 'privacy_page_enabled', requireSso: 'require_sso',
  require2fa: 'require_2fa', sessionTimeoutMin: 'session_timeout_min', sso: 'sso', integrations: 'integrations',
  onboarding: 'onboarding', webLogin: 'web_login', weekStart: 'week_start', clock24h: 'clock_24h', dateFormat: 'date_format',
};

const BLOCKABLE_ROLES = ['admin', 'hr', 'executive', 'client', 'qa_manager', 'qa_lead', 'qa', 'employee'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanWebLogin(v: unknown): WebLogin {
  const src = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  const list = (x: unknown) => (Array.isArray(x) ? [...new Set(x.map((i) => String(i)))] : []);
  return {
    blockedRoles: list(src.blockedRoles).filter((r) => BLOCKABLE_ROLES.includes(r)),
    allowUsers: list(src.allowUsers).filter((id) => UUID_RE.test(id)).slice(0, 500),
  };
}

/** True when this person may not sign in to the web dashboard. */
export function isWebLoginBlocked(s: Pick<WorkspaceSettings, 'webLogin'>, userId: string, role: string) {
  if (role === 'superadmin') return false;
  if (s.webLogin.allowUsers.includes(userId)) return false;
  return s.webLogin.blockedRoles.includes(role);
}

export const WEB_LOGIN_BLOCKED = 'Your company has turned off web dashboard sign-in for your account. Use the desktop app or ask a Super Admin.';

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Validate a partial update. Throws with a readable message. */
export function validateSettingsPatch(input: Record<string, unknown>): Partial<WorkspaceSettings> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (!(k in COLUMNS)) continue;
    switch (k) {
      case 'companyName': out[k] = v == null ? null : String(v).trim().slice(0, 120) || null; break;
      case 'timezone': {
        const tz = String(v || '');
        try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new Error('Unknown time zone'); }
        out[k] = tz; break;
      }
      case 'shiftStart': case 'shiftEnd':
        if (!TIME_RE.test(String(v))) throw new Error('Use a 24-hour time like 16:00');
        out[k] = String(v); break;
      case 'workDays': {
        const days = Array.isArray(v) ? [...new Set(v.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort() : [];
        if (!days.length) throw new Error('Pick at least one work day');
        out[k] = days; break;
      }
      case 'screenshotIntervalSec': {
        const n = Math.round(Number(v));
        if (!(n >= 5 && n <= 3600)) throw new Error('Screenshot interval must be between 5 seconds and 1 hour');
        out[k] = n; break;
      }
      case 'idleAfterSec': {
        const n = Math.round(Number(v));
        if (!(n >= 30 && n <= 3600)) throw new Error('Idle time must be between 30 seconds and 1 hour');
        out[k] = n; break;
      }
      case 'sessionTimeoutMin': {
        const n = Math.round(Number(v));
        if (!(n >= 5 && n <= 10080)) throw new Error('Session timeout must be between 5 minutes and 7 days');
        out[k] = n; break;
      }
      case 'blurScreenshots': case 'privacyPageEnabled': case 'requireSso': case 'require2fa': case 'clock24h':
        out[k] = !!v; break;
      case 'weekStart':
        if (![0, 1, 6].includes(Number(v))) throw new Error('The week starts on Sunday, Monday or Saturday');
        out[k] = Number(v); break;
      case 'dateFormat':
        if (!DATE_FORMATS.includes(String(v))) throw new Error('Unknown date format');
        out[k] = String(v); break;
      case 'webLogin': out[k] = cleanWebLogin(v); break;
      case 'onboarding': {
        const src = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
        out[k] = Object.fromEntries(Object.entries(src).filter(([key]) => /^[a-z_]{1,32}$/.test(key)).map(([key, val]) => [key, !!val]));
        break;
      }
      default: out[k] = v; // sso / integrations are validated by their own routes
    }
  }
  return out as Partial<WorkspaceSettings>;
}

/**
 * Save settings. A change to the time zone or report day is also written to
 * the zone history from `effectiveFrom` (default: the next shift date), so
 * past days keep the boundaries they had.
 */
export async function updateSettings(patch: Partial<WorkspaceSettings>, userId: string, effectiveFrom?: string) {
  const entries = Object.entries(patch).filter(([k]) => k in COLUMNS);
  if (!entries.length) return getSettings(true);
  const before = await getSettings(true);
  const tz = patch.timezone ?? before.timezone, ds = patch.shiftStart ?? before.shiftStart, de = patch.shiftEnd ?? before.shiftEnd;
  if (tz !== before.timezone || ds !== before.shiftStart || de !== before.shiftEnd) {
    const from = effectiveFrom && /^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom) ? effectiveFrom : addDays(currentShiftDate(), 1);
    await queryRows(
      `INSERT INTO workspace_time_zone_history (time_zone, day_start, day_end, effective_from, changed_by, workspace_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (workspace_id, effective_from) DO UPDATE SET time_zone = EXCLUDED.time_zone, day_start = EXCLUDED.day_start, day_end = EXCLUDED.day_end, changed_by = EXCLUDED.changed_by, created_at = NOW()`,
      [tz, ds, de, from, userId, currentWorkspaceId()],
    );
  }
  const sets = entries.map(([k], i) => `${COLUMNS[k]} = $${i + 1}${['sso', 'integrations', 'onboarding', 'webLogin'].includes(k) ? '::jsonb' : ''}`);
  const values = entries.map(([k, v]) => (['sso', 'integrations', 'onboarding', 'webLogin'].includes(k) ? JSON.stringify(v) : v));
  const ws = currentWorkspaceId();
  // One row per workspace (unique workspace_settings(workspace_id)). The legacy
  // id column keeps 1 for the default workspace until 20261223 drops id = 1.
  await queryRows(
    `INSERT INTO public.workspace_settings (id, workspace_id)
     VALUES (CASE WHEN $1::uuid = '${DEFAULT_WORKSPACE_ID}'::uuid THEN 1 END, $1)
     ON CONFLICT (workspace_id) DO NOTHING`,
    [ws],
  );
  await queryRows(
    `UPDATE public.workspace_settings SET ${sets.join(', ')}, updated_at = now(), updated_by = $${values.length + 1}
      WHERE workspace_id = $${values.length + 2}`,
    [...values, userId, ws],
  );
  invalidateSettingsCache();
  return getSettings(true);
}

export const MIGRATION_NEEDED = 'Run migrations/20261203_roles_settings_security.sql on the database first.';
