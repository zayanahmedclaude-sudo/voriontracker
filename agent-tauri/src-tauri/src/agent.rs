//! The agent core: identity, HTTP API, attendance sessions, monitoring
//! lifecycle, heartbeat, idle and lock handling. Port of agent/src/main.ts.

use crate::config;
use crate::state::{now_iso, now_ms, State, Status};
use crate::store::Store;
use crate::{live, screenshots::ScreenshotQueue, supervisor, timeline::TimelineQueue, website_block::WebsiteBlocker};
use parking_lot::{Mutex, RwLock};
use reqwest::Method;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

pub const SESSION_EXPIRED_MESSAGE: &str = "Your session has expired. Please log in again.";
pub const SCREENSHOT_PROTOCOL_VERSION: u32 = 2;
pub const SCREENSHOT_PROTOCOL_HEADER: &str = "X-Vorion-Agent-Protocol";
const ACTIVE_APP_TIMEOUT: Duration = Duration::from_secs(8);
/// Local store key: `{ sessionId, breakMs, breakStartedAt }` so break totals
/// survive an agent restart during the same work session.
const BREAK_CLOCK_KEY: &str = "workBreakClock";

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}
impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(&self.message) }
}
impl std::error::Error for ApiError {}
pub type ApiResult = Result<Value, ApiError>;

#[derive(Default)]
pub struct Flags {
    pub capturing: AtomicBool,
    pub heartbeat: AtomicBool,
    pub policy_sync: AtomicBool,
    pub alert_sync: AtomicBool,
    pub live_check: AtomicBool,
    pub live_recheck: AtomicBool,
    pub scans: AtomicBool,
    pub telemetry: AtomicBool,
    pub volume_scan: AtomicBool,
    pub transfer_scan: AtomicBool,
    pub timeline_flush: AtomicBool,
    pub enrollment_retry: AtomicBool,
    pub quit: AtomicBool,
    pub supervisor_failures: AtomicU32,
}

/// RAII guard for "one at a time" jobs.
pub struct Once<'a>(&'a AtomicBool);
impl<'a> Once<'a> {
    pub fn try_start(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).ok().map(|_| Once(flag))
    }
}
impl Drop for Once<'_> {
    fn drop(&mut self) { self.0.store(false, Ordering::Release); }
}

pub struct Agent {
    pub app: AppHandle,
    pub store: Store,
    pub server_url: RwLock<String>,
    pub http: reqwest::Client,
    pub upload_http: reqwest::Client,
    pub st: Mutex<State>,
    pub flags: Flags,
    pub queue: ScreenshotQueue,
    pub timeline: TimelineQueue,
    pub live: live::LiveView,
    pub blocker: WebsiteBlocker,
    pub telemetry: crate::telemetry::Telemetry,
    pub realtime: crate::policy::Realtime,
    pub updater: crate::updater::UpdaterState,
    pub supervised: bool,
    /// Phase 6: AI-tool seconds per minute (ai_usage.rs).
    pub ai_usage: crate::ai_usage::AiUsage,
    /// Phase 6: input-integrity window statistics (integrity.rs).
    pub integrity: crate::integrity::Integrity,
}

pub type AgentRef = Arc<Agent>;

