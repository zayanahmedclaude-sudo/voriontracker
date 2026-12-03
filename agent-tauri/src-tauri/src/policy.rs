//! Security policy sync, the realtime socket, and enforcement scans
//! (blocked apps, blocked-website detection).

use crate::agent::{Agent, Once};
use futures_util::FutureExt;
use parking_lot::Mutex;
use rust_socketio::asynchronous::{Client, ClientBuilder, ReconnectSettings};
use rust_socketio::Payload;
use serde_json::{json, Value};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

// ── Policy bundle ──────────────────────────────────────────────────────────
pub async fn sync_policies(agent: &Arc<Agent>) {
    if !agent.has_token() { return; }
    let Some(_g) = Once::try_start(&agent.flags.policy_sync) else { return };
    let bundle = match agent.get("/api/agent/policy-bundle").await {
        Ok(b) => b,
        Err(e) => { tracing::error!("[SECURITY] Policy sync failed: {e}"); return; }
    };
    // Workspace tracking settings. Older servers omit `tracking` (or send
    // null); the agent then keeps its stored values.
    if let Some(tracking) = bundle.get("tracking").filter(|t| t.is_object()) {
        apply_tracking_settings(agent, tracking);
    }
    // Phase 6 signals. Older servers omit both keys: no AI tools, integrity off.
    crate::ai_usage::apply_policy(agent, bundle.get("aiTools"));
    crate::integrity::apply_policy(agent, bundle.get("integrity"));
    let (Some(policy), Some(apps), Some(sites)) = (
        bundle.get("policy").filter(|p| !p.is_null()).cloned(),
        bundle.get("blockedApps").and_then(Value::as_array).cloned(),
        bundle.get("blockedWebsites").and_then(Value::as_array).cloned(),
    ) else {
        tracing::error!("[SECURITY] Policy sync failed: Policy bundle response is invalid");
        return;
    };
    let changed = {
        let mut s = agent.st.lock();
        let changed = s.cached_policy.as_ref() != Some(&policy) || s.blocked_apps != apps || s.blocked_websites != sites;
        s.cached_policy = Some(policy.clone());
        s.blocked_apps = apps.clone();
        s.blocked_websites = sites.clone();
        changed
    };
    tracing::info!("[SECURITY] Policies downloaded: {} blocked apps, {} blocked websites{}", apps.len(), sites.len(), if changed { " (updated)" } else { "" });
    agent.blocker.sync(&policy, &sites).await;
}

