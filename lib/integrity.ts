// Activity integrity (HourKeepr Phase 6): spot mouse jigglers, auto-clickers
// and scripted input from the input statistics the desktop app sends every
// ~5 minutes (POST /api/agent/input-stats). Pure functions only (no database),
// so they can be unit-tested; the routes do the storage.
//
// The desktop app never sends which keys were pressed, typed text or window
// titles: only counts, gap statistics, cursor geometry and process names.
//
// All explanations are plain, rule-based text. A flag is a prompt for a human
// to review; nothing here changes hours, pay or scores.
//
// SCORING RULES (per window, 0..100; see scoreWindow):
//   jiggler_process      a process from Settings' jiggler list is running       → score at least 90
//   identical_intervals  ≥ 6 gaps between inputs, variation (cv) < 2 %         → +60
//   regular_intervals    ≥ 6 gaps, cv < 6 % (and not identical)                → +35
//   repeating_interval   ≥ 6 gaps, ≥ 90 % of gaps within ±2 % of the same gap  → +20
//   tiny_cursor_moves    only cursor input (no keys/clicks/wheel), ≥ 5 moves,
//                        all inside a box with a diagonal < 25 px                → +30
//   cursor_loop          only cursor input, ≥ 5 moves, ≥ 80 % land on a spot
//                        the cursor already visited                             → +15
//   auto_clicker         ≥ 6 keys/clicks with no cursor movement at all and
//                        ≥ 6 gaps with cv < 5 %                                  → +45
//   no_window_changes    active ≥ 240 s, no keys/clicks, never switched window  → +15
// Caps (applied after adding up, before the jiggler floor):
//   natural input        cv ≥ 25 % and ≥ 10 keys/clicks → score at most 30
//   calls and meetings   "Ignore calls" on and the main app is a call app → at most 40
//   locked screen        score 0
// A person is flagged when consecutive windows (gap ≤ 6 min, none below the
// threshold in between) score at or above the threshold (Settings, default 80)
// for at least 2 windows (~10 min), or when any of them had a jiggler running.

/** Length the desktop app aims for; mirrors INPUT_WINDOW_SEC in lib/agent-insights.ts. */
export const WINDOW_SEC = 300;
/** Longest window accepted (seconds). */
export const MAX_WINDOW_SEC = 15 * 60;
/** Oldest window accepted. */
export const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** How far in the future a window may end (device clock drift). */
export const MAX_FUTURE_MS = 10 * 60 * 1000;
/** Windows further apart than this start a new run. */
export const MAX_GAP_MS = 6 * 60 * 1000;
/** Most windows accepted per request. */
export const MAX_WINDOWS_PER_POST = 50;

export const DEFAULT_THRESHOLD = 80;

export type IntegritySettings = { threshold: number; ignoreCalls: boolean; jigglerProcesses: string[] };

export const DEFAULT_SETTINGS: IntegritySettings = { threshold: DEFAULT_THRESHOLD, ignoreCalls: true, jigglerProcesses: [] };

export type InputWindow = {
  start: string;
  end: string;
  deviceId: string | null;
  activeSec: number;
  inputs: number;
  nonMoveInputs: number;
  intervals: { count: number; meanMs: number; cvPct: number; modeShare: number };
  cursor: { moves: number; distinct: number; spanPx: number; revisitShare: number };
  foregroundChanges: number;
  distinctApps: number;
  topApp: string | null;
  jigglers: string[];
  locked: boolean;
};

export type WindowScore = { score: number; signals: string[]; reasons: string[] };

export type ScoredWindow = { window: InputWindow; score: number; signals: string[] };

export type Signal =
  | 'jiggler_process' | 'identical_intervals' | 'regular_intervals' | 'repeating_interval'
  | 'tiny_cursor_moves' | 'cursor_loop' | 'auto_clicker' | 'no_window_changes';

/** Short, plain explanation of each rule ("Why this was flagged"). */
export const RULE_TEXT: Record<Signal, string> = {
  jiggler_process: 'A known mouse-jiggler or auto-clicker app was running',
  identical_intervals: 'The gaps between inputs were almost exactly the same length (under 2% variation)',
  regular_intervals: 'The gaps between inputs were unusually regular (under 6% variation)',
  repeating_interval: 'Nine in ten gaps between inputs were the same length',
  tiny_cursor_moves: 'Only tiny mouse movements, with no keyboard, clicks or scrolling',
  cursor_loop: 'The cursor kept returning to the same few spots',
  auto_clicker: 'Repeated clicks or key presses at a fixed rhythm with no mouse movement',
  no_window_changes: 'No switching between apps or windows while input continued',
};

