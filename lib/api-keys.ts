// Public API keys (Developers & API, Phase 6).
//
// A key looks like `shf_live_` + 32 base62 characters. Only its SHA-256 hash
// and its first 13 characters ("shf_live_AbCd") are stored; the full key is
// shown once, when it is created. Every key belongs to one workspace, and the
// public API (app/api/v1/*) only ever reads that workspace's data.
//
// Rate limits are a fixed one-minute window per key, kept in memory in this
// process (lib/cache.ts doesn't expose a Redis client for INCR). With several
// app instances each one counts on its own.

import crypto from 'crypto';
import type { NextRequest } from 'next/server';
import { queryRows } from './db';
import { bindWorkspace } from './tenant-context';
import { isMissingSchema } from './access';

export const INSIGHTS_MIGRATION_NEEDED = 'Run migrations/20261212_insights.sql on the database first.';

/** Scopes a key can have. Shared by the Developers page, the keys route and the public API. */
export const API_SCOPES = ['people', 'hours', 'timesheets', 'clients'] as const;
export type ApiScope = (typeof API_SCOPES)[number];
export type ApiScopes = Partial<Record<ApiScope, 'r'>>;

export const API_SCOPE_INFO: Record<ApiScope, { label: string; hint: string; path: string }> = {
  people: { label: 'People', hint: 'Names, emails, roles, teams and time zones', path: '/api/v1/people' },
  hours: { label: 'Hours', hint: 'Worked, idle and break time per person per day', path: '/api/v1/hours' },
  timesheets: { label: 'Timesheets', hint: 'Manual time, corrections, leave and shift swaps with their decisions', path: '/api/v1/timesheets' },
  clients: { label: 'Clients', hint: 'Client accounts, hours, time zones and assigned staff (no rates)', path: '/api/v1/clients' },
};

export const API_KEY_PREFIX = 'shf_live_';
export const API_KEY_BODY_LENGTH = 32;
/** Characters of the key kept in clear so people can tell keys apart. */
export const API_KEY_SHOWN_LENGTH = 13;
export const DEFAULT_RATE_LIMIT = 60;
export const MAX_RATE_LIMIT = 600;
export const MAX_PAGE_SIZE = 500;

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** `length` unbiased base62 characters from crypto.randomBytes. */
export function randomBase62(length: number) {
  let out = '';
  while (out.length < length) {
    for (const b of crypto.randomBytes(length * 2)) {
      // 248 = 62 * 4: dropping bytes >= 248 keeps every character equally likely.
      if (b < 248) out += BASE62[b % 62];
      if (out.length === length) break;
    }
  }
  return out;
}

export const hashApiKey = (key: string) => crypto.createHash('sha256').update(key, 'utf8').digest('hex');

export const isApiKeyFormat = (s: string) => new RegExp(`^${API_KEY_PREFIX}[A-Za-z0-9]{${API_KEY_BODY_LENGTH}}$`).test(s);

/** A new key: the full key (show once), its display prefix and its hash (store these). */
export function generateApiKey() {
  const key = API_KEY_PREFIX + randomBase62(API_KEY_BODY_LENGTH);
  return { key, prefix: key.slice(0, API_KEY_SHOWN_LENGTH), hash: hashApiKey(key) };
}

/** Keep only known scopes, all read-only. Accepts { people: 'r' } / { people: true } / ['people']. */
export function cleanScopes(v: unknown): ApiScopes {
  const out: ApiScopes = {};
  const list: string[] = Array.isArray(v) ? v.map(String) : v && typeof v === 'object'
    ? Object.entries(v as Record<string, unknown>).filter(([, x]) => x === 'r' || x === true).map(([k]) => k)
    : [];
  for (const s of list) if ((API_SCOPES as readonly string[]).includes(s)) out[s as ApiScope] = 'r';
  return out;
}

export function cleanRateLimit(v: unknown) {
  if (v === undefined || v === null || v === '') return DEFAULT_RATE_LIMIT;
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 1 && n <= MAX_RATE_LIMIT ? n : null;
}

export type KeyStatus = 'active' | 'revoked' | 'expired';
export function keyStatus(row: { revoked_at?: unknown; expires_at?: unknown }, now = Date.now()): KeyStatus {
  if (row.revoked_at) return 'revoked';
  if (row.expires_at && new Date(String(row.expires_at)).getTime() <= now) return 'expired';
  return 'active';
}

// ---------------------------------------------------------------- rate limit

type Window = { window: number; count: number };
const RL_KEY = Symbol.for('hourkeepr.apiRateLimit');
function windows(): Map<string, Window> {
  const g = globalThis as any;
  if (!g[RL_KEY]) g[RL_KEY] = new Map<string, Window>();
  return g[RL_KEY];
}

/** Fixed one-minute window per key. Counts this call. */
export function checkRateLimit(keyId: string, limit: number, now = Date.now()) {
  const map = windows();
  const window = Math.floor(now / 60_000);
  if (map.size > 10_000) for (const [k, w] of map) if (w.window < window) map.delete(k);
  const w = map.get(keyId);
  const entry = w && w.window === window ? w : { window, count: 0 };
  entry.count += 1;
  map.set(keyId, entry);
  const resetSec = Math.max(1, Math.ceil(((window + 1) * 60_000 - now) / 1000));
  return { allowed: entry.count <= limit, limit, remaining: Math.max(0, limit - entry.count), resetSec };
}

// ---------------------------------------------------------------- responses

const NO_STORE = { 'Cache-Control': 'no-store' };

