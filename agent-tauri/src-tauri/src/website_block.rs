//! Website blocking through a per-user PAC file served on 127.0.0.1 (Chrome
//! does not trust file:// PAC URLs). Port of agent/src/websiteBlock.ts, with
//! the registry change made through the Win32 API instead of a temporary
//! PowerShell script.
//!
//! The PAC server listens on a fixed port (config::PAC_PORT) because the
//! registry's AutoConfigURL outlives this process. The last applied domain
//! list is kept in the agent store and re-applied at startup (`restore`), so
//! after a restart, crash or reboot the URL answers again before sign-in or
//! check-in. When nothing is to be blocked, a leftover URL of ours is cleared.

use parking_lot::Mutex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const DEAD_PORT: u16 = 9;
/// Agent store key holding the last applied (normalised, sorted) domain list.
pub const STORE_KEY: &str = "blockedWebsiteDomains";

pub struct WebsiteBlocker {
    dir: PathBuf,
    inner: tokio::sync::Mutex<Inner>,
    pac: Arc<Mutex<String>>,
}

#[derive(Default)]
struct Inner {
    last_key: String,
    port: u16,
    server: Option<tokio::task::JoinHandle<()>>,
}

/// Bare lower-case host: strips scheme, user info, `www.`/`*.`, path, query,
/// fragment, port and surrounding dots. "https://web.whatsapp.com/" ->
/// "web.whatsapp.com". Same rules as normalizeBlockedDomain in lib/security.ts.
pub fn normalize_domain(v: &str) -> String {
    let mut d = v.trim().to_lowercase();
    if let Some(i) = d.find("://") { d = d[i + 3..].to_string(); }
    let mut d = d.split(['/', '?', '#']).next().unwrap_or("");
    if let Some(i) = d.rfind('@') { d = &d[i + 1..]; }
    let d = d.split(':').next().unwrap_or("").trim_start_matches('.');
    let d = d.strip_prefix("*.").unwrap_or(d);
    let d = d.strip_prefix("www.").unwrap_or(d);
    d.trim_matches('.').to_string()
}

/// Enabled, normalised, sorted and de-duplicated domains from the policy
/// bundle; empty when website blocking is off.
pub fn domains_from_policy(policy: &Value, websites: &[Value]) -> Vec<String> {
    if !policy.get("blockWebsites").and_then(Value::as_bool).unwrap_or(false) { return Vec::new(); }
    normalized_list(websites.iter()
        .filter(|w| w.get("enabled").and_then(Value::as_bool).unwrap_or(false))
        .filter_map(|w| w.get("domain").and_then(Value::as_str)))
}

fn normalized_list<'a>(items: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut domains: Vec<String> = items.map(normalize_domain).filter(|d| !d.is_empty()).collect();
    domains.sort();
    domains.dedup();
    domains
}

/// True when `url` is a PAC URL this agent wrote (any port).
fn is_own_pac_url(url: &str) -> bool {
    let u = url.trim().to_ascii_lowercase();
    u.starts_with("http://127.0.0.1:") && u.contains("/proxy.pac")
}

fn build_pac(domains: &[String]) -> String {
    let list = serde_json::to_string(domains).unwrap_or_else(|_| "[]".into());
    format!(r#"function FindProxyForURL(url, host) {{
  var blocked = {list};
  host = host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  if (isPlainHostName(host)) return "DIRECT";
  if (dnsDomainIs(host, "localhost")) return "DIRECT";
  if (shExpMatch(host, "127.*")) return "DIRECT";
  if (shExpMatch(host, "10.*")) return "DIRECT";
  if (shExpMatch(host, "192.168.*")) return "DIRECT";
  if (shExpMatch(host, "172.16.*")) return "DIRECT";
  if (shExpMatch(host, "172.17.*")) return "DIRECT";
  if (shExpMatch(host, "172.18.*")) return "DIRECT";
  if (shExpMatch(host, "172.19.*")) return "DIRECT";
  if (shExpMatch(host, "172.2?.*")) return "DIRECT";
  if (shExpMatch(host, "172.30.*")) return "DIRECT";
  if (shExpMatch(host, "172.31.*")) return "DIRECT";
  for (var i = 0; i < blocked.length; i++) {{
    if (host === blocked[i] || dnsDomainIs(host, '.' + blocked[i])) {{
      return "PROXY 127.0.0.1:{DEAD_PORT}";
    }}
  }}
  return "DIRECT";
}}"#)
}

