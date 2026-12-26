//! Charlie Rust 原生桌面界面：侧栏导航 + 顶部指标卡 + 对话/任务详情 + 其余七个工作页。

use crate::model::{self, Notice, UiPrefs, WorkspaceIntent};
use crate::theme::{self, BORDER, PANEL, PANEL2, TEXT};
use crate::{api, db, mic, system, voice};
use eframe::egui::{
    self, Align, Align2, Button, Color32, ComboBox, FontFamily, FontId, Frame, Label, Layout, Margin,
    RichText, ScrollArea, Sense, Stroke, TextEdit, Ui, Vec2,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Nav {
    Chat,
    Approvals,
    Notices,
    Health,
    Goals,
    Memory,
    Permissions,
    Settings,
}

impl Nav {
    const ALL: [Nav; 8] = [
        Nav::Chat,
        Nav::Approvals,
        Nav::Notices,
        Nav::Health,
        Nav::Goals,
        Nav::Memory,
        Nav::Permissions,
        Nav::Settings,
    ];

    fn label(self) -> &'static str {
        match self {
            Nav::Chat => "对话",
            Nav::Approvals => "审批",
            Nav::Notices => "通知",
            Nav::Health => "体检",
            Nav::Goals => "长期目标",
            Nav::Memory => "记忆",
            Nav::Permissions => "权限",
            Nav::Settings => "设置",
        }
    }

    fn title(self) -> &'static str {
        match self {
            Nav::Chat => "对话",
            Nav::Approvals => "审批",
            Nav::Notices => "通知",
            Nav::Health => "体检",
            Nav::Goals => "长期目标",
            Nav::Memory => "记忆",
            Nav::Permissions => "权限总览",
            Nav::Settings => "设置",
        }
    }

    fn subtitle(self) -> &'static str {
        match self {
            Nav::Chat => "派活、看进度、读结论；点一条任务看右侧详情",
            Nav::Approvals => "需要你点头的动作都在这里，4 档以内可设自动同意",
            Nav::Notices => "任务做完、失败和新审批的本机提醒",
            Nav::Health => "账本里的任务、步骤、失败与花费统计",
            Nav::Goals => "长期目标的进度、里程碑与简报",
            Nav::Memory => "Charlie 记住的偏好与事实，可逐条删除",
            Nav::Permissions => "只读：自动同意上限、审批单有效期、数据开关与工具权限",
            Nav::Settings => "工作区、认真度、自动朗读、数据开关、语音与唤醒",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum SheetTab {
    Settings,
    Approvals,
    Notices,
    Health,
    Memory,
    Permissions,
}

impl SheetTab {
    const ALL: [SheetTab; 6] = [
        SheetTab::Settings,
        SheetTab::Approvals,
        SheetTab::Notices,
        SheetTab::Health,
        SheetTab::Memory,
        SheetTab::Permissions,
    ];

    fn label(self) -> &'static str {
        match self {
            SheetTab::Settings => "设置",
            SheetTab::Approvals => "审批",
            SheetTab::Notices => "通知",
            SheetTab::Health => "体检",
            SheetTab::Memory => "记忆",
            SheetTab::Permissions => "权限",
        }
    }
}

enum StreamMsg {
    User { task: Value },
    Assistant { task: Value },
    Approval { approval: Value },
}

#[derive(Clone)]
enum Cmd {
    RefreshAll,
    PollDb,
    Health,
    LoadDetail { id: String },
    CreateTask { intent: String, workspace: String, profile: String },
    CancelTask { id: String },
    StopAll { ids: Vec<String> },
    DecideApproval { id: String, decision: String },
    Feedback { task_id: String, verdict: String },
    PostSettings { auto_approve_max_tier: i64 },
    PostDataClasses(Value),
    Memory,
    DeleteMemory(String),
    Permissions,
    Goals,
    CreateGoal { title: String, milestones: Vec<String> },
    UpdateGoal(Value),
    GoalReport(String),
    WakeConfig { enabled: Option<bool>, barge_in: Option<bool> },
    SpeakTask { id: String },
    Speak { text: String },
    Settings,
    DataClasses,
    Wake,
    Voice,
}

enum Update {
    Db { overview: Value, tasks: Value, approvals: Value },
    Health(Value),
    DbErr(String),
    Detail { id: String, result: Result<Value, String> },
    Settings(Result<Value, String>),
    DataClasses(Result<Value, String>),
    Memory(Result<Value, String>),
    Permissions(Result<Value, String>),
    Goals(Result<Value, String>),
    GoalReport { id: String, result: Result<Value, String> },
    Wake(Result<Value, String>),
    Voice(Result<Value, String>),
    Action { label: String, result: Result<Value, String> },
    TaskCreated { intent: String, result: Result<Value, String> },
    StopDone { ok: usize, total: usize },
    SpeakDone { result: Result<(), String> },
    MicCaptureDone { id: u64 },
    MicDone { id: u64, result: MicResult },
}

struct PendingWs {
    intent: String,
    workspace: String,
    reason: String,
}

enum UiAct {
    OpenSheet(SheetTab),
    SwitchSheet(SheetTab),
    CloseSheet,
    ToggleExpand(String),
    ToggleGoals,
    ToggleOpts,
    MoreHistory,
    Goto(Nav),
    SelectTask(String),
    RefreshAll,
    LoadDetail(String),
    SpeakTask(String),
    CancelTask(String),
    Decide { id: String, decision: String },
    Feedback { task_id: String, verdict: String },
    SavePrefs,
    PostAutoTier(i64),
    PostDataClass { key: String, mode: String },
    DeleteMemory(String),
    ConfirmDelete(String),
    CancelDelete,
    CreateGoal,
    GoalReport(String),
    ToggleMilestone { goal_id: String, milestone_id: String, done: bool },
    WakeConfig { enabled: Option<bool>, barge_in: Option<bool> },
    TestSpeak,
    ClearNotices,
    DismissToast,
}

struct Toast {
    text: String,
    error: bool,
    at: Instant,
}

/// 转写超时（秒）：到点释放单飞并忽略迟到结果；后端 api 的 120 秒只作兜底。
const MIC_TRANSCRIBE_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum MicStage {
    Recording,
    Transcribing,
}

struct MicJob {
    id: u64,
    draft_gen: u64,
    stop: Arc<AtomicBool>,
    cancel: Arc<AtomicBool>,
    stage: MicStage,
    started: Instant,
    transcribe_started: Option<Instant>,
}

enum MicResult {
    Text(String),
    NoSpeech,
    Cancelled,
    Err(String),
}

fn mic_done_is_current(current_id: Option<u64>, done_id: u64) -> bool {
    current_id == Some(done_id)
}

fn mic_draft_unchanged(current_gen: u64, start_gen: u64) -> bool {
    current_gen == start_gen
}

fn mic_timed_out(transcribe_started: Option<Instant>, now: Instant, timeout: Duration) -> bool {
    transcribe_started
        .map(|t| now.saturating_duration_since(t) >= timeout)
        .unwrap_or(false)
}

pub struct CharlieApp {
    tx: Sender<Cmd>,
    upd_tx: Sender<Update>,
    rx: Receiver<Update>,
    nav: Nav,
    tasks: Value,
    overview: Value,
    approvals: Value,
    health: Value,
    selected: Option<String>,
    detail: Option<Value>,
    detail_err: Option<String>,
    details: HashMap<String, Value>,
    detail_errs: HashMap<String, String>,
    expanded: HashSet<String>,
    sheet_open: bool,
    sheet_tab: SheetTab,
    goals_open: bool,
    opts_open: bool,
    history_limit: usize,
    stream_sig: String,
    prefs: UiPrefs,
    input: String,
    pending_ws: Option<PendingWs>,
    pending_send: Option<String>,
    sending: bool,
    notices: Vec<Notice>,
    known_states: HashMap<String, String>,
    known_approvals: HashSet<String>,
    baseline_ready: bool,
    settings: Value,
    auto_tier: i64,
    data_classes: Value,
    memory: Value,
    permissions: Value,
    goals: Value,
    goal_report: Option<(String, Result<Value, String>)>,
    goal_title: String,
    goal_milestones: String,
    wake: Value,
    voice: Value,
    bridge_ok: Option<bool>,
    voice_ok: Option<bool>,
    ledger_error: Option<String>,
    confirm_delete: Option<String>,
    toast: Option<Toast>,
    goal_report_wanted: Option<String>,
    mic_job: Option<MicJob>,
    mic_seq: u64,
    draft_gen: u64,
}

impl CharlieApp {
    pub fn new(ctx: &egui::Context) -> Self {
        let (tx, upd_tx, rx) = spawn_worker(ctx.clone());
        let mut prefs = load_prefs();
        prefs = prefs.normalized();
        let notices = load_notices();
        let _ = tx.send(Cmd::RefreshAll);
        let _ = mic::cleanup_stale_temp_wavs(mic::STALE_TEMP_WAV_AGE);
        Self {
            tx,
            upd_tx,
            rx,
            nav: Nav::Chat,
            tasks: Value::Array(Vec::new()),
            overview: json!({}),
            approvals: json!({}),
            health: json!({}),
            selected: None,
            detail: None,
            detail_err: None,
            details: HashMap::new(),
            detail_errs: HashMap::new(),
            expanded: HashSet::new(),
            sheet_open: false,
            sheet_tab: SheetTab::Settings,
            goals_open: false,
            opts_open: false,
            history_limit: 30,
            stream_sig: String::new(),
            prefs,
            input: String::new(),
            pending_ws: None,
            pending_send: None,
            sending: false,
            notices,
            known_states: HashMap::new(),
            known_approvals: HashSet::new(),
            baseline_ready: false,
            settings: json!({}),
            auto_tier: 0,
            data_classes: json!({}),
            memory: json!({}),
            permissions: json!({}),
            goals: json!({}),
            goal_report: None,
            goal_title: String::new(),
            goal_milestones: String::new(),
            wake: json!({}),
            voice: json!({}),
            bridge_ok: None,
            voice_ok: None,
            ledger_error: None,
            confirm_delete: None,
            toast: None,
            goal_report_wanted: None,
            mic_job: None,
            mic_seq: 0,
            draft_gen: 0,
        }
    }

    fn goto(&mut self, nav: Nav) {
        self.nav = nav;
        if nav == Nav::Notices {
            let mut changed = false;
            for n in &mut self.notices {
                if n.unread {
                    n.unread = false;
                    changed = true;
                }
            }
            if changed {
                save_notices(&self.notices);
            }
        }
    }

    fn unread_count(&self) -> usize {
        self.notices.iter().filter(|n| n.unread).count()
    }

    fn pending_count(&self) -> i64 {
        self.overview
            .get("pendingApprovals")
            .and_then(|v| v.as_i64())
            .unwrap_or(0)
    }

    fn active_task_ids(&self) -> Vec<String> {
        self.tasks
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter(|t| matches!(state_of(t), "queued" | "running" | "awaiting_approval" | "paused"))
                    .filter_map(|t| t.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default()
    }

    fn active_count(&self) -> i64 {
        counts_sum(self.overview.get("counts"), &["queued", "running", "awaiting_approval", "paused"])
    }

    fn memory_count(&self) -> usize {
        self.memory
            .get("memories")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0)
    }

