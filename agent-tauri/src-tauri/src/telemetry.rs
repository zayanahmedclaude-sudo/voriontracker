//! File, USB/network-drive and transfer telemetry. Port of the Electron
//! fs.watch / WMI-polling code; volumes now come from Win32 instead of a
//! PowerShell CIM query every minute.

use crate::agent::{Agent, Once};
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const EXTERNAL_UPLOAD_DOMAINS: [&str; 8] = ["airforshare.com", "wetransfer.com", "dropbox.com", "drive.google.com", "mega.nz", "sendspace.com", "transfernow.net", "wormhole.app"];
const MAX_EVENTS: usize = 500;

#[derive(Clone)]
struct FileEvent { root_type: String, action: &'static str, path: String, size: u64, at: i64 }

#[derive(Default)]
pub struct Telemetry {
    events: Arc<Mutex<VecDeque<FileEvent>>>,
    watchers: Mutex<HashMap<PathBuf, RecommendedWatcher>>,
}

impl Telemetry {
    fn watch(&self, root: &Path, root_type: &str) {
        if !root.exists() || self.watchers.lock().contains_key(root) { return; }
        let events = self.events.clone();
        let root_type = root_type.to_string();
        let handler = move |res: notify::Result<notify::Event>| {
            let Ok(ev) = res else { return };
            let action = match ev.kind {
                EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(notify::event::ModifyKind::Name(_)) => "rename",
                EventKind::Modify(_) => "change",
                _ => return,
            };
            let mut q = events.lock();
            for p in ev.paths {
                let size = std::fs::metadata(&p).map(|m| if m.is_file() { m.len() } else { 0 }).unwrap_or(0);
                q.push_back(FileEvent { root_type: root_type.clone(), action, path: p.to_string_lossy().into_owned(), size, at: crate::state::now_ms() });
                while q.len() > MAX_EVENTS { q.pop_front(); }
            }
        };
        match notify::recommended_watcher(handler) {
            Ok(mut w) => {
                if let Err(e) = w.watch(root, RecursiveMode::Recursive) {
                    tracing::warn!("[TELEMETRY] Failed to watch root {}: {e}", root.display());
                    return;
                }
                self.watchers.lock().insert(root.to_path_buf(), w);
            }
            Err(e) => tracing::warn!("[TELEMETRY] Failed to watch root {}: {e}", root.display()),
        }
    }

    pub fn stop_watchers(&self) { self.watchers.lock().clear(); }

