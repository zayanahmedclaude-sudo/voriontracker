const SOCKET_SERVER_URL =
  process.env.SOCKET_SERVER_URL ||
  process.env.NEXT_PUBLIC_SOCKET_SERVER_URL ||
  (process.env.NODE_ENV !== 'production' ? 'http://127.0.0.1:4000' : '');
const SOCKET_SERVER_SECRET = process.env.SOCKET_SERVER_SECRET || process.env.JWT_SECRET || '';
const SOCKET_EMIT_TIMEOUT_MS = 1500;
// Same value as DEFAULT_WORKSPACE_ID in lib/auth.ts. Not imported from there
// because this file is also loaded in the browser (lib/useTeam.ts), and
// lib/auth.ts pulls in jsonwebtoken.
const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001';

// The server registers the tenant-context resolver here (lib/tenant-context.ts),
// the same way lib/shifts does, so this file never imports node:async_hooks.
let resolveSocketWorkspace: () => string = () => DEFAULT_WORKSPACE_ID;
export function registerSocketWorkspaceResolver(fn: () => string) { resolveSocketWorkspace = fn; }

export function getSocketServerUrl() {
  return SOCKET_SERVER_URL;
}

export async function emitSocketEvent(
  event: string,
  payload: any,
  options: { toEmployeeId?: string | null; toAdmins?: boolean; toEmployees?: boolean; workspaceId?: string } = {},
) {
  const baseUrl = (SOCKET_SERVER_URL || '').replace(/\/$/, '');
  if (!baseUrl) return;
  // The relay only delivers inside this workspace's rooms.
  // Phase 7.1: the caller's workspace (tenant context), unless the caller names one.
  const workspaceId = options.workspaceId || resolveSocketWorkspace();

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SOCKET_EMIT_TIMEOUT_MS);
    const res = await fetch(`${baseUrl}/emit`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Socket-Secret': SOCKET_SERVER_SECRET,
      },
      body: JSON.stringify({ event, payload, ...options, workspaceId }),
    }).finally(() => clearTimeout(timeout));

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.warn('Socket emit failed', res.status, text);
    }
  } catch (error) {
    console.warn('Socket emit failed', error);
  }
}
