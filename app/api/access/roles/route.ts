import { NextRequest } from 'next/server';
import crypto from 'crypto';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows, wsId } from '@/lib/db';
import { invalidateAccessCache, isMissingSchema, loadStoredRoles } from '@/lib/access';
import { BUILT_IN_ROLES, DEFAULT_PERMISSIONS, ROLE_DESCRIPTIONS, ROLE_SCOPE, clampPermissions, effectivePermissions } from '@/lib/access-model';
import { isInactiveAccountStatus, normalizeRole, roleLabel, type Role } from '@/lib/roles';
import { MIGRATION_NEEDED } from '@/lib/settings';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Roles & access. Only Super Admins can read or change roles, so nobody can
// grant themselves more access. Super Admin itself is never editable.

async function superadmin(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (normalizeRole(user.role) !== 'superadmin') return err('Only Super Admins can manage roles', 403);
  return user;
}

const fail = (e: any, fallback: string) => {
  if (isMissingSchema(e)) return err(MIGRATION_NEEDED, 503);
  console.error(`[access/roles] ${fallback}:`, e?.message || e);
  return err(e?.message || fallback, 500);
};

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await superadmin(req);
  if ('status' in user) return user;
  try {
    const stored = await loadStoredRoles();
    let migrated = true;
    let people: Array<{ id: string; full_name: string; email: string; role: string; access_role: string | null; account_status: string | null }> = [];
    try {
      people = await queryRows(`SELECT id, full_name, email, role, access_role, account_status FROM public.profiles WHERE workspace_id = $1 ORDER BY full_name`, [wsId()]);
    } catch (e) {
      if (!isMissingSchema(e)) throw e;
      migrated = false;
      people = await queryRows(`SELECT id, full_name, email, role, NULL::text AS access_role, account_status FROM public.profiles WHERE workspace_id = $1 ORDER BY full_name`, [wsId()]);
    }
    const active = people.filter((p) => !isInactiveAccountStatus(p.account_status));
    const customKeys = new Set([...stored.values()].filter((r) => r.is_custom).map((r) => r.key));
    const membersOf = (key: string, base: Role, custom: boolean) => active
      .filter((p) => normalizeRole(p.role) === base && (custom ? p.access_role === key : !p.access_role || !customKeys.has(p.access_role)))
      .map((p) => ({ id: p.id, name: p.full_name, email: p.email }));

    const builtIn = BUILT_IN_ROLES.map((role) => {
      const row = stored.get(role);
      return {
        key: role, name: roleLabel(role), description: ROLE_DESCRIPTIONS[role], baseRole: role, isCustom: false,
        locked: role === 'superadmin', edited: !!row, scope: ROLE_SCOPE[role],
        permissions: effectivePermissions(role, row ? row.permissions : null),
        defaults: DEFAULT_PERMISSIONS[role],
        require2fa: !!row?.require_2fa, blurScreenshots: !!row?.blur_screenshots,
        people: membersOf(role, role, false),
      };
    });
    const custom = [...stored.values()].filter((r) => r.is_custom).sort((a, b) => a.name.localeCompare(b.name)).map((r) => ({
      key: r.key, name: r.name, description: r.description || 'Custom role', baseRole: r.base_role, isCustom: true,
      locked: false, edited: true, scope: ROLE_SCOPE[r.base_role],
      permissions: effectivePermissions(r.base_role, r.permissions),
      defaults: DEFAULT_PERMISSIONS[r.base_role],
      require2fa: r.require_2fa, blurScreenshots: r.blur_screenshots,
      people: membersOf(r.key, r.base_role, true),
    }));
    // Who could be moved into a custom role: active people on its base role.
    const candidates = active.map((p) => ({ id: p.id, name: p.full_name, email: p.email, role: normalizeRole(p.role), accessRole: p.access_role }));
    return ok({ migrated, roles: [...builtIn, ...custom], people: candidates });
  } catch (e) { return fail(e, 'Couldn’t load roles'); }
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  const user = await superadmin(req);
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  const name = String(body?.name || '').trim().slice(0, 60);
  if (!name) return err('Name the role', 400);
  try {
    const stored = await loadStoredRoles();
    const from = String(body?.from || '');
    const source = from && from !== '__blank' ? (stored.get(from) || (BUILT_IN_ROLES.includes(from as Role) ? null : undefined)) : null;
    if (source === undefined) return err('Unknown role to copy', 400);
    const baseRole: Role = source ? source.base_role : BUILT_IN_ROLES.includes(from as Role) ? (from as Role) : normalizeRole(body?.baseRole);
    if (baseRole === 'superadmin') return err('Custom roles can’t be based on Super Admin', 400);
    const permissions = from === '__blank'
      ? clampPermissions({}, baseRole)
      : effectivePermissions(baseRole, source ? source.permissions : null);
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30) || 'role';
    const key = `custom_${slug}_${crypto.randomBytes(2).toString('hex')}`;
    await queryRows(
      `INSERT INTO public.access_roles (key, name, description, base_role, is_custom, permissions, require_2fa, blur_screenshots, updated_by, workspace_id)
       VALUES ($1, $2, $3, $4, true, $5::jsonb, $6, $7, $8, $9)`,
      [key, name, String(body?.description || '').trim().slice(0, 200) || null, baseRole, JSON.stringify(permissions), !!source?.require_2fa, !!source?.blur_screenshots, user.sub, wsId()],
    );
    invalidateAccessCache();
    return ok({ key }, 201);
  } catch (e) { return fail(e, 'Couldn’t create the role'); }
});