    fn goals_count(&self) -> usize {
        self.goals
            .get("goals")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0)
    }

    fn toast_ok(&mut self, text: impl Into<String>) {
        self.toast = Some(Toast { text: text.into(), error: false, at: Instant::now() });
    }

    fn toast_err(&mut self, text: impl Into<String>) {
        self.toast = Some(Toast { text: text.into(), error: true, at: Instant::now() });
    }

    fn bump_draft(&mut self) {
        self.draft_gen = self.draft_gen.wrapping_add(1);
    }

    fn save_prefs(&self) {
        save_prefs(&self.prefs);
    }

    fn pump(&mut self, ctx: &egui::Context) {
        while let Ok(upd) = self.rx.try_recv() {
            self.apply_update(upd);
        }
        self.check_mic_timeout(ctx);
        if let Some(t) = &self.toast {
            if t.at.elapsed() > Duration::from_secs(5) {
                self.toast = None;
            } else {
                ctx.request_repaint_after(Duration::from_millis(250));
            }
        }
    }

    fn apply_update(&mut self, upd: Update) {
        match upd {
            Update::Db { overview, tasks, approvals } => {
                self.ledger_error = None;
                self.overview = overview;
                self.approvals = approvals;
                self.detect_notices(&tasks);
                self.tasks = tasks;
            }
            Update::Health(h) => {
                self.health = h;
            }
            Update::DbErr(e) => {
                self.ledger_error = Some(e);
            }
            Update::Detail { id, result } => {
                match &result {
                    Ok(v) => {
                        self.details.insert(id.clone(), v.clone());
                        self.detail_errs.remove(&id);
                    }
                    Err(e) => {
                        self.detail_errs.insert(id.clone(), e.clone());
                    }
                }
                if self.selected.as_deref() == Some(id.as_str()) {
                    match result {
                        Ok(v) => {
                            self.detail = Some(v);
                            self.detail_err = None;
                        }
                        Err(e) => self.detail_err = Some(e),
                    }
                }
            }
            Update::Settings(result) => {
                self.bridge_ok = Some(result.is_ok());
                match result {
                    Ok(v) => {
                        if let Some(t) = auto_tier_of(&v) {
                            self.auto_tier = t;
                        }
                        self.settings = v;
                    }
                    Err(e) => self.settings = json!({ "ok": false, "error": e }),
                }
            }
            Update::DataClasses(result) => {
                self.bridge_ok = Some(result.is_ok());
                match result {
                    Ok(v) => self.data_classes = v,
                    Err(e) => self.data_classes = json!({ "ok": false, "error": e }),
                }
            }
            Update::Memory(result) => {
                self.bridge_ok = Some(result.is_ok());
                match result {
                    Ok(v) => self.memory = v,
                    Err(e) => self.memory = json!({ "ok": false, "error": e }),
                }
            }
            Update::Permissions(result) => {
                self.bridge_ok = Some(result.is_ok());
                match result {
                    Ok(v) => self.permissions = v,
                    Err(e) => self.permissions = json!({ "ok": false, "error": e }),
                }
            }
            Update::Goals(result) => {
                self.bridge_ok = Some(result.is_ok());
                match result {
                    Ok(v) => self.goals = v,
                    Err(e) => self.goals = json!({ "ok": false, "error": e }),
                }
                if let Some(id) = self.goal_report_wanted.clone() {
                    // 目标变化后顺手刷新正在看的简报。
                    if self.goal_report.as_ref().map(|(rid, _)| rid == &id).unwrap_or(false) {
                        let _ = self.tx.send(Cmd::GoalReport(id));
                    }
                }
            }
            Update::GoalReport { id, result } => {
                self.bridge_ok = Some(result.is_ok());
                self.goal_report_wanted = Some(id.clone());
                self.goal_report = Some((id, result));
            }
            Update::Wake(result) => {
                self.voice_ok = Some(result.is_ok());
                match result {
                    Ok(v) => self.wake = v,
                    Err(e) => self.wake = json!({ "ok": false, "error": e }),
                }
            }
            Update::Voice(result) => {
                self.voice_ok = Some(result.is_ok());
                match result {
                    Ok(v) => self.voice = v,
                    Err(e) => self.voice = json!({ "ok": false, "error": e }),
                }
            }
            Update::Action { label, result } => {
                self.bridge_ok = Some(result.is_ok());
                match result {
                    Ok(v) => {
                        let msg = v
                            .get("message")
                            .and_then(|x| x.as_str())
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| s.to_string())
                            .unwrap_or(label);
                        self.toast_ok(msg);
                    }
                    Err(e) => self.toast_err(format!("{label}失败：{e}")),
                }
            }
            Update::TaskCreated { intent, result } => {
                self.sending = false;
                self.bridge_ok = Some(result.is_ok());
                self.pending_send = None;
                match result {
                    Ok(v) => {
                        let id = v.get("task_id").and_then(|x| x.as_str()).unwrap_or("");
                        if self.input.trim() == intent.trim() {
                            self.input.clear();
                            self.bump_draft();
                        }
                        if id.is_empty() {
                            self.toast_ok("接下来了");
                        } else {
                            self.toast_ok(format!("接下来了：{id}"));
                        }
                    }
                    Err(e) => self.toast_err(format!("没接下来：{e}")),
                }
            }
            Update::StopDone { ok, total } => {
                if total == 0 {
                    self.toast_ok("现在没有正在跑的任务。");
                } else {
                    self.toast_ok(format!(
                        "已叫停 {ok} 件任务（当前这一步跑完就停，子任务和待批单也一并撤掉）。"
                    ));
                }
            }
            Update::SpeakDone { result } => {
                if let Err(e) = result {
                    self.toast_err(format!("语音播报失败：{e}"));
                }
            }
            Update::MicCaptureDone { id } => {
                if let Some(job) = self.mic_job.as_mut() {
                    // 录音自动到 30 秒也会走到这里：把阶段切到转写，15 秒计时开始。
                    if job.id == id && job.stage == MicStage::Recording {
                        job.stage = MicStage::Transcribing;
                        job.transcribe_started = Some(Instant::now());
                    }
                }
            }
            Update::MicDone { id, result } => {
                let current = self.mic_job.as_ref().map(|j| j.id);
                if !mic_done_is_current(current, id) {
                    // 不是最新请求 / 已取消 / 已超时：迟到结果直接丢弃。
                    return;
                }
                let Some(job) = self.mic_job.take() else { return };
                match result {
                    MicResult::Cancelled => {}
                    MicResult::NoSpeech => self.toast_err("没听到有效语音"),
                    MicResult::Err(e) => self.toast_err(format!("语音输入失败：{e}")),
                    MicResult::Text(text) => {
                        let t = text.trim();
                        if t.is_empty() {
                            self.toast_err("没听清，再说一次");
                        } else if !mic_draft_unchanged(self.draft_gen, job.draft_gen) {
                            // 期间用户改过输入框：不覆盖用户文本，只提示识别到了什么。
                            self.toast_ok(format!(
                                "输入框已改动，识别结果没填入：{}",
                                model::truncate_chars(t, 40)
                            ));
                        } else {
                            if self.input.trim().is_empty() {
                                self.input = t.to_string();
                            } else {
                                self.input = format!("{} {}", self.input.trim_end(), t);
                            }
                            self.toast_ok("语音已填入输入框");
                        }
                    }
                }
            }
        }
    }

    fn detect_notices(&mut self, new_tasks: &Value) {
        let arr = new_tasks.as_array().cloned().unwrap_or_default();
        let pending_ids: Vec<(String, String)> = self
            .approvals
            .get("pending")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .map(|x| {
                        (
                            x.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                            x.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();

        if !self.baseline_ready {
            self.known_states.clear();
            for t in &arr {
                let id = t.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if !id.is_empty() {
                    self.known_states.insert(id, state_of(t).to_string());
                }
            }
            for (id, _) in &pending_ids {
                if !id.is_empty() {
                    self.known_approvals.insert(id.clone());
                }
            }
            self.baseline_ready = true;
            return;
        }

        let mut new_notices: Vec<(String, String)> = Vec::new();
        let mut speak_ids: Vec<String> = Vec::new();
        for t in &arr {
            let id = t.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if id.is_empty() {
                continue;
            }
            let st = state_of(t).to_string();
            let old = self.known_states.get(&id).cloned();
            let is_terminal = st == "done" || st == "failed";
            if is_terminal && old.as_deref() != Some(st.as_str()) {
                let intent = t.get("intent").and_then(|v| v.as_str()).unwrap_or("");
                let title = if st == "done" { "任务做完了" } else { "任务失败了" };
                let body = format!("{}（{}）", model::truncate_chars(intent, 70), model::short_id(&id));
                new_notices.push((title.to_string(), body));
                if self.prefs.auto_speak {
                    speak_ids.push(id.clone());
                }
            }
            self.known_states.insert(id, st);
        }
        for (id, title) in &pending_ids {
            if id.is_empty() || self.known_approvals.contains(id) {
                continue;
            }
            self.known_approvals.insert(id.clone());
            let body = if title.is_empty() { format!("审批单 {}", model::short_id(id)) } else { title.clone() };
            new_notices.push(("有新审批等你处理".to_string(), model::truncate_chars(&body, 90)));
        }
        if !new_notices.is_empty() {
            let at = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
            for (title, body) in new_notices {
                self.notices.insert(0, Notice { title, body, at: at.clone(), unread: true });
            }
            self.notices.truncate(100);
            save_notices(&self.notices);
        }
        for id in speak_ids {
            let _ = self.tx.send(Cmd::SpeakTask { id });
        }
    }

    fn open_sheet(&mut self, tab: SheetTab) {
        self.sheet_open = true;
        self.sheet_tab = tab;
        match tab {
            SheetTab::Notices => {
                let mut changed = false;
                for n in &mut self.notices {
                    if n.unread {
                        n.unread = false;
                        changed = true;
                    }
                }
                if changed {
                    save_notices(&self.notices);
                }
                let _ = self.tx.send(Cmd::PollDb);
            }
            SheetTab::Settings => {
                let _ = self.tx.send(Cmd::Settings);
                let _ = self.tx.send(Cmd::DataClasses);
                let _ = self.tx.send(Cmd::Wake);
                let _ = self.tx.send(Cmd::Voice);
            }
            SheetTab::Approvals => {
                let _ = self.tx.send(Cmd::Settings);
                let _ = self.tx.send(Cmd::PollDb);
            }
            SheetTab::Health => {
                let _ = self.tx.send(Cmd::Health);
            }
            SheetTab::Memory => {
                let _ = self.tx.send(Cmd::Memory);
            }
            SheetTab::Permissions => {
                let _ = self.tx.send(Cmd::Permissions);
            }
        }
    }

    fn apply_acts(&mut self, acts: Vec<UiAct>) {
        for act in acts {
            match act {
                UiAct::OpenSheet(tab) | UiAct::SwitchSheet(tab) => self.open_sheet(tab),
                UiAct::CloseSheet => self.sheet_open = false,
                UiAct::ToggleExpand(id) => {
                    if self.expanded.contains(&id) {
                        self.expanded.remove(&id);
                    } else {
                        self.expanded.insert(id.clone());
                        self.stream_sig.clear();
                        if !self.details.contains_key(&id) {
                            self.detail_errs.remove(&id);
                            let _ = self.tx.send(Cmd::LoadDetail { id });
                        }
                    }
                }
                UiAct::ToggleGoals => self.goals_open = !self.goals_open,
                UiAct::ToggleOpts => self.opts_open = !self.opts_open,
                UiAct::MoreHistory => {
                    self.history_limit = (self.history_limit + 30).min(200);
                }
                UiAct::Goto(nav) => self.goto(nav),
                UiAct::SelectTask(id) => {
                    self.selected = Some(id.clone());
                    self.detail = None;
                    self.detail_err = None;
                    let _ = self.tx.send(Cmd::LoadDetail { id });
                }
                UiAct::RefreshAll => {
                    let _ = self.tx.send(Cmd::RefreshAll);
                }
                UiAct::LoadDetail(id) => {
                    let _ = self.tx.send(Cmd::LoadDetail { id });
                }
                UiAct::SpeakTask(id) => {
                    let _ = self.tx.send(Cmd::SpeakTask { id });
                }
                UiAct::CancelTask(id) => {
                    let _ = self.tx.send(Cmd::CancelTask { id });
                    self.toast_ok("正在叫停…");
                }
                UiAct::Decide { id, decision } => {
                    let _ = self.tx.send(Cmd::DecideApproval { id, decision });
                }
                UiAct::Feedback { task_id, verdict } => {
                    let _ = self.tx.send(Cmd::Feedback { task_id, verdict });
                }
                UiAct::SavePrefs => self.save_prefs(),
                UiAct::PostAutoTier(n) => {
                    self.auto_tier = n;
                    let _ = self.tx.send(Cmd::PostSettings { auto_approve_max_tier: n });
                }
                UiAct::PostDataClass { key, mode } => {
                    let _ = self.tx.send(Cmd::PostDataClasses(json!({ "data_classes": { key: mode } })));
                }
                UiAct::DeleteMemory(id) => {
                    self.confirm_delete = None;
                    let _ = self.tx.send(Cmd::DeleteMemory(id));
                }
                UiAct::ConfirmDelete(id) => self.confirm_delete = Some(id),
                UiAct::CancelDelete => self.confirm_delete = None,
                UiAct::CreateGoal => {
                    let title = self.goal_title.trim().to_string();
                    if title.is_empty() {
                        self.toast_err("先写目标标题");
                        continue;
                    }
                    let milestones: Vec<String> = self
                        .goal_milestones
                        .split(['\n', ',', '，', ';', '；'])
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect();
                    self.goal_title.clear();
                    self.goal_milestones.clear();
                    let _ = self.tx.send(Cmd::CreateGoal { title, milestones });
                }
                UiAct::GoalReport(id) => {
                    self.goal_report_wanted = Some(id.clone());
                    let _ = self.tx.send(Cmd::GoalReport(id));
                }
                UiAct::ToggleMilestone { goal_id, milestone_id, done } => {
                    let _ = self.tx.send(Cmd::UpdateGoal(json!({
                        "id": goal_id,
                        "milestoneId": milestone_id,
                        "milestoneDone": done,
                    })));
                }
                UiAct::WakeConfig { enabled, barge_in } => {
                    let _ = self.tx.send(Cmd::WakeConfig { enabled, barge_in });
                }
                UiAct::TestSpeak => {
                    self.toast_ok("正在合成并播放测试语音…");
                    let _ = self.tx.send(Cmd::Speak { text: "你好，我是 Charlie，语音播报正常。".into() });
                }
                UiAct::ClearNotices => {
                    self.notices.clear();
                    save_notices(&self.notices);
                }
                UiAct::DismissToast => self.toast = None,
            }
        }
    }

    fn dispatch_task(&mut self, intent: String, workspace: String) {
        self.sending = true;
        self.pending_send = Some(intent.clone());
        let profile = self.prefs.profile.clone();
        let _ = self.tx.send(Cmd::CreateTask { intent, workspace, profile });
    }

    fn try_send_input(&mut self) {
        let text = self.input.trim().to_string();
        if text.is_empty() || self.sending {
            return;
        }
        if model::is_stop_command(&text) {
            self.input.clear();
            self.bump_draft();
            let ids = self.active_task_ids();
            let _ = self.tx.send(Cmd::StopAll { ids });
            return;
        }
        let ws = self.prefs.workspace.trim().to_string();
        if ws.is_empty() {
            let home = db::home_dir().to_string_lossy().to_string();
            match model::resolve_workspace_intent(&text, &home) {
                WorkspaceIntent::NeedsInput(reason) => {
                    self.toast_err(format!("需要你补充文件夹：{reason}"));
                    return;
                }
                WorkspaceIntent::Use(p) => {
                    self.pending_ws = Some(PendingWs {
                        intent: text,
                        workspace: p,
                        reason: "从这句话里认出文件夹".to_string(),
                    });
                    return;
                }
                WorkspaceIntent::None => {}
            }
        }
        self.dispatch_task(text, ws);
    }

    /// 点「说话」：开始录音；录音中再点：停止并转文字；Esc 取消录音/识别。
    /// 全局单飞；停止键连点只会有一次录音/一次结果。
    fn toggle_mic(&mut self, ctx: &egui::Context) {
        if let Some(job) = self.mic_job.as_mut() {
            if job.stage == MicStage::Recording {
                job.stop.store(true, Ordering::SeqCst);
                job.stage = MicStage::Transcribing;
                job.transcribe_started = Some(Instant::now());
                ctx.request_repaint();
            }
            // 识别中再点不重启、不重复发请求（按钮此时也是禁用状态）。
            return;
        }
        self.bump_draft();
        self.mic_seq = self.mic_seq.wrapping_add(1);
        let id = self.mic_seq;
        let draft_gen = self.draft_gen;
        let stop = Arc::new(AtomicBool::new(false));
        let cancel = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        let cancel_thread = cancel.clone();
        let tx = self.upd_tx.clone();
        let ctx_thread = ctx.clone();
        let spawned = std::thread::Builder::new()
            .name("charlie-mic".into())
            .spawn(move || {
                let wav = mic::record_wav(&stop_thread);
                send_upd(&tx, &ctx_thread, Update::MicCaptureDone { id });
                let result = match wav {
                    Err(e) => MicResult::Err(e),
                    Ok(wav) => {
                        if cancel_thread.load(Ordering::SeqCst) {
                            MicResult::Cancelled
                        } else if wav.len() < 44 + 4000 {
                            MicResult::Err("录音太短，没听清".to_string())
                        } else if !mic::wav_has_speech(&wav, mic::SPEECH_GATE_DBFS) {
                            // 能量门：底噪/静音不上传转写。
                            MicResult::NoSpeech
                        } else {
                            // 临时 WAV 只落系统 temp，转写后立即删除（成功失败都删）。
                            let temp = mic::write_temp_wav(id, &wav).ok();
                            let res = api::voice_transcript(&wav);
                            if let Some(p) = &temp {
                                mic::remove_temp_wav(p);
                            }
                            if cancel_thread.load(Ordering::SeqCst) {
                                MicResult::Cancelled
                            } else {
                                match res {
                                    Ok(text) => MicResult::Text(text),
                                    Err(e) => MicResult::Err(e),
                                }
                            }
                        }
                    }
                };
                send_upd(&tx, &ctx_thread, Update::MicDone { id, result });
            });
        match spawned {
            Ok(_) => {
                self.mic_job = Some(MicJob {
                    id,
                    draft_gen,
                    stop,
                    cancel,
                    stage: MicStage::Recording,
                    started: Instant::now(),
                    transcribe_started: None,
                });
                ctx.request_repaint();
            }
            Err(e) => self.toast_err(format!("开录音线程失败：{e}")),
        }
    }

    fn cancel_mic(&mut self, ctx: &egui::Context) {
        let Some(job) = self.mic_job.take() else { return };
        job.stop.store(true, Ordering::SeqCst);
        job.cancel.store(true, Ordering::SeqCst);
        match job.stage {
            MicStage::Recording => self.toast_ok("已取消录音"),
            MicStage::Transcribing => self.toast_ok("已取消识别"),
        }
        ctx.request_repaint();
    }

    fn check_mic_timeout(&mut self, ctx: &egui::Context) {
        if let Some(job) = &self.mic_job {
            let due = job.stage == MicStage::Transcribing
                && mic_timed_out(job.transcribe_started, Instant::now(), MIC_TRANSCRIBE_TIMEOUT);
            if due {
                let job = self.mic_job.take().unwrap();
                // 置取消标记并释放单飞；远端请求不强行中止，迟到结果按 request id 丢弃。
                job.stop.store(true, Ordering::SeqCst);
                job.cancel.store(true, Ordering::SeqCst);
                self.toast_err("转写超时");
                ctx.request_repaint();
                return;
            }
            ctx.request_repaint_after(Duration::from_millis(250));
        }
    }
}

// ══════════════════ 后台线程 ══════════════════

fn spawn_worker(ctx: egui::Context) -> (Sender<Cmd>, Sender<Update>, Receiver<Update>) {
    let (tx_cmd, rx_cmd) = mpsc::channel::<Cmd>();
    let (tx_upd, rx_upd) = mpsc::channel::<Update>();
    let tx_worker = tx_upd.clone();
    std::thread::spawn(move || {
        handle_cmd(Cmd::RefreshAll, &tx_worker, &ctx);
        let mut last_db = Instant::now() - Duration::from_secs(10);
        let mut last_health = Instant::now() - Duration::from_secs(40);
        let mut last_cleanup = Instant::now();
        let mut last_db_sig = String::new();
        loop {
            match rx_cmd.recv_timeout(Duration::from_millis(250)) {
                Ok(cmd) => {
                    let mut force_db = handle_cmd(cmd, &tx_worker, &ctx);
                    while let Ok(c2) = rx_cmd.try_recv() {
                        force_db |= handle_cmd(c2, &tx_worker, &ctx);
                    }
                    if force_db {
                        poll_db(&tx_worker, &ctx, &mut last_db_sig);
                        last_db = Instant::now();
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
            if last_db.elapsed() >= Duration::from_millis(4000) {
                poll_db(&tx_worker, &ctx, &mut last_db_sig);
                last_db = Instant::now();
            }
            if last_health.elapsed() >= Duration::from_secs(30) {
                send_health(&tx_worker, &ctx);
                last_health = Instant::now();
            }
            if last_cleanup.elapsed() >= Duration::from_secs(3600) {
                let _ = mic::cleanup_stale_temp_wavs(mic::STALE_TEMP_WAV_AGE);
                last_cleanup = Instant::now();
            }
        }
    });
    (tx_cmd, tx_upd, rx_upd)
}

fn send_upd(tx: &Sender<Update>, ctx: &egui::Context, u: Update) {
    let _ = tx.send(u);
    ctx.request_repaint();
}

fn api_ok(r: Result<Value, String>) -> Result<Value, String> {
    match r {
        Ok(v) => {
            if v.get("ok").and_then(|x| x.as_bool()) == Some(false) {
                let msg = v
                    .get("message")
                    .or_else(|| v.get("error"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("操作没成功");
                Err(msg.to_string())
            } else {
                Ok(v)
            }
        }
        Err(e) => Err(e),
    }
}

fn send_settings(tx: &Sender<Update>, ctx: &egui::Context) {
    send_upd(tx, ctx, Update::Settings(api_ok(api::get_settings())));
}

fn send_data_classes(tx: &Sender<Update>, ctx: &egui::Context) {
    send_upd(tx, ctx, Update::DataClasses(api_ok(api::get_data_classes())));
}

fn send_memory(tx: &Sender<Update>, ctx: &egui::Context) {
    send_upd(tx, ctx, Update::Memory(api_ok(api::get_memory())));
}

fn send_permissions(tx: &Sender<Update>, ctx: &egui::Context) {
    send_upd(tx, ctx, Update::Permissions(api_ok(api::get_permissions())));
}

fn send_goals(tx: &Sender<Update>, ctx: &egui::Context) {
    send_upd(tx, ctx, Update::Goals(api_ok(api::get_goals())));
}

fn send_wake(tx: &Sender<Update>, ctx: &egui::Context) {
    send_upd(tx, ctx, Update::Wake(api_ok(api::wake_status())));
}

fn send_voice(tx: &Sender<Update>, ctx: &egui::Context) {
    send_upd(tx, ctx, Update::Voice(api_ok(api::voice_status())));
}

fn poll_db(tx: &Sender<Update>, ctx: &egui::Context, last_sig: &mut String) {
    match db::Db::open() {
        Ok(d) => {
            let overview = d.overview();
            let tasks = Value::Array(d.task_list(200));
            let approvals = d.approvals();
            let sig = serde_json::to_string(&(&overview, &tasks, &approvals)).unwrap_or_default();
            if sig == *last_sig {
                return;
            }
            *last_sig = sig;
            send_upd(tx, ctx, Update::Db { overview, tasks, approvals });
        }
        Err(e) => {
            let sig = format!("ERR:{e}");
            if sig == *last_sig {
                return;
            }
            *last_sig = sig;
            send_upd(tx, ctx, Update::DbErr(e));
        }
    }
}

fn send_health(tx: &Sender<Update>, ctx: &egui::Context) {
    match db::Db::open() {
        Ok(d) => send_upd(tx, ctx, Update::Health(d.health())),
        Err(_) => {}
    }
}

fn conclusion_of(detail: &Value) -> String {
    let direct = detail.get("conclusion").and_then(|v| v.as_str()).map(|s| s.trim().to_string());
    if let Some(s) = direct {
        if !s.is_empty() {
            return s;
        }
    }
    if let Some(events) = detail.get("events").and_then(|v| v.as_array()) {
        for ev in events {
            if ev.get("type").and_then(|v| v.as_str()) == Some("worker_conclusion") {
                if let Some(t) = ev
                    .get("payload")
                    .and_then(|p| p.get("text"))
                    .and_then(|t| t.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                {
                    return t.to_string();
                }
            }
        }
    }
    "做完了。".to_string()
}

fn handle_cmd(cmd: Cmd, tx: &Sender<Update>, ctx: &egui::Context) -> bool {
    match cmd {
        Cmd::RefreshAll => {
            send_settings(tx, ctx);
            send_data_classes(tx, ctx);
            send_memory(tx, ctx);
            send_permissions(tx, ctx);
            send_goals(tx, ctx);
            send_wake(tx, ctx);
            send_voice(tx, ctx);
            send_health(tx, ctx);
            true
        }
        Cmd::Health => {
            send_health(tx, ctx);
            false
        }
        Cmd::PollDb => true,
        Cmd::LoadDetail { id } => {
            let r = db::Db::open()
                .and_then(|d| d.task_detail(&id).ok_or_else(|| "账本里没有这条任务".to_string()));
            send_upd(tx, ctx, Update::Detail { id, result: r });
            false
        }
        Cmd::CreateTask { intent, workspace, profile } => {
            let r = api_ok(api::create_task(&intent, &workspace, &profile));
            let ok = r.is_ok();
            send_upd(tx, ctx, Update::TaskCreated { intent, result: r });
            ok
        }
        Cmd::CancelTask { id } => {
            let r = api_ok(api::cancel_task(&id, "user_stop"));
            send_upd(tx, ctx, Update::Action { label: "已叫停任务".into(), result: r });
            true
        }
        Cmd::StopAll { ids } => {
            if ids.is_empty() {
                send_upd(tx, ctx, Update::StopDone { ok: 0, total: 0 });
                return false;
            }
            let total = ids.len();
            let mut ok = 0usize;
            for id in &ids {
                if api_ok(api::cancel_task(id, "user_stop")).is_ok() {
                    ok += 1;
                }
            }
            send_upd(tx, ctx, Update::StopDone { ok, total });
            true
        }
        Cmd::DecideApproval { id, decision } => {
            let r = api_ok(api::decide_approval(&id, &decision));
            let label = if decision == "approved" { "已同意" } else { "已拒绝" };
            send_upd(tx, ctx, Update::Action { label: label.into(), result: r });
            true
        }
        Cmd::Feedback { task_id, verdict } => {
            let r = api_ok(api::feedback(&task_id, &verdict, ""));
            send_upd(tx, ctx, Update::Action { label: "已记下反馈".into(), result: r });
            false
        }
        Cmd::PostSettings { auto_approve_max_tier } => {
            let r = api_ok(api::post_settings(&json!({ "auto_approve_max_tier": auto_approve_max_tier })));
            send_upd(tx, ctx, Update::Action { label: "自动同意档位已保存".into(), result: r });
            send_settings(tx, ctx);
            false
        }
        Cmd::PostDataClasses(payload) => {
            let r = api_ok(api::post_data_classes(&payload));
            send_upd(tx, ctx, Update::Action { label: "数据开关已保存".into(), result: r });
            send_data_classes(tx, ctx);
            false
        }
        Cmd::Memory => {
            send_memory(tx, ctx);
            false
        }
        Cmd::DeleteMemory(id) => {
            let r = api_ok(api::delete_memory(&id));
            send_upd(tx, ctx, Update::Action { label: "已删除记忆".into(), result: r });
            send_memory(tx, ctx);
            false
        }
        Cmd::Permissions => {
            send_permissions(tx, ctx);
            false
        }
        Cmd::Goals => {
            send_goals(tx, ctx);
            false
        }
        Cmd::CreateGoal { title, milestones } => {
            let r = api_ok(api::create_goal(&title, &milestones));
            send_upd(tx, ctx, Update::Action { label: "目标已建".into(), result: r });
            send_goals(tx, ctx);
            false
        }
        Cmd::UpdateGoal(payload) => {
            let r = api_ok(api::update_goal(&payload));
            send_upd(tx, ctx, Update::Action { label: "目标已更新".into(), result: r });
            send_goals(tx, ctx);
            false
        }
        Cmd::GoalReport(id) => {
            let r = api_ok(api::goal_report(&id));
            send_upd(tx, ctx, Update::GoalReport { id, result: r });
            false
        }
        Cmd::WakeConfig { enabled, barge_in } => {
            let r = api_ok(api::wake_config(enabled, barge_in));
            if r.is_err() {
                send_upd(tx, ctx, Update::Action { label: "改唤醒设置".into(), result: r });
            }
            send_wake(tx, ctx);
            false
        }
        Cmd::SpeakTask { id } => {
            let tx2 = tx.clone();
            let ctx2 = ctx.clone();
            std::thread::spawn(move || {
                let text = db::Db::open()
                    .ok()
                    .and_then(|d| d.task_detail(&id))
                    .map(|d| conclusion_of(&d))
                    .unwrap_or_else(|| "做完了。".to_string());
                let clean: String = text.trim().chars().take(400).collect();
                let result = api::voice_speech(&clean).and_then(|b64| voice::play_base64(&b64));
                send_upd(&tx2, &ctx2, Update::SpeakDone { result });
            });
            false
        }
        Cmd::Speak { text } => {
            let tx2 = tx.clone();
            let ctx2 = ctx.clone();
            std::thread::spawn(move || {
                let clean: String = text.trim().chars().take(400).collect();
                let result = if clean.is_empty() {
                    Ok(())
                } else {
                    api::voice_speech(&clean).and_then(|b64| voice::play_base64(&b64))
                };
                send_upd(&tx2, &ctx2, Update::SpeakDone { result });
            });
            false
        }
        Cmd::Settings => {
            send_settings(tx, ctx);
            false
        }
        Cmd::DataClasses => {
            send_data_classes(tx, ctx);
            false
        }
        Cmd::Wake => {
            send_wake(tx, ctx);
            false
        }
        Cmd::Voice => {
            send_voice(tx, ctx);
            false
        }
    }
}

// ══════════════════ 本机持久化 ══════════════════

fn prefs_path() -> std::path::PathBuf {
    db::ui_state_dir().join("prefs.json")
}

fn notices_path() -> std::path::PathBuf {
    db::ui_state_dir().join("notices.json")
}

fn load_prefs() -> UiPrefs {
    std::fs::read_to_string(prefs_path())
        .ok()
        .and_then(|s| serde_json::from_str::<UiPrefs>(&s).ok())
        .unwrap_or_default()
}

fn save_prefs(prefs: &UiPrefs) {
    let path = prefs_path();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(s) = serde_json::to_string_pretty(prefs) {
        let _ = std::fs::write(path, s);
    }
}

fn load_notices() -> Vec<Notice> {
    std::fs::read_to_string(notices_path())
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<Notice>>(&s).ok())
        .unwrap_or_default()
}

fn save_notices(notices: &[Notice]) {
    let path = notices_path();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(s) = serde_json::to_string_pretty(notices) {
        let _ = std::fs::write(path, s);
    }
}

// ══════════════════ 小的取值函数 ══════════════════

fn state_of(task: &Value) -> &str {
    task.get("state").and_then(|v| v.as_str()).unwrap_or("")
}

fn auto_tier_of(v: &Value) -> Option<i64> {
    for path in [
        v.get("auto_approve_max_tier"),
        v.get("gate").and_then(|g| g.get("auto_approve_max_tier")),
        v.get("settings").and_then(|s| s.get("auto_approve_max_tier")),
        v.get("approvals").and_then(|s| s.get("auto_approve_max_tier")),
    ] {
        if let Some(n) = path.and_then(|x| x.as_i64()) {
            return Some(n);
        }
    }
    None
}

fn counts_sum(counts: Option<&Value>, wanted: &[&str]) -> i64 {
    counts
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|row| {
                    let st = row.get("state").and_then(|v| v.as_str()).unwrap_or("");
                    wanted.contains(&st)
                })
                .filter_map(|row| row.get("c").and_then(|v| v.as_i64()))
                .sum()
        })
        .unwrap_or(0)
}

fn compact_json(v: Option<&Value>, max: usize) -> String {
    match v {
        None | Some(Value::Null) => "—".to_string(),
        Some(Value::String(s)) => model::truncate_chars(s, max),
        Some(other) => model::truncate_chars(&serde_json::to_string(other).unwrap_or_default(), max),
    }
}

fn pretty_json(v: &Value, max: usize) -> String {
    let s = match v {
        Value::String(s) => s.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    };
    model::truncate_chars(&s, max)
}

fn s_of(v: &Value, k: &str) -> String {
    v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string()
}

fn i_of(v: &Value, k: &str) -> i64 {
    v.get(k).and_then(|x| x.as_i64()).unwrap_or(0)
}

fn bool_of(v: &Value, k: &str) -> bool {
    v.get(k).and_then(|x| x.as_bool()).unwrap_or(false) || v.get(k).and_then(|x| x.as_i64()) == Some(1)
}

// ══════════════════ 画界面 ══════════════════

impl eframe::App for CharlieApp {
    fn logic(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.pump(ctx);
        // 托盘/热键/第二实例唤出：窗口隐藏时也走这里（eframe 的 logic-only 通道）。
        if system::take_show_request() {
            ctx.send_viewport_cmd(egui::ViewportCommand::Visible(true));
            ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
            ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
            system::bring_main_to_front();
        }
        // 关窗只藏到托盘，进程继续在后台；退出走托盘菜单。
        if ctx.input(|i| i.viewport().close_requested()) {
            ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
            ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false));
        }
    }

    fn ui(&mut self, ui: &mut Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();

        egui::Panel::top("header")
            .resizable(false)
            .frame(Frame::new().fill(theme::SIDEBAR).inner_margin(Margin::symmetric(16, 10)))
            .show(ui, |ui| self.chat_header_ui(ui));

        if self.sheet_open {
            egui::Panel::right("sheet")
                .default_size(560.0)
                .min_size(400.0)
                .max_size(780.0)
                .resizable(true)
                .frame(Frame::new().fill(theme::BG).inner_margin(Margin::symmetric(14, 12)))
                .show(ui, |ui| self.sheet_ui(ui));
        }

        egui::Panel::bottom("composer")
            .resizable(false)
            .show_separator_line(false)
            .frame(Frame::new().fill(theme::BG).inner_margin(Margin::symmetric(18, 12)))
            .show(ui, |ui| self.chat_composer_ui(ui));

        egui::CentralPanel::default()
            .frame(Frame::new().fill(theme::BG).inner_margin(Margin::symmetric(18, 12)))
            .show(ui, |ui| self.chat_stream_ui(ui));

        self.toast_ui(&ctx);
    }
}

impl CharlieApp {
    fn nav_ui(&mut self, ui: &mut Ui) {
        ui.horizontal(|ui| {
            let (rect, _) = ui.allocate_exact_size(Vec2::new(34.0, 34.0), Sense::hover());
            ui.painter().rect_filled(rect, 10.0, theme::BLUE);
            ui.painter().text(
                rect.center(),
                Align2::CENTER_CENTER,
                "C",
                FontId::new(19.0, FontFamily::Proportional),
                theme::BG,
            );
            ui.vertical(|ui| {
                ui.add_space(-2.0);
                ui.label(RichText::new("Charlie").size(18.0).strong().color(TEXT));
                ui.label(
                    RichText::new(format!("本机助手 v{}", model::APP_VERSION))
                        .size(11.0)
                        .color(theme::FAINT),
                );
            });
        });
        ui.add_space(16.0);

        let pending = self.pending_count().max(0) as usize;
        let unread = self.unread_count();
        let mut clicked: Option<Nav> = None;
        for nav in Nav::ALL {
            let badge = match nav {
                Nav::Approvals => pending,
                Nav::Notices => unread,
                _ => 0,
            };
            if nav_item(ui, nav.label(), badge, self.nav == nav) {
                clicked = Some(nav);
            }
        }
        if let Some(nav) = clicked {
            self.goto(nav);
        }

        // 侧栏底部状态
        ui.with_layout(Layout::bottom_up(Align::Min), |ui| {
            ui.label(
                RichText::new("Rust + egui 原生界面")
                    .size(11.0)
                    .color(theme::FAINT),
            );
            let ledger_ok = self.ledger_error.is_none();
            let (dot, txt) = if ledger_ok {
                (theme::GREEN, "账本 正常")
            } else {
                (theme::RED, "账本 读不到")
            };
            status_dot(ui, dot, txt);
            let (dot, txt) = match self.voice_ok {
                Some(true) => (theme::GREEN, "语音桥 8799 正常"),
                Some(false) => (theme::RED, "语音桥 8799 断开"),
                None => (theme::FAINT, "语音桥 8799 待检测"),
            };
            status_dot(ui, dot, txt);
            let (dot, txt) = match self.bridge_ok {
                Some(true) => (theme::GREEN, "网关 18789 正常"),
                Some(false) => (theme::RED, "网关 18789 断开"),
                None => (theme::FAINT, "网关 18789 待检测"),
            };
            status_dot(ui, dot, txt);
            if let Some(err) = &self.ledger_error {
                ui.label(RichText::new(model::truncate_chars(err, 52)).size(10.5).color(theme::RED));
            }
        });
    }

    fn main_ui(&mut self, ui: &mut Ui) {
        let mut acts: Vec<UiAct> = Vec::new();
        ui.horizontal(|ui| {
            ui.vertical(|ui| {
                ui.label(RichText::new(self.nav.title()).size(24.0).strong().color(TEXT));
                ui.label(RichText::new(self.nav.subtitle()).size(12.5).color(theme::DIM));
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if ui
                    .add(Button::new(RichText::new("刷新").size(12.5).color(TEXT)).corner_radius(8.0))
                    .clicked()
                {
                    acts.push(UiAct::RefreshAll);
                }
            });
        });
        ui.add_space(12.0);

        // 顶部 4 个指标卡
        let active = self.active_count();
        let pending = self.pending_count();
        let spend_today = self.overview.get("spendToday").and_then(|v| v.as_i64()).unwrap_or(0);
        let mem = self.memory_count();
        let goals = self.goals_count();
        if ui.available_width() >= 780.0 {
            ui.columns(4, |cols| {
                stat_card(&mut cols[0], "进行中任务", &active.to_string(), "排队 / 在跑 / 等批准 / 暂停", theme::BLUE);
                stat_card(&mut cols[1], "待审批", &pending.to_string(), "需要你点头的动作", if pending > 0 { theme::AMBER } else { theme::GREEN });
                stat_card(&mut cols[2], "今日花费", &model::fmt_tokens(spend_today), "token（UTC 口径）", theme::PURPLE);
                stat_card(&mut cols[3], "记忆 / 目标", &format!("{mem} / {goals}"), "可删除记忆 · 长期目标", theme::GREEN);
            });
        } else {
            ui.columns(2, |cols| {
                stat_card(&mut cols[0], "进行中任务", &active.to_string(), "排队 / 在跑 / 等批准 / 暂停", theme::BLUE);
                stat_card(&mut cols[1], "待审批", &pending.to_string(), "需要你点头的动作", if pending > 0 { theme::AMBER } else { theme::GREEN });
            });
            ui.add_space(4.0);
            ui.columns(2, |cols| {
                stat_card(&mut cols[0], "今日花费", &model::fmt_tokens(spend_today), "token（UTC 口径）", theme::PURPLE);
                stat_card(&mut cols[1], "记忆 / 目标", &format!("{mem} / {goals}"), "可删除记忆 · 长期目标", theme::GREEN);
            });
        }
        ui.add_space(12.0);

        match self.nav {
            Nav::Chat => self.chat_ui(ui),
            Nav::Approvals => self.approvals_ui(ui),
            Nav::Notices => self.notices_ui(ui),
            Nav::Health => self.health_ui(ui),
            Nav::Goals => self.goals_ui(ui),
            Nav::Memory => self.memory_ui(ui),
            Nav::Permissions => self.permissions_ui(ui),
            Nav::Settings => self.settings_ui(ui),
        }
        self.apply_acts(acts);
    }

    fn chat_ui(&mut self, ui: &mut Ui) {
        let mut acts: Vec<UiAct> = Vec::new();
        let tasks = self.tasks.as_array().cloned().unwrap_or_default();
        let selected = self.selected.clone();

        if tasks.is_empty() {
            ui.add_space(36.0);
            ui.vertical_centered(|ui| {
                ui.label(RichText::new("有什么要办的？").size(22.0).strong().color(TEXT));
                ui.add_space(4.0);
                ui.label(
                    RichText::new("在下面说一句，Charlie 在本机账本里记下并派给工人。")
                        .size(13.5)
                        .color(theme::DIM),
                );
                ui.add_space(16.0);
                ui.horizontal_wrapped(|ui| {
                    for sample in ["看下现在有哪些任务在跑", "整理一下桌面的文件", "查一下北京的天气"] {
                        if ui
                            .add(
                                Button::new(RichText::new(sample).size(12.5).color(theme::DIM))
                                    .fill(PANEL2)
                                    .stroke(Stroke::new(1.0, BORDER))
                                    .corner_radius(16.0),
                            )
                            .clicked()
                        {
                            self.input = sample.to_string();
                            self.bump_draft();
                        }
                    }
                });
            });
        }

        ScrollArea::vertical()
            .id_salt("chat-list")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                if !tasks.is_empty() {
                    ui.label(
                        RichText::new(format!("最近 {} 条任务（点一条看右侧详情）", tasks.len()))
                            .size(11.5)
                            .color(theme::FAINT),
                    );
                    ui.add_space(2.0);
                }
                for t in &tasks {
                    let id = s_of(t, "id");
                    let st = state_of(t);
                    let is_sel = selected.as_deref() == Some(id.as_str());
                    let intent = s_of(t, "intent");
                    let created = model::fmt_time(&s_of(t, "createdAt"));
                    let updated = model::fmt_time(&s_of(t, "updatedAt"));
                    let steps = i_of(t, "steps");
                    let bad = i_of(t, "badSteps");
                    let spent = i_of(t, "spentTokens");
                    let profile = s_of(t, "profile");

                    let frame = if is_sel {
                        Frame::new()
                            .fill(PANEL2)
                            .stroke(Stroke::new(1.0, theme::BLUE.gamma_multiply(0.8)))
                            .corner_radius(12.0)
                            .inner_margin(12)
                    } else {
                        theme::card()
                    };
                    let resp = frame
                        .show(ui, |ui| {
                            ui.set_min_width(ui.available_width());
                            ui.horizontal(|ui| {
                                theme::pill(ui, theme::state_label(st), theme::state_color(st));
                                ui.label(
                                    RichText::new(model::short_id(&id))
                                        .size(11.5)
                                        .color(theme::FAINT)
                                        .family(FontFamily::Monospace),
                                );
                                if !profile.is_empty() {
                                    theme::pill(ui, &profile_label(&profile), theme::DIM);
                                }
                                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                    ui.label(RichText::new(&created).size(11.5).color(theme::FAINT));
                                });
                            });
                            ui.add_space(2.0);
                            ui.label(RichText::new(model::truncate_chars(&intent, 160)).size(14.0).color(TEXT));
                            ui.add_space(2.0);
                            ui.horizontal(|ui| {
                                let meta = if bad > 0 {
                                    format!("步骤 {steps} · 异常 {bad} · {} · 更新 {updated}", model::fmt_tokens(spent))
                                } else {
                                    format!("步骤 {steps} · {} · 更新 {updated}", model::fmt_tokens(spent))
                                };
                                ui.label(RichText::new(meta).size(11.5).color(theme::DIM));
                            });
                        })
                        .response;
                    let click = ui.interact(
                        resp.rect,
                        ui.make_persistent_id(("task-card", id.as_str())),
                        Sense::click(),
                    );
                    if click.hovered() && !is_sel {
                        ui.painter().rect_stroke(
                            resp.rect,
                            12.0,
                            Stroke::new(1.0, theme::BLUE.gamma_multiply(0.5)),
                            egui::StrokeKind::Inside,
                        );
                    }
                    if click.hovered() {
                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                    }
                    click.widget_info(|| {
                        egui::WidgetInfo::labeled(
                            egui::Role::Button,
                            true,
                            format!(
                                "{}：{}",
                                theme::state_label(st),
                                model::truncate_chars(&intent, 40)
                            ),
                        )
                    });
                    if click.clicked() {
                        acts.push(UiAct::SelectTask(id));
                    }
                }
            });

        self.apply_acts(acts);
    }

    fn composer_ui(&mut self, ui: &mut Ui) {
        if let Some(ws) = &self.pending_ws {
            let mut use_it = false;
            let mut plain = false;
            let mut cancel = false;
            Frame::new()
                .fill(theme::PANEL2)
                .stroke(Stroke::new(1.0, theme::BLUE.gamma_multiply(0.6)))
                .corner_radius(10.0)
                .inner_margin(Margin::symmetric(12, 8))
                .show(ui, |ui| {
                    ui.horizontal_wrapped(|ui| {
                        ui.label(
                            RichText::new(format!("{}：{}", ws.reason, ws.workspace))
                                .size(12.5)
                                .color(TEXT),
                        );
                        if ui.button("用这个文件夹").clicked() {
                            use_it = true;
                        }
                        if ui.button("按纯问答发出").clicked() {
                            plain = true;
                        }
                        if ui.button("取消").clicked() {
                            cancel = true;
                        }
                    });
                });
            ui.add_space(4.0);
            if use_it {
                if let Some(p) = self.pending_ws.take() {
                    self.prefs.workspace = p.workspace.clone();
                    self.save_prefs();
                    self.dispatch_task(p.intent, p.workspace);
                }
            } else if plain {
                if let Some(p) = self.pending_ws.take() {
                    self.dispatch_task(p.intent, String::new());
                }
            } else if cancel {
                self.pending_ws = None;
            }
        }
        let frame = Frame::new()
            .fill(theme::PANEL)
            .stroke(Stroke::new(1.0, BORDER))
            .corner_radius(14.0)
            .inner_margin(12);
        let mut send_clicked = false;
        let mut stop_clicked = false;
        let mut enter_pressed = false;
        let mut prefs_changed = false;
        frame.show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            let input_resp = ui.add(
                TextEdit::multiline(&mut self.input)
                    .id_salt("composer-input")
                    .hint_text("给 Charlie 派活…（Enter 发送，Shift+Enter 换行；输入「急停」可叫停全部在跑任务）")
                    .desired_rows(2)
                    .desired_width(f32::INFINITY)
                    .frame(
                        Frame::new()
                            .fill(theme::INPUT)
                            .stroke(Stroke::new(1.0, BORDER))
                            .corner_radius(9.0)
                            .inner_margin(Margin::symmetric(10, 8)),
                    ),
            );
            enter_pressed = input_resp.has_focus()
                && ui.input(|i| i.key_pressed(egui::Key::Enter) && !i.modifiers.shift && !i.modifiers.ctrl);
            ui.add_space(2.0);
            ui.horizontal(|ui| {
                if ui
                    .add(
                        Button::new(RichText::new("急停").size(12.5).color(theme::RED))
                            .fill(Color32::from_rgb(48, 25, 28))
                            .stroke(Stroke::new(1.0, theme::RED.gamma_multiply(0.6)))
                            .corner_radius(8.0),
                    )
                    .clicked()
                {
                    stop_clicked = true;
                }
                let ws_resp = ui.add(
                    TextEdit::singleline(&mut self.prefs.workspace)
                        .id_salt("composer-workspace")
                        .hint_text("工作区路径（可留空）")
                        .desired_width(240.0)
                        .frame(
                            Frame::new()
                                .fill(theme::INPUT)
                                .stroke(Stroke::new(1.0, BORDER))
                                .corner_radius(8.0)
                                .inner_margin(Margin::symmetric(8, 5)),
                        ),
                );
                if ws_resp.changed() {
                    prefs_changed = true;
                }
                ComboBox::from_id_salt("composer-profile")
                    .width(104.0)
                    .selected_text(profile_label(&self.prefs.profile))
                    .show_ui(ui, |ui| {
                        for (val, label) in [("cheap", "省钱"), ("balanced", "均衡"), ("strong", "认真")] {
                            if ui.selectable_value(&mut self.prefs.profile, val.to_string(), label).changed() {
                                prefs_changed = true;
                            }
                        }
                    });
                if ui.checkbox(&mut self.prefs.auto_speak, "自动朗读").changed() {
                    prefs_changed = true;
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let send_label = if self.sending { "发送中…" } else { "发送" };
                    if ui
                        .add_enabled(
                            !self.sending,
                            Button::new(RichText::new(send_label).size(13.0).strong().color(theme::BG))
                                .fill(theme::BLUE)
                                .stroke(Stroke::NONE)
                                .corner_radius(8.0)
                                .min_size(Vec2::new(74.0, 30.0)),
                        )
                        .clicked()
                    {
                        send_clicked = true;
                    }
                });
            });
        });
        if prefs_changed {
            self.save_prefs();
        }
        if send_clicked || enter_pressed {
            self.try_send_input();
        }
        if stop_clicked {
            let ids = self.active_task_ids();
            let _ = self.tx.send(Cmd::StopAll { ids });
        }
    }

    fn inspector_ui(&mut self, ui: &mut Ui) {
        let mut acts: Vec<UiAct> = Vec::new();
        let sel = self.selected.clone().unwrap_or_default();
        let detail = self.detail.clone();
        let detail_err = self.detail_err.clone();

        ui.horizontal(|ui| {
            ui.label(RichText::new("任务详情").size(15.0).strong().color(TEXT));
            ui.label(
                RichText::new(model::short_id(&sel))
                    .size(11.5)
                    .color(theme::FAINT)
                    .family(FontFamily::Monospace),
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if ui.button("关闭").clicked() {
                    self.selected = None;
                    self.detail = None;
                    self.detail_err = None;
                }
            });
        });
        ui.separator();

        if let Some(err) = &detail_err {
            ui.label(RichText::new(format!("取不到详情：{err}")).size(12.5).color(theme::RED));
        }
        let Some(d) = detail else {
            ui.add_space(8.0);
            ui.label(RichText::new("载入中…").size(13.0).color(theme::DIM));
            return;
        };
        let task = d.get("task").cloned().unwrap_or(json!({}));
        let st = state_of(&task).to_string();
        let active = matches!(st.as_str(), "queued" | "running" | "awaiting_approval" | "paused");

        // 顶部动作
        ui.horizontal_wrapped(|ui| {
            if ui.button("朗读结论").clicked() {
                acts.push(UiAct::SpeakTask(sel.clone()));
            }
            if ui.button("刷新").clicked() {
                acts.push(UiAct::LoadDetail(sel.clone()));
            }
            if active && ui.button("叫停任务").clicked() {
                acts.push(UiAct::CancelTask(sel.clone()));
            }
            if ui.button("有用").clicked() {
                acts.push(UiAct::Feedback { task_id: sel.clone(), verdict: "good".into() });
            }
            if ui.button("没用").clicked() {
                acts.push(UiAct::Feedback { task_id: sel.clone(), verdict: "bad".into() });
            }
        });
        ui.add_space(6.0);

        ScrollArea::vertical()
            .id_salt(("inspector-scroll", sel.as_str()))
            .auto_shrink([false, false])
            .show(ui, |ui| {
            // 结论
            section_title(ui, "结论");
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                let conclusion = d
                    .get("conclusion")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| conclusion_of(&d));
                if st == "done" || st == "failed" || !conclusion.is_empty() {
                    ui.label(RichText::new(conclusion).size(13.5).color(TEXT));
                } else {
                    ui.label(RichText::new("还没有结论（任务还在跑或还没收工）").size(12.5).color(theme::DIM));
                }
            });
            ui.add_space(8.0);

            // 基本信息
            section_title(ui, "任务信息");
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                ui.horizontal(|ui| {
                    theme::pill(ui, theme::state_label(&st), theme::state_color(&st));
                    let profile = s_of(&task, "profile");
                    if !profile.is_empty() {
                        theme::pill(ui, &profile_label(&profile), theme::DIM);
                    }
                    if let Some(reason) = task.get("stateReason").and_then(|v| v.as_str()) {
                        if !reason.is_empty() {
                            ui.label(RichText::new(model::truncate_chars(reason, 40)).size(11.5).color(theme::DIM));
                        }
                    }
                });
                ui.add_space(4.0);
                ui.label(RichText::new(s_of(&task, "intent")).size(13.5).color(TEXT));
                ui.add_space(4.0);
                kv_row(ui, "步骤 / 异常", &format!("{} / {}", i_of(&task, "steps"), i_of(&task, "badSteps")));
                kv_row(
                    ui,
                    "花费 / 预算",
                    &format!("{} / {}", model::fmt_tokens(i_of(&task, "spentTokens")), model::fmt_tokens(i_of(&task, "budgetTokens"))),
                );
                kv_row(ui, "创建", &model::fmt_time(&s_of(&task, "createdAt")));
                kv_row(ui, "更新", &model::fmt_time(&s_of(&task, "updatedAt")));
                if let Some(restated) = d.get("restated").and_then(|v| v.as_str()) {
                    if !restated.trim().is_empty() {
                        ui.add_space(4.0);
                        ui.label(RichText::new("我理解成").size(11.5).color(theme::FAINT));
                        ui.label(RichText::new(restated).size(12.5).color(theme::DIM));
                    }
                }
                if let Some(decl) = d.get("declared") {
                    if !decl.is_null() {
                        ui.add_space(4.0);
                        ui.label(RichText::new("声明（declared）").size(11.5).color(theme::FAINT));
                        ui.label(
                            RichText::new(pretty_json(decl, 300))
                                .size(11.5)
                                .color(theme::DIM)
                                .family(FontFamily::Monospace),
                        );
                    }
                }
            });
            ui.add_space(8.0);

            // 进度检查
            if let Some(pc) = d.get("progressCheck") {
                if !pc.is_null() {
                    section_title(ui, "最近进度检查");
                    theme::card().show(ui, |ui| {
                        ui.set_min_width(ui.available_width());
                        kv_row(ui, "时间", &model::fmt_time(&s_of(pc, "ts")));
                        let payload = pc.get("payload").cloned().unwrap_or(Value::Null);
                        ui.label(
                            RichText::new(compact_json(Some(&payload), 400))
                                .size(11.5)
                                .color(theme::DIM)
                                .family(FontFamily::Monospace),
                        );
                    });
                    ui.add_space(8.0);
                }
            }

            // 步骤
            let steps = d.get("steps").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            section_title(ui, &format!("步骤（{}）", steps.len()));
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                if steps.is_empty() {
                    ui.label(RichText::new("还没有步骤").size(12.5).color(theme::DIM));
                }
                for s in &steps {
                    let seq = i_of(s, "seq");
                    let tool = s_of(s, "tool");
                    let kind = s_of(s, "kind");
                    let tier = i_of(s, "tier");
                    let status = s_of(s, "status");
                    let color = match status.as_str() {
                        "succeeded" => theme::GREEN,
                        "failed" => theme::RED,
                        "running" => theme::BLUE,
                        "interrupted" => theme::AMBER,
                        _ => theme::DIM,
                    };
                    ui.horizontal_wrapped(|ui| {
                        ui.label(
                            RichText::new(format!("#{seq}")).size(11.5).color(theme::FAINT).family(FontFamily::Monospace),
                        );
                        theme::pill(ui, &status, color);
                        ui.label(RichText::new(format!("{tool} · {kind} · T{tier}")).size(12.0).color(TEXT));
                        let started = s_of(s, "started_at");
                        if !started.is_empty() {
                            ui.label(RichText::new(model::fmt_time(&started)).size(11.0).color(theme::FAINT));
                        }
                    });
                    let err = s_of(s, "error");
                    if !err.is_empty() {
                        ui.label(RichText::new(model::truncate_chars(&err, 180)).size(11.5).color(theme::RED));
                    }
                }
            });
            ui.add_space(8.0);

            // 审批
            let approvals = d.get("approvals").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            if !approvals.is_empty() {
                section_title(ui, &format!("审批记录（{}）", approvals.len()));
                theme::card().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    for a in &approvals {
                        let ast = s_of(a, "status");
                        let st_color = match ast.as_str() {
                            "pending" => theme::AMBER,
                            "approved" | "executed" => theme::GREEN,
                            "rejected" | "denied" | "revoked" => theme::RED,
                            _ => theme::FAINT,
                        };
                        ui.horizontal_wrapped(|ui| {
                            theme::pill(ui, approval_status_label(&ast), st_color);
                            ui.label(RichText::new(s_of(a, "title")).size(12.5).color(TEXT));
                            ui.label(
                                RichText::new(format!("{} · T{}", s_of(a, "kind"), i_of(a, "tier")))
                                    .size(11.0)
                                    .color(theme::FAINT),
                            );
                        });
                        let detail_val = a.get("detail").filter(|v| !v.is_null());
                        if let Some(dv) = detail_val {
                            ui.label(
                                RichText::new(compact_json(Some(dv), 200))
                                    .size(11.0)
                                    .color(theme::DIM)
                                    .family(FontFamily::Monospace),
                            );
                        }
                    }
                });
                ui.add_space(8.0);
            }

            // 里程碑
            let milestones = d.get("milestones").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            if !milestones.is_empty() {
                section_title(ui, &format!("里程碑（{}）", milestones.len()));
                theme::card().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    for m in &milestones {
                        ui.horizontal_wrapped(|ui| {
                            ui.label(
                                RichText::new(format!("{}.", i_of(m, "seq"))).size(11.5).color(theme::FAINT),
                            );
                            ui.label(RichText::new(s_of(m, "title")).size(12.5).color(TEXT));
                            theme::pill(ui, &s_of(m, "state"), theme::DIM);
                        });
                        let summary = s_of(m, "summary");
                        if !summary.is_empty() {
                            ui.label(RichText::new(model::truncate_chars(&summary, 140)).size(11.5).color(theme::DIM));
                        }
                    }
                });
                ui.add_space(8.0);
            }

            // 快照
            let snapshots = d.get("snapshots").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            if !snapshots.is_empty() {
                section_title(ui, &format!("快照（{}）", snapshots.len()));
                theme::card().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    for sn in &snapshots {
                        ui.horizontal_wrapped(|ui| {
                            theme::pill(ui, &s_of(sn, "kind"), theme::PURPLE);
                            ui.label(RichText::new(s_of(sn, "ref")).size(11.5).color(theme::DIM));
                            ui.label(RichText::new(model::fmt_time(&s_of(sn, "created_at"))).size(11.0).color(theme::FAINT));
                        });
                    }
                });
                ui.add_space(8.0);
            }

            // 事件
            let events = d.get("events").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            section_title(ui, &format!("最近事件（{}）", events.len()));
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                if events.is_empty() {
                    ui.label(RichText::new("还没有事件").size(12.5).color(theme::DIM));
                }
                for ev in events.iter().take(30) {
                    ui.horizontal_wrapped(|ui| {
                        ui.label(
                            RichText::new(model::fmt_time(&s_of(ev, "ts"))).size(11.0).color(theme::FAINT),
                        );
                        ui.label(
                            RichText::new(s_of(ev, "type")).size(11.5).color(theme::BLUE).family(FontFamily::Monospace),
                        );
                        let payload = ev.get("payload").cloned().unwrap_or(Value::Null);
                        let txt = compact_json(Some(&payload), 160);
                        if txt != "—" && !txt.is_empty() {
                            ui.label(RichText::new(txt).size(11.0).color(theme::DIM));
                        }
                    });
                }
            });
        });

        self.apply_acts(acts);
    }

    fn approvals_ui(&mut self, ui: &mut Ui) {
        let mut acts: Vec<UiAct> = Vec::new();
        let pending = self.approvals.get("pending").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let recent = self.approvals.get("recent").and_then(|v| v.as_array()).cloned().unwrap_or_default();

        ScrollArea::vertical().id_salt("approvals-scroll").auto_shrink([false, false]).show(ui, |ui| {
            section_title(ui, &format!("待你处理（{}）", pending.len()));
            if pending.is_empty() {
                theme::card().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    ui.label(RichText::new("现在没有待批的申请。").size(13.0).color(theme::DIM));
                });
            }
            for a in &pending {
                let id = s_of(a, "id");
                let title = s_of(a, "title");
                let kind = s_of(a, "kind");
                let tier = i_of(a, "tier");
                let task_id = s_of(a, "task_id");
                let created = model::fmt_time(&s_of(a, "created_at"));
                let detail = a.get("detail").cloned().unwrap_or(Value::Null);
                theme::card_strong().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(&title).size(14.0).strong().color(TEXT));
                        theme::pill(ui, &kind, theme::AMBER);
                        theme::pill(ui, &format!("T{tier}"), theme::RED);
                        ui.label(RichText::new(created).size(11.5).color(theme::FAINT));
                    });
                    if !task_id.is_empty() {
                        ui.label(
                            RichText::new(format!("任务 {}", model::short_id(&task_id)))
                                .size(11.5)
                                .color(theme::FAINT)
                                .family(FontFamily::Monospace),
                        );
                    }
                    if !detail.is_null() {
                        let txt = pretty_json(&detail, 600);
                        ui.add_space(2.0);
                        ui.label(
                            RichText::new(txt)
                                .size(11.5)
                                .color(theme::DIM)
                                .family(FontFamily::Monospace),
                        );
                    }
                    ui.add_space(4.0);
                    ui.horizontal(|ui| {
                        if ui
                            .add(
                                Button::new(RichText::new("同意").color(theme::BG))
                                    .fill(theme::GREEN)
                                    .stroke(Stroke::NONE)
                                    .corner_radius(8.0),
                            )
                            .clicked()
                        {
                            acts.push(UiAct::Decide { id: id.clone(), decision: "approved".into() });
                        }
                        if ui
                            .add(
                                Button::new(RichText::new("拒绝").color(theme::RED))
                                    .fill(Color32::from_rgb(48, 25, 28))
                                    .stroke(Stroke::new(1.0, theme::RED.gamma_multiply(0.6)))
                                    .corner_radius(8.0),
                            )
                            .clicked()
                        {
                            acts.push(UiAct::Decide { id: id.clone(), decision: "rejected".into() });
                        }
                        if !task_id.is_empty() && ui.button("看任务").clicked() {
                            acts.push(UiAct::Goto(Nav::Chat));
                            acts.push(UiAct::SelectTask(task_id.clone()));
                        }
                    });
                });
                ui.add_space(4.0);
            }
            ui.add_space(10.0);

            section_title(ui, "自动同意档位");
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                ui.horizontal(|ui| {
                    ui.label(RichText::new("自动同意上限：").size(13.0).color(theme::DIM));
                    let mut tier = self.auto_tier;
                    ComboBox::from_id_salt("approvals-auto-tier")
                        .width(170.0)
                        .selected_text(auto_tier_label(tier))
                        .show_ui(ui, |ui| {
                            for t in 0..=4i64 {
                                ui.selectable_value(&mut tier, t, auto_tier_label(t));
                            }
                        });
                    if tier != self.auto_tier {
                        acts.push(UiAct::PostAutoTier(tier));
                    }
                    ui.label(
                        RichText::new("0=全都问我；1..4=该档及以下不用人点（5/6 档永远要人点头）")
                            .size(11.5)
                            .color(theme::FAINT),
                    );
                });
            });
            ui.add_space(10.0);

            section_title(ui, &format!("最近处理（{}）", recent.len()));
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                if recent.is_empty() {
                    ui.label(RichText::new("还没有处理记录").size(12.5).color(theme::DIM));
                }
                for r in &recent {
                    let st = s_of(r, "status");
                    let color = match st.as_str() {
                        "approved" | "executed" => theme::GREEN,
                        "rejected" | "denied" | "revoked" => theme::RED,
                        "expired" => theme::FAINT,
                        _ => theme::DIM,
                    };
                    ui.horizontal_wrapped(|ui| {
                        theme::pill(ui, approval_status_label(&st), color);
                        ui.label(RichText::new(s_of(r, "title")).size(12.5).color(TEXT));
                        let who = s_of(r, "decided_by");
                        if !who.is_empty() {
                            ui.label(RichText::new(who).size(11.0).color(theme::FAINT));
                        }
                        ui.label(
                            RichText::new(model::fmt_time(&s_of(r, "decided_at"))).size(11.0).color(theme::FAINT),
                        );
                    });
                }
            });
        });
        self.apply_acts(acts);
    }

    fn notices_ui(&mut self, ui: &mut Ui) {
        let mut acts: Vec<UiAct> = Vec::new();
        ui.horizontal(|ui| {
            ui.label(RichText::new(format!("共 {} 条", self.notices.len())).size(12.5).color(theme::DIM));
            if !self.notices.is_empty() && ui.button("清空通知").clicked() {
                acts.push(UiAct::ClearNotices);
            }
        });
        ui.add_space(4.0);
        let notices = self.notices.clone();
        ScrollArea::vertical().id_salt("notices-scroll").auto_shrink([false, false]).show(ui, |ui| {
            if notices.is_empty() {
                theme::card().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    ui.label(RichText::new("还没有通知。任务做完、失败或来了新审批会记在这里。").size(13.0).color(theme::DIM));
                });
            }
            for n in &notices {
                theme::card().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    ui.horizontal(|ui| {
                        if n.unread {
                            let (rect, _) = ui.allocate_exact_size(Vec2::new(7.0, 7.0), Sense::hover());
                            ui.painter().circle_filled(rect.center(), 3.5, theme::BLUE);
                        }
                        ui.label(RichText::new(&n.title).size(13.5).strong().color(TEXT));
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            ui.label(RichText::new(&n.at).size(11.0).color(theme::FAINT));
                        });
                    });
                    ui.label(RichText::new(&n.body).size(12.5).color(theme::DIM));
                });
                ui.add_space(2.0);
            }
        });
        self.apply_acts(acts);
    }

    fn health_ui(&mut self, ui: &mut Ui) {
        let h = self.health.clone();
        let step_states = h.get("stepStates").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let task_states = h.get("taskStates").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let tool_fails = h.get("toolFails").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let errors = h.get("errors").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let spend = h.get("spend").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let workers = h.get("workers").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let proposals = h.get("proposals").and_then(|v| v.as_array()).cloned().unwrap_or_default();

        ScrollArea::vertical().id_salt("health-scroll").auto_shrink([false, false]).show(ui, |ui| {
            ui.columns(2, |cols| {
                count_card(&mut cols[0], "任务状态分布", &task_states, "state", true);
                count_card(&mut cols[1], "步骤状态分布", &step_states, "status", false);
            });
            ui.add_space(6.0);
            ui.columns(2, |cols| {
                count_card(&mut cols[0], "失败最多的工具", &tool_fails, "tool", false);
                count_card(&mut cols[1], "工人（workers）", &workers, "status", false);
            });
            ui.add_space(6.0);
            section_title(ui, "常见错误");
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                if errors.is_empty() {
                    ui.label(RichText::new("没有失败步骤").size(12.5).color(theme::DIM));
                }
                for e in &errors {
                    ui.horizontal_wrapped(|ui| {
                        theme::pill(ui, &s_of(e, "tool"), theme::RED);
                        ui.label(
                            RichText::new(format!("×{}", i_of(e, "c"))).size(11.5).color(theme::AMBER).family(FontFamily::Monospace),
                        );
                        ui.label(RichText::new(s_of(e, "e")).size(12.0).color(theme::DIM));
                    });
                }
            });
            ui.add_space(6.0);
            section_title(ui, &format!("模型花费（{} 个模型）", spend.len()));
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                if spend.is_empty() {
                    ui.label(RichText::new("还没有花费记录").size(12.5).color(theme::DIM));
                }
                for sp in &spend {
                    let total = i_of(sp, "i") + i_of(sp, "o");
                    kv_row(
                        ui,
                        &s_of(sp, "model"),
                        &format!(
                            "{} 次 · {}（入 {} / 出 {}）",
                            i_of(sp, "runs"),
                            model::fmt_tokens(total),
                            model::fmt_tokens(i_of(sp, "i")),
                            model::fmt_tokens(i_of(sp, "o"))
                        ),
                    );
                }
            });
            ui.add_space(6.0);
            section_title(ui, &format!("自我优化提案（{}）", proposals.len()));
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                if proposals.is_empty() {
                    ui.label(RichText::new("还没有提案事件").size(12.5).color(theme::DIM));
                }
                for p in &proposals {
                    let ty = s_of(p, "type");
                    let color = match ty.as_str() {
                        "self_proposal_applied" => theme::GREEN,
                        "self_proposal_rejected" => theme::RED,
                        _ => theme::AMBER,
                    };
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(model::fmt_time(&s_of(p, "ts"))).size(11.0).color(theme::FAINT));
                        theme::pill(ui, &ty, color);
                        let payload = p.get("payload").cloned().unwrap_or(Value::Null);
                        ui.label(RichText::new(compact_json(Some(&payload), 180)).size(11.0).color(theme::DIM));
                    });
                }
            });
        });
    }

    fn goals_ui(&mut self, ui: &mut Ui) {
        let mut acts: Vec<UiAct> = Vec::new();
        let goals = self.goals.get("goals").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let goals_err = if self.goals.get("ok").and_then(|v| v.as_bool()) == Some(false) {
            Some(compact_json(self.goals.get("error").or_else(|| self.goals.get("message")), 120))
        } else {
            None
        };
        let report = self.goal_report.clone();

        ScrollArea::vertical().id_salt("goals-scroll").auto_shrink([false, false]).show(ui, |ui| {
            section_title(ui, "新建目标");
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                ui.add(
                    TextEdit::singleline(&mut self.goal_title)
                        .id_salt("goal-title")
                        .hint_text("目标标题")
                        .desired_width(f32::INFINITY)
                        .frame(input_frame()),
                );
                ui.add_space(4.0);
                ui.add(
                    TextEdit::multiline(&mut self.goal_milestones)
                        .id_salt("goal-milestones")
                        .hint_text("里程碑（用逗号或换行分隔，可留空）")
                        .desired_rows(2)
                        .desired_width(f32::INFINITY)
                        .frame(input_frame()),
                );
                ui.add_space(4.0);
                if ui
                    .add(Button::new(RichText::new("建目标").color(theme::BG)).fill(theme::BLUE).stroke(Stroke::NONE).corner_radius(8.0))
                    .clicked()
                {
                    acts.push(UiAct::CreateGoal);
                }
            });
            ui.add_space(8.0);

            section_title(ui, &format!("目标列表（{}）", goals.len()));
            if let Some(ref e) = goals_err {
                ui.label(RichText::new(format!("读不到目标：{e}")).size(12.5).color(theme::RED));
            }
            if goals.is_empty() && goals_err.is_none() {
                theme::card().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    ui.label(RichText::new("还没有目标").size(13.0).color(theme::DIM));
                });
            }
            for g in &goals {
                let gid = s_of(g, "id");
                let title = s_of(g, "title");
                let status = s_of(g, "status");
                let progress = g.get("progress").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let ms = g.get("milestones").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let done_count = ms.iter().filter(|m| bool_of(m, "done")).count();
                theme::card().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(title.clone()).size(14.0).strong().color(TEXT));
                        theme::pill(ui, goal_status_label(&status), goal_status_color(&status));
                        ui.label(
                            RichText::new(format!("{}% · 里程碑 {}/{}", progress.round() as i64, done_count, ms.len()))
                                .size(11.5)
                                .color(theme::DIM)
                                .family(FontFamily::Monospace),
                        );
                        if ui.button("简报").clicked() {
                            acts.push(UiAct::GoalReport(gid.clone()));
                        }
                    });
                    if !ms.is_empty() {
                        ui.add_space(2.0);
                        for m in &ms {
                            let mid = s_of(m, "id");
                            let mut done = bool_of(m, "done");
                            let mtitle = s_of(m, "title");
                            let mcolor = if done { theme::DIM } else { TEXT };
                            if ui.checkbox(&mut done, RichText::new(mtitle).size(12.5).color(mcolor)).changed() {
                                acts.push(UiAct::ToggleMilestone {
                                    goal_id: gid.clone(),
                                    milestone_id: mid,
                                    done,
                                });
                            }
                        }
                    }
                });
                ui.add_space(2.0);
            }

            if let Some((rid, r)) = &report {
                ui.add_space(8.0);
                section_title(ui, &format!("简报 · {}", model::short_id(rid)));
                theme::card().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    match r {
                        Ok(v) => {
                            let mut out = match v.get("report") {
                                Some(Value::String(s)) => s.clone(),
                                Some(other) => serde_json::to_string_pretty(other).unwrap_or_default(),
                                None => String::new(),
                            };
                            if let Some(cb) = v.get("contextBrief").and_then(|x| x.as_str()) {
                                if !cb.trim().is_empty() {
                                    if !out.is_empty() {
                                        out.push_str("\n\n");
                                    }
                                    out.push_str(cb);
                                }
                            }
                            if out.trim().is_empty() {
                                out = "（简报为空）".into();
                            }
                            ui.label(RichText::new(out).size(12.5).color(TEXT));
                        }
                        Err(e) => {
                            ui.label(RichText::new(format!("读不到简报：{e}")).size(12.5).color(theme::RED));
                        }
                    }
                });
            }
        });
        self.apply_acts(acts);
    }

    fn memory_ui(&mut self, ui: &mut Ui) {
        let mut acts: Vec<UiAct> = Vec::new();
        let mem = self.memory.clone();
        let mem_err = if mem.get("ok").and_then(|v| v.as_bool()) == Some(false) {
            Some(compact_json(mem.get("error").or_else(|| mem.get("message")), 160))
        } else {
            None
        };
        let mut list = mem.get("memories").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        list.sort_by(|a, b| {
            let sa = s_of(a, "status") == "superseded";
            let sb = s_of(b, "status") == "superseded";
            sa.cmp(&sb).then_with(|| {
                let ta = s_of(a, "created_at");
                let tb = s_of(b, "created_at");
                tb.cmp(&ta)
            })
        });
        let confirm = self.confirm_delete.clone();

        ui.horizontal(|ui| {
            ui.label(RichText::new(format!("共 {} 条记忆", list.len())).size(12.5).color(theme::DIM));
            if ui.button("刷新").clicked() {
                let _ = self.tx.send(Cmd::Memory);
            }
        });
        ui.add_space(4.0);
        ScrollArea::vertical().id_salt("memory-scroll").auto_shrink([false, false]).show(ui, |ui| {
            if let Some(e) = &mem_err {
                ui.label(RichText::new(format!("读不到记忆：{e}")).size(12.5).color(theme::RED));
            }
            if list.is_empty() && mem_err.is_none() {
                theme::card().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    ui.label(RichText::new("还没有记忆").size(13.0).color(theme::DIM));
                });
            }
            for (idx, m) in list.iter().take(80).enumerate() {
                let id = s_of(m, "id");
                let kind = s_of(m, "kind");
                let status = s_of(m, "status");
                let content = s_of(m, "content");
                let scope = match m.get("scope") {
                    Some(Value::Array(a)) => a
                        .iter()
                        .filter_map(|x| x.as_str())
                        .collect::<Vec<_>>()
                        .join(", "),
                    Some(Value::String(s)) => s.clone(),
                    _ => String::new(),
                };
                let created = model::fmt_time(&s_of(m, "created_at"));
                let superseded = status == "superseded";
                let text_color = if superseded { theme::FAINT } else { TEXT };
                theme::card().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    ui.horizontal_wrapped(|ui| {
                        theme::pill(ui, if kind.is_empty() { "user" } else { &kind }, theme::BLUE);
                        if !scope.is_empty() {
                            ui.label(RichText::new(format!("[{scope}]")).size(11.5).color(theme::DIM));
                        }
                        if superseded {
                            theme::pill(ui, "已替代", theme::FAINT);
                        }
                        ui.label(RichText::new(&created).size(11.0).color(theme::FAINT));
                        if ui
                            .add(Button::new(RichText::new("删").size(11.5).color(theme::RED)).fill(Color32::TRANSPARENT).stroke(Stroke::NONE))
                            .clicked()
                        {
                            acts.push(UiAct::ConfirmDelete(id.clone()));
                        }
                    });
                    ui.label(RichText::new(&content).size(13.0).color(text_color));
                    if confirm.as_deref() == Some(id.as_str()) {
                        ui.horizontal(|ui| {
                            ui.label(RichText::new("删除这条记忆？").size(12.0).color(theme::AMBER));
                            if ui.button("确定删除").clicked() {
                                acts.push(UiAct::DeleteMemory(id.clone()));
                            }
                            if ui.button("取消").clicked() {
                                acts.push(UiAct::CancelDelete);
                            }
                        });
                    }
                });
                if idx < 79 {
                    ui.add_space(2.0);
                }
            }
        });
        self.apply_acts(acts);
    }

    fn permissions_ui(&mut self, ui: &mut Ui) {
        let d = self.permissions.clone();
        ui.horizontal(|ui| {
            ui.label(RichText::new("只读总览，来自本机权限接口").size(12.5).color(theme::DIM));
            if ui.button("刷新").clicked() {
                let _ = self.tx.send(Cmd::Permissions);
            }
        });
        ui.add_space(4.0);
        ScrollArea::vertical().id_salt("perm-scroll").auto_shrink([false, false]).show(ui, |ui| {
            if d.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                ui.label(
                    RichText::new(format!(
                        "读不到权限总览：{}",
                        compact_json(d.get("message").or_else(|| d.get("error")), 180)
                    ))
                    .size(12.5)
                    .color(theme::RED),
                );
                return;
            }
            let lines = permission_lines(&d);
            if lines.is_empty() {
                ui.label(RichText::new("还没有权限数据").size(13.0).color(theme::DIM));
            }
            if !lines.is_empty() {
                theme::card().show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    for line in &lines {
                        ui.label(RichText::new(line).size(13.0).color(TEXT));
                    }
                });
            }
        });
    }

    fn settings_ui(&mut self, ui: &mut Ui) {
        let mut acts: Vec<UiAct> = Vec::new();
        let mut prefs_changed = false;

        ScrollArea::vertical().id_salt("settings-scroll").auto_shrink([false, false]).show(ui, |ui| {
            section_title(ui, "本窗口偏好");
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                ui.label(RichText::new("默认工作区（留空=每次按话里认，认出来先问你）").size(11.5).color(theme::FAINT));
                let resp = ui.add(
                    TextEdit::singleline(&mut self.prefs.workspace)
                        .id_salt("settings-workspace")
                        .hint_text("例如 C:\\Users\\1\\Desktop")
                        .desired_width(f32::INFINITY)
                        .frame(input_frame()),
                );
                if resp.changed() {
                    prefs_changed = true;
                }
                ui.add_space(4.0);
                ui.horizontal(|ui| {
                    ui.label(RichText::new("认真度").size(13.0).color(theme::DIM));
                    ComboBox::from_id_salt("settings-profile")
                        .width(140.0)
                        .selected_text(profile_label(&self.prefs.profile))
                        .show_ui(ui, |ui| {
                            for (val, label) in [("cheap", "省钱"), ("balanced", "均衡"), ("strong", "认真")] {
                                if ui.selectable_value(&mut self.prefs.profile, val.to_string(), label).changed() {
                                    prefs_changed = true;
                                }
                            }
                        });
                    if ui.checkbox(&mut self.prefs.auto_speak, "自动朗读结论").changed() {
                        prefs_changed = true;
                    }
                });
                ui.label(
                    RichText::new("自动朗读在任务做完/失败时走本机语音桥合成并用系统播放；不弹浏览器。")
                        .size(11.5)
                        .color(theme::FAINT),
                );
            });
            ui.add_space(8.0);

            section_title(ui, "自动同意档位");
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                ui.horizontal(|ui| {
                    let mut tier = self.auto_tier;
                    ComboBox::from_id_salt("settings-auto-tier")
                        .width(180.0)
                        .selected_text(auto_tier_label(tier))
                        .show_ui(ui, |ui| {
                            for t in 0..=4i64 {
                                ui.selectable_value(&mut tier, t, auto_tier_label(t));
                            }
                        });
                    if tier != self.auto_tier {
                        acts.push(UiAct::PostAutoTier(tier));
                    }
                    ui.label(
                        RichText::new("5/6 档（身份钱、危险动作）永远要人点头")
                            .size(11.5)
                            .color(theme::FAINT),
                    );
                });
            });
            ui.add_space(8.0);

            section_title(ui, "四类敏感数据开关");
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                for (key, label) in [
                    ("credential", "凭据"),
                    ("browser_session", "浏览器会话"),
                    ("chat_db", "聊天库"),
                    ("trading_account", "交易账户"),
                ] {
                    ui.horizontal(|ui| {
                        ui.label(RichText::new(label).size(13.0).color(TEXT));
                        ui.label(RichText::new(key).size(11.0).color(theme::FAINT).family(FontFamily::Monospace));
                        let mut mode = self.dc_mode(key);
                        ComboBox::from_id_salt(("dc", key))
                            .width(120.0)
                            .selected_text(dc_mode_label(&mode))
                            .show_ui(ui, |ui| {
                                for (v, l) in [("ask", "每次问我"), ("allow", "不用问"), ("off", "不许碰")] {
                                    ui.selectable_value(&mut mode, v.to_string(), l);
                                }
                            });
                        if mode != self.dc_mode(key) {
                            acts.push(UiAct::PostDataClass { key: key.to_string(), mode });
                        }
                    });
                }
            });
            ui.add_space(8.0);

            section_title(ui, "语音与唤醒");
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                let wake = self.wake.clone();
                let mut en = bool_of(&wake, "enabled");
                let mut barge = bool_of(&wake, "bargeInEnabled");
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(format!("唤醒：{}", describe_wake(&wake))).size(13.0).color(TEXT));
                    theme::pill(
                        ui,
                        if en { "开" } else { "关" },
                        if wake.get("error").is_some() { theme::RED } else if en { theme::GREEN } else { theme::FAINT },
                    );
                });
                if ui.checkbox(&mut en, "常驻唤醒词（本机离线识别）").changed() {
                    acts.push(UiAct::WakeConfig { enabled: Some(en), barge_in: None });
                }
                if ui.checkbox(&mut barge, "播报中允许语音打断").changed() {
                    acts.push(UiAct::WakeConfig { enabled: None, barge_in: Some(barge) });
                }
                let voice = self.voice.clone();
                let voice_line = if voice.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                    format!("语音桥：{}", compact_json(voice.get("message").or_else(|| voice.get("error")), 120))
                } else {
                    let detail = s_of(&voice, "tts");
                    if detail.is_empty() {
                        "语音桥：在线".to_string()
                    } else {
                        format!("语音桥：在线 · TTS {detail}")
                    }
                };
                ui.label(RichText::new(voice_line).size(12.0).color(theme::DIM));
                ui.horizontal(|ui| {
                    if ui.button("试听播报").clicked() {
                        acts.push(UiAct::TestSpeak);
                    }
                    ui.label(RichText::new("麦克风录音输入未在此窗口实现；语音走唤醒词入口。").size(11.5).color(theme::FAINT));
                });
            });
            ui.add_space(8.0);

            section_title(ui, "关于");
            theme::card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                kv_row(ui, "版本", model::APP_VERSION);
                kv_row(ui, "界面", "Rust + egui 原生（无 WebView）");
                kv_row(ui, "账本", &db::ledger_path().to_string_lossy());
                kv_row(ui, "本机网关 / 语音桥", "127.0.0.1:18789 / 127.0.0.1:8799");
                kv_row(ui, "偏好文件", &prefs_path().to_string_lossy());
            });
        });

        if prefs_changed {
            acts.push(UiAct::SavePrefs);
        }
        self.apply_acts(acts);
    }

    fn dc_mode(&self, key: &str) -> String {
        let d = &self.data_classes;
        let dc = d
            .get("data_classes")
            .or_else(|| d.get("dataClasses"))
            .unwrap_or(d);
        dc.get(key).and_then(|v| v.as_str()).unwrap_or("ask").to_string()
    }

    fn toast_ui(&mut self, ctx: &egui::Context) {
        let Some(t) = &self.toast else { return };
        let color = if t.error { theme::RED } else { theme::TEXT };
        let stroke = if t.error { theme::RED.gamma_multiply(0.7) } else { BORDER };
        egui::Area::new(egui::Id::new("toast"))
            .order(egui::Order::Foreground)
            .anchor(Align2::CENTER_BOTTOM, [0.0, -120.0])
            .interactable(false)
            .show(ctx, |ui| {
                Frame::new()
                    .fill(PANEL2)
                    .stroke(Stroke::new(1.0, stroke))
                    .corner_radius(10.0)
                    .inner_margin(Margin::symmetric(14, 8))
                    .show(ui, |ui| {
                        ui.label(RichText::new(&t.text).size(13.0).color(color));
                    });
            });
    }
}

