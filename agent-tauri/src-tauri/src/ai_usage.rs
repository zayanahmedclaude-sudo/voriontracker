//! AI-tool time (Phase 6). While the user is tracked (work session active,
//! status active: not idle, locked or on a break) the foreground window is
//! matched locally against the workspace's AI tool list from the policy
//! bundle. Only seconds per tool id per minute leave the computer; window
//! titles, URLs and text never do.

use crate::agent::{Agent, Once};
use crate::state::Status;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, Instant};

const ENDPOINT: &str = "/api/agent/ai-usage";
const MINUTE_MS: i64 = 60_000;
/// Unsent minutes older than this are dropped (memory only, no disk queue).
const KEEP_MINUTES: i64 = 120;
const MAX_SAMPLES_PER_REQUEST: usize = 200;
/// A late scheduler tick never credits more than this to one sample.
const MAX_SAMPLE_GAP_MS: u64 = 3_000;
const FOREGROUND_TIMEOUT: Duration = Duration::from_secs(3);
/// Title separators used by browsers and most apps ("New chat - ChatGPT - Google Chrome").
const TITLE_SEPARATORS: [&str; 5] = [" - ", " | ", " — ", " – ", " · "];

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AiTool {
    pub id: String,
    /// Lower-case title parts that identify the tool (exact part match).
    pub titles: Vec<String>,
    /// Lower-case process names without ".exe".
    pub apps: Vec<String>,
}

#[derive(Default)]
struct Inner {
    tools: Vec<AiTool>,
    /// (minute start, epoch ms; tool id) -> tracked milliseconds.
    buckets: BTreeMap<(i64, String), u64>,
    last_sample: Option<Instant>,
    /// The server answered 404 (older server): stop until the next policy refresh.
    endpoint_missing: bool,
}

#[derive(Default)]
pub struct AiUsage {
    inner: Mutex<Inner>,
    sampling: AtomicBool,
    flushing: AtomicBool,
}

impl AiUsage {
    pub fn has_tools(&self) -> bool {
        let g = self.inner.lock();
        !g.tools.is_empty() && !g.endpoint_missing
    }
}

// ── Pure helpers ───────────────────────────────────────────────────────────
pub fn normalize_process(name: &str) -> String {
    let n = name.trim().to_lowercase();
    n.strip_suffix(".exe").unwrap_or(&n).trim().to_string()
}

/// Splits a window title on the usual separators into trimmed, lower-case parts.
pub fn title_parts(title: &str) -> Vec<String> {
    let mut parts = vec![title.to_string()];
    for sep in TITLE_SEPARATORS {
        parts = parts.iter().flat_map(|p| p.split(sep).map(str::to_string).collect::<Vec<_>>()).collect();
    }
    parts.into_iter().map(|p| p.trim().to_lowercase()).filter(|p| !p.is_empty()).collect()
}

/// The id of the first tool whose app equals the process name or whose title
/// entry equals one whole title part. No substring matching.
pub fn match_tool<'a>(tools: &'a [AiTool], process_name: &str, title: &str) -> Option<&'a str> {
    let app = normalize_process(process_name);
    let parts = title_parts(title);
    tools.iter().find(|t| {
        (!app.is_empty() && t.apps.iter().any(|a| *a == app)) || parts.iter().any(|p| t.titles.iter().any(|x| x == p))
    }).map(|t| t.id.as_str())
}

/// `aiTools` from the policy bundle; missing or invalid means none.
pub fn parse_tools(v: Option<&Value>) -> Vec<AiTool> {
    let Some(items) = v.and_then(Value::as_array) else { return Vec::new() };
    let list = |item: &Value, key: &str, f: fn(&str) -> String| -> Vec<String> {
        let mut out: Vec<String> = item.get(key).and_then(Value::as_array).map(|a| {
            a.iter().filter_map(Value::as_str).map(f).filter(|s| !s.is_empty() && s.len() <= 200).collect()
        }).unwrap_or_default();
        out.sort();
        out.dedup();
        out
    };
    items.iter().filter_map(|item| {
        let id = item.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty() && s.len() <= 64)?;
        let titles = list(item, "titles", |s| s.trim().to_lowercase());
        let apps = list(item, "apps", normalize_process);
        (!titles.is_empty() || !apps.is_empty()).then(|| AiTool { id: id.to_string(), titles, apps })
    }).collect()
}

pub fn minute_start(ms: i64) -> i64 { ms - ms.rem_euclid(MINUTE_MS) }

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)).unwrap_or_default()
}

