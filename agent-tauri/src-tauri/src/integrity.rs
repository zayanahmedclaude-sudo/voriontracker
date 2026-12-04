//! Input-integrity statistics (Phase 6). When the workspace enables it and a
//! work session is active, a background thread polls GetLastInputInfo and
//! GetCursorPos every 250 ms (no hooks, no key state, no key data) and
//! reduces them to per-window aggregates aligned to wall-clock multiples of
//! `windowSec`. Only those aggregates are uploaded: never cursor
//! coordinates, window titles or anything typed.

use crate::agent::{Agent, Once};
use crate::platform::InputProbe;
use crate::state::Status;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

const ENDPOINT: &str = "/api/agent/input-stats";
const POLL_EVERY: Duration = Duration::from_millis(250);
/// Sleep between checks while disabled or without a work session.
const IDLE_POLL_EVERY: Duration = Duration::from_secs(2);
/// Lock state is a WTS query; checked every 4th poll (once a second).
const LOCK_CHECK_EVERY_POLLS: u32 = 4;
const DEFAULT_WINDOW_SEC: u64 = 300;
const MIN_GAP_MS: u32 = 250;
const MAX_GAP_MS: u32 = 300_000;
const MAX_GAPS: usize = 5_000;
const MAX_POSITIONS: usize = 1_000;
const MAX_APPS: usize = 200;
const MAX_JIGGLERS: usize = 20;
const MAX_PENDING_WINDOWS: usize = 24;
const MAX_WINDOWS_PER_REQUEST: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntegrityConfig {
    pub enabled: bool,
    /// Lower-case fragments of process names that indicate input simulators.
    pub jiggler_processes: Vec<String>,
    pub window_sec: u64,
}

impl Default for IntegrityConfig {
    fn default() -> Self { Self { enabled: false, jiggler_processes: Vec::new(), window_sec: DEFAULT_WINDOW_SEC } }
}

/// `integrity` from the policy bundle; missing or null means disabled.
pub fn parse_config(v: Option<&Value>) -> IntegrityConfig {
    let Some(v) = v.filter(|v| v.is_object()) else { return IntegrityConfig::default() };
    let mut jigglers: Vec<String> = v.get("jigglerProcesses").and_then(Value::as_array).map(|a| {
        a.iter().filter_map(Value::as_str).map(crate::ai_usage::normalize_process).filter(|s| !s.is_empty() && s.len() <= 100).collect()
    }).unwrap_or_default();
    jigglers.sort();
    jigglers.dedup();
    let window_sec = v.get("windowSec").and_then(Value::as_u64).filter(|n| *n > 0).map(|n| n.clamp(60, 3600)).unwrap_or(DEFAULT_WINDOW_SEC);
    IntegrityConfig { enabled: v.get("enabled").and_then(Value::as_bool).unwrap_or(false), jiggler_processes: jigglers, window_sec }
}

// ── Pure statistics ────────────────────────────────────────────────────────
/// `[start, end)` epoch ms of the wall-clock-aligned window containing `now_ms`.
pub fn align_window(now_ms: i64, window_sec: u64) -> (i64, i64) {
    let len = window_sec.max(1) as i64 * 1000;
    let start = now_ms - now_ms.rem_euclid(len);
    (start, start + len)
}

/// (mean, coefficient of variation in %). CV is 0 with fewer than two gaps.
pub fn mean_cv_pct(gaps: &[u32]) -> (f64, f64) {
    if gaps.is_empty() { return (0.0, 0.0); }
    let n = gaps.len() as f64;
    let mean = gaps.iter().map(|g| *g as f64).sum::<f64>() / n;
    if gaps.len() < 2 || mean <= 0.0 { return (mean, 0.0); }
    let var = gaps.iter().map(|g| (*g as f64 - mean).powi(2)).sum::<f64>() / n;
    (mean, var.sqrt() / mean * 100.0)
}