// ══════════════════ 单入口对话流界面 ══════════════════

impl CharlieApp {
    fn chat_header_ui(&mut self, ui: &mut Ui) {
        let ledger_ok = self.ledger_error.is_none();
        let bridge_ok = self.bridge_ok;
        let voice_ok = self.voice_ok;
        let pending = self.pending_count();
        let unread = self.unread_count();
        let active = self.active_count();
        let spend = self.overview.get("spendToday").and_then(|v| v.as_i64()).unwrap_or(0);
        let sheet_open = self.sheet_open;
        let mut acts = Vec::new();

        ui.horizontal(|ui| {
            let (rect, _) = ui.allocate_exact_size(Vec2::new(28.0, 28.0), Sense::hover());
            ui.painter().rect_filled(rect, 8.0, theme::BLUE);
            ui.painter().text(
                rect.center(),
                Align2::CENTER_CENTER,
                "C",
                FontId::new(16.0, FontFamily::Proportional),
                theme::BG,
            );
            ui.label(RichText::new("Charlie").size(16.5).strong().color(TEXT));
            ui.add_space(4.0);
            status_dot(ui, if ledger_ok { theme::GREEN } else { theme::RED }, "账本");
            status_dot(
                ui,
                match bridge_ok { Some(true) => theme::GREEN, Some(false) => theme::RED, None => theme::FAINT },
                "网关",
            );
            status_dot(
                ui,
                match voice_ok { Some(true) => theme::GREEN, Some(false) => theme::RED, None => theme::FAINT },
                "语音",
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                let set_label = if sheet_open { "收起面板" } else { "设置" };
                if ui
                    .add(Button::new(RichText::new(set_label).size(12.0).color(TEXT)).corner_radius(8.0))
                    .clicked()
                {
                    if sheet_open {
                        acts.push(UiAct::CloseSheet);
                    } else {
                        acts.push(UiAct::OpenSheet(SheetTab::Settings));
                    }
                }
                let notice_label = if unread > 0 { format!("通知 {unread}") } else { "通知".to_string() };
                let notice_color = if unread > 0 { theme::BLUE } else { TEXT };
                if ui
                    .add(Button::new(RichText::new(notice_label).size(12.0).color(notice_color)).corner_radius(8.0))
                    .clicked()
                {
                    acts.push(UiAct::OpenSheet(SheetTab::Notices));
                }
                if pending > 0
                    && ui
                        .add(
                            Button::new(RichText::new(format!("待批 {pending}")).size(12.0).color(theme::AMBER))
                                .fill(Color32::from_rgb(46, 37, 20))
                                .stroke(Stroke::new(1.0, theme::AMBER.gamma_multiply(0.55)))
                                .corner_radius(8.0),
                        )
                        .clicked()
                {
                    acts.push(UiAct::OpenSheet(SheetTab::Approvals));
                }
                if ui
                    .add(Button::new(RichText::new("刷新").size(12.0).color(TEXT)).corner_radius(8.0))
                    .clicked()
                {
                    acts.push(UiAct::RefreshAll);
                }
                ui.label(
                    RichText::new(format!("在跑 {} · 今日 {}", active, model::fmt_tokens(spend)))
                        .size(11.5)
                        .color(theme::DIM),
                );
            });
        });
        self.apply_acts(acts);
    }

    fn chat_stream_ui(&mut self, ui: &mut Ui) {
        let mut acts: Vec<UiAct> = Vec::new();
        self.goals_strip_ui(ui, &mut acts);
        ui.add_space(4.0);
        let total_tasks = self.tasks.as_array().map(|a| a.len()).unwrap_or(0);
        let limit = self.history_limit;
        let stream = self.build_stream();
        let sig = build_stream_sig(&self.tasks, &self.approvals);
        let scroll_now = sig != self.stream_sig;
        if scroll_now {
            self.stream_sig = sig;
        }

        ScrollArea::vertical()
            .id_salt("chat-stream")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                if total_tasks > limit {
                    ui.vertical_centered(|ui| {
                        if ui
                            .add(
                                Button::new(
                                    RichText::new(format!(
                                        "载入更早的 30 条（已显示 {limit} / 共 {total_tasks} 条）"
                                    ))
                                    .size(11.5)
                                    .color(theme::DIM),
                                )
                                .fill(PANEL2)
                                .stroke(Stroke::new(1.0, BORDER))
                                .corner_radius(12.0),
                            )
                            .clicked()
                        {
                            acts.push(UiAct::MoreHistory);
                        }
                    });
                    ui.add_space(4.0);
                }
                if stream.is_empty() {
                    ui.add_space(56.0);
                    ui.vertical_centered(|ui| {
                        ui.label(RichText::new("有什么要办的？").size(22.0).strong().color(TEXT));
                        ui.add_space(4.0);
                        ui.label(
                            RichText::new("在下面说一句。所有任务、审批和长期目标都在这一条对话里。")
                                .size(13.5)
                                .color(theme::DIM),
                        );
                        ui.add_space(14.0);
                        ui.horizontal_wrapped(|ui| {
                            for sample in ["看下现在有哪些任务在跑", "整理一下桌面的文件", "查一下北京的天气"] {
                                if ui
                                    .add(
                                        Button::new(RichText::new(sample).size(12.5).color(theme::DIM))
                                            .fill(PANEL2)
                                            .stroke(Stroke::new(1.0, BORDER))
                                            .corner_radius(16.0),
                                    )
                                    .clicked()
                                {
                                    self.input = sample.to_string();
                                    self.bump_draft();
                                }
                            }
                        });
                    });
                    return;
                }
                for msg in &stream {
                    match msg {
                        StreamMsg::User { task } => user_bubble(ui, task),
                        StreamMsg::Assistant { task } => self.assistant_bubble(ui, task, &mut acts),
                        StreamMsg::Approval { approval } => approval_bubble(ui, approval, &mut acts),
                    }
                }
                ui.add_space(10.0);
                if scroll_now {
                    ui.scroll_to_cursor(Some(Align::BOTTOM));
                }
            });
        self.apply_acts(acts);
    }

    fn build_stream(&self) -> Vec<StreamMsg> {
        let mut items: Vec<(i64, u8, StreamMsg)> = Vec::new();
        let tasks: Vec<Value> = self
            .tasks
            .as_array()
            .map(|a| a.iter().take(self.history_limit).cloned().collect())
            .unwrap_or_default();
        for t in tasks {
            let created = ts_ms(&s_of(&t, "createdAt"));
            let updated = ts_ms(&s_of(&t, "updatedAt")).max(created);
            items.push((created, 0, StreamMsg::User { task: t.clone() }));
            items.push((updated, 1, StreamMsg::Assistant { task: t }));
        }
        if let Some(arr) = self.approvals.get("pending").and_then(|v| v.as_array()) {
            for a in arr {
                let created = ts_ms(&s_of(a, "created_at"));
                items.push((created, 2, StreamMsg::Approval { approval: a.clone() }));
            }
        }
        items.sort_by_key(|(ts, ord, _)| (*ts, *ord));
        items.into_iter().map(|(_, _, m)| m).collect()
    }

    fn assistant_bubble(&self, ui: &mut Ui, t: &Value, acts: &mut Vec<UiAct>) {
        let id = s_of(t, "id");
        let st = state_of(t);
        let active = matches!(st, "queued" | "running" | "awaiting_approval" | "paused");
        let expanded = self.expanded.contains(&id);
        let conclusion = s_of(t, "conclusion");
        let has_conclusion = !conclusion.trim().is_empty();
        let pb = i_of(t, "pendingApprovals");
        let updated = model::fmt_time(&s_of(t, "updatedAt"));
        let spent = model::fmt_tokens(i_of(t, "spentTokens"));
        let steps = i_of(t, "steps");
        let bad = i_of(t, "badSteps");
        let last = s_of(t, "lastStep");
        let reason = s_of(t, "stateReason");

        ui.horizontal(|ui| {
            ui.vertical(|ui| {
                ui.set_width(26.0);
                let (rect, _) = ui.allocate_exact_size(Vec2::new(24.0, 24.0), Sense::hover());
                ui.painter()
                    .circle_filled(rect.center(), 12.0, Color32::from_rgb(28, 38, 56));
                ui.painter().text(
                    rect.center(),
                    Align2::CENTER_CENTER,
                    "C",
                    FontId::new(12.0, FontFamily::Proportional),
                    theme::BLUE,
                );
            });
            ui.vertical(|ui| {
                let w = (ui.available_width() * 0.95).max(280.0);
                ui.set_max_width(w);
                Frame::new()
                    .fill(PANEL)
                    .stroke(Stroke::new(1.0, BORDER))
                    .corner_radius(12.0)
                    .inner_margin(Margin::symmetric(12, 10))
                    .show(ui, |ui| {
                        ui.set_max_width(w);
                        ui.horizontal_wrapped(|ui| {
                            theme::pill(ui, theme::state_label(st), theme::state_color(st));
                            ui.label(
                                RichText::new(model::short_id(&id))
                                    .size(10.5)
                                    .color(theme::FAINT)
                                    .family(FontFamily::Monospace),
                            );
                            ui.label(RichText::new(&updated).size(10.5).color(theme::FAINT));
                            if pb > 0 {
                                theme::pill(ui, &format!("等你批准 {pb}"), theme::AMBER);
                            }
                        });
                        ui.add_space(3.0);
                        if st == "done" || st == "failed" {
                            let text = if has_conclusion {
                                conclusion.clone()
                            } else if st == "failed" {
                                "失败了（展开看步骤）".to_string()
                            } else {
                                "做完了。".to_string()
                            };
                            ui.label(RichText::new(model::truncate_chars(&text, 1500)).size(14.0).color(TEXT));
                        } else if active {
                            let line = if st == "awaiting_approval" {
                                "等你批准，处理下面的审批卡后继续。".to_string()
                            } else if !last.is_empty() {
                                format!("正在做：{last}")
                            } else if !reason.is_empty() {
                                reason_label(&reason)
                            } else {
                                "排队中，等工人接手…".to_string()
                            };
                            ui.label(RichText::new(line).size(13.0).color(theme::DIM));
                        } else {
                            let line = if reason.is_empty() {
                                "已结束（没有结论）".to_string()
                            } else {
                                reason_label(&reason)
                            };
                            ui.label(RichText::new(model::truncate_chars(&line, 400)).size(13.0).color(theme::DIM));
                        }
                        ui.add_space(2.0);
                        ui.scope(|ui| {
                            ui.spacing_mut().button_padding = Vec2::new(8.0, 3.0);
                            ui.spacing_mut().interact_size.y = 24.0;
                            ui.horizontal_wrapped(|ui| {
                                let mut meta = format!("{spent} · 步骤 {steps}");
                                if bad > 0 {
                                    meta.push_str(&format!(" · 异常 {bad}"));
                                }
                                ui.label(RichText::new(meta).size(10.5).color(theme::FAINT));
                                let small = |ui: &mut Ui, label: &str, color: Color32| -> bool {
                                    ui.add(
                                        Button::new(RichText::new(label).size(11.5).color(color))
                                            .fill(PANEL2)
                                            .stroke(Stroke::new(1.0, BORDER))
                                            .corner_radius(7.0),
                                    )
                                    .clicked()
                                };
                                if small(ui, if expanded { "收起" } else { "详情" }, TEXT) {
                                    acts.push(UiAct::ToggleExpand(id.clone()));
                                }
                                if (st == "done" || st == "failed" || has_conclusion)
                                    && small(ui, "朗读", theme::BLUE)
                                {
                                    acts.push(UiAct::SpeakTask(id.clone()));
                                }
                                if active && small(ui, "叫停", theme::RED) {
                                    acts.push(UiAct::CancelTask(id.clone()));
                                }
                                if st == "done" {
                                    if small(ui, "有用", theme::GREEN) {
                                        acts.push(UiAct::Feedback { task_id: id.clone(), verdict: "good".into() });
                                    }
                                    if small(ui, "没用", theme::RED) {
                                        acts.push(UiAct::Feedback { task_id: id.clone(), verdict: "bad".into() });
                                    }
                                }
                            });
                        });
                        if expanded {
                            ui.separator();
                            self.detail_inline_ui(ui, &id);
                        }
                    });
            });
        });
        ui.add_space(6.0);
    }

    fn detail_inline_ui(&self, ui: &mut Ui, id: &str) {
        if let Some(err) = self.detail_errs.get(id) {
            ui.label(RichText::new(format!("取不到详情：{err}")).size(12.0).color(theme::RED));
            return;
        }
        let Some(d) = self.details.get(id) else {
            ui.label(RichText::new("载入详情中…").size(12.0).color(theme::DIM));
            return;
        };
        if let Some(restated) = d.get("restated").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            ui.label(RichText::new(format!("我理解成：{}", model::truncate_chars(restated, 300))).size(12.0).color(theme::DIM));
        }
        if let Some(decl) = d.get("declared").filter(|v| !v.is_null()) {
            ui.label(
                RichText::new(format!("声明：{}", compact_json(Some(decl), 220)))
                    .size(11.5)
                    .color(theme::DIM)
                    .family(FontFamily::Monospace),
            );
        }
        let steps = d.get("steps").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        if !steps.is_empty() {
            ui.label(
                RichText::new(format!("步骤（{}，显示最近 10 条）", steps.len()))
                    .size(11.0)
                    .color(theme::FAINT),
            );
            let start = steps.len().saturating_sub(10);
            for s in steps.iter().skip(start) {
                let status = s_of(s, "status");
                let color = match status.as_str() {
                    "succeeded" => theme::GREEN,
                    "failed" => theme::RED,
                    "running" => theme::BLUE,
                    "interrupted" => theme::AMBER,
                    _ => theme::DIM,
                };
                ui.horizontal_wrapped(|ui| {
                    ui.label(
                        RichText::new(format!("#{}", i_of(s, "seq")))
                            .size(10.5)
                            .color(theme::FAINT)
                            .family(FontFamily::Monospace),
                    );
                    theme::pill(ui, &status, color);
                    ui.label(
                        RichText::new(format!("{} · {} · T{}", s_of(s, "tool"), s_of(s, "kind"), i_of(s, "tier")))
                            .size(11.5)
                            .color(TEXT),
                    );
                    let err = s_of(s, "error");
                    if !err.is_empty() {
                        ui.label(RichText::new(model::truncate_chars(&err, 120)).size(11.0).color(theme::RED));
                    }
                });
            }
        }
        let ms = d.get("milestones").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        if !ms.is_empty() {
            ui.label(RichText::new(format!("里程碑（{}）", ms.len())).size(11.0).color(theme::FAINT));
            for m in &ms {
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(s_of(m, "title")).size(11.5).color(TEXT));
                    theme::pill(ui, &s_of(m, "state"), theme::DIM);
                });
                let sum = s_of(m, "summary");
                if !sum.is_empty() {
                    ui.label(RichText::new(model::truncate_chars(&sum, 140)).size(11.0).color(theme::DIM));
                }
            }
        }
        let approvals = d.get("approvals").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        if !approvals.is_empty() {
            ui.label(RichText::new(format!("审批记录（{}）", approvals.len())).size(11.0).color(theme::FAINT));
            for a in &approvals {
                let ast = s_of(a, "status");
                let color = match ast.as_str() {
                    "approved" | "executed" => theme::GREEN,
                    "rejected" | "denied" | "revoked" => theme::RED,
                    "pending" => theme::AMBER,
                    _ => theme::FAINT,
                };
                ui.horizontal_wrapped(|ui| {
                    theme::pill(ui, approval_status_label(&ast), color);
                    ui.label(RichText::new(s_of(a, "title")).size(11.5).color(TEXT));
                });
            }
        }
        let events = d.get("events").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        if !events.is_empty() {
            ui.label(RichText::new("最近事件").size(11.0).color(theme::FAINT));
            for ev in events.iter().take(6) {
                let txt = compact_json(ev.get("payload"), 120);
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(model::fmt_time(&s_of(ev, "ts"))).size(10.5).color(theme::FAINT));
                    ui.label(
                        RichText::new(s_of(ev, "type"))
                            .size(11.0)
                            .color(theme::BLUE)
                            .family(FontFamily::Monospace),
                    );
                    if txt != "—" && !txt.is_empty() {
                        ui.label(RichText::new(txt).size(10.5).color(theme::DIM));
                    }
                });
            }
        }
    }

    fn goals_strip_ui(&mut self, ui: &mut Ui, acts: &mut Vec<UiAct>) {
        let goals = self.goals.get("goals").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let goals_err = if self.goals.get("ok").and_then(|v| v.as_bool()) == Some(false) {
            Some(compact_json(self.goals.get("error").or_else(|| self.goals.get("message")), 120))
        } else {
            None
        };
        let report = self.goal_report.clone();
        let goals_open = self.goals_open;
        let first_summary = goals.first().map(|g| {
            format!(
                "{} {}%",
                model::truncate_chars(&s_of(g, "title"), 24),
                g.get("progress").and_then(|v| v.as_f64()).unwrap_or(0.0).round() as i64
            )
        });

        theme::card().show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.label(RichText::new("长期目标").size(12.5).strong().color(TEXT));
                ui.label(
                    RichText::new(format!("{}", goals.len()))
                        .size(11.5)
                        .color(theme::DIM)
                        .family(FontFamily::Monospace),
                );
                if let Some(sum) = &first_summary {
                    ui.label(RichText::new(format!("· {sum}")).size(11.5).color(theme::DIM));
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if ui
                        .add(
                            Button::new(RichText::new(if goals_open { "收起" } else { "展开管理" }).size(11.5).color(theme::DIM))
                                .fill(Color32::TRANSPARENT)
                                .stroke(Stroke::new(1.0, BORDER))
                                .corner_radius(8.0),
                        )
                        .clicked()
                    {
                        acts.push(UiAct::ToggleGoals);
                    }
                });
            });
            if !goals_open {
                return;
            }
            ui.add_space(4.0);
            ui.horizontal(|ui| {
                ui.add(
                    TextEdit::singleline(&mut self.goal_title)
                        .id_salt("inline-goal-title")
                        .hint_text("新目标标题")
                        .desired_width(210.0)
                        .frame(input_frame()),
                );
                let mw = (ui.available_width() - 76.0).max(140.0);
                ui.add(
                    TextEdit::singleline(&mut self.goal_milestones)
                        .id_salt("inline-goal-ms")
                        .hint_text("里程碑（逗号分隔，可留空）")
                        .desired_width(mw)
                        .frame(input_frame()),
                );
                if ui
                    .add(
                        Button::new(RichText::new("建目标").size(12.0).color(theme::BG))
                            .fill(theme::BLUE)
                            .stroke(Stroke::NONE)
                            .corner_radius(8.0),
                    )
                    .clicked()
                {
                    acts.push(UiAct::CreateGoal);
                }
            });
            if let Some(ref e) = goals_err {
                ui.label(RichText::new(format!("读不到目标：{e}")).size(12.0).color(theme::RED));
            }
            if goals.is_empty() && goals_err.is_none() {
                ui.label(RichText::new("还没有目标。写一个标题和里程碑，建在这条对话里。").size(12.0).color(theme::DIM));
            }
            ScrollArea::vertical()
                .id_salt("inline-goals")
                .max_height(190.0)
                .auto_shrink([false, true])
                .show(ui, |ui| {
                    for g in &goals {
                        let gid = s_of(g, "id");
                        let title = s_of(g, "title");
                        let status = s_of(g, "status");
                        let progress = g.get("progress").and_then(|v| v.as_f64()).unwrap_or(0.0);
                        let ms = g.get("milestones").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                        let done_count = ms.iter().filter(|m| bool_of(m, "done")).count();
                        ui.horizontal_wrapped(|ui| {
                            ui.label(RichText::new(title.clone()).size(13.0).strong().color(TEXT));
                            theme::pill(ui, goal_status_label(&status), goal_status_color(&status));
                            ui.label(
                                RichText::new(format!("{}% · 里程碑 {}/{}", progress.round() as i64, done_count, ms.len()))
                                    .size(11.0)
                                    .color(theme::DIM)
                                    .family(FontFamily::Monospace),
                            );
                            if ui
                                .add(
                                    Button::new(RichText::new("简报").size(11.5).color(theme::BLUE))
                                        .fill(PANEL2)
                                        .stroke(Stroke::new(1.0, BORDER))
                                        .corner_radius(7.0),
                                )
                                .clicked()
                            {
                                acts.push(UiAct::GoalReport(gid.clone()));
                            }
                        });
                        for m in &ms {
                            let mid = s_of(m, "id");
                            let mut done = bool_of(m, "done");
                            let mtitle = s_of(m, "title");
                            let mcolor = if done { theme::DIM } else { TEXT };
                            if ui
                                .checkbox(&mut done, RichText::new(mtitle).size(12.0).color(mcolor))
                                .changed()
                            {
                                acts.push(UiAct::ToggleMilestone {
                                    goal_id: gid.clone(),
                                    milestone_id: mid,
                                    done,
                                });
                            }
                        }
                    }
                    if let Some((rid, r)) = &report {
                        ui.add_space(2.0);
                        ui.label(
                            RichText::new(format!("简报 · {}", model::short_id(rid)))
                                .size(11.0)
                                .color(theme::FAINT),
                        );
                        match r {
                            Ok(v) => {
                                let mut out = match v.get("report") {
                                    Some(Value::String(s)) => s.clone(),
                                    Some(other) => serde_json::to_string_pretty(other).unwrap_or_default(),
                                    None => String::new(),
                                };
                                if let Some(cb) = v.get("contextBrief").and_then(|x| x.as_str()) {
                                    if !cb.trim().is_empty() {
                                        if !out.is_empty() {
                                            out.push_str("\n\n");
                                        }
                                        out.push_str(cb);
                                    }
                                }
                                if out.trim().is_empty() {
                                    out = "（简报为空）".into();
                                }
                                ui.label(RichText::new(model::truncate_chars(&out, 1500)).size(12.0).color(TEXT));
                            }
                            Err(e) => {
                                ui.label(RichText::new(format!("读不到简报：{e}")).size(12.0).color(theme::RED));
                            }
                        }
                    }
                });
        });
    }

    fn chat_composer_ui(&mut self, ui: &mut Ui) {
        if let Some(ws) = &self.pending_ws {
            let mut use_it = false;
            let mut plain = false;
            let mut cancel = false;
            Frame::new()
                .fill(theme::PANEL2)
                .stroke(Stroke::new(1.0, theme::BLUE.gamma_multiply(0.6)))
                .corner_radius(10.0)
                .inner_margin(Margin::symmetric(12, 8))
                .show(ui, |ui| {
                    ui.horizontal_wrapped(|ui| {
                        ui.label(
                            RichText::new(format!("{}：{}", ws.reason, ws.workspace))
                                .size(12.5)
                                .color(TEXT),
                        );
                        if ui.button("用这个文件夹").clicked() {
                            use_it = true;
                        }
                        if ui.button("按纯问答发出").clicked() {
                            plain = true;
                        }
                        if ui.button("取消").clicked() {
                            cancel = true;
                        }
                    });
                });
            ui.add_space(4.0);
            if use_it {
                if let Some(p) = self.pending_ws.take() {
                    self.prefs.workspace = p.workspace.clone();
                    self.save_prefs();
                    self.dispatch_task(p.intent, p.workspace);
                }
            } else if plain {
                if let Some(p) = self.pending_ws.take() {
                    self.dispatch_task(p.intent, String::new());
                }
            } else if cancel {
                self.pending_ws = None;
            }
        }

        let mut send_clicked = false;
        let mut stop_clicked = false;
        let mut mic_clicked = false;
        let mut enter_pressed = false;
        let mut prefs_changed = false;
        let mut toggle_opts = false;
        let active = self.active_task_ids().len();

        // Esc：取消正在进行的录音/识别（不覆盖输入框）。
        if self.mic_job.is_some() && ui.input(|i| i.key_pressed(egui::Key::Escape)) {
            self.cancel_mic(ui.ctx());
        }

        let total_w = ui.available_width();
        let btn_w = 84.0;
        let input_w = (total_w - btn_w - 10.0).max(220.0);
        ui.horizontal(|ui| {
            let input_resp = ui.add(
                TextEdit::multiline(&mut self.input)
                    .id_salt("composer-input")
                    .hint_text("说一句要办的事…（Enter 发送，Shift+Enter 换行；输入「急停」叫停全部在跑任务）")
                    .desired_rows(2)
                    .desired_width(input_w)
                    .frame(
                        Frame::new()
                            .fill(theme::INPUT)
                            .stroke(Stroke::new(1.0, BORDER))
                            .corner_radius(12.0)
                            .inner_margin(Margin::symmetric(12, 9)),
                    ),
            );
            if input_resp.changed() {
                self.bump_draft();
            }
            if system::take_focus_input_request() {
                input_resp.request_focus();
            }
            enter_pressed = input_resp.has_focus()
                && ui.input(|i| i.key_pressed(egui::Key::Enter) && !i.modifiers.shift && !i.modifiers.ctrl);
            if ui
                .add(
                    Button::new(
                        RichText::new(if self.sending { "发送中…" } else { "发送" })
                            .size(13.5)
                            .strong()
                            .color(theme::BG),
                    )
                    .fill(theme::BLUE)
                    .stroke(Stroke::NONE)
                    .corner_radius(10.0)
                    .min_size(Vec2::new(btn_w, 46.0)),
                )
                .clicked()
            {
                send_clicked = true;
            }
        });
        ui.add_space(4.0);
        ui.scope(|ui| {
            ui.spacing_mut().button_padding = Vec2::new(9.0, 3.0);
            ui.spacing_mut().interact_size.y = 24.0;
            ui.horizontal(|ui| {
                if ui
                    .add(
                        Button::new(RichText::new("急停").size(12.0).color(theme::RED))
                            .fill(Color32::from_rgb(48, 25, 28))
                            .stroke(Stroke::new(1.0, theme::RED.gamma_multiply(0.6)))
                            .corner_radius(8.0),
                    )
                    .clicked()
                {
                    stop_clicked = true;
                }
                let mic_label = match &self.mic_job {
                    Some(job) if job.stage == MicStage::Recording => format!(
                        "停止录音 {}s",
                        job.started.elapsed().as_secs().min(mic::MAX_SECONDS)
                    ),
                    Some(_) => "识别中…".to_string(),
                    None => "说话".to_string(),
                };
                let mic_on = self
                    .mic_job
                    .as_ref()
                    .map(|j| j.stage == MicStage::Recording)
                    .unwrap_or(false);
                let transcribing = self
                    .mic_job
                    .as_ref()
                    .map(|j| j.stage == MicStage::Transcribing)
                    .unwrap_or(false);
                let mic_btn = Button::new(
                    RichText::new(mic_label)
                        .size(12.0)
                        .color(if mic_on { theme::RED } else { theme::DIM }),
                )
                .fill(if mic_on {
                    Color32::from_rgb(48, 25, 28)
                } else {
                    Color32::TRANSPARENT
                })
                .stroke(Stroke::new(
                    1.0,
                    if mic_on { theme::RED.gamma_multiply(0.6) } else { BORDER },
                ))
                .corner_radius(8.0);
                // 识别中按钮禁用：停止键连点不会触发第二次请求；要取消按 Esc。
                if ui.add_enabled(!transcribing, mic_btn).clicked() {
                    mic_clicked = true;
                }
                let hint = if mic_on {
                    "录音中，再点一次结束（最长 30 秒，Esc 取消）"
                } else if transcribing {
                    "正在识别语音…（Esc 取消）"
                } else {
                    "Enter 发送 · Shift+Enter 换行"
                };
                ui.label(RichText::new(hint).size(11.0).color(theme::FAINT));
                if self.mic_job.is_some() {
                    ui.ctx().request_repaint_after(Duration::from_millis(250));
                }
                if ui
                    .add(
                        Button::new(
                            RichText::new(if self.opts_open { "收起选项" } else { "选项" })
                                .size(11.5)
                                .color(theme::DIM),
                        )
                            .fill(Color32::TRANSPARENT)
                            .stroke(Stroke::new(1.0, BORDER))
                            .corner_radius(8.0),
                    )
                    .clicked()
                {
                    toggle_opts = true;
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if active > 0 {
                        ui.label(RichText::new(format!("在跑 {active} 件")).size(11.0).color(theme::DIM));
                    }
                });
            });
        });
        if self.opts_open {
            ui.add_space(4.0);
            ui.horizontal(|ui| {
                let resp = ui.add(
                    TextEdit::singleline(&mut self.prefs.workspace)
                        .id_salt("composer-workspace")
                        .hint_text("工作区路径（可留空）")
                        .desired_width(260.0)
                        .frame(input_frame()),
                );
                if resp.changed() {
                    prefs_changed = true;
                }
                ComboBox::from_id_salt("composer-profile")
                    .width(100.0)
                    .selected_text(profile_label(&self.prefs.profile))
                    .show_ui(ui, |ui| {
                        for (val, label) in [("cheap", "省钱"), ("balanced", "均衡"), ("strong", "认真")] {
                            if ui.selectable_value(&mut self.prefs.profile, val.to_string(), label).changed() {
                                prefs_changed = true;
                            }
                        }
                    });
                if ui.checkbox(&mut self.prefs.auto_speak, "自动朗读").changed() {
                    prefs_changed = true;
                }
                ui.label(RichText::new("工作区留空时，从话里认出文件夹会先问你").size(11.0).color(theme::FAINT));
            });
        }
        if prefs_changed {
            self.save_prefs();
        }
        if toggle_opts {
            self.opts_open = !self.opts_open;
        }
        if send_clicked || enter_pressed {
            self.try_send_input();
        }
        if stop_clicked {
            let ids = self.active_task_ids();
            let _ = self.tx.send(Cmd::StopAll { ids });
        }
        if mic_clicked {
            self.toggle_mic(ui.ctx());
        }
    }

    fn sheet_ui(&mut self, ui: &mut Ui) {
        let mut acts: Vec<UiAct> = Vec::new();
        ui.horizontal_wrapped(|ui| {
            for tab in SheetTab::ALL {
                let selected = self.sheet_tab == tab;
                let unread = self.unread_count();
                let label = if tab == SheetTab::Notices && unread > 0 {
                    format!("通知 {unread}")
                } else {
                    tab.label().to_string()
                };
                let btn = Button::new(RichText::new(label).size(12.0).color(if selected { theme::BG } else { TEXT }))
                    .fill(if selected { theme::BLUE } else { theme::PANEL2 })
                    .stroke(Stroke::new(1.0, if selected { theme::BLUE } else { BORDER }))
                    .corner_radius(8.0);
                if ui.add(btn).clicked() && !selected {
                    acts.push(UiAct::SwitchSheet(tab));
                }
            }
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if ui.button("收起").clicked() {
                    acts.push(UiAct::CloseSheet);
                }
            });
        });
        ui.add_space(4.0);
        ui.separator();
        ui.add_space(4.0);
        match self.sheet_tab {
            SheetTab::Settings => self.settings_ui(ui),
            SheetTab::Approvals => self.approvals_ui(ui),
            SheetTab::Notices => self.notices_ui(ui),
            SheetTab::Health => self.health_ui(ui),
            SheetTab::Memory => self.memory_ui(ui),
            SheetTab::Permissions => self.permissions_ui(ui),
        }
        self.apply_acts(acts);
    }
}

