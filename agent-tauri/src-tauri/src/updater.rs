//! Signed auto-update from GitHub Releases (tauri-plugin-updater). Same flow
//! as electron-updater: check after 15 s and every 4 h, download in the
//! background, install only when the employee chooses, and coordinate with
//! the supervisor so it does not relaunch the old binary mid-install.

use crate::agent::Agent;
use crate::config;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri_plugin_updater::UpdaterExt;

#[derive(Default)]
pub struct UpdaterState {
    checking: AtomicBool,
    manual: AtomicBool,
    downloaded: Mutex<Option<(tauri_plugin_updater::Update, Vec<u8>)>>,
}

impl UpdaterState {
    pub fn status(&self) -> Value {
        let downloaded = self.downloaded.lock();
        json!({
            "currentVersion": config::app_version(),
            "isPackaged": !config::is_dev(),
            "releaseOwner": config::UPDATE_RELEASE_OWNER,
            "releaseRepo": config::UPDATE_RELEASE_REPO,
            "checking": self.checking.load(Ordering::Acquire),
            "downloaded": downloaded.is_some(),
            "downloadedVersion": downloaded.as_ref().map(|(u, _)| u.version.clone()).unwrap_or_default(),
        })
    }
}

fn friendly(e: &str) -> String {
    let l = e.to_lowercase();
    if l.contains("signature") { return "The downloaded update could not be verified. Please publish the release files again.".into(); }
    if l.contains("404") || l.contains("not found") { return "The update release or one of its files was not found on GitHub.".into(); }
    if l.contains("50") && (l.contains("gateway") || l.contains("status")) { return "GitHub was temporarily unavailable while checking for updates. The agent will retry automatically.".into(); }
    if l.contains("dns") || l.contains("connect") || l.contains("timed out") || l.contains("network") { return "Unable to check for updates. Check your internet connection and try again.".into(); }
    e.to_string()
}

pub async fn check(agent: &Arc<Agent>, manual: bool) -> Value {
    let u = &agent.updater;
    if config::is_dev() {
        let message = "Updates are only available in packaged builds.";
        if manual { agent.emit("updater:error", merge(u.status(), json!({ "message": message }))); }
        return json!({ "ok": false, "error": message });
    }
    if u.downloaded.lock().is_some() {
        let v = u.downloaded.lock().as_ref().map(|(x, _)| x.version.clone()).unwrap_or_default();
        agent.emit("updater:downloaded", merge(u.status(), json!({ "version": v })));
        return json!({ "ok": true, "downloaded": true });
    }
    if u.checking.swap(true, Ordering::AcqRel) {
        let message = "An update check is already in progress.";
        if manual { agent.emit("updater:error", merge(u.status(), json!({ "message": message }))); }
        return json!({ "ok": false, "error": message });
    }
    u.manual.store(manual, Ordering::Release);
    if manual { agent.emit("updater:checking", u.status()); }
    tracing::info!("[UPDATER] checking for updates (current {})", config::app_version());

    let result = async {
        let updater = agent.app.updater().map_err(|e| e.to_string())?;
        updater.check().await.map_err(|e| e.to_string())
    }.await;

    let update = match result {
        Ok(Some(update)) => update,
        Ok(None) => {
            u.checking.store(false, Ordering::Release);
            tracing::info!("[UPDATER] update not available");
            if manual { agent.emit("updater:not-available", u.status()); }
            return json!({ "ok": true });
        }
        Err(e) => {
            u.checking.store(false, Ordering::Release);
            let message = friendly(&e);
            tracing::error!("[UPDATER] check failed: {e}");
            if manual { agent.emit("updater:error", merge(u.status(), json!({ "message": message }))); }
            return json!({ "ok": false, "error": message });
        }
    };

    // Update rings (server decides per company): early, stable (up to the version
    // platform staff released to everyone) or paused. If the server can't be
    // asked (offline, older server), install as before.
    let policy_path = format!("/api/agent/update-policy?version={}", update.version);
    if let Ok(policy) = agent.get(&policy_path).await {
        let policy = policy.get("data").cloned().unwrap_or(policy);
        if policy.get("allowed").and_then(serde_json::Value::as_bool) == Some(false) {
            u.checking.store(false, Ordering::Release);
            let ring = policy.get("ring").and_then(serde_json::Value::as_str).unwrap_or("stable");
            tracing::info!("[UPDATER] {} is available but held back by this company's '{ring}' update ring", update.version);
            if manual { agent.emit("updater:not-available", u.status()); }
            return json!({ "ok": true, "heldBack": true, "ring": ring });
        }
    }

    tracing::info!("[UPDATER] update available: {}", update.version);
    agent.emit("updater:available", merge(u.status(), json!({ "version": update.version })));
    let mut received = 0usize;
    let a = agent.clone();
    let bytes = update.download(move |chunk, total| {
        received += chunk;
        if let Some(t) = total.filter(|t| *t > 0) {
            a.emit("updater:progress", json!({ "percent": received as f64 * 100.0 / t as f64 }));
        }
    }, || {}).await;
    u.checking.store(false, Ordering::Release);
    match bytes {
        Ok(bytes) => {
            let version = update.version.clone();
            *u.downloaded.lock() = Some((update, bytes));
            tracing::info!("[UPDATER] update downloaded: {version}");
            agent.emit("updater:downloaded", merge(u.status(), json!({ "version": version })));
            // Background downloads never restart an active shift.
            crate::notify::toast(agent, "HourKeepr update ready", &format!("Version {version} has downloaded. Open the tracker when you are ready to update. Your device registration will be kept."));
            json!({ "ok": true })
        }
        Err(e) => {
            let message = friendly(&e.to_string());
            tracing::error!("[UPDATER] download failed: {e}");
            if manual { agent.emit("updater:error", merge(u.status(), json!({ "message": message }))); }
            json!({ "ok": false, "error": message })
        }
    }
}