/// Share (0..1) of gaps within ±2% of the most common gap: each gap defines
/// a ±2% bucket around itself and the fullest bucket wins.
pub fn mode_share(gaps: &[u32]) -> f64 {
    if gaps.is_empty() { return 0.0; }
    let mut sorted = gaps.to_vec();
    sorted.sort_unstable();
    let mut centers = sorted.clone();
    centers.dedup();
    let best = centers.iter().map(|&g| {
        let (lo, hi) = (g as f64 * 0.98, g as f64 * 1.02);
        sorted.partition_point(|&x| (x as f64) <= hi) - sorted.partition_point(|&x| (x as f64) < lo)
    }).max().unwrap_or(0);
    best as f64 / sorted.len() as f64
}

fn round2(v: f64) -> f64 { (v * 100.0).round() / 100.0 }

#[derive(Debug, Default)]
pub struct CursorStats {
    moves: u32,
    revisits: u32,
    positions: HashSet<(i32, i32)>,
    /// (min x, min y, max x, max y) of every position seen.
    bbox: Option<(i32, i32, i32, i32)>,
}

impl CursorStats {
    pub fn observe(&mut self, pos: (i32, i32), moved: bool) {
        if moved {
            self.moves += 1;
            if self.positions.contains(&pos) { self.revisits += 1; }
        }
        if self.positions.len() < MAX_POSITIONS { self.positions.insert(pos); }
        self.bbox = Some(match self.bbox {
            None => (pos.0, pos.1, pos.0, pos.1),
            Some((a, b, c, d)) => (a.min(pos.0), b.min(pos.1), c.max(pos.0), d.max(pos.1)),
        });
    }

    /// Share of moves that landed on a position already seen in the window.
    pub fn revisit_share(&self) -> f64 {
        if self.moves == 0 { 0.0 } else { self.revisits as f64 / self.moves as f64 }
    }

    pub fn span_px(&self) -> f64 {
        self.bbox.map(|(a, b, c, d)| ((c as f64 - a as f64).powi(2) + (d as f64 - b as f64).powi(2)).sqrt()).unwrap_or(0.0)
    }
}

/// Foreground process names seen by the 1 s sampler (ai_usage::sample_foreground).
#[derive(Debug, Default)]
pub struct ForegroundStats {
    last: Option<String>,
    changes: u32,
    counts: HashMap<String, u32>,
}

impl ForegroundStats {
    pub fn note(&mut self, app: &str) {
        if app.is_empty() { return; }
        if self.last.as_deref() != Some(app) {
            if self.last.is_some() { self.changes += 1; }
            self.last = Some(app.to_string());
        }
        if self.counts.len() < MAX_APPS || self.counts.contains_key(app) { *self.counts.entry(app.to_string()).or_default() += 1; }
    }

    /// (changes, distinct apps, most-seen app) for the window; resets the
    /// counters but remembers the current app so the next change is real.
    fn take_window(&mut self) -> (u32, usize, Option<String>) {
        let top = self.counts.iter().max_by(|a, b| a.1.cmp(b.1).then_with(|| b.0.cmp(a.0))).map(|(k, _)| k.clone());
        let out = (self.changes, self.counts.len(), top);
        self.changes = 0;
        self.counts.clear();
        out
    }
}

/// Aggregates for one window.
#[derive(Debug)]
pub struct WindowAcc {
    pub start_ms: i64,
    pub end_ms: i64,
    session_ms: u64,
    inputs: u32,
    non_move_inputs: u32,
    gaps: Vec<u32>,
    cursor: CursorStats,
    active_secs: HashSet<i64>,
    locked: bool,
}

impl WindowAcc {
    pub fn new(now_ms: i64, window_sec: u64) -> Self {
        let (start_ms, end_ms) = align_window(now_ms, window_sec);
        Self { start_ms, end_ms, session_ms: 0, inputs: 0, non_move_inputs: 0, gaps: Vec::new(), cursor: CursorStats::default(), active_secs: HashSet::new(), locked: false }
    }

