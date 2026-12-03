// Shared by password sign-in, the two-step code step and SSO: decides
// whether a second step is needed and builds the session response.

import { queryRows } from './db';
import { signToken, signStepToken } from './auth';
import { bindWorkspace, currentWorkspaceId } from './tenant-context';
import { getAccess, isMissingSchema } from './access';
import { getSettings } from './settings';
import { normalizeRole } from './roles';

export type LoginProfile = {
  id: string; email: string; full_name: string; role: string;
  department_id: string | null; employee_code: string | null;
  /** The person's company; becomes the token's `ws`. */
  workspace_id?: string | null;
};

export function sessionBody(profile: LoginProfile) {
  const role = normalizeRole(profile.role);
  const token = signToken({
    sub: profile.id, role, name: profile.full_name, teamId: profile.department_id,
    ws: profile.workspace_id || undefined,
  });
  return {
    token,
    user: {
      id: profile.id,
      email: profile.email,
      full_name: profile.full_name,
      role,
      department_id: profile.department_id,
      employee_code: profile.employee_code,
      name: profile.full_name,
    },
  };
}

export type MfaState = { enabled: boolean; required: boolean; migrated: boolean };

export async function getMfaState(userId: string, roleValue: unknown): Promise<MfaState> {
  const role = normalizeRole(roleValue);
  let enabled = false;
  let migrated = true;
  try {
    const rows = await queryRows(`SELECT totp_enabled FROM public.profiles WHERE id = $1 AND workspace_id = $2`, [userId, currentWorkspaceId()]);
    enabled = !!rows[0]?.totp_enabled;
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
    migrated = false;
  }
  if (!migrated) return { enabled: false, required: false, migrated };
  const [settings, access] = await Promise.all([getSettings(), getAccess(userId, role)]);
  // Workspace switch covers every web role; employees only use the desktop app.
  const required = (settings.require2fa && role !== 'employee') || access.require2fa;
  return { enabled, required, migrated };
}

/**
 * Web sign-in only. Returns either a finished session or the next step.
 * The desktop agent skips this: it signs in on an enrolled device instead.
 */
export async function completeWebLogin(profile: LoginProfile) {
  const mfa = await getMfaState(profile.id, profile.role);
  if (mfa.enabled || mfa.required) {
    const mfaToken = signStepToken({ sub: profile.id }, 'mfa');
    return { mfa: mfa.enabled ? 'verify' : 'setup', mfaToken, email: profile.email } as const;
  }
  return sessionBody(profile);
}

/**
 * Sign-in lookup. Global on purpose: the person (by id from a step token, or by
 * email, unique across workspaces per D2) tells us which company this sign-in
 * belongs to; the request is then bound to that workspace.
 */
export async function loadLoginProfile(where: { id?: string; email?: string }): Promise<(LoginProfile & { account_status: string | null }) | null> {
  const rows = where.id
    // tenant-sql: global (sign-in: the person decides the workspace)
    ? await queryRows(`SELECT id, email, full_name, role, department_id, employee_code, account_status, workspace_id FROM public.profiles WHERE id = $1 LIMIT 1`, [where.id])
    // tenant-sql: global (sign-in by email, unique across workspaces, D2)
    : await queryRows(`SELECT id, email, full_name, role, department_id, employee_code, account_status, workspace_id FROM public.profiles WHERE LOWER(email) = $1 LIMIT 1`, [String(where.email || '').toLowerCase()]);
  const row = rows[0] || null;
  if (row?.workspace_id) bindWorkspace(String(row.workspace_id));
  return row;
}
