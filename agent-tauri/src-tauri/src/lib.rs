//! Vorion Tracker desktop agent (Tauri 2). Entry point and boot sequence.

mod admin;
mod agent;
mod ai_usage;
mod alerts;
mod commands;
mod config;
mod enroll;
mod integrity;
mod live;
mod mark;
mod notify;
mod platform;
mod policy;
mod scheduler;
mod screenshots;
#[cfg(windows)]
mod service;
mod state;
mod store;
mod supervisor;
mod telemetry;
mod timeline;
mod tray;
mod updater;
mod website_block;
mod window;

use agent::{employee_id_from_user, user_name_from, Agent};
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{Manager, RunEvent};

fn init_logging() -> Option<tracing_appender::non_blocking::WorkerGuard> {
    use tracing_subscriber::prelude::*;
    let dir = store::data_dir();
    let _ = std::fs::create_dir_all(&dir);
    let appender = tracing_appender::rolling::Builder::new()
        .rotation(tracing_appender::rolling::Rotation::DAILY)
        .filename_prefix("agent-debug")
        .filename_suffix("log")
        .max_log_files(7)
        .build(&dir)
        .ok()?;
    let (writer, guard) = tracing_appender::non_blocking(appender);
    let filter = tracing_subscriber::EnvFilter::try_from_env("VORION_LOG")
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,livekit=warn,libwebrtc=warn,rust_socketio=warn,rust_engineio=warn,tao=warn,wry=warn"));
    let registry = tracing_subscriber::registry().with(filter).with(tracing_subscriber::fmt::layer().with_ansi(false).with_writer(writer));
    if cfg!(debug_assertions) {
        let _ = registry.with(tracing_subscriber::fmt::layer()).try_init();
    } else {
        let _ = registry.try_init();
    }
    Some(guard)
}

pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--enroll") { enroll::run(&args); }
    let _log_guard = init_logging();
    std::panic::set_hook(Box::new(|info| tracing::error!("[AGENT] panic: {info}")));
    let supervised = args.iter().any(|a| a == "--supervised");
    let background = supervised || args.iter().any(|a| a == "--background");
    tracing::info!("[AGENT] starting v{} supervised={supervised}", config::app_version());
    let stale_login_items = platform::remove_legacy_login_items();
    if stale_login_items > 0 { tracing::info!("[AGENT] removed {stale_login_items} start-at-login entry(ies) left by the Vorion Tracker build"); }

    // Deny Task Manager / taskkill the right to end this process. Standard
    // users (employees) then get Access Denied; the only stop path is the
    // administrator-password prompt. Set VORION_NO_SELF_PROTECT=1 to opt out
    // while developing. An elevated administrator with SeDebugPrivilege can
    // still kill it, but the supervisor relaunches it within ~2 s.
    if std::env::var("VORION_NO_SELF_PROTECT").is_err() {
        platform::protect_from_termination();
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // Watchdog launches are health recovery, not a request for the UI.
            if argv.iter().any(|a| a == "--supervised" || a == "--background") { return; }
            window::show(app);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            commands::login,
            commands::logout,
            commands::get_status,
            commands::get_alerts,
            commands::sync_alerts,
            commands::mark_alert_read,
            commands::reply_message,
            commands::open_portal,
            commands::start_work,
            commands::start_break,
            commands::end_break,
            commands::checkout,
            commands::monitoring_notice,
            commands::updater_status,
            commands::updater_check,
            commands::updater_install,
            commands::request_admin_stop,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let agent = Agent::new(handle.clone(), supervised);
            app.manage(agent.clone());
            tray::create(&handle)?;
            if !background { window::show(&handle); }
            scheduler::start(agent.clone());
            tauri::async_runtime::spawn(boot(agent));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building HourKeepr");

    app.run(|app, event| {
        if let RunEvent::ExitRequested { api, code, .. } = event {
            // Closing the last window must not stop the agent. Only an
            // explicit exit (admin-approved quit, update install) carries a code.
            let quitting = app.try_state::<Arc<Agent>>().map(|a| a.st.lock().quitting).unwrap_or(false);
            if code.is_none() && !quitting { api.prevent_exit(); }
        }
    });
}

/// Port of the Electron app.whenReady() sequence.
async fn boot(agent: Arc<Agent>) {
    // First, before enrollment, sign-in or check-in: re-serve the last applied
    // website block so the AutoConfigURL left in the registry answers again
    // (or clear it when nothing is saved, e.g. after a crash).
    agent.blocker.restore(agent.store.get(website_block::STORE_KEY).as_ref()).await;
    screenshots::hydrate(&agent).await;
    if agent.refresh_device_enrollment().await {
        agent.start_monitoring().await;
    }
    agent.st.lock().status = state::Status::Offline;

    let token = agent.store.load_auth_token();
    if token.is_empty() {
        agent.emit("status-changed", json!({ "status": "offline" }));
        return;
    }
    let (name, eid) = (agent.store.get_str("userName"), agent.store.get_str("employeeId"));
    agent.persist_identity(Some(&token), Some(&name), Some(&eid), None);
    tracing::info!("[AUTH] restored session identity from local store ({eid})");
    alerts::start_sync(&agent);
    agent.realtime.connect(&agent);
    agent.emit("status-changed", json!({ "status": "offline", "userName": name, "employeeId": eid }));

    match agent.get("/api/auth").await {
        Ok(res) => {
            let user = res.get("user").or_else(|| res.get("profile")).cloned().unwrap_or(Value::Null);
            let next_token = res.get("token").and_then(Value::as_str).filter(|t| !t.is_empty()).map(str::to_string).unwrap_or_else(|| agent.token());
            let (n, e) = (user_name_from(&user), employee_id_from_user(&user));
            let mail = user.get("email").and_then(Value::as_str).map(str::to_string);
            agent.persist_identity(Some(&next_token), Some(&n), Some(&e), mail.as_deref());
            agent.sync_pending_disclosure_ack().await;
            tracing::info!("[AUTH] refreshed session identity ({e})");
            // Device capture may already be running (start_monitoring above),
            // in which case start_monitoring below does not sync policy.
            { let a = agent.clone(); tauri::async_runtime::spawn(async move { policy::sync_policies(&a).await }); }
            let status = agent.st.lock().status;
            agent.emit("status-changed", json!({ "status": status.as_str(), "userName": n, "employeeId": e }));
            agent.restore_current_session().await;
            agent.start_monitoring().await;
            tray::refresh(&agent);
        }
        Err(e) if e.status == 401 || e.status == 403 => {
            tracing::info!("[AUTH] background auth refresh rejected saved session; clearing cached identity");
            agent.invalidate_employee_credential("stored session rejected");
        }
        Err(e) => tracing::warn!("[AUTH] background auth refresh failed — keeping cached identity: {e}"),
    }
}
