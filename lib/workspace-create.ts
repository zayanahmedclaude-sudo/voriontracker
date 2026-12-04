// Creating a company (workspace). Phase 7.5.
//
// Used by self sign-up (app/api/signup), by approving a pending sign-up and by
// "Create tenant" in the platform console. Runs as the login role on the
// platform pool: the new workspace doesn't exist yet, so there is nothing to
// bind row-level security to. Everything that is one company's data is written
// with that company's workspace_id.
//
// SERVER ONLY.

import crypto from 'crypto';
import { pq, ptx } from '@/lib/platform/db';
import { rotateEnrollmentCode } from '@/lib/enrollment-codes';
import { runWithWorkspace } from '@/lib/tenant-context';
import { isValidZone } from '@/lib/shift-resolve';

export const FREE_EMAIL_DOMAINS = [
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com',
  'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.net', 'mail.com', 'yandex.com', 'zoho.com',
];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class SignupError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export type NewWorkspaceInput = {
  company: string;
  ownerName: string;
  ownerEmail: string;
  /** bcrypt hash; null = the owner gets an invitation email to set a password. */
  ownerPasswordHash: string | null;
  region?: string | null;
  plan?: string | null;
  /** 'trial' (ends after trialDays) or 'active'. */
  status?: 'trial' | 'active';
  trialDays?: number | null;
  seatLimit?: number | null;
  timezone?: string;
  shiftStart?: string;
  shiftEnd?: string;
  workDays?: number[];
  screenshotIntervalSec?: number | null; // null = screenshots off
  blurScreenshots?: boolean;
  aiEnabled?: boolean;
  /** Who did it, for the platform audit: 'Self-serve signup', a staff name… */
  createdBy: string;
};

export type PlatformSignupSettings = {
  signup_enabled: boolean;
  approve_new_workspaces: boolean;
  require_work_email: boolean;
  blocked_email_domains: string[] | null;
  trial_days: number | null;
  default_plan: string | null;
  default_region: string | null;
};

export async function loadSignupSettings(): Promise<PlatformSignupSettings> {
  const [row] = await pq<PlatformSignupSettings>(
    `SELECT signup_enabled, approve_new_workspaces, require_work_email, blocked_email_domains, trial_days, default_plan, default_region
       FROM platform_settings LIMIT 1`,
  ).catch(() => [] as PlatformSignupSettings[]);
  return row || { signup_enabled: false, approve_new_workspaces: true, require_work_email: true, blocked_email_domains: [], trial_days: 14, default_plan: null, default_region: null };
}

export function normalizeEmail(v: unknown) { return String(v || '').trim().toLowerCase(); }

/** Checks shared by sign-up and approval. Throws SignupError. */
export async function checkOwnerEmail(email: string, settings: PlatformSignupSettings) {
  if (!EMAIL_RE.test(email) || email.length > 254) throw new SignupError('Enter a valid work email');
  const domain = email.split('@')[1];
  const blocked = (settings.blocked_email_domains || []).map((d) => String(d).toLowerCase().replace(/^@/, ''));
  if (blocked.includes(domain)) throw new SignupError('Sign-ups from this email domain aren’t allowed');
  if (settings.require_work_email && FREE_EMAIL_DOMAINS.includes(domain)) throw new SignupError('Use your work email, not a personal one');
  // One email = one workspace (D2): the email must be unused everywhere.
  // tenant-sql: global (email is unique across every workspace)
  const [taken] = await pq(`SELECT 1 FROM public.profiles WHERE lower(email) = $1 LIMIT 1`, [email]);
  if (taken) throw new SignupError('That email already has a HourKeepr account. Sign in instead.', 409);
}

export function cleanWorkspaceInput(raw: any): Omit<NewWorkspaceInput, 'ownerPasswordHash' | 'createdBy'> {
  const company = String(raw?.company || '').trim().replace(/\s+/g, ' ');
  const ownerName = String(raw?.ownerName || '').trim().replace(/\s+/g, ' ');
  if (!company || company.length > 120) throw new SignupError('Enter your company name (up to 120 characters)');
  if (!ownerName || ownerName.length > 120) throw new SignupError('Enter your name');
  const timezone = raw?.timezone ? String(raw.timezone) : 'Asia/Karachi';
  if (!isValidZone(timezone)) throw new SignupError('Pick a valid time zone');
  const shiftStart = raw?.shiftStart ? String(raw.shiftStart) : '09:00';
  const shiftEnd = raw?.shiftEnd ? String(raw.shiftEnd) : '18:00';
  if (!HHMM.test(shiftStart) || !HHMM.test(shiftEnd) || shiftStart === shiftEnd) throw new SignupError('Pick a shift start and end');
  const days = Array.isArray(raw?.workDays) ? [...new Set(raw.workDays.map(Number))].filter((d: any) => Number.isInteger(d) && d >= 0 && d <= 6).sort() as number[] : [1, 2, 3, 4, 5];
  if (!days.length) throw new SignupError('Pick at least one working day');
  const interval = raw?.screenshotIntervalSec === null || raw?.screenshotIntervalSec === 'off' ? null : Number(raw?.screenshotIntervalSec ?? 600);
  if (interval !== null && (!Number.isInteger(interval) || interval < 5 || interval > 3600)) throw new SignupError('Pick a screenshot interval');
  const seats = raw?.seatLimit === undefined || raw?.seatLimit === null || raw?.seatLimit === '' ? null : Number(raw.seatLimit);
  if (seats !== null && (!Number.isInteger(seats) || seats < 1 || seats > 100000)) throw new SignupError('Seats must be a whole number');
  return {
    company, ownerName, ownerEmail: normalizeEmail(raw?.ownerEmail),
    region: raw?.region ? String(raw.region).slice(0, 60) : null,
    plan: raw?.plan ? String(raw.plan).slice(0, 40) : null,
    seatLimit: seats,
    timezone, shiftStart, shiftEnd, workDays: days,
    screenshotIntervalSec: interval,
    blurScreenshots: raw?.blurScreenshots !== false,
    aiEnabled: raw?.aiEnabled !== false,
  };
}

