// Blocked-website domain normalisation. No imports, so it can be unit tested
// without a database (lib/blocked-domain.test.ts).

/**
 * Bare lower-case host for a blocked website: strips scheme, user info,
 * `www.`/`*.`, path, query, fragment, port and surrounding dots.
 * "https://web.whatsapp.com/" -> "web.whatsapp.com". Same rules as
 * normalize_domain in agent-tauri/src-tauri/src/website_block.rs.
 */
export function normalizeBlockedDomain(value: unknown): string {
  let d = String(value ?? '').trim().toLowerCase();
  const scheme = d.indexOf('://');
  if (scheme >= 0) d = d.slice(scheme + 3);
  d = d.split(/[/?#]/)[0];
  const at = d.lastIndexOf('@');
  if (at >= 0) d = d.slice(at + 1);
  d = d.split(':')[0].replace(/^\.+/, '');
  if (d.startsWith('*.')) d = d.slice(2);
  if (d.startsWith('www.')) d = d.slice(4);
  return d.replace(/^\.+|\.+$/g, '');
}

export class InvalidBlockedDomainError extends Error {
  code = 'invalid_domain';
  constructor() { super('Enter a website domain, e.g. example.com'); }
}

/** Normalised domain, or InvalidBlockedDomainError when nothing usable remains. */
export function requireBlockedDomain(value: unknown): string {
  const domain = normalizeBlockedDomain(value);
  if (!domain || /\s/.test(domain)) throw new InvalidBlockedDomainError();
  return domain;
}
