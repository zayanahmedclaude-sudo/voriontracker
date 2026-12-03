import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { isMissingSchema } from '@/lib/access';
import { canDo } from '@/lib/workforce';
import { DEFAULT_WORKSPACE_ID } from '@/lib/workforce-jobs';
import {
  API_SCOPES, API_SCOPE_INFO, DEFAULT_RATE_LIMIT, INSIGHTS_MIGRATION_NEEDED, MAX_RATE_LIMIT,
  cleanRateLimit, cleanScopes, generateApiKey, keyStatus,
} from '@/lib/api-keys';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// API keys (Developers & API → API keys, prototype pDevelopers).
//   GET                                       keys of this workspace (never the hash or the key)
//   POST { name, scopes: { people?: 'r', hours?: 'r', timesheets?: 'r', clients?: 'r' }, rateLimitPerMin?, expiresInDays? }
//                                             → { key } shown once
//   DELETE ?id=                               revoke
// Needs Developers r / c / d. Keys belong to one workspace.

const WORKSPACE = DEFAULT_WORKSPACE_ID; // Phase 7.1: the signed-in person's workspace

async function rights(user: { sub: string; role: string }) {
  const [c, u, d] = await Promise.all([
    canDo(user.sub, user.role, 'developers', 'c'), canDo(user.sub, user.role, 'developers', 'u'), canDo(user.sub, user.role, 'developers', 'd'),
  ]);
  return { c, u, d };
}

function baseUrl(req: NextRequest) {
  return (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || req.nextUrl.origin).replace(/\/+$/, '');
}

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'developers', 'r'))) return err('Your role can’t see API keys', 403);
  const can = await rights(user);
  const meta = {
    can, baseUrl: baseUrl(req), defaultRateLimit: DEFAULT_RATE_LIMIT, maxRateLimit: MAX_RATE_LIMIT,
    scopes: API_SCOPES.map((s) => ({ key: s, ...API_SCOPE_INFO[s] })),
  };
  try {
    const rows = await queryRows(
      `SELECT k.id::text, k.name, k.prefix, k.scopes, k.rate_limit_per_min, k.created_at, k.last_used_at, k.last_used_ip,
              k.expires_at, k.revoked_at, COALESCE(c.full_name, c.email) AS created_by_name, COALESCE(r.full_name, r.email) AS revoked_by_name
         FROM api_keys k
         LEFT JOIN public.profiles c ON c.id = k.created_by
         LEFT JOIN public.profiles r ON r.id = k.revoked_by
        WHERE k.workspace_id = $1
        ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC
        LIMIT 200`,
      [WORKSPACE],
    );
    return ok({
      migrated: true, ...meta,
      keys: rows.map((k: any) => ({
        id: k.id, name: k.name, prefix: k.prefix, scopes: Object.keys(cleanScopes(k.scopes)), rateLimitPerMin: k.rate_limit_per_min,
        createdAt: k.created_at, createdBy: k.created_by_name, lastUsedAt: k.last_used_at, lastUsedIp: k.last_used_ip,
        expiresAt: k.expires_at, revokedAt: k.revoked_at, revokedBy: k.revoked_by_name, status: keyStatus(k),
      })),
    });
  } catch (e) {
    if (isMissingSchema(e)) return ok({ migrated: false, ...meta, keys: [] });
    console.error('GET /api/developers/keys error:', (e as Error)?.message || e);
    return err('Couldn’t load API keys', 500);
  }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'developers', 'c'))) return err('Your role can’t create API keys', 403);
  const body = await req.json().catch(() => ({}));
  const name = String(body?.name ?? '').trim().slice(0, 80);
  if (!name) return err('Name the key, e.g. “Data warehouse”', 400);
  const scopes = cleanScopes(body?.scopes);
  if (!Object.keys(scopes).length) return err('Pick at least one thing the key can read', 400);
  const rate = cleanRateLimit(body?.rateLimitPerMin);
  if (rate === null) return err(`The rate limit must be 1 to ${MAX_RATE_LIMIT} requests per minute`, 400);
  let expiresAt: string | null = null;
  if (body?.expiresInDays !== undefined && body?.expiresInDays !== null && body?.expiresInDays !== '') {
    const days = Math.round(Number(body.expiresInDays));
    if (!Number.isFinite(days) || days < 1 || days > 3650) return err('Expiry must be 1 to 3650 days', 400);
    expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
  }
  const { key, prefix, hash } = generateApiKey();
  try {
    const [row] = await queryRows(
      `INSERT INTO api_keys (workspace_id, name, prefix, key_hash, scopes, rate_limit_per_min, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8) RETURNING id::text, created_at`,
      [WORKSPACE, name, prefix, hash, JSON.stringify(scopes), rate, user.sub, expiresAt],
    );
    // The full key is returned this once and never stored.
    return ok({ id: row.id, key, prefix, name, scopes: Object.keys(scopes), rateLimitPerMin: rate, expiresAt }, 201);
  } catch (e) {
    if (isMissingSchema(e)) return err(INSIGHTS_MIGRATION_NEEDED, 503);
    console.error('POST /api/developers/keys error:', (e as Error)?.message || e);
    return err('Couldn’t create the key', 500);
  }
});

export const DELETE = tenantRoute(async function DELETE(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!(await canDo(user.sub, user.role, 'developers', 'd'))) return err('Your role can’t revoke API keys', 403);
  const id = req.nextUrl.searchParams.get('id') || String((await req.json().catch(() => ({})))?.id ?? '');
  if (!id) return err('Which key?', 400);
  try {
    const rows = await queryRows(
      `UPDATE api_keys SET revoked_at = NOW(), revoked_by = $3
        WHERE id::text = $1 AND workspace_id = $2 AND revoked_at IS NULL RETURNING name`,
      [id, WORKSPACE, user.sub],
    );
    if (!rows.length) return err('Key not found or already revoked', 404);
    return ok({ ok: true, name: rows[0].name });
  } catch (e) {
    if (isMissingSchema(e)) return err(INSIGHTS_MIGRATION_NEEDED, 503);
    console.error('DELETE /api/developers/keys error:', (e as Error)?.message || e);
    return err('Couldn’t revoke the key', 500);
  }
});
