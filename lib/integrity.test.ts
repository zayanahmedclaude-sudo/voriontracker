// Offline unit tests for Activity integrity scoring, run detection and the
// flag summary (lib/integrity.ts). No database, no network.
// Run: npx --yes tsx --tsconfig tsconfig.json --test lib/integrity.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS, buildEvidence, cleanSettings, cleanWindow, runQualifies, scoreWindow, summarize, suspiciousRuns,
  type InputWindow, type IntegritySettings, type ScoredWindow,
} from './integrity';

const NOW = new Date('2026-12-03T12:00:00Z');
const settings: IntegritySettings = { ...DEFAULT_SETTINGS, jigglerProcesses: ['mousejiggler', 'autoclicker'] };

const win = (start: string, over: Partial<InputWindow> = {}): InputWindow => ({
  start,
  end: new Date(new Date(start).getTime() + 300_000).toISOString(),
  deviceId: 'dev-1',
  activeSec: 280,
  inputs: 120,
  nonMoveInputs: 80,
  intervals: { count: 119, meanMs: 2400, cvPct: 85, modeShare: 0.1 },
  cursor: { moves: 60, distinct: 55, spanPx: 900, revisitShare: 0.1 },
  foregroundChanges: 6,
  distinctApps: 3,
  topApp: 'excel',
  jigglers: [],
  locked: false,
  ...over,
});

// A typical jiggler: one tiny move every ~59 s, nothing else.
const jiggle = (start: string, over: Partial<InputWindow> = {}) => win(start, {
  activeSec: 250, inputs: 5, nonMoveInputs: 0,
  intervals: { count: 6, meanMs: 59000, cvPct: 0.4, modeShare: 1 },
  cursor: { moves: 5, distinct: 2, spanPx: 2, revisitShare: 1 },
  foregroundChanges: 0, distinctApps: 1, topApp: 'outlook',
  ...over,
});

const scored = (w: InputWindow, s = settings): ScoredWindow => ({ window: w, ...scoreWindow(w, s) });

test('normal human input scores low', () => {
  const r = scoreWindow(win('2026-12-03T10:00:00Z'), settings);
  assert.equal(r.score, 0);
  assert.deepEqual(r.signals, []);
});

test('jiggler pattern: identical intervals, tiny loop, no keys, no window changes', () => {
  const r = scoreWindow(jiggle('2026-12-03T10:00:00Z'), settings);
  assert.equal(r.score, 100);
  assert.deepEqual(r.signals, ['identical_intervals', 'repeating_interval', 'tiny_cursor_moves', 'cursor_loop', 'no_window_changes']);
  assert.match(r.reasons[0], /Input every 59\.0 s with 0\.4% variation over 6 gaps/);
});

test('regular but not identical intervals score less', () => {
  const r = scoreWindow(win('2026-12-03T10:00:00Z', { nonMoveInputs: 3, intervals: { count: 10, meanMs: 30000, cvPct: 4, modeShare: 0.5 } }), settings);
  assert.deepEqual(r.signals, ['regular_intervals']);
  assert.equal(r.score, 35);
});

test('too few gaps never count as regular', () => {
  const r = scoreWindow(win('2026-12-03T10:00:00Z', { intervals: { count: 5, meanMs: 30000, cvPct: 0.1, modeShare: 1 } }), settings);
  assert.equal(r.score, 0);
});

test('known jiggler process scores at least 90 even with natural input', () => {
  const r = scoreWindow(win('2026-12-03T10:00:00Z', { jigglers: ['mousejiggler'] }), settings);
  assert.equal(r.score, 90);
  assert.equal(r.signals[0], 'jiggler_process');
  assert.equal(r.reasons[0], 'Known jiggler app running: mousejiggler');
});

test('a process not on the workspace list is ignored', () => {
  const r = scoreWindow(win('2026-12-03T10:00:00Z', { jigglers: ['caffeine'] }), settings);
  assert.equal(r.score, 0);
});