impl WebsiteBlocker {
    pub fn new(dir: PathBuf) -> Self { Self { dir, inner: Default::default(), pac: Arc::new(Mutex::new(String::new())) } }

    /// Applies the policy bundle. Returns the applied domain list (empty when
    /// the block was removed) so the caller can persist it, or None when
    /// nothing changed or applying failed.
    pub async fn sync(&self, policy: &Value, websites: &[Value]) -> Option<Vec<String>> {
        let domains = domains_from_policy(policy, websites);
        self.apply(domains).await
    }

    /// Startup: re-serves the last applied list from the agent store before
    /// sign-in or check-in. With nothing saved, clears an AutoConfigURL left
    /// behind by a crashed or killed process so browsers are not pointed at
    /// a dead port.
    pub async fn restore(&self, saved: Option<&Value>) {
        let domains = normalized_list(saved.and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str));
        if domains.is_empty() {
            clear_own_pac_url("no saved website block");
            return;
        }
        tracing::info!("[SECURITY] Restoring saved website block ({} domains)", domains.len());
        if self.apply(domains).await.is_none() {
            // Could not serve it: never leave browsers on a URL nobody answers.
            clear_own_pac_url("saved website block could not be served");
        }
    }

    async fn apply(&self, domains: Vec<String>) -> Option<Vec<String>> {
        let key = serde_json::to_string(&domains).unwrap_or_default();
        {
            if self.inner.lock().await.last_key == key { return None; }
        }
        if domains.is_empty() { self.remove().await; return Some(domains); }

        let pac = build_pac(&domains);
        let _ = std::fs::create_dir_all(&self.dir);
        let _ = std::fs::write(self.dir.join("worktrack-block.pac"), &pac);
        *self.pac.lock() = pac;

        let mut inner = self.inner.lock().await;
        if inner.server.is_none() {
            match bind_pac_listener().await {
                Ok(listener) => {
                    inner.port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
                    let pac = self.pac.clone();
                    inner.server = Some(tokio::spawn(serve(listener, pac)));
                    tracing::info!("[SECURITY] PAC server listening on http://127.0.0.1:{}/proxy.pac", inner.port);
                }
                Err(e) => {
                    tracing::error!("[SECURITY] Website block was not applied because the PAC server could not start: {e}");
                    return None;
                }
            }
        }
        // The policy revision is in the URL so browsers reload a changed PAC.
        let revision = &hex::encode(Sha256::digest(key.as_bytes()))[..16];
        let url = format!("http://127.0.0.1:{}/proxy.pac?v={revision}", inner.port);
        match crate::platform::set_pac_url(Some(&url)) {
            Ok(()) => {
                inner.last_key = key;
                tracing::info!("[SECURITY] Website block active — domains: {}", domains.join(", "));
                Some(domains)
            }
            Err(e) => { tracing::error!("[SECURITY] Registry error: {e}"); None }
        }
    }

    /// Clears AutoConfigURL and stops the PAC server (graceful quit, update,
    /// policy turned off). The saved list in the store is kept, so the next
    /// start re-applies it.
    pub async fn remove(&self) {
        let mut inner = self.inner.lock().await;
        if inner.last_key.is_empty() || inner.last_key == "[]" {
            if inner.server.is_none() { return; }
        }
        inner.last_key = "[]".into();
        if let Err(e) = crate::platform::set_pac_url(None) { tracing::error!("[SECURITY] Registry error: {e}"); }
        if let Some(h) = inner.server.take() { h.abort(); }
        inner.port = 0;
        tracing::info!("[SECURITY] Website block removed");
    }
}

/// Fixed port first; a random one only when it is taken.
async fn bind_pac_listener() -> std::io::Result<TcpListener> {
    let port = crate::config::PAC_PORT;
    match TcpListener::bind(("127.0.0.1", port)).await {
        Ok(l) => Ok(l),
        Err(e) => {
            tracing::warn!("[SECURITY] PAC port {port} unavailable ({e}); using a random port. The block will not survive a restart until {port} is free.");
            TcpListener::bind("127.0.0.1:0").await
        }
    }
}

fn clear_own_pac_url(why: &str) {
    let Some(current) = crate::platform::get_pac_url() else { return };
    if !is_own_pac_url(&current) { return; }
    match crate::platform::set_pac_url(None) {
        Ok(()) => tracing::info!("[SECURITY] Cleared leftover PAC URL {current} ({why})"),
        Err(e) => tracing::error!("[SECURITY] Registry error clearing leftover PAC URL: {e}"),
    }
}

