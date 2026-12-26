/**
 * src/bridge/message-format.ts —— 统一消息入口的文案格式化（不碰账本、不发请求）。
 *
 * 设置/状态命令的文案、直答失败说明、给用户的 Markdown 清洗、任务回执与短号摘要
 * 都集中在这里；飞书工具侧旧模块只 re-export，不再各写一份。
 */

import { shortTaskId } from "./push.ts";
import { formatFailureReason } from "./failure-reason.ts";

// ── 命令/状态文案 ──

export const PRIVATE_ONLY_TEXT = "这个命令只在私聊里用";

export const SETTINGS_HELP_TEXT =
  "飞书私聊里可以直接说这些：\n" +
  "· 人设：「你以后叫小刘」「头像换成🦊」「说话简洁点」「以后用英文回复」。\n" +
  "· 记忆：「记住我喜欢喝咖啡」「以后叫我小明」「你记得我什么」「忘掉 喝咖啡」。\n" +
  "· 定时任务：「触发器」看列表；「暂停触发器 每日体检」「恢复触发器 1」；「把触发器 每日体检 改成每 60 分钟」；「新建触发器 名称 | 每60分钟 | 任务：要做什么」；「删掉触发器 名称」。\n" +
  "· 权限：「权限」看总览；「自动同意调到 2」「关掉自动同意」；「禁止微信写权限」「允许浏览器读权限」；「数据开关」。\n" +
  "· 成本：「成本」「最近 7 天花费」。\n" +
  "· 本机待办：「记待办 明天交电费」「本机待办」「完成待办 #1」。\n" +
  "· 任务：「取消 #短号」「#短号 进度」「有什么要批的」。\n" +
  "查进度和设置这类消息不会建任务。";

const STATE_LABEL: Record<string, string> = {
  revoked: "已撤销",
  rejected: "已拒绝",
  expired: "已过期",
  cancelled: "已取消",
};
export const stateLabel = (value: unknown): string => STATE_LABEL[String(value)] ?? String(value ?? "未知");

const SERVICE_LABEL: Record<string, string> = {
  files: "文件",
  browser: "浏览器",
  logged_browser: "已登录浏览器",
  clean_browser: "干净浏览器",
  desktop: "桌面",
  native_desktop: "本机桌面",
  wechat: "微信",
  wecom: "企微",
  feishu: "飞书",
  email: "邮箱",
  exec: "命令",
  terminal: "终端",
  brain: "大脑",
  snapshot: "快照",
  practice: "练习",
  dot_recall: "回忆",
  skillbook: "技能",
  todo_rules: "待办口径",
};
export const CATEGORY_LABEL: Record<string, string> = { read: "读", write: "写", exec: "执行" };
export const DATA_CLASS_LABEL: Record<string, string> = {
  credential: "凭据",
  browser_session: "浏览器登录态",
  chat_db: "聊天记录",
  trading_account: "交易账户",
};
export const DATA_CLASS_MODE: Record<string, string> = { ask: "每次问我", off: "拒绝", allow: "放行" };
export const serviceLabel = (key: string): string => SERVICE_LABEL[key] ?? key;

export function formatTokens(n: unknown): string {
  const v = Number(n) || 0;
  if (v >= 100000000) return `${(v / 100000000).toFixed(2)} 亿`;
  if (v >= 10000) return `${(v / 10000).toFixed(1)} 万`;
  return String(v);
}

