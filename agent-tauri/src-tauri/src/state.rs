//! Mutable agent state. Guarded by one short-lived lock; never held across an
//! `.await`.

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::time::Instant;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status { Offline, Active, Break, Idle }

impl Status {
    pub fn as_str(self) -> &'static str {
        match self { Status::Offline => "offline", Status::Active => "active", Status::Break => "break", Status::Idle => "idle" }
    }
}

pub struct State {
    pub token: String,
    pub user_name: String,
    pub user_email: String,
    pub employee_id: String,
    pub session_id: String,
    pub agent_id: String,
    pub status: Status,
    pub monitoring_active: bool,
    pub work_session_active: bool,
    pub session_started_at: i64, // epoch ms, 0 when none
    /// Completed break time (ms) in the current work session.
    pub break_ms: i64,
    /// Epoch ms when the open break started, 0 when not on a break.
    pub break_started_at: i64,
    pub capture_interval_sec: u64,
    /// Seconds without keyboard/mouse input before the agent marks the user
    /// idle. Workspace setting (policy bundle `tracking.idleAfterSec`).
    pub idle_after_sec: u64,
    pub system_locked: bool,

    pub device_token: String,
    pub device_registration_id: String,
    /// The company this device is enrolled in (Phase 7.4). Learned only from
    /// device-authenticated sources (the supervisor's enrollment record and
    /// /api/agent/device), never from an employee sign-in, and sent on every
    /// request as X-Vorion-Workspace so the server can refuse another
    /// company's account on this computer.
    pub workspace_id: String,
    /// Company display name from the heartbeat (shown in the window header).
    pub workspace_name: String,
    /// Platform maintenance mode (heartbeat): capture and queueing continue.
    pub maintenance_on: bool,
    pub maintenance_message: String,
    /// Set when the server refused a request with workspace_mismatch.
    pub workspace_mismatch: String,
    /// Phase 7.3: the company is suspended or closed (server code workspace_suspended).
    /// Non-empty pauses capture and uploads until a request succeeds again.
    pub workspace_suspended: String,
    /// The company's plan turned screenshot capture off (policy bundle).
    pub screenshots_disabled: bool,

    pub last_capture_at: Option<Instant>,
    /// Wall-clock time (epoch ms) of the last successful capture, for the UI.
    pub last_capture_wall_ms: i64,
    pub last_active_app: String,
    pub last_activity_pct: u8,
    pub last_successful_capture: Instant,
    pub last_commit: Option<Instant>,
    pub monitor_count: usize,

    pub cached_policy: Option<Value>,
    pub blocked_apps: Vec<Value>,
    pub blocked_websites: Vec<Value>,
    pub last_policy_push: Option<Instant>,

    pub active_live_request_id: String,

    pub timeline_idle_started: i64,
    pub timeline_app: String,
    pub timeline_app_started: i64,

    pub heartbeat_failing: bool,
    pub heartbeat_recovered: Option<Instant>,
    pub heartbeat_count: u64,

    pub last_after_hours_day: String,
    pub recently_reported_domains: HashMap<String, Instant>,
    pub recently_handled_processes: HashMap<String, Instant>,
    pub known_volume_ids: std::collections::HashSet<String>,

    // Lock / suspend tracking (port of LockCaptureState with a 20 s grace).
    pub lock_seen_since: Option<Instant>,
    pub capture_paused: bool,

    pub last_update_required_notice: Option<Instant>,
    pub quitting: bool,
}