impl Agent {
    pub fn new(app: AppHandle, supervised: bool) -> AgentRef {
        let data_dir = crate::store::data_dir();
        let store = Store::open(&data_dir);
        let mut agent_id = store.get_str("agentId");
        if agent_id.is_empty() {
            agent_id = format!("agent-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        }
        store.set("agentId", json!(agent_id));
        let capture_interval = crate::state::normalize_capture_interval(store.get("captureIntervalSec").as_ref());
        let mut st = State::new(agent_id, capture_interval);
        if let Some(idle) = crate::state::parse_idle_after(store.get("idleAfterSec").as_ref()) { st.idle_after_sec = idle; }
        st.user_name = store.get_str("userName");
        st.user_email = store.get_str("userEmail");
        st.employee_id = store.get_str("employeeId");

        let ua = format!("VorionTracker-Agent/{}", config::app_version());
        let http = reqwest::Client::builder().timeout(Duration::from_secs(15)).user_agent(&ua).build().expect("http client");
        let upload_http = reqwest::Client::builder().timeout(Duration::from_secs(60)).user_agent(&ua).build().expect("upload client");
        let server_url = config::resolve_server_url();
        tracing::info!("HourKeepr agent using SERVER_URL={server_url}");

        Arc::new(Agent {
            app,
            timeline: TimelineQueue::new(data_dir.join("timeline-events")),
            blocker: WebsiteBlocker::new(data_dir.join("proxy")),
            store,
            server_url: RwLock::new(server_url),
            http,
            upload_http,
            st: Mutex::new(st),
            flags: Flags::default(),
            queue: ScreenshotQueue::default(),
            live: live::LiveView::default(),
            telemetry: Default::default(),
            realtime: Default::default(),
            updater: Default::default(),
            supervised,
            ai_usage: Default::default(),
            integrity: Default::default(),
        })
    }

    pub fn emit<S: serde::Serialize + Clone>(&self, event: &str, payload: S) {
        let _ = self.app.emit(event, payload);
    }

    pub fn server_url(&self) -> String { self.server_url.read().clone() }
    pub fn token(&self) -> String { self.st.lock().token.clone() }
    pub fn has_token(&self) -> bool { !self.st.lock().token.is_empty() }

    // ── HTTP ───────────────────────────────────────────────────────────
    pub async fn api(self: &Arc<Self>, method: Method, path: &str, body: Option<Value>) -> ApiResult {
        let base = self.server_url();
        let url = url::Url::parse(&base).and_then(|b| b.join(path)).map_err(|e| ApiError { status: 0, message: e.to_string() })?;
        let workspace_id = self.st.lock().workspace_id.clone();
        let (token, device_token, device_reg, agent_id) = {
            let s = self.st.lock();
            (s.token.clone(), s.device_token.clone(), s.device_registration_id.clone(), s.agent_id.clone())
        };
        let screenshot_request = path.starts_with("/api/r2/screenshot-upload-urls") || path.starts_with("/api/agent/screenshots/commit");
        let device_screenshot_request = if path.starts_with("/api/agent/screenshots/commit") {
            body.as_ref().and_then(|b| b.get("screenshots")).and_then(Value::as_array)
                .map(|a| a.iter().all(|s| s.get("sessionId").map(|v| v.is_null() || v.as_str() == Some("")).unwrap_or(true)))
                .unwrap_or(false)
        } else if path.starts_with("/api/r2/screenshot-upload-urls") {
            let marker = format!("/device-{device_reg}/");
            body.as_ref().and_then(|b| b.get("uploads")).and_then(Value::as_array)
                .map(|a| a.iter().all(|u| u.get("pathname").and_then(Value::as_str).unwrap_or("").contains(&marker)))
                .unwrap_or(false)
        } else { false };
        // Exact match: /api/agent/device-events is an employee request.
        let device_enrollment_request = path == "/api/agent/device" || path.starts_with("/api/agent/device?");
        let use_device = ((screenshot_request && device_screenshot_request) || device_enrollment_request) && !device_token.is_empty();

        let mut req = self.http.request(method.clone(), url).header("X-Agent-Version", config::app_version());
        // Phase 7.4: the company this device is enrolled in. Sign-in itself is
        // global (one email = one company); every later request is checked.
        if !workspace_id.is_empty() && !(method == Method::POST && path == "/api/auth") {
            req = req.header("X-Vorion-Workspace", &workspace_id);
        }
        let sent_token = if use_device {
            req = req.header("X-Vorion-Device-Token", &device_token);
            String::new()
        } else if !token.is_empty() {
            req = req.bearer_auth(&token);
            token.clone()
        } else { String::new() };
        let employee_credential_sent = !sent_token.is_empty() && !(method == Method::POST && path == "/api/auth");
        let signal_request = path.starts_with("/api/agent/ai-usage") || path.starts_with("/api/agent/input-stats");
        if screenshot_request || signal_request || path.starts_with("/api/heartbeat") || path.starts_with("/api/agent/policy-bundle") {
            req = req.header(SCREENSHOT_PROTOCOL_HEADER, SCREENSHOT_PROTOCOL_VERSION.to_string()).header("X-Vorion-Agent-Id", &agent_id);
        }
        if let Some(b) = &body { req = req.json(b); }

        let res = req.send().await.map_err(|e| ApiError { status: 0, message: friendly_network_error(&e, &base) })?;
        let status = res.status().as_u16();
        let update_header = res.headers().get("x-agent-update-required").and_then(|v| v.to_str().ok()).map(|v| v.eq_ignore_ascii_case("true")).unwrap_or(false);
        let min_header = res.headers().get("x-min-supported-agent-version").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        let raw = res.text().await.unwrap_or_default();
        if update_header { self.handle_update_required(&json!({ "updateRequired": true, "minimumSupportedAgentVersion": min_header }), path); }
        let ok = (200..300).contains(&status);
        if raw.is_empty() {
            return if ok { Ok(json!({})) } else { Err(ApiError { status, message: format!("Request failed {status}") }) };
        }
        let parsed: Result<Value, _> = serde_json::from_str(&raw);
        if ok {
            return Ok(match parsed {
                Ok(v) => { self.handle_update_required(&v, path); v }
                Err(_) => Value::String(raw),
            });
        }
        let server_error = parsed.as_ref().ok().and_then(|v| v.get("error")).and_then(Value::as_str).map(str::to_string);
        let server_code = parsed.as_ref().ok().and_then(|v| v.get("code")).and_then(Value::as_str).unwrap_or("");
        if status == 409 && server_code == "workspace_mismatch" {
            let message = server_error.clone().unwrap_or_else(|| "This computer is enrolled in another company.".into());
            let changed = { let mut s = self.st.lock(); let changed = s.workspace_mismatch != message; s.workspace_mismatch = message; changed };
            if changed {
                tracing::warn!("[DEVICE] server refused {path}: signed-in account belongs to another company than this device");
                self.broadcast_status(None);
            }
        }
        if status == 403 && server_code == "workspace_suspended" {
            let message = server_error.clone().unwrap_or_else(|| "Your company’s HourKeepr workspace is suspended.".into());
            let changed = { let mut s = self.st.lock(); let changed = s.workspace_suspended != message; s.workspace_suspended = message; changed };
            if changed {
                tracing::warn!("[DEVICE] company workspace suspended: capture and uploads paused ({path})");
                self.broadcast_status(None);
            }
        }
        if status == 426 {
            self.store.set("agentUpdateRequired", json!(true));
            tracing::error!("[UPDATER] Agent protocol upgrade required");
            return Err(ApiError { status, message: server_error.unwrap_or_else(|| "agent_upgrade_required".into()) });
        }
        let reason = server_error.clone().unwrap_or_else(|| format!("HTTP {status}"));
        if use_device && (status == 401 || status == 403) {
            if device_enrollment_request { self.invalidate_device_enrollment(&reason); }
            else { self.revalidate_device_after_screenshot_auth_failure(&reason); }
        } else if employee_credential_sent && status == 401 && self.token() == sent_token {
            self.invalidate_employee_credential(&reason);
        }
        let message = match (server_error, parsed.is_ok()) {
            (Some(e), _) => e,
            (None, true) => format!("Request failed {status}"),
            (None, false) => format!("Request failed {status}: {}", raw.chars().take(300).collect::<String>()),
        };
        Err(ApiError { status, message })
    }

    pub async fn get(self: &Arc<Self>, path: &str) -> ApiResult { self.api(Method::GET, path, None).await }
    pub async fn post(self: &Arc<Self>, path: &str, body: Value) -> ApiResult { self.api(Method::POST, path, Some(body)).await }
    pub async fn patch(self: &Arc<Self>, path: &str, body: Option<Value>) -> ApiResult { self.api(Method::PATCH, path, body).await }

    fn handle_update_required(self: &Arc<Self>, payload: &Value, path: &str) {
        if !payload.get("updateRequired").and_then(Value::as_bool).unwrap_or(false) { return; }
        self.store.set("agentUpdateRequired", json!(true));
        let min = payload.get("minimumSupportedAgentVersion").and_then(Value::as_str).unwrap_or("").trim().to_string();
        {
            let mut s = self.st.lock();
            if s.last_update_required_notice.map(|t| t.elapsed() < Duration::from_secs(600)).unwrap_or(false) { return; }
            s.last_update_required_notice = Some(Instant::now());
        }
        let message = if min.is_empty() {
            "Please update HourKeepr. This installed agent is no longer current.".to_string()
        } else {
            format!("Please update HourKeepr. Minimum supported agent version is {min}.")
        };
        tracing::warn!("[UPDATER] Agent update recommended by server (current {}, minimum {min}, path {path})", config::app_version());
        let mut status = self.updater_status();
        status["message"] = json!(message);
        if !min.is_empty() { status["version"] = json!(min); }
        self.emit("updater:available", status);
    }

    // ── Credentials ────────────────────────────────────────────────────
    pub fn store_auth_token(&self, token: &str) {
        self.st.lock().token = token.to_string();
        self.store.store_auth_token(token);
    }

    pub fn persist_identity(&self, token: Option<&str>, user_name: Option<&str>, employee_id: Option<&str>, email: Option<&str>) {
        if let Some(t) = token { self.store_auth_token(t); }
        let mut s = self.st.lock();
        if let Some(n) = user_name { s.user_name = n.to_string(); self.store.set("userName", json!(n)); }
        if let Some(e) = employee_id { s.employee_id = e.to_string(); self.store.set("employeeId", json!(e)); }
        if let Some(m) = email { s.user_email = m.to_string(); self.store.set("userEmail", json!(m)); }
    }

    fn clear_identity(&self) {
        self.store_auth_token("");
        let mut s = self.st.lock();
        s.user_name.clear();
        s.employee_id.clear();
        s.user_email.clear();
        self.store.set("userName", json!(""));
        self.store.set("employeeId", json!(""));
        self.store.set("userEmail", json!(""));
    }

    pub fn invalidate_employee_credential(self: &Arc<Self>, reason: &str) {
        if !self.has_token() { return; }
        self.clear_identity();
        let monitoring = {
            let mut s = self.st.lock();
            s.session_id.clear();
            s.work_session_active = false;
            s.reset_session_clock();
            s.status = Status::Offline;
            s.monitoring_active
        };
        self.realtime.disconnect();
        tracing::error!("[AUTH] employee authentication disabled: {reason}");
        self.emit("status-changed", json!({ "status": "offline", "loggedOut": true, "error": SESSION_EXPIRED_MESSAGE }));
        self.emit("tracking-status", json!({ "tracking": monitoring, "monitoringActive": monitoring, "workSessionActive": false, "sessionId": "" }));
        crate::tray::refresh(self);
        crate::notify::toast(self, "HourKeepr", SESSION_EXPIRED_MESSAGE);
        let no_device = self.st.lock().device_token.is_empty();
        if no_device && monitoring {
            let a = self.clone();
            tokio::spawn(async move { a.stop_monitoring().await });
        }
    }

    pub fn invalidate_device_enrollment(self: &Arc<Self>, reason: &str) {
        let (had, work, monitoring) = {
            let mut s = self.st.lock();
            let had = !s.device_token.is_empty() || !s.device_registration_id.is_empty();
            s.device_token.clear();
            s.device_registration_id.clear();
            (had, s.work_session_active, s.monitoring_active)
        };
        if !had { return; }
        self.store.set("deviceEnrollmentState", json!("invalid_or_revoked"));
        tracing::error!("[DEVICE] background authentication disabled: {reason}");
        if !work && monitoring {
            let a = self.clone();
            tokio::spawn(async move { a.stop_monitoring().await });
        }
        // An admin may re-enroll; keep checking.
        self.schedule_enrollment_retry(Duration::from_secs(300));
    }

    fn revalidate_device_after_screenshot_auth_failure(self: &Arc<Self>, reason: &str) {
        tracing::warn!("[DEVICE] screenshot authentication failed; revalidating enrollment: {reason}");
        self.schedule_enrollment_retry(Duration::from_secs(5));
    }

    pub fn schedule_enrollment_retry(self: &Arc<Self>, delay: Duration) {
        if self.flags.enrollment_retry.swap(true, Ordering::AcqRel) { return; }
        let a = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            a.flags.enrollment_retry.store(false, Ordering::Release);
            if a.refresh_device_enrollment().await && !a.st.lock().monitoring_active {
                a.start_monitoring().await;
            }
        });
    }