export function everyMinutesText(minutes: unknown): string {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return "按条件触发";
  if (minutes % 1440 === 0) return minutes === 1440 ? "每天" : `每 ${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
  return `每 ${minutes} 分钟`;
}

export function formatCostSummary(body: Record<string, unknown>): string {
  const list = Array.isArray(body.by_trigger) ? (body.by_trigger as Array<Record<string, unknown>>) : [];
  const total = list.reduce((acc, x) => acc + (Number(x.tokens) || 0), 0);
  const days = Number(body.days) || 7;
  const top = list.slice(0, 6).map((x) => {
    const name = String(x.trigger ?? "未知");
    const failed = Number(x.failed) || 0;
    const extra = Number(x.max) > 0 ? `，中位 ${formatTokens(x.median)}、最高 ${formatTokens(x.max)}` : "";
    return `· ${name}：${formatTokens(x.tokens)} token（${Number(x.tasks) || 0} 单${failed > 0 ? `，失败 ${failed}` : ""}${extra}）`;
  });
  return (
    `最近 ${days} 天共花 ${formatTokens(total)} token（${Number(body.total_tasks) || 0} 个根任务）。\n` +
    (top.length === 0 ? "这段时间还没有任务花费。" : `按来源：\n${top.join("\n")}`)
  );
}

export function formatDataClasses(body: Record<string, unknown>): string {
  const dc = body.data_classes !== null && typeof body.data_classes === "object" ? (body.data_classes as Record<string, unknown>) : {};
  const lines = Object.keys(DATA_CLASS_LABEL).map(
    (key) => `· ${DATA_CLASS_LABEL[key]}：${DATA_CLASS_MODE[String(dc[key] ?? "ask")] ?? String(dc[key] ?? "ask")}`,
  );
  return (
    `敏感数据开关：\n${lines.join("\n")}\n` +
    "改法：「把聊天记录设为拒绝」「允许交易账户」「聊天数据改成每次问」。"
  );
}

export function formatTriggerList(body: Record<string, unknown>): string {
  const list = Array.isArray(body.triggers) ? (body.triggers as Array<Record<string, unknown>>) : [];
  if (list.length === 0) return "现在没有配置触发器。";
  const lines = list.slice(0, 15).map((t) => {
    const idx = Number(t.index) || 0;
    const name = String(t.name ?? `触发器 ${idx}`);
    const when = everyMinutesText(t.every_minutes);
    return `${idx}. ${name}（${when}，${t.enabled === true ? "开着" : "已暂停"}）`;
  });
  const more = list.length > 15 ? `\n…还有 ${list.length - 15} 个` : "";
  const on = list.filter((t) => t.enabled === true).length;
  return (
    `现在有 ${list.length} 个触发器，${on} 个开着：\n${lines.join("\n")}${more}\n` +
    "要暂停或恢复就说「暂停触发器 1」或「恢复触发器 名字」；改间隔说「把触发器 名字 改成每 60 分钟」；删掉说「删掉触发器 名字」；新建说「新建触发器 名字 | 每60分钟 | 任务：要做什么」。"
  );
}

export function formatPermissions(body: Record<string, unknown>): string {
  const tier = Number(body.auto_approve_max_tier) || 0;
  const tierText =
    tier === 0
      ? "关（每件事都要你点头）"
      : `${tier} 档及以下直接办（5 档身份/钱、6 档危险永远问你）`;
  const dc = body.data_classes !== null && typeof body.data_classes === "object" ? (body.data_classes as Record<string, unknown>) : {};
  const dcLines = Object.keys(DATA_CLASS_LABEL)
    .map((key) => `· ${DATA_CLASS_LABEL[key]}：${DATA_CLASS_MODE[String(dc[key] ?? "ask")] ?? String(dc[key] ?? "ask")}`)
    .join("\n");
  const sentinel =
    body.sentinel !== null && typeof body.sentinel === "object" ? (body.sentinel as Record<string, unknown>) : {};
  const groups: { no: string[]; read: string[]; write: string[]; exec: string[] } = { no: [], read: [], write: [], exec: [] };
  for (const [key, perm] of Object.entries(sentinel)) {
    if (perm === null || typeof perm !== "object") continue;
    const p = perm as Record<string, unknown>;
    const label = serviceLabel(key);
    if (p.read === true && p.write === true) groups.no.push(label);
    else if (p.read === true) groups.read.push(label);
    else if (p.write === true) groups.write.push(label);
    else if (p.exec === true) groups.exec.push(label);
  }
  const sentinelLines: string[] = [];
  if (groups.no.length > 0) sentinelLines.push(`· 可读可写：${groups.no.join("、")}`);
  if (groups.read.length > 0) sentinelLines.push(`· 只读：${groups.read.join("、")}`);
  if (groups.write.length > 0) sentinelLines.push(`· 只写：${groups.write.join("、")}`);
  if (groups.exec.length > 0) sentinelLines.push(`· 只可执行：${groups.exec.join("、")}`);
  return (
    `自动同意：${tierText}\n` +
    `敏感数据：\n${dcLines}\n` +
    `工具权限：\n${sentinelLines.join("\n")}\n` +
    "改自动同意：说「自动同意调到 2」或「关掉自动同意」。\n" +
    "改工具权限：说「禁止微信写权限」「允许浏览器读权限」这类话。"
  );
}

// ── 直答失败说明（D12 文案，与飞书工具侧旧模块同源） ──

const FALLBACK_NOTICE_BASE = "这次查询没成功，所以没有可靠结果；我没有另外建任务。你稍后再问一次。";
export const TODO_STATUS_TEXT: Record<string, string> = {
  ok: "查过了",
  not_configured: "没接上",
  failed: "查询失败",
  timeout: "超时",
  unparsed: "查到了但认不出条目",
  partial: "只读到一部分",
};

export function buildFallbackNoticeText(outcome: {
  failed_sources?: string[];
  attempted_sources?: string[];
  todo_sources?: Array<{ source: string; status: string; detail?: string }>;
}): string {
  const lines = [FALLBACK_NOTICE_BASE];
  const failed = Array.isArray(outcome.failed_sources)
    ? outcome.failed_sources.filter((s) => typeof s === "string" && s.trim() !== "").map((s) => s.trim())
    : [];
  const tried = Array.isArray(outcome.attempted_sources)
    ? outcome.attempted_sources.filter((s) => typeof s === "string" && s.trim() !== "").map((s) => s.trim())
    : [];
  if (failed.length > 0) {
    lines.push(`没查成的是：${failed.join("、")}${tried.length > 0 ? `（这次试过：${tried.join("、")}）` : ""}。`);
  }
  const todo = Array.isArray(outcome.todo_sources)
    ? outcome.todo_sources.filter((s) => s !== null && typeof s === "object" && typeof s.source === "string")
    : [];
  const todoBad = todo.filter((s) => s.status !== "ok" && s.status !== "partial");
  if (todoBad.length > 0) {
    const parts = todoBad.map((s) => {
      const status = TODO_STATUS_TEXT[s.status] ?? String(s.status ?? "");
      const detail = typeof s.detail === "string" && s.detail !== "" ? `：${s.detail}` : "";
      return `${s.source}（${status}${detail}）`;
    });
    lines.push(`个人待办来源里没查成：${parts.join("、")}。`);
  }
  const todoPartial = todo.filter((s) => s.status === "partial");
  if (todoPartial.length > 0) {
    const parts = todoPartial.map((s) => {
      const status = TODO_STATUS_TEXT[s.status] ?? String(s.status ?? "");
      const detail = typeof s.detail === "string" && s.detail !== "" ? `：${s.detail}` : "";
      return `${s.source}（${status}${detail}）`;
    });
    lines.push(`个人待办来源里只读到一部分：${parts.join("、")}。`);
  }
  return lines.join("\n");
}

// ── 文本清洗与回执 ──

export function stripMarkdownForFeishu(text: string): string {
  return String(text ?? "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/^([ \t]*)[-*+][ \t]+/gm, "$1· ")
    .trim();
}

/** 出口兜底：32 位内部任务号一律换成 8 位短号（带 #），不让内部 id 出现在用户可见文本里。 */
export function cleanOutgoingText(text: string): string {
  return String(text ?? "").replace(/\btask_[0-9a-f]{6,}\b/gi, (m) => `#${shortTaskId(m)}`);
}

