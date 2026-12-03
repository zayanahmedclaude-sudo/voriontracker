import { NextRequest } from 'next/server';
import { clearPlatformRuntimeCache } from '@/lib/platform-runtime';
import { pq } from '@/lib/platform/db';
import { clientIp, pErr, pOk, platformAudit, requireStaff } from '@/lib/platform/auth';
import { PLANS } from '@/lib/platform/tenants';

export const dynamic = 'force-dynamic';

// Platform settings (prototype pPSet): General, Signup & trials, Maintenance mode.
// Every staff member can read them; only a Platform owner can change them.
//
// Self-serve signup (app/(auth)/signup) is controlled here; maintenance mode
// makes the tenant web app read-only (lib/api.ts) and shows its message.

const SELECT = `SELECT product_name, support_email, default_region, default_plan, signup_enabled, approve_new_workspaces,
  require_work_email, blocked_email_domains, trial_days, maintenance_mode, maintenance_message,
  staff_ip_allow::text[] AS staff_ip_allow, min_agent_version, to_jsonb(platform_settings)->>'stable_agent_version' AS stable_agent_version, updated_at,
  (SELECT full_name FROM platform_staff WHERE id = platform_settings.updated_by) AS updated_by_name
  FROM platform_settings WHERE id = 1`;

const LABELS: Record<string, string> = {
  product_name: 'Product name', support_email: 'Support email', default_region: 'Default region', default_plan: 'Default plan',
  approve_new_workspaces: 'Approve each new workspace by hand', require_work_email: 'Require a work email',
  blocked_email_domains: 'Blocked email domains', trial_days: 'Trial length', maintenance_mode: 'Maintenance mode',
  maintenance_message: 'Maintenance message', staff_ip_allow: 'Staff IP allow-list', min_agent_version: 'Minimum desktop app version', stable_agent_version: 'Stable desktop app version',
};

export async function GET(req: NextRequest) {
  const staff = await requireStaff(req);
  if (!('id' in staff)) return staff;
  const [settings] = await pq(SELECT);
  const signups = await pq(
    `SELECT id, company_name, owner_name, owner_email, seats_requested, region, status, email_verified_at, created_at
       FROM signup_requests WHERE status = 'pending' ORDER BY created_at`);
  return pOk({ settings, signups, plans: PLANS, canEdit: staff.roleKey === 'owner', yourIp: clientIp(req) });
}

type Patch = Record<string, unknown>;

function validate(body: any): { patch: Patch } | { error: string } {
  const patch: Patch = {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  if (has('product_name')) {
    const v = String(body.product_name || '').trim();
    if (!v || v.length > 60) return { error: 'Product name must be 1–60 characters' };
    patch.product_name = v;
  }
  if (has('support_email')) {
    const v = String(body.support_email || '').trim().toLowerCase();
    if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return { error: 'Enter a valid support email' };
    patch.support_email = v || null;
  }
  if (has('default_region')) {
    const v = String(body.default_region || '').trim();
    if (!v || v.length > 60) return { error: 'Enter a default region' };
    patch.default_region = v;
  }
  if (has('default_plan')) {
    const v = body.default_plan ? String(body.default_plan) : null;
    if (v && !(PLANS as readonly string[]).includes(v)) return { error: 'Pick a plan' };
    patch.default_plan = v;
  }
  if (has('signup_enabled')) {
    patch.signup_enabled = body.signup_enabled === true;
  }
  for (const k of ['approve_new_workspaces', 'require_work_email', 'maintenance_mode']) {
    if (has(k)) {
      if (typeof body[k] !== 'boolean') return { error: `${LABELS[k]} must be on or off` };
      patch[k] = body[k];
    }
  }
  if (has('blocked_email_domains')) {
    const raw = Array.isArray(body.blocked_email_domains) ? body.blocked_email_domains : String(body.blocked_email_domains || '').split(/[\s,;]+/);
    const list = [...new Set(raw.map((d: unknown) => String(d).trim().toLowerCase().replace(/^@/, '')).filter(Boolean))] as string[];
    const bad = list.find((d) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d));
    if (bad) return { error: `“${bad}” isn’t a domain` };
    if (list.length > 300) return { error: 'Too many blocked domains' };
    patch.blocked_email_domains = list;
  }
  if (has('trial_days')) {
    const v = Number(body.trial_days);
    if (!Number.isInteger(v) || v < 0 || v > 90) return { error: 'Trial length must be 0–90 days' };
    patch.trial_days = v;
  }
  if (has('maintenance_message')) {
    const v = String(body.maintenance_message || '').trim();
    if (!v || v.length > 300) return { error: 'The maintenance message must be 1–300 characters' };
    patch.maintenance_message = v;
  }
  if (has('staff_ip_allow')) {
    const raw = Array.isArray(body.staff_ip_allow) ? body.staff_ip_allow : String(body.staff_ip_allow || '').split(/[\s,;]+/);
    const list = [...new Set(raw.map((x: unknown) => String(x).trim()).filter(Boolean))] as string[];
    if (list.length > 50) return { error: 'Up to 50 IP ranges' };
    patch.staff_ip_allow = list;
  }
  if (has('min_agent_version')) {
    const v = String(body.min_agent_version || '').trim().replace(/^v/i, '');
    if (v && !/^\d+\.\d+\.\d+$/.test(v)) return { error: 'Use a version like 1.2.0' };
    patch.min_agent_version = v || null;
  }
  if (has('stable_agent_version')) {
    const v = String(body.stable_agent_version || '').trim().replace(/^v/i, '');
    if (v && !/^\d+\.\d+\.\d+$/.test(v)) return { error: 'Use a version like 2.1.0' };
    patch.stable_agent_version = v || null;
  }
  return { patch };
}