test('auto-clicker: fixed-rhythm clicks without cursor movement', () => {
  const r = scoreWindow(win('2026-12-03T10:00:00Z', {
    inputs: 300, nonMoveInputs: 300, intervals: { count: 299, meanMs: 1000, cvPct: 1.2, modeShare: 0.97 },
    cursor: { moves: 0, distinct: 1, spanPx: 0, revisitShare: 0 }, foregroundChanges: 0,
  }), settings);
  assert.ok(r.signals.includes('auto_clicker'));
  assert.ok(r.signals.includes('identical_intervals'));
  assert.equal(r.score, 100);
});

test('natural varied typing caps the score at 30', () => {
  const r = scoreWindow(win('2026-12-03T10:00:00Z', {
    nonMoveInputs: 40, intervals: { count: 30, meanMs: 5000, cvPct: 30, modeShare: 0.95 },
  }), settings);
  assert.ok(r.signals.includes('repeating_interval'));
  assert.equal(r.score, 20);
  const typing = scoreWindow(win('2026-12-03T10:00:00Z', {
    nonMoveInputs: 40, cursor: { moves: 0, distinct: 1, spanPx: 0, revisitShare: 0 },
    intervals: { count: 30, meanMs: 5000, cvPct: 30, modeShare: 0.95 },
  }), settings);
  assert.ok(typing.score <= 30);
});

test('call apps cap the score at 40 when Ignore calls is on', () => {
  const w = jiggle('2026-12-03T10:00:00Z', { topApp: 'ms-teams' });
  assert.equal(scoreWindow(w, settings).score, 40);
  assert.equal(scoreWindow(w, { ...settings, ignoreCalls: false }).score, 100);
  assert.equal(scoreWindow({ ...w, topApp: 'zoom' }, settings).score, 40);
  // A jiggler app still counts during a call.
  assert.equal(scoreWindow({ ...w, jigglers: ['mousejiggler'] }, settings).score, 90);
});

test('locked windows score 0', () => {
  const r = scoreWindow(jiggle('2026-12-03T10:00:00Z', { locked: true, jigglers: ['mousejiggler'] }), settings);
  assert.deepEqual(r, { score: 0, signals: [], reasons: [] });
});

test('cleanWindow clamps numbers and rejects bad windows', () => {
  const w = cleanWindow({
    start: '2026-12-03T11:00:00Z', end: '2026-12-03T11:05:00Z', deviceId: ' d1 ', activeSec: 9999, inputs: -5, nonMoveInputs: 10,
    intervals: { count: 'x', meanMs: 1e9, cvPct: -1, modeShare: 7 }, cursor: { moves: 3, distinct: 5000, spanPx: 10.6, revisitShare: 0.5 },
    foregroundChanges: 1, distinctApps: 2, topApp: 'C:\\Program Files\\Zoom\\Zoom.EXE', jigglers: ['MouseJiggler.exe', 'mousejiggler', ''], locked: 'yes',
  }, NOW)!;
  assert.equal(w.deviceId, 'd1');
  assert.equal(w.activeSec, 300);
  assert.equal(w.inputs, 0);
  assert.equal(w.nonMoveInputs, 0);
  assert.deepEqual(w.intervals, { count: 0, meanMs: 300000, cvPct: 0, modeShare: 1 });
  assert.equal(w.cursor.distinct, 1000);
  assert.equal(w.cursor.spanPx, 11);
  assert.equal(w.topApp, 'zoom');
  assert.deepEqual(w.jigglers, ['mousejiggler']);
  assert.equal(w.locked, false);

  assert.equal(cleanWindow({ start: '2026-11-29T11:00:00Z', end: '2026-11-29T11:05:00Z' }, NOW), null, 'older than 3 days');
  assert.equal(cleanWindow({ start: '2026-12-03T12:10:00Z', end: '2026-12-03T12:15:00Z' }, NOW), null, 'in the future');
  assert.ok(cleanWindow({ start: '2026-12-03T12:00:00Z', end: '2026-12-03T12:05:00Z' }, NOW), 'within 10 minutes of now');
  assert.equal(cleanWindow({ start: '2026-12-03T10:00:00Z', end: '2026-12-03T10:16:00Z' }, NOW), null, 'longer than 15 minutes');
  assert.equal(cleanWindow({ start: '2026-12-03T10:05:00Z', end: '2026-12-03T10:00:00Z' }, NOW), null, 'end before start');
  assert.equal(cleanWindow({ start: 'nope', end: '2026-12-03T10:00:00Z' }, NOW), null);
  assert.equal(cleanWindow(null, NOW), null);
});