fn ts_ms(iso: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(iso)
        .map(|d| d.timestamp_millis())
        .unwrap_or(0)
}

fn user_bubble(ui: &mut Ui, t: &Value) {
    let intent = s_of(t, "intent");
    let workspace = s_of(t, "workspace");
    let profile = s_of(t, "profile");
    let time = model::fmt_time(&s_of(t, "createdAt"));
    let meta = if workspace.is_empty() {
        format!("{time} · {}", profile_label(&profile))
    } else {
        format!("{time} · {} · 工作区 {}", profile_label(&profile), workspace)
    };
    let max_text_w = (ui.available_width() * 0.72).max(200.0);
    let galley = ui.painter().layout(
        model::truncate_chars(&intent, 1500),
        FontId::new(14.0, FontFamily::Proportional),
        TEXT,
        max_text_w,
    );
    let meta_galley = ui.painter().layout(
        model::truncate_chars(&meta, 130),
        FontId::new(10.5, FontFamily::Proportional),
        theme::DIM,
        max_text_w,
    );
    let pad_x = 12.0;
    let pad_y = 9.0;
    let gap = 4.0;
    let text_size = galley.size();
    let meta_size = meta_galley.size();
    let w = text_size.x.max(meta_size.x) + pad_x * 2.0;
    let h = pad_y * 2.0 + text_size.y + gap + meta_size.y;
    let avail_w = ui.available_width();
    let (rect, _) = ui.allocate_exact_size(Vec2::new(avail_w, h), Sense::hover());
    let bubble = egui::Rect::from_min_size(
        egui::pos2(rect.max.x - w, rect.min.y),
        Vec2::new(w, h),
    );
    ui.painter().rect_filled(bubble, 12.0, Color32::from_rgb(23, 42, 64));
    ui.painter().rect_stroke(
        bubble,
        12.0,
        Stroke::new(1.0, theme::BLUE.gamma_multiply(0.4)),
        egui::StrokeKind::Inside,
    );
    let text_pos = bubble.min + Vec2::new(pad_x, pad_y);
    ui.painter().galley(text_pos, galley, TEXT);
    ui.painter().galley(
        bubble.min + Vec2::new(pad_x, pad_y + text_size.y + gap),
        meta_galley,
        theme::DIM,
    );
    ui.add_space(3.0);
}