    /// True when a work session covered at least half the window.
    pub fn mostly_active(&self) -> bool { self.session_ms as i64 * 2 >= self.end_ms - self.start_ms }

    pub fn to_json(&self, fg: (u32, usize, Option<String>), jigglers: Vec<String>, device_id: Option<String>) -> Value {
        let (mean, cv) = mean_cv_pct(&self.gaps);
        let iso = |ms: i64| chrono::DateTime::from_timestamp_millis(ms).map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)).unwrap_or_default();
        json!({
            "start": iso(self.start_ms),
            "end": iso(self.end_ms),
            "deviceId": device_id,
            "activeSec": self.active_secs.len(),
            "inputs": self.inputs,
            "nonMoveInputs": self.non_move_inputs,
            "intervals": { "count": self.gaps.len(), "meanMs": mean.round(), "cvPct": round2(cv), "modeShare": round2(mode_share(&self.gaps)) },
            "cursor": { "moves": self.cursor.moves, "distinct": self.cursor.positions.len(), "spanPx": self.cursor.span_px().round(), "revisitShare": round2(self.cursor.revisit_share()) },
            "foregroundChanges": fg.0,
            "distinctApps": fg.1,
            "topApp": fg.2,
            "jigglers": jigglers,
            "locked": self.locked,
        })
    }
}

/// Turns consecutive probes into window aggregates. Keeps the previous
/// probe so the first change in a new window still counts.
#[derive(Debug, Default)]
pub struct Poller {
    last_tick: Option<u32>,
    prev_cursor: Option<(i32, i32)>,
}

impl Poller {
    pub fn reset(&mut self) { *self = Self::default(); }

    pub fn observe(&mut self, acc: &mut WindowAcc, probe: InputProbe, now_ms: i64, elapsed_ms: u64) {
        acc.session_ms += elapsed_ms;
        let moved = matches!((self.prev_cursor, probe.cursor), (Some(a), Some(b)) if a != b);
        if let Some(pos) = probe.cursor { acc.cursor.observe(pos, moved); }
        if let Some(prev) = self.last_tick {
            if probe.last_input_tick != prev {
                acc.inputs += 1;
                if !moved { acc.non_move_inputs += 1; }
                let gap = probe.last_input_tick.wrapping_sub(prev);
                if (MIN_GAP_MS..=MAX_GAP_MS).contains(&gap) && acc.gaps.len() < MAX_GAPS { acc.gaps.push(gap); }
                // How long ago the input happened; a wrapped/racy value means "just now".
                let ago = probe.now_tick.wrapping_sub(probe.last_input_tick);
                let ago = if ago > 5_000 { 0 } else { ago as i64 };
                acc.active_secs.insert((now_ms - ago).div_euclid(1000));
            }
        }
        self.last_tick = Some(probe.last_input_tick);
        if probe.cursor.is_some() { self.prev_cursor = probe.cursor; }
    }
}

/// Lower-case running process names (without .exe) containing any configured fragment.
pub fn find_jigglers(running: &[(u32, String)], fragments: &[String]) -> Vec<String> {
    if fragments.is_empty() { return Vec::new(); }
    let found: BTreeSet<String> = running.iter().map(|(_, n)| crate::ai_usage::normalize_process(n))
        .filter(|n| !n.is_empty() && fragments.iter().any(|f| n.contains(f.as_str())))
        .collect();
    found.into_iter().take(MAX_JIGGLERS).collect()
}

// ── Agent integration ──────────────────────────────────────────────────────
#[derive(Default)]
struct Shared {
    config: IntegrityConfig,
    endpoint_missing: bool,
    pending: VecDeque<(u64, Value)>,
    next_seq: u64,
    fg: ForegroundStats,
}

#[derive(Default)]
pub struct Integrity {
    shared: Mutex<Shared>,
    started: AtomicBool,
    flushing: AtomicBool,
}

