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
    // Persist what was applied so the block is re-served at the next start
    // (restart, crash, reboot) before sign-in or check-in.
    if let Some(applied) = agent.blocker.sync(&policy, &sites).await {
        agent.store.set(crate::website_block::STORE_KEY, json!(applied));
    }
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
    /// A connect attempt is in flight (the scheduler retries every 5 minutes).
    connecting: std::sync::atomic::AtomicBool,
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
        if self.connecting.swap(true, std::sync::atomic::Ordering::AcqRel) { return; }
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
            // A newer attempt (after disconnect) owns the flag otherwise.
            if *a.realtime.generation.lock() == generation { a.realtime.connecting.store(false, std::sync::atomic::Ordering::Release); }
        });
    }

    /// Only on logout or loss of the employee credential: the socket carries
    /// policy pushes, so it stays up while a token exists, checked in or not.
    pub fn disconnect(&self) {
        *self.generation.lock() += 1;
        self.connecting.store(false, std::sync::atomic::Ordering::Release);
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
            crate::platform::warning_box("Blocked Application", &format!("\"{name}\" is blocked and was closed by HourKeepr."));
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
    if !is_browser_process(&win.process_name) || win.title.is_empty() { return; }
    let domains: Vec<String> = enabled_items(&sites, "domain").map(|d| crate::website_block::normalize_domain(&d)).filter(|d| !d.is_empty()).collect();
    let Some(matched) = match_blocked_title(&domains, &win.title) else { return };
    tracing::info!("[SECURITY] Blocked website attempt detected: {matched} (title: {})", win.title);
    let report = {
        let mut s = agent.st.lock();
        let due = s.recently_reported_domains.get(&matched).map(|t| t.elapsed() > Duration::from_secs(300)).unwrap_or(true);
        if due { s.recently_reported_domains.insert(matched.clone(), Instant::now()); }
        due
    };
    if report { agent.submit_security_event("blocked_website", &matched, "proxy_blocked").await; }
}

/// Browser executables (name without .exe, lower case). Exact names, so
/// WebView2 hosts (msedgewebview2) and apps like "arcgis" do not count.
/// Edge stable/beta/dev/canary all run as msedge.exe; the legacy EdgeHTML
/// browser as MicrosoftEdge/MicrosoftEdgeCP. Opera GX runs as opera.exe.
const BROWSER_PROCESSES: &[&str] = &[
    "chrome", "chromium", "msedge", "microsoftedge", "microsoftedgecp", "firefox", "brave",
    "opera", "opera_gx", "vivaldi", "arc", "waterfox", "librewolf",
];

fn is_browser_process(name: &str) -> bool {
    BROWSER_PROCESSES.contains(&normalize_process_name(name).as_str())
}

/// Sub-domain labels that mean "the same site" (web.whatsapp.com is WhatsApp).
const SAME_SITE_LABELS: &[&str] = &["www", "m", "web", "mobile", "app", "en"];
/// Words too common to identify a site on their own in a tab title.
const GENERIC_LABELS: &[&str] = &[
    "www", "web", "m", "mobile", "app", "apps", "music", "mail", "news", "video", "videos", "play",
    "home", "login", "my", "online", "chat", "help", "support", "docs", "en", "go", "api", "shop",
    "store", "blog", "maps", "drive", "live", "games", "tv",
];
/// Common two-level public suffixes, so bbc.co.uk resolves to "bbc".
const TWO_LEVEL_SUFFIXES: &[&str] = &[
    "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.nz", "co.in", "net.in",
    "org.in", "co.jp", "ne.jp", "or.jp", "com.br", "com.pk", "com.cn", "com.hk", "com.sg", "com.my",
    "com.mx", "com.ar", "com.tr", "co.za", "co.kr", "com.sa", "com.eg", "com.ng", "co.id", "com.ph",
    "com.vn", "com.tw", "com.ua",
];

