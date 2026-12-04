//! System tray. There is deliberately no plain "Quit": stopping the tracker
//! requires Windows administrator credentials.
//!
//! The icon is the HourKeepr hourglass whose lower glass is the status light
//! (brand kit 02 App icons/tray-*): Daylight while recording, amber on break
//! or paused, grey when not recording. The window's taskbar button shows the
//! same state on the app-icon tile. Tooltip and menu follow the agent state.

use crate::agent::Agent;
use crate::mark::{self, MarkState};
use crate::state::Status;
use parking_lot::Mutex;
use std::sync::Arc;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

pub const TRAY_ID: &str = "vorion-tray";
pub const BRAND: &str = "HourKeepr";
/// Tray bitmap size; Windows scales it to the taskbar's DPI.
const TRAY_PX: u32 = 32;
/// Taskbar-button (window) icon size.
const WINDOW_PX: u32 = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrayState { Off, Tracking, Paused, Offline }

impl TrayState {
    fn mark(self) -> MarkState {
        match self {
            // Offline still records on this computer and syncs later.
            TrayState::Tracking | TrayState::Offline => MarkState::Recording,
            TrayState::Paused => MarkState::Break,
            TrayState::Off => MarkState::Offline,
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct View {
    state: TrayState,
    label: String,
    tooltip: String,
    /// None: no work session (break item disabled). Some(true): on break.
    on_break: Option<bool>,
    /// The taskbar uses the light theme (tray strokes switch to dark ink).
    light: bool,
}

/// Last view applied to the tray, so frequent status broadcasts only touch
/// the tray when something visible changed.
static LAST: Mutex<Option<View>> = Mutex::new(None);

fn view_of(agent: &Agent) -> View {
    let s = agent.st.lock();
    let who = if s.user_name.is_empty() { String::new() } else { format!(" · {}", s.user_name) };
    let signed_in = !s.token.is_empty();
    let (state, label) = if s.monitoring_active && signed_in && s.heartbeat_failing {
        (TrayState::Offline, "Offline · saving on this computer".to_string())
    } else if !s.monitoring_active {
        (TrayState::Off, "Not recording".to_string())
    } else if s.work_session_active && s.status == Status::Break {
        (TrayState::Paused, "On break · recording paused".to_string())
    } else if s.work_session_active && s.system_locked {
        (TrayState::Paused, "Paused · screen locked".to_string())
    } else if s.work_session_active && s.status == Status::Idle {
        (TrayState::Tracking, format!("Idle{who}"))
    } else if s.work_session_active {
        (TrayState::Tracking, format!("Recording{who}"))
    } else if signed_in {
        (TrayState::Off, "Not checked in".to_string())
    } else {
        (TrayState::Off, "Not signed in".to_string())
    };
    let status = match state {
        TrayState::Tracking if s.status == Status::Idle => "Idle",
        TrayState::Tracking => "Recording",
        TrayState::Paused if s.status == Status::Break => "On break",
        TrayState::Paused => "Paused",
        TrayState::Offline => "Offline",
        TrayState::Off if signed_in => "Not checked in",
        TrayState::Off => "Not recording",
    };
    let tooltip = format!("{BRAND} · {status}");
    let on_break = (s.work_session_active && !s.session_id.is_empty()).then_some(s.status == Status::Break);
    drop(s);
    View { state, label, tooltip, on_break, light: crate::platform::taskbar_is_light() }
}

fn build_menu(app: &AppHandle, view: &View) -> tauri::Result<Menu<tauri::Wry>> {
    let status = MenuItem::with_id(app, "status", &view.label, false, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", format!("Open {BRAND}"), true, None::<&str>)?;
    let break_label = if view.on_break == Some(true) { "End break" } else { "Start break" };
    let brk = MenuItem::with_id(app, "break", break_label, view.on_break.is_some(), None::<&str>)?;
    let updates = MenuItem::with_id(app, "updates", "Check for updates", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "admin-stop", "Stop tracker (administrator)…", true, None::<&str>)?;
    Menu::with_items(app, &[
        &status,
        &PredefinedMenuItem::separator(app)?,
        &open,
        &brk,
        &updates,
        &PredefinedMenuItem::separator(app)?,
        &stop,
    ])
}

fn tray_icon(state: TrayState, light: bool) -> Image<'static> {
    Image::new_owned(mark::render(TRAY_PX, state.mark(), light, false), TRAY_PX, TRAY_PX)
}

fn window_icon(state: TrayState) -> Image<'static> {
    Image::new_owned(mark::render(WINDOW_PX, state.mark(), false, true), WINDOW_PX, WINDOW_PX)
}

/// Taskbar icon for the tracker window in the current state (window.rs
/// applies it when the window opens).
pub fn current_window_icon() -> Image<'static> {
    window_icon(LAST.lock().as_ref().map(|v| v.state).unwrap_or(TrayState::Off))
}

fn toggle_break(app: &AppHandle) {
    let Some(agent) = app.try_state::<Arc<Agent>>() else { return };
    let a = agent.inner().clone();
    tauri::async_runtime::spawn(async move {
        let start = a.st.lock().status != Status::Break;
        let r = a.change_break(start).await;
        if !r.get("ok").and_then(serde_json::Value::as_bool).unwrap_or(false) {
            let msg = r.get("error").and_then(serde_json::Value::as_str).unwrap_or("The break could not be changed.").to_string();
            crate::notify::toast(&a, BRAND, &msg);
        }
        refresh(&a);
    });
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let view = View {
        state: TrayState::Off,
        label: "Not recording".into(),
        tooltip: format!("{BRAND} · Not recording"),
        on_break: None,
        light: crate::platform::taskbar_is_light(),
    };
    let menu = build_menu(app, &view)?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(tray_icon(view.state, view.light))
        .tooltip(&view.tooltip)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => crate::window::show(app),
            "break" => toggle_break(app),
            "updates" => {
                crate::window::show(app);
                if let Some(agent) = app.try_state::<Arc<Agent>>() {
                    let a = agent.inner().clone();
                    tauri::async_runtime::spawn(async move { crate::updater::check(&a, true).await; });
                }
            }
            "admin-stop" => {
                // Native Windows credential prompt via the LocalSystem service.
                if let Err(e) = crate::admin::request_admin_stop() {
                    tracing::warn!("[ADMIN] could not launch the stop prompt: {e}");
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                crate::window::show(tray.app_handle());
            }
        })
        .build(app)?;
    *LAST.lock() = Some(view);
    Ok(())
}

/// Brings the tray (and the window's taskbar icon) in line with the agent
/// state. Cheap when nothing changed.
pub fn refresh(agent: &Agent) {
    let view = view_of(agent);
    if LAST.lock().as_ref() == Some(&view) { return; }
    let app = agent.app.clone();
    let _ = agent.app.run_on_main_thread(move || {
        let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
        let previous = LAST.lock().clone();
        if previous.as_ref() == Some(&view) { return; }
        if let Ok(menu) = build_menu(&app, &view) { let _ = tray.set_menu(Some(menu)); }
        let _ = tray.set_tooltip(Some(&view.tooltip));
        let (old_state, old_light) = previous.as_ref().map(|p| (Some(p.state), p.light)).unwrap_or((None, false));
        if old_state != Some(view.state) || old_light != view.light {
            let _ = tray.set_icon(Some(tray_icon(view.state, view.light)));
        }
        if old_state != Some(view.state) {
            if let Some(w) = app.get_webview_window(crate::window::MAIN) { let _ = w.set_icon(window_icon(view.state)); }
        }
        *LAST.lock() = Some(view);
    });
}
