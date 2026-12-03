// Offline tests for the tenant context: two workspaces in different zones,
// interleaved concurrently, never see each other's shift or settings.
// No database (the settings loader is stubbed), no network.
// Run: npx --yes tsx --tsconfig tsconfig.json --test lib/tenant-context.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_WORKSPACE_ID, bindWorkspace, currentWorkspaceId, hasTenantContext, runWithWorkspace, tenantRoute } from './tenant-context';
import { DEFAULT_WORKSPACE_ID as JOBS_DEFAULT_WORKSPACE_ID } from './workforce-jobs';
import * as S from './shifts';
import {
  SETTINGS_DEFAULTS, clearAllSettingsCache, getSettings, invalidateSettingsCache, setSettingsLoaderForTests,
  type WorkspaceSettings,
} from './settings';

const WS_A = 'aaaaaaaa-0000-0000-0000-00000000000a';
const WS_B = 'bbbbbbbb-0000-0000-0000-00000000000b';

const settingsFor = (ws: string): WorkspaceSettings => ws === WS_A
  ? {
      ...SETTINGS_DEFAULTS, migrated: true, companyName: 'A Co', timezone: 'Asia/Karachi', shiftStart: '16:00', shiftEnd: '07:00',
      workDays: [1, 2, 3, 4, 5], weekStart: 1,
      zoneHistory: [
        { effectiveFrom: '2000-01-01', timeZone: 'Asia/Karachi', dayStart: '16:00', dayEnd: '07:00' },
      ],
    }
  : {
      ...SETTINGS_DEFAULTS, migrated: true, companyName: 'B Co', timezone: 'America/New_York', shiftStart: '09:00', shiftEnd: '17:00',
      workDays: [0, 1, 2, 3, 4], weekStart: 0,
      zoneHistory: [
        { effectiveFrom: '2000-01-01', timeZone: 'Europe/London', dayStart: '08:00', dayEnd: '16:00' },
        { effectiveFrom: '2026-12-01', timeZone: 'America/New_York', dayStart: '09:00', dayEnd: '17:00' },
      ],
    };

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
let loads: string[] = [];

test.beforeEach(() => {
  loads = [];
  clearAllSettingsCache();
  S.clearWorkspaceShifts();
  // The loader runs inside the caller's tenant context; it yields so the two
  // workspaces' loads overlap.
  setSettingsLoaderForTests(async () => {
    const ws = currentWorkspaceId();
    loads.push(ws);
    await tick(ws === WS_A ? 15 : 5);
    return settingsFor(ws);
  });
});

test.after(() => setSettingsLoaderForTests(null));

test('default workspace without a context; same id as workforce-jobs', async () => {
  assert.equal(DEFAULT_WORKSPACE_ID, JOBS_DEFAULT_WORKSPACE_ID);
  assert.equal(currentWorkspaceId(), DEFAULT_WORKSPACE_ID);
  assert.equal(hasTenantContext(), false);
  await runWithWorkspace(WS_A, async () => {
    assert.equal(hasTenantContext(), true);
    await tick();
    assert.equal(currentWorkspaceId(), WS_A);
  });
  assert.equal(currentWorkspaceId(), DEFAULT_WORKSPACE_ID);
  // Nothing loaded: the UTC 24-hour fallback, never a hard-coded zone.
  assert.equal(S.workspaceTimeZone(), 'UTC');
  assert.equal(S.getTimelineWindowForDate('2026-12-10').startIso, '2026-12-10T00:00:00.000Z');
});