export function briefIntent(value: unknown, max = 20): string {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

// ── 进度文案（唯一拼装处；push.ts 复用，不再自己拼一份） ──

/** 账本 steps.status 的中文标签；未知状态回落原值，不吞。 */
export const STEP_STATUS_LABEL: Record<string, string> = {
  pending: "未开始",
  started: "进行中",
  succeeded: "已完成",
  failed: "失败",
  interrupted: "被打断",
  skipped: "跳过",
  rolled_back: "已回滚",
};

/** token 还没结算写「token 待结算」，不显示 0；过万按「约 X.X 万」说。 */
export function formatSpendText(spent: number): string {
  if (spent <= 0) return "token 待结算";
  if (spent >= 10_000) return `花了约 ${(spent / 10_000).toFixed(1)} 万 token`;
  return `花了 ${spent} token`;
}

/**
 * 长任务进度文案：意图摘要 + 一句白话说明。
 * - 只说「已做 N 步」和最近一步的中文状态，不露内部工具名；
 * - 进度段叫「第 k/n 段」不叫「里程碑」；
 * - 一步都没落（total=0）时整条文案里不出现「步」字；
 * - 标点统一用中文全角冒号与逗号（与 result 文案同一口径）。
 */
export function formatProgressText(input: {
  intent: string;
  steps: readonly { status: string }[];
  milestones: readonly { state: string; title?: string }[];
  spent: number;
  minutes: number;
}): string {
  const { steps, milestones } = input;
  const total = steps.length;
  const last = total === 0 ? undefined : steps[total - 1];
  const bits: string[] = [];
  if (total > 0) {
    bits.push(`已做 ${total} 步`);
    if (last !== undefined) bits.push(`最近一步：${STEP_STATUS_LABEL[last.status] ?? last.status}`);
  }
  const msTotal = milestones.length;
  const msDone = milestones.filter((m) => m.state === "done").length;
  const msIndex = msTotal === 0 ? 0 : Math.min(msDone + 1, msTotal);
  const msTitle = msTotal === 0 ? "" : (milestones[msIndex - 1]?.title ?? "");
  if (msTotal > 0) bits.push(`第 ${msIndex}/${msTotal} 段：${msTitle}`);
  bits.push(formatSpendText(input.spent));
  bits.push(`已跑 ${input.minutes} 分钟`);
  return [`还在办：${briefIntent(input.intent, 60)}`, bits.join("，")].join("\n");
}

/** 结果消息的用户原话引用：并发多任务时各带各的原话；原话/标题都空也不留空。 */
export function userQuoteText(intent: unknown, fallback?: unknown): string {
  const raw = String(intent ?? "").replace(/\s+/g, " ").trim();
  const alt = String(fallback ?? "").replace(/\s+/g, " ").trim();
  const shown = (raw !== "" ? raw : alt !== "" ? alt : "这件事").slice(0, 30);
  return `关于「${shown}」：`;
}

// ── 父任务子任务累计汇总（rollup）──

/** 一条 delegate 子任务的汇总素材：状态取账本 7 态之一，结论传首行文本。 */
export interface ChildrenRollupRow {
  id: string;
  parent_id?: string | null;
  /** 账本 tasks.state 七态之一：queued/running/awaiting_approval/paused/done/failed/cancelled。 */
  state: string;
  intent?: string | null;
  state_reason?: string | null;
  blocked_on_json?: string | null;
  /** 是否有一张待审批卡在等（调用方按 approvals 或 state=awaiting_approval 给）。 */
  awaiting_approval?: boolean;
  /** 结论首行；没有可给空串。 */
  conclusion?: string | null;
}

const ROLLUP_NAME_MAX = 24;
const ROLLUP_CONCLUSION_MAX = 30;
const ROLLUP_REASON_MAX = 60;

function rollupName(row: ChildrenRollupRow): string {
  const name = briefIntent(row.intent, ROLLUP_NAME_MAX);
  return name !== "" ? name : "子任务";
}

function rollupBlockedDetail(row: ChildrenRollupRow): string {
  const raw = row.blocked_on_json ?? "";
  if (raw.trim() !== "") {
    try {
      const parsed = JSON.parse(raw) as { reason?: unknown };
      if (typeof parsed.reason === "string" && parsed.reason.trim() !== "") {
        return briefIntent(parsed.reason, 40);
      }
    } catch {
      /* 坏 JSON 回落 state_reason */
    }
  }
  return briefIntent(row.state_reason ?? "", 40);
}

/** 状态映射：done→done；failed/cancelled→unfinished；awaiting_approval/paused/blocked→decision；
 *  其余（queued/running）→progress，不混进终态。 */
function rollupKind(row: ChildrenRollupRow): "done" | "unfinished" | "decision" | "progress" {
  if (row.state === "done") return "done";
  if (row.state === "failed" || row.state === "cancelled") return "unfinished";
  if (row.state === "awaiting_approval" || row.state === "paused" || row.awaiting_approval === true) {
    return "decision";
  }
  if (typeof row.blocked_on_json === "string" && row.blocked_on_json.trim() !== "") return "decision";
  return "progress";
}

function rollupDoneLine(row: ChildrenRollupRow): string {
  const firstLine = (row.conclusion ?? "").split(/\r?\n/, 1)[0] ?? "";
  const conclusion = briefIntent(firstLine, ROLLUP_CONCLUSION_MAX);
  return conclusion === "" ? `· ${rollupName(row)}` : `· ${rollupName(row)}：${conclusion}`;
}

function rollupUnfinishedLine(row: ChildrenRollupRow): string {
  if (row.state === "cancelled") return `· ${rollupName(row)}：已取消`;
  const reason = briefIntent(formatFailureReason(row.state_reason, row.intent ?? ""), ROLLUP_REASON_MAX);
  return `· ${rollupName(row)}：${reason === "" ? "原因不明" : reason}`;
}

function rollupDecisionLine(row: ChildrenRollupRow): string {
  const name = rollupName(row);
  const waiting = row.state === "awaiting_approval" || row.awaiting_approval === true;
  if (waiting) return `· ${name}：等你审批`;
  const detail = rollupBlockedDetail(row);
  const head = row.state === "paused" ? "停住了" : "卡住了";
  return detail === "" ? `· ${name}：${head}，等你决定` : `· ${name}：${head}（${detail}）`;
}

function rollupSection(title: string, lines: readonly string[]): string {
  return `${title}：\n${lines.length === 0 ? "· 无" : lines.join("\n")}`;
}

function rollupNextLines(
  progress: readonly ChildrenRollupRow[],
  decisionCount: number,
  unfinishedCount: number,
): string[] {
  const lines: string[] = [];
  if (progress.length > 0) {
    const names = progress
      .map((r) => `${rollupName(r)}（${r.state === "running" ? "进行中" : "排队中"}）`)
      .join("、");
    lines.push(`· 还有 ${progress.length} 个没跑完：${names}`);
  }
  if (decisionCount > 0) lines.push(`· 有 ${decisionCount} 个等你决定/审批，处理后可继续`);
  if (unfinishedCount > 0) lines.push(`· 有 ${unfinishedCount} 个没做成，可以重派`);
  if (lines.length === 0) lines.push("· 全部完成，无需操作");
  return lines;
}

/**
 * 父任务子任务累计快照（纯函数）：固定四段「已完成 / 未完成 / 需要你决定 / 下一步」，
 * 未完成逐条列全不丢项；进行中单独归到下一步，不混进终态。rows 为空返回空串（调用方不产出）。
 */
export function formatChildrenRollup(rows: readonly ChildrenRollupRow[], parentId?: string): string {
  if (rows.length === 0) return "";
  const done: ChildrenRollupRow[] = [];
  const unfinished: ChildrenRollupRow[] = [];
  const decision: ChildrenRollupRow[] = [];
  const progress: ChildrenRollupRow[] = [];
  for (const row of rows) {
    const kind = rollupKind(row);
    if (kind === "done") done.push(row);
    else if (kind === "unfinished") unfinished.push(row);
    else if (kind === "decision") decision.push(row);
    else progress.push(row);
  }
  const parent = parentId ?? rows[0]?.parent_id ?? "";
  const header = `【累计】父任务 ${shortTaskId(parent)} 子任务汇总（完成 ${done.length}/${rows.length}）`;
  return [
    header,
    rollupSection("已完成", done.map(rollupDoneLine)),
    rollupSection("未完成", unfinished.map(rollupUnfinishedLine)),
    rollupSection("需要你决定", decision.map(rollupDecisionLine)),
    rollupSection("下一步", rollupNextLines(progress, decision.length, unfinished.length)),
  ].join("\n");
}

export function attachmentNotice(
  attachments: readonly { type?: string; image_key?: string; file_key?: string; file_name?: string }[],
): string {
  if (attachments.length === 0) return "";
  const lines = attachments.map((a) => {
    const type = typeof a.type === "string" && a.type.trim() !== "" ? a.type.trim() : "附件";
    const bits: string[] = [];
    if (typeof a.image_key === "string" && a.image_key !== "") bits.push(`image_key=${a.image_key}`);
    if (typeof a.file_key === "string" && a.file_key !== "") bits.push(`file_key=${a.file_key}`);
    if (typeof a.file_name === "string" && a.file_name !== "") bits.push(`file_name=${a.file_name}`);
    return `· ${type}${bits.length > 0 ? `（${bits.join("，")}）` : ""}`;
  });
  return `用户这条消息带了附件（可用飞书手读取/下载/发送）：\n${lines.join("\n")}`;
}
