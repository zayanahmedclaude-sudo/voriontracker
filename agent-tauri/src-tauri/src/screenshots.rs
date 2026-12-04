//! Screenshot capture, WebP encoding, the supervisor-backed durable queue and
//! direct-to-R2 uploads. Port of captureAndUpload / flushScreenshotQueue.

use crate::agent::{subject_from_jwt, Agent, ApiError, Once};
use crate::state::now_iso;
use crate::supervisor;
use base64::Engine;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const TARGET_W: u32 = 1280;
const TARGET_H: u32 = 720;
const WEBP_QUALITY: f32 = 62.0;
const THUMB_W: u32 = 360;
const THUMB_H: u32 = 203;
const THUMB_QUALITY: f32 = 38.0;
const IDLE_CAPTURE_INTERVAL: Duration = Duration::from_secs(25);
const CAPTURE_STEP_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CONCURRENT_UPLOADS: usize = 2;
const RETRY_BASE_MS: u64 = 30_000;
const STORAGE_PATH_SCOPE: &str = "default";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct R2Upload {
    pub path: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checksum: Option<String>,
    /// Bytes uploaded to R2, reported on commit for per-workspace usage metering.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail_bytes: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct PendingShot {
    pub local_id: String,
    pub image: Option<Arc<Vec<u8>>>,
    pub thumbnail: Option<Arc<Vec<u8>>>,
    pub upload: Option<R2Upload>,
    pub active_app: String,
    pub activity_pct: u8,
    pub captured_at: String,
    pub session_id: Option<String>,
    pub employee_session: bool,
    pub employee_id: Option<String>,
    pub device_registration_id: Option<String>,
    pub attempts: u32,
    pub next_retry_at: Option<i64>,
    pub permanent_failure: Option<String>,
}

impl PendingShot {
    /// Exact JSON shape of the Electron serializePendingScreenshot (version 1),
    /// so records already in the supervisor queue keep working.
    pub fn serialize(&self) -> Value {
        let b64 = |b: &Option<Arc<Vec<u8>>>| b.as_ref().map(|v| base64::engine::general_purpose::STANDARD.encode(v.as_slice()));
        json!({
            "version": 1,
            "localId": self.local_id,
            "imageBase64": b64(&self.image),
            "imageExt": self.image.as_ref().map(|_| "webp"),
            "imageMime": self.image.as_ref().map(|_| "image/webp"),
            "thumbnailBase64": b64(&self.thumbnail),
            "thumbnailMime": self.thumbnail.as_ref().map(|_| "image/webp"),
            "upload": self.upload,
            "activeApp": self.active_app,
            "activityPct": self.activity_pct,
            "capturedAt": self.captured_at,
            "sessionId": self.session_id,
            "captureContext": if self.employee_session { "employee_session" } else { "device_background" },
            "employeeId": self.employee_id,
            "deviceRegistrationId": self.device_registration_id,
            "attempts": self.attempts,
            "nextRetryAt": self.next_retry_at,
            "permanentFailure": self.permanent_failure,
        })
    }