async fn serve(listener: TcpListener, pac: Arc<Mutex<String>>) {
    loop {
        let Ok((mut stream, _)) = listener.accept().await else { continue };
        let pac = pac.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 2048];
            let n = tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut buf)).await.ok().and_then(|r| r.ok()).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let path = req.split_whitespace().nth(1).unwrap_or("");
            let response = if path == "/proxy.pac" || path.starts_with("/proxy.pac?") {
                let body = pac.lock().clone();
                format!("HTTP/1.1 200 OK\r\nContent-Type: application/x-ns-proxy-autoconfig\r\nCache-Control: no-cache, no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
            } else {
                "HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot found".to_string()
            };
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.shutdown().await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalizes_domains() {
        assert_eq!(normalize_domain("https://www.Facebook.com/feed?x=1"), "facebook.com");
        assert_eq!(normalize_domain("youtube.com:443"), "youtube.com");
        // The value saved in production.
        assert_eq!(normalize_domain("https://web.whatsapp.com/"), "web.whatsapp.com");
        assert_eq!(normalize_domain("  HTTP://Music.YouTube.com.  "), "music.youtube.com");
        assert_eq!(normalize_domain("http://user:pw@x.com:8080/a"), "x.com");
        assert_eq!(normalize_domain("*.reddit.com"), "reddit.com");
        assert_eq!(normalize_domain("reddit.com#top"), "reddit.com");
        assert_eq!(normalize_domain("www."), "");
        assert_eq!(normalize_domain("https:///"), "");
        assert_eq!(normalize_domain("   "), "");
        // Only one leading www. is a prefix; "wwwx.com" is a real host.
        assert_eq!(normalize_domain("wwwx.com"), "wwwx.com");
    }

    #[test]
    fn domains_from_policy_filters_and_dedups() {
        let on = json!({ "blockWebsites": true });
        let sites = vec![
            json!({ "domain": "https://web.whatsapp.com/", "enabled": true }),
            json!({ "domain": "web.whatsapp.com", "enabled": true }),
            json!({ "domain": "YouTube.com", "enabled": true }),
            json!({ "domain": "off.com", "enabled": false }),
            json!({ "domain": "https://", "enabled": true }),
        ];
        assert_eq!(domains_from_policy(&on, &sites), vec!["web.whatsapp.com".to_string(), "youtube.com".to_string()]);
        assert!(domains_from_policy(&json!({ "blockWebsites": false }), &sites).is_empty());
        assert!(domains_from_policy(&json!({}), &sites).is_empty());
    }

    #[test]
    fn builds_pac() {
        let pac = build_pac(&["a.com".into(), "web.whatsapp.com".into()]);
        assert!(pac.contains("var blocked = [\"a.com\",\"web.whatsapp.com\"];"));
        assert!(pac.contains("function FindProxyForURL(url, host)"));
        assert!(pac.contains(&format!("PROXY 127.0.0.1:{DEAD_PORT}")));
        // Suffix match only, so "a.com.evil.net" does not hit "a.com".
        assert!(pac.contains("dnsDomainIs(host, '.' + blocked[i])"));
        assert!(!pac.contains("indexOf"));
        // Braces balanced (format! escaping).
        assert_eq!(pac.matches('{').count(), pac.matches('}').count());
        // A domain cannot break out of the JS string literal.
        assert!(build_pac(&["x\"y.com".into()]).contains(r#"["x\"y.com"]"#));
        assert!(build_pac(&[]).contains("var blocked = [];"));
    }

    #[test]
    fn recognises_own_pac_url() {
        assert!(is_own_pac_url("http://127.0.0.1:47821/proxy.pac?v=abc"));
        assert!(is_own_pac_url("http://127.0.0.1:55123/proxy.pac"));
        assert!(!is_own_pac_url("http://wpad.corp.example/proxy.pac"));
        assert!(!is_own_pac_url("http://127.0.0.1:8080/other.pac"));
    }

    #[tokio::test]
    async fn pac_server_answers() {
        let pac = Arc::new(Mutex::new(build_pac(&["a.com".into()])));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let h = tokio::spawn(serve(listener, pac));
        let fetch = |path: &'static str| async move {
            let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            s.write_all(format!("GET {path} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).await.unwrap();
            out
        };
        let ok = fetch("/proxy.pac?v=1").await;
        assert!(ok.starts_with("HTTP/1.1 200"));
        assert!(ok.contains("application/x-ns-proxy-autoconfig"));
        assert!(ok.contains("\"a.com\""));
        assert!(fetch("/nope").await.starts_with("HTTP/1.1 404"));
        h.abort();
    }
}
