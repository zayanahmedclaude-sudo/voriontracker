// Tenants for the platform console (Phase 7, P3).
//
// Until the tenant data layer ships (7.1), only workspaces, workspace_settings
// and the newest tables carry workspace_id. Everything else (profiles,
// devices, screenshots…) belongs to the default workspace, so usage numbers
// are only computed for it; other workspaces show "not available yet".

import { pq } from './db';

export const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001';

/** Plan names from the prototype. Prices are not decided yet (D4), so none are stored. */
export const PLANS = ['Free', 'Shift', 'Pulse AI', 'BPO', 'Enterprise'] as const;
export const STATUSES = ['trial', 'active', 'suspended', 'closed'] as const;
export const FEATURES = [
  ['ai_enabled', 'Pulse AI', 'Briefings, Ask Pulse and smart flags'],
  ['live_view_enabled', 'Live view', 'Watch screens in real time'],
  ['screenshots_enabled', 'Screenshot capture', 'Screenshots while the desktop app runs'],
  ['usb_monitoring_enabled', 'USB and drive monitoring', 'Alerts on removable media'],
] as const;
export type FeatureKey = (typeof FEATURES)[number][0];

export type Usage = {
  seatsUsed: number | null;
  devices: number | null;
  agentsOnline: number | null;
  screenshotsThisMonth: number | null;
  lastActivity: string | null;
};

async function one<T>(sql: string, fallback: T): Promise<T> {
  try {
    const [r] = await pq<{ v: T }>(sql);
    return r?.v ?? fallback;
  } catch {
    return fallback; // table or column not there on this database
  }
}

export async function workspaceUsage(workspaceId: string): Promise<Usage | null> {
  if (workspaceId !== DEFAULT_WORKSPACE_ID) return null;
  const [seatsUsed, devices, agentsOnline, screenshotsThisMonth, lastActivity] = await Promise.all([
    one<number | null>(`SELECT count(*)::int AS v FROM public.profiles WHERE COALESCE(account_status, 'active') = 'active' AND role <> 'client'`, null),
    one<number | null>(`SELECT count(*)::int AS v FROM public.devices WHERE status = 'active'`, null),
    one<number | null>(`SELECT count(*)::int AS v FROM public.devices WHERE status = 'active' AND last_seen_at > now() - interval '5 minutes'`, null),
    one<number | null>(`SELECT count(*)::int AS v FROM public.screenshots WHERE captured_at >= date_trunc('month', now())`, null),
    one<string | null>(`SELECT max(last_seen_at) AS v FROM public.devices`, null),
  ]);
  return { seatsUsed, devices, agentsOnline, screenshotsThisMonth, lastActivity };
}

export const TENANT_COLUMNS = `
  w.id, w.name, w.slug, w.status, w.plan, w.seat_limit, w.region, w.trial_ends_at, w.created_at,
  w.is_platform_home, w.suspended_at, w.suspended_reason, w.deleted_at,
  o.full_name AS owner_name, o.email AS owner_email,
  e.ai_enabled, e.live_view_enabled, e.screenshots_enabled, e.usb_monitoring_enabled, e.screenshot_retention_days`;
export const TENANT_FROM = `
  FROM workspaces w
  LEFT JOIN public.profiles o ON o.id = w.owner_id
  LEFT JOIN workspace_entitlements e ON e.workspace_id = w.id`;