    pub fn deserialize(r: &Value) -> Option<Self> {
        if r.get("version").and_then(Value::as_u64) != Some(1) { return None; }
        let local_id = r.get("localId")?.as_str()?.to_string();
        if !valid_local_id(&local_id) { return None; }
        let ctx = r.get("captureContext")?.as_str()?;
        let s = |k: &str| r.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let (session_id, employee_id, device_id) = (s("sessionId"), s("employeeId"), s("deviceRegistrationId"));
        let employee_session = match ctx {
            "employee_session" if session_id.is_some() && employee_id.is_some() && device_id.is_none() => true,
            "device_background" if session_id.is_none() && employee_id.is_none() && device_id.is_some() => false,
            _ => return None,
        };
        let captured_at = s("capturedAt")?;
        chrono::DateTime::parse_from_rfc3339(&captured_at).ok()?;
        let dec = |k: &str| s(k).and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok()).map(Arc::new);
        // Old agents could store PNG; only WebP payloads are re-uploaded as-is.
        let image = if r.get("imageExt").and_then(Value::as_str) == Some("png") { None } else { dec("imageBase64") };
        Some(Self {
            local_id,
            image,
            thumbnail: dec("thumbnailBase64"),
            upload: r.get("upload").filter(|v| !v.is_null()).and_then(|v| serde_json::from_value(v.clone()).ok()),
            active_app: s("activeApp").unwrap_or_else(|| "Unknown".into()).chars().take(500).collect(),
            activity_pct: r.get("activityPct").and_then(Value::as_f64).unwrap_or(0.0).clamp(0.0, 100.0) as u8,
            captured_at,
            session_id,
            employee_session,
            employee_id,
            device_registration_id: device_id,
            attempts: r.get("attempts").and_then(Value::as_u64).unwrap_or(0) as u32,
            next_retry_at: r.get("nextRetryAt").and_then(Value::as_i64),
            permanent_failure: s("permanentFailure").map(|p| p.chars().take(200).collect()),
        })
    }

    fn owner_id(&self) -> Option<String> {
        if self.employee_session { self.employee_id.clone() } else { self.device_registration_id.as_ref().map(|d| format!("device-{d}")) }
    }

    fn r2_paths(&self, owner: &str) -> (String, Option<String>) {
        let date = chrono::DateTime::parse_from_rfc3339(&self.captured_at).map(|d| d.with_timezone(&chrono::Utc)).unwrap_or_else(|_| chrono::Utc::now());
        let date_path = date.format("%Y/%m/%d").to_string();
        let main = format!("screenshots/regular/{STORAGE_PATH_SCOPE}/{owner}/{date_path}/{}.webp", self.local_id);
        let thumb = self.thumbnail.as_ref().map(|_| format!("screenshots/thumbnails/{STORAGE_PATH_SCOPE}/{owner}/{date_path}/{}.webp", self.local_id));
        (main, thumb)
    }
}

fn valid_local_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 200 && id.as_bytes()[0].is_ascii_alphanumeric()
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

#[derive(Default)]
pub struct ScreenshotQueue {
    pending: Mutex<Vec<PendingShot>>,
    in_flight: Mutex<HashSet<String>>,
    committed_cleanup: Mutex<HashSet<String>>,
    capture_mono: Mutex<HashMap<String, Instant>>,
    uploads_running: AtomicUsize,
    hydrating: AtomicBool,
    flushing: AtomicBool,
    last_diagnostic: Mutex<Option<Instant>>,
}

impl ScreenshotQueue {
    pub fn depth(&self) -> usize { self.pending.lock().len() + self.in_flight.lock().len() }
    pub fn busy(&self) -> bool { self.uploads_running.load(Ordering::Acquire) > 0 || self.flushing.load(Ordering::Acquire) }
    pub fn prune_monotonic(&self) {
        self.capture_mono.lock().retain(|_, t| t.elapsed() < Duration::from_secs(24 * 3600));
    }
}

fn can_authenticate(agent: &Agent, shot: &PendingShot) -> bool {
    if shot.permanent_failure.is_some() { return false; }
    let s = agent.st.lock();
    if shot.employee_session {
        !s.token.is_empty() && shot.employee_id.as_deref().map(|e| e == subject_from_jwt(&s.token)).unwrap_or(false)
    } else {
        !s.device_token.is_empty() && shot.device_registration_id.as_deref() == Some(s.device_registration_id.as_str()) && !s.device_registration_id.is_empty()
    }
}

fn retry_delay_ms(attempt: u32) -> i64 {
    let exp = attempt.saturating_sub(1).min(7);
    (RETRY_BASE_MS * 2u64.pow(exp)).min(3_600_000) as i64
}

// ── Capture ────────────────────────────────────────────────────────────────
struct Encoded { image: Vec<u8>, thumbnail: Option<Vec<u8>>, monitors: usize }

