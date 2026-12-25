//! 账本只读查询（SQLite，WAL 并发只读）。字段口径照 build/ui/server.mjs。

use chrono::Utc;
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::time::Duration;

pub fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("C:/Users/1"))
}

pub fn dot_dir() -> PathBuf {
    match std::env::var("CHARLIE_DIR") {
        Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
        _ => home_dir().join(".allbot").join("dot"),
    }
}

pub fn ledger_path() -> PathBuf {
    match std::env::var("CHARLIE_LEDGER") {
        Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
        _ => dot_dir().join("ledger").join("dot.db"),
    }
}

pub fn ui_state_dir() -> PathBuf {
    if let Ok(v) = std::env::var("CHARLIE_UI_STATE") {
        if !v.trim().is_empty() {
            return PathBuf::from(v);
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("charlie").join("state");
        }
    }
    dot_dir().join("state")
}

pub struct Db {
    conn: Connection,
}

impl Db {
    pub fn open() -> Result<Self, String> {
        Self::open_at(&ledger_path())
    }

    pub fn open_at(path: &std::path::Path) -> Result<Self, String> {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| format!("打不开账本 {}：{e}", path.display()))?;
        let _ = conn.busy_timeout(Duration::from_millis(800));
        Ok(Self { conn })
    }

    fn rows(&self, sql: &str, params: &[&dyn rusqlite::ToSql]) -> Vec<Value> {
        let mut stmt = match self.conn.prepare(sql) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        let cols: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
        let mut out = Vec::new();
        let mut rows = match stmt.query(params) {
            Ok(r) => r,
            Err(_) => return out,
        };
        while let Ok(Some(row)) = rows.next() {
            let mut obj = Map::new();
            for (i, name) in cols.iter().enumerate() {
                let v = match row.get_ref(i) {
                    Ok(ValueRef::Null) => Value::Null,
                    Ok(ValueRef::Integer(n)) => json!(n),
                    Ok(ValueRef::Real(f)) => json!(f),
                    Ok(ValueRef::Text(t)) => Value::String(String::from_utf8_lossy(t).to_string()),
                    Ok(ValueRef::Blob(b)) => Value::String(format!("<blob {} bytes>", b.len())),
                    Err(_) => Value::Null,
                };
                obj.insert(name.clone(), v);
            }
            out.push(Value::Object(obj));
        }
        out
    }

    fn one(&self, sql: &str, params: &[&dyn rusqlite::ToSql]) -> Option<Value> {
        self.rows(sql, params).into_iter().next()
    }

    pub fn overview(&self) -> Value {
        let counts = self.rows(
            "SELECT state, COUNT(*) AS c FROM tasks GROUP BY state",
            params![],
        );
        let pending = self
            .one(
                "SELECT COUNT(*) AS c FROM approvals WHERE status = 'pending'",
                params![],
            )
            .and_then(|v| v.get("c").and_then(|c| c.as_i64()))
            .unwrap_or(0);
        let today = Utc::now().format("%Y-%m-%d").to_string();
        let spend_today = self
            .one(
                "SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS t FROM spend_ledger WHERE created_at >= ?",
                params![today],
            )
            .and_then(|v| v.get("t").and_then(|t| t.as_i64()))
            .unwrap_or(0);
        let last_event = self.one(
            "SELECT ts, type FROM events ORDER BY seq DESC LIMIT 1",
            params![],
        );
        let recent = self.task_list(6);
        json!({
            "ok": true,
            "ledgerPath": ledger_path().to_string_lossy(),
            "counts": counts,
            "pendingApprovals": pending,
            "spendToday": spend_today,
            "lastEvent": last_event,
            "recent": recent,
        })
    }

    pub fn task_list(&self, limit: i64) -> Vec<Value> {
        let lim = limit.clamp(1, 300);
        // steps 没有 task_id 索引：先用一次 GROUP BY 汇总，避免每行再扫全表。
        let raw = self.rows(
            "SELECT t.id, t.intent, t.state, t.state_reason, t.profile, t.spent_tokens, \
                    t.budget_tokens, t.created_at, t.updated_at, t.declared_json, \
                    COALESCE(st.steps, 0) AS steps, \
                    COALESCE(st.bad_steps, 0) AS bad_steps, \
                    (SELECT e.payload_json FROM events e WHERE e.task_id = t.id AND e.type = 'worker_conclusion' ORDER BY e.seq DESC LIMIT 1) AS conclusion_json, \
                    COALESCE(ap.pending, 0) AS pending_approvals \
             FROM tasks t \
             LEFT JOIN (SELECT task_id, COUNT(*) AS steps, \
                               SUM(CASE WHEN status IN ('failed','interrupted') THEN 1 ELSE 0 END) AS bad_steps \
                        FROM steps GROUP BY task_id) st ON st.task_id = t.id \
             LEFT JOIN (SELECT task_id, COUNT(*) AS pending FROM approvals WHERE status = 'pending' GROUP BY task_id) ap ON ap.task_id = t.id \
             ORDER BY t.created_at DESC LIMIT ?",
            params![lim],
        );
        let mut out: Vec<Value> = raw.iter().map(map_task_row).collect();
        for item in out.iter_mut() {
            let st = item.get("state").and_then(|v| v.as_str()).unwrap_or("");
            if !matches!(st, "queued" | "running" | "awaiting_approval" | "paused") {
                continue;
            }
            if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                if let Some(one) = self.one(
                    "SELECT tool || ' · ' || status AS ls FROM steps WHERE task_id = ? ORDER BY seq DESC LIMIT 1",
                    params![id],
                ) {
                    item["lastStep"] = one.get("ls").cloned().unwrap_or(Value::Null);
                }
            }
        }
        out
    }

    pub fn task_detail(&self, id: &str) -> Option<Value> {
        let base = self.rows(
            "SELECT t.id, t.intent, t.state, t.state_reason, t.profile, t.spent_tokens, \
                    t.budget_tokens, t.created_at, t.updated_at, t.declared_json, t.restated, t.source, \
                    (SELECT COUNT(*) FROM steps s WHERE s.task_id = t.id) AS steps, \
                    (SELECT COUNT(*) FROM steps s WHERE s.task_id = t.id AND s.status IN ('failed','interrupted')) AS bad_steps \
             FROM tasks t WHERE t.id = ? LIMIT 1",
            params![id],
        );
        let task_raw = base.into_iter().next()?;
        let task = map_task_row(&task_raw);
        let steps = self.rows(
            "SELECT seq, tool, kind, tier, status, error, started_at, ended_at, run_epoch \
             FROM steps WHERE task_id = ? ORDER BY seq ASC",
            params![id],
        );
        let events = self
            .rows(
                "SELECT seq, ts, type, payload_json FROM events WHERE task_id = ? ORDER BY seq DESC LIMIT 60",
                params![id],
            )
            .into_iter()
            .map(|mut e| {
                let payload = e
                    .get("payload_json")
                    .and_then(|v| v.as_str())
                    .and_then(safe_json)
                    .unwrap_or(Value::Null);
                if let Some(obj) = e.as_object_mut() {
                    obj.insert("payload".into(), payload);
                    obj.remove("payload_json");
                }
                e
            })
            .collect::<Vec<_>>();
        let approvals = self
            .rows(
                "SELECT id, kind, tier, title, status, detail_json, created_at, decided_at \
                 FROM approvals WHERE task_id = ? ORDER BY created_at DESC",
                params![id],
            )
            .into_iter()
            .map(|mut a| {
                let detail = a
                    .get("detail_json")
                    .and_then(|v| v.as_str())
                    .and_then(safe_json)
                    .unwrap_or(Value::Null);
                if let Some(obj) = a.as_object_mut() {
                    obj.insert("detail".into(), detail);
                }
                a
            })
            .collect::<Vec<_>>();
        let snapshots = self.rows(
            "SELECT id, kind, ref, created_at FROM snapshots WHERE task_id = ? ORDER BY created_at DESC LIMIT 20",
            params![id],
        );
        let milestones = self.rows(
            "SELECT seq, title, done_when, state, summary FROM milestones WHERE task_id = ? ORDER BY seq ASC",
            params![id],
        );
        let conclusion = self
            .one(
                "SELECT payload_json FROM events WHERE task_id = ? AND type = 'worker_conclusion' ORDER BY seq DESC LIMIT 1",
                params![id],
            )
            .and_then(|v| v.get("payload_json").cloned())
            .and_then(|v| v.as_str().and_then(safe_json))
            .and_then(|p| p.get("text").and_then(|t| t.as_str()).map(|s| s.to_string()));
        let progress_check = self
            .one(
                "SELECT ts, payload_json FROM events WHERE task_id = ? AND type = 'progress_check' ORDER BY seq DESC LIMIT 1",
                params![id],
            )
            .map(|v| {
                let ts = v.get("ts").cloned().unwrap_or(Value::Null);
                let payload = v
                    .get("payload_json")
                    .and_then(|x| x.as_str())
                    .and_then(safe_json)
                    .unwrap_or(Value::Null);
                json!({ "ts": ts, "payload": payload })
            });
        let declared = task_raw
            .get("declared_json")
            .and_then(|v| v.as_str())
            .and_then(safe_json)
            .unwrap_or(Value::Null);
        Some(json!({
            "ok": true,
            "task": task,
            "declared": declared,
            "restated": task_raw.get("restated").cloned().unwrap_or(Value::Null),
            "source": task_raw.get("source").cloned().unwrap_or(Value::Null),
            "steps": steps,
            "events": events,
            "conclusion": conclusion,
            "progressCheck": progress_check,
            "approvals": approvals,
            "snapshots": snapshots,
            "milestones": milestones,
        }))
    }

    pub fn approvals(&self) -> Value {
        let pending = self
            .rows(
                "SELECT id, task_id, kind, tier, title, detail_json, created_at \
                 FROM approvals WHERE status = 'pending' ORDER BY created_at ASC LIMIT 50",
                params![],
            )
            .into_iter()
            .map(|mut a| {
                let detail = a
                    .get("detail_json")
                    .and_then(|v| v.as_str())
                    .and_then(safe_json)
                    .unwrap_or(Value::Null);
                if let Some(obj) = a.as_object_mut() {
                    obj.insert("detail".into(), detail);
                }
                a
            })
            .collect::<Vec<_>>();
        let recent = self.rows(
            "SELECT id, task_id, kind, title, status, decided_by, decided_at, decision_note \
             FROM approvals WHERE status != 'pending' \
             ORDER BY COALESCE(decided_at, created_at) DESC LIMIT 20",
            params![],
        );
        json!({ "ok": true, "pending": pending, "recent": recent })
    }

    pub fn health(&self) -> Value {
        let step_states = self.rows(
            "SELECT status, COUNT(*) AS c FROM steps GROUP BY status ORDER BY c DESC",
            params![],
        );
        let task_states = self.rows(
            "SELECT state, COUNT(*) AS c FROM tasks GROUP BY state ORDER BY c DESC",
            params![],
        );
        let tool_fails = self.rows(
            "SELECT tool, COUNT(*) AS c FROM steps WHERE status = 'failed' GROUP BY tool ORDER BY c DESC LIMIT 10",
            params![],
        );
        let errors = self.rows(
            "SELECT tool, substr(COALESCE(error,'(无详情)'), 1, 160) AS e, COUNT(*) AS c \
             FROM steps WHERE status = 'failed' GROUP BY tool, e ORDER BY c DESC LIMIT 10",
            params![],
        );
        let spend = self.rows(
            "SELECT model, COUNT(*) AS runs, COALESCE(SUM(input_tokens),0) AS i, COALESCE(SUM(output_tokens),0) AS o \
             FROM spend_ledger GROUP BY model ORDER BY (i+o) DESC LIMIT 10",
            params![],
        );
        let proposals = self
            .rows(
                "SELECT seq, ts, type, payload_json FROM events \
                 WHERE type IN ('self_proposal','self_proposal_applied','self_proposal_rejected') \
                 ORDER BY seq DESC LIMIT 30",
                params![],
            )
            .into_iter()
            .map(|mut p| {
                let payload = p
                    .get("payload_json")
                    .and_then(|v| v.as_str())
                    .and_then(safe_json)
                    .unwrap_or(Value::Null);
                if let Some(obj) = p.as_object_mut() {
                    obj.insert("payload".into(), payload);
                    obj.remove("payload_json");
                }
                p
            })
            .collect::<Vec<_>>();
        let workers = self.rows(
            "SELECT status, COUNT(*) AS c FROM workers GROUP BY status ORDER BY c DESC",
            params![],
        );
        json!({
            "ok": true,
            "stepStates": step_states,
            "taskStates": task_states,
            "toolFails": tool_fails,
            "errors": errors,
            "spend": spend,
            "proposals": proposals,
            "workers": workers,
        })
    }
}

