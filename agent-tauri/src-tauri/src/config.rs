//! Compile-time and runtime configuration. Mirrors the Electron agent's
//! SERVER_URL resolution rules exactly.

use url::Url;

pub const DISCLOSURE_NOTICE_VERSION: &str = "2026-07-26";
pub const DISCLOSURE_NOTICE_TEXT: &str = "This company-owned device is monitored for company data protection purposes. Activity such as app usage, screenshots, file and transfer metadata, and device security events may be recorded and reviewed by authorized company personnel.";

pub const UPDATE_RELEASE_OWNER: &str = "VorionDevTeam";
pub const UPDATE_RELEASE_REPO: &str = "tracker-download";
pub const PRODUCTION_SERVER: &str = "https://api.vorionsystems.com/";
pub const SUPERVISOR_SERVICE_NAME: &str = "VorionTrackerSupervisor";
/// Fixed local port for the website-block PAC server. The registry's
/// AutoConfigURL outlives the process, so after a restart, crash or reboot
/// the new process serves the PAC on the same URL. A random port is used
/// only when this one is taken (logged).
pub const PAC_PORT: u16 = 47821;

/// Values embedded at build time (`VORION_EMBED_*` env vars, written by
/// scripts/build-release.mjs from the repository .env files).
pub struct Embedded;
impl Embedded {
    pub fn worktrack_server() -> &'static str { option_env!("VORION_EMBED_WORKTRACK_SERVER").unwrap_or("") }
    pub fn socket_server() -> &'static str { option_env!("VORION_EMBED_SOCKET_SERVER_URL").unwrap_or("https://socket.vorionsystems.com") }
    pub fn local_test_server() -> &'static str { option_env!("VORION_EMBED_LOCAL_TEST_SERVER_URL").unwrap_or("http://localhost:3000") }
    pub fn local_test() -> &'static str { option_env!("VORION_EMBED_VORION_LOCAL_TEST").unwrap_or("") }
    pub fn allowed_upload_domains() -> &'static str { option_env!("VORION_EMBED_ALLOWED_UPLOAD_DOMAINS").unwrap_or("") }
}

pub fn is_dev() -> bool { cfg!(debug_assertions) }

/// Development builds may read overrides from the process environment;
/// packaged builds only use embedded values so a local file cannot redirect
/// credentials.
fn env_or_embedded(key: &str, embedded: &str) -> String {
    if is_dev() {
        if let Ok(v) = std::env::var(key) { if !v.trim().is_empty() { return v; } }
    }
    embedded.to_string()
}

pub fn normalize_server_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() { return String::new(); }
    let with_protocol = if trimmed.contains("://") { trimmed.to_string() } else { format!("https://{trimmed}") };
    match Url::parse(&with_protocol) {
        Ok(mut u) => {
            let path = u.path().trim_end_matches('/').to_string();
            u.set_path(&format!("{path}/"));
            u.set_query(None);
            u.set_fragment(None);
            u.to_string()
        }
        Err(_) => String::new(),
    }
}

pub fn is_local_server_url(raw: &str) -> bool {
    let n = normalize_server_url(raw);
    Url::parse(&n).ok().and_then(|u| u.host_str().map(|h| matches!(h, "127.0.0.1" | "localhost" | "::1" | "[::1]"))).unwrap_or(false)
}

pub fn resolve_server_url() -> String {
    let dev = is_dev();
    let fallback = if dev { "http://127.0.0.1:3000/" } else { PRODUCTION_SERVER };
    let local_test = env_or_embedded("VORION_LOCAL_TEST", Embedded::local_test()).eq_ignore_ascii_case("true");
    if local_test {
        let local = normalize_server_url(&env_or_embedded("LOCAL_TEST_SERVER_URL", Embedded::local_test_server()));
        if local.is_empty() || !is_local_server_url(&local) {
            tracing::warn!("[AGENT] VORION_LOCAL_TEST requires a localhost LOCAL_TEST_SERVER_URL");
            return fallback.into();
        }
        return local;
    }
    let configured = normalize_server_url(&env_or_embedded("WORKTRACK_SERVER", Embedded::worktrack_server()));
    if configured.is_empty() { return fallback.into(); }
    if !dev && is_local_server_url(&configured) { return PRODUCTION_SERVER.into(); }
    if !dev && !configured.starts_with("https://") {
        tracing::warn!("[AGENT] refusing non-HTTPS server URL in packaged build");
        return PRODUCTION_SERVER.into();
    }
    configured
}

pub fn socket_server_url() -> String { env_or_embedded("SOCKET_SERVER_URL", Embedded::socket_server()) }

pub fn allowed_upload_domains() -> Vec<String> {
    env_or_embedded("ALLOWED_UPLOAD_DOMAINS", Embedded::allowed_upload_domains())
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

pub fn app_version() -> &'static str { env!("CARGO_PKG_VERSION") }

pub fn os_platform() -> &'static str {
    // Same values Node's process.platform reported, so the dashboard is unchanged.
    if cfg!(windows) { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" }
}

/// This computer's IANA time zone (e.g. "Europe/Berlin"), sent with every
/// heartbeat. On Windows jiff maps the system zone to IANA via CLDR data.
/// None when it cannot be detected; the heartbeat then omits the field.
pub fn system_time_zone() -> Option<String> {
    let tz = jiff::tz::TimeZone::try_system().ok()?;
    tz.iana_name().map(str::to_string).filter(|n| !n.is_empty() && n.len() <= 64)
}

pub fn install_scope() -> &'static str {
    if cfg!(target_os = "macos") { "launch-agent" } else if cfg!(windows) { "user-install" } else { "desktop-app" }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn normalizes_urls() {
        assert_eq!(normalize_server_url("api.vorionsystems.com"), "https://api.vorionsystems.com/");
        assert_eq!(normalize_server_url("https://x.com/base/"), "https://x.com/base/");
        assert!(is_local_server_url("http://localhost:3000"));
        assert!(!is_local_server_url("https://api.vorionsystems.com"));
    }
}