test('two workspaces interleaved concurrently each see their own zone, history and settings', async () => {
  const run = (ws: string) => runWithWorkspace(ws, async () => {
    const seen: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 5; i++) {
      const s = await getSettings();
      await tick(i % 2 ? 1 : 3);
      seen.push({
        ws: currentWorkspaceId(),
        company: s.companyName,
        zone: S.workspaceTimeZone(),
        rule: S.dayRule('2026-11-15'),
        win: S.getTimelineWindowForDate('2026-12-10').startIso,
        hours: S.windowHours(),
        weekStart: S.weekStartDate('2026-12-10'),
        sundayWork: S.isWorkDay('2026-12-13'),
        shiftDate: S.currentShiftDate(new Date('2026-12-11T01:00:00Z')),
      });
      await tick();
    }
    return seen;
  });

  const [a, b] = await Promise.all([run(WS_A), run(WS_B)]);

  for (const r of a) {
    assert.deepEqual(r, {
      ws: WS_A, company: 'A Co', zone: 'Asia/Karachi',
      rule: { timeZone: 'Asia/Karachi', start: '16:00', end: '07:00' },
      win: '2026-12-10T11:00:00.000Z', // 16:00 Karachi
      hours: 15,
      weekStart: '2026-12-07',          // Monday week
      sundayWork: false,
      shiftDate: '2026-12-10',          // 06:00 Karachi, still the 10th's window
    });
  }
  for (const r of b) {
    assert.deepEqual(r, {
      ws: WS_B, company: 'B Co', zone: 'America/New_York',
      rule: { timeZone: 'Europe/London', start: '08:00', end: '16:00' }, // history before 1 Dec
      win: '2026-12-10T14:00:00.000Z', // 09:00 New York
      hours: 8,
      weekStart: '2026-12-06',          // Sunday week
      sundayWork: true,
      shiftDate: '2026-12-10',          // 20:00 New York on the 10th
    });
  }
  // One DB load per workspace (30s TTL), each in its own context.
  assert.deepEqual([...loads].sort(), [WS_A, WS_B].sort());
  // Outside any context: the default workspace, untouched by A or B.
  assert.equal(S.workspaceTimeZone(), 'UTC');
});

test('settings invalidation clears only the current workspace', async () => {
  await runWithWorkspace(WS_A, () => getSettings());
  await runWithWorkspace(WS_B, () => getSettings());
  assert.equal(loads.length, 2);
  await runWithWorkspace(WS_A, async () => invalidateSettingsCache());
  await runWithWorkspace(WS_A, () => getSettings());
  await runWithWorkspace(WS_B, () => getSettings());
  assert.deepEqual(loads, [WS_A, WS_B, WS_A]);
  assert.equal((await runWithWorkspace(WS_B, () => getSettings())).companyName, 'B Co');
});

test('a shift written in one workspace does not leak to another', () => {
  runWithWorkspace(WS_A, () => S.setWorkspaceShift({ timezone: 'Asia/Dubai', shiftStart: '10:00', shiftEnd: '18:00', zoneHistory: [] }));
  runWithWorkspace(WS_B, () => {
    assert.equal(S.workspaceTimeZone(), 'UTC');
    assert.equal(S.workspaceShiftStart(), '00:00');
  });
  runWithWorkspace(WS_A, () => {
    assert.equal(S.workspaceTimeZone(), 'Asia/Dubai');
    assert.equal(S.workspaceShiftStart(), '10:00');
    assert.equal(S.shiftSpan('2026-12-10', '10:00', '18:00').start.toISOString(), '2026-12-10T06:00:00.000Z');
  });
});

// ── Phase 7.1: request binding (tenantRoute + bindWorkspace) ─────────────────

test('tenantRoute: an awaited auth helper binds the request, concurrently per request', async () => {
  // Mirrors requireAuth: an async helper that verifies the caller, then binds.
  const fakeAuth = async (ws: string) => { await tick(ws === WS_A ? 6 : 1); bindWorkspace(ws); return { ws }; };
  const handler = tenantRoute(async (ws: string) => {
    assert.equal(hasTenantContext(), false); // started, not yet bound
    await fakeAuth(ws);
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) { await tick(i % 2 ? 2 : 0); seen.push(currentWorkspaceId()); }
    const s = await getSettings();
    return { seen, company: s.companyName };
  });
  const [a, b] = await Promise.all([handler(WS_A), handler(WS_B)]);
  assert.deepEqual(a, { seen: [WS_A, WS_A, WS_A, WS_A], company: 'A Co' });
  assert.deepEqual(b, { seen: [WS_B, WS_B, WS_B, WS_B], company: 'B Co' });
});

