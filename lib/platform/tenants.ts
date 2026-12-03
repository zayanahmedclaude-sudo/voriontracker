// Tenants for the platform console (Phase 7, P3).
//
// Usage is computed per workspace from the tenant tables (all carry workspace_id).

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

async function one<T>(sql: string, params: unknown[], fallback: T): Promise<T> {
  try {
    const [r] = await pq<{ v: T }>(sql, params);
    return r?.v ?? fallback;
  } catch {
    return fallback; // table or column not there on this database
  }
}

/** Live usage of one workspace (every tenant table carries workspace_id since 7.1). */
export async function workspaceUsage(workspaceId: string): Promise<Usage | null> {
  const p = [workspaceId];
  const [seatsUsed, devices, agentsOnline, screenshotsThisMonth, lastActivity] = await Promise.all([
    one<number | null>(`SELECT count(*)::int AS v FROM public.profiles WHERE workspace_id = $1 AND COALESCE(account_status, 'active') = 'active' AND role <> 'client'`, p, null),
    one<number | null>(`SELECT count(*)::int AS v FROM public.devices WHERE workspace_id = $1 AND status = 'active'`, p, null),
    one<number | null>(`SELECT count(*)::int AS v FROM public.employee_status WHERE workspace_id = $1 AND last_activity > now() - interval '5 minutes' AND current_status IN ('working', 'idle', 'on_break')`, p, null),
    one<number | null>(`SELECT count(*)::int AS v FROM public.screenshots WHERE workspace_id = $1 AND captured_at >= date_trunc('month', now())`, p, null),
    one<string | null>(`SELECT GREATEST((SELECT max(last_seen_at) FROM public.devices WHERE workspace_id = $1), (SELECT max(last_activity) FROM public.employee_status WHERE workspace_id = $1)) AS v`, p, null),
  ]);
  return { seatsUsed, devices, agentsOnline, screenshotsThisMonth, lastActivity };
}

export const TENANT_COLUMNS = `
  w.id, w.name, w.slug, w.status, w.plan, w.seat_limit, w.region, w.trial_ends_at, w.created_at,
  w.is_platform_home, w.suspended_at, w.suspended_reason, w.deleted_at,
  o.full_name AS owner_name, o.email AS owner_email,
  e.ai_enabled, e.live_view_enabled, e.screenshots_enabled, e.usb_monitoring_enabled, e.screenshot_retention_days,
  COALESCE(to_jsonb(e)->>'update_ring', 'stable') AS update_ring`;
export const TENANT_FROM = `
  FROM workspaces w
  LEFT JOIN public.profiles o ON o.id = w.owner_id
  LEFT JOIN workspace_entitlements e ON e.workspace_id = w.id`;
