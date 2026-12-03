// Offline unit tests for resolveShift, the workspace day history, the setup
// flow helpers and the background-job schedule. No database, no network.
// Run: npx tsx --test tests/shift-timezones.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { localOf, resolveShift, shiftDateFor, spanOf, dstChanges, type ShiftContext, type Template } from '../lib/shift-resolve';
import { clientHoursSentence, regionWorkDays, regionWeekStart, suggestReportDay, weekPreview, zoneLabel, upcomingDst } from '../lib/working-hours';
import { dueDates, pendingRuns } from '../lib/job-schedule';
import { boundariesPassed } from '../lib/workforce-jobs';
import * as S from '../lib/shifts';
import { fmtSpan, weekStartOf } from '../lib/format';

const iso = (d: Date | null) => d?.toISOString();
const tpl = (id: string, timeZone: string, start: string, end: string, workDays = [1, 2, 3, 4, 5], from = '2000-01-01'): Template =>
  ({ id, name: id, timeZone, versions: [{ effectiveFrom: from, start, end, workDays }] });
const ctxWith = (workspaceZone: string, templates: Template[], assignments: ShiftContext['assignments'], extra: Partial<ShiftContext> = {}): ShiftContext => ({
  zones: [{ effectiveFrom: '2000-01-01', timeZone: workspaceZone, dayStart: '00:00', dayEnd: '00:00' }],
  defaultHours: { start: '09:00', end: '17:00', workDays: [1, 2, 3, 4, 5] },
  templates: new Map(templates.map((t) => [t.id, t])),
  assignments,
  ...extra,
});

test('UK day shift in Europe/London across both British clock changes', () => {
  const ctx = ctxWith('Europe/London', [tpl('uk', 'Europe/London', '09:00', '17:00')], [{ templateId: 'uk', everyone: true, effectiveFrom: '2000-01-01' }]);
  const p = { id: 'a' };
  // Winter (GMT): 09:00 local = 09:00Z.
  assert.equal(iso(resolveShift(ctx, p, '2026-03-27').startUtc), '2026-03-27T09:00:00.000Z');
  // Clocks go forward Sun 29 Mar 2026: Monday is BST, 09:00 local = 08:00Z.
  assert.equal(iso(resolveShift(ctx, p, '2026-03-30').startUtc), '2026-03-30T08:00:00.000Z');
  // Clocks go back Sun 25 Oct 2026: Friday before is BST, Monday after is GMT.
  assert.equal(iso(resolveShift(ctx, p, '2026-10-23').startUtc), '2026-10-23T08:00:00.000Z');
  assert.equal(iso(resolveShift(ctx, p, '2026-10-26').startUtc), '2026-10-26T09:00:00.000Z');
  // The weekend in between is off; the shift is always 8 hours.
  assert.equal(resolveShift(ctx, p, '2026-03-29').kind, 'off');
  const s = resolveShift(ctx, p, '2026-03-30');
  assert.equal((s.endUtc!.getTime() - s.startUtc!.getTime()) / 3_600_000, 8);
  assert.equal(s.source, 'workspace-template');
});

test('Dubai company, Sunday–Thursday week, no daylight saving', () => {
  const ctx = ctxWith('Asia/Dubai', [tpl('dxb', 'Asia/Dubai', '09:00', '18:00', [0, 1, 2, 3, 4])], [{ templateId: 'dxb', everyone: true, effectiveFrom: '2000-01-01' }]);
  const p = { id: 'a' };
  assert.equal(resolveShift(ctx, p, '2026-01-04').kind, 'shift'); // Sunday
  assert.equal(resolveShift(ctx, p, '2026-01-09').kind, 'off');   // Friday
  assert.equal(resolveShift(ctx, p, '2026-01-10').kind, 'off');   // Saturday
  assert.equal(iso(resolveShift(ctx, p, '2026-01-04').startUtc), '2026-01-04T05:00:00.000Z');
  assert.equal(iso(resolveShift(ctx, p, '2026-07-05').startUtc), '2026-07-05T05:00:00.000Z'); // same offset in July
  assert.deepEqual(dstChanges('Asia/Dubai', new Date('2026-01-01T00:00:00Z'), 365), []);
  assert.deepEqual(regionWorkDays('Asia/Riyadh'), [0, 1, 2, 3, 4]);
  assert.equal(regionWeekStart('Asia/Riyadh'), 6);
});

