// Offline unit tests for blocked-website domain normalisation
// (lib/blocked-domain.ts). No database, no network.
// Run: npx --yes tsx --tsconfig tsconfig.json --test lib/blocked-domain.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBlockedDomain, requireBlockedDomain } from './blocked-domain';

test('normalises to a bare lower-case host', () => {
  // The value saved in production.
  assert.equal(normalizeBlockedDomain('https://web.whatsapp.com/'), 'web.whatsapp.com');
  assert.equal(normalizeBlockedDomain('https://www.Facebook.com/feed?x=1'), 'facebook.com');
  assert.equal(normalizeBlockedDomain('youtube.com:443'), 'youtube.com');
  assert.equal(normalizeBlockedDomain('  HTTP://Music.YouTube.com.  '), 'music.youtube.com');
  assert.equal(normalizeBlockedDomain('http://user:pw@x.com:8080/a'), 'x.com');
  assert.equal(normalizeBlockedDomain('*.reddit.com'), 'reddit.com');
  assert.equal(normalizeBlockedDomain('reddit.com#top'), 'reddit.com');
  assert.equal(normalizeBlockedDomain('wwwx.com'), 'wwwx.com');
  assert.equal(normalizeBlockedDomain('www.perplexity.ai'), 'perplexity.ai');
});

test('rejects values with no host', () => {
  for (const v of ['', '   ', 'https://', 'https:///', 'www.', null, undefined, 'a b.com']) {
    assert.throws(() => requireBlockedDomain(v), { code: 'invalid_domain' }, String(v));
  }
  assert.equal(requireBlockedDomain('https://web.whatsapp.com/'), 'web.whatsapp.com');
});