export const SIGNAL_ORDER: Signal[] = [
  'jiggler_process', 'auto_clicker', 'identical_intervals', 'regular_intervals', 'repeating_interval',
  'tiny_cursor_moves', 'cursor_loop', 'no_window_changes',
];

/** Call and meeting apps (process names, lower case; matched as a substring of the main app). */
export const CALL_APPS = [
  'zoom', 'teams', 'ms-teams', 'msteams', 'webex', 'skype', 'slack', 'discord', 'gotomeeting', 'g2mstart',
  'bluejeans', 'ringcentral', 'whatsapp', 'telegram', 'signal', 'facetime', 'lync', 'jabber', 'meet',
  'dialpad', 'aircall', '3cx', 'zoiper', 'vonage', '8x8', 'five9', 'genesys', 'amazon connect', 'goto',
];

const LOCKED: WindowScore = { score: 0, signals: [], reasons: [] };

/* ---------- validation ---------- */

const num = (v: unknown, min: number, max: number, decimals = 0) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  const f = 10 ** decimals;
  return Math.min(max, Math.max(min, Math.round(n * f) / f));
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** Process name, lower case, no path, no ".exe", at most 80 characters. */
export const cleanProcessName = (v: unknown) => {
  const s = String(v ?? '').trim().toLowerCase().split(/[\\/]/).pop() || '';
  return s.replace(/\.exe$/, '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80);
};

/**
 * Validate one window from the desktop app and clamp every number. Returns
 * null when the window is unusable: bad dates, end before start, longer than
 * 15 minutes, older than 3 days or ending more than 10 minutes in the future.
 */
export function cleanWindow(raw: unknown, now = new Date()): InputWindow | null {
  const r = obj(raw);
  const start = new Date(String(r.start ?? ''));
  const end = new Date(String(r.end ?? ''));
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) return null;
  const durMs = end.getTime() - start.getTime();
  if (durMs <= 0 || durMs > MAX_WINDOW_SEC * 1000) return null;
  if (start.getTime() < now.getTime() - MAX_AGE_MS || end.getTime() > now.getTime() + MAX_FUTURE_MS) return null;
  const durSec = Math.ceil(durMs / 1000);
  // The app polls every 250 ms, so a window can't hold more than 4 events a second.
  const maxEvents = durSec * 4 + 10;
  const iv = obj(r.intervals);
  const cur = obj(r.cursor);
  const inputs = num(r.inputs, 0, maxEvents);
  const jigglers = Array.isArray(r.jigglers)
    ? [...new Set(r.jigglers.slice(0, 50).map(cleanProcessName).filter(Boolean))].slice(0, 20)
    : [];
  const deviceId = r.deviceId == null ? null : String(r.deviceId).trim().slice(0, 128) || null;
  const topApp = r.topApp == null ? null : cleanProcessName(r.topApp) || null;
  return {
    start: start.toISOString(),
    end: end.toISOString(),
    deviceId,
    activeSec: num(r.activeSec, 0, durSec),
    inputs,
    nonMoveInputs: num(r.nonMoveInputs, 0, inputs),
    intervals: {
      count: num(iv.count, 0, maxEvents),
      meanMs: num(iv.meanMs, 0, 300000, 1),
      cvPct: num(iv.cvPct, 0, 1000, 2),
      modeShare: num(iv.modeShare, 0, 1, 3),
    },
    cursor: {
      moves: num(cur.moves, 0, maxEvents),
      distinct: num(cur.distinct, 0, 1000),
      spanPx: num(cur.spanPx, 0, 100000),
      revisitShare: num(cur.revisitShare, 0, 1, 3),
    },
    foregroundChanges: num(r.foregroundChanges, 0, maxEvents),
    distinctApps: num(r.distinctApps, 0, 1000),
    topApp,
    jigglers,
    locked: r.locked === true,
  };
}