    fn recent(&self, since_ms: i64) -> Vec<FileEvent> {
        self.events.lock().iter().filter(|e| e.at >= since_ms).cloned().collect()
    }
}

fn user_roots() -> Vec<(PathBuf, &'static str)> {
    let mut out = Vec::new();
    if let Some(d) = dirs::desktop_dir() { out.push((d, "desktop")); }
    if let Some(d) = dirs::document_dir() { out.push((d, "documents")); }
    if let Some(d) = dirs::download_dir() { out.push((d, "downloads")); }
    out
}

pub async fn refresh_watched_roots(agent: &Arc<Agent>) {
    if !agent.st.lock().monitoring_active { return; }
    for (root, kind) in user_roots() { agent.telemetry.watch(&root, kind); }
    let volumes = tokio::task::spawn_blocking(crate::platform::mounted_volumes).await.unwrap_or_default();
    for v in volumes { agent.telemetry.watch(Path::new(&v.root_path), v.kind); }
}

pub async fn flush_file_telemetry(agent: &Arc<Agent>) {
    let batch = agent.telemetry.recent(crate::state::now_ms() - 60_000);
    if batch.is_empty() { return; }
    struct Group { root_type: String, count: u64, total: u64, samples: Vec<String>, latest: i64 }
    let mut grouped: Vec<(String, Group)> = Vec::new();
    for e in batch {
        let key = format!("{}:{}", e.root_type, e.action);
        let idx = grouped.iter().position(|(k, _)| *k == key).unwrap_or_else(|| {
            grouped.push((key.clone(), Group { root_type: e.root_type.clone(), count: 0, total: 0, samples: Vec::new(), latest: e.at }));
            grouped.len() - 1
        });
        let g = &mut grouped[idx].1;
        g.count += 1;
        g.total += e.size;
        g.latest = g.latest.max(e.at);
        if g.samples.len() < 5 { g.samples.push(e.path); }
    }
    let outgoing: Vec<Value> = grouped.iter().map(|(key, g)| {
        let event_type = if key.starts_with("usb:") { "usb_file_activity" } else if key.starts_with("network:") { "network_drive_file_activity" } else { "file_activity" };
        json!({
            "eventType": event_type, "category": "file",
            "severity": if g.count >= 25 || g.total >= 50 * 1024 * 1024 { "high" } else { "info" },
            "occurredAt": chrono::DateTime::from_timestamp_millis(g.latest).map(|d| d.to_rfc3339()).unwrap_or_default(),
            "details": { "rootType": g.root_type, "count": g.count, "totalBytes": g.total, "action": key.split(':').nth(1).unwrap_or(""), "samples": g.samples },
        })
    }).collect();
    let usb_mass = grouped.iter().find(|(_, g)| g.root_type == "usb" && g.count >= 25).map(|(_, g)| g.count);
    agent.flush_device_events(outgoing).await;
    if let Some(count) = usb_mass { agent.submit_security_event("usb_mass_write", &format!("{count} files"), "flagged_for_review").await; }
}

pub async fn detect_threshold_alerts(agent: &Arc<Agent>) {
    let recent = agent.telemetry.recent(crate::state::now_ms() - 10 * 60_000);
    let total: u64 = recent.iter().map(|e| e.size).sum();
    let downloads = recent.iter().filter(|e| e.root_type == "downloads").count();
    let usb = recent.iter().filter(|e| e.root_type == "usb").count();
    if total >= 100 * 1024 * 1024 { agent.submit_security_event("large_transfer_threshold", &format!("{}MB", total / (1024 * 1024)), "flagged_for_review").await; }
    if downloads >= 40 { agent.submit_security_event("mass_download_detected", &format!("{downloads} files"), "flagged_for_review").await; }
    if usb >= 25 { agent.submit_security_event("mass_copy_to_usb_detected", &format!("{usb} files"), "flagged_for_review").await; }
}

pub async fn run_minute_telemetry(agent: &Arc<Agent>) {
    let Some(_g) = Once::try_start(&agent.flags.telemetry) else { return };
    flush_file_telemetry(agent).await;
    detect_threshold_alerts(agent).await;
}

pub async fn scan_volume_changes(agent: &Arc<Agent>) {
    let Some(_g) = Once::try_start(&agent.flags.volume_scan) else { return };
    let volumes = tokio::task::spawn_blocking(crate::platform::mounted_volumes).await.unwrap_or_default();
    let next: HashSet<String> = volumes.iter().map(|v| format!("{}:{}", v.kind, v.id)).collect();
    let known = agent.st.lock().known_volume_ids.clone();
    let mut events = Vec::new();
    for v in &volumes {
        if !known.contains(&format!("{}:{}", v.kind, v.id)) {
            events.push(json!({ "eventType": if v.kind == "usb" { "usb_connected" } else { "network_drive_connected" }, "category": "device", "occurredAt": crate::state::now_iso(), "details": { "rootPath": v.root_path, "volumeId": v.id } }));
        }
    }
    for id in known.difference(&next) {
        let (kind, vid) = id.split_once(':').unwrap_or(("", id));
        events.push(json!({ "eventType": if kind == "usb" { "usb_disconnected" } else { "network_drive_disconnected" }, "category": "device", "occurredAt": crate::state::now_iso(), "details": { "volumeId": vid } }));
    }
    agent.st.lock().known_volume_ids = next;
    for e in events { agent.flush_device_events(vec![e]).await; }
    drop(_g);
    refresh_watched_roots(agent).await;
}

pub async fn scan_transfer_indicators(agent: &Arc<Agent>) {
    let Some(_g) = Once::try_start(&agent.flags.transfer_scan) else { return };
    let Some(win) = tokio::task::spawn_blocking(crate::platform::foreground_window).await.ok().flatten() else { return };
    let title = win.title.to_lowercase();
    if title.is_empty() { return; }
    let Some(domain) = EXTERNAL_UPLOAD_DOMAINS.iter().find(|d| title.contains(*d)) else { return };
    if crate::config::allowed_upload_domains().iter().any(|a| a == domain) { return; }
    agent.flush_device_events(vec![json!({
        "eventType": "external_upload_detected", "category": "transfer", "severity": "high", "occurredAt": crate::state::now_iso(),
        "details": { "domain": domain, "title": win.title, "allowlisted": false },
    })]).await;
    agent.submit_security_event("external_upload_detected", domain, "flagged_for_review").await;
}

/// The workspace shift from the policy bundle: start/end in minutes after
/// midnight (the end may be past midnight, e.g. 16:00 to 07:00) and the work
/// days (0 = Sunday; the day the shift starts). None on older servers.
fn workspace_shift(agent: &Agent) -> Option<(u32, u32, Vec<u64>)> {
    let start = crate::policy::parse_shift_time(&agent.store.get_str("trackingShiftStart"))?;
    let end = crate::policy::parse_shift_time(&agent.store.get_str("trackingShiftEnd"))?;
    let days = agent.store.get("trackingWorkDays").and_then(|v| v.as_array().map(|a| a.iter().filter_map(Value::as_u64).collect())).unwrap_or_default();
    Some((start, end, days))
}

/// Current weekday (0 = Sunday) and minutes after midnight in the workspace
/// timezone, or in this computer's timezone when none (or an unknown one) is set.
fn workspace_now(timezone: &str) -> (u64, u32) {
    if let Ok(z) = jiff::Timestamp::now().in_tz(timezone) {
        return (z.weekday().to_sunday_zero_offset() as u64, z.hour() as u32 * 60 + z.minute() as u32);
    }
    use chrono::{Datelike, Timelike};
    let n = chrono::Local::now();
    (n.weekday().num_days_from_sunday() as u64, n.hour() * 60 + n.minute())
}

/// True outside the shift window or when the shift-start day is not a work
/// day. An empty work-day list means every day is a work day.
fn outside_shift(start: u32, end: u32, days: &[u64], weekday: u64, minute: u32) -> bool {
    let start_day = if start == end || (start < end && (start..end).contains(&minute)) || (start > end && minute >= start) {
        Some(weekday)
    } else if start > end && minute < end {
        Some((weekday + 6) % 7) // the shift started yesterday
    } else {
        None
    };
    match start_day {
        Some(d) => !days.is_empty() && !days.contains(&d),
        None => true,
    }
}

/// True when `now` is not inside any server-resolved shift window
/// `[startUtc, endUtc)`. An empty list (all days off) is always after hours.
fn outside_windows(windows: &[Value], now: jiff::Timestamp) -> bool {
    !windows.iter().filter_map(crate::policy::parse_shift_window).any(|(start, end)| start <= now && now < end)
}

fn is_after_hours(agent: &Agent) -> bool {
    // Newer servers send this person's shifts as UTC windows; the agent only
    // checks membership and never works out shifts itself.
    if let Some(Value::Array(windows)) = agent.store.get("trackingShiftWindows") {
        return outside_windows(&windows, jiff::Timestamp::now());
    }
    match workspace_shift(agent) {
        Some((start, end, days)) => {
            let (weekday, minute) = workspace_now(&agent.store.get_str("trackingTimezone"));
            outside_shift(start, end, &days, weekday, minute)
        }
        None => {
            // Older servers send no shift: keep the fixed 08:00-19:00 office
            // hours in this computer's local time zone.
            use chrono::Timelike;
            let hour = chrono::Local::now().hour();
            hour < 8 || hour >= 19
        }
    }
}

pub async fn detect_after_hours(agent: &Arc<Agent>) {
    if !agent.st.lock().monitoring_active || !is_after_hours(agent) { return; }
    let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
    let app = {
        let mut s = agent.st.lock();
        if s.last_after_hours_day == today { return; }
        s.last_after_hours_day = today;
        s.last_active_app.clone()
    };
    let host = crate::platform::hostname();
    agent.submit_security_event("after_hours_activity", &host, "flagged_for_review").await;
    agent.flush_device_events(vec![json!({ "eventType": "after_hours_activity", "category": "schedule", "severity": "medium", "occurredAt": crate::state::now_iso(), "details": { "hostname": host, "activeApp": app } })]).await;
}

#[cfg(test)]
mod tests {
    use super::{outside_shift, outside_windows};
    use serde_json::json;

