//! 本机网关/桥 HTTP 客户端（只连 127.0.0.1，Token 只在内存里，不打印不落盘）。

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

const GATEWAY: &str = "127.0.0.1";
const GATEWAY_PORT: u16 = 18789;
const VOICE: &str = "127.0.0.1";
const VOICE_PORT: u16 = 8799;

fn home_dir() -> std::path::PathBuf {
    crate::db::home_dir()
}

fn dot_dir() -> std::path::PathBuf {
    crate::db::dot_dir()
}

fn read_tokens() -> Result<(String, String), String> {
    let allbot_path = home_dir().join(".allbot").join("allbot.json");
    let raw = std::fs::read_to_string(&allbot_path)
        .map_err(|e| format!("读不到 {}：{e}", allbot_path.display()))?;
    let v: Value = serde_json::from_str(&raw).map_err(|e| format!("allbot.json 不是合法 JSON：{e}"))?;
    let gateway = v
        .get("gateway")
        .and_then(|g| g.get("auth"))
        .and_then(|a| a.get("token"))
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .to_string();
    let bridge_path = dot_dir().join("bridge-token");
    let bridge = std::fs::read_to_string(&bridge_path)
        .map_err(|e| format!("读不到 {}：{e}", bridge_path.display()))?
        .trim()
        .to_string();
    if gateway.is_empty() || bridge.is_empty() {
        return Err("本机令牌不完整（allbot.json gateway token 或 bridge-token 为空）".into());
    }
    Ok((gateway, bridge))
}

fn encode_chunked(body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < body.len() {
        let end = (i + 8192).min(body.len());
        out.extend_from_slice(format!("{:x}\r\n", end - i).as_bytes());
        out.extend_from_slice(&body[i..end]);
        out.extend_from_slice(b"\r\n");
        i = end;
    }
    out.extend_from_slice(b"0\r\n\r\n");
    out
}

fn decode_chunked(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < raw.len() {
        let Some(pos) = raw[i..].windows(2).position(|w| w == b"\r\n") else { break };
        let line = String::from_utf8_lossy(&raw[i..i + pos]);
        let size = usize::from_str_radix(line.trim().split(';').next().unwrap_or("0"), 16).unwrap_or(0);
        if size == 0 {
            break;
        }
        i += pos + 2;
        if i + size > raw.len() {
            break;
        }
        out.extend_from_slice(&raw[i..i + size]);
        i += size + 2;
    }
    out
}

fn http_raw(
    host: &str,
    port: u16,
    method: &str,
    path: &str,
    extra_headers: &[(String, String)],
    body: Option<&[u8]>,
    read_timeout_secs: u64,
) -> Result<(u16, Value), String> {
    let addr = format!("{host}:{port}");
    let sock: std::net::SocketAddr = addr
        .parse()
        .map_err(|e| format!("本机地址不对 {addr}：{e}"))?;
    let mut stream =
        TcpStream::connect_timeout(&sock, Duration::from_secs(2)).map_err(|e| format!("连不上 {addr}：{e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(read_timeout_secs)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let payload = body.unwrap_or(&[]);
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: application/json\r\n");
    for (k, v) in extra_headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if body.is_some() {
        req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).map_err(|e| format!("发请求失败：{e}"))?;
    if !payload.is_empty() {
        stream.write_all(payload).map_err(|e| format!("发请求体失败：{e}"))?;
    }
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| format!("读响应失败：{e}"))?;
    let Some(sep) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err("响应格式不对（没有头部结束标记）".into());
    };
    let head = String::from_utf8_lossy(&raw[..sep]).to_string();
    let status = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let mut body_bytes = &raw[sep + 4..];
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        let decoded = decode_chunked(body_bytes);
        return Ok((status, parse_body(&decoded)));
    }
    // 没有 chunked 时按 Content-Length 截断（正常节点响应也会随连接关闭结束）。
    if let Some(len) = content_length(&head) {
        let n = len.min(body_bytes.len());
        body_bytes = &body_bytes[..n];
    }
    Ok((status, parse_body(body_bytes)))
}