pub async fn install(agent: &Arc<Agent>) -> Value {
    let Some((update, bytes)) = agent.updater.downloaded.lock().clone() else {
        let message = "No downloaded update is ready to install.";
        agent.emit("updater:error", merge(agent.updater.status(), json!({ "message": message })));
        return json!({ "ok": false, "error": message });
    };
    tracing::info!("[UPDATER] cleanup before restart started");
    // Flush durable state first; attendance stays open on the server and is
    // restored by the new version after it starts.
    agent.finish_timeline_activity().await;
    agent.flush_timeline().await;
    agent.stop_live_view(false, None).await;
    for _ in 0..90 {
        if !agent.queue.busy() && !agent.flags.capturing.load(Ordering::Acquire) { break; }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    if cfg!(windows) && !config::is_dev() {
        if let Err(e) = crate::supervisor::begin_update().await {
            let message = format!("Unable to prepare the supervisor for installation: {e}");
            tracing::error!("[UPDATER] {message}");
            agent.emit("updater:error", merge(agent.updater.status(), json!({ "message": message })));
            return json!({ "ok": false, "error": message });
        }
        tracing::info!("[UPDATER] supervisor restart suppression enabled");
    }
    agent.blocker.remove().await;
    // Packaged Windows builds: the supervisor service installs the update as
    // SYSTEM (signature + version checked there), so employees never get an
    // administrator prompt. The bytes were already verified against the
    // updater signature by `download`.
    if cfg!(windows) && !config::is_dev() {
        match install_through_supervisor(&update.version, &bytes).await {
            Ok(true) => {
                tracing::info!("[UPDATER] {} is installing through the supervisor", update.version);
                agent.emit("updater:installing", merge(agent.updater.status(), json!({ "version": update.version })));
                return json!({ "ok": true });
            }
            Ok(false) => tracing::warn!("[UPDATER] supervisor cannot install updates; using the interactive installer"),
            Err(e) => {
                let message = format!("The update could not be installed: {e}");
                tracing::error!("[UPDATER] {message}");
                agent.emit("updater:error", merge(agent.updater.status(), json!({ "message": message })));
                return json!({ "ok": false, "error": message });
            }
        }
    }
    // Fallback (older supervisor, development): launches the installer and
    // exits this process; Windows asks for administrator rights.
    match update.install(bytes) {
        Ok(()) => json!({ "ok": true }),
        Err(e) => {
            let message = friendly(&e.to_string());
            agent.emit("updater:error", merge(agent.updater.status(), json!({ "message": message })));
            json!({ "ok": false, "error": message })
        }
    }
}

/// Writes the installer to this user's temp folder and asks the supervisor to
/// run it. Ok(false) = the supervisor predates the command.
async fn install_through_supervisor(version: &str, bytes: &[u8]) -> anyhow::Result<bool> {
    let safe: String = version.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-').collect();
    let path = std::env::temp_dir().join(format!("HourKeeprTrackerSetup-{safe}.exe"));
    tokio::fs::write(&path, bytes).await?;
    match crate::supervisor::install_update(&path).await? {
        crate::supervisor::InstallUpdate::Started => Ok(true),
        crate::supervisor::InstallUpdate::Unsupported => Ok(false),
    }
}

fn merge(mut a: Value, b: Value) -> Value {
    if let (Some(a), Value::Object(b)) = (a.as_object_mut(), b) { for (k, v) in b { a.insert(k, v); } }
    a
}