/// Grab every monitor, place them side by side, and encode WebP + thumbnail.
/// Runs on a blocking thread: GDI and libwebp are synchronous.
fn capture_and_encode() -> Option<Encoded> {
    let frames = crate::platform::capture_all_screens(TARGET_W, TARGET_H);
    if frames.is_empty() { return None; }
    let monitors = frames.len();
    let width = TARGET_W * monitors as u32;
    let mut rgb = vec![0u8; (width * TARGET_H * 3) as usize];
    for (i, f) in frames.iter().enumerate() {
        let x0 = i as u32 * TARGET_W;
        for y in 0..TARGET_H {
            let src = &f.bgra[(y * TARGET_W * 4) as usize..((y + 1) * TARGET_W * 4) as usize];
            let dst_start = ((y * width + x0) * 3) as usize;
            let dst = &mut rgb[dst_start..dst_start + (TARGET_W * 3) as usize];
            for (d, s) in dst.chunks_exact_mut(3).zip(src.chunks_exact(4)) {
                d[0] = s[2]; d[1] = s[1]; d[2] = s[0];
            }
        }
    }
    let image = webp::Encoder::from_rgb(&rgb, width, TARGET_H).encode(WEBP_QUALITY).to_vec();
    if image.is_empty() { return None; }
    let thumbnail = make_thumbnail(&rgb, width, TARGET_H);
    Some(Encoded { image, thumbnail, monitors })
}

/// 360x203 "contain" fit on black, like sharp's resize({fit:'contain'}).
fn make_thumbnail(rgb: &[u8], w: u32, h: u32) -> Option<Vec<u8>> {
    let src = image::RgbImage::from_raw(w, h, rgb.to_vec())?;
    let scale = (THUMB_W as f32 / w as f32).min(THUMB_H as f32 / h as f32);
    let (tw, th) = (((w as f32 * scale).round() as u32).max(1), ((h as f32 * scale).round() as u32).max(1));
    let resized = image::imageops::resize(&src, tw, th, image::imageops::FilterType::Triangle);
    let mut canvas = image::RgbImage::new(THUMB_W, THUMB_H);
    image::imageops::overlay(&mut canvas, &resized, ((THUMB_W - tw) / 2) as i64, ((THUMB_H - th) / 2) as i64);
    let out = webp::Encoder::from_rgb(canvas.as_raw(), THUMB_W, THUMB_H).encode(THUMB_QUALITY).to_vec();
    (!out.is_empty()).then_some(out)
}

pub async fn capture_and_queue(agent: &Arc<Agent>, force: bool) {
    let (eligible, cadence_ok) = {
        let s = agent.st.lock();
        let eligible = s.monitoring_active && !s.system_locked && s.workspace_suspended.is_empty() && !s.screenshots_disabled
            && (s.work_session_active || (!s.device_token.is_empty() && !s.device_registration_id.is_empty()));
        let idle = crate::platform::idle_seconds();
        // While idle, capture less often, never more often than configured.
        let configured = Duration::from_secs(s.capture_interval_sec);
        let cadence = if idle > s.idle_after_sec { IDLE_CAPTURE_INTERVAL.max(configured) } else { configured };
        let due = force || s.last_capture_at.map(|t| t.elapsed() >= cadence).unwrap_or(true);
        (eligible, due)
    };
    if !eligible || !cadence_ok { return; }
    let Some(_g) = Once::try_start(&agent.flags.capturing) else { return };
    agent.st.lock().last_capture_at = Some(Instant::now());
    let idle_sec = crate::platform::idle_seconds();

    let encoded = tokio::time::timeout(CAPTURE_STEP_TIMEOUT, tokio::task::spawn_blocking(capture_and_encode)).await;
    let Ok(Ok(Some(encoded))) = encoded else {
        tracing::warn!("[SCREENSHOTS] Capture produced no image");
        return;
    };
    if agent.st.lock().system_locked { return; }
    let capture_mono = Instant::now();
    let captured_at = now_iso();
    let active_app = agent.active_app_name().await;
    let activity_pct = (100.0 - (idle_sec as f64 / 60.0) * 100.0).round().clamp(0.0, 100.0) as u8;

    // App timeline: close the previous app and open the new one.
    let timeline_change = {
        let mut s = agent.st.lock();
        s.monitor_count = encoded.monitors;
        let change = if s.work_session_active && active_app != s.timeline_app {
            let prev = (s.timeline_app.clone(), s.timeline_app_started);
            s.timeline_app = active_app.clone();
            s.timeline_app_started = crate::state::now_ms();
            Some(prev)
        } else { None };
        s.last_active_app = active_app.clone();
        s.last_activity_pct = activity_pct;
        s.last_capture_wall_ms = crate::state::now_ms();
        change
    };
    if let Some((prev, started)) = timeline_change {
        if !prev.is_empty() { agent.timeline_event("app_close", &prev, (crate::state::now_ms() - started) as f64 / 60000.0).await; }
        agent.timeline_event("app_open", &active_app, 0.0).await;
    }
    agent.emit("screenshot-taken", json!({ "time": chrono::Local::now().format("%H:%M:%S").to_string(), "app": active_app, "pct": activity_pct }));
    agent.broadcast_status(Some(json!({ "activeApp": active_app, "activityPct": activity_pct, "capturedAt": captured_at })));

    let shot = {
        let s = agent.st.lock();
        let employee_session = !s.session_id.is_empty();
        PendingShot {
            local_id: uuid::Uuid::new_v4().to_string(),
            image: Some(Arc::new(encoded.image)),
            thumbnail: encoded.thumbnail.map(Arc::new),
            upload: None,
            active_app,
            activity_pct,
            captured_at,
            session_id: employee_session.then(|| s.session_id.clone()),
            employee_session,
            employee_id: employee_session.then(|| s.employee_id.clone()),
            device_registration_id: (!employee_session).then(|| s.device_registration_id.clone()),
            attempts: 0,
            next_retry_at: None,
            permanent_failure: None,
        }
    };
    if let Err(e) = supervisor::queue_upsert(shot.serialize()).await {
        // Keep the capture in memory while the supervisor is unavailable.
        tracing::warn!("[QUEUE] Protected queue unavailable; retaining capture in memory: {e}");
    }
    agent.queue.capture_mono.lock().insert(shot.local_id.clone(), capture_mono);
    agent.st.lock().last_successful_capture = Instant::now();
    enqueue(agent, shot);
}