const show = (v: unknown) => (Array.isArray(v) ? (v.length ? v.join(', ') : 'none') : v === null || v === '' ? 'none' : typeof v === 'boolean' ? (v ? 'on' : 'off') : String(v));

export async function PATCH(req: NextRequest) {
  const staff = await requireStaff(req);
  if (!('id' in staff)) return staff;
  if (staff.roleKey !== 'owner') return pErr('Only a Platform owner can change platform settings', 403);
  let body: any;
  try { body = await req.json(); } catch { return pErr('Invalid request'); }
  const v = validate(body || {});
  if ('error' in v) return pErr(v.error);
  const keys = Object.keys(v.patch);
  if (!keys.length) return pOk({ ok: true });

  // The allow-list must parse as CIDR and must not lock out the person saving it.
  if (v.patch.staff_ip_allow && (v.patch.staff_ip_allow as string[]).length) {
    const ip = clientIp(req);
    try {
      const [r] = await pq<{ ok: boolean }>(`SELECT $1::inet <<= ANY($2::cidr[]) AS ok`, [ip || '0.0.0.0', v.patch.staff_ip_allow]);
      if (!ip || !r?.ok) return pErr(`Your own address${ip ? ` (${ip})` : ''} isn’t in that list, so saving it would lock you out. Add it first.`);
    } catch {
      return pErr('Use IP addresses or network ranges like 203.0.113.0/24');
    }
  }

  const [before] = await pq<any>(SELECT);
  const vals: unknown[] = [];
  const sets = keys.map((k) => {
    vals.push(v.patch[k]);
    return `${k} = $${vals.length}${k === 'staff_ip_allow' ? '::cidr[]' : ''}`;
  });
  vals.push(staff.id);
  try {
    await pq(`UPDATE platform_settings SET ${sets.join(', ')}, updated_at = now(), updated_by = $${vals.length} WHERE id = 1`, vals);
  } catch (e: any) {
    if (String(e?.code) === '42703') return pErr('Apply migrations/20261225_agent_update_rings.sql first', 503);
    throw e;
  }
  const [after] = await pq<any>(SELECT);
  clearPlatformRuntimeCache();
  for (const k of keys) {
    if (show(before?.[k]) === show(after?.[k])) continue;
    await platformAudit(req, {
      actor: staff,
      action: k === 'maintenance_message' ? 'Platform setting changed: Maintenance message'
        : `Platform setting changed: ${LABELS[k] || k} ${show(before?.[k])} to ${show(after?.[k])}`,
      targetType: 'platform_settings', details: { field: k },
    });
  }
  return pOk({ ok: true, settings: after });
}