    /// Loads the machine credential from the protected supervisor store and
    /// validates it with the API.
    pub async fn refresh_device_enrollment(self: &Arc<Self>) -> bool {
        match supervisor::get_device_token().await {
            Ok(r) if r.ok => {
                let tok = r.result.get("token").and_then(Value::as_str).unwrap_or("").to_string();
                if tok.is_empty() {
                    tracing::warn!("[DEVICE] Supervisor has no device credential");
                } else {
                    self.st.lock().device_token = tok;
                    if let Some(ws) = r.result.get("workspaceId").and_then(Value::as_str).filter(|w| !w.is_empty()) {
                        self.st.lock().workspace_id = ws.to_string();
                    }
                    let enrolled = config::normalize_server_url(r.result.get("serverUrl").and_then(Value::as_str).unwrap_or(""));
                    if !enrolled.is_empty() && (enrolled.starts_with("https://") || config::is_local_server_url(&enrolled)) {
                        *self.server_url.write() = enrolled;
                    }
                }
            }
            other => {
                let msg = match other { Ok(r) => r.error.unwrap_or_default(), Err(e) => e.to_string() };
                let mut s = self.st.lock();
                if config::is_dev() && s.device_token.is_empty() {
                    s.device_token = std::env::var("VORION_DEVICE_TOKEN").unwrap_or_default();
                }
                drop(s);
                self.store.set("deviceEnrollmentState", json!("validation_pending"));
                tracing::warn!("[DEVICE] Supervisor credential unavailable; retry scheduled: {msg}");
                self.schedule_enrollment_retry(Duration::from_secs(30));
            }
        }
        if self.st.lock().device_token.is_empty() { return false; }
        match self.get("/api/agent/device").await {
            Ok(v) => {
                let id = v.pointer("/device/id").map(|x| x.as_str().map(str::to_string).unwrap_or_else(|| x.to_string())).unwrap_or_default();
                // Device-token request: the server's answer is this device's company.
                let ws = v.pointer("/workspace/id").or_else(|| v.pointer("/device/workspaceId")).and_then(Value::as_str).unwrap_or("").to_string();
                {
                    let mut s = self.st.lock();
                    s.device_registration_id = id.clone();
                    if !ws.is_empty() { s.workspace_id = ws; }
                    if let Some(name) = v.pointer("/workspace/name").and_then(Value::as_str) { s.workspace_name = name.to_string(); }
                    // The device check answers even for a suspended company, so it is also how a resume is noticed.
                    match v.pointer("/workspace/status").and_then(Value::as_str) {
                        Some("suspended") | Some("closed") => {
                            if s.workspace_suspended.is_empty() { s.workspace_suspended = "Your company’s HourKeepr workspace is suspended. Tracking is paused.".into(); }
                        }
                        Some(_) => s.workspace_suspended.clear(),
                        None => {}
                    }
                }
                self.store.set("deviceEnrollmentState", json!(if id.is_empty() { "invalid_or_revoked" } else { "enrolled" }));
                if !id.is_empty() { tracing::info!("[DEVICE] machine enrollment validated: {id}"); }
                !id.is_empty()
            }
            Err(e) if e.status == 401 || e.status == 403 => {
                self.invalidate_device_enrollment(&e.message);
                false
            }
            Err(e) => {
                self.store.set("deviceEnrollmentState", json!("validation_pending"));
                tracing::warn!("[DEVICE] enrollment validation unavailable; retry scheduled: {e}");
                self.schedule_enrollment_retry(Duration::from_secs(60));
                false
            }
        }
    }

    pub async fn refresh_employee_token(self: &Arc<Self>) {
        if !self.has_token() { return; }
        match self.get("/api/auth").await {
            Ok(v) => {
                if let Some(t) = v.get("token").and_then(Value::as_str) {
                    if !t.is_empty() && self.has_token() {
                        self.store_auth_token(t);
                        self.realtime.token_changed(self);
                    }
                }
            }
            Err(e) => tracing::warn!("[AUTH] token refresh failed: {e}"),
        }
    }

    // ── Status payloads ────────────────────────────────────────────────
    pub fn status_payload(&self) -> Value {
        // Count before taking the state lock: the screenshot queue takes its
        // own locks and then the state lock (lock order).
        let pending = self.pending_if_offline();
        let s = self.st.lock();
        let mut p = json!({
            "tracking": s.monitoring_active,
            "monitoringActive": s.monitoring_active,
            "workSessionActive": s.work_session_active,
            "status": s.status.as_str(),
            "sessionId": s.session_id,
            "userName": s.user_name,
            "userEmail": s.user_email,
            "employeeId": s.employee_id,
            "deviceRegistrationId": if s.device_registration_id.is_empty() { Value::Null } else { json!(s.device_registration_id) },
            "deviceEnrollmentState": self.store.get("deviceEnrollmentState").unwrap_or(json!("unknown")),
            "captureIntervalSec": s.capture_interval_sec,
            "idleSec": crate::platform::idle_seconds(),
            "startedAt": if s.session_started_at > 0 { json!(s.session_started_at) } else { Value::Null },
            "activeApp": s.last_active_app,
            "activityPct": s.last_activity_pct,
            "loggedIn": !s.token.is_empty(),
            "hostname": crate::platform::hostname(),
            "serverUrl": self.server_url(),
            "appVersion": config::app_version(),
        });
        if let (Value::Object(ui), Some(obj)) = (self.ui_extras(&s, pending), p.as_object_mut()) {
            for (k, v) in ui { obj.insert(k, v); }
        }
        p
    }

    /// Screenshots and timeline events stored on this computer and not yet
    /// delivered (shown in the offline banner).
    pub fn pending_event_count(&self) -> usize {
        self.queue.depth() + self.timeline.pending_count()
    }

    /// The saved-event count, only while the server is unreachable. Must be
    /// called WITHOUT holding `st`.
    fn pending_if_offline(&self) -> Option<usize> {
        let offline = self.st.lock().heartbeat_failing;
        offline.then(|| self.pending_event_count())
    }

    /// Fields the window needs on every status change besides the basics.
    fn ui_extras(&self, s: &State, pending: Option<usize>) -> Value {
        json!({
            "captureIntervalSec": s.capture_interval_sec,
            "idleAfterSec": s.idle_after_sec,
            "lastCaptureAt": if s.last_capture_wall_ms > 0 { json!(s.last_capture_wall_ms) } else { Value::Null },
            "capturePaused": s.system_locked,
            "liveView": !s.active_live_request_id.is_empty() && self.live.is_running(),
            "offline": s.heartbeat_failing && !s.token.is_empty(),
            "pendingEvents": if s.heartbeat_failing { json!(pending) } else { Value::Null },
            // Break time in the current work session; the window subtracts it
            // from the worked time. Null when there is no session.
            "breakMs": if s.session_started_at > 0 { json!(s.break_ms) } else { Value::Null },
            "breakStartedAt": if s.session_started_at > 0 && s.status == Status::Break && s.break_started_at > 0 { json!(s.break_started_at) } else { Value::Null },
            "companyName": if s.workspace_name.is_empty() { Value::Null } else { json!(s.workspace_name) },
            "maintenance": if s.maintenance_on { json!({ "on": true, "message": s.maintenance_message }) } else { json!({ "on": false, "message": "" }) },
            "workspaceMismatch": if s.workspace_mismatch.is_empty() { Value::Null } else { json!(s.workspace_mismatch) },
            "workspaceSuspended": if s.workspace_suspended.is_empty() { Value::Null } else { json!(s.workspace_suspended) },
        })
    }

