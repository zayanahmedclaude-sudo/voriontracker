// What a company's plan allows (Platform console → tenant → Features).
// workspace_entitlements, one row per workspace; no row = everything on.
// Cached 30 s per workspace. SERVER ONLY.

import { NextResponse } from 'next/server';
import { queryRows } from './db';
import { currentWorkspaceId } from './tenant-context';

export type Entitlements = { ai: boolean; liveView: boolean; screenshots: boolean; usb: boolean };
const ALL_ON: Entitlements = { ai: true, liveView: true, screenshots: true, usb: true };
const cache = new Map<string, { at: number; v: Entitlements }>();

export async function getEntitlements(workspaceId = currentWorkspaceId()): Promise<Entitlements> {
  const hit = cache.get(workspaceId);
  if (hit && Date.now() - hit.at < 30_000) return hit.v;
  let v = ALL_ON;
  try {
    const [r] = await queryRows(
      `SELECT ai_enabled, live_view_enabled, screenshots_enabled, usb_monitoring_enabled FROM workspace_entitlements WHERE workspace_id = $1`,
      [workspaceId],
    );
    if (r) v = { ai: r.ai_enabled !== false, liveView: r.live_view_enabled !== false, screenshots: r.screenshots_enabled !== false, usb: r.usb_monitoring_enabled !== false };
  } catch (e: any) {
    if (!['42P01', '42703'].includes(String(e?.code))) console.warn('[entitlements] read failed:', e?.message || e);
  }
  cache.set(workspaceId, { at: Date.now(), v });
  return v;
}

export function clearEntitlementsCache() { cache.clear(); }

const LABEL: Record<keyof Entitlements, string> = { ai: 'Pulse AI', liveView: 'Live view', screenshots: 'Screenshot capture', usb: 'USB and drive monitoring' };

/** 403 when the company's plan doesn't include `feature`, else null. */
export async function featureOffResponse(feature: keyof Entitlements, workspaceId = currentWorkspaceId()): Promise<NextResponse | null> {
  if ((await getEntitlements(workspaceId))[feature]) return null;
  return NextResponse.json(
    { error: `${LABEL[feature]} isn’t included for your company. Contact HourKeepr to turn it on.`, code: 'feature_disabled', feature },
    { status: 403, headers: { 'Cache-Control': 'no-store' } },
  );
}