fn build_stream_sig(tasks: &Value, approvals: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(arr) = tasks.as_array() {
        for t in arr.iter().take(3) {
            parts.push(format!(
                "{}:{}:{}",
                s_of(t, "id"),
                state_of(t),
                s_of(t, "updatedAt")
            ));
        }
        parts.push(format!("n={}", arr.len()));
    }
    let pending = approvals
        .get("pending")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    parts.push(format!("p={pending}"));
    parts.join("|")
}

fn reason_label(r: &str) -> String {
    match r {
        "cancelled_from_ui" => "已取消（界面叫停）".to_string(),
        "user_stop" => "用户叫停".to_string(),
        other => other.to_string(),
    }
}

fn approval_bubble(ui: &mut Ui, a: &Value, acts: &mut Vec<UiAct>) {
    let id = s_of(a, "id");
    let title = s_of(a, "title");
    let kind = s_of(a, "kind");
    let tier = i_of(a, "tier");
    let task_id = s_of(a, "task_id");
    let created = model::fmt_time(&s_of(a, "created_at"));
    let detail = a.get("detail").cloned().unwrap_or(Value::Null);
    ui.horizontal(|ui| {
        ui.vertical(|ui| {
            ui.set_width(26.0);
            let (rect, _) = ui.allocate_exact_size(Vec2::new(24.0, 24.0), Sense::hover());
            ui.painter()
                .circle_filled(rect.center(), 12.0, Color32::from_rgb(54, 42, 18));
            ui.painter().text(
                rect.center(),
                Align2::CENTER_CENTER,
                "!",
                FontId::new(13.0, FontFamily::Proportional),
                theme::AMBER,
            );
        });
        ui.vertical(|ui| {
            let w = (ui.available_width() * 0.95).max(280.0);
            ui.set_max_width(w);
            Frame::new()
                .fill(Color32::from_rgb(34, 28, 16))
                .stroke(Stroke::new(1.0, theme::AMBER.gamma_multiply(0.55)))
                .corner_radius(12.0)
                .inner_margin(Margin::symmetric(12, 10))
                .show(ui, |ui| {
                    ui.set_max_width(w);
                    ui.horizontal_wrapped(|ui| {
                        theme::pill(ui, "等你批准", theme::AMBER);
                        ui.label(RichText::new(model::truncate_chars(&title, 120)).size(13.5).strong().color(TEXT));
                        theme::pill(ui, &format!("T{tier}"), theme::RED);
                        theme::pill(ui, &kind, theme::DIM);
                        ui.label(RichText::new(&created).size(10.5).color(theme::FAINT));
                    });
                    if !task_id.is_empty() {
                        ui.label(
                            RichText::new(format!("任务 {}", model::short_id(&task_id)))
                                .size(10.5)
                                .color(theme::FAINT)
                                .family(FontFamily::Monospace),
                        );
                    }
                    if !detail.is_null() {
                        ui.add_space(2.0);
                        ui.label(
                            RichText::new(pretty_json(&detail, 400))
                                .size(11.5)
                                .color(theme::DIM)
                                .family(FontFamily::Monospace),
                        );
                    }
                    ui.add_space(4.0);
                    ui.horizontal(|ui| {
                        if ui
                            .add(
                                Button::new(RichText::new("同意").size(12.5).color(theme::BG))
                                    .fill(theme::GREEN)
                                    .stroke(Stroke::NONE)
                                    .corner_radius(8.0),
                            )
                            .clicked()
                        {
                            acts.push(UiAct::Decide { id: id.clone(), decision: "approved".into() });
                        }
                        if ui
                            .add(
                                Button::new(RichText::new("拒绝").size(12.5).color(theme::RED))
                                    .fill(Color32::from_rgb(48, 25, 28))
                                    .stroke(Stroke::new(1.0, theme::RED.gamma_multiply(0.6)))
                                    .corner_radius(8.0),
                            )
                            .clicked()
                        {
                            acts.push(UiAct::Decide { id: id.clone(), decision: "rejected".into() });
                        }
                    });
                });
        });
    });
    ui.add_space(6.0);
}

