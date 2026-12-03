// Runtime switches the platform console sets (Platform settings → Maintenance
// mode, minimum app version) and each workspace's name/status, as the TENANT
// side and the desktop agent need them. Read-only here; the console writes them.
//
// Cached for 30 s per process. The sync getters never block a request: they
// return the last known value (or the defaults) and refresh in the background,
// so the first request after a start may still see the defaults.

import { queryRows } from './db';
import { currentWorkspaceId } from './tenant-context';

const TTL_MS = 30_000;

export type PlatformRuntime = {
  maintenance: { on: boolean; message: string };
  /** x.y.z set in Platform settings, or null (then MIN_SUPPORTED_AGENT_VERSION / the built-in floor applies). */
  minAgentVersion: string | null;
};

export type WorkspaceRuntime = { id: string; name: string | null; status: string };

const DEFAULTS: PlatformRuntime = { maintenance: { on: false, message: '' }, minAgentVersion: null };

let platform: { at: number; value: PlatformRuntime } | null = null;
let platformLoading: Promise<PlatformRuntime> | null = null;
const workspaces = new Map<string, { at: number; value: WorkspaceRuntime }>();

const isMissing = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string })?.code || ''));

async function loadPlatform(): Promise<PlatformRuntime> {
  try {
    const [row] = await queryRows(
      `SELECT maintenance_mode, maintenance_message, min_agent_version FROM platform_settings LIMIT 1`,
    );
    const value: PlatformRuntime = {
      maintenance: { on: !!row?.maintenance_mode, message: String(row?.maintenance_message || '') },
      minAgentVersion: /^\d+\.\d+\.\d+$/.test(String(row?.min_agent_version || '')) ? String(row.min_agent_version) : null,
    };
    platform = { at: Date.now(), value };
    return value;
  } catch (e) {
    if (!isMissing(e)) console.warn('[platform-runtime] could not read platform settings:', (e as Error)?.message || e);
    platform = { at: Date.now(), value: platform?.value || DEFAULTS };
    return platform.value;
  }
}

/** Platform runtime switches (maintenance, minimum agent version). Awaitable, cached 30 s. */
export async function getPlatformRuntime(): Promise<PlatformRuntime> {
  if (platform && Date.now() - platform.at < TTL_MS) return platform.value;
  if (!platformLoading) platformLoading = loadPlatform().finally(() => { platformLoading = null; });
  return platformLoading;
}

/** Same, but never waits: last known value (or defaults), refreshed in the background when stale. */
export function peekPlatformRuntime(): PlatformRuntime {
  if (!platform || Date.now() - platform.at >= TTL_MS) void getPlatformRuntime().catch(() => {});
  return platform?.value || DEFAULTS;
}

/** The current workspace's display name and status (trial/active/suspended…), cached 30 s. */
export async function getWorkspaceRuntime(workspaceId = currentWorkspaceId()): Promise<WorkspaceRuntime> {
  const hit = workspaces.get(workspaceId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let value: WorkspaceRuntime = { id: workspaceId, name: null, status: 'active' };
  try {
    // tenant-sql: global (workspaces is the platform table; filtered by the caller's own id)
    const [row] = await queryRows(`SELECT id::text, name, status FROM workspaces WHERE id = $1`, [workspaceId]);
    if (row) value = { id: row.id, name: row.name || null, status: String(row.status || 'active') };
  } catch (e) {
    // Before 20261209 there is no status column: everyone is active.
    if (!isMissing(e)) console.warn('[platform-runtime] could not read workspace:', (e as Error)?.message || e);
  }
  workspaces.set(workspaceId, { at: Date.now(), value });
  return value;
}

/**
 * What the desktop agent needs on every heartbeat: its company (so the tray can
 * show the name and the agent can store the id) and the maintenance switch.
 */
export async function agentRuntimePayload() {
  const [p, ws] = await Promise.all([getPlatformRuntime(), getWorkspaceRuntime()]);
  return {
    workspace: { id: ws.id, name: ws.name, status: ws.status },
    maintenance: { on: p.maintenance.on, message: p.maintenance.on ? p.maintenance.message : '' },
  };
}

/** Header an agent may send with the workspace id it stored. Checked, never trusted. */
export const CLAIMED_WORKSPACE_HEADER = 'x-vorion-workspace';

/**
 * True when the request names a workspace (X-Vorion-Workspace) that differs
 * from the one the server derived from the token or device record. The server's
 * own answer always wins; a mismatch means a device enrolled in one company is
 * being used with another company's credentials (or was re-enrolled).
 */
export function claimedWorkspaceMismatch(headerValue: string | null | undefined, boundWorkspaceId: string): boolean {
  const claimed = String(headerValue || '').trim().toLowerCase();
  return !!claimed && claimed !== boundWorkspaceId.toLowerCase();
}

/** For tests. */
export function clearPlatformRuntimeCache() { platform = null; workspaces.clear(); }