impl Integrity {
    /// Enabled by policy and the server accepts the statistics.
    pub fn enabled(&self) -> bool {
        let s = self.shared.lock();
        s.config.enabled && !s.endpoint_missing
    }

    pub fn note_foreground(&self, app: &str) {
        let mut s = self.shared.lock();
        if s.config.enabled { s.fg.note(app); }
    }

    fn snapshot(&self) -> (bool, u64) {
        let s = self.shared.lock();
        (s.config.enabled && !s.endpoint_missing, s.config.window_sec)
    }
}

/// Stores `integrity` from the policy bundle and starts the poller thread the
/// first time it is enabled. A refresh re-enables sending after a 404.
pub fn apply_policy(agent: &Arc<Agent>, v: Option<&Value>) {
    let config = parse_config(v);
    let enabled = config.enabled;
    {
        let mut s = agent.integrity.shared.lock();
        if s.config != config { tracing::info!("[INTEGRITY] input statistics {}", if enabled { "enabled" } else { "disabled" }); }
        if !enabled { s.pending.clear(); s.fg = ForegroundStats::default(); }
        s.config = config;
        s.endpoint_missing = false;
    }
    if enabled && !agent.integrity.started.swap(true, Ordering::AcqRel) {
        let weak = Arc::downgrade(agent);
        if let Err(e) = std::thread::Builder::new().name("hourkeepr-integrity".into()).spawn(move || run_poller(weak)) {
            agent.integrity.started.store(false, Ordering::Release);
            tracing::warn!("[INTEGRITY] could not start the input poller: {e}");
        }
    }
}

fn tracked(agent: &Agent) -> bool {
    let s = agent.st.lock();
    s.work_session_active && !s.token.is_empty() && s.status != Status::Break
}

fn run_poller(weak: Weak<Agent>) {
    let mut poller = Poller::default();
    let mut acc: Option<WindowAcc> = None;
    let mut last_poll: Option<Instant> = None;
    let mut polls: u32 = 0;
    loop {
        let (enabled, window_sec, session) = {
            let Some(agent) = weak.upgrade() else { return };
            if agent.flags.quit.load(Ordering::Acquire) { return; }
            let (enabled, window_sec) = agent.integrity.snapshot();
            (enabled, window_sec, enabled && tracked(&agent))
        };
        let now_ms = crate::state::now_ms();
        if !enabled {
            acc = None;
            poller.reset();
            last_poll = None;
            std::thread::sleep(IDLE_POLL_EVERY);
            continue;
        }
        // Close a finished window (also after sleep or a session gap).
        if acc.as_ref().map(|a| now_ms >= a.end_ms).unwrap_or(false) {
            if let (Some(done), Some(agent)) = (acc.take(), weak.upgrade()) { finish_window(&agent, done); }
        }
        if acc.as_ref().map(|a| a.end_ms - a.start_ms != window_sec as i64 * 1000).unwrap_or(false) { acc = None; }
        if !session {
            poller.reset();
            last_poll = None;
            std::thread::sleep(IDLE_POLL_EVERY);
            continue;
        }
        let window = acc.get_or_insert_with(|| WindowAcc::new(now_ms, window_sec));
        let now = Instant::now();
        let elapsed = last_poll.replace(now).map(|t| now.duration_since(t).as_millis() as u64).unwrap_or(0).min(1_000);
        if let Some(probe) = crate::platform::input_probe() { poller.observe(window, probe, now_ms, elapsed); }
        polls = polls.wrapping_add(1);
        if polls % LOCK_CHECK_EVERY_POLLS == 0 && crate::platform::is_session_locked() { window.locked = true; }
        std::thread::sleep(POLL_EVERY);
    }
}

