import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { queryRows } from '@/lib/db';
import { loadStoredRoles } from '@/lib/access';
import { getSettings, updateSettings } from '@/lib/settings';
import { canManageSecurity, normalizeRole } from '@/lib/roles';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// "Get started" checklist. Each step ticks itself off from real data where
// it can; "Mark done" is stored in workspace_settings.onboarding.

const count = async (q: string) => {
  try { return Number((await queryRows(q))[0]?.n || 0); } catch { return 0; }
};

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!canManageSecurity(normalizeRole(user.role))) return err('Only Super Admins and Admins can see setup', 403);
  try {
    const settings = await getSettings(true);
    const manual = settings.onboarding;
    const [people, devices, rules, policyOn, roles, mfa] = await Promise.all([
      count(`SELECT count(*)::int AS n FROM public.profiles WHERE COALESCE(account_status, 'active') = 'active'`),
      count(`SELECT count(*)::int AS n FROM public.devices WHERE status = 'active'`),
      count(`SELECT (SELECT count(*) FROM public.blocked_applications) + (SELECT count(*) FROM public.blocked_websites) AS n`),
      count(`SELECT count(*)::int AS n FROM public.policy_settings WHERE block_apps OR block_websites`),
      loadStoredRoles().then((m) => m.size).catch(() => 0),
      count(`SELECT count(*)::int AS n FROM public.profiles WHERE totp_enabled`),
    ]);
    const integ = settings.integrations;
    const steps = [
      { key: 'invite', label: 'Invite your team', detail: 'Add the people you’ll track. They get an email with install steps.', href: '/people', auto: people > 1 },
      { key: 'agent', label: 'Install the agent on the first computer', detail: 'Takes about 2 minutes. Download it from Deploy agent and approve the device.', href: '/deploy', auto: devices > 0 },
      { key: 'policies', label: 'Choose what to block', detail: 'Add the apps and websites you don’t want used during shifts.', href: '/policies', auto: rules > 0 || policyOn > 0 },
      { key: 'roles', label: 'Review who can see what', detail: 'Check the built-in roles before inviting managers and QA.', href: '/roles', auto: roles > 0 },
      { key: 'working-hours', label: 'Set your working hours', detail: 'Company time zone, shifts, work week and who works when.', href: '/settings?flow=working-hours', auto: !!settings.workingHoursSetAt },
      { key: 'settings', label: 'Set your tracking', detail: 'Company name, screenshot interval and idle time.', href: '/settings', auto: !!settings.companyName },
      { key: 'integ', label: 'Connect Slack or Microsoft Teams', detail: 'Get alerts and access requests where your team already talks.', href: '/settings?tab=Integrations', auto: !!(integ.slack || integ.teams) },
      { key: 'security', label: 'Turn on two-step sign-in', detail: 'Protect admin accounts with a code from an authenticator app.', href: '/account', auto: mfa > 0 || settings.require2fa || settings.requireSso },
    ].map((s) => ({ ...s, done: s.auto || !!manual[s.key], manual: !s.auto && !!manual[s.key] }));
    return ok({ steps, migrated: settings.migrated, companyName: settings.companyName });
  } catch (e: any) {
    console.error('GET /api/onboarding error:', e?.message || e);
    return err('Couldn’t load setup steps', 500);
  }
});

// PUT { key, done } → mark a step done / not done by hand.
export const PUT = tenantRoute(async function PUT(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!canManageSecurity(normalizeRole(user.role))) return err('Only Super Admins and Admins can change setup', 403);
  const body = await req.json().catch(() => ({}));
  const key = String(body?.key || '');
  if (!/^[a-z_]{1,32}$/.test(key)) return err('Unknown step', 400);
  try {
    const settings = await getSettings(true);
    if (!settings.migrated) return err('Run migrations/20261203_roles_settings_security.sql on the database first.', 503);
    await updateSettings({ onboarding: { ...settings.onboarding, [key]: !!body?.done } }, user.sub);
    return ok({ key, done: !!body?.done });
  } catch (e: any) {
    return err(e?.message || 'Couldn’t save', 500);
  }
});