/// Server statuses worth retrying next minute (network, auth refresh, overload).
pub fn retryable(status: u16) -> bool {
    matches!(status, 0 | 401 | 408 | 429) || (500..600).contains(&status)
}

impl Inner {
    fn add(&mut self, minute: i64, tool: &str, ms: u64) {
        *self.buckets.entry((minute, tool.to_string())).or_default() += ms;
    }

    fn prune(&mut self, now_ms: i64) {
        let oldest = minute_start(now_ms) - KEEP_MINUTES * MINUTE_MS;
        self.buckets.retain(|(m, _), _| *m >= oldest);
    }

    /// Removes up to MAX_SAMPLES_PER_REQUEST finished minutes (all minutes
    /// when `include_current`). Buckets under half a second are dropped.
    fn take_due(&mut self, now_ms: i64, include_current: bool) -> Vec<(i64, String, u64)> {
        let current = minute_start(now_ms);
        let keys: Vec<(i64, String)> = self.buckets.keys().filter(|(m, _)| include_current || *m < current).take(MAX_SAMPLES_PER_REQUEST).cloned().collect();
        keys.into_iter().filter_map(|k| {
            let ms = self.buckets.remove(&k)?;
            Some((k.0, k.1, ms))
        }).collect()
    }
}

fn sample_body(batch: &[(i64, String, u64)]) -> Value {
    let samples: Vec<Value> = batch.iter().filter_map(|(minute, tool, ms)| {
        let secs = ((*ms + 500) / 1000).min(900);
        (secs >= 1).then(|| json!({ "toolId": tool, "seconds": secs, "at": iso(*minute) }))
    }).collect();
    json!({ "samples": samples })
}

// ── Agent integration ──────────────────────────────────────────────────────
/// Stores `aiTools` from the policy bundle. A refresh re-enables sending
/// after a 404.
pub fn apply_policy(agent: &Arc<Agent>, v: Option<&Value>) {
    let tools = parse_tools(v);
    let mut g = agent.ai_usage.inner.lock();
    if g.tools != tools { tracing::info!("[AI_USAGE] {} AI tool definitions loaded", tools.len()); }
    g.tools = tools;
    g.endpoint_missing = false;
}

/// Called every scheduler tick (1 s). Reads the foreground window only while
/// a work session is active and AI tools or integrity statistics need it.
pub async fn sample_foreground(agent: &Arc<Agent>) {
    let Some(_g) = Once::try_start(&agent.ai_usage.sampling) else { return };
    let (session, tracking) = {
        let s = agent.st.lock();
        let session = s.work_session_active && !s.token.is_empty() && !s.system_locked && s.status != Status::Break;
        (session, session && s.status == Status::Active)
    };
    let want_ai = agent.ai_usage.has_tools();
    let want_integrity = agent.integrity.enabled();
    let win = if session && (want_ai || want_integrity) {
        let lookup = tokio::task::spawn_blocking(crate::platform::foreground_window);
        tokio::time::timeout(FOREGROUND_TIMEOUT, lookup).await.ok().and_then(|r| r.ok()).flatten()
    } else { None };
    if let (true, Some(w)) = (want_integrity, &win) { agent.integrity.note_foreground(&normalize_process(&w.process_name)); }

    let now = Instant::now();
    let mut g = agent.ai_usage.inner.lock();
    let elapsed = g.last_sample.replace(now).map(|t| now.duration_since(t).as_millis() as u64).unwrap_or(1_000).min(MAX_SAMPLE_GAP_MS);
    if !tracking || !want_ai || g.endpoint_missing { return; }
    let Some(w) = win else { return };
    let Some(id) = match_tool(&g.tools, &w.process_name, &w.title).map(str::to_string) else { return };
    let now_ms = crate::state::now_ms();
    g.add(minute_start(now_ms), &id, elapsed);
    g.prune(now_ms);
}