impl State {
    pub fn new(agent_id: String, capture_interval_sec: u64) -> Self {
        Self {
            token: String::new(),
            user_name: String::new(),
            user_email: String::new(),
            employee_id: String::new(),
            session_id: String::new(),
            agent_id,
            status: Status::Offline,
            monitoring_active: false,
            work_session_active: false,
            session_started_at: 0,
            break_ms: 0,
            break_started_at: 0,
            capture_interval_sec,
            idle_after_sec: DEFAULT_IDLE_AFTER_SEC,
            system_locked: false,
            device_token: String::new(),
            device_registration_id: String::new(),
            workspace_id: String::new(),
            workspace_name: String::new(),
            maintenance_on: false,
            maintenance_message: String::new(),
            workspace_mismatch: String::new(),
            workspace_suspended: String::new(),
            screenshots_disabled: false,
            last_capture_at: None,
            last_capture_wall_ms: 0,
            last_active_app: "Unknown".into(),
            last_activity_pct: 100,
            last_successful_capture: Instant::now(),
            last_commit: None,
            monitor_count: 0,
            cached_policy: None,
            blocked_apps: Vec::new(),
            blocked_websites: Vec::new(),
            last_policy_push: None,
            active_live_request_id: String::new(),
            timeline_idle_started: 0,
            timeline_app: String::new(),
            timeline_app_started: 0,
            heartbeat_failing: false,
            heartbeat_recovered: None,
            heartbeat_count: 0,
            last_after_hours_day: String::new(),
            recently_reported_domains: HashMap::new(),
            recently_handled_processes: HashMap::new(),
            known_volume_ids: Default::default(),
            lock_seen_since: None,
            capture_paused: false,
            last_update_required_notice: None,
            quitting: false,
        }
    }

    /// Clears the work-session clock (check-out, new session, sign-out).
    pub fn reset_session_clock(&mut self) {
        self.session_started_at = 0;
        self.break_ms = 0;
        self.break_started_at = 0;
    }

    /// Marks a break as started at `at` (epoch ms) unless one is already open.
    pub fn begin_break(&mut self, at: i64) {
        if self.break_started_at <= 0 { self.break_started_at = at; }
    }

    /// Closes the open break at `at` and adds its length to `break_ms`.
    pub fn finish_break(&mut self, at: i64) {
        if self.break_started_at > 0 {
            self.break_ms += (at - self.break_started_at).max(0);
            self.break_started_at = 0;
        }
    }

    /// Same rule as the Electron agent's shouldBeCapturing().
    pub fn should_capture(&self) -> bool {
        self.monitoring_active
            && !self.system_locked
            && (self.work_session_active || (!self.device_token.is_empty() && !self.device_registration_id.is_empty()))
    }
}

pub const DEFAULT_CAPTURE_INTERVAL_SEC: u64 = 5;
pub const MIN_CAPTURE_INTERVAL_SEC: u64 = 5;

pub fn normalize_capture_interval(v: Option<&Value>) -> u64 {
    let parsed = v.and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())));
    parsed.map(|n| n.max(MIN_CAPTURE_INTERVAL_SEC)).unwrap_or(DEFAULT_CAPTURE_INTERVAL_SEC)
}

pub const DEFAULT_IDLE_AFTER_SEC: u64 = 60;
pub const MIN_IDLE_AFTER_SEC: u64 = 30;
pub const MAX_IDLE_AFTER_SEC: u64 = 3600;

fn positive_u64(v: &Value) -> Option<u64> {
    v.as_u64()
        .or_else(|| v.as_f64().filter(|f| f.is_finite() && *f > 0.0).map(|f| f.round() as u64))
        .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
        .filter(|n| *n > 0)
}

/// Capture interval from a server value; None when the value is missing or
/// not a positive number (the caller keeps its current interval).
pub fn parse_capture_interval(v: Option<&Value>) -> Option<u64> {
    let n = positive_u64(v?)?;
    Some(normalize_capture_interval(Some(&Value::from(n))))
}

/// Idle threshold clamped to 30..3600 s; None when missing or invalid.
pub fn parse_idle_after(v: Option<&Value>) -> Option<u64> {
    positive_u64(v?).map(|n| n.clamp(MIN_IDLE_AFTER_SEC, MAX_IDLE_AFTER_SEC))
}

pub fn now_ms() -> i64 { chrono::Utc::now().timestamp_millis() }
pub fn now_iso() -> String { chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true) }