/// Words that identify a blocked (normalised) domain in a browser tab title:
/// the host itself, plus the registrable name ("youtube" for youtube.com,
/// "whatsapp" for web.whatsapp.com). A specific sub-site uses
/// "<name> <sub>" ("youtube music" for music.youtube.com), so a plain
/// YouTube tab is not reported as YouTube Music. Generic words are never
/// used alone.
fn title_hints(domain: &str) -> Vec<String> {
    let mut hints = vec![domain.to_string()];
    let labels: Vec<&str> = domain.split('.').filter(|l| !l.is_empty()).collect();
    if labels.len() < 2 { return hints; }
    let n = labels.len();
    let suffix_len = if n >= 3 && TWO_LEVEL_SUFFIXES.contains(&labels[n - 2..].join(".").as_str()) { 2 } else { 1 };
    if n <= suffix_len { return hints; }
    let name_idx = n - suffix_len - 1;
    let name = labels[name_idx];
    if name.len() <= 2 || GENERIC_LABELS.contains(&name) { return hints; }
    match labels[..name_idx].iter().rev().find(|l| !SAME_SITE_LABELS.contains(l)) {
        None => hints.push(name.to_string()),
        Some(sub) => {
            hints.push(format!("{name} {sub}"));
            hints.push(format!("{sub} {name}"));
        }
    }
    hints
}

/// `needle` occurs in `hay` with no letter or digit directly before or after.
fn contains_word(hay: &str, needle: &str) -> bool {
    hay.match_indices(needle).any(|(i, m)| {
        let before = hay[..i].chars().next_back();
        let after = hay[i + m.len()..].chars().next();
        !before.is_some_and(char::is_alphanumeric) && !after.is_some_and(char::is_alphanumeric)
    })
}

/// The first blocked domain whose host or name appears in the tab title.
fn match_blocked_title(domains: &[String], title: &str) -> Option<String> {
    let title = title.to_lowercase();
    domains.iter().find(|d| title_hints(d).iter().any(|h| contains_word(&title, h))).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_browsers() {
        for b in ["chrome", "Chrome.exe", "msedge", "MicrosoftEdge", "firefox", "brave", "opera", "opera_gx", "vivaldi", "Arc", "chromium"] {
            assert!(is_browser_process(b), "{b}");
        }
        for b in ["msedgewebview2", "arcgis", "code", "explorer", "operator", ""] {
            assert!(!is_browser_process(b), "{b}");
        }
    }

    #[test]
    fn title_hints_use_registrable_name() {
        assert_eq!(title_hints("youtube.com"), vec!["youtube.com", "youtube"]);
        assert_eq!(title_hints("web.whatsapp.com"), vec!["web.whatsapp.com", "whatsapp"]);
        assert_eq!(title_hints("music.youtube.com"), vec!["music.youtube.com", "youtube music", "music youtube"]);
        assert_eq!(title_hints("www.bbc.co.uk"), vec!["www.bbc.co.uk", "bbc"]);
        // Generic or too-short names are never matched alone.
        assert_eq!(title_hints("music.com"), vec!["music.com"]);
        assert_eq!(title_hints("x.com"), vec!["x.com"]);
        assert_eq!(title_hints("localhost"), vec!["localhost"]);
    }

    #[test]
    fn matches_titles() {
        let d = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let ym = d(&["music.youtube.com"]);
        assert_eq!(match_blocked_title(&ym, "Liked songs - YouTube Music - Google Chrome").as_deref(), Some("music.youtube.com"));
        assert_eq!(match_blocked_title(&ym, "Cats - YouTube - Google Chrome"), None);
        assert_eq!(match_blocked_title(&ym, "Music theory - Google Search - Google Chrome"), None);

        let wa = d(&["web.whatsapp.com"]);
        assert_eq!(match_blocked_title(&wa, "(3) WhatsApp - Personal - Microsoft Edge").as_deref(), Some("web.whatsapp.com"));
        assert_eq!(match_blocked_title(&wa, "Web design ideas - Google Search - Google Chrome"), None);

        let yt = d(&["youtube.com"]);
        assert_eq!(match_blocked_title(&yt, "Cats - YouTube - Google Chrome").as_deref(), Some("youtube.com"));
        assert_eq!(match_blocked_title(&yt, "notyoutube fan page - Mozilla Firefox"), None);

        let meta = d(&["meta.ai"]);
        assert_eq!(match_blocked_title(&meta, "Metadata editor - Opera"), None);
        assert_eq!(match_blocked_title(&meta, "Meta AI - Vivaldi").as_deref(), Some("meta.ai"));
    }
}
