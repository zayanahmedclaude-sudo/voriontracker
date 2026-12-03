//! Durable outbox for timeline events — same file format as the Electron
//! agent (`<ms>_<employee>_<key>.json`), so queued events survive the upgrade.

use crate::agent::ApiError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;

const BATCH_SIZE: usize = 200;
const SEND_CONCURRENCY: usize = 4;
/// The server will never accept these; retrying them blocked the queue forever.
const PERMANENT: [u16; 4] = [400, 403, 409, 422];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub key: String,
    pub employee: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub app: String,
    pub duration_minutes: f64,
    pub activity_pct: f64,
    pub at: String,
}

pub struct TimelineQueue {
    dir: PathBuf,
    flushing: Mutex<()>,
}

fn file_name(e: &Event) -> String {
    let ms = chrono::DateTime::parse_from_rfc3339(&e.at).map(|d| d.timestamp_millis()).unwrap_or_else(|_| chrono::Utc::now().timestamp_millis());
    let employee = if e.employee.is_empty() { "none" } else { &e.employee };
    format!("{ms:013}_{employee}_{}.json", e.key)
}

fn parse_name(name: &str) -> Option<(&str, &str)> {
    let stem = name.strip_suffix(".json")?;
    let (ms, rest) = stem.split_once('_')?;
    if ms.len() != 13 || !ms.bytes().all(|b| b.is_ascii_digit()) { return None; }
    let (employee, key) = rest.rsplit_once('_')?;
    let ok = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    (ok(employee) && ok(key)).then_some((employee, key))
}

impl TimelineQueue {
    pub fn new(dir: PathBuf) -> Self { Self { dir, flushing: Mutex::new(()) } }

    /// Events waiting on disk to be sent (rejected and temp files excluded).
    pub fn pending_count(&self) -> usize {
        std::fs::read_dir(&self.dir)
            .map(|rd| rd.flatten().filter(|e| e.file_name().to_str().and_then(parse_name).is_some()).count())
            .unwrap_or(0)
    }

    pub async fn enqueue(&self, employee: &str, kind: &str, app: &str, duration_minutes: f64, activity_pct: u8, at: &str) -> std::io::Result<()> {
        let e = Event {
            key: uuid::Uuid::new_v4().to_string(),
            employee: employee.to_string(),
            kind: kind.to_string(),
            app: app.to_string(),
            duration_minutes,
            activity_pct: activity_pct as f64,
            at: at.to_string(),
        };
        tokio::fs::create_dir_all(&self.dir).await?;
        let file = self.dir.join(file_name(&e));
        let tmp = file.with_extension("json.tmp");
        tokio::fs::write(&tmp, serde_json::to_vec(&e)?).await?;
        tokio::fs::rename(&tmp, &file).await
    }

    /// Sends up to one batch for `employee`. Concurrent callers share the
    /// running flush. Returns the number of events handled (sent or set aside).
    pub async fn flush<F, Fut>(&self, employee: &str, send: F) -> Result<usize, ApiError>
    where
        F: Fn(Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<(), ApiError>> + Send,
    {
        let Ok(_guard) = self.flushing.try_lock() else { return Ok(0) };
        let _ = tokio::fs::create_dir_all(&self.dir).await;
        let mut names: Vec<String> = match std::fs::read_dir(&self.dir) {
            Ok(rd) => rd.flatten().filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| parse_name(n).map(|(emp, _)| emp == employee).unwrap_or(false)).collect(),
            Err(_) => return Ok(0),
        };
        names.sort();
        names.truncate(BATCH_SIZE);

        let names = Arc::new(names);
        let next = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let handled = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let stop: Arc<parking_lot::Mutex<Option<ApiError>>> = Arc::new(parking_lot::Mutex::new(None));
        let send = Arc::new(send);
        let mut workers = Vec::new();
        for _ in 0..SEND_CONCURRENCY {
            let (names, next, handled, stop, send, dir) = (names.clone(), next.clone(), handled.clone(), stop.clone(), send.clone(), self.dir.clone());
            workers.push(async move {
                loop {
                    if stop.lock().is_some() { return; }
                    let i = next.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let Some(name) = names.get(i) else { return };
                    let file = dir.join(name);
                    let rejected = dir.join(format!("{name}.rejected"));
                    let event: Value = match tokio::fs::read(&file).await.ok().and_then(|b| serde_json::from_slice(&b).ok()) {
                        Some(v) => v,
                        None => { let _ = tokio::fs::rename(&file, &rejected).await; continue; }
                    };
                    match send(event).await {
                        Ok(()) => { let _ = tokio::fs::remove_file(&file).await; handled.fetch_add(1, std::sync::atomic::Ordering::SeqCst); }
                        Err(e) if PERMANENT.contains(&e.status) => {
                            let _ = tokio::fs::rename(&file, &rejected).await;
                            handled.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        }
                        Err(e) => { *stop.lock() = Some(e); return; }
                    }
                }
            });
        }
        futures_util::future::join_all(workers).await;
        if let Some(e) = stop.lock().take() { return Err(e); }
        Ok(handled.load(std::sync::atomic::Ordering::SeqCst))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_names() {
        assert_eq!(parse_name("0001700000000000_abc-1_key-2.json"), None);
        assert_eq!(parse_name("1700000000000_abc-1_key-2.json"), Some(("abc-1", "key-2")));
        assert_eq!(parse_name("1700000000000_abc.json"), None);
    }
}