/// Applies `tracking: { captureIntervalSec, idleAfterSec, timezone, shiftStart,
/// shiftEnd, workDays, shiftWindows }` from the policy bundle at runtime and
/// persists it like the other policy values. shiftWindows drives after-hours
/// detection (telemetry::detect_after_hours); on older servers without it the
/// shiftStart/shiftEnd/workDays fields do. An explicit null clears a value.
pub fn apply_tracking_settings(agent: &Arc<Agent>, tracking: &Value) {
    let interval = crate::state::parse_capture_interval(tracking.get("captureIntervalSec"));
    let idle = crate::state::parse_idle_after(tracking.get("idleAfterSec"));
    let timezone = tracking.get("timezone").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty() && t.len() <= 64);
    let changed = {
        let mut s = agent.st.lock();
        let mut changed = false;
        if let Some(i) = interval { if s.capture_interval_sec != i { s.capture_interval_sec = i; changed = true; } }
        if let Some(i) = idle { if s.idle_after_sec != i { s.idle_after_sec = i; changed = true; } }
        // Plan switch from the platform console; older servers don't send it (= on).
        if let Some(on) = tracking.get("screenshotsEnabled").and_then(Value::as_bool) {
            if s.screenshots_disabled == on { s.screenshots_disabled = !on; changed = true; tracing::info!("[SCREENSHOTS] capture {} by the company's plan", if on { "enabled" } else { "disabled" }); }
        }
        changed
    };
    if let Some(i) = interval { agent.store.set("captureIntervalSec", json!(i)); }
    if let Some(i) = idle { agent.store.set("idleAfterSec", json!(i)); }
    if let Some(tz) = timezone { agent.store.set("trackingTimezone", json!(tz)); }
    for (field, key) in [("shiftStart", "trackingShiftStart"), ("shiftEnd", "trackingShiftEnd")] {
        match tracking.get(field) {
            Some(Value::Null) => agent.store.remove(key),
            Some(v) => if let Some(t) = v.as_str().map(str::trim).filter(|t| parse_shift_time(t).is_some()) { agent.store.set(key, json!(t)); },
            None => {}
        }
    }
    match tracking.get("workDays") {
        Some(Value::Null) => agent.store.remove("trackingWorkDays"),
        Some(Value::Array(days)) => {
            let mut list: Vec<u64> = days.iter().filter_map(Value::as_u64).filter(|d| *d <= 6).collect();
            list.sort_unstable();
            list.dedup();
            agent.store.set("trackingWorkDays", json!(list));
        }
        _ => {}
    }
    // This person's resolved shifts (yesterday, today and tomorrow; days off
    // omitted). A missing or null key means an older server: drop any stored
    // windows so after-hours detection falls back to shiftStart/shiftEnd.
    match tracking.get("shiftWindows") {
        Some(Value::Array(windows)) => {
            let list: Vec<Value> = windows.iter().filter(|w| parse_shift_window(w).is_some()).cloned().collect();
            agent.store.set("trackingShiftWindows", json!(list));
        }
        _ => agent.store.remove("trackingShiftWindows"),
    }
    if changed {
        let (i, d) = { let s = agent.st.lock(); (s.capture_interval_sec, s.idle_after_sec) };
        tracing::info!("[POLICY] tracking settings applied: capture every {i}s, idle after {d}s");
        agent.broadcast_status(None);
    }
}

/// A shift window's `[startUtc, endUtc)`; None when either timestamp is
/// missing or invalid, or the window is empty.
pub fn parse_shift_window(w: &Value) -> Option<(jiff::Timestamp, jiff::Timestamp)> {
    let ts = |k: &str| w.get(k)?.as_str()?.trim().parse::<jiff::Timestamp>().ok();
    let (start, end) = (ts("startUtc")?, ts("endUtc")?);
    (start < end).then_some((start, end))
}

