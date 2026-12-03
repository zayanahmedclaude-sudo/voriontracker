//! Windows toast notifications. Clicking a toast opens the tracker window.

use crate::agent::Agent;
use std::sync::Arc;

#[cfg(windows)]
pub fn toast(agent: &Arc<Agent>, title: &str, body: &str) {
    use tauri_winrt_notification::{Duration, Toast};
    // The installer registers this AppUserModelID on the Start menu shortcut.
    let app_id = agent_app_id(agent);
    let handle = agent.app.clone();
    let result = Toast::new(&app_id)
        .title(title)
        .text1(body)
        .duration(Duration::Short)
        .on_activated(move |_| {
            let h = handle.clone();
            let _ = handle.run_on_main_thread(move || crate::window::show(&h));
            Ok(())
        })
        .show();
    if let Err(e) = result { tracing::warn!("[NOTIFY] toast failed: {e}"); }
}

#[cfg(windows)]
fn agent_app_id(agent: &Arc<Agent>) -> String {
    if crate::config::is_dev() {
        // Unregistered AUMIDs are dropped by Windows; borrow PowerShell's in dev.
        tauri_winrt_notification::Toast::POWERSHELL_APP_ID.to_string()
    } else {
        agent.app.config().identifier.clone()
    }
}

#[cfg(not(windows))]
pub fn toast(_agent: &Arc<Agent>, title: &str, body: &str) { tracing::info!("[NOTIFY] {title}: {body}"); }
