//! `HourKeepr Tracker.exe --enroll`: the first-install enrollment screen, run by
//! the (elevated) installer. Collects the employee name, the company's enrollment
//! code and the server URL, runs `VorionSupervisor.exe --install`, and shows
//! progress while an administrator approves the device in Dashboard > Devices.
//! Exit code 0 means enrolled.
//!
//! The code comes from the installer's `/ENROLL=<code>` switch through the
//! `VORION_ENROLL_CODE` environment variable (pre-filled, editable) and goes to
//! the supervisor the same way, never on a command line.

use serde_json::{json, Value};
use std::sync::atomic::{AtomicI32, Ordering};
use tauri::{Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

static EXIT_CODE: AtomicI32 = AtomicI32::new(1);

const ENROLL_CODE_ENV: &str = "VORION_ENROLL_CODE";

struct EnrollDefaults { server: String, enroll_code: String }

/** Upper case, no spaces or dashes; letters and digits only (server: lib/enrollment-codes.ts). */
fn normalize_code(raw: &str) -> String {
    raw.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}

#[tauri::command]
fn enroll_defaults(state: tauri::State<'_, EnrollDefaults>) -> Value {
    let user = std::env::var("USERNAME").unwrap_or_default();
    json!({
        "server": state.server,
        "enrollCode": state.enroll_code,
        "suggestedName": user,
        "computer": crate::platform::hostname(),
        "appVersion": crate::config::app_version(),
        "osVersion": crate::platform::os_release(),
    })
}

#[tauri::command]
async fn enroll_device(app: tauri::AppHandle, employee_name: String, server: String, enrollment_code: Option<String>) -> Result<Value, ()> {
    let name = employee_name.trim().to_string();
    let server = server.trim().to_string();
    let code = normalize_code(enrollment_code.as_deref().unwrap_or(""));
    if name.is_empty() || name.len() > 120 { return Ok(json!({ "ok": false, "error": "Enter the employee name for this computer." })); }
    if server.is_empty() { return Ok(json!({ "ok": false, "error": "Enter the HourKeepr server URL." })); }
    if code.len() > 64 { return Ok(json!({ "ok": false, "error": "That company code is too long. Copy it again from your admin." })); }
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf())).unwrap_or_default();
    let supervisor = exe_dir.join("VorionSupervisor.exe");
    let agent_path = std::env::current_exe().unwrap_or_default();
    let mut cmd = tokio::process::Command::new(&supervisor);
    cmd.args(["--install", "--server", &server, "--employee-name", &name, "--agent"]).arg(&agent_path)
        .stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    // The supervisor reads (and clears) the code from its environment.
    if code.is_empty() { cmd.env_remove(ENROLL_CODE_ENV); } else { cmd.env(ENROLL_CODE_ENV, &code); }
    #[cfg(windows)]
    { cmd.creation_flags(0x0800_0000); } // CREATE_NO_WINDOW
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return Ok(json!({ "ok": false, "error": format!("Could not start the HourKeepr supervisor service: {e}") })),
    };
    // Stream the supervisor's progress lines to the screen, and keep the last
    // one: on failure it carries the server's reason (e.g. an invalid code).
    let last_line = std::sync::Arc::new(parking_lot::Mutex::new(String::new()));
    let reader = if let Some(stderr) = child.stderr.take() {
        let app = app.clone();
        let last_line = last_line.clone();
        Some(tokio::spawn(async move {
            use tokio::io::AsyncBufReadExt;
            let mut lines = tokio::io::BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                *last_line.lock() = line.clone();
                let _ = app.emit("enroll-progress", line);
            }
        }))
    } else { None };
    let status = child.wait().await;
    if let Some(reader) = reader { let _ = reader.await; }
    match status {
        Ok(s) if s.success() => {
            EXIT_CODE.store(0, Ordering::SeqCst);
            Ok(json!({ "ok": true }))
        }
        Ok(_) => {
            let reason = last_line.lock().trim().to_string();
            let reason = reason.strip_prefix("ENROLL_ERROR: ").map(str::to_string);
            Ok(json!({ "ok": false, "error": reason.unwrap_or_else(|| "The device was not enrolled. Check the details and try again, or ask an administrator to approve it within 15 minutes.".into()) }))
        }
        Err(e) => Ok(json!({ "ok": false, "error": e.to_string() })),
    }
}

#[tauri::command]
fn enroll_finish(app: tauri::AppHandle) { app.exit(EXIT_CODE.load(Ordering::SeqCst)); }

pub fn run(args: &[String]) -> ! {
    let server = args.iter().position(|a| a == "--server").and_then(|i| args.get(i + 1)).cloned()
        .unwrap_or_else(|| "https://api.vorionsystems.com".into());
    // From the installer's /ENROLL= switch; removed from this process's
    // environment so only the supervisor child receives it (set explicitly).
    let enroll_code = normalize_code(&std::env::var(ENROLL_CODE_ENV).unwrap_or_default());
    std::env::remove_var(ENROLL_CODE_ENV);
    // The installer runs elevated, often as a different administrator account
    // (over-the-shoulder UAC). WebView2's default data folder lives in that
    // account's profile, which may be half-created or already used by a
    // non-elevated process; WebView2 then shows a blank window. Use a fresh,
    // machine-wide folder for each run instead.
    let webview_root = std::env::var_os("ProgramData").map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir).join("HourKeepr").join("setup-webview");
    if let Ok(entries) = std::fs::read_dir(&webview_root) {
        for e in entries.flatten() { let _ = std::fs::remove_dir_all(e.path()); }
    }
    let webview_dir = webview_root.join(format!("{}-{}", std::process::id(), chrono::Utc::now().timestamp_millis()));
    let _ = std::fs::create_dir_all(&webview_dir);
    let cleanup_dir = webview_dir.clone();
    let app = tauri::Builder::default()
        .manage(EnrollDefaults { server, enroll_code })
        .invoke_handler(tauri::generate_handler![enroll_defaults, enroll_device, enroll_finish])
        .setup(move |app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html#enroll".into()))
                .data_directory(webview_dir)
                .title("HourKeepr setup")
                .background_color(if crate::platform::apps_use_light_theme() { tauri::window::Color(0xF6, 0xF7, 0xF3, 0xFF) } else { tauri::window::Color(0x0C, 0x0F, 0x14, 0xFF) })
                .inner_size(440.0, 600.0)
                .resizable(false)
                .maximizable(false)
                .center()
                .always_on_top(true)
                .build()?;
            let _ = app.get_webview_window("main");
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the enrollment window");
    app.run(move |_, event: RunEvent| {
        // Best effort: WebView2 helper processes may still hold files; the
        // next setup run removes leftovers.
        if let RunEvent::Exit = event { let _ = std::fs::remove_dir_all(&cleanup_dir); }
    });
    std::process::exit(EXIT_CODE.load(Ordering::SeqCst));
}