test('cleanSettings validates threshold and the jiggler list', () => {
  assert.deepEqual(cleanSettings({ threshold: 70, ignoreCalls: false, jigglerProcesses: [' Mouse Jiggler.exe ', 'mouse jiggler', 'TinyTask'] }),
    { threshold: 70, ignoreCalls: false, jigglerProcesses: ['mouse jiggler', 'tinytask'] });
  assert.equal(typeof cleanSettings({ threshold: 49 }), 'string');
  assert.equal(typeof cleanSettings({ threshold: 100 }), 'string');
  assert.equal(typeof cleanSettings({ jigglerProcesses: Array.from({ length: 51 }, (_, i) => `p${i}`) }), 'string');
});

test('runs: consecutive suspicious windows group; a clean window or a gap splits them', () => {
  const ws = [
    scored(jiggle('2026-12-03T10:00:00Z')),
    scored(jiggle('2026-12-03T10:05:00Z')),
    scored(jiggle('2026-12-03T10:10:30Z')),        // 30 s gap: same run
    scored(win('2026-12-03T10:15:30Z')),           // clean: ends the run
    scored(jiggle('2026-12-03T10:20:30Z')),
    scored(jiggle('2026-12-03T10:32:00Z')),        // 6.5 min gap: new run
  ];
  const runs = suspiciousRuns(ws, 80);
  assert.deepEqual(runs.map((r) => r.length), [3, 1, 1]);
  assert.equal(runQualifies(runs[0]), true);
  assert.equal(runQualifies(runs[1]), false, 'one window alone is not enough');
  assert.equal(runQualifies([scored(win('2026-12-03T10:00:00Z', { jigglers: ['mousejiggler'] }))]), true, 'jiggler app alone is');
});

test('summary: jiggler pattern over 50 minutes', () => {
  const run = Array.from({ length: 10 }, (_, i) => scored(jiggle(new Date(Date.parse('2026-12-03T10:00:00Z') + i * 300_000).toISOString(), {
    cursor: { moves: 5, distinct: 2, spanPx: 2, revisitShare: 0.5 },
  })));
  assert.equal(summarize(run), 'Input every 59.0 s with 0.4% variation for 50 minutes, cursor stayed within 2 px, no keyboard or clicks, no window changes');
  const ev = buildEvidence(run);
  assert.equal(ev.windowCount, 10);
  assert.equal(ev.durationMin, 50);
  assert.deepEqual(ev.rules.map((r) => r.signal), ['identical_intervals', 'repeating_interval', 'tiny_cursor_moves', 'no_window_changes']);
});

test('summary: known jiggler app', () => {
  const run = [scored(win('2026-12-03T10:00:00Z', { jigglers: ['mousejiggler'] }))];
  assert.equal(summarize(run), 'Known jiggler app running: mousejiggler');
  const both = [scored(jiggle('2026-12-03T10:00:00Z', { jigglers: ['mousejiggler'] })), scored(jiggle('2026-12-03T10:05:00Z'))];
  assert.match(summarize(both), /^Known jiggler app running: mousejiggler; input every 59\.0 s with 0\.4% variation for 10 minutes/);
});

test('summary: auto-clicker', () => {
  const ac = (start: string) => scored(win(start, {
    inputs: 300, nonMoveInputs: 300, intervals: { count: 299, meanMs: 1000, cvPct: 1.2, modeShare: 0.97 },
    cursor: { moves: 0, distinct: 1, spanPx: 0, revisitShare: 0 }, foregroundChanges: 2,
  }));
  assert.equal(summarize([ac('2026-12-03T10:00:00Z'), ac('2026-12-03T10:05:00Z')]),
    'Clicks or key presses every 1.0 s with 1.2% variation and no mouse movement for 10 minutes');
});