fn map_task_row(v: &Value) -> Value {
    let state = v.get("state").and_then(|s| s.as_str()).unwrap_or("");
    let label = crate::theme::state_label(state);
    let declared = v
        .get("declared_json")
        .and_then(|x| x.as_str())
        .and_then(safe_json)
        .unwrap_or(Value::Null);
    let workspace = declared.get("workspace").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let conclusion = v
        .get("conclusion_json")
        .and_then(|x| x.as_str())
        .and_then(safe_json)
        .and_then(|p| p.get("text").and_then(|t| t.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();
    json!({
        "id": v.get("id").cloned().unwrap_or(Value::Null),
        "intent": v.get("intent").cloned().unwrap_or(Value::Null),
        "state": state,
        "stateLabel": label,
        "stateReason": v.get("state_reason").cloned().unwrap_or(Value::Null),
        "profile": v.get("profile").cloned().unwrap_or(Value::Null),
        "declared": declared,
        "workspace": workspace,
        "conclusion": conclusion,
        "lastStep": v.get("last_step").cloned().unwrap_or(Value::Null),
        "pendingApprovals": v.get("pending_approvals").cloned().unwrap_or(json!(0)),
        "spentTokens": v.get("spent_tokens").cloned().unwrap_or(json!(0)),
        "budgetTokens": v.get("budget_tokens").cloned().unwrap_or(json!(0)),
        "steps": v.get("steps").cloned().unwrap_or(json!(0)),
        "badSteps": v.get("bad_steps").cloned().unwrap_or(json!(0)),
        "createdAt": v.get("created_at").cloned().unwrap_or(Value::Null),
        "updatedAt": v.get("updated_at").cloned().unwrap_or(Value::Null),
    })
}

pub fn safe_json(text: &str) -> Option<Value> {
    if text.trim().is_empty() {
        return None;
    }
    match serde_json::from_str::<Value>(text) {
        Ok(v) => Some(v),
        Err(_) => Some(json!({ "raw": text.chars().take(600).collect::<String>() })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db() -> (Db, PathBuf) {
        let p = std::env::temp_dir().join(format!(
            "charlie-rust-test-{}-{}.db",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        {
            let conn = Connection::open(&p).unwrap();
            conn.execute_batch(
                "CREATE TABLE tasks (id TEXT PRIMARY KEY, intent TEXT, state TEXT, state_reason TEXT, profile TEXT, \
                 spent_tokens INTEGER, budget_tokens INTEGER, created_at TEXT, updated_at TEXT, declared_json TEXT, restated TEXT, source TEXT);\
                 CREATE TABLE steps (id TEXT PRIMARY KEY, task_id TEXT, seq INTEGER, tool TEXT, kind TEXT, tier INTEGER, status TEXT, error TEXT, started_at TEXT, ended_at TEXT, run_epoch INTEGER);\
                 CREATE TABLE approvals (id TEXT PRIMARY KEY, task_id TEXT, kind TEXT, tier INTEGER, title TEXT, detail_json TEXT, status TEXT, decided_by TEXT, decided_at TEXT, decision_note TEXT, created_at TEXT);\
                 CREATE TABLE events (seq INTEGER PRIMARY KEY, ts TEXT, task_id TEXT, type TEXT, payload_json TEXT);\
                 CREATE TABLE snapshots (id TEXT PRIMARY KEY, task_id TEXT, kind TEXT, ref TEXT, created_at TEXT);\
                 CREATE TABLE milestones (seq INTEGER, task_id TEXT, title TEXT, done_when TEXT, state TEXT, summary TEXT);\
                 CREATE TABLE spend_ledger (created_at TEXT, input_tokens INTEGER, output_tokens INTEGER, model TEXT);\
                 CREATE TABLE workers (status TEXT);\
                 INSERT INTO tasks VALUES ('task_t1','hello world','done','ok','balanced',12,100,'2026-12-25T01:00:00Z','2026-12-25T01:01:00Z','{\"workspace\":\"C:/tmp\"}','r','proactive');\
                 INSERT INTO steps VALUES ('s1','task_t1',1,'files','read',1,'succeeded',NULL,'a','b',0);\
                 INSERT INTO approvals VALUES ('apv_1','task_t1','exec',4,'跑 bash','{}','pending',NULL,NULL,NULL,'2026-12-25T01:00:00Z');\
                 INSERT INTO events VALUES (1,'2026-12-25T01:00:01Z','task_t1','worker_conclusion','{\"text\":\"做完了\"}');",
            )
            .unwrap();
        }
        // open read-only
        let db = Db::open_at(&p).unwrap();
        (db, p)
    }

    #[test]
    fn task_list_and_detail() {
        let (db, p) = temp_db();
        let list = db.task_list(10);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["stateLabel"], "做完");
        let detail = db.task_detail("task_t1").unwrap();
        assert_eq!(detail["conclusion"], "做完了");
        assert_eq!(detail["steps"].as_array().unwrap().len(), 1);
        assert_eq!(detail["declared"]["workspace"], "C:/tmp");
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn approvals_and_health() {
        let (db, p) = temp_db();
        let a = db.approvals();
        assert_eq!(a["pending"].as_array().unwrap().len(), 1);
        let h = db.health();
        assert_eq!(h["taskStates"].as_array().unwrap().len(), 1);
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn safe_json_fallback() {
        assert_eq!(safe_json(""), None);
        assert!(safe_json("{bad").unwrap()["raw"].as_str().is_some());
    }
}
