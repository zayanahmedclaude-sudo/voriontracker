// Offline unit tests for webhooks (lib/webhooks.ts): signature format and
// verification, retry schedule, secrets, private-address (SSRF) checks.
// No database, no network: DNS is replaced by a fake lookup.
// (vitest isn't a dependency, so node:test keeps tsc clean.)
// Run: npx --yes tsx --tsconfig tsconfig.json --test lib/webhooks.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import {
  RETRY_BACKOFF_MIN, WEBHOOK_EVENTS, WEBHOOK_EVENT_LABELS, emitWorkspaceEvent, isPrivateAddress, newWebhookSecret, readSecret,
  retryDelayMs, signatureHeader, storeSecret, validateDeliveryUrl, verifySignatureHeader,
} from './webhooks';

test('signature is t=<unix>,v1=<hex HMAC-SHA256(secret, `${t}.${body}`)>', () => {
  const body = JSON.stringify({ id: 'd1', event: 'test.ping' });
  const expected = crypto.createHmac('sha256', 'whsec_abc').update(`1764763200.${body}`).digest('hex');
  assert.equal(signatureHeader('whsec_abc', body, 1764763200), `t=1764763200,v1=${expected}`);
});

test('signature verification refuses tampering, wrong secrets and stale timestamps', () => {
  const body = '{"a":1}';
  const h = signatureHeader('whsec_s', body, 1000);
  assert.equal(verifySignatureHeader('whsec_s', body, h, 300, 1100), true);
  assert.equal(verifySignatureHeader('whsec_s', '{"a":2}', h, 300, 1100), false);
  assert.equal(verifySignatureHeader('whsec_x', body, h, 300, 1100), false);
  assert.equal(verifySignatureHeader('whsec_s', body, h, 300, 1400), false);
  assert.equal(verifySignatureHeader('whsec_s', body, 'garbage', 300, 1100), false);
});

test('retries wait 1m, 5m, 30m, 2h, 6h, 24h, then give up', () => {
  assert.deepEqual([...RETRY_BACKOFF_MIN], [1, 5, 30, 120, 360, 1440]);
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(retryDelayMs), [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 86_400_000]);
  assert.equal(retryDelayMs(7), null);
  assert.equal(retryDelayMs(0), null);
});

test('secrets are whsec_ + 32 base62 characters', () => {
  assert.match(newWebhookSecret(), /^whsec_[A-Za-z0-9]{32}$/);
  assert.notEqual(newWebhookSecret(), newWebhookSecret());
});

test('secrets round-trip with and without MFA_ENCRYPTION_KEY', () => {
  const before = process.env.MFA_ENCRYPTION_KEY;
  try {
    delete process.env.MFA_ENCRYPTION_KEY;
    assert.equal(storeSecret('whsec_plain'), 'whsec_plain');
    process.env.MFA_ENCRYPTION_KEY = 'test-key-material';
    const stored = storeSecret('whsec_enc');
    assert.ok(stored.startsWith('v1:'));
    assert.equal(readSecret(stored), 'whsec_enc');
    assert.equal(readSecret('whsec_plain'), 'whsec_plain');
  } finally {
    if (before === undefined) delete process.env.MFA_ENCRYPTION_KEY; else process.env.MFA_ENCRYPTION_KEY = before;
  }
});

test('private, loopback, link-local, reserved and mapped addresses are private', () => {
  for (const ip of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1',
    '::ffff:7f00:1', '::ffff:a9fe:a9fe', '64:ff9b::10.0.0.1', '2001:db8::1', '[::1]', 'not-an-ip',
  ]) assert.equal(isPrivateAddress(ip), true, ip);
});

test('public addresses are allowed', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

const resolvesTo = (...addresses: string[]) => async () => addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

test('validateDeliveryUrl accepts a public https URL', async () => {
  assert.equal(await validateDeliveryUrl('https://hooks.example.com/x', resolvesTo('93.184.216.34')), 'https://hooks.example.com/x');
});

test('validateDeliveryUrl refuses http, credentials, localhost and private IP literals', async () => {
  await assert.rejects(validateDeliveryUrl('http://hooks.example.com', resolvesTo('93.184.216.34')), /https/);
  await assert.rejects(validateDeliveryUrl('https://u:p@hooks.example.com', resolvesTo('93.184.216.34')), /password/);
  await assert.rejects(validateDeliveryUrl('https://localhost/x'), /private/);
  await assert.rejects(validateDeliveryUrl('https://127.0.0.1/x'), /private/);
  await assert.rejects(validateDeliveryUrl('https://[::1]/x'), /private/);
  await assert.rejects(validateDeliveryUrl('https://169.254.169.254/latest'), /private/);
  await assert.rejects(validateDeliveryUrl('not a url'), /https/);
});

test('validateDeliveryUrl refuses a host when any resolved address is private', async () => {
  await assert.rejects(validateDeliveryUrl('https://sneaky.example.com', resolvesTo('93.184.216.34', '10.0.0.5')), /private/);
  await assert.rejects(validateDeliveryUrl('https://gone.example.com', async () => { throw new Error('ENOTFOUND'); }), /couldn’t find/);
});

test('the event names other routes use are kept', () => {
  for (const e of ['request.approved', 'request.denied', 'incident.opened', 'shift.late', 'screenshot.flagged', 'integrity.flagged', 'test.ping'] as const) {
    assert.ok((WEBHOOK_EVENTS as readonly string[]).includes(e));
    assert.ok(WEBHOOK_EVENT_LABELS[e]);
  }
  // Not called here: it would talk to the database.
  assert.equal(typeof emitWorkspaceEvent, 'function');
});
