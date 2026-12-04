//! The UI window is created on demand and DESTROYED when closed, so WebView2
//! (the bulk of a desktop app's memory) only runs while someone is looking at
//! the tracker. The agent itself keeps running headless in the tray.

use tauri::window::Color;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

pub const MAIN: &str = "main";

pub fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    // Building a webview synchronously inside a tray/menu handler can
    // deadlock on Windows (wry#583); build it from the async runtime instead.
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if app.get_webview_window(MAIN).is_some() { return; }
        // Paint the theme's ground before the page loads (no white flash).
        let ground = if crate::platform::apps_use_light_theme() { Color(0xF6, 0xF7, 0xF3, 0xFF) } else { Color(0x0C, 0x0F, 0x14, 0xFF) };
        let built = WebviewWindowBuilder::new(&app, MAIN, WebviewUrl::App("index.html".into()))
            .title(crate::tray::BRAND)
            .inner_size(400.0, 660.0)
            .min_inner_size(360.0, 540.0)
            .resizable(true)
            .maximizable(false)
            .background_color(ground)
            .center()
            .focused(true)
            .visible(true)
            .build();
        match built {
            // Taskbar button: the hourglass tile with the current status light.
            Ok(w) => { let _ = w.set_icon(crate::tray::current_window_icon()); }
            Err(e) => tracing::error!("[WINDOW] could not open the tracker window: {e}"),
        }
    });
}

/// Draws attention to a new admin message (Electron used flashFrame).
pub fn flash(agent: &crate::agent::Agent) {
    if let Some(w) = agent.app.get_webview_window(MAIN) {
        let _ = w.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
}
