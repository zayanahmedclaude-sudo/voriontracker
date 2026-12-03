// Offline unit tests for API keys (lib/api-keys.ts): key format and hash,
// scopes, rate limit, early auth refusals, cursors and date ranges.
// No database, no network. (vitest isn't a dependency, so node:test keeps tsc clean.)
// Run: npx --yes tsx --tsconfig tsconfig.json --test lib/api-keys.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import {
  API_KEY_PREFIX, API_KEY_SHOWN_LENGTH, API_SCOPES, authenticateApiKey, checkRateLimit, cleanRateLimit, cleanScopes,
  dateRange, decodeCursor, encodeCursor, generateApiKey, hashApiKey, isApiKeyFormat, keyStatus, randomBase62,
} from './api-keys';

test('keys are shf_live_ + 32 base62 characters, stored as prefix + SHA-256', () => {
  const { key, prefix, hash } = generateApiKey();
  assert.match(key, /^shf_live_[A-Za-z0-9]{32}$/);
  assert.ok(key.startsWith(API_KEY_PREFIX));
  assert.equal(prefix, key.slice(0, 13));
  assert.equal(prefix.length, API_KEY_SHOWN_LENGTH);
  assert.equal(hash, crypto.createHash('sha256').update(key).digest('hex'));
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.ok(isApiKeyFormat(key));
});

test('keys never repeat and use the whole alphabet', () => {
  const keys = new Set(Array.from({ length: 200 }, () => generateApiKey().key));
  assert.equal(keys.size, 200);
  assert.equal(new Set(randomBase62(20000)).size, 62);
});

test('hashing is deterministic', () => {
  assert.equal(hashApiKey('shf_live_x'), hashApiKey('shf_live_x'));
  assert.notEqual(hashApiKey('shf_live_x'), hashApiKey('shf_live_y'));
});

test('JWTs and other tokens are not keys', () => {
  assert.equal(isApiKeyFormat('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc'), false);
  assert.equal(isApiKeyFormat('shf_live_short'), false);
  assert.equal(isApiKeyFormat(`shf_test_${'a'.repeat(32)}`), false);
  assert.equal(isApiKeyFormat(`shf_live_${'a'.repeat(31)}-`), false);
});

test('scopes: known read scopes only', () => {
  assert.deepEqual(cleanScopes({ people: 'r', hours: true, timesheets: 'w', pay: 'r' }), { people: 'r', hours: 'r' });
  assert.deepEqual(cleanScopes(['clients', 'nope']), { clients: 'r' });
  assert.deepEqual(cleanScopes(null), {});
  assert.deepEqual([...API_SCOPES], ['people', 'hours', 'timesheets', 'clients']);
});

test('rate limit defaults to 60 and is capped at 600', () => {
  assert.equal(cleanRateLimit(undefined), 60);
  assert.equal(cleanRateLimit('120'), 120);
  assert.equal(cleanRateLimit(601), null);
  assert.equal(cleanRateLimit(0), null);
});

test('key status', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  assert.equal(keyStatus({}, now), 'active');
  assert.equal(keyStatus({ revoked_at: '2026-12-01T00:00:00Z' }, now), 'revoked');
  assert.equal(keyStatus({ expires_at: '2026-12-03T11:59:59Z' }, now), 'expired');
  assert.equal(keyStatus({ expires_at: '2026-12-04T00:00:00Z' }, now), 'active');
});

test('rate limit: fixed one-minute window per key', () => {
  const t = Date.parse('2026-12-03T12:00:10Z');
  const id = `k-${Math.random()}`;
  assert.deepEqual([checkRateLimit(id, 2, t).allowed, checkRateLimit(id, 2, t + 1000).remaining], [true, 0]);
  const third = checkRateLimit(id, 2, t + 2000);
  assert.equal(third.allowed, false);
  assert.equal(third.resetSec, 48);
  assert.equal(checkRateLimit(`${id}-other`, 2, t + 2000).allowed, true);
  assert.equal(checkRateLimit(id, 2, t + 60_000).allowed, true); // next window
});

test('authenticateApiKey refuses a missing key and a JWT before touching the database', async () => {
  const req = (auth?: string) => ({ headers: new Headers(auth ? { authorization: auth } : {}) }) as any;
  const none = await authenticateApiKey(req(), 'people');
  assert.equal(none.ok, false);
  if (!none.ok) assert.equal(none.response.status, 401);
  const jwt = await authenticateApiKey(req('Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig'), 'people');
  assert.equal(jwt.ok, false);
  if (!jwt.ok) {
    assert.equal(jwt.response.status, 401);
    assert.equal(jwt.response.headers.get('Cache-Control'), 'no-store');
  }
});

test('cursors round-trip and junk is ignored', () => {
  assert.deepEqual(decodeCursor(encodeCursor({ o: 500 })), { o: 500 });
  assert.equal(decodeCursor('%%%'), null);
  assert.equal(decodeCursor(null), null);
});

test('date ranges: default 7 days, at most 62', () => {
  const sp = (q: string) => new URLSearchParams(q);
  assert.deepEqual(dateRange(sp(''), '2026-12-03'), { from: '2026-11-27', to: '2026-12-03' });
  assert.deepEqual(dateRange(sp('from=2026-10-01&to=2026-12-01'), '2026-12-03'), { from: '2026-10-01', to: '2026-12-01' });
  assert.equal(typeof dateRange(sp('from=2026-09-01&to=2026-12-01'), '2026-12-03'), 'string');
  assert.equal(typeof dateRange(sp('from=2026-12-02&to=2026-12-01'), '2026-12-03'), 'string');
  assert.equal(typeof dateRange(sp('from=yesterday'), '2026-12-03'), 'string');
});