function slugify(name: string) {
  return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'company';
}

/**
 * Creates the workspace, its owner, entitlements, settings and an agent
 * enrollment code. Returns the plain enrollment code once (for the installer).
 */
export async function createWorkspace(input: NewWorkspaceInput) {
  const id = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const status = input.status || 'trial';
  const trialDays = Math.max(1, Math.min(365, Number(input.trialDays || 14)));
  const base = slugify(input.company);

  await ptx(async (c) => {
    // tenant-sql: global (a new company: nothing to scope to yet)
    const [taken] = (await c.query(`SELECT 1 FROM public.profiles WHERE lower(email) = $1 LIMIT 1`, [input.ownerEmail])).rows;
    if (taken) throw new SignupError('That email already has a HourKeepr account. Sign in instead.', 409);
    let slug = base;
    for (let n = 2; (await c.query(`SELECT 1 FROM workspaces WHERE slug = $1`, [slug])).rowCount; n++) slug = `${base}-${n}`;
    await c.query(
      `INSERT INTO workspaces (id, name, slug, status, plan, seat_limit, region, trial_ends_at)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'default'), CASE WHEN $4 = 'trial' THEN now() + make_interval(days => $8) END)`,
      [id, input.company, slug, status, input.plan || null, input.seatLimit ?? null, input.region || null, trialDays],
    );
    await c.query(
      `INSERT INTO public.profiles (id, full_name, email, role, password_hash, account_status, workspace_id)
       VALUES ($1, $2, $3, 'superadmin', $4, 'active', $5)`,
      [ownerId, input.ownerName, input.ownerEmail, input.ownerPasswordHash, id],
    );
    await c.query(`UPDATE workspaces SET owner_id = $2 WHERE id = $1`, [id, ownerId]);
    await c.query(
      `INSERT INTO workspace_entitlements (workspace_id, ai_enabled, screenshots_enabled) VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id) DO NOTHING`,
      [id, input.aiEnabled !== false, input.screenshotIntervalSec !== null],
    );
    // Company settings. Before 20261223 workspace_settings allows one row (id = 1),
    // so a new company keeps the defaults until that migration; the savepoint
    // keeps the rest of the sign-up.
    await c.query('SAVEPOINT settings');
    try {
      await c.query(
        `INSERT INTO public.workspace_settings (id, workspace_id, company_name, timezone, shift_start, shift_end, work_days,
                                               screenshot_interval_sec, blur_screenshots, updated_by)
         VALUES (NULL, $1, $2, $3, $4, $5, $6::int[], $7, $8, $9)`,
        [id, input.company, input.timezone || 'Asia/Karachi', input.shiftStart || '09:00', input.shiftEnd || '18:00',
          input.workDays || [1, 2, 3, 4, 5], input.screenshotIntervalSec ?? 600, input.blurScreenshots !== false, ownerId],
      );
      await c.query('RELEASE SAVEPOINT settings');
    } catch (e: any) {
      await c.query('ROLLBACK TO SAVEPOINT settings');
      console.warn('[workspace-create] company settings kept at defaults until migration 20261223:', e?.message || e);
    }
  });

  let enrollmentCode: string | null = null;
  try {
    enrollmentCode = (await rotateEnrollmentCode(id, ownerId)).code;
  } catch (e: any) {
    console.warn('[workspace-create] no enrollment code:', e?.message || e);
  }
  await pq(
    `INSERT INTO platform_audit (actor_label, action, workspace_id, workspace_name, target_type, target_id, details)
     VALUES ($1, $2, $3, $4, 'workspace', $3, $5)`,
    [input.createdBy, `Workspace created: ${input.company}`, id, input.company, JSON.stringify({ owner: input.ownerEmail, status })],
  ).catch(() => undefined);
  return { workspaceId: id, ownerId, enrollmentCode };
}

/** Invites (by email) into a workspace that was just created. Best effort; returns what happened per address. */
export async function inviteIntoWorkspace(workspaceId: string, emails: string[], role: string) {
  const { inviteUserAccount } = await import('@/lib/user');
  const out: Array<{ email: string; ok: boolean; error?: string }> = [];
  for (const email of emails.slice(0, 50)) {
    try {
      await runWithWorkspace(workspaceId, () => inviteUserAccount({ name: email.split('@')[0], email, role: role as any, departmentId: null }));
      out.push({ email, ok: true });
    } catch (e: any) {
      out.push({ email, ok: false, error: e?.message || 'Couldn’t invite' });
    }
  }
  return out;
}

/** Owner without a password (created by platform staff): email them a link to set one. */
export async function sendOwnerInvite(workspaceId: string, email: string) {
  const { resendInvite } = await import('@/lib/user');
  return runWithWorkspace(workspaceId, () => resendInvite(email));
}
