import { NextRequest } from 'next/server';
import { err, ok, requireAuth } from '@/lib/api';
import { isMissingSchema } from '@/lib/access';
import { canManageSecurity, normalizeRole } from '@/lib/roles';
import { MIGRATION_NEEDED, getSettings, publicSettings, updateSettings, validateSettingsPatch } from '@/lib/settings';
import { discover, normalizeIssuer, callbackUrl } from '@/lib/sso';
import { sendTest, validateWebhookUrl, type IntegrationKind } from '@/lib/integrations';
import { tenantRoute } from '@/lib/tenant-context';

export const dynamic = 'force-dynamic';

// Workspace settings. Super Admins and Admins can read and change General,
// Tracking and Integrations; only Super Admins can change Security
// (SSO, two-step sign-in, session timeout).

const SECURITY_KEYS = ['requireSso', 'require2fa', 'sessionTimeoutMin', 'sso', 'webLogin'];

async function manager(req: NextRequest) {
  const user = await requireAuth(req);
  if ('status' in user) return user;
  if (!canManageSecurity(normalizeRole(user.role))) return err('Only Super Admins and Admins can change workspace settings', 403);
  return user;
}

const fail = (e: any, fallback: string) => {
  if (isMissingSchema(e)) return err(MIGRATION_NEEDED, 503);
  console.error(`[settings] ${fallback}:`, e?.message || e);
  return err(e?.message || fallback, 400);
};

export const GET = tenantRoute(async function GET(req: NextRequest) {
  const user = await manager(req);
  if ('status' in user) return user;
  try {
    const s = await getSettings(true);
    return ok({ ...publicSettings(s), ssoCallbackUrl: callbackUrl(req), canEditSecurity: normalizeRole(user.role) === 'superadmin' });
  } catch (e) { return fail(e, 'Couldn’t load settings'); }
});

// PUT { ...settings }                         → general / tracking / security fields
// PUT { sso: { issuer, clientId, clientSecret?, label, domains } }
// PUT { integration: 'slack', url, channel }  → connect; { integration, remove: true } → disconnect
// PUT { integration: 'slack', test: true }    → send a test message
export const PUT = tenantRoute(async function PUT(req: NextRequest) {
  const user = await manager(req);
  if ('status' in user) return user;
  const isSuper = normalizeRole(user.role) === 'superadmin';
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object') return err('Invalid JSON payload', 400);

  try {
    const current = await getSettings(true);
    if (!current.migrated) return err(MIGRATION_NEEDED, 503);

    if (body.integration) {
      const kind = String(body.integration) as IntegrationKind;
      if (!['slack', 'teams', 'webhook'].includes(kind)) return err('Unknown integration', 400);
      if (body.test) { await sendTest(kind, current.integrations); return ok({ sent: true }); }
      const integrations = { ...current.integrations };
      if (body.remove) delete integrations[kind];
      else {
        const url = validateWebhookUrl(kind, body.url);
        integrations[kind] = {
          url,
          ...(kind === 'slack' && body.channel ? { channel: String(body.channel).slice(0, 80) } : {}),
          ...(kind === 'webhook' ? { events: body.events === 'incidents' ? 'incidents' : 'all' } : {}),
          connectedAt: new Date().toISOString(),
        } as any;
      }
      const saved = await updateSettings({ integrations }, user.sub);
      return ok(publicSettings(saved));
    }

    if (Object.keys(body).some((k) => SECURITY_KEYS.includes(k)) && !isSuper) {
      return err('Only Super Admins can change security settings', 403);
    }

    const patch = validateSettingsPatch(body);
    if (body.sso !== undefined) {
      const src = body.sso || {};
      if (!src.issuer) {
        patch.sso = {};
        patch.requireSso = false;
      } else {
        const issuer = normalizeIssuer(src.issuer);
        await discover(issuer); // fails with a readable message if the provider can't be reached
        const clientId = String(src.clientId || '').trim();
        if (!clientId) return err('Add the client ID from your identity provider', 400);
        patch.sso = {
          issuer,
          clientId,
          clientSecret: src.clientSecret ? String(src.clientSecret) : current.sso.clientSecret,
          label: String(src.label || '').trim().slice(0, 40) || undefined,
          domains: (Array.isArray(src.domains) ? src.domains : String(src.domains || '').split(','))
            .map((d: string) => String(d).trim().toLowerCase().replace(/^@/, '')).filter(Boolean).slice(0, 20),
        };
      }
    }
    const nextSso = patch.sso ?? current.sso;
    if ((patch.requireSso ?? current.requireSso) && !nextSso.issuer) return err('Set up single sign-on before requiring it', 400);

    const saved = await updateSettings(patch, user.sub).catch((e) => {
      if (body.webLogin !== undefined && isMissingSchema(e)) throw new Error('Run migrations/20261230_web_login_access.sql on the database first.');
      throw e;
    });
    return ok({ ...publicSettings(saved), ssoCallbackUrl: callbackUrl(req), canEditSecurity: isSuper });
  } catch (e) { return fail(e, 'Couldn’t save settings'); }
});