// ══════════════════ 通用小部件 ══════════════════

fn input_frame() -> Frame {
    Frame::new()
        .fill(theme::INPUT)
        .stroke(Stroke::new(1.0, BORDER))
        .corner_radius(8.0)
        .inner_margin(Margin::symmetric(9, 6))
}

fn nav_item(ui: &mut Ui, label: &str, badge: usize, active: bool) -> bool {
    let w = ui.available_width();
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(w, 34.0), Sense::click());
    let hovered = resp.hovered();
    if active {
        ui.painter().rect_filled(rect, 8.0, Color32::from_rgb(30, 39, 56));
        let bar = egui::Rect::from_min_size(rect.min + Vec2::new(0.0, 8.0), Vec2::new(3.0, 18.0));
        ui.painter().rect_filled(bar, 2.0, theme::BLUE);
    } else if hovered {
        ui.painter().rect_filled(rect, 8.0, Color32::from_rgb(24, 29, 40));
    }
    let color = if active { TEXT } else { theme::DIM };
    ui.painter().text(
        rect.min + Vec2::new(14.0, rect.height() / 2.0),
        Align2::LEFT_CENTER,
        label,
        FontId::new(13.5, FontFamily::Proportional),
        color,
    );
    if badge > 0 {
        let txt = if badge > 99 { "99+".to_string() } else { badge.to_string() };
        let galley = ui
            .painter()
            .layout_no_wrap(txt, FontId::new(11.0, FontFamily::Proportional), Color32::from_rgb(25, 18, 4));
        let bw = galley.size().x + 12.0;
        let brect = egui::Rect::from_min_size(
            egui::pos2(rect.max.x - bw - 8.0, rect.center().y - 9.0),
            Vec2::new(bw, 18.0),
        );
        ui.painter().rect_filled(brect, 9.0, theme::AMBER);
        ui.painter()
            .galley(brect.center() - galley.size() / 2.0, galley, Color32::from_rgb(25, 18, 4));
    }
    if hovered {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, true, label));
    resp.clicked()
}