// ── Queue / upload ─────────────────────────────────────────────────────────
fn enqueue(agent: &Arc<Agent>, shot: PendingShot) {
    {
        let in_flight = agent.queue.in_flight.lock();
        let mut pending = agent.queue.pending.lock();
        if !in_flight.contains(&shot.local_id) && !pending.iter().any(|p| p.local_id == shot.local_id) { pending.push(shot); }
    }
    drain(agent);
}

fn dequeue_eligible(agent: &Agent) -> Option<PendingShot> {
    let now = crate::state::now_ms();
    let mut pending = agent.queue.pending.lock();
    let idx = pending.iter().position(|s| can_authenticate(agent, s) && s.next_retry_at.map(|t| t <= now).unwrap_or(true))?;
    Some(pending.remove(idx))
}

fn drain(agent: &Arc<Agent>) {
    loop {
        if agent.queue.uploads_running.load(Ordering::Acquire) >= MAX_CONCURRENT_UPLOADS { return; }
        let Some(shot) = dequeue_eligible(agent) else { return };
        agent.queue.uploads_running.fetch_add(1, Ordering::AcqRel);
        agent.queue.in_flight.lock().insert(shot.local_id.clone());
        let a = agent.clone();
        tokio::spawn(async move {
            let id = shot.local_id.clone();
            match upload_one(&a, shot.clone()).await {
                None => {
                    cleanup_committed(&a, &id).await;
                    tracing::info!("[QUEUE] Screenshot committed to dashboard {id}");
                }
                Some(failed) => {
                    let attempts = failed.attempts + 1;
                    let next = PendingShot { attempts, next_retry_at: Some(crate::state::now_ms() + retry_delay_ms(attempts)), ..failed };
                    if let Err(e) = supervisor::queue_upsert(next.serialize()).await {
                        tracing::warn!("[QUEUE] Retry state retained in memory {id}: {e}");
                    }
                    if let Some(reason) = &next.permanent_failure {
                        tracing::error!("[QUEUE] Screenshot quarantined after permanent server rejection {id}: {reason}");
                    } else {
                        a.queue.pending.lock().push(next);
                    }
                }
            }
            a.queue.in_flight.lock().remove(&id);
            a.queue.uploads_running.fetch_sub(1, Ordering::AcqRel);
            drain(&a);
        });
    }
}

