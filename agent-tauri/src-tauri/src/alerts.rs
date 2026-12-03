//! Admin messages ("alerts"): sync, local cache, read state, notifications.

use crate::agent::{Agent, Once};
use serde_json::{json, Value};
use std::sync::Arc;

pub fn normalize(raw: &Value) -> Value {
    let s = |keys: &[&str]| keys.iter().find_map(|k| raw.get(*k).and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_i64().map(|n| n.to_string()))));
    json!({
        "id": s(&["id", "alert_id"]).unwrap_or_default(),
        "title": s(&["title", "message"]).unwrap_or_else(|| "Untitled alert".into()),
        "description": s(&["description", "message"]).unwrap_or_default(),
        "severity": s(&["severity"]).unwrap_or_else(|| "medium".into()),
        "sentAt": s(&["sentAt", "sent_at", "created_at"]).unwrap_or_else(crate::state::now_iso),
        "isRead": raw.get("is_read").or_else(|| raw.get("isRead")).and_then(Value::as_bool).unwrap_or(false),
        "notifiedAt": raw.get("notifiedAt").or_else(|| raw.get("notified_at")).cloned().unwrap_or(Value::Null),
        "alertType": raw.get("alert_type").or_else(|| raw.get("alertType")).cloned().unwrap_or(Value::Null),
        "metadata": raw.get("metadata").or_else(|| raw.get("meta")).cloned().unwrap_or(Value::Null),
        "fromUserId": raw.get("from_user_id").or_else(|| raw.get("fromUserId")).cloned().unwrap_or(Value::Null),
    })
}

fn sent_at(v: &Value) -> i64 {
    v.get("sentAt").and_then(Value::as_str).and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|d| d.timestamp_millis()).unwrap_or(0)
}

pub fn stored(agent: &Agent) -> Vec<Value> {
    agent.store.get("alerts").and_then(|v| v.as_array().cloned()).unwrap_or_default()
}

fn save(agent: &Agent, alerts: &[Value]) { agent.store.set("alerts", Value::Array(alerts.to_vec())); }

fn merge(local: Vec<Value>, server: Vec<Value>) -> Vec<Value> {
    let mut out: Vec<Value> = server.iter().map(normalize).collect();
    for item in local {
        let Some(id) = item.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string) else { continue };
        let l = normalize(&item);
        if let Some(existing) = out.iter_mut().find(|e| e.get("id").and_then(Value::as_str) == Some(id.as_str())) {
            if l["isRead"].as_bool().unwrap_or(false) { existing["isRead"] = json!(true); }
            if existing["notifiedAt"].is_null() { existing["notifiedAt"] = l["notifiedAt"].clone(); }
        } else {
            out.push(l);
        }
    }
    out.sort_by_key(|a| std::cmp::Reverse(sent_at(a)));
    out
}

pub async fn sync(agent: &Arc<Agent>, notify_new: bool) -> Vec<Value> {
    if !agent.has_token() { return stored(agent); }
    let server = match agent.get("/api/alerts").await {
        Ok(Value::Array(a)) => a,
        Ok(_) => Vec::new(),
        Err(e) => { tracing::error!("Alert sync failed: {e}"); return stored(agent); }
    };
    let mut merged = merge(stored(agent), server);
    if notify_new {
        let mut notified = false;
        for alert in merged.iter_mut() {
            if alert["isRead"].as_bool().unwrap_or(false) || !alert["notifiedAt"].is_null() { continue; }
            tracing::info!("[ALERTS] notifying new alert {}", alert["id"]);
            notify_employee(agent, alert);
            agent.emit("new-alert", alert.clone());
            alert["notifiedAt"] = json!(crate::state::now_iso());
            notified = true;
        }
        if notified { agent.emit("alerts-updated", merged.clone()); }
    }
    save(agent, &merged);
    merged
}

fn notify_employee(agent: &Arc<Agent>, alert: &Value) {
    let title = alert["title"].as_str().filter(|s| !s.is_empty()).unwrap_or("New alert");
    let body = alert["description"].as_str().filter(|s| !s.is_empty()).unwrap_or("You have a new message from your admin.");
    crate::platform::beep();
    crate::notify::toast(agent, title, body);
    crate::window::flash(agent);
}

pub async fn poll(agent: &Arc<Agent>) {
    if !agent.has_token() { return; }
    let Some(_g) = Once::try_start(&agent.flags.alert_sync) else { return };
    sync(agent, true).await;
}

pub fn start_sync(agent: &Arc<Agent>) {
    let a = agent.clone();
    tokio::spawn(async move { poll(&a).await });
}

pub async fn mark_read(agent: &Arc<Agent>, id: &str) -> Value {
    let mut alerts = stored(agent);
    for a in alerts.iter_mut() { if a["id"].as_str() == Some(id) { a["isRead"] = json!(true); } }
    save(agent, &alerts);
    let local = alerts.iter().find(|a| a["id"].as_str() == Some(id)).cloned().unwrap_or(Value::Null);
    if !agent.has_token() { return local; }
    match agent.patch(&format!("/api/alerts/{id}"), None).await {
        Ok(updated) => {
            let n = normalize(&updated);
            for a in alerts.iter_mut() {
                if a["id"].as_str() == Some(id) {
                    if let (Some(obj), Some(src)) = (a.as_object_mut(), n.as_object()) {
                        for (k, v) in src { if !(k == "id" && v.as_str() == Some("")) { obj.insert(k.clone(), v.clone()); } }
                        obj.insert("isRead".into(), json!(true));
                    }
                }
            }
            save(agent, &alerts);
            alerts.into_iter().find(|a| a["id"].as_str() == Some(id)).unwrap_or(local)
        }
        Err(e) => { tracing::error!("Failed to sync read alert state: {e}"); local }
    }
}

/// Replies to an admin message (POST /api/me/messages, employee token).
pub async fn reply(agent: &Arc<Agent>, id: &str, body: &str) -> Value {
    let body = body.trim();
    if id.trim().is_empty() { return json!({ "ok": false, "error": "This message can't be answered." }); }
    if body.is_empty() { return json!({ "ok": false, "error": "Write a reply first." }); }
    if body.chars().count() > 4000 { return json!({ "ok": false, "error": "Your reply is too long (4,000 characters at most)." }); }
    if !agent.has_token() { return json!({ "ok": false, "error": crate::agent::SESSION_EXPIRED_MESSAGE }); }
    match agent.post("/api/me/messages", json!({ "replyTo": id, "body": body })).await {
        Ok(_) => json!({ "ok": true }),
        Err(e) if e.status == 404 || e.status == 405 => json!({ "ok": false, "error": "Replies aren't available on your server yet." }),
        Err(e) => {
            tracing::warn!("[ALERTS] reply failed: {e}");
            json!({ "ok": false, "error": if e.message.is_empty() { "Your reply could not be sent.".to_string() } else { e.message } })
        }
    }
}