/** Clean Settings input: threshold 50..99, up to 50 lower-case trimmed process names. */
export function cleanSettings(raw: unknown, base: IntegritySettings = DEFAULT_SETTINGS): IntegritySettings | string {
  const r = obj(raw);
  const threshold = r.threshold === undefined ? base.threshold : Number(r.threshold);
  if (!Number.isInteger(threshold) || threshold < 50 || threshold > 99) return 'Sensitivity must be a whole number from 50 to 99';
  let jigglerProcesses = base.jigglerProcesses;
  if (r.jigglerProcesses !== undefined) {
    const list = Array.isArray(r.jigglerProcesses) ? r.jigglerProcesses : String(r.jigglerProcesses).split(/[\n,]/);
    jigglerProcesses = [...new Set(list.map(cleanProcessName).filter(Boolean))];
    if (jigglerProcesses.length > 50) return 'Keep the jiggler list to 50 names or fewer';
  }
  return { threshold, ignoreCalls: r.ignoreCalls === undefined ? base.ignoreCalls : r.ignoreCalls === true, jigglerProcesses };
}

/* ---------- scoring ---------- */

/**
 * A call/meeting app is in front. Short names (meet, goto, 3cx…) must be a whole
 * word of the process name ("ms-teams" → ms, teams; "WhatsApp.Root" → whatsapp, root)
 * so unrelated apps like "meetingnotes" or "gotoassist-installer" don't match by accident;
 * longer names may appear anywhere in it.
 */
export const isCallApp = (app: string | null | undefined) => {
  const a = String(app || '').toLowerCase().trim();
  if (!a) return false;
  const words = a.split(/[^a-z0-9]+/).filter(Boolean);
  return CALL_APPS.some((c) => a === c || words.includes(c) || (c.length >= 6 && a.includes(c)));
};

const pct = (v: number) => `${v.toFixed(1)}%`;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Score one window. Pure; see the rule table at the top of this file. */
export function scoreWindow(w: InputWindow, settings: IntegritySettings): WindowScore {
  if (w.locked) return LOCKED;
  const signals: string[] = [];
  const reasons: string[] = [];
  let score = 0;
  const add = (signal: Signal, points: number, reason: string) => { signals.push(signal); reasons.push(reason); score += points; };

  const known = new Set(settings.jigglerProcesses.map(cleanProcessName));
  const jigglers = w.jigglers.filter((j) => known.has(j));
  const iv = w.intervals;
  const gaps = iv.count >= 6;
  const onlyCursor = w.inputs > 0 && w.nonMoveInputs === 0;

  if (gaps && iv.cvPct < 2) add('identical_intervals', 60, `Input every ${secs(iv.meanMs)} with ${pct(iv.cvPct)} variation over ${iv.count} gaps`);
  else if (gaps && iv.cvPct < 6) add('regular_intervals', 35, `Input every ${secs(iv.meanMs)} with only ${pct(iv.cvPct)} variation over ${iv.count} gaps`);
  if (gaps && iv.modeShare >= 0.9) add('repeating_interval', 20, `${Math.round(iv.modeShare * 100)}% of gaps were the same length`);
  if (onlyCursor && w.cursor.moves >= 5 && w.cursor.spanPx < 25) add('tiny_cursor_moves', 30, `${w.cursor.moves} mouse moves, all within ${w.cursor.spanPx} px, and no keyboard or clicks`);
  if (onlyCursor && w.cursor.moves >= 5 && w.cursor.revisitShare >= 0.8) add('cursor_loop', 15, `${Math.round(w.cursor.revisitShare * 100)}% of mouse moves landed on a spot already visited`);
  if (w.nonMoveInputs >= 6 && w.cursor.moves === 0 && gaps && iv.cvPct < 5) add('auto_clicker', 45, `${w.nonMoveInputs} clicks or key presses with no mouse movement, ${pct(iv.cvPct)} variation`);
  if (w.foregroundChanges === 0 && w.activeSec >= 240 && w.nonMoveInputs === 0 && w.inputs > 0) add('no_window_changes', 15, `Active for ${w.activeSec} s without switching app or window`);

  score = Math.min(100, score);
  // Natural, varied typing or clicking: whatever else matched, it looks human.
  if (iv.cvPct >= 25 && w.nonMoveInputs >= 10) score = Math.min(score, 30);
  if (settings.ignoreCalls && isCallApp(w.topApp)) score = Math.min(score, 40);
  if (jigglers.length) {
    signals.unshift('jiggler_process');
    reasons.unshift(`Known jiggler app running: ${jigglers.join(', ')}`);
    score = Math.max(score, 90);
  }
  return { score, signals, reasons };
}

