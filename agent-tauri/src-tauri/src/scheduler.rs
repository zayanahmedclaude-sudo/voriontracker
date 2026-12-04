//! One scheduler loop instead of the Electron agent's ~12 independent
//! setInterval timers. It wakes once a second, launches whatever is due, and
//! every job is single-flight so a slow network call can never pile up.

use crate::agent::Agent;
use parking_lot::Mutex;
use std::sync::Arc;
use std::time::{Duration, Instant};

const SEC: Duration = Duration::from_secs(1);

struct Timers {
    idle: Instant,
    upload: Instant,
    heartbeat: Instant,
    live: Instant,
    scans: Instant,
    policy: Instant,
    telemetry: Instant,
    transfer: Instant,
    volumes: Instant,
    watchdog: Instant,
    timeline: Instant,
    supervisor: Instant,
    alerts: Instant,
    token_refresh: Instant,
    update_check: Instant,
    reminder: Instant,
    ai_usage: Instant,
    tray: Instant,
}

static TIMERS: Mutex<Option<Timers>> = Mutex::new(None);

fn in_secs(s: u64) -> Instant { Instant::now() + Duration::from_secs(s) }

/// Called when monitoring starts: the first run of each job happens on the
/// Electron schedule (most fire immediately from start_monitoring itself).
pub fn reset_monitoring_timers(_agent: &Arc<Agent>) {
    if let Some(t) = TIMERS.lock().as_mut() {
        t.upload = in_secs(60);
        t.heartbeat = in_secs(30);
        t.live = in_secs(60);
        t.scans = in_secs(60);
        t.policy = in_secs(300);
        t.telemetry = in_secs(60);
        t.transfer = in_secs(40);
        t.volumes = in_secs(60);
        t.watchdog = in_secs(30);
    }
}

pub fn start(agent: Arc<Agent>) {
    *TIMERS.lock() = Some(Timers {
        idle: Instant::now(),
        upload: in_secs(60),
        heartbeat: in_secs(30),
        live: in_secs(60),
        scans: in_secs(60),
        policy: in_secs(300),
        telemetry: in_secs(60),
        transfer: in_secs(40),
        volumes: in_secs(60),
        watchdog: in_secs(30),
        timeline: in_secs(30),
        supervisor: Instant::now(),
        alerts: in_secs(120),
        token_refresh: in_secs(6 * 3600),
        update_check: in_secs(15),
        reminder: in_secs(15),
        ai_usage: in_secs(60),
        tray: in_secs(10),
    });
    tauri::async_runtime::spawn(async move {
        let mut tick = tokio::time::interval(SEC);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut last = Instant::now();
        loop {
            tick.tick().await;
            // A large gap between ticks means the machine slept (powerMonitor
            // 'suspend'/'resume' in Electron).
            let resumed = last.elapsed() > Duration::from_secs(20);
            last = Instant::now();
            if agent.flags.quit.load(std::sync::atomic::Ordering::Acquire) { break; }
            run_due(&agent, resumed);
        }
    });
}

macro_rules! due {
    ($t:expr, $field:ident, $every:expr) => {{
        let now = Instant::now();
        if now >= $t.$field { $t.$field = now + $every; true } else { false }
    }};
}

fn spawn<F: std::future::Future<Output = ()> + Send + 'static>(f: F) { tauri::async_runtime::spawn(f); }