test('Pakistan team on US Eastern 9–5, January and July', () => {
  const ctx = ctxWith('Asia/Karachi', [tpl('us', 'America/New_York', '09:00', '17:00')], [{ templateId: 'us', everyone: true, effectiveFrom: '2000-01-01' }]);
  const p = { id: 'a', timeZone: 'Asia/Karachi' };
  const jan = resolveShift(ctx, p, '2026-01-14'); // Wednesday
  assert.equal(jan.timeZone, 'America/New_York');
  assert.equal(jan.personZone, 'Asia/Karachi');
  assert.equal(iso(jan.startUtc), '2026-01-14T14:00:00.000Z');
  assert.deepEqual(localOf(jan.startUtc!, 'Asia/Karachi'), { date: '2026-01-14', minutes: 19 * 60 }); // 7:00 PM Karachi
  assert.deepEqual(localOf(jan.endUtc!, 'Asia/Karachi'), { date: '2026-01-15', minutes: 3 * 60 });   // 3:00 AM next day
  const jul = resolveShift(ctx, p, '2026-07-15');
  assert.deepEqual(localOf(jul.startUtc!, 'Asia/Karachi'), { date: '2026-07-15', minutes: 18 * 60 }); // 6:00 PM in summer
  assert.equal(clientHoursSentence('America/New_York', '09:00', '17:00', 'Asia/Karachi', false, 2026),
    'Your team works 7:00 PM – 3:00 AM (next day) in Karachi. Changes to 6:00 PM in summer.');
  assert.equal(fmtSpan(jan.startUtc!, jan.endUtc!, 'Asia/Karachi'), '7:00 PM – 3:00 AM +1');
});

test('Philippines team on US Pacific 9–5: starts on the client date, finishes the next calendar day in Manila', () => {
  const ctx = ctxWith('Asia/Manila', [tpl('pt', 'America/Los_Angeles', '09:00', '17:00')], [{ templateId: 'pt', everyone: true, effectiveFrom: '2000-01-01' }]);
  const s = resolveShift(ctx, { id: 'a', timeZone: 'Asia/Manila' }, '2026-01-12'); // Monday in LA
  assert.equal(s.date, '2026-01-12');
  assert.equal(s.kind, 'shift');
  assert.deepEqual(localOf(s.startUtc!, 'Asia/Manila'), { date: '2026-01-13', minutes: 60 });     // 1:00 AM Tue in Manila
  assert.deepEqual(localOf(s.endUtc!, 'Asia/Manila'), { date: '2026-01-13', minutes: 9 * 60 });   // 9:00 AM Tue
  assert.equal(fmtSpan(s.startUtc!, s.endUtc!, 'Asia/Manila', {}, s.date), '1:00 AM +1 – 9:00 AM +1');
});

test('New Zealand team on US Pacific: the shift date follows the template zone', () => {
  const ctx = ctxWith('Pacific/Auckland', [tpl('pt', 'America/Los_Angeles', '09:00', '17:00')], [{ templateId: 'pt', everyone: true, effectiveFrom: '2000-01-01' }]);
  const p = { id: 'a', timeZone: 'Pacific/Auckland' };
  const fri = resolveShift(ctx, p, '2026-01-16'); // Friday in LA
  assert.equal(fri.kind, 'shift');
  assert.equal(localOf(fri.startUtc!, 'Pacific/Auckland').date, '2026-01-17'); // already Saturday in Auckland
  assert.equal(resolveShift(ctx, p, '2026-01-17').kind, 'off'); // Saturday in LA is off
  // A moment on Saturday morning in Auckland belongs to Friday's shift date (template zone).
  assert.equal(shiftDateFor(new Date('2026-01-16T20:00:00Z'), 'America/Los_Angeles', '09:00', '17:00'), '2026-01-16');
});

