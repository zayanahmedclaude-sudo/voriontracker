//! Small persistent key/value store (worktrack-store.json), compatible with the
//! Electron agent's file so the device id, alerts and identity survive the
//! migration. The auth token is protected with Windows DPAPI (current user).

use parking_lot::Mutex;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

pub struct Store {
    path: PathBuf,
    data: Mutex<Map<String, Value>>,
}

pub fn data_dir() -> PathBuf {
    // Same folder Electron used for userData ("%APPDATA%\Vorion Tracker").
    let base = dirs::data_dir().unwrap_or_else(std::env::temp_dir);
    base.join("Vorion Tracker")
}

impl Store {
    pub fn open(dir: &Path) -> Self {
        let _ = std::fs::create_dir_all(dir);
        let path = dir.join("worktrack-store.json");
        if !path.exists() {
            migrate_legacy_store(dir, &path);
        }
        let data = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        Self { path, data: Mutex::new(data) }
    }

    pub fn get(&self, key: &str) -> Option<Value> { self.data.lock().get(key).cloned() }
    pub fn get_str(&self, key: &str) -> String { self.get(key).and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default() }
    pub fn get_bool(&self, key: &str) -> bool { self.get(key).and_then(|v| v.as_bool()).unwrap_or(false) }

    pub fn set(&self, key: &str, value: Value) {
        let mut data = self.data.lock();
        data.insert(key.to_string(), value);
        self.flush(&data);
    }

    pub fn remove(&self, key: &str) {
        let mut data = self.data.lock();
        if data.remove(key).is_some() { self.flush(&data); }
    }

    fn flush(&self, data: &Map<String, Value>) {
        let Ok(text) = serde_json::to_string_pretty(data) else { return };
        let tmp = self.path.with_extension("json.tmp");
        if std::fs::write(&tmp, text).is_ok() {
            let _ = std::fs::rename(&tmp, &self.path);
        }
    }

    // ── Auth token (DPAPI protected) ────────────────────────────────────
    pub fn store_auth_token(&self, token: &str) {
        if token.is_empty() {
            self.remove("token");
            self.remove("tokenEncrypted");
            self.remove("tokenProtected");
            return;
        }
        match crate::platform::protect(token.as_bytes()) {
            Some(blob) => {
                use base64::Engine;
                self.set("tokenProtected", Value::String(base64::engine::general_purpose::STANDARD.encode(blob)));
                self.remove("token");
                self.remove("tokenEncrypted");
            }
            None => {
                tracing::warn!("[AUTH] OS credential protection unavailable; using a user-only token file");
                self.set("token", Value::String(token.to_string()));
                self.remove("tokenProtected");
            }
        }
    }

    pub fn load_auth_token(&self) -> String {
        use base64::Engine;
        let protected = self.get_str("tokenProtected");
        if !protected.is_empty() {
            if let Some(clear) = base64::engine::general_purpose::STANDARD
                .decode(protected)
                .ok()
                .and_then(|b| crate::platform::unprotect(&b))
                .and_then(|b| String::from_utf8(b).ok())
            {
                return clear;
            }
            tracing::warn!("[AUTH] protected token could not be decrypted; clearing it");
            self.remove("tokenProtected");
        }
        // Electron's safeStorage blob ("tokenEncrypted") is bound to Chromium's
        // key and cannot be read here; the employee signs in once after upgrade.
        self.remove("tokenEncrypted");
        let legacy = self.get_str("token");
        if legacy.is_empty() { return String::new(); }
        self.store_auth_token(&legacy);
        legacy
    }
}

/// Electron may have used "%APPDATA%\vorion-tracker" as userData. Carry the
/// device id and pending timeline events across on first start.
fn migrate_legacy_store(dir: &Path, target: &Path) {
    let Some(base) = dirs::data_dir() else { return };
    let legacy_dir = base.join("vorion-tracker");
    let legacy = legacy_dir.join("worktrack-store.json");
    if legacy.exists() && legacy_dir != dir {
        if std::fs::copy(&legacy, target).is_ok() {
            tracing::info!("[STORE] migrated legacy agent store from {}", legacy.display());
        }
        let old_events = legacy_dir.join("timeline-events");
        let new_events = dir.join("timeline-events");
        if old_events.is_dir() {
            let _ = std::fs::create_dir_all(&new_events);
            if let Ok(entries) = std::fs::read_dir(&old_events) {
                for e in entries.flatten() {
                    let _ = std::fs::rename(e.path(), new_events.join(e.file_name()));
                }
            }
        }
    }
}
