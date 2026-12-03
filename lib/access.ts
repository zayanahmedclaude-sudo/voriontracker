// Server side of roles & access: loads stored role permissions and a
// person's custom role, with a short in-process cache. Works before the
// Phase 2 migration is applied (everything falls back to the defaults).

import { queryRows } from './db';
import { currentWorkspaceId } from './tenant-context';
import { normalizeRole, type Role } from './roles';
import {
  DEFAULT_PERMISSIONS,
  effectivePermissions,
  matrixAllows,
  permissionForRequest,
  strictPermissionForRequest,
  type ModuleKey,
  type Op,
  type PermissionMap,
} from './access-model';

export type StoredRole = {
  key: string;
  name: string;
  description: string | null;
  base_role: Role;
  is_custom: boolean;
  permissions: PermissionMap;
  require_2fa: boolean;
  blur_screenshots: boolean;
  updated_at: string | null;
};

export type Access = {
  role: Role;              // built-in role (profiles.role)
  roleKey: string;         // custom role key, or the built-in role
  roleName: string | null; // custom role name
  permissions: PermissionMap;
  require2fa: boolean;
  blurScreenshots: boolean;
};

const TTL_MS = 30_000;
// Both caches are per workspace (keyed by currentWorkspaceId()).
const rolesCache = new Map<string, { at: number; rows: Map<string, StoredRole> }>();
const userRoleCache = new Map<string, Map<string, { at: number; key: string | null }>>();

function userRolesFor(ws: string) {
  let m = userRoleCache.get(ws);
  if (!m) { m = new Map(); userRoleCache.set(ws, m); }
  return m;
}

export function isMissingSchema(e: unknown) {
  const code = (e as { code?: string })?.code;
  return code === '42P01' || code === '42703'; // undefined_table / undefined_column
}

/** Invalidate the current workspace's cached roles (and one user's role key, or all of them). */
export function invalidateAccessCache(userId?: string) {
  const ws = currentWorkspaceId();
  rolesCache.delete(ws);
  if (userId) userRoleCache.get(ws)?.delete(userId); else userRoleCache.delete(ws);
}

export async function loadStoredRoles(): Promise<Map<string, StoredRole>> {
  const ws = currentWorkspaceId();
  const cached = rolesCache.get(ws);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.rows;
  let rows: StoredRole[] = [];
  try {
    rows = await queryRows(
      `SELECT key, name, description, base_role, is_custom, permissions, require_2fa, blur_screenshots, updated_at
         FROM public.access_roles WHERE workspace_id = $1`,
      [ws],
    );
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
  }
  const map = new Map(rows.map((r) => [r.key, { ...r, base_role: normalizeRole(r.base_role) }]));
  rolesCache.set(ws, { at: Date.now(), rows: map });
  return map;
}

async function loadUserRoleKey(userId: string): Promise<string | null> {
  const ws = currentWorkspaceId();
  const users = userRolesFor(ws);
  const hit = users.get(userId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.key;
  let key: string | null = null;
  try {
    const rows = await queryRows(`SELECT access_role FROM public.profiles WHERE id = $1 AND workspace_id = $2`, [userId, ws]);
    key = rows[0]?.access_role || null;
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
  }
  users.set(userId, { at: Date.now(), key });
  return key;
}

export async function getAccess(userId: string, roleValue: unknown): Promise<Access> {
  const role = normalizeRole(roleValue);
  const [roles, customKey] = await Promise.all([loadStoredRoles(), loadUserRoleKey(userId)]);
  // A custom role only applies while it is based on the person's built-in role.
  const custom = customKey ? roles.get(customKey) : undefined;
  const row = custom && custom.base_role === role ? custom : roles.get(role);
  const permissions = row?.is_custom
    ? effectivePermissions(role, row.permissions)
    : effectivePermissions(role, row ? row.permissions : null);
  return {
    role,
    roleKey: row?.is_custom ? row.key : role,
    roleName: row?.is_custom ? row.name : null,
    permissions,
    require2fa: !!row?.require_2fa,
    blurScreenshots: !!row?.blur_screenshots,
  };
}

/** null = allowed; otherwise the module/op that was refused. */
export async function checkRequestPermission(userId: string, roleValue: unknown, pathname: string, method: string, search = ''): Promise<[ModuleKey, Op] | null> {
  const strict = strictPermissionForRequest(pathname, method, search);
  if (strict) {
    const role = normalizeRole(roleValue);
    if (role === 'superadmin') return null;
    const access = await getAccess(userId, role);
    return (access.permissions[strict[0]] || '').includes(strict[1]) ? null : strict;
  }
  const need = permissionForRequest(pathname, method);
  if (!need) return null;
  const role = normalizeRole(roleValue);
  const base = DEFAULT_PERMISSIONS[role]?.[need[0]] || '';
  if (!base.includes(need[1])) return null; // the route's own checks decide
  const access = await getAccess(userId, role);
  return matrixAllows(role, access.permissions, need[0], need[1]) ? null : need;
}
