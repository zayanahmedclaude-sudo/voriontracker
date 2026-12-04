// Per-workspace usage metering: the cost/bandwidth arithmetic behind the
// platform console's Usage & cost page, and the commit-side day grouping.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function loadWithStubs(rel, stubs) {
  const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)((n) => (n in stubs ? stubs[n] : require(n)), module, module.exports);
  return module.exports;
}

const usage = loadWithStubs('lib/platform/usage.ts', { './db': { pq: async () => [] } });
const meter = loadWithStubs('lib/usage-meter.ts', { './db': { queryRows: async () => [] }, './tenant-context': { registerRequestMeter() {} } });

const base = {
  seats: 30, monitored: 27, trackedHours: 4263, days: 30, monitoredTotal: 27,
  period: { screenshots: 1_000_000, thumbnails: 500_000, reportedBytes: 0, reportedShots: 0, apiRequests: 0, apiBytesIn: 0, apiBytesOut: 0 },
  allTime: { screenshots: 1_000_000, thumbnails: 500_000, expiredScreenshots: 0, expiredThumbnails: 0, reportedBytes: 0, reportedShots: 0 },
  live: { sessions: 0, minutes: 0 },
};

test('estimates uploaded bytes from averages when agents report nothing', () => {
  const r = usage.computeUsage(base);
  // 1M screenshots x (52 KB + 0.5 x 6 KB)
  assert.equal(r.uploadedBytes, Math.round(1_000_000 * (52 * 1024 + 0.5 * 6 * 1024)));
  assert.equal(r.uploadedMeasuredShare, 0);
  assert.equal(r.r2Writes, 1_500_000);
  assert.equal(r.cost.r2Writes, 6.75); // 1.5M x $4.50 / M
});

test('uses reported bytes, and the workspace average once enough is reported', () => {
  const r = usage.computeUsage({
    ...base,
    period: { ...base.period, reportedBytes: 400 * 40_000, reportedShots: 400 },
    allTime: { ...base.allTime, reportedBytes: 400 * 40_000, reportedShots: 400 },
  });
  // 400 reported + 999,600 estimated at the workspace's own 40,000 B average
  assert.equal(r.uploadedBytes, 400 * 40_000 + 999_600 * 40_000);
  assert.equal(r.storedBytes, 1_000_000 * 40_000);
});

test('stored data drops with expiries; server cost is shared by people monitored', () => {
  const r = usage.computeUsage({ ...base, monitored: 9, monitoredTotal: 27, allTime: { ...base.allTime, expiredScreenshots: 600_000, expiredThumbnails: 300_000 } });
  assert.equal(r.storedObjects, 400_000 + 200_000);
  assert.equal(r.cost.server, Math.round(9.88 / 3 * 100) / 100);
  assert.equal(r.cost.perSeat, Math.round((r.cost.total / 9) * 100) / 100);
});

test('live view bandwidth: 0.6 Mbps in and out per minute watched', () => {
  const r = usage.computeUsage({ ...base, live: { sessions: 2, minutes: 60 } });
  assert.equal(r.liveBytes, 60 * 60 * 75_000 * 2); // 0.6 Mbps = 75,000 B/s, twice
  assert.equal(r.serverBytes, r.liveBytes);
});

test('periods: last month is the whole previous calendar month', () => {
  const p = usage.periodRange('last_month', new Date('2026-12-05T10:00:00Z'));
  assert.equal(p.from.toISOString(), '2026-11-01T00:00:00.000Z');
  assert.equal(p.to.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(p.days, 30);
});

test('commit metering groups by UTC day and only trusts complete size reports', () => {
  const days = meter.summarizeShots([
    { capturedAt: '2026-12-04T23:59:59Z', hasThumbnail: true, bytes: 50_000, thumbnailBytes: 6_000 },
    { capturedAt: '2026-12-05T00:00:01Z', hasThumbnail: true, bytes: 50_000, thumbnailBytes: null },
    { capturedAt: '2026-12-05T08:00:00Z', hasThumbnail: false, bytes: 48_000, thumbnailBytes: null },
  ]);
  assert.deepEqual(days.get('2026-12-04'), { screenshots: 1, thumbnails: 1, reportedBytes: 56_000, reportedShots: 1 });
  assert.deepEqual(days.get('2026-12-05'), { screenshots: 2, thumbnails: 1, reportedBytes: 48_000, reportedShots: 1 });
  assert.equal(meter.reportedBytes('abc'), null);
  assert.equal(meter.reportedBytes(999_999_999), null);
  assert.equal(meter.reportedBytes(51_234.4), 51_234);
});
