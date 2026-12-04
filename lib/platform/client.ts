'use client';

import { resolveApiBaseUrl } from '@/lib/api-client';

// Browser helper for the platform console. The staff session is an HttpOnly
// cookie, so there is no token to pass; a 401 sends the person to sign-in.

export class PlatformError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

/**
 * The console's API calls go to NEXT_PUBLIC_API_URL (the API server, e.g.
 * api.vorionsystems.com) like the rest of the app, with the session cookie.
 * The web app and the API are the same site (*.vorionsystems.com), so the
 * SameSite=Strict cookie is kept and sent; a redirect from the web host would
 * drop it, which sent people back to the login page after signing in.
 */
export const platformApiUrl = (path: string) => `${resolveApiBaseUrl((process.env.NEXT_PUBLIC_API_URL || '').replace(/\/+$/, ''))}${path}`;

export async function pfetch<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, headers, ...rest } = init;
  const res = await fetch(platformApiUrl(path), {
    credentials: 'include',
    cache: 'no-store',
    ...rest,
    headers: { ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(headers || {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && typeof window !== 'undefined' && !window.location.pathname.startsWith('/platform/login')) {
      const next = encodeURIComponent(window.location.pathname + window.location.search);
      window.location.replace(`/platform/login?next=${next}`);
    }
    throw new PlatformError(data?.error || 'Request failed', res.status);
  }
  return data as T;
}

export type StaffMe = {
  id: string; email: string; name: string; roleKey: string; roleName: string;
  permissions: Array<'view_tenants' | 'support_sessions' | 'feature_flags' | 'billing' | 'platform_health' | 'manage_staff'>;
};

export const fmtWhen = (v?: string | null) =>
  v ? new Date(v).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

/** Opens the customer's workspace in a new tab as "HourKeepr support". The session travels in the URL fragment, which is never sent to a server. */
export function openSupportTab(session: { token: string; user: unknown; expiresAt: string | null }) {
  const payload = btoa(unescape(encodeURIComponent(JSON.stringify(session)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  window.open(`/support-session#s=${payload}`, '_blank', 'noopener');
}
