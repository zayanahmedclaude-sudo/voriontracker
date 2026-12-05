//! Client for the VorionSupervisor Windows service named pipe. Same protocol as
//! the Electron agent: one newline-delimited JSON request per connection.

use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::Mutex;

pub const PIPE_NAME: &str = r"\\.\pipe\vorion-tracker-service";

#[derive(Debug, Clone)]
pub struct ServiceResponse {
    pub ok: bool,
    pub result: Value,
    pub error: Option<String>,
}

/// The supervisor accepts one connection at a time; serialize here instead of
/// racing queue writes against heartbeats.
static PIPE_LOCK: Mutex<()> = Mutex::const_new(());

pub async fn send(payload: Value, timeout: Duration) -> Result<ServiceResponse> {
    tokio::time::timeout(timeout, async {
        let _guard = PIPE_LOCK.lock().await;
        exchange(payload).await
    })
    .await
    .map_err(|_| anyhow!("Service IPC request timed out"))?
}

#[cfg(windows)]
async fn exchange(payload: Value) -> Result<ServiceResponse> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::windows::named_pipe::ClientOptions;
    const ERROR_PIPE_BUSY: i32 = 231;

    let client = loop {
        match ClientOptions::new().open(PIPE_NAME) {
            Ok(c) => break c,
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => tokio::time::sleep(Duration::from_millis(40)).await,
            Err(e) => return Err(e.into()),
        }
    };
    let id = format!("{}-{}", chrono::Utc::now().timestamp_millis(), &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let mut line = serde_json::to_string(&json!({ "id": id, "payload": payload }))?;
    line.push('\n');
    let (read, mut write) = tokio::io::split(client);
    write.write_all(line.as_bytes()).await?;
    write.flush().await?;
    let mut reader = BufReader::new(read);
    loop {
        let mut response = String::new();
        if reader.read_line(&mut response).await? == 0 {
            return Err(anyhow!("Service IPC connection ended before a response was received"));
        }
        let trimmed = response.trim();
        if trimmed.is_empty() { continue; }
        let v: Value = serde_json::from_str(trimmed)?;
        if v.get("id").and_then(Value::as_str) != Some(id.as_str()) { continue; }
        return Ok(ServiceResponse {
            ok: v.get("ok").and_then(Value::as_bool).unwrap_or(false),
            result: v.get("result").cloned().unwrap_or(Value::Null),
            error: v.get("error").and_then(Value::as_str).map(str::to_string),
        });
    }
}

#[cfg(not(windows))]
async fn exchange(_payload: Value) -> Result<ServiceResponse> {
    Err(anyhow!("The supervisor service is only available on Windows"))
}

fn pid() -> u32 { std::process::id() }

pub async fn heartbeat(session_id: Option<&str>) -> Result<ServiceResponse> {
    let mut p = json!({ "command": "agent-heartbeat", "pid": pid() });
    if let Some(s) = session_id { p["sessionId"] = json!(s); }
    send(p, Duration::from_millis(4000)).await
}

pub async fn get_device_token() -> Result<ServiceResponse> {
    send(json!({ "command": "get-device-token", "pid": pid() }), Duration::from_secs(5)).await
}

pub async fn queue_upsert(record: Value) -> Result<()> {
    let r = send(json!({ "command": "queue-upsert", "pid": pid(), "record": record }), Duration::from_secs(15)).await?;
    if r.ok { Ok(()) } else { Err(anyhow!(r.error.unwrap_or_else(|| "Protected screenshot queue write failed".into()))) }
}

pub async fn queue_list(limit: u32) -> Result<Vec<Value>> {
    let r = send(json!({ "command": "queue-list", "pid": pid(), "limit": limit }), Duration::from_secs(15)).await?;
    if !r.ok { return Err(anyhow!(r.error.unwrap_or_else(|| "Protected screenshot queue read failed".into()))); }
    Ok(r.result.get("records").and_then(Value::as_array).cloned().unwrap_or_default())
}

pub async fn queue_delete(local_id: &str) -> Result<()> {
    let r = send(json!({ "command": "queue-delete", "pid": pid(), "localId": local_id }), Duration::from_secs(5)).await?;
    if r.ok { Ok(()) } else { Err(anyhow!(r.error.unwrap_or_else(|| "Protected screenshot queue delete failed".into()))) }
}

pub async fn begin_update() -> Result<()> {
    let r = send(json!({ "command": "begin-update", "pid": pid() }), Duration::from_secs(5)).await?;
    if r.ok { Ok(()) } else { Err(anyhow!(r.error.unwrap_or_else(|| "Supervisor rejected update preparation".into()))) }
}

/// Outcome of asking the supervisor to install an update as SYSTEM.
pub enum InstallUpdate {
    /// The verified installer is running; the service stops this process soon.
    Started,
    /// This supervisor predates the command (built before 2.0.0).
    Unsupported,
}

/// Hands the downloaded installer to the LocalSystem service, which checks
/// its signature and version and runs it silently: no administrator prompt.
pub async fn install_update(installer: &std::path::Path) -> Result<InstallUpdate> {
    let path = installer.to_string_lossy().to_string();
    let r = send(json!({ "command": "install-update", "pid": pid(), "path": path }), Duration::from_secs(60)).await?;
    if r.ok { return Ok(InstallUpdate::Started); }
    let error = r.error.unwrap_or_default();
    if error.contains("Unsupported supervisor command") { return Ok(InstallUpdate::Unsupported); }
    Err(anyhow!(if error.is_empty() { "The supervisor could not install the update".to_string() } else { error }))
}

// Note: the administrator-stop credential check lives entirely in the
// supervisor process (VorionSupervisor.exe --stop shows a native Windows
// prompt and the LocalSystem service verifies it); the agent never handles
// those credentials.