test('US company with staff in two US zones', () => {
  const ctx = ctxWith('America/New_York',
    [tpl('ny', 'America/New_York', '09:00', '17:00'), tpl('chi', 'America/Chicago', '09:00', '17:00')],
    [{ templateId: 'ny', everyone: true, effectiveFrom: '2000-01-01' }, { templateId: 'chi', departmentId: 'chicago', effectiveFrom: '2000-01-01' }],
    { departmentZones: new Map([['chicago', 'America/Chicago']]) });
  const ny = resolveShift(ctx, { id: 'n' }, '2026-01-14');
  const chi = resolveShift(ctx, { id: 'c', departmentId: 'chicago' }, '2026-01-14');
  assert.equal(iso(ny.startUtc), '2026-01-14T14:00:00.000Z');
  assert.equal(iso(chi.startUtc), '2026-01-14T15:00:00.000Z');
  assert.equal(chi.source, 'team-template');
  assert.equal(chi.personZone, 'America/Chicago');
  assert.equal(ny.personZone, 'America/New_York');
});

test('precedence: day change > person template > weekly > team > everyone > workspace', () => {
  const ctx = ctxWith('UTC',
    [tpl('all', 'UTC', '08:00', '16:00'), tpl('team', 'UTC', '10:00', '18:00'), tpl('me', 'UTC', '12:00', '20:00')],
    [{ templateId: 'all', everyone: true, effectiveFrom: '2000-01-01' }, { templateId: 'team', departmentId: 't', effectiveFrom: '2000-01-01' }]);
  const d = '2026-01-14';
  assert.equal(resolveShift(ctx, { id: 'x' }, d).start, '08:00');
  assert.equal(resolveShift(ctx, { id: 'x', departmentId: 't' }, d).start, '10:00');
  assert.equal(resolveShift(ctx, { id: 'x', departmentId: 't', weekly: [{ day: 3, start: '11:00', end: '19:00' }] }, d).start, '11:00');
  ctx.assignments.push({ templateId: 'me', employeeId: 'x', effectiveFrom: '2026-01-01' });
  assert.equal(resolveShift(ctx, { id: 'x', departmentId: 't', weekly: [{ day: 3, start: '11:00', end: '19:00' }] }, d).start, '12:00');
  assert.equal(resolveShift(ctx, { id: 'x' }, '2025-12-31').start, '08:00'); // person template not yet in force
  const leave = resolveShift(ctx, { id: 'x', changes: new Map([[d, { kind: 'leave', start: null, end: null }]]) }, d);
  assert.equal(leave.kind, 'leave');
  assert.equal(leave.source, 'day');
  // Template versions: new hours from a date, history kept.
  ctx.templates.get('all')!.versions.push({ effectiveFrom: '2026-02-01', start: '07:00', end: '15:00', workDays: [1, 2, 3, 4, 5] });
  assert.equal(resolveShift(ctx, { id: 'y' }, '2026-01-30').start, '08:00');
  assert.equal(resolveShift(ctx, { id: 'y' }, '2026-02-02').start, '07:00');
  // Nothing assigned and no workspace set up: UTC fallback.
  const bare = resolveShift({ zones: [], defaultHours: { start: '09:00', end: '17:00', workDays: [1, 2, 3, 4, 5] }, templates: new Map(), assignments: [] }, { id: 'z' }, d);
  assert.equal(bare.timeZone, 'UTC');
  assert.equal(iso(bare.startUtc), '2026-01-14T09:00:00.000Z');
});

