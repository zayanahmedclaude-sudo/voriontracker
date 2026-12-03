//! Tauri commands invoked by the UI (replaces Electron ipcMain handlers).
//! Commands are only reachable from this app's own window; the webview has
//! no other permissions (see capabilities/default.json).

use crate::agent::Agent;
use serde_json::Value;
use std::sync::Arc;
use tauri::State;

type A<'a> = State<'a, Arc<Agent>>;

#[tauri::command]
pub async fn login(agent: A<'_>, email: String, password: String) -> Result<Value, ()> {
    Ok(agent.inner().login(&email, &password).await)
}

#[tauri::command]
pub async fn logout(agent: A<'_>) -> Result<Value, ()> { Ok(agent.inner().logout().await) }

#[tauri::command]
pub fn get_status(agent: A<'_>) -> Value { agent.status_payload() }

#[tauri::command]
pub fn get_alerts(agent: A<'_>) -> Value { Value::Array(crate::alerts::stored(agent.inner())) }

#[tauri::command]
pub async fn sync_alerts(agent: A<'_>) -> Result<Value, ()> { Ok(Value::Array(crate::alerts::sync(agent.inner(), true).await)) }

#[tauri::command]
pub async fn mark_alert_read(agent: A<'_>, id: String) -> Result<Value, ()> { Ok(crate::alerts::mark_read(agent.inner(), &id).await) }

#[tauri::command]
pub async fn reply_message(agent: A<'_>, id: String, body: String) -> Result<Value, ()> { Ok(crate::alerts::reply(agent.inner(), &id, &body).await) }

/// Opens one of the employee's own web pages on the agent's server in the
/// default browser. Only these paths are allowed.
#[tauri::command]
pub fn open_portal(agent: A<'_>, page: String) -> Value {
    const PAGES: [&str; 4] = ["me/shots", "me/privacy", "me/time", "me/inbox"];
    let Some(path) = PAGES.iter().find(|p| **p == page) else {
        return serde_json::json!({ "ok": false, "error": "Unknown page" });
    };
    let url = match url::Url::parse(&agent.server_url()).and_then(|b| b.join(path)) {
        Ok(u) if matches!(u.scheme(), "https" | "http") => u,
        _ => return serde_json::json!({ "ok": false, "error": "The server address is not valid." }),
    };
    match crate::platform::open_url(url.as_str()) {
        Ok(()) => serde_json::json!({ "ok": true }),
        Err(e) => serde_json::json!({ "ok": false, "error": e }),
    }
}

#[tauri::command]
pub async fn start_work(agent: A<'_>) -> Result<Value, ()> { Ok(agent.inner().start_work_session().await) }

#[tauri::command]
pub async fn start_break(agent: A<'_>) -> Result<Value, ()> { Ok(agent.inner().change_break(true).await) }

#[tauri::command]
pub async fn end_break(agent: A<'_>) -> Result<Value, ()> { Ok(agent.inner().change_break(false).await) }

#[tauri::command]
pub async fn checkout(agent: A<'_>) -> Result<Value, ()> { Ok(agent.inner().checkout_work_session().await) }

#[tauri::command]
pub fn monitoring_notice() -> &'static str { crate::config::DISCLOSURE_NOTICE_TEXT }

#[tauri::command]
pub fn updater_status(agent: A<'_>) -> Value { agent.updater_status() }

#[tauri::command]
pub async fn updater_check(agent: A<'_>) -> Result<Value, ()> { Ok(crate::updater::check(agent.inner(), true).await) }

#[tauri::command]
pub async fn updater_install(agent: A<'_>) -> Result<Value, ()> { Ok(crate::updater::install(agent.inner()).await) }

/// Launches the native Windows administrator credential prompt (through the
/// LocalSystem supervisor). Nothing is typed into the app window.
#[tauri::command]
pub fn request_admin_stop() -> Result<Value, ()> {
    match crate::admin::request_admin_stop() {
        Ok(()) => Ok(serde_json::json!({ "ok": true })),
        Err(e) => Ok(serde_json::json!({ "ok": false, "error": e })),
    }
}
