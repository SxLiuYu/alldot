//! 数据模型与纯函数（时间/数字/急停命令/工作区意图解析）。

use chrono::{DateTime, Local};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const APP_VERSION: &str = "0.3.0";

#[derive(Clone, Debug, Deserialize, Default)]
pub struct TaskRow {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub intent: String,
    #[serde(default)]
    pub state: String,
    #[serde(rename = "stateReason", default)]
    pub state_reason: Option<String>,
    #[serde(default)]
    pub profile: Option<String>,
    #[serde(rename = "spentTokens", default)]
    pub spent_tokens: i64,
    #[serde(rename = "budgetTokens", default)]
    pub budget_tokens: i64,
    #[serde(default)]
    pub steps: i64,
    #[serde(rename = "badSteps", default)]
    pub bad_steps: i64,
    #[serde(rename = "createdAt", default)]
    pub created_at: String,
    #[serde(rename = "updatedAt", default)]
    pub updated_at: String,
}

pub fn parse_tasks(v: &Value) -> Vec<TaskRow> {
    let arr = if let Some(a) = v.as_array() {
        a.clone()
    } else if let Some(a) = v.get("tasks").and_then(|t| t.as_array()) {
        a.clone()
    } else if v.get("id").is_some() {
        vec![v.clone()]
    } else {
        Vec::new()
    };
    arr.into_iter()
        .filter_map(|x| serde_json::from_value::<TaskRow>(x).ok())
        .collect()
}

pub fn short_id(id: &str) -> String {
    let s = id.strip_prefix("task_").unwrap_or(id);
    if s.len() > 8 {
        s[..8].to_string()
    } else {
        s.to_string()
    }
}

pub fn fmt_time(iso: &str) -> String {
    if iso.trim().is_empty() {
        return "—".to_string();
    }
    match DateTime::parse_from_rfc3339(iso) {
        Ok(dt) => dt.with_timezone(&Local).format("%m-%d %H:%M").to_string(),
        Err(_) => iso.chars().take(16).collect(),
    }
}

pub fn fmt_tokens(n: i64) -> String {
    let f = n as f64;
    if f >= 1_000_000.0 {
        format!("{:.2}M", f / 1_000_000.0)
    } else if f >= 1_000.0 {
        format!("{:.1}k", f / 1_000.0)
    } else {
        n.to_string()
    }
}

pub fn truncate_chars(s: &str, max: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max {
            out.push('…');
            return out;
        }
        out.push(ch);
    }
    out
}