fn run_due(agent: &Arc<Agent>, resumed: bool) {
    let (monitoring, has_token, live_running, work, locked) = {
        let s = agent.st.lock();
        (s.monitoring_active, !s.token.is_empty(), agent.live.is_running(), s.work_session_active, s.system_locked)
    };
    let mut guard = TIMERS.lock();
    let Some(t) = guard.as_mut() else { return };

    // Always-on jobs.
    if due!(t, supervisor, Duration::from_secs(2)) { let a = agent.clone(); spawn(async move { a.supervisor_beat().await }); }
    if due!(t, idle, Duration::from_secs(2)) || resumed { let a = agent.clone(); spawn(async move { a.watch_idle_and_lock(resumed).await }); }
    if has_token && due!(t, alerts, Duration::from_secs(120)) { let a = agent.clone(); spawn(async move { crate::alerts::poll(&a).await }); }
    if has_token && due!(t, token_refresh, Duration::from_secs(6 * 3600)) { let a = agent.clone(); spawn(async move { a.refresh_employee_token().await }); }
    if due!(t, update_check, Duration::from_secs(4 * 3600)) && !crate::config::is_dev() {
        let a = agent.clone();
        spawn(async move { crate::updater::check(&a, false).await; });
    }
    // Check-in reminder: 15 s after start, then every 5 minutes.
    if due!(t, reminder, Duration::from_secs(300)) && !work && !locked {
        let body = if has_token { "You're not checked in yet. Click here to check in." } else { "You're not signed in or checked in. Click here to sign in and check in." };
        crate::notify::toast(agent, crate::tray::BRAND, body);
    }
    // Tray icon follows a taskbar theme switch (no-op when nothing changed).
    if due!(t, tray, Duration::from_secs(10)) { crate::tray::refresh(agent); }
    // Security policy (website/app blocks) follows the employee credential,
    // not monitoring or check-in. Also re-opens the realtime socket if it
    // could not connect earlier (no-op while connected).
    if has_token && due!(t, policy, Duration::from_secs(300)) {
        let a = agent.clone();
        spawn(async move {
            crate::policy::sync_policies(&a).await;
            a.realtime.connect(&a);
        });
    }

    if !monitoring { return; }

    // Capture is cadence-checked inside, so calling every second is cheap
    // and keeps the configured interval exact.
    { let a = agent.clone(); spawn(async move { a.capture_now(false).await }); }
    // AI-tool / integrity foreground sample (returns at once when neither is configured).
    { let a = agent.clone(); spawn(async move { crate::ai_usage::sample_foreground(&a).await }); }
    if due!(t, ai_usage, Duration::from_secs(60)) { let a = agent.clone(); spawn(async move { crate::ai_usage::flush(&a, false).await }); }
    if due!(t, timeline, Duration::from_secs(30)) { let a = agent.clone(); spawn(async move { a.flush_timeline().await }); }
    if due!(t, upload, Duration::from_secs(60)) { let a = agent.clone(); spawn(async move { crate::screenshots::flush_queue(&a).await }); }
    if due!(t, heartbeat, Duration::from_secs(30)) { let a = agent.clone(); spawn(async move { a.send_heartbeat().await }); }
    // Poll faster while streaming so the stream stops soon after the viewer leaves.
    let live_every = if live_running { Duration::from_secs(15) } else { Duration::from_secs(60) };
    if due!(t, live, live_every) { let a = agent.clone(); spawn(async move { a.check_live_view_request().await }); }
    if due!(t, scans, Duration::from_secs(60)) {
        let a = agent.clone();
        spawn(async move {
            let Some(_g) = crate::agent::Once::try_start(&a.flags.scans) else { return };
            crate::policy::scan_blocked_apps(&a).await;
            crate::policy::scan_blocked_websites(&a).await;
        });
    }
    if due!(t, telemetry, Duration::from_secs(60)) { let a = agent.clone(); spawn(async move { crate::telemetry::run_minute_telemetry(&a).await }); }
    if due!(t, transfer, Duration::from_secs(40)) { let a = agent.clone(); spawn(async move { crate::telemetry::scan_transfer_indicators(&a).await }); }
    if due!(t, volumes, Duration::from_secs(60)) { let a = agent.clone(); spawn(async move { crate::telemetry::scan_volume_changes(&a).await }); }
    if due!(t, watchdog, Duration::from_secs(30)) { crate::screenshots::run_watchdog(agent); }
}
