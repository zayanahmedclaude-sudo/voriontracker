// Offline unit tests for agent enrollment codes (lib/enrollment-codes.ts):
// code format and entropy, normalization, hashing, the enrollment decision
// and the per-IP rate limit. No database, no network.
// Run: npx --yes tsx --tsconfig tsconfig.json --test lib/enrollment-codes.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import {
  CODE_ALPHABET, CODE_LENGTH, CODE_REQUIRED_MESSAGE, DEFAULT_WORKSPACE_ID, INVALID_CODE_MESSAGE,
  checkEnrollRateLimit, codeFromRequest, decideEnrollment, enrollmentCodeHint, formatEnrollmentCode,
  generateEnrollmentCode, hashEnrollmentCode, normalizeEnrollmentCode, parseEnrollmentCode,
} from './enrollment-codes';

const OTHER_WS = '11111111-1111-4111-8111-111111111111';

test('codes are four groups of four from an unambiguous 32-letter alphabet (80 bits)', () => {
  assert.equal(CODE_ALPHABET.length, 32);
  assert.equal(new Set(CODE_ALPHABET).size, 32);
  for (const ch of '01IO') assert.ok(!CODE_ALPHABET.includes(ch), `${ch} is ambiguous`);
  assert.equal(CODE_LENGTH * Math.log2(CODE_ALPHABET.length), 80);
  const code = generateEnrollmentCode();
  assert.match(code, /^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
  assert.equal(parseEnrollmentCode(code), code.replace(/-/g, ''));
});

test('codes never repeat and use the whole alphabet', () => {
  const codes = Array.from({ length: 2000 }, () => generateEnrollmentCode());
  assert.equal(new Set(codes).size, codes.length);
  assert.equal(new Set(codes.join('').replace(/-/g, '')).size, 32);
});

test('input is normalized for case, spaces and dashes', () => {
  const code = 'K7QM-3FHT-WXZ9-PL2D';
  for (const typed of ['k7qm-3fht-wxz9-pl2d', ' K7QM 3FHT WXZ9 PL2D ', 'K7QM3FHTWXZ9PL2D', 'k7qm_3fht.wxz9–pl2d', '\tK7QM-3FHT-\nWXZ9-PL2D']) {
    assert.equal(parseEnrollmentCode(typed), 'K7QM3FHTWXZ9PL2D', typed);
  }
  assert.equal(normalizeEnrollmentCode(code), 'K7QM3FHTWXZ9PL2D');
  assert.equal(formatEnrollmentCode('K7QM3FHTWXZ9PL2D'), code);
});

test('malformed codes are rejected before any lookup', () => {
  for (const bad of ['', 'K7QM-3FHT-WXZ9', 'K7QM-3FHT-WXZ9-PL2D-AAAA', 'K7QM-3FHT-WXZ9-PL20', 'O7QM-3FHT-WXZ9-PL2D', "K7QM-3FHT-WXZ9-PL2'", null, 42, {}]) {
    assert.equal(parseEnrollmentCode(bad), null, String(bad));
  }
});

test('hash is SHA-256 hex of the normalized code; hint is the last four', () => {
  const n = 'K7QM3FHTWXZ9PL2D';
  assert.equal(hashEnrollmentCode(n), crypto.createHash('sha256').update(n).digest('hex'));
  assert.match(hashEnrollmentCode(n), /^[0-9a-f]{64}$/);
  assert.equal(hashEnrollmentCode(parseEnrollmentCode('k7qm 3fht wxz9 pl2d')!), hashEnrollmentCode(n));
  assert.equal(enrollmentCodeHint(n), 'PL2D');
});

test('the code comes from the body first, then the X-Vorion-Enroll-Code header', () => {
  assert.equal(codeFromRequest({ enrollmentCode: ' AAAA-BBBB ' }, 'CCCC'), 'AAAA-BBBB');
  assert.equal(codeFromRequest({ enrollmentCode: '' }, ' CCCC '), 'CCCC');
  assert.equal(codeFromRequest({}, null), '');
  assert.equal(codeFromRequest(null, undefined), '');
  assert.equal(codeFromRequest({ enrollmentCode: 5 }, 'DDDD'), 'DDDD');
  assert.equal(codeFromRequest({ enrollmentCode: 'x'.repeat(500) }, null).length, 128);
});

test('before the migration every request goes to the default workspace, code or not', () => {
  for (const code of ['', 'garbage', 'K7QM-3FHT-WXZ9-PL2D']) {
    assert.deepEqual(decideEnrollment({ migrated: false, code, resolvedWorkspaceId: null, codeRequired: true }),
      { ok: true, workspaceId: DEFAULT_WORKSPACE_ID, codeHint: null });
  }
});

test('a valid code files the request in its workspace', () => {
  assert.deepEqual(decideEnrollment({ migrated: true, code: 'k7qm-3fht-wxz9-pl2d', resolvedWorkspaceId: OTHER_WS, codeRequired: true }),
    { ok: true, workspaceId: OTHER_WS, codeHint: 'PL2D' });
});

test('a wrong code is refused even while codes are optional', () => {
  for (const required of [false, true]) {
    assert.deepEqual(decideEnrollment({ migrated: true, code: 'K7QM-3FHT-WXZ9-PL2D', resolvedWorkspaceId: null, codeRequired: required }),
      { ok: false, status: 403, error: INVALID_CODE_MESSAGE });
    assert.deepEqual(decideEnrollment({ migrated: true, code: 'not a code', resolvedWorkspaceId: null, codeRequired: required }),
      { ok: false, status: 403, error: INVALID_CODE_MESSAGE });
  }
  assert.equal(INVALID_CODE_MESSAGE, 'That enrollment code isn’t valid. Ask your admin for the current code.');
});

test('no code: allowed only while the workspace does not require one', () => {
  assert.deepEqual(decideEnrollment({ migrated: true, code: '', resolvedWorkspaceId: null, codeRequired: false }),
    { ok: true, workspaceId: DEFAULT_WORKSPACE_ID, codeHint: null });
  assert.deepEqual(decideEnrollment({ migrated: true, code: '', resolvedWorkspaceId: null, codeRequired: true }),
    { ok: false, status: 403, error: CODE_REQUIRED_MESSAGE });
});

test('rate limit: 10 requests per IP per minute, then 429 with Retry-After', () => {
  const t0 = Date.UTC(2026, 11, 3, 10, 0, 15); // 15 s into a minute
  for (let i = 0; i < 10; i++) assert.equal(checkEnrollRateLimit('203.0.113.7', t0 + i).allowed, true);
  const blocked = checkEnrollRateLimit('203.0.113.7', t0 + 20);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSec, 45);
  assert.equal(checkEnrollRateLimit('203.0.113.8', t0).allowed, true, 'other IPs are counted on their own');
  assert.equal(checkEnrollRateLimit('203.0.113.7', t0 + 60_000).allowed, true, 'the next minute starts fresh');
});