    /// Saves the break totals for the current session (see BREAK_CLOCK_KEY).
    fn save_break_clock(&self) {
        let v = {
            let s = self.st.lock();
            if s.session_id.is_empty() { return; }
            json!({ "sessionId": s.session_id, "breakMs": s.break_ms, "breakStartedAt": s.break_started_at })
        };
        self.store.set(BREAK_CLOCK_KEY, v);
    }

    /// Local UI update (not proof that the API accepted a heartbeat).
    pub fn broadcast_status(&self, extra: Option<Value>) {
        let pending = self.pending_if_offline();
        let mut payload = {
            let s = self.st.lock();
            let mut p = json!({
                "agentId": s.agent_id, "employeeId": s.employee_id, "userName": s.user_name, "status": s.status.as_str(),
                "sessionId": s.session_id, "workSessionActive": s.work_session_active, "activeApp": s.last_active_app,
                "activityPct": s.last_activity_pct, "capturedAt": now_iso(),
                "startedAt": if s.session_started_at > 0 { json!(s.session_started_at) } else { Value::Null },
            });
            if let (Value::Object(ui), Some(obj)) = (self.ui_extras(&s, pending), p.as_object_mut()) {
                for (k, v) in ui { obj.insert(k, v); }
            }
            p
        };
        if let (Some(Value::Object(extra)), Some(obj)) = (extra, payload.as_object_mut()) {
            for (k, v) in extra { obj.insert(k, v); }
        }
        self.emit("status-changed", payload);
        crate::tray::refresh(self);
    }

    pub fn emit_tracking(&self) {
        let s = self.st.lock();
        let payload = json!({ "tracking": s.monitoring_active, "monitoringActive": s.monitoring_active, "workSessionActive": s.work_session_active, "sessionId": s.session_id });
        drop(s);
        self.emit("tracking-status", payload);
        crate::tray::refresh(self);
    }

    // ── Active application ─────────────────────────────────────────────
    pub async fn active_app_name(&self) -> String {
        let last = self.st.lock().last_active_app.clone();
        let lookup = tokio::task::spawn_blocking(crate::platform::foreground_window);
        let win = tokio::time::timeout(ACTIVE_APP_TIMEOUT, lookup).await.ok().and_then(|r| r.ok()).flatten();
        let detected = win.map(|w| {
            let n = normalize_app_name(&w.process_name);
            if n.is_empty() { normalize_app_name(w.title.split(" - ").next().unwrap_or("")) } else { n }
        }).unwrap_or_default();
        if !detected.is_empty() { return detected; }
        let n = normalize_app_name(&last);
        if n.is_empty() { "Unknown".into() } else { n }
    }

    // ── Attendance sessions ────────────────────────────────────────────
    pub async fn session_action(self: &Arc<Self>, action: &str, payload: Value) -> ApiResult {
        if !self.has_token() { return Err(ApiError { status: 0, message: "Not authenticated".into() }); }
        let mut body = json!({ "action": action });
        if let (Some(b), Value::Object(p)) = (body.as_object_mut(), payload) { for (k, v) in p { b.insert(k, v); } }
        self.post("/api/sessions", body).await
    }

    async fn start_session(self: &Arc<Self>) {
        if !self.has_token() || !self.st.lock().session_id.is_empty() { return; }
        let location = crate::platform::device_location().await;
        match self.session_action("start", json!({ "location": location })).await {
            Ok(r) => {
                {
                    let mut s = self.st.lock();
                    if let Some(id) = r.get("sessionId").and_then(value_to_string) { s.session_id = id; }
                    s.work_session_active = !s.session_id.is_empty();
                    s.reset_session_clock();
                    s.session_started_at = now_ms();
                }
                self.check_live_view_request().await;
            }
            Err(e) => tracing::error!("Failed to start session: {e}"),
        }
    }

    async fn end_session(self: &Arc<Self>) -> Result<(), ApiError> {
        if !self.has_token() { return Err(ApiError { status: 0, message: "Not authenticated".into() }); }
        let session_to_close = self.st.lock().session_id.clone();
        self.finish_timeline_activity().await;
        // A rejected checkout must keep the local session and monitoring.
        let payload = if session_to_close.is_empty() { json!({}) } else { json!({ "sessionId": session_to_close }) };
        self.session_action("checkout", payload).await?;
        { let a = self.clone(); tokio::spawn(async move { a.flush_timeline().await }); }
        { let a = self.clone(); tokio::spawn(async move { crate::ai_usage::flush(&a, true).await }); }
        self.stop_live_view(true, Some(session_to_close)).await;
        let mut s = self.st.lock();
        s.session_id.clear();
        s.work_session_active = false;
        s.reset_session_clock();
        Ok(())
    }

