import { NextRequest } from 'next/server';
import { ok, err } from '@/lib/api';
import { hashPassword } from '@/lib/password';
import { pq } from '@/lib/platform/db';
import { tenantRoute } from '@/lib/tenant-context';
import { loadLoginProfile, sessionBody } from '@/lib/login';
import {
  SignupError, checkOwnerEmail, cleanWorkspaceInput, createWorkspace, inviteIntoWorkspace, loadSignupSettings,
} from '@/lib/workspace-create';

export const dynamic = 'force-dynamic';

// Self-serve sign-up (Phase 7.5, prototype "Create a workspace" wizard).
// Public. POST { company, ownerName, ownerEmail, password, region, timezone,
//   shiftStart, shiftEnd, workDays, screenshotIntervalSec, blurScreenshots,
//   aiEnabled, invites[], inviteRole }
// Platform settings decide what happens:
//   signup_enabled off          -> 403
//   approve_new_workspaces on   -> stored as a pending signup for platform staff
//   otherwise                   -> the company is created and the owner signed in
// GET returns whether sign-up is open (for the page).

const hits = new Map<string, number[]>();
function rateLimited(ip: string) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60 * 60_000);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > 5; // 5 sign-ups per IP per hour
}
const clientIp = (req: NextRequest) => (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || req.headers.get('x-real-ip') || 'unknown';

export const GET = tenantRoute(async function GET() {
  const s = await loadSignupSettings();
  return ok({ open: !!s.signup_enabled, approval: !!s.approve_new_workspaces, trialDays: s.trial_days ?? 14, workEmailOnly: !!s.require_work_email });
});

export const POST = tenantRoute(async function POST(req: NextRequest) {
  if (rateLimited(clientIp(req))) return err('Too many sign-ups from this network. Try again in an hour.', 429);
  let body: any;
  try { body = await req.json(); } catch { return err('Invalid request', 400); }
  try {
    const settings = await loadSignupSettings();
    if (!settings.signup_enabled) return err('Sign-up is closed right now. Contact HourKeepr to get a workspace.', 403);
    const input = cleanWorkspaceInput(body);
    const password = String(body?.password || '');
    if (password.length < 8 || password.length > 200) throw new SignupError('Choose a password with at least 8 characters');
    await checkOwnerEmail(input.ownerEmail, settings);
    const invites = (Array.isArray(body?.invites) ? body.invites : String(body?.invites || '').split(/[\s,;]+/))
      .map((x: unknown) => String(x).trim().toLowerCase()).filter((x: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x) && x !== input.ownerEmail).slice(0, 50);
    const inviteRole = ['employee', 'admin', 'hr', 'qa'].includes(String(body?.inviteRole)) ? String(body.inviteRole) : 'employee';
    const passwordHash = await hashPassword(password);

    if (settings.approve_new_workspaces) {
      // tenant-sql: global (platform table; the company doesn't exist yet)
      const [pending] = await pq(`SELECT 1 FROM signup_requests WHERE lower(owner_email) = $1 AND status = 'pending'`, [input.ownerEmail]);
      if (pending) return ok({ status: 'pending', message: 'We already have your request. You’ll get an email when it’s approved.' });
      await pq(
        `INSERT INTO signup_requests (company_name, owner_name, owner_email, seats_requested, region, status, details)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6)`,
        [input.company, input.ownerName, input.ownerEmail, input.seatLimit, input.region,
          JSON.stringify({ ...input, passwordHash, invites, inviteRole })],
      );
      return ok({ status: 'pending', message: 'Thanks! HourKeepr reviews new workspaces by hand. You’ll get an email when yours is ready.' }, 201);
    }

    const created = await createWorkspace({
      ...input, ownerPasswordHash: passwordHash, plan: input.plan || settings.default_plan, region: input.region || settings.default_region,
      status: 'trial', trialDays: settings.trial_days ?? 14, createdBy: `Self-serve signup (${input.ownerEmail})`,
    });
    const invited = invites.length ? await inviteIntoWorkspace(created.workspaceId, invites, inviteRole) : [];
    const profile = await loadLoginProfile({ id: created.ownerId });
    if (!profile) throw new Error('Owner account not found after sign-up');
    return ok({
      status: 'created',
      workspaceId: created.workspaceId,
      enrollmentCode: created.enrollmentCode,
      invited: invited.filter((i) => i.ok).length,
      inviteErrors: invited.filter((i) => !i.ok),
      session: sessionBody(profile),
    }, 201);
  } catch (e: any) {
    if (e instanceof SignupError) return err(e.message, e.status);
    console.error('[signup] failed:', e?.message || e);
    return err('Couldn’t create the workspace. Try again.', 500);
  }
});