/* ---------- runs, summary and evidence ---------- */

const ms = (iso: string) => new Date(iso).getTime();

/**
 * Split time-ordered scored windows into runs of suspicious windows: each
 * window scores at or above the threshold and starts at most 6 minutes after
 * the previous one ended. Any window below the threshold ends a run.
 */
export function suspiciousRuns(windows: ScoredWindow[], threshold: number): ScoredWindow[][] {
  const sorted = [...windows].sort((a, b) => ms(a.window.start) - ms(b.window.start));
  const runs: ScoredWindow[][] = [];
  let cur: ScoredWindow[] = [];
  for (const w of sorted) {
    if (w.score < threshold) { if (cur.length) runs.push(cur); cur = []; continue; }
    const prev = cur[cur.length - 1];
    if (prev && ms(w.window.start) - ms(prev.window.end) > MAX_GAP_MS) { runs.push(cur); cur = []; }
    cur.push(w);
  }
  if (cur.length) runs.push(cur);
  return runs;
}

/** A run is worth a new flag: 2+ windows (~10 minutes), or a jiggler app was running. */
export const runQualifies = (run: ScoredWindow[]) =>
  run.length >= 2 || run.some((w) => w.signals.includes('jiggler_process'));

export const runMinutes = (run: ScoredWindow[]) =>
  run.length ? Math.max(1, Math.round((ms(run[run.length - 1].window.end) - ms(run[0].window.start)) / 60000)) : 0;

export const runConfidence = (run: ScoredWindow[]) =>
  run.length ? Math.round(run.reduce((s, w) => s + w.score, 0) / run.length) : 0;

/** Signals of a run, strongest first. */
export function runSignals(run: ScoredWindow[]): Signal[] {
  const seen = new Set(run.flatMap((w) => w.signals));
  return SIGNAL_ORDER.filter((s) => seen.has(s));
}

const minutesText = (m: number) => `${m} minute${m === 1 ? '' : 's'}`;

/**
 * One plain sentence from the strongest signals, e.g.
 * "Input every 59.0 s with 0.4% variation for 50 minutes, no keyboard or clicks, no window changes".
 */
export function summarize(run: ScoredWindow[]): string {
  if (!run.length) return 'Unusual input pattern';
  const signals = new Set(runSignals(run));
  const mins = runMinutes(run);
  const parts: string[] = [];
  const lead: string[] = [];

  if (signals.has('jiggler_process')) {
    const names = [...new Set(run.flatMap((w) => (w.signals.includes('jiggler_process') ? w.window.jigglers : [])))];
    lead.push(`Known jiggler app running: ${names.join(', ') || 'unknown'}`);
  }

  // Interval statistics, weighted by the number of gaps in each window.
  const withGaps = run.filter((w) => w.window.intervals.count > 0);
  const gapTotal = withGaps.reduce((s, w) => s + w.window.intervals.count, 0);
  const meanMs = gapTotal ? withGaps.reduce((s, w) => s + w.window.intervals.meanMs * w.window.intervals.count, 0) / gapTotal : 0;
  const cv = gapTotal ? withGaps.reduce((s, w) => s + w.window.intervals.cvPct * w.window.intervals.count, 0) / gapTotal : 0;
  const nonMove = run.reduce((s, w) => s + w.window.nonMoveInputs, 0);

  if (signals.has('auto_clicker')) parts.push(`Clicks or key presses every ${secs(meanMs)} with ${pct(cv)} variation and no mouse movement for ${minutesText(mins)}`);
  else if (signals.has('identical_intervals') || signals.has('regular_intervals') || signals.has('repeating_interval')) {
    parts.push(`Input every ${secs(meanMs)} with ${pct(cv)} variation for ${minutesText(mins)}`);
  } else if (signals.has('tiny_cursor_moves') || signals.has('cursor_loop')) {
    parts.push(`Only small, repeating mouse movements for ${minutesText(mins)}`);
  }
  if (signals.has('tiny_cursor_moves')) {
    const span = Math.max(...run.map((w) => w.window.cursor.spanPx));
    parts.push(`cursor stayed within ${span} px`);
  } else if (signals.has('cursor_loop')) parts.push('cursor kept returning to the same spots');
  if (!signals.has('auto_clicker') && nonMove === 0 && parts.length) parts.push('no keyboard or clicks');
  if (signals.has('no_window_changes')) parts.push('no window changes');

  const tail = parts.join(', ');
  const sentence = lead.length ? (tail ? `${lead[0]}; ${tail.charAt(0).toLowerCase()}${tail.slice(1)}` : lead[0]) : tail;
  return sentence || `Unusual input pattern for ${minutesText(mins)}`;
}