    pub async fn restore_current_session(self: &Arc<Self>) {
        if !self.has_token() || !self.st.lock().session_id.is_empty() { return; }
        let Ok(r) = self.session_action("current", json!({})).await else { return };
        let Some(id) = r.get("sessionId").and_then(value_to_string) else { return };
        // Break totals: server values when it sends them, else what this
        // computer saved for the same session, else zero.
        let (server_ms, server_open) = server_break_info(&r);
        let saved = self.store.get(BREAK_CLOCK_KEY)
            .filter(|v| v.get("sessionId").and_then(value_to_string).as_deref() == Some(id.as_str()));
        let saved_ms = saved.as_ref().and_then(|v| v.get("breakMs")).and_then(Value::as_i64);
        let saved_open = saved.as_ref().and_then(|v| v.get("breakStartedAt")).and_then(Value::as_i64).filter(|t| *t > 0);
        {
            let mut s = self.st.lock();
            s.session_id = id.clone();
            s.work_session_active = true;
            s.reset_session_clock();
            s.session_started_at = r.get("checkIn").and_then(Value::as_str)
                .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|d| d.timestamp_millis()).unwrap_or_else(now_ms);
            let on_break = r.get("status").and_then(Value::as_str) == Some("break");
            s.status = if on_break { Status::Break } else { Status::Active };
            s.break_ms = server_ms.or(saved_ms).unwrap_or(0).max(0);
            if on_break {
                // Unknown start: count the break from now on.
                let now = now_ms();
                s.break_started_at = server_open.or(saved_open).unwrap_or(now).min(now).max(s.session_started_at.min(now));
            }
        }
        self.save_break_clock();
        tracing::info!("[SESSION] restored active attendance after agent restart: {id}");
        self.broadcast_status(None);
        self.emit_tracking();
    }

    pub async fn reconcile_automatic_checkout(self: &Arc<Self>) -> bool {
        if !self.has_token() { return false; }
        match self.session_action("reconcile_auto_checkout", json!({})).await {
            Ok(r) if r.get("checkedOut").and_then(Value::as_bool).unwrap_or(false) => {
                {
                    let mut s = self.st.lock();
                    s.session_id.clear();
                    s.work_session_active = false;
                    s.reset_session_clock();
                    s.status = Status::Offline;
                }
                self.broadcast_status(None);
                self.emit_tracking();
                true
            }
            Ok(_) => false,
            Err(e) => { tracing::error!("Automatic checkout reconciliation failed: {e}"); false }
        }
    }

    pub async fn sync_session_status_from_server(self: &Arc<Self>) {
        let (ok, session_id, local_break) = {
            let s = self.st.lock();
            (!s.token.is_empty() && s.work_session_active && !s.session_id.is_empty(), s.session_id.clone(), s.status == Status::Break)
        };
        if !ok { return; }
        match self.session_action("current", json!({})).await {
            Ok(cur) => {
                if cur.get("sessionId").and_then(value_to_string).as_deref() != Some(session_id.as_str()) { return; }
                let server_break = cur.get("status").and_then(Value::as_str) == Some("break");
                let (server_ms, server_open) = server_break_info(&cur);
                let changed = {
                    let mut s = self.st.lock();
                    let before = (s.status, s.break_ms, s.break_started_at);
                    if server_break != local_break {
                        tracing::warn!("[SESSION] break state differed from the server; using the server state");
                        let now = now_ms();
                        if server_break { s.status = Status::Break; s.begin_break(server_open.unwrap_or(now)); }
                        else { s.status = Status::Active; s.finish_break(now); }
                    }
                    if let Some(ms) = server_ms { s.break_ms = ms.max(0); }
                    if let (true, Some(t)) = (server_break, server_open) { s.break_started_at = t; }
                    before != (s.status, s.break_ms, s.break_started_at)
                };
                if !changed { return; }
                self.save_break_clock();
                self.broadcast_status(None);
            }
            Err(e) => tracing::warn!("[SESSION] could not check break state with the server: {e}"),
        }
    }

    pub async fn start_work_session(self: &Arc<Self>) -> Value {
        if self.st.lock().work_session_active { return json!({ "ok": false, "error": "You are already checked in." }); }
        if !self.st.lock().monitoring_active { self.start_monitoring().await; }
        self.st.lock().status = Status::Active;
        if self.st.lock().session_id.is_empty() { self.start_session().await; }
        let active = {
            let mut s = self.st.lock();
            s.work_session_active = !s.session_id.is_empty();
            if !s.work_session_active { s.status = Status::Offline; s.reset_session_clock(); }
            else if s.session_started_at == 0 { s.session_started_at = now_ms(); }
            s.work_session_active
        };
        self.broadcast_status(None);
        if !active {
            if !self.has_token() { return json!({ "ok": false, "error": SESSION_EXPIRED_MESSAGE }); }
            return json!({ "ok": false, "error": "Check in failed. Please check your connection and try again." });
        }
        self.emit_tracking();
        json!({ "ok": true })
    }

    pub async fn checkout_work_session(self: &Arc<Self>) -> Value {
        let (active, sid) = { let s = self.st.lock(); (s.work_session_active, s.session_id.clone()) };
        if !active && sid.is_empty() { return json!({ "ok": false, "error": "You are not currently checked in." }); }
        if let Err(e) = self.end_session().await {
            if e.status == 401 && !self.has_token() { return json!({ "ok": false, "error": SESSION_EXPIRED_MESSAGE }); }
            self.capture_now(true).await;
            return json!({ "ok": false, "error": if e.message.is_empty() { "Check-out failed".to_string() } else { e.message } });
        }
        {
            let mut s = self.st.lock();
            s.status = Status::Offline;
            s.work_session_active = false;
            s.reset_session_clock();
        }
        self.broadcast_status(None);
        self.emit_tracking();
        json!({ "ok": true })
    }

    pub async fn change_break(self: &Arc<Self>, start: bool) -> Value {
        let (active, sid, status) = { let s = self.st.lock(); (s.work_session_active, s.session_id.clone(), s.status) };
        if !active || sid.is_empty() { return json!({ "ok": false, "error": "No active work session" }); }
        if start && status == Status::Break { return json!({ "ok": false, "error": "Your break has already started." }); }
        if !start && status != Status::Break { return json!({ "ok": false, "error": "You are not currently on a break." }); }
        let target = if start { Status::Break } else { Status::Active };
        if let Err(e) = self.session_action(if start { "start_break" } else { "end_break" }, json!({ "sessionId": sid })).await {
            // The server may have applied the change before the reply was lost.
            self.sync_session_status_from_server().await;
            if self.st.lock().status == target { return json!({ "ok": true }); }
            tracing::warn!("[SESSION] break change failed: {e}");
            let what = if start { "Could not start your break" } else { "Could not end your break" };
            return json!({ "ok": false, "error": format!("{what}: {}. Please try again.", e.message) });
        }
        {
            let mut s = self.st.lock();
            s.status = target;
            if start { s.begin_break(now_ms()); } else { s.finish_break(now_ms()); }
        }
        self.save_break_clock();
        self.broadcast_status(None);
        let a = self.clone();
        tokio::spawn(async move { a.send_heartbeat().await });
        json!({ "ok": true })
    }

    // ── Login / logout ─────────────────────────────────────────────────
    pub async fn login(self: &Arc<Self>, email: &str, password: &str) -> Value {
        let res = match self.post("/api/auth", json!({ "email": email, "password": password, "context": "agent" })).await {
            Ok(r) => r,
            Err(e) => {
                tracing::error!("Login failed: {e}");
                let msg = if e.status == 401 { "Incorrect email or password.".to_string() } else { e.message };
                return json!({ "ok": false, "error": msg });
            }
        };
        let Some(token) = res.get("token").and_then(Value::as_str).filter(|t| !t.is_empty()) else {
            return json!({ "ok": false, "error": res.get("error").and_then(Value::as_str).unwrap_or("Login failed") });
        };
        let user = res.get("user").or_else(|| res.get("profile")).cloned().unwrap_or(Value::Null);
        let employee_id = employee_id_from_user(&user);
        let name = user_name_from(&user);
        let mail = user.get("email").and_then(Value::as_str).unwrap_or(email).to_string();
        self.persist_identity(Some(token), Some(&name), Some(&employee_id), Some(&mail));
        self.realtime.connect(self);
        // Blocks apply at sign-in, checked in or not. start_monitoring below
        // returns early when device capture is already running.
        { let a = self.clone(); tokio::spawn(async move { crate::policy::sync_policies(&a).await }); }
        crate::alerts::start_sync(self);
        self.sync_pending_disclosure_ack().await;
        let _ = self.post("/api/heartbeat", self.heartbeat_body(Some("offline"), false)).await;
        if employee_id.is_empty() { tracing::warn!("[AUTH] Login response did not contain an employeeId"); }
        self.st.lock().status = Status::Offline;
        self.emit("status-changed", json!({ "status": "offline", "userName": name, "employeeId": employee_id }));
        self.restore_current_session().await;
        self.start_monitoring().await;
        crate::tray::refresh(self);
        json!({ "ok": true, "user": { "name": name, "email": mail } })
    }

    pub async fn logout(self: &Arc<Self>) -> Value {
        let (active, sid) = { let s = self.st.lock(); (s.work_session_active, s.session_id.clone()) };
        if active || !sid.is_empty() {
            if let Err(e) = self.end_session().await {
                return json!({ "ok": false, "error": format!("Could not check out before signing out: {e}") });
            }
        }
        // Publish attendance as offline while the credential is still valid.
        {
            let mut s = self.st.lock();
            s.status = Status::Offline;
            s.work_session_active = false;
            s.reset_session_clock();
        }
        if self.has_token() {
            self.send_heartbeat().await;
            let a = self.clone();
            let tok = self.token();
            tokio::spawn(async move {
                // Fire and forget, but with the token captured before it is cleared.
                let _ = a.http.post(format!("{}api/sessions", a.server_url())).bearer_auth(tok).json(&json!({ "action": "logout" })).send().await;
            });
        }
        self.clear_identity();
        self.realtime.disconnect();
        // The website block is deliberately left in place: /api/agent/policy-bundle
        // needs the employee bearer token (the device token is not accepted
        // there), so the last applied list stays active and saved until the
        // next sign-in syncs it.
        // Employee logout only ends attendance authentication; device capture
        // continues for the enrolled machine.
        let enrolled = { let s = self.st.lock(); !s.device_token.is_empty() && !s.device_registration_id.is_empty() } || self.refresh_device_enrollment().await;
        if enrolled {
            if !self.st.lock().monitoring_active { self.start_monitoring().await; }
            tracing::info!("[DEVICE] continuing background capture after employee logout");
        } else {
            tracing::error!("[DEVICE] cannot continue background capture after logout; device enrollment is unavailable");
        }
        self.emit("status-changed", json!({ "status": "offline", "loggedOut": true }));
        crate::tray::refresh(self);
        json!({ "ok": true })
    }

    // ── Monitoring lifecycle ───────────────────────────────────────────
    pub async fn start_monitoring(self: &Arc<Self>) {
        {
            let mut s = self.st.lock();
            if s.monitoring_active { return; }
            s.monitoring_active = true;
            s.last_successful_capture = Instant::now();
        }
        crate::scheduler::reset_monitoring_timers(self);
        self.capture_now(false).await;
        let a = self.clone();
        tokio::spawn(async move {
            a.send_heartbeat().await;
            a.check_live_view_request().await;
            crate::policy::sync_policies(&a).await;
            crate::policy::scan_blocked_apps(&a).await;
            crate::policy::scan_blocked_websites(&a).await;
            crate::telemetry::refresh_watched_roots(&a).await;
            crate::telemetry::scan_volume_changes(&a).await;
            crate::telemetry::scan_transfer_indicators(&a).await;
        });
        self.realtime.connect(self);
        crate::tray::refresh(self);
        self.emit_tracking();
        self.broadcast_status(None);
    }

    pub async fn stop_monitoring(self: &Arc<Self>) {
        let (token, active, sid) = {
            let mut s = self.st.lock();
            if !s.monitoring_active { return; }
            s.monitoring_active = false;
            s.status = Status::Offline;
            (!s.token.is_empty(), s.work_session_active, s.session_id.clone())
        };
        if token && (active || !sid.is_empty()) {
            if let Err(e) = self.end_session().await { tracing::warn!("[MONITORING] could not end session while stopping: {e}"); }
        }
        self.st.lock().work_session_active = false;
        self.telemetry.stop_watchers();
        // The realtime socket stays up: it carries policy pushes, which apply
        // whether or not monitoring runs. Logout and auth loss disconnect it.
        let a = self.clone();
        tokio::spawn(async move { crate::screenshots::flush_queue(&a).await });
        self.stop_live_view(false, None).await;
        crate::tray::refresh(self);
        self.emit_tracking();
        self.broadcast_status(None);
    }

    // ── Heartbeat ──────────────────────────────────────────────────────
    pub fn heartbeat_body(&self, status_override: Option<&str>, with_capture: bool) -> Value {
        let time_zone = config::system_time_zone();
        let s = self.st.lock();
        let mut body = json!({
            "currentApp": s.last_active_app,
            "activityPct": s.last_activity_pct,
            "status": status_override.unwrap_or(s.status.as_str()),
            "timestamp": now_iso(),
            "deviceId": s.agent_id,
            "hostname": crate::platform::hostname(),
            "appVersion": config::app_version(),
            "osPlatform": config::os_platform(),
            "osVersion": crate::platform::os_release(),
            "installScope": config::install_scope(),
        });
        if let Some(tz) = time_zone { body["timeZone"] = json!(tz); }
        if with_capture {
            body["capture"] = json!({
                "lastCaptureAgoMs": s.last_successful_capture.elapsed().as_millis() as u64,
                "lastCommitAgoMs": s.last_commit.map(|t| t.elapsed().as_millis() as u64),
                "queueDepth": self.queue.depth(),
                "screenLocked": s.system_locked,
                "deviceEnrollment": self.store.get("deviceEnrollmentState"),
                "monitors": s.monitor_count,
                "captureIntervalSec": s.capture_interval_sec,
                "reconnectedAgoMs": if s.heartbeat_failing { Some(0) } else { s.heartbeat_recovered.map(|t| t.elapsed().as_millis() as u64) },
            });
        }
        body
    }

    pub async fn send_heartbeat(self: &Arc<Self>) {
        if !self.has_token() { return; }
        let Some(_g) = Once::try_start(&self.flags.heartbeat) else { return };
        self.reconcile_automatic_checkout().await;
        // The foreground app can block while the desktop is locked.
        if !self.st.lock().system_locked {
            let app = self.active_app_name().await;
            self.st.lock().last_active_app = app;
        }
        match self.post("/api/heartbeat", self.heartbeat_body(None, true)).await {
            Ok(v) => {
                if self.apply_runtime(&v) { self.broadcast_status(None); }
                let (count, recovered) = {
                    let mut s = self.st.lock();
                    let recovered = s.heartbeat_failing;
                    if recovered {
                        s.heartbeat_failing = false;
                        s.heartbeat_recovered = Some(Instant::now());
                        tracing::info!("[HEARTBEAT] connection restored");
                    }
                    s.heartbeat_count += 1;
                    (s.heartbeat_count, recovered)
                };
                if recovered { self.broadcast_status(None); }
                if count % 10 == 0 { self.sync_session_status_from_server().await; }
                let (status, name, eid, app) = { let s = self.st.lock(); (s.status, s.user_name.clone(), s.employee_id.clone(), s.last_active_app.clone()) };
                self.emit("status-changed", json!({ "status": status.as_str(), "userName": name, "employeeId": eid, "activeApp": app, "heartbeat": now_iso() }));
                crate::telemetry::detect_after_hours(self).await;
            }
            Err(e) => {
                let was_failing = std::mem::replace(&mut self.st.lock().heartbeat_failing, true);
                tracing::error!("Heartbeat failed: {e}");
                // Show the offline banner and tray state (and refresh the saved count).
                if !was_failing || e.status == 0 { self.broadcast_status(None); }
            }
        }
    }

    /// Heartbeat reply (Phase 7.4): company name and platform maintenance mode.
    /// The workspace id is NOT taken from here (the heartbeat uses the
    /// employee's token). Returns true when something the window shows changed.
    fn apply_runtime(&self, v: &Value) -> bool {
        let mut s = self.st.lock();
        let mut changed = !s.workspace_mismatch.is_empty() || !s.workspace_suspended.is_empty();
        s.workspace_mismatch.clear(); // a successful heartbeat: no mismatch
        if !s.workspace_suspended.is_empty() { tracing::info!("[DEVICE] company workspace active again: capture resumes"); }
        s.workspace_suspended.clear(); // ...and the company isn't suspended
        let same_company = s.workspace_id.is_empty()
            || v.pointer("/workspace/id").and_then(Value::as_str).map(|w| w.eq_ignore_ascii_case(&s.workspace_id)).unwrap_or(false);
        if same_company {
            if let Some(name) = v.pointer("/workspace/name").and_then(Value::as_str) {
                if s.workspace_name != name { s.workspace_name = name.to_string(); changed = true; }
            }
        }
        if let Some(m) = v.get("maintenance") {
            let on = m.get("on").and_then(Value::as_bool).unwrap_or(false);
            let message = if on { m.get("message").and_then(Value::as_str).unwrap_or("").to_string() } else { String::new() };
            if s.maintenance_on != on || s.maintenance_message != message {
                if on { tracing::info!("[MAINTENANCE] HourKeepr maintenance mode is on; capture and queueing continue"); }
                s.maintenance_on = on;
                s.maintenance_message = message;
                changed = true;
            }
        }
        changed
    }

    // ── Idle / lock ────────────────────────────────────────────────────
    /// Runs every 2 s. Port of watchIdle() plus the powerMonitor lock and
    /// suspend events (polled through WTS instead of a hidden window).
    pub async fn watch_idle_and_lock(self: &Arc<Self>, resumed_from_sleep: bool) {
        let locked_now = crate::platform::is_session_locked();
        let mut paused_event = false;
        let mut resumed_event = resumed_from_sleep && self.st.lock().capture_paused;
        {
            let mut s = self.st.lock();
            if locked_now {
                let since = *s.lock_seen_since.get_or_insert_with(Instant::now);
                if !s.capture_paused && since.elapsed() >= Duration::from_secs(20) {
                    s.capture_paused = true;
                    paused_event = true;
                }
            } else {
                s.lock_seen_since = None;
                if s.capture_paused { s.capture_paused = false; resumed_event = true; }
            }
        }
        if paused_event { self.on_capture_paused(); }
        if resumed_event { self.on_capture_resumed().await; }

        if !self.st.lock().monitoring_active { return; }
        let idle = crate::platform::idle_seconds();
        let is_idle = idle > self.st.lock().idle_after_sec;
        self.emit("idle-status", json!({ "isIdle": is_idle, "idleSec": idle }));
        let (status, app) = { let s = self.st.lock(); (s.status, s.last_active_app.clone()) };
        if is_idle && status == Status::Active {
            self.st.lock().timeline_idle_started = now_ms() - (idle as i64) * 1000;
            self.timeline_event("idle_start", &app, 0.0).await;
            self.st.lock().status = Status::Idle;
            self.broadcast_status(None);
            let a = self.clone();
            tokio::spawn(async move { a.send_heartbeat().await });
        } else if !is_idle && status == Status::Idle && !self.st.lock().system_locked {
            let started = self.st.lock().timeline_idle_started;
            let mins = if started > 0 { (now_ms() - started) as f64 / 60000.0 } else { 0.0 };
            self.timeline_event("idle_end", &app, mins).await;
            { let mut s = self.st.lock(); s.timeline_idle_started = 0; s.status = Status::Active; }
            self.broadcast_status(None);
            let a = self.clone();
            tokio::spawn(async move { a.send_heartbeat().await });
        }
    }

    fn on_capture_paused(self: &Arc<Self>) {
        let app = {
            let mut s = self.st.lock();
            s.system_locked = true;
            let start_idle = s.work_session_active && s.status != Status::Break && s.status != Status::Idle;
            if s.work_session_active && s.status != Status::Break {
                s.timeline_idle_started = now_ms();
                s.status = Status::Idle;
            }
            if start_idle { Some(s.last_active_app.clone()) } else { None }
        };
        tracing::info!("[SCREENSHOTS] capture paused (lock)");
        let a = self.clone();
        tokio::spawn(async move {
            if let Some(app) = app { a.timeline_event("idle_start", &app, 0.0).await; }
            a.broadcast_status(None);
            a.send_heartbeat().await;
        });
    }

    async fn on_capture_resumed(self: &Arc<Self>) {
        let end = {
            let mut s = self.st.lock();
            s.system_locked = false;
            s.last_capture_at = None;
            if s.work_session_active && s.status == Status::Idle {
                let mins = if s.timeline_idle_started > 0 { (now_ms() - s.timeline_idle_started) as f64 / 60000.0 } else { 0.0 };
                s.timeline_idle_started = 0;
                s.status = Status::Active;
                Some((s.last_active_app.clone(), mins))
            } else { None }
        };
        if let Some((app, mins)) = end { self.timeline_event("idle_end", &app, mins).await; }
        tracing::info!("[SCREENSHOTS] capture resumed");
        self.broadcast_status(None);
        let a = self.clone();
        tokio::spawn(async move {
            a.send_heartbeat().await;
            a.capture_now(true).await;
        });
    }

    pub async fn capture_now(self: &Arc<Self>, force: bool) { crate::screenshots::capture_and_queue(self, force).await; }

    // ── Timeline ───────────────────────────────────────────────────────
    pub async fn timeline_event(self: &Arc<Self>, kind: &str, app: &str, duration_minutes: f64) {
        let (ok, employee, pct, at) = {
            let s = self.st.lock();
            let at = if kind == "idle_start" && s.timeline_idle_started > 0 {
                chrono::DateTime::from_timestamp_millis(s.timeline_idle_started).map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)).unwrap_or_else(now_iso)
            } else { now_iso() };
            (!s.token.is_empty() && s.work_session_active, s.employee_id.clone(), s.last_activity_pct, at)
        };
        if !ok { return; }
        if let Err(e) = self.timeline.enqueue(&employee, kind, app, duration_minutes, pct, &at).await {
            tracing::warn!("[TIMELINE] Event delivery failed: {e}");
            return;
        }
        let a = self.clone();
        tokio::spawn(async move { a.flush_timeline().await });
    }

    pub async fn flush_timeline(self: &Arc<Self>) {
        let principal = self.st.lock().employee_id.clone();
        if !self.has_token() || principal.is_empty() { return; }
        let Some(_g) = Once::try_start(&self.flags.timeline_flush) else { return };
        for _ in 0..50 {
            let a = self.clone();
            let p = principal.clone();
            let handled = self.timeline.flush(&principal, move |event| {
                let a = a.clone();
                let p = p.clone();
                async move {
                    if a.st.lock().employee_id != p { return Err(ApiError { status: 0, message: "Employee changed".into() }); }
                    a.post("/api/timeline/events", event).await.map(|_| ())
                }
            }).await;
            match handled {
                Ok(n) if n >= 200 && self.st.lock().employee_id == principal => continue,
                Ok(_) => break,
                Err(e) => { tracing::warn!("[TIMELINE] Delivery deferred: {e}"); break; }
            }
        }
    }

    pub async fn finish_timeline_activity(self: &Arc<Self>) {
        let (ok, status, idle_started, app, last_app, app_started) = {
            let s = self.st.lock();
            (!s.token.is_empty() && s.work_session_active, s.status, s.timeline_idle_started, s.timeline_app.clone(), s.last_active_app.clone(), s.timeline_app_started)
        };
        if !ok { return; }
        if status == Status::Idle && idle_started > 0 {
            let name = if !last_app.is_empty() { last_app } else if !app.is_empty() { app.clone() } else { "Unknown".into() };
            self.timeline_event("idle_end", &name, (now_ms() - idle_started) as f64 / 60000.0).await;
            self.st.lock().timeline_idle_started = 0;
        }
        if !app.is_empty() {
            self.timeline_event("app_close", &app, (now_ms() - app_started) as f64 / 60000.0).await;
            let mut s = self.st.lock();
            s.timeline_app.clear();
            s.timeline_app_started = 0;
        }
    }

    // ── Live view ──────────────────────────────────────────────────────
    /// Streams ONLY while the dashboard has an open, viewer-backed request.
    pub async fn check_live_view_request(self: &Arc<Self>) {
        let Some(_g) = Once::try_start(&self.flags.live_check) else {
            // A push arrived mid-check; run once more when it finishes.
            self.flags.live_recheck.store(true, Ordering::Release);
            return;
        };
        loop {
            self.flags.live_recheck.store(false, Ordering::Release);
            self.check_live_view_once().await;
            if !self.flags.live_recheck.load(Ordering::Acquire) { break; }
        }
    }

    async fn check_live_view_once(self: &Arc<Self>) {
        let (eligible, active) = {
            let s = self.st.lock();
            (s.monitoring_active && !s.token.is_empty() && !s.employee_id.is_empty() && !s.session_id.is_empty(), s.active_live_request_id.clone())
        };
        if !eligible {
            if !active.is_empty() { self.stop_live_view(false, None).await; }
            return;
        }
        match self.get("/api/live/request").await {
            Ok(r) => {
                let request_id = r.pointer("/request/id").and_then(value_to_string);
                match request_id {
                    Some(id) => {
                        tracing::info!("[LIVE_VIEW] request found: {id}");
                        self.start_live_view(id).await;
                    }
                    None if !active.is_empty() => self.stop_live_view(false, None).await,
                    None => {}
                }
            }
            Err(e) => tracing::error!("Live view request check failed: {e}"),
        }
    }

    async fn start_live_view(self: &Arc<Self>, request_id: String) {
        let (current, employee, session, token) = {
            let s = self.st.lock();
            (s.active_live_request_id.clone(), s.employee_id.clone(), s.session_id.clone(), s.token.clone())
        };
        if current == request_id && self.live.is_running() { return; }
        if !current.is_empty() { self.stop_live_view(false, None).await; }
        tracing::info!("[LIVE_VIEW] starting requested LiveKit stream {request_id}");
        match self.live.start(self.http.clone(), self.server_url(), token, session.clone()).await {
            Ok(()) => {
                self.st.lock().active_live_request_id = request_id.clone();
                self.broadcast_status(None);
                let _ = self.patch("/api/live/request", Some(json!({ "requestId": request_id, "action": "accept" }))).await;
                tracing::info!("[LIVE_VIEW] accepted live view request {request_id} ({employee}/{session})");
            }
            Err(e) => tracing::error!("Failed to start live watch: {e:#}"),
        }
    }

    pub async fn stop_live_view(self: &Arc<Self>, stop_room: bool, session_override: Option<String>) {
        let (request, session, token) = {
            let mut s = self.st.lock();
            (std::mem::take(&mut s.active_live_request_id), session_override.unwrap_or_else(|| s.session_id.clone()), s.token.clone())
        };
        if request.is_empty() && !self.live.is_running() && !stop_room { return; }
        if self.live.is_running() { tracing::info!("[LIVE_VIEW] stopping LiveKit stream"); }
        let _ = tokio::time::timeout(Duration::from_secs(10), self.live.stop()).await;
        if stop_room && !token.is_empty() && !session.is_empty() {
            let _ = self.post("/api/live/stop", json!({ "sessionId": session })).await;
        }
        if !request.is_empty() {
            self.broadcast_status(None);
            let _ = self.patch("/api/live/request", Some(json!({ "requestId": request, "action": "stop" }))).await;
        }
    }

    // ── Disclosure ─────────────────────────────────────────────────────
    pub async fn sync_pending_disclosure_ack(self: &Arc<Self>) {
        if !self.has_token() || self.store.get_str("disclosureNoticeVersion") != config::DISCLOSURE_NOTICE_VERSION || !self.store.get_bool("disclosureSyncPending") {
            return;
        }
        let agent_id = self.st.lock().agent_id.clone();
        let body = json!({ "deviceId": agent_id, "hostname": crate::platform::hostname(), "appVersion": config::app_version(), "osPlatform": config::os_platform(), "osVersion": crate::platform::os_release(), "installScope": config::install_scope() });
        match self.post("/api/agent/disclosure", body).await {
            Ok(_) => self.store.remove("disclosureSyncPending"),
            Err(e) => tracing::warn!("[DISCLOSURE] pending acknowledgment sync failed: {e}"),
        }
    }

    // ── Security events ────────────────────────────────────────────────
    pub async fn submit_security_event(self: &Arc<Self>, event_type: &str, value: &str, action: &str) {
        if !self.has_token() { return; }
        let employee = self.st.lock().employee_id.clone();
        let payload = json!({ "employeeId": if employee.is_empty() { Value::Null } else { json!(employee) }, "computerName": crate::platform::hostname(), "eventType": event_type, "value": value, "actionTaken": action });
        for attempt in 1..=3u64 {
            match self.post("/api/security/events", payload.clone()).await {
                Ok(_) => { tracing::info!("Security event reported: {event_type} {value} {action}"); return; }
                Err(e) => {
                    let retry = e.status == 0 || (500..600).contains(&e.status);
                    if !retry || attempt == 3 { tracing::error!("Failed to submit security event: {e}"); return; }
                    tokio::time::sleep(Duration::from_secs(attempt)).await;
                }
            }
        }
    }

    pub async fn flush_device_events(self: &Arc<Self>, events: Vec<Value>) {
        if !self.has_token() || events.is_empty() { return; }
        let agent_id = self.st.lock().agent_id.clone();
        let body = json!({ "deviceId": agent_id, "hostname": crate::platform::hostname(), "appVersion": config::app_version(), "events": events });
        if let Err(e) = self.post("/api/agent/device-events", body).await { tracing::warn!("[TELEMETRY] device event upload failed: {e}"); }
    }

    // ── Supervisor heartbeat ───────────────────────────────────────────
    pub async fn supervisor_beat(self: &Arc<Self>) {
        let session = self.st.lock().session_id.clone();
        let response = supervisor::heartbeat(if session.is_empty() { None } else { Some(&session) }).await;
        if let Ok(r) = &response {
            if r.ok {
                self.flags.supervisor_failures.store(0, Ordering::Relaxed);
                // An administrator approved a stop through the service: check
                // out and clean up now. The service force-kills after a short
                // grace if we do not exit in time.
                if r.result.get("adminStopped").and_then(Value::as_bool).unwrap_or(false) && !self.flags.quit.load(Ordering::Acquire) {
                    tracing::warn!("[ADMIN] supervisor reported an approved stop; shutting down");
                    let a = self.clone();
                    tokio::spawn(async move { a.graceful_quit(0).await });
                }
                return;
            }
        }
        if response.is_ok() { return; } // responded, but ok=false (rejected pid etc.)
        let failures = self.flags.supervisor_failures.fetch_add(1, Ordering::Relaxed) + 1;
        // Users hold SERVICE_START only; starting a running or deliberately
        // disabled service is harmless. Done through the SCM API, not sc.exe.
        if cfg!(windows) && !config::is_dev() && failures >= 3 && failures % 30 == 3 {
            #[cfg(windows)]
            match crate::service::start_supervisor_service() {
                Ok(()) => tracing::info!("[SUPERVISOR] Stopped service restarted automatically"),
                Err(e) => tracing::warn!("[SUPERVISOR] Automatic service start unavailable: {e}"),
            }
        }
    }

    // ── Quit ───────────────────────────────────────────────────────────
    /// Graceful shutdown: close attendance, tear down live view and the PAC
    /// proxy, then exit. Only reachable after administrator verification.
    pub async fn graceful_quit(self: &Arc<Self>, exit_code: i32) {
        if self.flags.quit.swap(true, Ordering::AcqRel) { return; }
        self.st.lock().quitting = true;
        // Deliver this minute's AI-tool time before the session closes.
        let _ = tokio::time::timeout(Duration::from_secs(5), crate::ai_usage::flush(self, true)).await;
        if self.st.lock().monitoring_active { self.stop_monitoring().await; } else { self.stop_live_view(false, None).await; }
        self.blocker.remove().await;
        self.app.exit(exit_code);
    }

    pub fn updater_status(&self) -> Value { self.updater.status() }
}