/// Queues a finished window (if a session covered most of it) and starts a send.
fn finish_window(agent: &Arc<Agent>, done: WindowAcc) {
    let fg = agent.integrity.shared.lock().fg.take_window();
    if !done.mostly_active() { return; }
    let fragments = agent.integrity.shared.lock().config.jiggler_processes.clone();
    let jigglers = if fragments.is_empty() { Vec::new() } else { find_jigglers(&crate::platform::list_processes(), &fragments) };
    let device_id = Some(agent.st.lock().agent_id.clone()).filter(|d| !d.is_empty());
    let window = done.to_json(fg, jigglers, device_id);
    {
        let mut s = agent.integrity.shared.lock();
        let seq = s.next_seq;
        s.next_seq += 1;
        s.pending.push_back((seq, window));
        while s.pending.len() > MAX_PENDING_WINDOWS { s.pending.pop_front(); }
    }
    let a = agent.clone();
    tauri::async_runtime::spawn(async move { flush(&a).await });
}

/// Sends queued windows. Failures keep them (up to 24) for the next window.
pub async fn flush(agent: &Arc<Agent>) {
    if !agent.has_token() { return; }
    let Some(_g) = Once::try_start(&agent.integrity.flushing) else { return };
    for _ in 0..2 {
        let batch: Vec<(u64, Value)> = {
            let s = agent.integrity.shared.lock();
            if s.endpoint_missing || !s.config.enabled { return; }
            s.pending.iter().take(MAX_WINDOWS_PER_REQUEST).cloned().collect()
        };
        let Some(last_seq) = batch.last().map(|(seq, _)| *seq) else { return };
        let windows: Vec<Value> = batch.into_iter().map(|(_, w)| w).collect();
        let result = agent.post(ENDPOINT, json!({ "windows": windows })).await;
        let mut s = agent.integrity.shared.lock();
        match result {
            Ok(_) => s.pending.retain(|(seq, _)| *seq > last_seq),
            Err(e) if e.status == 404 => {
                tracing::info!("[INTEGRITY] server has no input-stats endpoint; paused until the next policy refresh");
                s.endpoint_missing = true;
                s.pending.clear();
                return;
            }
            Err(e) if crate::ai_usage::retryable(e.status) => {
                tracing::warn!("[INTEGRITY] delivery deferred: {e}");
                return;
            }
            Err(e) => {
                tracing::warn!("[INTEGRITY] windows rejected and dropped: {e}");
                s.pending.retain(|(seq, _)| *seq > last_seq);
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn probe(tick: u32, cursor: Option<(i32, i32)>) -> InputProbe { InputProbe { last_input_tick: tick, now_tick: tick, cursor } }

    #[test]
    fn aligns_windows_to_wall_clock() {
        // 2026-12-03T12:03:17Z
        let t = chrono::DateTime::parse_from_rfc3339("2026-12-03T12:03:17Z").unwrap().timestamp_millis();
        let (s, e) = align_window(t, 300);
        let iso = |ms: i64| chrono::DateTime::from_timestamp_millis(ms).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        assert_eq!(iso(s), "2026-12-03T12:00:00Z");
        assert_eq!(iso(e), "2026-12-03T12:05:00Z");
        assert_eq!(align_window(s, 300), (s, e), "a window start belongs to its own window");
        assert_eq!(align_window(e - 1, 300), (s, e));
    }

    #[test]
    fn cv_pct_and_mean() {
        assert_eq!(mean_cv_pct(&[]), (0.0, 0.0));
        assert_eq!(mean_cv_pct(&[500]), (500.0, 0.0));
        let (mean, cv) = mean_cv_pct(&[1000, 1000, 1000]);
        assert_eq!((mean, cv), (1000.0, 0.0));
        let (mean, cv) = mean_cv_pct(&[500, 1500]);
        assert_eq!(mean, 1000.0);
        assert!((cv - 50.0).abs() < 1e-9);
    }

    #[test]
    fn mode_share_finds_the_tight_cluster() {
        assert_eq!(mode_share(&[]), 0.0);
        // A jiggler: nearly identical gaps.
        assert_eq!(mode_share(&[60_000, 60_100, 59_900, 60_050]), 1.0);
        // Human-like spread: no two gaps within ±2%.
        assert_eq!(mode_share(&[300, 800, 1500, 4000]), 0.25);
        let share = mode_share(&[1000, 1010, 990, 5000, 7000]);
        assert!((share - 0.6).abs() < 1e-9);
    }

    #[test]
    fn revisit_share_counts_moves_to_seen_positions() {
        let mut c = CursorStats::default();
        c.observe((0, 0), false);
        c.observe((10, 0), true);
        c.observe((0, 0), true); // revisit
        c.observe((10, 0), true); // revisit
        c.observe((10, 0), false); // not a move
        assert_eq!(c.moves, 3);
        assert!((c.revisit_share() - 2.0 / 3.0).abs() < 1e-9);
        assert_eq!(c.positions.len(), 2);
        assert_eq!(CursorStats::default().revisit_share(), 0.0);
        let mut d = CursorStats::default();
        d.observe((0, 0), false);
        d.observe((3, 4), true);
        assert_eq!(d.span_px(), 5.0);
    }

    #[test]
    fn poller_counts_inputs_moves_and_gaps() {
        let mut p = Poller::default();
        let mut acc = WindowAcc::new(0, 300);
        p.observe(&mut acc, probe(1_000, Some((0, 0))), 1_000, 250); // baseline only
        p.observe(&mut acc, probe(2_000, Some((5, 5))), 2_000, 250); // move input
        p.observe(&mut acc, probe(2_000, Some((5, 5))), 2_250, 250); // nothing
        p.observe(&mut acc, probe(3_000, Some((5, 5))), 3_000, 250); // key/click (no move)
        p.observe(&mut acc, probe(3_100, None), 3_100, 250); // cursor unavailable
        assert_eq!(acc.inputs, 3);
        assert_eq!(acc.non_move_inputs, 2);
        assert_eq!(acc.gaps, vec![1_000, 1_000], "the 100 ms gap is below 250 ms");
        assert_eq!(acc.active_secs.len(), 2);
        assert_eq!(acc.cursor.moves, 1);
        assert_eq!(acc.session_ms, 1_250);
        assert!(!acc.mostly_active());
    }

    #[test]
    fn foreground_stats_and_window_json() {
        let mut fg = ForegroundStats::default();
        for app in ["chrome", "chrome", "code", "chrome", ""] { fg.note(app); }
        let stats = fg.take_window();
        assert_eq!(stats, (2, 2, Some("chrome".to_string())));
        fg.note("chrome");
        assert_eq!(fg.take_window().0, 0, "staying on the same app is not a change");
        let acc = WindowAcc::new(0, 300);
        let v = acc.to_json(stats, vec!["mousejiggler".into()], None);
        assert_eq!(v["start"], "1970-01-01T00:00:00Z");
        assert_eq!(v["end"], "1970-01-01T00:05:00Z");
        assert_eq!(v["deviceId"], Value::Null);
        assert_eq!(v["topApp"], "chrome");
        assert_eq!(v["intervals"]["count"], 0);
        assert!(v.get("title").is_none());
    }

    #[test]
    fn parses_config_and_finds_jigglers() {
        assert!(!parse_config(None).enabled);
        assert!(!parse_config(Some(&Value::Null)).enabled);
        let c = parse_config(Some(&json!({ "enabled": true, "jigglerProcesses": ["MouseJiggler", "autoclicker.exe"], "windowSec": 5 })));
        assert!(c.enabled);
        assert_eq!(c.window_sec, 60);
        assert_eq!(c.jiggler_processes, vec!["autoclicker", "mousejiggler"]);
        let running = vec![(1, "MouseJiggler.exe".to_string()), (2, "chrome.exe".to_string()), (3, "OP AutoClicker.exe".to_string())];
        assert_eq!(find_jigglers(&running, &c.jiggler_processes), vec!["mousejiggler", "op autoclicker"]);
        assert!(find_jigglers(&running, &[]).is_empty());
    }
}
