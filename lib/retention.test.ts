// Offline unit tests for Privacy & compliance helpers: retention cut-offs,
// legal-hold filtering, retention validation, the Summary checklist and the
// screenshot-retention SQL with holds. No database, no network.
// Run: npx --yes tsx --tsconfig tsconfig.json --test lib/retention.test.ts
// (vitest isn't installed in this repo; this follows lib/integrity.test.ts.)

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RETENTION, activeHoldIds, ageDays, cleanRetention, complianceGaps, noticeVersionLabel, retentionCutoff,
  retentionCutoffDate, withoutHeld,
} from './compliance';
import { EMPTY_ERASURE, addCounts } from './retention';
import { buildScreenshotRetentionWhere, getScreenshotRetentionCutoff } from './screenshot-retention';

const NOW = new Date('2026-12-03T12:00:00.000Z');

test('cut-off is exactly N elapsed days before now', () => {
  assert.equal(retentionCutoff(NOW, 30)?.toISOString(), '2026-11-03T12:00:00.000Z');
  assert.equal(retentionCutoff(NOW, 365)?.toISOString(), '2025-12-03T12:00:00.000Z');
});

test('keep everything (null) and invalid periods never cut anything', () => {
  assert.equal(retentionCutoff(NOW, null), null);
  assert.equal(retentionCutoff(NOW, undefined), null);
  assert.equal(retentionCutoff(NOW, 0), null);
  assert.equal(retentionCutoff(NOW, -5), null);
  assert.equal(retentionCutoff(NOW, Number.NaN), null);
});

test('per-day cut-off counts back from the shift date, across months and leap days', () => {
  assert.equal(retentionCutoffDate('2026-12-03', 30), '2026-11-03');
  assert.equal(retentionCutoffDate('2024-03-01', 1), '2024-02-29');
  assert.equal(retentionCutoffDate('2026-01-15', 30), '2025-12-16');
  assert.equal(retentionCutoffDate('2026-12-03', null), null);
  assert.equal(retentionCutoffDate('not-a-date', 30), null);
});

test('screenshot cut-off keeps 14 days by default and follows the setting', () => {
  assert.equal(getScreenshotRetentionCutoff(NOW).toISOString(), '2026-11-19T12:00:00.000Z');
  assert.equal(getScreenshotRetentionCutoff(NOW, 30).toISOString(), '2026-11-03T12:00:00.000Z');
  // A broken value falls back to 14 days rather than deleting more.
  assert.equal(getScreenshotRetentionCutoff(NOW, 0).toISOString(), '2026-11-19T12:00:00.000Z');
});

test('only unreleased holds count, once per person', () => {
  const ids = activeHoldIds([
    { employee_id: 'a', released_at: null },
    { employee_id: 'a', released_at: null },
    { employee_id: 'b', released_at: '2026-11-01T00:00:00Z' },
    { employee_id: 'c' },
  ]);
  assert.deepEqual(ids.sort(), ['a', 'c']);
});

test('held people are left out of clean-up', () => {
  assert.deepEqual(withoutHeld(['a', 'b', 'c', 'd'], ['b', 'd']), ['a', 'c']);
  assert.deepEqual(withoutHeld(['a'], []), ['a']);
  assert.deepEqual(withoutHeld([], ['a']), []);
});

test('screenshot retention SQL skips held people only when there are holds', () => {
  const columns = {
    fullUrlColumns: ['file_url'], thumbnailUrlColumns: ['thumbnail_url'], objectKeyColumns: ['r2_key'],
    providerColumn: 'storage_provider', expirationColumn: 'storage_expired_at', allowedUrlPrefixes: ['https://r2.example.com/bucket'],
  };
  const plain = buildScreenshotRetentionWhere(columns);
  assert.doesNotMatch(plain, /ANY\(/);
  assert.match(plain, /s\.captured_at < \$1/);
  assert.match(plain, /screenshot_flags/);
  const held = buildScreenshotRetentionWhere(columns, 0, '$3');
  assert.match(held, /AND NOT \(s\.employee_id = ANY\(\$3::uuid\[\]\)\)/);
});

test('retention form: allowed choices, null means keep everything', () => {
  assert.deepEqual(cleanRetention({ screenshotsDays: '30', activityDays: 'keep', recordingsDays: 14 }), { screenshotsDays: 30, activityDays: null, recordingsDays: 14 });
  assert.deepEqual(cleanRetention({ screenshotsDays: 14, activityDays: null, recordingsDays: null }), DEFAULT_RETENTION);
  assert.equal(typeof cleanRetention({ screenshotsDays: 15, activityDays: null, recordingsDays: null }), 'string');
  assert.equal(typeof cleanRetention({ screenshotsDays: null, activityDays: null, recordingsDays: null }), 'string');
  assert.equal(typeof cleanRetention({ screenshotsDays: 14, activityDays: 7, recordingsDays: null }), 'string');
  assert.equal(typeof cleanRetention({ screenshotsDays: 14, activityDays: null, recordingsDays: 60 }), 'string');
});

test('notice version labels keep the desktop app’s legacy string for version 1', () => {
  assert.equal(noticeVersionLabel({ version: 1, legacy_version: '2026-07-26' }), '2026-07-26');
  assert.equal(noticeVersionLabel({ version: 1, legacy_version: null }), 'v1');
  assert.equal(noticeVersionLabel({ version: 3, legacy_version: '2026-07-26' }), 'v3');
});

test('checklist names each gap, and says so when there are none', () => {
  const gaps = complianceGaps({ activePeople: 10, consentedCurrent: 7, overdueRequests: 1, openRequests: 2, retention: DEFAULT_RETENTION, noticeVersion: 2 });
  assert.equal(gaps.length, 4);
  assert.match(gaps[0].text, /3 people haven’t acknowledged notice version 2/);
  assert.equal(gaps[1].tone, 'r');
  assert.match(gaps[2].text, /Activity .* kept forever/);
  const clean = complianceGaps({ activePeople: 3, consentedCurrent: 3, overdueRequests: 0, openRequests: 0, retention: { screenshotsDays: 14, activityDays: 90, recordingsDays: 30 }, noticeVersion: 1 });
  assert.equal(clean.length, 1);
  assert.equal(clean[0].tone, 'g');
});

test('erasure counts add up across passes', () => {
  const a = addCounts(EMPTY_ERASURE, { screenshots: 500, screenshotFiles: 900, timelineEvents: 10 });
  const b = addCounts(a, { screenshots: 20, recordings: 2 });
  assert.equal(b.screenshots, 520);
  assert.equal(b.screenshotFiles, 900);
  assert.equal(b.timelineEvents, 10);
  assert.equal(b.recordings, 2);
  assert.equal(addCounts(null, {}).integrityFlags, 0);
});

test('request age in whole days', () => {
  assert.equal(ageDays('2026-11-02T12:00:00.000Z', NOW), 31);
  assert.equal(ageDays('2026-12-03T11:00:00.000Z', NOW), 0);
});