pub fn normalize_app_name(v: &str) -> String {
    let n = v.trim();
    if n.is_empty() || n.eq_ignore_ascii_case("unknown") { return String::new(); }
    n.chars().take(500).collect()
}

/// Optional break info from POST /api/sessions {action:'current'}: completed
/// break time (`breakMs`, or `breakMinutes`) and the open break's start
/// (`breakStartedAt`, ISO string or epoch ms). The server may omit both.
fn server_break_info(v: &Value) -> (Option<i64>, Option<i64>) {
    let num = |k: &str| v.get(k).and_then(Value::as_f64).filter(|n| n.is_finite() && *n >= 0.0);
    let ms = num("breakMs").map(|n| n.round() as i64).or_else(|| num("breakMinutes").map(|m| (m * 60_000.0).round() as i64));
    let open = v.get("breakStartedAt").and_then(|t| {
        t.as_i64().or_else(|| t.as_str().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map(|d| d.timestamp_millis()))
    }).filter(|t| *t > 0);
    (ms, open)
}

pub fn value_to_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

pub fn employee_id_from_user(user: &Value) -> String {
    for p in ["/id", "/employeeId", "/employee_id", "/userId", "/employee/id", "/employee/employeeId", "/employee/employee_id"] {
        if let Some(s) = user.pointer(p).and_then(value_to_string) { return s.trim().to_string(); }
    }
    String::new()
}

pub fn user_name_from(user: &Value) -> String {
    for k in ["name", "full_name", "fullName"] {
        if let Some(s) = user.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()) { return s.to_string(); }
    }
    String::new()
}

pub fn subject_from_jwt(token: &str) -> String {
    use base64::Engine;
    let Some(payload) = token.split('.').nth(1) else { return String::new() };
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('='))
        .ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
    decoded.and_then(|v| v.get("sub").and_then(value_to_string)).unwrap_or_default().trim().to_string()
}

fn friendly_network_error(e: &reqwest::Error, base: &str) -> String {
    if e.is_timeout() { return "Request timed out".into(); }
    if e.is_connect() {
        if config::is_local_server_url(base) {
            return format!("Agent is configured to use {base}. Update WORKTRACK_SERVER to your deployed domain and rebuild the agent.");
        }
        return format!("Unable to reach {base}. Confirm the deployed domain is online and accessible from this device.");
    }
    e.to_string()
}
