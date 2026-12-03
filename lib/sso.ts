// Single sign-on over OpenID Connect (authorization code + PKCE).
// Works with any OIDC provider: Microsoft Entra ID, Google Workspace, Okta,
// OneLogin, JumpCloud, Auth0 and others.

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import type { NextRequest } from 'next/server';
import type { SsoConfig } from './settings';

type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string };

const discoveryCache = new Map<string, { at: number; doc: Discovery }>();
const jwksCache = new Map<string, { at: number; keys: any[] }>();
const TTL_MS = 60 * 60 * 1000;

export function normalizeIssuer(issuer: string) {
  const url = new URL(String(issuer || '').trim());
  if (url.protocol !== 'https:') throw new Error('The issuer must start with https://');
  return url.toString().replace(/\/+$/, '');
}

export async function discover(issuer: string): Promise<Discovery> {
  const key = normalizeIssuer(issuer);
  const hit = discoveryCache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.doc;
  const res = await fetch(`${key}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Couldn’t read the provider’s OpenID configuration (HTTP ${res.status})`);
  const doc = await res.json() as Discovery;
  if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) throw new Error('The provider’s OpenID configuration is incomplete');
  discoveryCache.set(key, { at: Date.now(), doc });
  return doc;
}

async function jwks(uri: string, refresh = false) {
  const hit = jwksCache.get(uri);
  if (!refresh && hit && Date.now() - hit.at < TTL_MS) return hit.keys;
  const res = await fetch(uri, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('Couldn’t read the provider’s signing keys');
  const keys = ((await res.json()) as { keys?: any[] }).keys || [];
  jwksCache.set(uri, { at: Date.now(), keys });
  return keys;
}

export function appOrigin(req: NextRequest) {
  const fromEnv = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL;
  if (fromEnv) return fromEnv.replace(/\/+$/, '');
  const proto = req.headers.get('x-forwarded-proto') || req.nextUrl.protocol.replace(':', '');
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host') || req.nextUrl.host;
  return `${proto}://${host}`;
}

export const callbackUrl = (req: NextRequest) => `${appOrigin(req)}/api/auth/sso/callback`;

export function newPkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export async function exchangeCode(cfg: SsoConfig, code: string, verifier: string, redirectUri: string) {
  const doc = await discover(cfg.issuer!);
  const res = await fetch(doc.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: cfg.clientId!,
      client_secret: cfg.clientSecret || '',
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(10000),
  });
  const body = await res.json().catch(() => ({})) as { id_token?: string; error_description?: string; error?: string };
  if (!res.ok || !body.id_token) throw new Error(body.error_description || body.error || 'The provider didn’t return an ID token');
  return { idToken: body.id_token, doc };
}

export async function verifyIdToken(cfg: SsoConfig, doc: Discovery, idToken: string, nonce: string) {
  const header = jwt.decode(idToken, { complete: true })?.header;
  if (!header?.kid && !header?.alg) throw new Error('Malformed ID token');
  let keys = await jwks(doc.jwks_uri);
  let jwk = keys.find((k) => k.kid === header.kid) || (keys.length === 1 ? keys[0] : null);
  if (!jwk) { keys = await jwks(doc.jwks_uri, true); jwk = keys.find((k) => k.kid === header.kid); }
  if (!jwk) throw new Error('The ID token was signed with an unknown key');
  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const claims = jwt.verify(idToken, publicKey, {
    algorithms: ['RS256', 'RS384', 'RS512', 'PS256', 'ES256', 'ES384'],
    audience: cfg.clientId,
    // Entra "common"/"organizations" issuers contain {tenantid}; accept the discovered issuer.
    issuer: doc.issuer.includes('{tenantid}') ? undefined : doc.issuer,
    clockTolerance: 60,
  }) as Record<string, any>;
  if (claims.nonce !== nonce) throw new Error('Sign-in response didn’t match this browser');
  if (claims.email_verified === false) throw new Error('Your identity provider says this email isn’t verified');
  const email = String(claims.email || claims.preferred_username || claims.upn || '').trim().toLowerCase();
  if (!email.includes('@')) throw new Error('Your identity provider didn’t share an email address');
  return { email, claims };
}

export function domainAllowed(cfg: SsoConfig, email: string) {
  const domains = (cfg.domains || []).map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  if (!domains.length) return true;
  const domain = email.split('@')[1] || '';
  return domains.includes(domain);
}