fn status_dot(ui: &mut Ui, color: Color32, text: &str) {
    ui.horizontal(|ui| {
        let (rect, _) = ui.allocate_exact_size(Vec2::new(8.0, 8.0), Sense::hover());
        ui.painter().circle_filled(rect.center(), 3.5, color);
        ui.label(RichText::new(text).size(11.0).color(theme::DIM));
    });
}

fn stat_card(ui: &mut Ui, label: &str, value: &str, sub: &str, color: Color32) {
    theme::card().show(ui, |ui| {
        ui.set_min_width(ui.available_width());
        ui.set_min_height(82.0);
        ui.label(RichText::new(label).size(12.0).color(theme::DIM));
        ui.add_space(2.0);
        ui.label(
            RichText::new(value)
                .font(FontId::new(24.0, FontFamily::Monospace))
                .color(color)
                .strong(),
        );
        ui.label(RichText::new(sub).size(11.0).color(theme::FAINT));
    });
}

fn section_title(ui: &mut Ui, text: &str) {
    ui.label(
        RichText::new(text.to_uppercase())
            .size(11.5)
            .strong()
            .color(theme::FAINT),
    );
    ui.add_space(2.0);
}

fn kv_row(ui: &mut Ui, k: &str, v: &str) {
    ui.horizontal(|ui| {
        ui.label(RichText::new(k).size(12.0).color(theme::DIM));
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.add(Label::new(RichText::new(v).size(12.5).color(TEXT)).truncate());
        });
    });
}

