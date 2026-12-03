// Offline unit tests for recording-file retention rules. No network.
// Run: npx --yes tsx --tsconfig tsconfig.json --test lib/recording-files.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { isExpiredRecording, recordingOwner } from './recording-files';

const A = '5e84d587-61ec-4bde-8cba-049bbba404e2';
const B = '04992d97-4273-4d7d-8cd5-13ab117dfcc7';
const cutoff = new Date('2026-11-01T00:00:00Z');
const old = new Date('2026-10-01T00:00:00Z');
const fresh = new Date('2026-11-20T00:00:00Z');

test('recordingOwner reads the person from both recording prefixes', () => {
  assert.equal(recordingOwner(`live-recordings/${A}/2026/10/01/x.webm`), A);
  assert.equal(recordingOwner(`recordings/${B.toUpperCase()}/x.webm`), B);
});

test('recordingOwner refuses anything that is not a recording key', () => {
  assert.equal(recordingOwner(`screenshots/regular/default/${A}/x.webp`), null);
  assert.equal(recordingOwner(`evidence/flagged/default/${A}/x.webp`), null);
  assert.equal(recordingOwner('live-recordings/not-a-uuid/x.webm'), null);
  assert.equal(recordingOwner(`xlive-recordings/${A}/x.webm`), null);
});

test('isExpiredRecording: only old files of people not on hold', () => {
  const none = new Set<string>();
  assert.equal(isExpiredRecording(`live-recordings/${A}/x.webm`, old, cutoff, none), true);
  assert.equal(isExpiredRecording(`live-recordings/${A}/x.webm`, fresh, cutoff, none), false);
  assert.equal(isExpiredRecording(`live-recordings/${A}/x.webm`, undefined, cutoff, none), false);
  assert.equal(isExpiredRecording(`live-recordings/${A}/x.webm`, old, cutoff, new Set([A])), false);
  assert.equal(isExpiredRecording(`evidence/flagged/default/${A}/x.webp`, old, cutoff, none), false);
});
