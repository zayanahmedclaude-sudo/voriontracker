//! Website blocking through a per-user PAC file served on 127.0.0.1 (Chrome
//! does not trust file:// PAC URLs). Port of agent/src/websiteBlock.ts, with
//! the registry change made through the Win32 API instead of a temporary
//! PowerShell script.

use parking_lot::Mutex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const DEAD_PORT: u16 = 9;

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

fn normalize_domain(v: &str) -> String {
    let mut d = v.trim().to_lowercase();
    if let Some(i) = d.find("://") { d = d[i + 3..].to_string(); }
    let d = d.trim_start_matches("www.");
    let d = d.split(['/', '?', '#', ':']).next().unwrap_or("");
    d.trim_matches('.').to_string()
}

fn build_pac(domains: &[String]) -> String {
    let list = serde_json::to_string(domains).unwrap_or_else(|_| "[]".into());
    format!(r#"function FindProxyForURL(url, host) {{
  var blocked = {list};
  host = host.toLowerCase().replace(/^www\./, '');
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
    if (host === blocked[i] || host.indexOf('.' + blocked[i]) !== -1) {{
      return "PROXY 127.0.0.1:{DEAD_PORT}";
    }}
  }}
  return "DIRECT";
}}"#)
}

impl WebsiteBlocker {
    pub fn new(dir: PathBuf) -> Self { Self { dir, inner: Default::default(), pac: Arc::new(Mutex::new(String::new())) } }

    pub async fn sync(&self, policy: &Value, websites: &[Value]) {
        if !policy.get("blockWebsites").and_then(Value::as_bool).unwrap_or(false) {
            self.remove().await;
            return;
        }
        let mut domains: Vec<String> = websites.iter()
            .filter(|w| w.get("enabled").and_then(Value::as_bool).unwrap_or(false))
            .filter_map(|w| w.get("domain").and_then(Value::as_str))
            .map(normalize_domain).filter(|d| !d.is_empty()).collect();
        domains.sort();
        domains.dedup();
        let key = serde_json::to_string(&domains).unwrap_or_default();
        {
            if self.inner.lock().await.last_key == key { return; }
        }
        if domains.is_empty() { self.remove().await; return; }

        let pac = build_pac(&domains);
        let _ = std::fs::create_dir_all(&self.dir);
        let _ = std::fs::write(self.dir.join("worktrack-block.pac"), &pac);
        *self.pac.lock() = pac;

        let mut inner = self.inner.lock().await;
        if inner.server.is_none() {
            match TcpListener::bind("127.0.0.1:0").await {
                Ok(listener) => {
                    inner.port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
                    let pac = self.pac.clone();
                    inner.server = Some(tokio::spawn(serve(listener, pac)));
                    tracing::info!("[SECURITY] PAC server listening on http://127.0.0.1:{}/proxy.pac", inner.port);
                }
                Err(e) => {
                    tracing::error!("[SECURITY] Website block was not applied because the PAC server could not start: {e}");
                    return;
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
            }
            Err(e) => tracing::error!("[SECURITY] Registry error: {e}"),
        }
    }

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
    #[test]
    fn normalizes_domains() {
        assert_eq!(normalize_domain("https://www.Facebook.com/feed?x=1"), "facebook.com");
        assert_eq!(normalize_domain("youtube.com:443"), "youtube.com");
        assert!(build_pac(&["a.com".into()]).contains("[\"a.com\"]"));
    }
}