/// 照旧页面 STOP_RE 的规则：去掉句末标点后整句是急停口令。
pub fn is_stop_command(text: &str) -> bool {
    let t = text.trim().trim_end_matches(['。', '.', '!', '！', '~', '～']);
    matches!(
        t,
        "停"
            | "停下"
            | "停一下"
            | "停一停"
            | "停止"
            | "急停"
            | "停掉"
            | "别做了"
            | "别跑了"
            | "都停下"
            | "都停"
            | "全都停"
            | "全部停"
            | "停止当前任务"
            | "停止正在跑的任务"
            | "停止正在执行的任务"
            | "停止所有任务"
            | "停止全部任务"
            | "停掉所有任务"
            | "停掉全部任务"
            | "取消当前任务"
            | "取消正在跑的任务"
            | "取消正在执行的任务"
            | "取消所有任务"
            | "取消全部任务"
            | "把当前任务停了"
            | "把正在跑的任务停了"
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorkspaceIntent {
    None,
    Use(String),
    NeedsInput(String),
}

/// 与旧页面规则一致：①绝对路径存在直接用；②含桌面/下载/文档/图片其中一个且目录存在指过去；
/// ③多个地点/不存在/说不清给 needs-input；④纯问答 none。
pub fn resolve_workspace_intent(intent: &str, home: &str) -> WorkspaceIntent {
    let text = intent;
    let home = home.trim_end_matches(['\\', '/']).replace('\\', "/");
    let mut abs: Vec<String> = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        let is_drive = ch.is_ascii_alphabetic()
            && i + 2 < chars.len()
            && chars[i + 1] == ':'
            && (chars[i + 2] == '/' || chars[i + 2] == '\\');
        let is_unc = ch == '\\' && i + 1 < chars.len() && chars[i + 1] == '\\';
        if is_drive || is_unc {
            let mut j = i;
            let mut s = String::new();
            while j < chars.len() {
                let c = chars[j];
                if c.is_whitespace()
                    || matches!(c, '"' | '\'' | '，' | '。' | '；' | '、' | '）' | ')' | '】')
                {
                    break;
                }
                s.push(if c == '\\' { '/' } else { c });
                j += 1;
            }
            if is_drive || s.starts_with("//") {
                abs.push(s);
            }
            i = j;
        } else {
            i += 1;
        }
    }
    if abs.len() > 1 {
        return WorkspaceIntent::NeedsInput("说了多个文件夹".into());
    }
    if abs.len() == 1 {
        let p = &abs[0];
        if std::path::Path::new(&p.replace('/', "\\")).exists() {
            return WorkspaceIntent::Use(p.clone());
        }
        return WorkspaceIntent::NeedsInput(format!("文件夹不存在：{p}"));
    }
    let dirs = [
        ("桌面", "Desktop"),
        ("下载", "Downloads"),
        ("文档", "Documents"),
        ("图片", "Pictures"),
    ];
    let names: Vec<(&str, &str)> = dirs
        .iter()
        .copied()
        .filter(|(k, _)| text.contains(k))
        .collect();
    if names.len() > 1 {
        return WorkspaceIntent::NeedsInput("说了多个地点".into());
    }
    if names.len() == 1 {
        if home.is_empty() {
            return WorkspaceIntent::NeedsInput("拿不到用户目录".into());
        }
        let dir = format!("{home}/{}", names[0].1);
        if std::path::Path::new(&dir.replace('/', "\\")).exists() {
            return WorkspaceIntent::Use(dir);
        }
        return WorkspaceIntent::NeedsInput(format!("{}目录不存在", names[0].0));
    }
    WorkspaceIntent::None
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Notice {
    pub title: String,
    pub body: String,
    pub at: String,
    #[serde(default)]
    pub unread: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct UiPrefs {
    #[serde(default)]
    pub workspace: String,
    #[serde(default = "default_profile")]
    pub profile: String,
    #[serde(default)]
    pub auto_speak: bool,
}

fn default_profile() -> String {
    "balanced".to_string()
}

impl UiPrefs {
    pub fn normalized(mut self) -> Self {
        if self.profile.trim().is_empty() {
            self.profile = default_profile();
        }
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_commands() {
        assert!(is_stop_command("急停"));
        assert!(is_stop_command("停一下。"));
        assert!(is_stop_command("取消全部任务！"));
        assert!(!is_stop_command("帮我查一下北京天气"));
        assert!(is_stop_command("停"));
        assert!(is_stop_command("停一下！"));
    }

    #[test]
    fn tokens_format() {
        assert_eq!(fmt_tokens(999), "999");
        assert_eq!(fmt_tokens(1500), "1.5k");
        assert_eq!(fmt_tokens(2_340_000), "2.34M");
    }

    #[test]
    fn short_ids() {
        assert_eq!(short_id("task_cc8517734c6a91fb51ea71d3"), "cc851773");
        assert_eq!(short_id("abc"), "abc");
    }

    #[test]
    fn workspace_intent_places() {
        let home = std::env::var("USERPROFILE").unwrap_or_else(|_| "C:/Users/1".into());
        let r = resolve_workspace_intent("帮我整理一下桌面的文件", &home);
        assert!(matches!(r, WorkspaceIntent::Use(ref p) if p.ends_with("/Desktop")));
        let r2 = resolve_workspace_intent("帮我写一句测试文案：桌面验收 2026-12-25", &home);
        assert!(matches!(r2, WorkspaceIntent::Use(_)));
        let r3 = resolve_workspace_intent("看看这个文件 C:/不存在xyz/a.txt", &home);
        assert!(matches!(r3, WorkspaceIntent::NeedsInput(_)));
        let r4 = resolve_workspace_intent("帮我查一下北京天气", &home);
        assert_eq!(r4, WorkspaceIntent::None);
    }

    #[test]
    fn parse_task_rows() {
        let v = serde_json::json!({
            "id": "task_1", "intent": "hi", "state": "done",
            "spentTokens": 12, "budgetTokens": 100, "steps": 2, "badSteps": 0
        });
        let rows = parse_tasks(&v);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].state, "done");
        assert_eq!(rows[0].spent_tokens, 12);
    }
}