fn http_json(
    host: &str,
    port: u16,
    method: &str,
    path: &str,
    extra_headers: &[(String, String)],
    body: Option<&Value>,
) -> Result<(u16, Value), String> {
    let payload = match body {
        Some(v) => Some(serde_json::to_vec(v).map_err(|e| e.to_string())?),
        None => None,
    };
    let mut headers = extra_headers.to_vec();
    if payload.is_some() {
        headers.push(("Content-Type".into(), "application/json".into()));
    }
    http_raw(host, port, method, path, &headers, payload.as_deref(), 25)
}

fn content_length(head: &str) -> Option<usize> {
    head.lines()
        .find(|l| l.to_ascii_lowercase().starts_with("content-length:"))
        .and_then(|l| l.split(':').nth(1))
        .and_then(|s| s.trim().parse().ok())
}

fn parse_body(bytes: &[u8]) -> Value {
    let text = String::from_utf8_lossy(bytes);
    match serde_json::from_str::<Value>(text.trim()) {
        Ok(v) => v,
        Err(_) => json!({ "ok": false, "error": "bad_json", "raw": text.chars().take(400).collect::<String>() }),
    }
}

fn read_bridge_token() -> Result<String, String> {
    let bridge_path = dot_dir().join("bridge-token");
    let bridge = std::fs::read_to_string(&bridge_path)
        .map_err(|e| format!("读不到 {}：{e}", bridge_path.display()))?
        .trim()
        .to_string();
    if bridge.is_empty() {
        return Err("本机 bridge-token 为空".into());
    }
    Ok(bridge)
}

fn auth_headers() -> Result<Vec<(String, String)>, String> {
    let (gateway, bridge) = read_tokens()?;
    Ok(vec![
        ("authorization".into(), format!("Bearer {gateway}")),
        ("x-dot-bridge-token".into(), bridge),
    ])
}

pub fn bridge(method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
    let headers = auth_headers()?;
    let full = format!("/dot/bridge/v2{path}");
    let (status, v) = http_json(GATEWAY, GATEWAY_PORT, method, &full, &headers, body)?;
    if (200..300).contains(&status) {
        return Ok(v);
    }
    // 非 2xx：保留响应，让调用方判断 body.ok / message。
    if v.is_object() && !v.as_object().map(|o| o.is_empty()).unwrap_or(true) {
        return Ok(v);
    }
    Ok(json!({ "ok": false, "status": status, "error": "http_error" }))
}

pub fn voice(method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
    let headers = auth_headers()?;
    let (status, v) = http_json(VOICE, VOICE_PORT, method, path, &headers, body)?;
    if (200..300).contains(&status) {
        Ok(v)
    } else {
        Ok(json!({ "ok": false, "status": status, "response": v }))
    }
}

