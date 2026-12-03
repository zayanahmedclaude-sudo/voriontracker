//! System tray. There is deliberately no plain "Quit": stopping the tracker
//! requires Windows administrator credentials.
//!
//! The icon carries a small status dot (drawn at runtime over the app icon)
//! and the tooltip and menu follow the agent state: tracking, paused / on
//! break, offline, or not tracking.

use crate::agent::Agent;
use crate::state::Status;
use parking_lot::Mutex;
use std::sync::Arc;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

pub const TRAY_ID: &str = "vorion-tray";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrayState { Off, Tracking, Paused, Offline }

impl TrayState {
    /// Dot colour (RGB). Matches the window's pill colours.
    fn color(self) -> [u8; 3] {
        match self {
            TrayState::Tracking => [0x5B, 0xE4, 0x9B],
            TrayState::Paused => [0xFF, 0xC6, 0x5C],
            TrayState::Offline => [0xFF, 0x8A, 0x8A],
            TrayState::Off => [0x8A, 0x93, 0xA5],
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
}

/// Last view applied to the tray, so frequent status broadcasts only touch
/// the tray when something visible changed.
static LAST: Mutex<Option<View>> = Mutex::new(None);

fn view_of(agent: &Agent) -> View {
    let s = agent.st.lock();
    let who = if s.user_name.is_empty() { String::new() } else { format!(" — {}", s.user_name) };
    let signed_in = !s.token.is_empty();
    let (state, label) = if s.monitoring_active && signed_in && s.heartbeat_failing {
        (TrayState::Offline, "● Offline · saving on this computer".to_string())
    } else if !s.monitoring_active {
        (TrayState::Off, "○ Not tracking".to_string())
    } else if s.work_session_active && s.status == Status::Break {
        (TrayState::Paused, "● On break · tracking paused".to_string())
    } else if s.work_session_active && s.system_locked {
        (TrayState::Paused, "● Paused · screen locked".to_string())
    } else if s.work_session_active && s.status == Status::Idle {
        (TrayState::Tracking, format!("● Idle{who}"))
    } else if s.work_session_active {
        (TrayState::Tracking, format!("● Tracking{who}"))
    } else if signed_in {
        (TrayState::Off, "○ Not checked in".to_string())
    } else {
        (TrayState::Off, "○ Not signed in".to_string())
    };
    let tooltip = match state {
        TrayState::Tracking if s.status == Status::Idle => "Shiftora · Idle".to_string(),
        TrayState::Tracking => "Shiftora · Tracking".to_string(),
        TrayState::Paused if s.status == Status::Break => "Shiftora · On break".to_string(),
        TrayState::Paused => "Shiftora · Paused".to_string(),
        TrayState::Offline => "Shiftora · Offline".to_string(),
        TrayState::Off if signed_in => "Shiftora · Not checked in".to_string(),
        TrayState::Off => "Shiftora · Not tracking".to_string(),
    };
    let on_break = (s.work_session_active && !s.session_id.is_empty()).then_some(s.status == Status::Break);
    View { state, label, tooltip, on_break }
}

fn build_menu(app: &AppHandle, view: &View) -> tauri::Result<Menu<tauri::Wry>> {
    let status = MenuItem::with_id(app, "status", &view.label, false, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "Open Shiftora", true, None::<&str>)?;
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

/// The app icon with a status dot in the bottom-right corner.
fn icon_for(app: &AppHandle, state: TrayState) -> Option<Image<'static>> {
    let base = app.default_window_icon()?;
    let (w, h) = (base.width(), base.height());
    let mut rgba = base.rgba().to_vec();
    if w == 0 || h == 0 || rgba.len() != (w * h * 4) as usize { return Some(Image::new_owned(rgba, w, h)); }
    let size = w.min(h) as f32;
    let r = size * 0.25; // dot radius
    let ring = (size * 0.07).max(1.0); // dark outline so the dot reads on any taskbar
    let (cx, cy) = (w as f32 - r - ring, h as f32 - r - ring);
    let fill = state.color();
    let outline = [0x0C_u8, 0x0F, 0x14];
    for y in 0..h {
        for x in 0..w {
            let d = ((x as f32 + 0.5 - cx).powi(2) + (y as f32 + 0.5 - cy).powi(2)).sqrt();
            let outer = (r + ring + 0.5 - d).clamp(0.0, 1.0);
            if outer <= 0.0 { continue; }
            let inner = (r + 0.5 - d).clamp(0.0, 1.0);
            let i = ((y * w + x) * 4) as usize;
            let px = &mut rgba[i..i + 4];
            // Outline first, then the coloured dot over it (both antialiased).
            for k in 0..3 {
                let with_ring = px[k] as f32 * (1.0 - outer) + outline[k] as f32 * outer;
                px[k] = (with_ring * (1.0 - inner) + fill[k] as f32 * inner).round() as u8;
            }
            px[3] = (px[3] as f32 + (255.0 - px[3] as f32) * outer).round() as u8;
        }
    }
    Some(Image::new_owned(rgba, w, h))
}

fn toggle_break(app: &AppHandle) {
    let Some(agent) = app.try_state::<Arc<Agent>>() else { return };
    let a = agent.inner().clone();
    tauri::async_runtime::spawn(async move {
        let start = a.st.lock().status != Status::Break;
        let r = a.change_break(start).await;
        if !r.get("ok").and_then(serde_json::Value::as_bool).unwrap_or(false) {
            let msg = r.get("error").and_then(serde_json::Value::as_str).unwrap_or("The break could not be changed.").to_string();
            crate::notify::toast(&a, "Shiftora", &msg);
        }
        refresh(&a);
    });
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let view = View { state: TrayState::Off, label: "○ Not tracking".into(), tooltip: "Shiftora · Not tracking".into(), on_break: None };
    let menu = build_menu(app, &view)?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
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
        });
    if let Some(icon) = icon_for(app, view.state) { builder = builder.icon(icon); }
    builder.build(app)?;
    *LAST.lock() = Some(view);
    Ok(())
}

/// Brings the tray in line with the agent state. Cheap when nothing changed.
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
        if previous.map(|p| p.state) != Some(view.state) {
            if let Some(icon) = icon_for(&app, view.state) { let _ = tray.set_icon(Some(icon)); }
        }
        *LAST.lock() = Some(view);
    });
}