test('changing the workspace time zone halfway through a month leaves past days unchanged', () => {
  S.setWorkspaceShift({
    timezone: 'Asia/Dubai', shiftStart: '00:00', shiftEnd: '00:00',
    zoneHistory: [
      { effectiveFrom: '2000-01-01', timeZone: 'Asia/Karachi', dayStart: '16:00', dayEnd: '07:00' },
      { effectiveFrom: '2026-12-14', timeZone: 'Asia/Dubai', dayStart: '00:00', dayEnd: '00:00' },
    ],
  });
  const before = S.getTimelineWindowForDate('2026-12-10');
  assert.equal(before.startIso, '2026-12-10T11:00:00.000Z'); // 16:00 Karachi
  assert.equal(before.endIso, '2026-12-11T02:00:00.000Z');   // 07:00 Karachi
  const after = S.getTimelineWindowForDate('2026-12-20');
  assert.equal(after.startIso, '2026-12-19T20:00:00.000Z');  // 00:00 Dubai
  assert.equal(after.endIso, '2026-12-20T20:00:00.000Z');
  assert.equal(S.windowHours('2026-12-10'), 15);
  assert.equal(S.windowHours('2026-12-20'), 24);
  assert.equal(S.currentShiftDate(new Date('2026-12-11T01:00:00Z')), '2026-12-10'); // 06:00 Karachi, still the 10th
  assert.equal(S.currentShiftDate(new Date('2026-12-20T21:00:00Z')), '2026-12-21'); // 01:00 Dubai on the 21st
  assert.equal(S.getTimelineAutoCheckoutCutoffForDate('2026-12-10').toISOString(), '2026-12-11T03:00:00.000Z');
  // Reset to the UTC fallback for the other tests.
  S.setWorkspaceShift({ timezone: 'UTC', shiftStart: '00:00', shiftEnd: '00:00', zoneHistory: [] });
});

test('background jobs across both daylight-saving changes: nothing twice, nothing skipped', () => {
  // A job at 01:30 London: skipped by the spring jump (01:00→02:00) and repeated in autumn.
  for (const [from, to] of [['2026-03-27T00:00:00Z', '2026-04-01T00:00:00Z'], ['2026-10-22T00:00:00Z', '2026-10-28T00:00:00Z']]) {
    const done = new Set<string>();
    const runs: string[] = [];
    let last = new Date(from);
    for (let t = new Date(from).getTime() + 15 * 60_000; t <= new Date(to).getTime(); t += 15 * 60_000) {
      const now = new Date(t);
      for (const d of pendingRuns(last, now, '01:30', 'Europe/London', done)) { done.add(d); runs.push(d); }
      last = now;
    }
    const expected: string[] = [];
    for (let d = new Date(from); d < new Date(to); d = new Date(d.getTime() + 86_400_000)) expected.push(d.toISOString().slice(0, 10));
    assert.deepEqual(runs, expected.filter((d) => d !== expected[0] || new Date(`${d}T01:30:00Z`) > new Date(from)), `${from}: ${runs.join(',')}`);
    assert.equal(new Set(runs).size, runs.length);
  }
  // A missed wake-up catches up on every passed date, oldest first.
  assert.deepEqual(dueDates(new Date('2026-03-28T00:00:00Z'), new Date('2026-03-31T12:00:00Z'), '01:30', 'Europe/London'), ['2026-03-28', '2026-03-29', '2026-03-30', '2026-03-31']);
  // Shift-date boundaries (auto check-out) with a US zone over the November change.
  S.setWorkspaceShift({ timezone: 'America/New_York', shiftStart: '06:00', shiftEnd: '02:00', zoneHistory: [] });
  const marks = new Set<string>();
  let count = 0;
  for (let t = Date.parse('2026-10-30T00:00:00Z'); t <= Date.parse('2026-11-04T00:00:00Z'); t += 15 * 60_000) {
    const now = new Date(t);
    for (const d of boundariesPassed(now, (x) => S.getTimelineAutoCheckoutCutoffForDate(x), S.currentShiftDate(now), 2)) {
      if (!marks.has(d)) { marks.add(d); count++; }
    }
  }
  assert.equal(count, marks.size);
  for (const d of ['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02']) assert.ok(marks.has(d), `missing ${d}`);
  S.setWorkspaceShift({ timezone: 'UTC', shiftStart: '00:00', shiftEnd: '00:00', zoneHistory: [] });
});