/// Returns None when committed, or the shot (with any upload progress) to retry.
async fn upload_one(agent: &Arc<Agent>, mut shot: PendingShot) -> Option<PendingShot> {
    let (has_token, has_device, subject, device_reg) = {
        let s = agent.st.lock();
        (!s.token.is_empty(), !s.device_token.is_empty(), subject_from_jwt(&s.token), s.device_registration_id.clone())
    };
    if !has_token && !has_device { return Some(shot); }
    if !can_authenticate(agent, &shot) { return Some(shot); }
    if shot.employee_session && shot.employee_id.as_deref() != Some(subject.as_str()) {
        tracing::warn!("[SCREENSHOTS] Skipping in-session upload - queued employee does not match current login");
        return Some(shot);
    }
    if !shot.employee_session && device_reg.is_empty() {
        tracing::warn!("[SCREENSHOTS] Skipping outside-session upload - device is not enrolled");
        return Some(shot);
    }
    let owner = shot.owner_id()?;

    if shot.upload.is_none() {
        let Some(image) = shot.image.clone() else {
            tracing::error!("[SCREENSHOTS] Screenshot has no image bytes or prior R2 upload to commit");
            shot.permanent_failure = Some("missing_image".into());
            return Some(shot);
        };
        let (main_path, thumb_path) = shot.r2_paths(&owner);
        let mut uploads = vec![json!({ "pathname": main_path, "contentType": "image/webp" })];
        if let Some(tp) = &thumb_path { uploads.push(json!({ "pathname": tp, "contentType": "image/webp" })); }
        let targets = match agent.post("/api/r2/screenshot-upload-urls", json!({ "uploads": uploads })).await {
            Ok(r) => r,
            Err(e) => {
                tracing::error!("[SCREENSHOTS] Batch upload token request failed: {e}");
                diagnose(agent, &main_path, &shot).await;
                return Some(shot);
            }
        };
        let mut map: HashMap<String, (String, String)> = HashMap::new();
        for t in targets.get("targets").and_then(Value::as_array).cloned().unwrap_or_default() {
            if let (Some(p), Some(u), Some(url)) = (t.get("pathname").and_then(Value::as_str), t.get("uploadUrl").and_then(Value::as_str), t.get("url").and_then(Value::as_str)) {
                map.insert(p.to_string(), (u.to_string(), url.to_string()));
            }
        }
        let Some((upload_url, public_url)) = map.get(&main_path).cloned() else {
            tracing::error!("[SCREENSHOTS] Missing screenshot upload URL for {main_path}");
            return Some(shot);
        };
        tracing::info!("[SCREENSHOTS] Starting R2 upload {} attempt {} ({} bytes)", shot.local_id, shot.attempts + 1, image.len());
        let put = agent.upload_http.put(&upload_url).header("Content-Type", "image/webp").body(image.as_ref().clone()).send().await;
        match put {
            Ok(r) if r.status().is_success() => {}
            Ok(r) => { tracing::error!("[SCREENSHOTS] R2 upload failed: HTTP {}", r.status()); diagnose(agent, &main_path, &shot).await; return Some(shot); }
            Err(e) => { tracing::error!("[SCREENSHOTS] R2 upload failed: {e}"); diagnose(agent, &main_path, &shot).await; return Some(shot); }
        }
        let checksum = hex::encode(Sha256::digest(image.as_slice()));
        let mut upload = R2Upload { path: main_path, url: public_url.clone(), thumbnail_path: None, thumbnail_url: None, download_url: Some(public_url), content_type: Some("image/webp".into()), checksum: Some(checksum), bytes: Some(image.len() as u64), thumbnail_bytes: None };
        if let (Some(thumb), Some(tp)) = (shot.thumbnail.clone(), thumb_path) {
            match map.get(&tp) {
                Some((u, url)) => {
                    let r = agent.upload_http.put(u).timeout(Duration::from_secs(30)).header("Content-Type", "image/webp").body(thumb.as_ref().clone()).send().await;
                    if matches!(&r, Ok(r) if r.status().is_success()) { upload.thumbnail_path = Some(tp); upload.thumbnail_url = Some(url.clone()); upload.thumbnail_bytes = Some(thumb.len() as u64); }
                    else { tracing::warn!("[SCREENSHOTS] Thumbnail upload failed; committing full screenshot only"); }
                }
                None => tracing::warn!("[SCREENSHOTS] Missing thumbnail upload URL for {tp}"),
            }
        }
        // Keep the completed upload even if the supervisor is unavailable.
        shot.upload = Some(upload);
        shot.image = None;
        shot.thumbnail = None;
        if let Err(e) = supervisor::queue_upsert(shot.serialize()).await {
            tracing::warn!("[QUEUE] Upload state retained in memory; continuing dashboard commit {}: {e}", shot.local_id);
        }
    } else {
        tracing::info!("[SCREENSHOTS] Skipping R2 upload; retrying commit only {}", shot.local_id);
    }

    let upload = shot.upload.clone()?;
    let (agent_id, age) = (agent.st.lock().agent_id.clone(), agent.queue.capture_mono.lock().get(&shot.local_id).map(|t| t.elapsed().as_millis() as u64));
    let body = json!({ "screenshots": [{
        "path": upload.path, "url": upload.url, "thumbnailPath": upload.thumbnail_path, "thumbnailUrl": upload.thumbnail_url,
        "checksum": upload.checksum, "deviceId": agent_id, "localId": shot.local_id, "attempt": shot.attempts + 1,
        "activeApp": shot.active_app, "activityPct": shot.activity_pct, "capturedAt": shot.captured_at, "ageMs": age,
        "sessionId": shot.session_id, "bytes": upload.bytes, "thumbnailBytes": upload.thumbnail_bytes,
    }]});
    match agent.post("/api/agent/screenshots/commit", body).await {
        Ok(_) => {
            agent.st.lock().last_commit = Some(Instant::now());
            agent.queue.capture_mono.lock().remove(&shot.local_id);
            None
        }
        Err(ApiError { status, message }) => {
            tracing::error!("[SCREENSHOTS] Commit failed after R2 upload; retrying metadata only: {message}");
            if (status == 400 || status == 403) && message != "Screenshot capture time is in the future" {
                shot.permanent_failure = Some(format!("commit_rejected_{status}"));
            }
            Some(shot)
        }
    }
}