pub fn url_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(*b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

pub fn create_task(intent: &str, workspace: &str, profile: &str) -> Result<Value, String> {
    let mut payload = json!({ "intent": intent.trim(), "profile": profile });
    if !workspace.trim().is_empty() {
        payload["declared"] = json!({ "workspace": workspace.trim() });
    }
    bridge("POST", "/tasks", Some(&payload))
}

pub fn cancel_task(id: &str, reason: &str) -> Result<Value, String> {
    bridge(
        "POST",
        &format!("/tasks/{}/cancel", url_encode(id)),
        Some(&json!({ "reason": reason })),
    )
}

pub fn decide_approval(id: &str, decision: &str) -> Result<Value, String> {
    let note = if decision == "rejected" { "界面拒绝" } else { "界面同意" };
    bridge(
        "POST",
        &format!("/approvals/{}/decide", url_encode(id)),
        Some(&json!({ "decision": decision, "note": note })),
    )
}

pub fn feedback(task_id: &str, verdict: &str, note: &str) -> Result<Value, String> {
    bridge(
        "POST",
        "/feedback",
        Some(&json!({ "task_id": task_id, "verdict": verdict, "note": note })),
    )
}

pub fn get_settings() -> Result<Value, String> {
    bridge("GET", "/settings", None)
}

pub fn post_settings(patch: &Value) -> Result<Value, String> {
    bridge("POST", "/settings", Some(patch))
}

pub fn get_data_classes() -> Result<Value, String> {
    bridge("GET", "/data-classes", None)
}

pub fn post_data_classes(patch: &Value) -> Result<Value, String> {
    bridge("POST", "/data-classes", Some(patch))
}

pub fn get_memory() -> Result<Value, String> {
    bridge("GET", "/memory", None)
}

pub fn delete_memory(id: &str) -> Result<Value, String> {
    bridge("DELETE", &format!("/memory/{}", url_encode(id)), None)
}

pub fn get_permissions() -> Result<Value, String> {
    bridge("GET", "/permissions", None)
}

pub fn get_goals() -> Result<Value, String> {
    bridge("GET", "/goals", None)
}

pub fn create_goal(title: &str, milestones: &[String]) -> Result<Value, String> {
    bridge(
        "POST",
        "/goals",
        Some(&json!({ "title": title, "milestones": milestones })),
    )
}

pub fn update_goal(payload: &Value) -> Result<Value, String> {
    bridge("POST", "/goals/update", Some(payload))
}

pub fn goal_report(id: &str) -> Result<Value, String> {
    bridge("GET", &format!("/goals/report?id={}", url_encode(id)), None)
}

pub fn wake_status() -> Result<Value, String> {
    voice("GET", "/api/voice/wake/status", None)
}

pub fn wake_config(enabled: Option<bool>, barge_in: Option<bool>) -> Result<Value, String> {
    let mut patch = serde_json::Map::new();
    if let Some(v) = enabled {
        patch.insert("enabled".into(), json!(v));
    }
    if let Some(v) = barge_in {
        patch.insert("bargeInEnabled".into(), json!(v));
    }
    voice("POST", "/api/voice/wake/config", Some(&Value::Object(patch)))
}

pub fn voice_status() -> Result<Value, String> {
    voice("GET", "/api/voice/status", None)
}

pub fn voice_speech(text: &str) -> Result<String, String> {
    let r = voice("POST", "/api/voice/speech", Some(&json!({ "text": text })))?;
    if r.get("ok").and_then(|v| v.as_bool()) == Some(true) {
        if let Some(b64) = r.get("audio_base64").and_then(|v| v.as_str()) {
            return Ok(b64.to_string());
        }
    }
    let msg = r
        .get("message")
        .or_else(|| r.get("error"))
        .and_then(|v| v.as_str())
        .unwrap_or("语音合成失败");
    Err(msg.to_string())
}

/// 语音输入：POST /api/voice/transcript，body 是原始 WAV 字节；与 xiaozhi_limb 走同一个本机 ASR 接口。
pub fn voice_transcript(wav: &[u8]) -> Result<String, String> {
    let token = read_bridge_token()?;
    let headers = vec![
        ("x-dot-bridge-token".to_string(), token),
        ("Content-Type".to_string(), "audio/wav".to_string()),
        ("x-voice-filename".to_string(), "charlie-16k.wav".to_string()),
    ];
    let (status, v) = http_raw(
        VOICE,
        VOICE_PORT,
        "POST",
        "/api/voice/transcript",
        &headers,
        Some(wav),
        120,
    )?;
    if v.get("ok").and_then(|x| x.as_bool()) == Some(true) {
        return Ok(v
            .get("text")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim()
            .to_string());
    }
    let msg = v
        .get("message")
        .or_else(|| v.get("error"))
        .or_else(|| v.get("reason"))
        .and_then(|x| x.as_str())
        .unwrap_or("语音识别失败");
    Err(format!("{msg}（HTTP {status}）"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_encode_basic() {
        assert_eq!(url_encode("task_abc-1.2~x"), "task_abc-1.2~x");
        assert_eq!(url_encode("账本"), "%E8%B4%A6%E6%9C%AC");
    }

    #[test]
    fn chunked_roundtrip() {
        let data = b"hello json body 1234567890";
        let enc = encode_chunked(data);
        let dec = decode_chunked(&enc);
        assert_eq!(dec, data);
    }

    #[test]
    fn parse_body_fallback() {
        let v = parse_body(b"not json");
        assert_eq!(v["ok"], false);
    }
}