test('setup flow helpers', () => {
  assert.equal(zoneLabel('Asia/Karachi', new Date('2026-06-01T00:00:00Z')), 'Karachi — GMT+5');
  assert.equal(zoneLabel('America/New_York', new Date('2026-06-01T00:00:00Z')), 'New York — GMT−5, daylight time in summer');
  assert.deepEqual(regionWorkDays('Europe/London'), [1, 2, 3, 4, 5]);
  // Report day for a Karachi team on US Eastern: starts 4h before 7 PM, covers the shift + 2h.
  assert.deepEqual(suggestReportDay([{ start: '09:00', end: '17:00', zone: 'America/New_York' }], 'Asia/Karachi', '2026-01-14'), { dayStart: '15:00', dayEnd: '05:00' });
  const week = weekPreview('2026-01-12', '09:00', '17:00', 'America/New_York', [1, 2, 3, 4, 5], 'Asia/Karachi');
  assert.equal(week.filter((d) => !d.off).length, 5);
  const mon = week[0] as any;
  assert.equal(mon.company.startMin, 19 * 60);
  assert.equal(mon.company.nextDay, true);
  const dst = upcomingDst(['America/New_York', 'Asia/Karachi'], 8, new Date('2026-02-20T00:00:00Z'));
  assert.equal(dst.length, 1);
  assert.equal(dst[0].zone, 'America/New_York');
  assert.equal(dst[0].at.toISOString(), '2026-03-08T07:00:00.000Z');
  assert.equal(weekStartOf('2026-12-03', 1), '2026-11-30');
  assert.equal(weekStartOf('2026-12-03', 0), '2026-11-29');
  assert.equal(weekStartOf('2026-12-03', 6), '2026-11-28');
  // Overnight span in a zone, and a skipped DST time moves forward.
  const sp = spanOf('2026-03-08', '02:30', '10:30', 'America/New_York');
  assert.equal(sp.startUtc.toISOString(), '2026-03-08T07:30:00.000Z');
});

// ------------------------------------------------------------------ Follow client hours (Phase 5)

const nyClient = (from = '2026-01-01', versions?: Array<{ effectiveFrom: string; timeZone: string; start: string; end: string; workDays: number[] }>) => ({
  clientId: 'c1', name: 'Acme', from,
  versions: versions || [{ effectiveFrom: '2000-01-01', timeZone: 'America/New_York', start: '09:00', end: '17:00', workDays: [1, 2, 3, 4, 5] }],
});

test('follow client hours: Karachi agent on a New York client, winter and summer', () => {
  const ctx = ctxWith('Asia/Karachi', [tpl('pk', 'Asia/Karachi', '10:00', '18:00')], [{ templateId: 'pk', departmentId: 'd1', effectiveFrom: '2000-01-01' }]);
  const p = { id: 'a', departmentId: 'd1', timeZone: 'Asia/Karachi', clientHours: nyClient() };
  const jan = resolveShift(ctx, p, '2026-01-14'); // Wednesday, EST (UTC−5)
  assert.equal(jan.source, 'client');
  assert.equal(jan.clientId, 'c1');
  assert.equal(jan.clientName, 'Acme');
  assert.equal(jan.timeZone, 'America/New_York');
  assert.equal(jan.personZone, 'Asia/Karachi');
  assert.equal(iso(jan.startUtc), '2026-01-14T14:00:00.000Z'); // 7 PM in Karachi
  assert.equal(iso(jan.endUtc), '2026-01-14T22:00:00.000Z');   // 3 AM next day in Karachi
  assert.equal(jan.overnight, false); // not overnight in the client's zone
  assert.deepEqual(localOf(jan.endUtc!, 'Asia/Karachi'), { date: '2026-01-15', minutes: 3 * 60 });
  const jul = resolveShift(ctx, p, '2026-07-15'); // EDT (UTC−4): one hour earlier for Karachi
  assert.equal(iso(jul.startUtc), '2026-07-15T13:00:00.000Z');
  // Client weekend is off even though the team template would have them work.
  assert.equal(resolveShift(ctx, p, '2026-01-17').kind, 'off');
  assert.equal(resolveShift(ctx, p, '2026-01-17').source, 'client');
});