fn count_card(ui: &mut Ui, title: &str, rows: &[Value], key: &str, translate_state: bool) {
    section_title(ui, title);
    theme::card().show(ui, |ui| {
        ui.set_min_width(ui.available_width());
        if rows.is_empty() {
            ui.label(RichText::new("暂无数据").size(12.5).color(theme::DIM));
            return;
        }
        for row in rows {
            let k = s_of(row, key);
            let c = i_of(row, "c");
            let label = if translate_state {
                let zh = theme::state_label(&k);
                if zh == "未知" { k.clone() } else { format!("{}（{}）", zh, k) }
            } else if k.is_empty() {
                "—".to_string()
            } else {
                k
            };
            kv_row(ui, &label, &c.to_string());
        }
    });
}

fn profile_label(profile: &str) -> String {
    match profile {
        "cheap" => "省钱".into(),
        "balanced" => "均衡".into(),
        "strong" => "认真".into(),
        other => other.to_string(),
    }
}

fn auto_tier_label(tier: i64) -> String {
    if tier <= 0 {
        "0 档：全都问我".into()
    } else {
        format!("{tier} 档及以下自动同意")
    }
}

fn dc_mode_label(mode: &str) -> &'static str {
    match mode {
        "allow" => "不用问",
        "off" => "不许碰",
        _ => "每次问我",
    }
}

fn approval_status_label(s: &str) -> &'static str {
    match s {
        "pending" => "待处理",
        "approved" => "已同意",
        "executed" => "已执行",
        "rejected" | "denied" => "已拒绝",
        "revoked" => "已撤销",
        "expired" => "已过期",
        _ => "其他",
    }
}

fn goal_status_label(status: &str) -> &'static str {
    match status {
        "paused" => "暂停",
        "done" => "已完成",
        "archived" => "已归档",
        _ => "进行中",
    }
}

fn goal_status_color(status: &str) -> Color32 {
    match status {
        "active" => theme::GREEN,
        "paused" => theme::AMBER,
        "done" => theme::BLUE,
        "archived" => theme::FAINT,
        _ => theme::GREEN,
    }
}

fn describe_wake(d: &Value) -> String {
    if let Some(err) = d.get("error").and_then(|v| v.as_str()) {
        if !err.is_empty() {
            return format!("异常：{err}");
        }
    }
    if d.get("enabled").and_then(|v| v.as_bool()) != Some(true) {
        return "未开启".into();
    }
    if let Some(state) = d.get("state").and_then(|v| v.as_str()) {
        let mapped = match state {
            "listening" | "running" => "正在听唤醒词",
            "wake" => "已唤醒，请说指令",
            "command" => "已收到指令",
            "bargein" => "已打断播报",
            "error" => "唤醒异常",
            "off" => "未开启",
            other => other,
        };
        return mapped.to_string();
    }
    if d.get("running").and_then(|v| v.as_bool()) == Some(true) {
        "正在听唤醒词".into()
    } else {
        "已开启（未在运行）".into()
    }
}

fn permission_lines(d: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    let tier = auto_tier_of(d).unwrap_or(0);
    lines.push(format!(
        "自动同意上限：{}",
        if tier == 0 { "关（0 档）".to_string() } else { format!("{tier} 档及以下") }
    ));
    let ttl = d
        .get("approvals")
        .and_then(|a| a.get("ttl_hours"))
        .or_else(|| d.get("ttl_hours"))
        .or_else(|| d.get("approval_ttl_hours"))
        .or_else(|| d.get("approvals_ttl_hours"));
    match ttl {
        Some(v) => lines.push(format!("审批单有效期（TTL）：{v} 小时")),
        None => lines.push("审批单有效期（TTL）：未提供".into()),
    }
    let dc = d.get("data_classes").or_else(|| d.get("dataClasses")).cloned().unwrap_or(json!({}));
    for (k, label) in [
        ("credential", "凭据"),
        ("browser_session", "浏览器会话"),
        ("chat_db", "聊天库"),
        ("trading_account", "交易账户"),
    ] {
        let v = dc.get(k).and_then(|x| x.as_str()).unwrap_or("ask");
        lines.push(format!("{label}：{}（{v}）", dc_mode_label(v)));
    }
    match d.get("sentinel") {
        Some(Value::Object(map)) if !map.is_empty() => {
            lines.push(format!("Sentinel 工具权限：{} 个工具", map.len()));
            for (name, perm) in map.iter().take(20) {
                let flag = |field: &str| match perm.get(field).and_then(|x| x.as_bool()) {
                    Some(false) => "禁",
                    _ => "允",
                };
                lines.push(format!(
                    "{name}：读 {} / 写 {} / 执行 {}",
                    flag("read"),
                    flag("write"),
                    flag("exec")
                ));
            }
        }
        _ => lines.push("Sentinel 工具权限：未提供".into()),
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_summary_lines() {
        let d = json!({
            "auto_approve_max_tier": 2,
            "approvals": { "ttl_hours": 24 },
            "data_classes": { "credential": "off", "browser_session": "allow" },
            "sentinel": { "bash": { "read": true, "write": false, "exec": true } }
        });
        let lines = permission_lines(&d);
        assert!(lines[0].contains("2 档"));
        assert!(lines[1].contains("24 小时"));
        assert!(lines.iter().any(|l| l.contains("凭据") && l.contains("不许碰")));
        assert!(lines.iter().any(|l| l.contains("bash") && l.contains("写 禁")));
    }

    #[test]
    fn wake_description() {
        assert_eq!(describe_wake(&json!({ "enabled": false })), "未开启");
        assert_eq!(describe_wake(&json!({ "enabled": true, "state": "listening" })), "正在听唤醒词");
        assert!(describe_wake(&json!({ "error": "boom" })).contains("boom"));
    }

    #[test]
    fn auto_tier_extract() {
        assert_eq!(auto_tier_of(&json!({ "auto_approve_max_tier": 3 })), Some(3));
        assert_eq!(auto_tier_of(&json!({ "approvals": { "auto_approve_max_tier": 1 } })), Some(1));
        assert_eq!(auto_tier_of(&json!({})), None);
    }

    #[test]
    fn mic_state_machine_helpers() {
        // 只有最新 request id 的转写结果才算数；取消/超时后迟到的结果被丢弃。
        assert!(mic_done_is_current(Some(7), 7));
        assert!(!mic_done_is_current(Some(8), 7));
        assert!(!mic_done_is_current(None, 7));
        // 输入框内容变了就不覆盖用户文本。
        assert!(mic_draft_unchanged(3, 3));
        assert!(!mic_draft_unchanged(4, 3));
        // 15 秒转写超时。
        let now = Instant::now();
        let started = now - Duration::from_secs(15);
        assert!(mic_timed_out(Some(started), now, MIC_TRANSCRIBE_TIMEOUT));
        assert!(!mic_timed_out(Some(now - Duration::from_secs(14)), now, MIC_TRANSCRIBE_TIMEOUT));
        assert!(!mic_timed_out(None, now, MIC_TRANSCRIBE_TIMEOUT));
    }
}