export type EvidenceWindow = {
  start: string; end: string; score: number; signals: string[];
  activeSec: number; inputs: number; nonMoveInputs: number;
  intervals: InputWindow['intervals']; cursor: InputWindow['cursor'];
  foregroundChanges: number; distinctApps: number; topApp: string | null; jigglers: string[];
};
export type Evidence = {
  windows: EvidenceWindow[];
  rules: Array<{ signal: Signal; text: string; windows: number }>;
  durationMin: number;
  windowCount: number;
  /** Windows left out of `windows` to keep the row small (the longest runs). */
  omittedWindows: number;
  asks?: Array<{ at: string; by: string | null; byName: string | null }>;
};

/** Most windows kept in a flag's evidence (the earliest and latest are kept). */
export const EVIDENCE_WINDOWS = 72;

export function buildEvidence(run: ScoredWindow[]): Evidence {
  const all = [...run].sort((a, b) => ms(a.window.start) - ms(b.window.start));
  const keep = all.length > EVIDENCE_WINDOWS
    ? [...all.slice(0, EVIDENCE_WINDOWS / 2), ...all.slice(all.length - EVIDENCE_WINDOWS / 2)]
    : all;
  return {
    windows: keep.map(({ window: w, score, signals }) => ({
      start: w.start, end: w.end, score, signals,
      activeSec: w.activeSec, inputs: w.inputs, nonMoveInputs: w.nonMoveInputs,
      intervals: w.intervals, cursor: w.cursor,
      foregroundChanges: w.foregroundChanges, distinctApps: w.distinctApps, topApp: w.topApp, jigglers: w.jigglers,
    })),
    rules: runSignals(all).map((signal) => ({ signal, text: RULE_TEXT[signal], windows: all.filter((w) => w.signals.includes(signal)).length })),
    durationMin: runMinutes(all),
    windowCount: all.length,
    omittedWindows: all.length - keep.length,
  };
}

/** Rebuild a stored window (input_windows row) for evidence and run detection. */
export function storedWindow(row: { window_start: Date | string; window_end: Date | string; device_id?: string | null; stats?: unknown; score?: number; signals?: string[] | null }): ScoredWindow {
  const s = obj(row.stats);
  const iv = obj(s.intervals);
  const cur = obj(s.cursor);
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    window: {
      start: new Date(row.window_start).toISOString(),
      end: new Date(row.window_end).toISOString(),
      deviceId: row.device_id ?? null,
      activeSec: n(s.activeSec), inputs: n(s.inputs), nonMoveInputs: n(s.nonMoveInputs),
      intervals: { count: n(iv.count), meanMs: n(iv.meanMs), cvPct: n(iv.cvPct), modeShare: n(iv.modeShare) },
      cursor: { moves: n(cur.moves), distinct: n(cur.distinct), spanPx: n(cur.spanPx), revisitShare: n(cur.revisitShare) },
      foregroundChanges: n(s.foregroundChanges), distinctApps: n(s.distinctApps),
      topApp: s.topApp ? String(s.topApp) : null,
      jigglers: Array.isArray(s.jigglers) ? s.jigglers.map(String) : [],
      locked: s.locked === true,
    },
    score: n(row.score),
    signals: Array.isArray(row.signals) ? row.signals.map(String) : [],
  };
}

/** The stats column of input_windows: the window without its times and device. */
export const windowStats = (w: InputWindow) => ({
  activeSec: w.activeSec, inputs: w.inputs, nonMoveInputs: w.nonMoveInputs, intervals: w.intervals, cursor: w.cursor,
  foregroundChanges: w.foregroundChanges, distinctApps: w.distinctApps, topApp: w.topApp, jigglers: w.jigglers, locked: w.locked,
});