test('follow client hours: precedence between the person and the team', () => {
  const ctx = ctxWith('Asia/Karachi',
    [tpl('team', 'Asia/Karachi', '10:00', '18:00'), tpl('mine', 'Europe/London', '08:00', '16:00')],
    [{ templateId: 'team', departmentId: 'd1', effectiveFrom: '2000-01-01' }, { templateId: 'team', everyone: true, effectiveFrom: '2026-06-01' }]);
  const base = { id: 'a', departmentId: 'd1', clientHours: nyClient() };
  // Beats the team template and a later everyone template.
  assert.equal(resolveShift(ctx, base, '2026-07-01').source, 'client');
  // Loses to the person's own weekly schedule…
  const weekly = [{ day: 3, start: '11:00', end: '19:00' }];
  assert.equal(resolveShift(ctx, { ...base, weekly }, '2026-07-01').source, 'weekly');
  assert.equal(resolveShift(ctx, { ...base, weekly }, '2026-07-02').source, 'client'); // Thursday has no weekly entry
  // …and to a template assigned to the person.
  const ctx2 = { ...ctx, assignments: [...ctx.assignments, { templateId: 'mine', employeeId: 'a', effectiveFrom: '2026-01-01' }] };
  assert.equal(resolveShift(ctx2, base, '2026-07-01').source, 'person-template');
  // Before the person started following, the team/everyone rules apply (the later everyone template wins on 30 Jun).
  assert.equal(resolveShift(ctx, { ...base, clientHours: nyClient('2026-07-01') }, '2026-06-30').source, 'workspace-template');
  assert.equal(resolveShift(ctx, { ...base, clientHours: nyClient('2026-07-01') }, '2026-05-29').source, 'team-template');
  // No client: unchanged behaviour.
  assert.equal(resolveShift(ctx, { id: 'a', departmentId: 'd1' }, '2026-01-14').source, 'team-template');
});

test('follow client hours: versions, an invalid zone, and a day change', () => {
  const ctx = ctxWith('Asia/Karachi', [], []);
  const versions = [
    { effectiveFrom: '2000-01-01', timeZone: 'America/New_York', start: '09:00', end: '17:00', workDays: [1, 2, 3, 4, 5] },
    { effectiveFrom: '2026-03-02', timeZone: 'America/Chicago', start: '08:00', end: '16:30', workDays: [1, 2, 3, 4] },
  ];
  const p = { id: 'a', clientHours: nyClient('2026-01-01', versions) };
  // Past days keep the hours they had.
  assert.equal(iso(resolveShift(ctx, p, '2026-02-27').startUtc), '2026-02-27T14:00:00.000Z');
  const after = resolveShift(ctx, p, '2026-03-03'); // CST (UTC−6) until 8 Mar
  assert.equal(after.timeZone, 'America/Chicago');
  assert.equal(iso(after.startUtc), '2026-03-03T14:00:00.000Z');
  assert.equal(iso(after.endUtc), '2026-03-03T22:30:00.000Z');
  assert.equal(resolveShift(ctx, p, '2026-03-06').kind, 'off'); // Friday no longer a work day
  // A bad zone in the data is skipped (falls back to the workspace default).
  const bad = { id: 'a', clientHours: nyClient('2026-01-01', [{ effectiveFrom: '2000-01-01', timeZone: 'Mars/Base', start: '09:00', end: '17:00', workDays: [1, 2, 3, 4, 5] }]) };
  assert.equal(resolveShift(ctx, bad, '2026-01-14').source, 'workspace');
  // A one-day change without its own zone is read in the client's zone, and keeps the client.
  const changes = new Map([['2026-01-14', { kind: 'shift' as const, start: '12:00', end: '20:00' }]]);
  const day = resolveShift(ctx, { ...p, changes }, '2026-01-14');
  assert.equal(day.source, 'day');
  assert.equal(day.timeZone, 'America/New_York');
  assert.equal(day.clientName, 'Acme');
  assert.equal(iso(day.startUtc), '2026-01-14T17:00:00.000Z');
});