    #[test]
    fn shift_windows_membership() {
        let w = [json!({ "date": "2026-12-03", "startUtc": "2026-12-03T14:00:00.000Z", "endUtc": "2026-12-03T22:00:00.000Z" })];
        let at = |s: &str| s.parse::<jiff::Timestamp>().unwrap();
        assert!(!outside_windows(&w, at("2026-12-03T14:00:00Z")));
        assert!(!outside_windows(&w, at("2026-12-03T21:59:59Z")));
        assert!(outside_windows(&w, at("2026-12-03T22:00:00Z")));
        assert!(outside_windows(&w, at("2026-12-03T13:59:59Z")));
        assert!(outside_windows(&[], at("2026-12-03T15:00:00Z")));
    }

    #[test]
    fn day_shift() {
        let (s, e) = (9 * 60, 17 * 60);
        let weekdays = [1, 2, 3, 4, 5];
        assert!(!outside_shift(s, e, &weekdays, 1, 10 * 60));
        assert!(outside_shift(s, e, &weekdays, 1, 17 * 60));
        assert!(outside_shift(s, e, &weekdays, 1, 8 * 60));
        assert!(outside_shift(s, e, &weekdays, 0, 10 * 60));
        assert!(!outside_shift(s, e, &[], 0, 10 * 60));
    }

    #[test]
    fn overnight_shift_uses_start_day() {
        let (s, e) = (16 * 60, 7 * 60);
        let weekdays = [1, 2, 3, 4, 5];
        assert!(!outside_shift(s, e, &weekdays, 5, 20 * 60)); // Friday evening
        assert!(!outside_shift(s, e, &weekdays, 6, 3 * 60)); // Saturday early: Friday's shift
        assert!(outside_shift(s, e, &weekdays, 1, 3 * 60)); // Monday early: Sunday's shift
        assert!(outside_shift(s, e, &weekdays, 2, 12 * 60)); // midday gap
    }
}