export function apiJson(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(data, { status, headers: { ...NO_STORE, ...headers } });
}

export type ApiKeyContext = { keyId: string; workspaceId: string; scopes: ApiScopes; rateLimit: number };
export type ApiAuth =
  | { ok: true; key: ApiKeyContext; headers: Record<string, string> }
  | { ok: false; response: Response };

export function clientIp(req: Pick<NextRequest, 'headers'>) {
  const raw = req.headers.get('x-real-ip') || req.headers.get('x-forwarded-for')?.split(',')[0] || '';
  return raw.trim().slice(0, 64) || null;
}

const lastTouched = new Map<string, number>();

/**
 * Checks `Authorization: Bearer shf_live_…` for the public API. Sign-in tokens
 * (JWTs) are refused here. Unknown, revoked or expired key → 401, rate limit
 * → 429, key without `scope` → 403.
 */
export async function authenticateApiKey(req: Pick<NextRequest, 'headers'>, scope: ApiScope): Promise<ApiAuth> {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get('authorization') || '');
  if (!m) return { ok: false, response: apiJson({ error: 'Send your API key in the header Authorization: Bearer shf_live_…' }, 401, { 'WWW-Authenticate': 'Bearer' }) };
  const token = m[1];
  if (!isApiKeyFormat(token)) return { ok: false, response: apiJson({ error: 'Unknown API key. Use a key from Developers & API (it starts with shf_live_).' }, 401, { 'WWW-Authenticate': 'Bearer' }) };

  let row: any;
  try {
    // tenant-sql: global (the key itself says which workspace it belongs to; bound below)
    [row] = await queryRows(
      `SELECT id::text, workspace_id::text, scopes, rate_limit_per_min, expires_at, revoked_at, last_used_at FROM api_keys WHERE key_hash = $1`,
      [hashApiKey(token)],
    );
  } catch (e) {
    if (isMissingSchema(e)) return { ok: false, response: apiJson({ error: 'The API isn’t set up on this server yet.' }, 503) };
    console.error('[api-keys] lookup failed:', (e as Error)?.message || e);
    return { ok: false, response: apiJson({ error: 'Couldn’t check the API key' }, 500) };
  }
  if (!row) return { ok: false, response: apiJson({ error: 'Unknown API key' }, 401, { 'WWW-Authenticate': 'Bearer' }) };
  const status = keyStatus(row);
  if (status !== 'active') return { ok: false, response: apiJson({ error: status === 'revoked' ? 'This API key was revoked' : 'This API key has expired' }, 401, { 'WWW-Authenticate': 'Bearer' }) };

  const limit = Math.min(Number(row.rate_limit_per_min) || DEFAULT_RATE_LIMIT, MAX_RATE_LIMIT);
  const rl = checkRateLimit(row.id, limit);
  const headers = { 'X-RateLimit-Limit': String(rl.limit), 'X-RateLimit-Remaining': String(rl.remaining), 'X-RateLimit-Reset': String(rl.resetSec) };
  if (!rl.allowed) {
    return { ok: false, response: apiJson({ error: `Rate limit of ${rl.limit} requests per minute reached. Try again in ${rl.resetSec} s.` }, 429, { ...headers, 'Retry-After': String(rl.resetSec) }) };
  }

  const scopes = cleanScopes(row.scopes);
  if (scopes[scope] !== 'r') {
    return { ok: false, response: apiJson({ error: `This key can’t read ${API_SCOPE_INFO[scope].label.toLowerCase()}. Create a key with the ${API_SCOPE_INFO[scope].label} scope.` }, 403, headers) };
  }

  // Last used: at most one write per key per minute.
  const now = Date.now();
  const dbLast = row.last_used_at ? new Date(row.last_used_at).getTime() : 0;
  if (now - Math.max(dbLast, lastTouched.get(row.id) || 0) >= 60_000) {
    lastTouched.set(row.id, now);
    if (lastTouched.size > 5_000) lastTouched.clear();
    queryRows(`UPDATE api_keys SET last_used_at = NOW(), last_used_ip = $2 WHERE id = $1 AND workspace_id = $3`, [row.id, clientIp(req), row.workspace_id])
      .catch((e) => console.warn('[api-keys] last-used update failed:', (e as Error)?.message || e));
  }

  // Every query the API route runs from here on is for the key's workspace (tenantRoute holder).
  bindWorkspace(row.workspace_id);
  return { ok: true, key: { keyId: row.id, workspaceId: row.workspace_id, scopes, rateLimit: limit }, headers };
}

// ---------------------------------------------------------------- pagination

export function pageSize(raw: string | null, fallback = 100) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, MAX_PAGE_SIZE);
}

export const encodeCursor = (v: Record<string, unknown>) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
export function decodeCursor(raw: string | null): Record<string, any> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** ?from=&to= (YYYY-MM-DD, inclusive, at most `maxDays`). Defaults to the last 7 days ending `today`. */
export function dateRange(sp: URLSearchParams, today: string, maxDays = 62): { from: string; to: string } | string {
  const valid = (s: string | null) => !!s && ISO_DATE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
  const to = sp.get('to') || today;
  if (!valid(to)) return 'to must be a date like 2026-12-01';
  const from = sp.get('from') || new Date(Date.parse(`${to}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
  if (!valid(from)) return 'from must be a date like 2026-12-01';
  if (from > to) return 'from must be on or before to';
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > maxDays) return `Ask for at most ${maxDays} days at a time`;
  return { from, to };
}