export const PUT = tenantRoute(async function PUT(req: NextRequest) {
  const user = await superadmin(req);
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  const key = String(body?.key || '');
  if (key === 'superadmin') return err('Super Admin always has full access', 400);
  try {
    const stored = await loadStoredRoles();
    const existing = stored.get(key);
    const isBuiltIn = BUILT_IN_ROLES.includes(key as Role);
    if (!existing && !isBuiltIn) return err('Role not found', 404);
    const baseRole: Role = existing ? existing.base_role : (key as Role);
    const permissions = body?.permissions !== undefined
      ? clampPermissions(body.permissions, baseRole)
      : effectivePermissions(baseRole, existing ? existing.permissions : null);
    const name = existing?.is_custom && body?.name ? String(body.name).trim().slice(0, 60) : existing?.name || roleLabel(baseRole);
    const description = existing?.is_custom && body?.description !== undefined ? String(body.description).trim().slice(0, 200) || null : existing?.description ?? null;
    const require2fa = body?.require2fa !== undefined ? !!body.require2fa : !!existing?.require_2fa;
    const blur = body?.blurScreenshots !== undefined ? !!body.blurScreenshots : !!existing?.blur_screenshots;
    await queryRows(
      `INSERT INTO public.access_roles (key, name, description, base_role, is_custom, permissions, require_2fa, blur_screenshots, updated_by, workspace_id)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
       ON CONFLICT (workspace_id, key) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, permissions = EXCLUDED.permissions,
         require_2fa = EXCLUDED.require_2fa, blur_screenshots = EXCLUDED.blur_screenshots, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [key, name, description, baseRole, !!existing?.is_custom, JSON.stringify(permissions), require2fa, blur, user.sub, wsId()],
    );
    invalidateAccessCache();
    return ok({ key, permissions });
  } catch (e) { return fail(e, 'Couldn’t save the role'); }
});

// Move one person into a custom role (roleKey) or back to their built-in role (null).
export const PATCH = tenantRoute(async function PATCH(req: NextRequest) {
  const user = await superadmin(req);
  if ('status' in user) return user;
  const body = await req.json().catch(() => ({}));
  const userId = String(body?.userId || '');
  const roleKey = body?.roleKey ? String(body.roleKey) : null;
  try {
    const rows = await queryRows(`SELECT id, role FROM public.profiles WHERE id = $1 AND workspace_id = $2`, [userId, wsId()]);
    if (!rows[0]) return err('Person not found', 404);
    if (roleKey) {
      const role = (await loadStoredRoles()).get(roleKey);
      if (!role?.is_custom) return err('Pick a custom role', 400);
      if (role.base_role !== normalizeRole(rows[0].role)) {
        return err(`${role.name} is based on ${roleLabel(role.base_role)}. Change this person’s role to ${roleLabel(role.base_role)} in People first.`, 400);
      }
    }
    await queryRows(`UPDATE public.profiles SET access_role = $2 WHERE id = $1 AND workspace_id = $3`, [userId, roleKey, wsId()]);
    invalidateAccessCache(userId);
    return ok({ userId, roleKey });
  } catch (e) { return fail(e, 'Couldn’t change the person’s role'); }
});

export const DELETE = tenantRoute(async function DELETE(req: NextRequest) {
  const user = await superadmin(req);
  if ('status' in user) return user;
  const key = String(req.nextUrl.searchParams.get('key') || '');
  try {
    if (BUILT_IN_ROLES.includes(key as Role)) {
      // "Reset to defaults" for a built-in role.
      await queryRows(`DELETE FROM public.access_roles WHERE key = $1 AND is_custom = false AND workspace_id = $2`, [key, wsId()]);
    } else {
      const rows = await queryRows(`DELETE FROM public.access_roles WHERE key = $1 AND is_custom = true AND workspace_id = $2 RETURNING key`, [key, wsId()]);
      if (!rows[0]) return err('Role not found', 404);
    }
    invalidateAccessCache();
    return ok({ key });
  } catch (e) { return fail(e, 'Couldn’t delete the role'); }
});