/// "HH:MM" (24h) to minutes after midnight; None when invalid.
pub fn parse_shift_time(t: &str) -> Option<u32> {
    let (h, m) = t.trim().split_once(':')?;
    let (h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}

// ── Realtime socket ────────────────────────────────────────────────────────
/// One socket.io connection per signed-in employee. Pushes policy changes,
/// new admin messages and live-view requests so the agent reacts in seconds
/// instead of waiting for the next poll. Polling stays on as the fallback.
#[derive(Default)]
pub struct Realtime {
    client: Mutex<Option<Client>>,
    generation: Mutex<u64>,
}

fn parse(payload: &Payload) -> Value {
    match payload {
        Payload::Text(values) => values.first().cloned().unwrap_or(Value::Null),
        #[allow(deprecated)]
        Payload::String(s) => serde_json::from_str(s).unwrap_or(Value::Null),
        Payload::Binary(_) => Value::Null,
    }
}

impl Realtime {
    pub fn connect(&self, agent: &Arc<Agent>) {
        let url = crate::config::socket_server_url();
        if url.is_empty() || !agent.has_token() || self.client.lock().is_some() { return; }
        let generation = { let mut g = self.generation.lock(); *g += 1; *g };
        let weak: Weak<Agent> = Arc::downgrade(agent);
        let a = agent.clone();
        tokio::spawn(async move {
            let token = a.token();
            let w1 = weak.clone();
            let w2 = weak.clone();
            let w3 = weak.clone();
            let w4 = weak.clone();
            let w5 = weak.clone();
            let w6 = weak.clone();
            let builder = ClientBuilder::new(url)
                .auth(json!({ "token": token }))
                .reconnect(true)
                .reconnect_on_disconnect(true)
                .reconnect_delay(2_000, 30_000)
                .on_reconnect(move || {
                    // Supply the current (possibly refreshed) token on every reconnect.
                    let w = w6.clone();
                    async move {
                        let mut settings = ReconnectSettings::new();
                        if let Some(a) = w.upgrade() { settings.auth(json!({ "token": a.token() })); }
                        settings
                    }.boxed()
                })
                .on("connect", move |_p, client: Client| {
                    let w = w1.clone();
                    async move {
                        let Some(a) = w.upgrade() else { return };
                        tracing::info!("[REALTIME] connected to the socket server");
                        let (token, employee) = { let s = a.st.lock(); (s.token.clone(), s.employee_id.clone()) };
                        let _ = client.emit("register", json!({ "token": token, "employeeId": employee })).await;
                    }.boxed()
                })
                .on("policy-updated", move |p, _c| {
                    let w = w2.clone();
                    async move {
                        let Some(a) = w.upgrade() else { return };
                        let e = parse(&p);
                        if !e.get("updatedAt").map(Value::is_string).unwrap_or(false) || !e.get("version").map(Value::is_number).unwrap_or(false) { return; }
                        {
                            let mut s = a.st.lock();
                            if s.last_policy_push.map(|t| t.elapsed() < Duration::from_secs(5)).unwrap_or(false) { return; }
                            s.last_policy_push = Some(Instant::now());
                        }
                        tracing::info!("[SECURITY] Policy change received; refreshing");
                        sync_policies(&a).await;
                    }.boxed()
                })
                .on("new-alert", move |_p, _c| {
                    let w = w3.clone();
                    async move { if let Some(a) = w.upgrade() { crate::alerts::poll(&a).await; } }.boxed()
                })
                .on("live-view-request", move |_p, _c| {
                    let w = w4.clone();
                    async move {
                        if let Some(a) = w.upgrade() {
                            tracing::info!("[LIVE_VIEW] request pushed by server");
                            a.check_live_view_request().await;
                        }
                    }.boxed()
                })
                .on("live-view-stop", move |_p, _c| {
                    let w = w5.clone();
                    async move { if let Some(a) = w.upgrade() { a.check_live_view_request().await; } }.boxed()
                })
                .on("error", |p, _c| async move { tracing::warn!("[REALTIME] socket error: {:?}", parse(&p)); }.boxed());
            match builder.connect().await {
                Ok(client) => {
                    let stale = *a.realtime.generation.lock() != generation || !a.has_token();
                    if stale { let _ = client.disconnect().await; } else { *a.realtime.client.lock() = Some(client); }
                }
                Err(e) => tracing::warn!("[SECURITY] Policy socket unavailable; five-minute refresh remains active: {e}"),
            }
        });
    }

    pub fn disconnect(&self) {
        *self.generation.lock() += 1;
        if let Some(c) = self.client.lock().take() {
            tokio::spawn(async move { let _ = c.disconnect().await; });
        }
    }

    pub fn token_changed(&self, agent: &Arc<Agent>) {
        // Reconnect so the server re-registers with the renewed token.
        if self.client.lock().is_some() { self.disconnect(); self.connect(agent); }
    }

}

// ── Enforcement scans ──────────────────────────────────────────────────────
fn normalize_process_name(name: &str) -> String {
    let n = name.trim().to_lowercase();
    n.strip_suffix(".exe").unwrap_or(&n).to_string()
}

fn enabled_items<'a>(items: &'a [Value], field: &'a str) -> impl Iterator<Item = String> + 'a {
    items.iter().filter(|i| i.get("enabled").and_then(Value::as_bool).unwrap_or(false))
        .filter_map(move |i| i.get(field).and_then(Value::as_str).map(str::to_string))
}

pub async fn scan_blocked_apps(agent: &Arc<Agent>) {
    let (policy, apps) = { let s = agent.st.lock(); (s.cached_policy.clone(), s.blocked_apps.clone()) };
    let Some(policy) = policy else { return };
    if !agent.has_token() || !policy.get("blockApps").and_then(Value::as_bool).unwrap_or(false) || apps.is_empty() { return; }
    let blocked: Vec<String> = enabled_items(&apps, "processName").map(|n| normalize_process_name(&n)).filter(|n| !n.is_empty()).collect();
    if blocked.is_empty() { return; }
    let running = tokio::task::spawn_blocking(crate::platform::list_processes).await.unwrap_or_default();
    let running_names: std::collections::HashSet<String> = running.iter().map(|(_, n)| normalize_process_name(n)).collect();
    agent.st.lock().recently_handled_processes.retain(|n, _| running_names.contains(n));

    let show_warning = policy.get("showWarning").and_then(Value::as_bool).unwrap_or(false);
    let kill = policy.get("killProcess").and_then(Value::as_bool).unwrap_or(false);
    let mut seen = std::collections::HashSet::new();
    for (_, name) in running {
        let np = normalize_process_name(&name);
        if np.is_empty() || !blocked.contains(&np) || !seen.insert(np.clone()) { continue; }
        {
            let mut s = agent.st.lock();
            if s.recently_handled_processes.contains_key(&np) { continue; }
            s.recently_handled_processes.insert(np.clone(), Instant::now());
        }
        tracing::info!("[SECURITY] Found blocked process: {name}");
        if show_warning {
            crate::platform::warning_box("Blocked Application", &format!("\"{name}\" is blocked and was closed by Shiftora."));
        }
        if kill {
            let n = name.clone();
            let killed = tokio::task::spawn_blocking(move || crate::platform::terminate_processes_named(&n)).await.unwrap_or(0);
            tracing::info!("[SECURITY] Process termination requested: {name} ({killed} terminated)");
        }
        agent.submit_security_event("blocked_app", &np, if kill { "terminated" } else { "warning_shown" }).await;
    }
}

/// Detection + reporting only — the PAC proxy does the actual blocking.
pub async fn scan_blocked_websites(agent: &Arc<Agent>) {
    let (policy, sites) = { let s = agent.st.lock(); (s.cached_policy.clone(), s.blocked_websites.clone()) };
    let Some(policy) = policy else { return };
    if !agent.has_token() || !policy.get("blockWebsites").and_then(Value::as_bool).unwrap_or(false) || sites.is_empty() { return; }
    let Some(win) = tokio::task::spawn_blocking(crate::platform::foreground_window).await.ok().flatten() else { return };
    let owner = win.process_name.to_lowercase();
    let is_browser = ["chrome", "msedge", "edge", "firefox", "brave"].iter().any(|b| owner.contains(b));
    if !is_browser || win.title.is_empty() { return; }
    let title = win.title.to_lowercase();
    let domains: Vec<String> = enabled_items(&sites, "domain").map(|d| d.to_lowercase().trim_start_matches("www.").to_string()).filter(|d| !d.is_empty()).collect();
    let Some(matched) = domains.into_iter().find(|d| {
        let brand = d.split('.').next().unwrap_or("");
        title.contains(d.as_str()) || (brand.len() > 2 && title.contains(brand))
    }) else { return };
    tracing::info!("[SECURITY] Blocked website attempt detected: {matched} (title: {})", win.title);
    let report = {
        let mut s = agent.st.lock();
        let due = s.recently_reported_domains.get(&matched).map(|t| t.elapsed() > Duration::from_secs(300)).unwrap_or(true);
        if due { s.recently_reported_domains.insert(matched.clone(), Instant::now()); }
        due
    };
    if report { agent.submit_security_event("blocked_website", &matched, "proxy_blocked").await; }
}