test('bindWorkspace: same workspace twice is fine, a second workspace throws', async () => {
  await tenantRoute(async () => {
    bindWorkspace(WS_A);
    bindWorkspace(WS_A);
    assert.throws(() => bindWorkspace(WS_B), /Tenant mismatch/);
    assert.equal(currentWorkspaceId(), WS_A);
  })();
});

test('bindWorkspace: invalid ids are refused; outside tenantRoute it is a no-op', async () => {
  await tenantRoute(async () => {
    assert.throws(() => bindWorkspace('not-a-uuid'), /invalid workspace id/);
  })();
  bindWorkspace(WS_A); // no holder: ignored
  assert.equal(currentWorkspaceId(), DEFAULT_WORKSPACE_ID);
  assert.throws(() => runWithWorkspace('', () => 0), /needs a workspace id/);
});

test('tenantRoute: a nested handler reuses the outer request holder', async () => {
  const inner = tenantRoute(async () => currentWorkspaceId());
  const outer = tenantRoute(async () => { bindWorkspace(WS_B); return inner(); });
  assert.equal(await outer(), WS_B);
  // and an unbound request falls back to the default workspace
  assert.equal(await tenantRoute(async () => currentWorkspaceId())(), DEFAULT_WORKSPACE_ID);
});

test('response cache: same key, two workspaces, never shared; bump only clears the caller', async () => {
  const { cached, bumpCacheVersion } = await import('./cache');
  delete process.env.REDIS_URL; // in-process store only
  let calls = 0;
  const load = (label: string) => async () => { calls++; return label; };
  const asWs = (ws: string, fn: () => Promise<unknown>) => tenantRoute(async () => { bindWorkspace(ws); return fn(); })();
  assert.equal(await asWs(WS_A, () => cached('t7cache:list:manage', 60, load('A-list'))), 'A-list');
  assert.equal(await asWs(WS_B, () => cached('t7cache:list:manage', 60, load('B-list'))), 'B-list');
  assert.equal(await asWs(WS_A, () => cached('t7cache:list:manage', 60, load('A-again'))), 'A-list'); // A's own hit
  assert.equal(calls, 2);
  await asWs(WS_B, () => bumpCacheVersion('t7cache'));
  assert.equal(await asWs(WS_A, () => cached('t7cache:list:manage', 60, load('A-3'))), 'A-list'); // untouched
  assert.equal(await asWs(WS_B, () => cached('t7cache:list:manage', 60, load('B-2'))), 'B-2');    // reloaded
});

test('7.4: a claimed workspace header only passes when it matches the server-derived workspace', async () => {
  const { claimedWorkspaceMismatch } = await import('./platform-runtime');
  assert.equal(claimedWorkspaceMismatch(null, WS_A), false);             // old agents send nothing
  assert.equal(claimedWorkspaceMismatch('', WS_A), false);
  assert.equal(claimedWorkspaceMismatch(WS_A, WS_A), false);
  assert.equal(claimedWorkspaceMismatch(WS_A.toUpperCase(), WS_A), false);
  assert.equal(claimedWorkspaceMismatch(WS_B, WS_A), true);              // company-B account on a company-A computer
});

test('7.4: minimum agent version = platform setting, else env, else built-in floor', async () => {
  const { getMinimumSupportedAgentVersion } = await import('./agent-version');
  const prev = process.env.MIN_SUPPORTED_AGENT_VERSION;
  delete process.env.MIN_SUPPORTED_AGENT_VERSION;
  // No DATABASE_URL in this test: the platform value stays unset (defaults).
  assert.equal(getMinimumSupportedAgentVersion(), '1.1.6');
  process.env.MIN_SUPPORTED_AGENT_VERSION = 'v2.0.1';
  assert.equal(getMinimumSupportedAgentVersion(), '2.0.1');
  if (prev === undefined) delete process.env.MIN_SUPPORTED_AGENT_VERSION; else process.env.MIN_SUPPORTED_AGENT_VERSION = prev;
});
