// Phase 7.3: a suspended or closed company can't be used.
//
// Checked on every signed-in request (requireAuth), on sign-in, and on the
// desktop agent's device-token requests. The answer is a 403 with
// code 'workspace_suspended', which the agent turns into "paused" (no capture,
// no uploads) until the company is resumed. Platform staff resume a company in
// the platform console; the status is cached for 30 s (lib/platform-runtime).

import { NextResponse } from 'next/server';
import { getWorkspaceRuntime } from './platform-runtime';

export const BLOCKED_STATUSES = new Set(['suspended', 'closed']);
export const WORKSPACE_SUSPENDED = 'workspace_suspended';

export async function workspaceBlocked(workspaceId: string): Promise<{ blocked: false } | { blocked: true; status: string; message: string }> {
  const ws = await getWorkspaceRuntime(workspaceId);
  if (!BLOCKED_STATUSES.has(ws.status)) return { blocked: false };
  const message = ws.status === 'closed'
    ? 'This company’s HourKeepr workspace has been closed.'
    : 'This company’s HourKeepr workspace is suspended. Tracking is paused until it’s resumed. Contact your administrator.';
  return { blocked: true, status: ws.status, message };
}

/** 403 response for a blocked workspace, or null when it may be used. */
export async function workspaceBlockResponse(workspaceId: string, headers?: HeadersInit): Promise<NextResponse | null> {
  const b = await workspaceBlocked(workspaceId);
  if (!b.blocked) return null;
  return NextResponse.json({ error: b.message, code: WORKSPACE_SUSPENDED, status: b.status }, { status: 403, headers: { 'Cache-Control': 'no-store', ...(headers || {}) } });
}