async fn diagnose(agent: &Arc<Agent>, pathname: &str, shot: &PendingShot) {
    {
        let mut last = agent.queue.last_diagnostic.lock();
        if last.map(|t| t.elapsed() < Duration::from_secs(15)).unwrap_or(false) { return; }
        *last = Some(Instant::now());
    }
    match agent.post("/api/r2/screenshot-upload-urls", json!({ "uploads": [{ "pathname": pathname, "contentType": "image/webp" }] })).await {
        Ok(v) => tracing::error!("[SCREENSHOTS] R2 upload authorization diagnostic: ok {} for {:?}", v.to_string().chars().take(300).collect::<String>(), shot.employee_id),
        Err(e) => tracing::error!("[SCREENSHOTS] R2 upload authorization diagnostic: HTTP {} {} ({pathname})", e.status, e.message),
    }
}

/// Cap on remembered cleanups; beyond it the supervisor has been unreachable
/// for so long that the records were never stored in its queue anyway.
const MAX_PENDING_CLEANUP: usize = 500;

/// Deletes a committed screenshot from the protected queue. Returns false
/// when the supervisor is unreachable (the id is kept for a later retry).
async fn cleanup_committed(agent: &Arc<Agent>, id: &str) -> bool {
    match supervisor::queue_delete(id).await {
        Ok(()) => { agent.queue.committed_cleanup.lock().remove(id); true }
        Err(_) => {
            let mut pending = agent.queue.committed_cleanup.lock();
            if pending.len() < MAX_PENDING_CLEANUP { pending.insert(id.to_string()); }
            false
        }
    }
}

/// Retries queued cleanups, stopping at the first failure so an unreachable
/// supervisor costs one pipe attempt, not one per committed screenshot.
async fn retry_cleanups(agent: &Arc<Agent>) {
    let pending: Vec<String> = agent.queue.committed_cleanup.lock().iter().cloned().collect();
    for id in pending {
        if !cleanup_committed(agent, &id).await {
            tracing::warn!("[QUEUE] Protected queue cleanup pending for {} screenshot(s); supervisor unreachable", agent.queue.committed_cleanup.lock().len());
            return;
        }
    }
}

