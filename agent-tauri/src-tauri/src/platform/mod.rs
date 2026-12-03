//! OS integration. Everything here calls Win32 directly; nothing spawns
//! PowerShell, tasklist, taskkill or WMI (each of those used to cost a new
//! process per call and looked suspicious to antivirus heuristics).

#[cfg(windows)]
mod windows_impl;
#[cfg(windows)]
pub use windows_impl::*;

#[cfg(not(windows))]
mod other;
#[cfg(not(windows))]
pub use other::*;

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct ForegroundWindow {
    /// Executable name without extension, e.g. "chrome" (matches the value the
    /// Electron agent reported through Get-Process).
    pub process_name: String,
    pub title: String,
}

/// One integrity poll: the tick (ms) of the last keyboard/mouse input, the
/// tick when it was read, and the cursor position (None when unavailable).
/// Never leaves the computer; only window aggregates are uploaded.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct InputProbe {
    pub last_input_tick: u32,
    pub now_tick: u32,
    pub cursor: Option<(i32, i32)>,
}

#[derive(Debug, Clone)]
pub struct MountedVolume {
    pub id: String,
    pub root_path: String,
    /// "usb" or "network"
    pub kind: &'static str,
}

/// A captured screen as tightly packed BGRA rows.
pub struct Frame {
    #[allow(dead_code)]
    pub width: u32,
    #[allow(dead_code)]
    pub height: u32,
    pub bgra: Vec<u8>,
}

#[derive(Debug, Clone, Copy, serde::Serialize)]
pub struct Location {
    pub latitude: f64,
    pub longitude: f64,
    pub accuracy: f64,
}