/// Sends finished minutes (every 60 s; `include_current` at check-out and
/// shutdown). Network failures keep the samples in memory for the next try.
pub async fn flush(agent: &Arc<Agent>, include_current: bool) {
    if !agent.has_token() { return; }
    let Some(_g) = Once::try_start(&agent.ai_usage.flushing) else { return };
    for _ in 0..5 {
        let batch = {
            let mut g = agent.ai_usage.inner.lock();
            if g.endpoint_missing { return; }
            let now_ms = crate::state::now_ms();
            g.prune(now_ms);
            g.take_due(now_ms, include_current)
        };
        if batch.is_empty() { return; }
        let body = sample_body(&batch);
        if body["samples"].as_array().map(Vec::is_empty).unwrap_or(true) { continue; }
        match agent.post(ENDPOINT, body).await {
            Ok(_) => {}
            Err(e) if e.status == 404 => {
                tracing::info!("[AI_USAGE] server has no AI usage endpoint; paused until the next policy refresh");
                let mut g = agent.ai_usage.inner.lock();
                g.endpoint_missing = true;
                g.buckets.clear();
                return;
            }
            Err(e) if retryable(e.status) => {
                tracing::warn!("[AI_USAGE] delivery deferred: {e}");
                let mut g = agent.ai_usage.inner.lock();
                for (minute, tool, ms) in batch { g.add(minute, &tool, ms); }
                g.prune(crate::state::now_ms());
                return;
            }
            Err(e) => {
                tracing::warn!("[AI_USAGE] samples rejected and dropped: {e}");
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tools() -> Vec<AiTool> {
        parse_tools(Some(&json!([
            { "id": "t-gpt", "titles": ["chatgpt"], "apps": ["chatgpt"] },
            { "id": "t-claude", "titles": ["claude"], "apps": ["Claude.exe"] },
            { "id": "bad" },
            { "titles": ["x"] }
        ])))
    }

    #[test]
    fn splits_titles_on_all_separators() {
        assert_eq!(title_parts("New chat - ChatGPT - Google Chrome"), vec!["new chat", "chatgpt", "google chrome"]);
        assert_eq!(title_parts("A | B — C – D · E"), vec!["a", "b", "c", "d", "e"]);
        assert_eq!(title_parts("  "), Vec::<String>::new());
        assert_eq!(title_parts("no-separator-here"), vec!["no-separator-here"]);
    }

    #[test]
    fn parses_tools_and_skips_invalid() {
        let t = tools();
        assert_eq!(t.len(), 2);
        assert_eq!(t[1].apps, vec!["claude"]);
        assert!(parse_tools(None).is_empty());
        assert!(parse_tools(Some(&json!({ "not": "an array" }))).is_empty());
    }

    #[test]
    fn matches_whole_title_parts_only() {
        let t = tools();
        assert_eq!(match_tool(&t, "chrome", "New chat - ChatGPT - Google Chrome"), Some("t-gpt"));
        assert_eq!(match_tool(&t, "msedge", "Untitled - Claude - Microsoft Edge"), Some("t-claude"));
        assert_eq!(match_tool(&t, "chrome", "Claude Monet paintings - Google Search - Google Chrome"), None);
        assert_eq!(match_tool(&t, "WINWORD", "Notes about ChatGPT usage.docx - Word"), None);
        assert_eq!(match_tool(&t, "notepad", ""), None);
    }

    #[test]
    fn matches_desktop_apps_by_process_name() {
        let t = tools();
        assert_eq!(match_tool(&t, "ChatGPT.exe", "Some window"), Some("t-gpt"));
        assert_eq!(match_tool(&t, "claude", ""), Some("t-claude"));
        assert_eq!(match_tool(&t, "claudette", ""), None);
    }

    #[test]
    fn buckets_flush_finished_minutes_as_seconds() {
        let mut inner = Inner::default();
        let m0 = minute_start(1_700_000_000_000);
        inner.add(m0, "t", 30_400);
        inner.add(m0, "u", 200);
        inner.add(m0 + MINUTE_MS, "t", 5_000);
        let due = inner.take_due(m0 + MINUTE_MS + 10, false);
        assert_eq!(due.len(), 2);
        let body = sample_body(&due);
        let samples = body["samples"].as_array().unwrap();
        assert_eq!(samples.len(), 1, "sub-second buckets are dropped");
        assert_eq!(samples[0]["seconds"], 30);
        assert_eq!(samples[0]["toolId"], "t");
        assert!(samples[0]["at"].as_str().unwrap().ends_with(":00Z"));
        assert_eq!(inner.take_due(m0 + MINUTE_MS + 10, true).len(), 1);
    }

    #[test]
    fn prunes_old_minutes() {
        let mut inner = Inner::default();
        let now = 1_700_000_000_000;
        inner.add(minute_start(now) - (KEEP_MINUTES + 1) * MINUTE_MS, "t", 1_000);
        inner.add(minute_start(now), "t", 1_000);
        inner.prune(now);
        assert_eq!(inner.buckets.len(), 1);
    }
}