/// Loads up to 20 records from the protected supervisor queue.
pub async fn hydrate(agent: &Arc<Agent>) {
    if agent.queue.hydrating.swap(true, Ordering::AcqRel) { return; }
    match supervisor::queue_list(20).await {
        Ok(records) => {
            let cleanup = agent.queue.committed_cleanup.lock().clone();
            let in_flight = agent.queue.in_flight.lock().clone();
            let mut pending = agent.queue.pending.lock();
            for r in records {
                if let Some(shot) = PendingShot::deserialize(&r) {
                    if !in_flight.contains(&shot.local_id) && !cleanup.contains(&shot.local_id) && !pending.iter().any(|p| p.local_id == shot.local_id) {
                        pending.push(shot);
                    }
                }
            }
        }
        Err(e) => tracing::debug!("[QUEUE] Protected screenshot queue unavailable: {e}"),
    }
    agent.queue.hydrating.store(false, Ordering::Release);
}

pub async fn flush_queue(agent: &Arc<Agent>) {
    // Suspended company: keep what's queued, upload nothing until it's resumed.
    if !agent.st.lock().workspace_suspended.is_empty() { return; }
    if agent.queue.flushing.swap(true, Ordering::AcqRel) { return; }
    retry_cleanups(agent).await;
    hydrate(agent).await;
    drain(agent);
    agent.queue.flushing.store(false, Ordering::Release);
}

/// Capture watchdog (every 30 s). Recovers a stuck pause and restarts the
/// process when capture has silently stalled; the supervisor relaunches it.
pub fn run_watchdog(agent: &Arc<Agent>) {
    agent.queue.prune_monotonic();
    let (should, interval, since) = {
        let s = agent.st.lock();
        (s.should_capture(), s.capture_interval_sec, s.last_successful_capture.elapsed())
    };
    if !should {
        agent.st.lock().last_successful_capture = Instant::now();
        return;
    }
    if agent.flags.capturing.load(Ordering::Acquire) && since > CAPTURE_STEP_TIMEOUT * 4 {
        tracing::warn!("[WATCHDOG] capture flag stuck; clearing it");
        agent.flags.capturing.store(false, Ordering::Release);
    }
    let stall_limit = Duration::from_secs(300).max(Duration::from_secs(interval * 3));
    if since < stall_limit { return; }
    let hour_ago = crate::state::now_ms() - 3_600_000;
    let mut recent: Vec<i64> = agent.store.get("captureWatchdogRestarts").and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default();
    recent.retain(|t| *t > hour_ago);
    if recent.len() >= 3 {
        tracing::error!("[WATCHDOG] capture stalled but restart limit reached; waiting");
        agent.st.lock().last_successful_capture = Instant::now();
        return;
    }
    recent.push(crate::state::now_ms());
    agent.store.set("captureWatchdogRestarts", json!(recent));
    tracing::error!("[WATCHDOG] screenshot capture stalled for {}s; restarting agent", since.as_secs());
    if agent.supervised { std::process::exit(1); }
    agent.app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trips_queue_records() {
        let shot = PendingShot {
            local_id: "abc-123".into(), image: Some(Arc::new(vec![1, 2, 3])), thumbnail: None, upload: None,
            active_app: "chrome".into(), activity_pct: 80, captured_at: "2026-01-01T10:00:00.000Z".into(),
            session_id: Some("s1".into()), employee_session: true, employee_id: Some("e1".into()), device_registration_id: None,
            attempts: 2, next_retry_at: Some(5), permanent_failure: None,
        };
        let back = PendingShot::deserialize(&shot.serialize()).unwrap();
        assert_eq!(back.local_id, "abc-123");
        assert_eq!(back.image.as_deref().map(|v| v.as_slice()), Some(&[1u8, 2, 3][..]));
        assert_eq!(back.attempts, 2);
        assert!(back.employee_session);
    }

    #[test]
    fn rejects_bad_provenance() {
        let mut v = json!({ "version": 1, "localId": "x1", "captureContext": "employee_session", "capturedAt": "2026-01-01T10:00:00Z", "sessionId": "s", "employeeId": "e", "deviceRegistrationId": "d" });
        assert!(PendingShot::deserialize(&v).is_none());
        v["deviceRegistrationId"] = Value::Null;
        assert!(PendingShot::deserialize(&v).is_some());
    }

    #[test]
    fn retry_backoff_caps_at_one_hour() {
        assert_eq!(retry_delay_ms(1), 30_000);
        assert_eq!(retry_delay_ms(2), 60_000);
        assert_eq!(retry_delay_ms(20), 3_600_000);
    }
}
