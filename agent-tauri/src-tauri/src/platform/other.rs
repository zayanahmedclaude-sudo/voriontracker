//! Non-Windows fallbacks. The fleet is Windows; these keep the crate building
//! on macOS/Linux and degrade features instead of failing.
use super::{ForegroundWindow, Frame, InputProbe, Location, MountedVolume};

pub fn protect(_data: &[u8]) -> Option<Vec<u8>> { None }
pub fn unprotect(_data: &[u8]) -> Option<Vec<u8>> { None }
pub fn idle_seconds() -> u64 { 0 }
pub fn is_session_locked() -> bool { false }
pub fn input_probe() -> Option<InputProbe> { None }
pub fn foreground_window() -> Option<ForegroundWindow> { None }
pub fn list_processes() -> Vec<(u32, String)> { Vec::new() }
pub fn terminate_processes_named(_exe: &str) -> usize { 0 }
pub fn mounted_volumes() -> Vec<MountedVolume> { Vec::new() }
pub fn capture_all_screens(_w: u32, _h: u32) -> Vec<Frame> { Vec::new() }
pub fn capture_primary(_w: u32, _h: u32) -> Option<Frame> { None }
pub fn protect_from_termination() {}
pub fn beep() {}
pub fn warning_box(title: &str, text: &str) { tracing::warn!("{title}: {text}"); }
pub fn set_pac_url(_url: Option<&str>) -> std::io::Result<()> { Ok(()) }
pub fn get_pac_url() -> Option<String> { None }
pub fn taskbar_is_light() -> bool { false }
pub fn remove_legacy_login_items() -> usize { 0 }
pub fn apps_use_light_theme() -> bool { false }
pub fn hostname() -> String { std::env::var("HOSTNAME").unwrap_or_else(|_| "unknown".into()) }
pub fn os_release() -> String { String::new() }
pub async fn device_location() -> Option<Location> { None }
pub fn open_url(url: &str) -> Result<(), String> {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    std::process::Command::new(opener).arg(url).spawn().map(|_| ()).map_err(|e| e.to_string())
}
