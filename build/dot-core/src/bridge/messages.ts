/**
 * src/bridge/messages.ts —— 大脑统一消息入口（POST /dot/bridge/v1/messages）的判断主体。
 *
 * 入口（飞书适配器等肢体）只调一次这里，拿到一条对用户可见的 text 发出去。
 * 大脑内部按固定顺序处理：
 *   幂等（同一 message_id 只处理一次、重复调用返回同一结果）
 *   → 设置/状态命令（解析迁自飞书工具侧，不建任务）
 *   → 直答（走已有 reply 服务，可调只读手）
 *   → 建任务（只在直答模型回【要办】时，走 POST /tasks 的内部逻辑）
 * 直答失败只回一句失败说明，不产生第二条消息、不建任务。
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  listOpenApprovals,
  listTasks,
  readTaskView,
  renderProgressCard,
  type LedgerDb,
  type TaskRow,
} from "../ledger/index.ts";
import {
  REPLY_MAX_INTENT_CHARS,
  REPLY_MAX_MAX_CHARS,
  REPLY_TASK_HANDOFF_PREFIX,
  replyErrorMessage,
  type ReplyFn,
  type ReplyOutcome,
} from "../reply/index.ts";
import {
  parseFeishuCommand,
  parseProfileCommand,
  type FeishuCommand,
  type ProfileCommand,
} from "./message-commands.ts";
import { shortTaskId } from "./push.ts";

// ── 与飞书入口一致的分流词表与回执（2026-12-15～18 规则，原样搬入大脑） ──

export const STATUS_RE = /(还没|未完成|没做完|进度|状态|做了什么|干了什么|在干嘛|在做什么)/;
export const ACTION_RE =
  /(建个|建一|建任务|建个任务|发给|发个|发一|发我|发邮件|发消息|发文件|写个|写一|写份|写下|写入|整理|删掉|删了|删除|改个|改一|改成|改下|更新|调整|装个|装一|安装|跑个|跑一|打印|下载|上传|生成|提交|部署|查资料|做个|做一|安排个|安排一|安排下|定个|定一|订个|订一|约个|约一|提醒|加个|加一|订|发|取消|准备|交|催|(?<![什么的有些点看哪])安排|(?<!安)排)/;
export const QUERY_RE = /(日程|日历|几号|星期|礼拜|天气|几点|有没有|什么|吗|呢|？|\?|(?:的|有|哪)安排|企微|微信|邮件|邮箱|群消息|待办)/;
export const PERSONAL_TODO_RE = /(待办|todo)/i;
export const DATA_SOURCE_RE = /(企业微信|企微|微信|邮件|邮箱|群消息)/;
export const SELF_TASK_RE = /(任务|alldot)/i;
export const CORRECTION_RE =
  /(不是我的活|不用你办|跟你无关|跟你说一下|没事了|不用管|^\s*(?:不用|不用了|算了|先这样|别管了|知道了|好的|ok)\s*$)/i;
export const CORRECTION_NOTICE_TEXT = "好，这句我不动。";
export const STATEMENT_NOTICE_TEXT = "收到了。";
const STATEMENT_MAX_CHARS = 30;
const STATEMENT_IMPERATIVE_RE =
  /把|给我|帮我|替我|为我|麻烦|请你|请把|要你|让你|之后|然后|顺便|记得|别忘|需要你|你得|你要|#|@|[A-Za-z]:[\\/]|\/\S+\/|\d{4,}/;
const STATEMENT_FOLLOWUP_RE = /(之后|然后|顺便|你|帮我|给我)/;

function isDataSourceStatusQuestion(text: string): boolean {
  return DATA_SOURCE_RE.test(text) && !SELF_TASK_RE.test(text);
}

function looksLikeStatement(text: string): boolean {
  if (text.length > STATEMENT_MAX_CHARS) return false;
  if (/[?？]\s*$/.test(text)) return false;
  if (!/了$/.test(text)) return false;
  if (STATEMENT_IMPERATIVE_RE.test(text)) return false;
  if (STATEMENT_FOLLOWUP_RE.test(text)) return false;
  return true;
}

// ── 文案（逐字保留飞书侧现有文案） ──

const PRIVATE_ONLY_TEXT = "这个命令只在私聊里用";
const SETTINGS_HELP_TEXT =
  "飞书私聊里可以直接说这些：\n" +
  "· 人设：「你以后叫小刘」「头像换成🦊」「说话简洁点」「以后用英文回复」。\n" +
  "· 记忆：「记住我喜欢喝咖啡」「以后叫我小明」「你记得我什么」「忘掉 喝咖啡」。\n" +
  "· 定时任务：「触发器」看列表；「暂停触发器 每日体检」「恢复触发器 1」；「把触发器 每日体检 改成每 60 分钟」；「新建触发器 名称 | 每60分钟 | 任务：要做什么」；「删掉触发器 名称」。\n" +
  "· 权限：「权限」看总览；「自动同意调到 2」「关掉自动同意」；「禁止微信写权限」「允许浏览器读权限」；「数据开关」。\n" +
  "· 成本：「成本」「最近 7 天花费」。\n" +
  "· 任务：「取消 #短号」「#短号 进度」「有什么要批的」。\n" +
  "查进度和设置这类消息不会建任务。";

const STATE_LABEL: Record<string, string> = { revoked: "已撤销", rejected: "已拒绝", expired: "已过期", cancelled: "已取消" };
const stateLabel = (value: unknown): string => STATE_LABEL[String(value)] ?? String(value ?? "未知");

const SERVICE_LABEL: Record<string, string> = {
  files: "文件", browser: "浏览器", logged_browser: "已登录浏览器", clean_browser: "干净浏览器",
  desktop: "桌面", native_desktop: "本机桌面", wechat: "微信", wecom: "企微", feishu: "飞书",
  email: "邮箱", exec: "命令", terminal: "终端", brain: "大脑", snapshot: "快照",
  practice: "练习", dot_recall: "回忆", skillbook: "技能", todo_rules: "待办口径",
};
const CATEGORY_LABEL: Record<string, string> = { read: "读", write: "写", exec: "执行" };
const DATA_CLASS_LABEL: Record<string, string> = {
  credential: "凭据",
  browser_session: "浏览器登录态",
  chat_db: "聊天记录",
  trading_account: "交易账户",
};
const DATA_CLASS_MODE: Record<string, string> = { ask: "每次问我", off: "拒绝", allow: "放行" };
const serviceLabel = (key: string): string => SERVICE_LABEL[key] ?? key;

function formatTokens(n: unknown): string {
  const v = Number(n) || 0;
  if (v >= 100000000) return `${(v / 100000000).toFixed(2)} 亿`;
  if (v >= 10000) return `${(v / 10000).toFixed(1)} 万`;
  return String(v);
}

function everyMinutesText(minutes: unknown): string {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return "按条件触发";
  if (minutes % 1440 === 0) return minutes === 1440 ? "每天" : `每 ${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
  return `每 ${minutes} 分钟`;
}

function formatCostSummary(body: Record<string, unknown>): string {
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

function formatDataClasses(body: Record<string, unknown>): string {
  const dc = body.data_classes !== null && typeof body.data_classes === "object" ? (body.data_classes as Record<string, unknown>) : {};
  const lines = Object.keys(DATA_CLASS_LABEL).map(
    (key) => `· ${DATA_CLASS_LABEL[key]}：${DATA_CLASS_MODE[String(dc[key] ?? "ask")] ?? String(dc[key] ?? "ask")}`,
  );
  return (
    `敏感数据开关：\n${lines.join("\n")}\n` +
    "改法：「把聊天记录设为拒绝」「允许交易账户」「聊天数据改成每次问」。"
  );
}

function formatTriggerList(body: Record<string, unknown>): string {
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

function formatPermissions(body: Record<string, unknown>): string {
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

// ── 直答失败说明（D12 文案，原样搬入） ──

const FALLBACK_NOTICE_BASE = "这次查询没成功，所以没有可靠结果；我没有另外建任务。你稍后再问一次。";
const TODO_STATUS_TEXT: Record<string, string> = {
  ok: "查过了",
  not_configured: "没接上",
  failed: "查询失败",
  timeout: "超时",
  unparsed: "查到了但认不出条目",
  partial: "只读到一部分",
};

function buildFallbackNoticeText(outcome: {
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

function stripMarkdownForFeishu(text: string): string {
  return String(text ?? "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/^([ \t]*)[-*+][ \t]+/gm, "$1· ")
    .trim();
}

/** 出口兜底：32 位内部任务号一律换成 8 位短号（带 #），不让内部 id 出现在用户可见文本里。 */
function cleanOutgoingText(text: string): string {
  return String(text ?? "").replace(/\btask_[0-9a-f]{6,}\b/gi, (m) => `#${shortTaskId(m)}`);
}

function trimTrailingPunct(value: string): string {
  return value.replace(/[\s。！？!?.,，；;：:、）)]+$/u, "").trim();
}

function receiptText(intent: string): string {
  const shown = trimTrailingPunct(intent.replace(/\s+/g, " ").trim()).slice(0, 60);
  return shown === "" ? "好，我去办，办完在这儿说一声。" : `好，我去办：${shown}。`;
}

// ── 短号查任务 / 取消候选 ──

interface ShortTaskRow {
  id: string;
  state: string;
  intent: string;
  parent_id: string | null;
}

function briefIntent(value: unknown, max = 20): string {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function findTaskByShort(
  db: LedgerDb,
  short: string,
): { ok: true; taskId: string; row: ShortTaskRow; isChild: boolean } | { ok: false; message: string } {
  const rows =
    (db
      .prepare("SELECT id, state, intent, parent_id FROM tasks WHERE id LIKE ?")
      .all(`task_${String(short ?? "").toLowerCase()}%`) as unknown as ShortTaskRow[]) || [];
  const mark = (r: ShortTaskRow): string => {
    const child = r.parent_id !== null && r.parent_id !== undefined && String(r.parent_id) !== "";
    return `#${String(r.id).slice(5, 13)} ${String(r.state)}${child ? "（子任务）" : ""} ${briefIntent(r.intent)}`;
  };
  if (rows.length === 0) return { ok: false, message: `没找到 #${short}` };
  if (rows.length > 1) {
    return { ok: false, message: `#${short} 撞号，有这些：\n${rows.map((r) => `· ${mark(r)}`).join("\n")}` };
  }
  const row = rows[0]!;
  return {
    ok: true,
    taskId: String(row.id),
    row,
    isChild: row.parent_id !== null && row.parent_id !== undefined && String(row.parent_id) !== "",
  };
}

function listCancelCandidates(rows: ShortTaskRow[]): string {
  const list = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.parent_id === null)
    .filter((r) => ["queued", "running", "awaiting_approval", "paused"].includes(String(r.state)))
    .slice(0, 10)
    .map((r) => `· #${String(r.id).slice(5, 13)} ${String(r.state)} ${briefIntent(r.intent)}`)
    .join("\n");
  return list === "" ? "现在没有能叫停的任务。" : `要停哪一个？回「取消 #短号」：\n${list}`;
}

// ── 与桥路由/账本交互的内部 seam ──

export interface InternalInvokeRequest {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
}
export interface InternalInvokeResult {
  status: number;
  body: Record<string, unknown>;
}
/** 路由层注入：在同一个桥路由 handler 里调用已有内部 handler（不经过网络）。 */
export type InternalInvoke = (req: InternalInvokeRequest) => Promise<InternalInvokeResult>;

export type UnifiedKind = "answer" | "task" | "command";
export interface UnifiedMessageBody {
  ok: boolean;
  kind?: UnifiedKind;
  text: string;
  task_id?: string;
  error?: string;
  message?: string;
}

/** 共享近期对话存储的入口侧可见面（src/conversation/index.ts 实现）。 */
export interface ConversationContextStore {
  context(userKey: string): string;
  append(userKey: string, userText: string, replyText: string): boolean;
}

export interface UnifiedMessageDeps {
  db: () => LedgerDb;
  reply?: ReplyFn;
  /** 共享近期对话：直答上下文读它、答完写它；任务从 source_ref 读同一份。 */
  conversation?: ConversationContextStore;
  invoke: InternalInvoke;
  /** 幂等状态文件（message_id → 已处理结果）。 */
  statePath: string;
  now?: () => Date;
  log?: (line: string) => void;
}

const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STATE_MAX_ENTRIES = 5000;

interface StoredEntry {
  at: number;
  status: number;
  body: UnifiedMessageBody;
}

function readState(path: string, log?: (line: string) => void): Record<string, StoredEntry> {
  try {
    const raw = readFileSync(path, "utf8");
    if (raw.trim() === "") return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const entries = (parsed as { entries?: unknown }).entries;
    if (entries === null || typeof entries !== "object" || Array.isArray(entries)) return {};
    const out: Record<string, StoredEntry> = {};
    for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      const v = value as Record<string, unknown>;
      if (
        typeof v.at === "number" &&
        Number.isFinite(v.at) &&
        typeof v.status === "number" &&
        v.body !== null &&
        typeof v.body === "object" &&
        !Array.isArray(v.body) &&
        typeof (v.body as Record<string, unknown>).text === "string"
      ) {
        out[key] = { at: v.at, status: v.status, body: v.body as UnifiedMessageBody };
      }
    }
    return out;
  } catch (err) {
    if ((err as { code?: string })?.code !== "ENOENT") {
      log?.(`统一消息入口：幂等状态读不了，当空处理（${String(err).slice(0, 120)}）`);
    }
    return {};
  }
}

function writeState(path: string, entries: Record<string, StoredEntry>, log?: (line: string) => void): void {
  try {
    const nowMs = Date.now();
    const keys = Object.keys(entries);
    for (const key of keys) {
      const e = entries[key];
      if (e === undefined || nowMs - e.at >= STATE_TTL_MS) delete entries[key];
    }
    const kept = Object.keys(entries)
      .sort((a, b) => (entries[a]?.at ?? 0) - (entries[b]?.at ?? 0))
      .slice(-STATE_MAX_ENTRIES);
    const pruned: Record<string, StoredEntry> = {};
    for (const key of kept) {
      const e = entries[key];
      if (e !== undefined) pruned[key] = e;
    }
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, entries: pruned }), "utf8");
    try {
      renameSync(tmp, path);
    } catch {
      writeFileSync(path, JSON.stringify({ version: 1, entries: pruned }), "utf8");
      try {
        unlinkSync(tmp);
      } catch {
        // 清不掉临时文件不影响结果
      }
    }
  } catch (err) {
    log?.(`统一消息入口：幂等状态写不了（${String(err).slice(0, 120)}）`);
  }
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t === "" ? undefined : t;
}

function bodyRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

/**
 * 创建统一消息入口处理器。返回 handle(body) → { status, body }。
 * 幂等：同一 message_id 第二次调用直接返回第一次的响应，不重复调直答/写账本。
 */
export function createUnifiedMessageEntry(deps: UnifiedMessageDeps): {
  handle: (rawBody: unknown) => Promise<{ status: number; body: UnifiedMessageBody }>;
} {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const inFlight = new Map<string, Promise<{ status: number; body: UnifiedMessageBody }>>();

  const answer = (text: string): { status: number; body: UnifiedMessageBody } => ({
    status: 200,
    body: { ok: true, kind: "answer", text: cleanOutgoingText(text) },
  });
  const command = (text: string): { status: number; body: UnifiedMessageBody } => ({
    status: 200,
    body: { ok: true, kind: "command", text: cleanOutgoingText(text) },
  });

  async function handleFeishuCommand(kind: FeishuCommand["kind"], cmd: FeishuCommand, channel: string): Promise<string> {
    switch (cmd.kind) {
      case "triggers": {
        const r = await deps.invoke({ method: "GET", path: "/triggers" });
        if (r.status !== 200 || r.body.ok !== true) {
          log(`读触发器失败 status=${r.status} error=${String(r.body.error ?? "")}`);
          return "触发器读不了，稍后再试。";
        }
        return formatTriggerList(r.body);
      }
      case "trigger_pause":
      case "trigger_resume": {
        const wantEnabled = cmd.kind === "trigger_resume";
        const target = String(cmd.target ?? "").trim();
        if (target === "") {
          return `要${wantEnabled ? "恢复" : "暂停"}哪个触发器？先说「触发器」看列表，再说「${wantEnabled ? "恢复" : "暂停"}触发器 序号或名字」。`;
        }
        const r = await deps.invoke({
          method: "POST",
          path: `/triggers/${encodeURIComponent(target)}/state`,
          body: { enabled: wantEnabled },
        });
        if (r.status === 200 && r.body.ok === true) {
          const trig = bodyRecord(r.body.trigger);
          const name = String(trig.name ?? target);
          if (r.body.changed === false) return `${name} 本来就是${wantEnabled ? "开着" : "暂停"}的。`;
          return `${name} 已${wantEnabled ? "恢复" : "暂停"}。`;
        }
        const list = Array.isArray(r.body.triggers) ? (r.body.triggers as Array<Record<string, unknown>>) : [];
        if (r.status === 404) {
          const names = list
            .slice(0, 10)
            .map((t) => `${String(t.index)}. ${String(t.name)}`)
            .join("、");
          return `没找到触发器「${target}」${names === "" ? "" : `。现有：${names}`}`;
        }
        if (r.status === 409) {
          const names = list.map((t) => `${String(t.index)}. ${String(t.name)}`).join("、");
          return `「${target}」对上了多个触发器：${names}。请说序号或全名。`;
        }
        log(`改触发器失败 status=${r.status} error=${String(r.body.error ?? "")}`);
        return "没改成，稍后再试。";
      }
      case "permissions": {
        const r = await deps.invoke({ method: "GET", path: "/permissions" });
        if (r.status !== 200 || r.body.ok !== true) {
          log(`读权限失败 status=${r.status} error=${String(r.body.error ?? "")}`);
          return "权限读不了，稍后再试。";
        }
        return formatPermissions(r.body);
      }
      case "auto_approve_help":
        return "要开到几档？回「自动同意调到 4」（1~4，数字越大自动办的越多；0 是每件事都问你）。";
      case "auto_approve_set": {
        const tier = Number(cmd.tier);
        const r = await deps.invoke({ method: "POST", path: "/settings", body: { auto_approve_max_tier: tier } });
        if (r.status === 200 && r.body.ok === true) {
          return tier === 0
            ? "好，自动同意已关：以后每件事都要你点头。"
            : `好，自动同意开到 ${tier} 档：${tier} 档及以下直接办，5 档身份/钱和 6 档危险还是会问你。`;
        }
        log(`改自动同意失败 status=${r.status} error=${String(r.body.error ?? "")}`);
        return "没改成，稍后再试。";
      }
      case "trigger_update": {
        const target = String(cmd.target ?? "").trim();
        if (target === "") return "要改哪个触发器？先说「触发器」看列表，再说「把触发器 名字 改成每 60 分钟」。";
        const r = await deps.invoke({
          method: "POST",
          path: "/triggers",
          body: { key: target, every_minutes: Number(cmd.everyMinutes) },
        });
        if (r.status === 200 && r.body.ok === true) {
          const trig = bodyRecord(r.body.trigger);
          return `好，${String(trig.name ?? target)} 改成每 ${everyMinutesText(trig.every_minutes).replace(/^每 /, "")} 了。`;
        }
        if ((r.status === 404 || r.status === 409) && typeof r.body.message === "string") {
          return r.body.message.slice(0, 160);
        }
        log(`改触发器失败 status=${r.status} error=${String(r.body.error ?? "")}`);
        return "没改成，稍后再试。";
      }
      case "trigger_create": {
        const r = await deps.invoke({
          method: "POST",
          path: "/triggers",
          body: {
            name: String(cmd.name ?? "").trim(),
            every_minutes: Number(cmd.everyMinutes),
            task_template: String(cmd.taskTemplate ?? "").trim(),
            enabled: true,
          },
        });
        if ((r.status === 200 || r.status === 201) && r.body.ok === true) {
          const trig = bodyRecord(r.body.trigger);
          return `好，建了触发器「${String(trig.name ?? cmd.name)}」，每 ${everyMinutesText(trig.every_minutes).replace(/^每 /, "")} 跑一次。`;
        }
        if (r.status === 400 && typeof r.body.message === "string") return r.body.message.slice(0, 140);
        log(`建触发器失败 status=${r.status} error=${String(r.body.error ?? "")}`);
        return "没建成，稍后再试。";
      }
      case "trigger_delete": {
        const target = String(cmd.target ?? "").trim();
        if (target === "") return "要删哪个触发器？先说「触发器」看列表，再说「删掉触发器 名字」。";
        const r = await deps.invoke({ method: "DELETE", path: `/triggers/${encodeURIComponent(target)}` });
        if (r.status === 200 && r.body.ok === true) {
          const deleted = bodyRecord(r.body.deleted);
          return `删了触发器「${String(deleted.name ?? target)}」。`;
        }
        if ((r.status === 404 || r.status === 409) && typeof r.body.message === "string") {
          return r.body.message.slice(0, 160);
        }
        log(`删触发器失败 status=${r.status} error=${String(r.body.error ?? "")}`);
        return "没删成，稍后再试。";
      }
      case "cost": {
        const days = Math.max(1, Math.min(90, Number(cmd.days) || 7));
        const r = await deps.invoke({ method: "GET", path: `/cost/summary?days=${days}` });
        if (r.status !== 200 || r.body.ok !== true) {
          log(`查成本失败 status=${r.status} error=${String(r.body.error ?? "")}`);
          return "成本暂时查不了，稍后再试。";
        }
        return formatCostSummary(r.body);
      }
      case "help":
        return SETTINGS_HELP_TEXT;
      case "data_classes": {
        const r = await deps.invoke({ method: "GET", path: "/data-classes" });
        if (r.status !== 200 || r.body.ok !== true) {
          log(`读数据开关失败 status=${r.status} error=${String(r.body.error ?? "")}`);
          return "数据开关读不了，稍后再试。";
        }
        return formatDataClasses(r.body);
      }
      case "data_class_set": {
        const cls = String(cmd.cls ?? "");
        const mode = String(cmd.mode ?? "");
        if (!cls || !mode) return "没听明白要改哪个数据开关。";
        const r = await deps.invoke({ method: "POST", path: "/data-classes", body: { data_classes: { [cls]: mode } } });
        if (r.status === 200 && r.body.ok === true) {
          return `好，${DATA_CLASS_LABEL[cls] ?? cls}改成「${DATA_CLASS_MODE[mode] ?? mode}」了。`;
        }
        log(`改数据开关失败 status=${r.status} error=${String(r.body.error ?? "")}`);
        return "没改成，稍后再试。";
      }
      case "sentinel_set": {
        const service = String(cmd.service ?? "");
        const category = String(cmd.category ?? "");
        if (service === "" || !["read", "write", "exec"].includes(category)) return "没听明白要改哪个权限。";
        const r = await deps.invoke({
          method: "POST",
          path: "/permissions/sentinel",
          body: { service, [category]: cmd.allowed === true },
        });
        if (r.status === 200 && r.body.ok === true) {
          return `好，已${cmd.allowed === true ? "允许" : "禁止"}「${serviceLabel(service)}」${CATEGORY_LABEL[category]}操作。`;
        }
        if (r.status === 400 && typeof r.body.message === "string") return r.body.message.slice(0, 140);
        log(`改工具权限失败 status=${r.status} error=${String(r.body.error ?? "")}`);
        return "没改成，稍后再试。";
      }
      case "cancel": {
        let found: ReturnType<typeof findTaskByShort>;
        try {
          found = findTaskByShort(deps.db(), cmd.shortId);
        } catch {
          return "账本读不了，稍后再试";
        }
        if (!found.ok) return found.message;
        const tag = `#${shortTaskId(found.taskId)}${found.isChild ? "（子任务）" : ""}`;
        const r = await deps.invoke({
          method: "POST",
          path: `/tasks/${encodeURIComponent(found.taskId)}/cancel`,
          body: { reason: "feishu_cancelled" },
        });
        if (r.status === 200) {
          const children = Number(r.body.child_count) || 0;
          return `已叫停 ${tag}（${briefIntent(found.row.intent)}）。当前这一步跑完就停；子任务 ${children} 个已一并停。`;
        }
        if (r.status === 409) {
          let st = r.body.state;
          if (st === undefined) {
            try {
              const row = deps.db().prepare("SELECT state FROM tasks WHERE id = ?").get(found.taskId) as
                | { state?: string }
                | undefined;
              st = row?.state;
            } catch {
              // 读不到就按未知
            }
          }
          return `${tag} 已经是 ${stateLabel(st)}，不用取消`;
        }
        if (r.status === 404) return "没这个任务号";
        return "没取消成：网关没响应，稍后再试";
      }
      case "cancel_ambiguous": {
        try {
          const rows = deps
            .db()
            .prepare(
              "SELECT id, state, intent, parent_id FROM tasks WHERE parent_id IS NULL AND state IN ('queued','running','awaiting_approval','paused') ORDER BY updated_at DESC LIMIT 10",
            )
            .all() as unknown as ShortTaskRow[];
          return listCancelCandidates(rows);
        } catch {
          return "账本读不了，稍后再试";
        }
      }
      case "task_status": {
        let found: ReturnType<typeof findTaskByShort>;
        try {
          found = findTaskByShort(deps.db(), cmd.shortId);
        } catch {
          return "账本读不了，稍后再试";
        }
        if (!found.ok) return found.message;
        try {
          const view = readTaskView(deps.db(), found.taskId);
          const tag = `#${shortTaskId(found.taskId)}${found.isChild ? "（子任务）" : ""}`;
          const card = renderProgressCard(view);
          return cleanOutgoingText(`${tag} ${view.stateLabel}\n${card}`);
        } catch (err) {
          if ((err as { code?: string })?.code === "task_not_found") return `没找到 #${cmd.shortId}`;
          return "账本读不了，稍后再试";
        }
      }
      case "approvals": {
        try {
          const approvals = listOpenApprovals(deps.db());
          if (approvals.length === 0) return "现在没有要批的";
          const lines = approvals
            .slice(0, 10)
            .map((a) => `· ${String(a.title ?? "待批")}（${String(a.status)}）`)
            .join("\n");
          return `现在有 ${approvals.length} 张要批的：\n${lines}`;
        } catch {
          return "账本读不了，稍后再试";
        }
      }
      default:
        return "这个设置命令我还没学会。";
    }
    // kind 用于可读性；实际按 cmd.kind 分派。
    void kind;
    void channel;
  }

  async function handleProfileCommand(cmd: ProfileCommand, channel: string): Promise<string> {
    if (cmd.kind === "memory_list" || cmd.kind === "memory_forget") {
      const r = await deps.invoke({ method: "GET", path: "/memory?kinds=profile,user&limit=100" });
      if (r.status !== 200 || r.body.ok !== true) {
        log(`读记忆失败 status=${r.status} error=${String(r.body.error ?? "")}`);
        return "记忆读不了，稍后再试。";
      }
      const list = (Array.isArray(r.body.memories) ? (r.body.memories as Array<Record<string, unknown>>) : []).filter(
        (e) => e && typeof e === "object" && (e.status ?? "active") === "active" && typeof e.id === "string",
      );
      const lineOf = (e: Record<string, unknown>, i: number): string =>
        `${i + 1}. ${String(e.content ?? "").replace(/\s+/g, " ").slice(0, 80)}`;
      if (cmd.kind === "memory_list") {
        if (list.length === 0) return "我还没记下关于你的长期信息。想让我记就说「记住…」或「以后叫我…」。";
        const shown = list.slice(0, 15).map(lineOf).join("\n");
        const more = list.length > 15 ? `\n…还有 ${list.length - 15} 条` : "";
        return `我记着这些关于你的：\n${shown}${more}\n不想留哪条就说「忘掉 内容里的一段」。`;
      }
      let matches: Array<Record<string, unknown>> = [];
      if (typeof cmd.index === "number" && Number.isInteger(cmd.index) && cmd.index >= 1) {
        matches = list[cmd.index - 1] === undefined ? [] : [list[cmd.index - 1]!];
      } else {
        const query = String(cmd.query ?? "").trim().toLowerCase();
        if (query === "") return "要忘掉哪条？先回「你记得我什么」看看，再说「忘掉 内容里的一段」。";
        matches = list.filter((e) => String(e.content ?? "").toLowerCase().includes(query));
      }
      if (matches.length === 0) {
        return cmd.query ? `没找到和「${String(cmd.query).slice(0, 30)}」有关的记忆。` : "没找到这条记忆。";
      }
      if (matches.length > 1) {
        const shown = matches.slice(0, 8).map(lineOf).join("\n");
        return `找到 ${matches.length} 条相关的，说得再具体点：\n${shown}`;
      }
      const target = matches[0]!;
      const del = await deps.invoke({ method: "DELETE", path: `/memory/${encodeURIComponent(String(target.id))}` });
      if (del.status === 200 && del.body.ok === true) {
        log(`忘掉一条记忆 id=${String(target.id)}`);
        return `好，忘掉了这条：${String(target.content ?? "").replace(/\s+/g, " ").slice(0, 60)}`;
      }
      log(`删记忆失败 status=${del.status} error=${String(del.body.error ?? "")}`);
      return "没删掉，稍后再试。";
    }
    if (cmd.kind === "memory") {
      const r = await deps.invoke({
        method: "POST",
        path: "/memory",
        body: { kind: "profile", content: cmd.content, source: channel === "" ? "feishu" : channel },
      });
      if (r.status === 200 && r.body.ok === true) return cmd.notice;
      log(`记住用户信息失败 status=${r.status} error=${String(r.body.error ?? "")}`);
      return "没记上，稍后再跟我说一遍。";
    }
    const r = await deps.invoke({ method: "POST", path: "/profile", body: cmd.patch });
    if (r.status === 200 && r.body.ok === true) return cmd.notice;
    log(`改个性化失败 status=${r.status} error=${String(r.body.error ?? "")}`);
    return "没改成，稍后再试一次。";
  }

  function statusText(db: LedgerDb): string {
    const root = (t: TaskRow): boolean => t.parent_id === null || t.parent_id === undefined || t.parent_id === "";
    const running = listTasks(db, { state: ["running", "queued"], limit: 10 }).filter(root);
    const waiting = listTasks(db, { state: ["awaiting_approval", "paused"], limit: 10 }).filter(root);
    const short = (t: TaskRow): string => `· ${String(t.intent).replace(/\s+/g, " ").slice(0, 40)}（${shortTaskId(t.id)}）`;
    const parts: string[] = [];
    if (running.length > 0) parts.push(`正在办 ${running.length} 件：\n${running.map(short).join("\n")}`);
    if (waiting.length > 0) parts.push(`等你点头 ${waiting.length} 件：\n${waiting.map(short).join("\n")}`);
    if (parts.length === 0) parts.push("现在手上没有正在办的事，也没有等你点头的。");
    return parts.join("\n——\n");
  }

  async function createTaskFromText(
    text: string,
    meta: { channel: string; userId?: string; sessionId?: string },
  ): Promise<{ status: number; body: UnifiedMessageBody }> {
    const intent = text.replace(/\s+/g, " ").trim().slice(0, 500);
    // source_ref 带用户/会话键：任务侧据此读同一份共享近期对话（src/conversation）。
    const sourceRef: Record<string, unknown> = { via: "dot-bridge", channel: meta.channel };
    if (meta.userId !== undefined) sourceRef.user_id = meta.userId;
    if (meta.sessionId !== undefined) sourceRef.session_id = meta.sessionId;
    const created = await deps.invoke({ method: "POST", path: "/tasks", body: { intent, source_ref: sourceRef } });
    if (created.status === 201 && created.body.ok === true) {
      const taskId = typeof created.body.task_id === "string" ? created.body.task_id : undefined;
      return {
        status: 200,
        body: {
          ok: true,
          kind: "task",
          text: cleanOutgoingText(receiptText(intent)),
          ...(taskId === undefined ? {} : { task_id: taskId }),
        },
      };
    }
    const reason = typeof created.body.message === "string" ? created.body.message : `HTTP ${created.status}`;
    log(`建任务失败 status=${created.status} error=${String(created.body.error ?? "")}`);
    return {
      status: 200,
      body: {
        ok: true,
        kind: "answer",
        text: cleanOutgoingText(`没建成：${reason.slice(0, 140)}`),
      },
    };
  }

  async function processMessage(input: {
    text: string;
    channel: string;
    messageId: string;
    userId?: string;
    sessionId?: string;
  }): Promise<{ status: number; body: UnifiedMessageBody }> {
    const { text, channel, messageId } = input;
    // 共享近期对话：按用户聚合（有 user_id 用 user_id，否则 session_id，再否则 channel）。
    // 旧飞书历史按 chatId 迁入，若 user_id 下还没有历史则回落到 session_id 读同一段（并续写在它上面）。
    const keys: string[] = [];
    for (const candidate of [input.userId, input.sessionId]) {
      if (candidate !== undefined && candidate !== "" && !keys.includes(candidate)) keys.push(candidate);
    }
    const primaryKey = keys[0] ?? channel;
    let readKey = primaryKey;
    let recentConversation = "";
    if (deps.conversation !== undefined) {
      for (const key of keys.length > 0 ? keys : [primaryKey]) {
        try {
          const ctx = deps.conversation.context(key);
          if (ctx !== "") {
            readKey = key;
            recentConversation = ctx;
            break;
          }
        } catch (err) {
          log(`读共享近期对话失败（不影响直答）：${String(err).slice(0, 120)}`);
        }
      }
    }

    // 1) 设置/任务类命令（不建任务）
    const feishuCmd = parseFeishuCommand(text);
    if (feishuCmd !== null) {
      const out = await handleFeishuCommand(feishuCmd.kind, feishuCmd, channel);
      return command(out);
    }
    const profileCmd = parseProfileCommand(text);
    if (profileCmd !== null) {
      const out = await handleProfileCommand(profileCmd, channel);
      return command(out);
    }

    // 2) 状态类秒回（读账本，不调模型、不建任务）
    if (STATUS_RE.test(text) && !PERSONAL_TODO_RE.test(text) && !isDataSourceStatusQuestion(text)) {
      try {
        return answer(statusText(deps.db()));
      } catch (err) {
        log(`查状态失败：${String(err).slice(0, 120)}`);
        return answer(`查状态失败了：${String(err instanceof Error ? err.message : String(err)).slice(0, 100)}`);
      }
    }

    // 3) 纠正语 / 纯告知短路（旧入口的防误建任务护栏）
    if (CORRECTION_RE.test(text) && !ACTION_RE.test(text) && !QUERY_RE.test(text)) {
      return answer(CORRECTION_NOTICE_TEXT);
    }
    if (!ACTION_RE.test(text) && !QUERY_RE.test(text) && looksLikeStatement(text)) {
      return answer(STATEMENT_NOTICE_TEXT);
    }

    // 4) 直答（可调只读手）；失败只给一条失败说明，不建任务
    if (deps.reply === undefined) {
      return answer(replyErrorMessage("reply_not_wired"));
    }
    const current = now();
    const pad = (n: number): string => String(n).padStart(2, "0");
    const nowLine = `现在是 ${current.getFullYear()}-${pad(current.getMonth() + 1)}-${pad(current.getDate())} ${pad(current.getHours())}:${pad(current.getMinutes())}（本地时间）。`;
    const via = /^[a-z0-9_-]{1,32}$/.test(channel) ? channel : "messages";
    let outcome: ReplyOutcome;
    try {
      outcome = await deps.reply({
        intent: text.slice(0, REPLY_MAX_INTENT_CHARS),
        maxChars: REPLY_MAX_MAX_CHARS,
        via,
        messageId,
        context: [nowLine, recentConversation].filter((s) => s !== "").join("\n\n"),
      });
    } catch (err) {
      log(`直答异常：${String(err).slice(0, 160)}`);
      return answer(buildFallbackNoticeText({}));
    }
    if (!outcome.ok) {
      log(`直答未成功 error=${outcome.error} status=${outcome.status}`);
      return answer(buildFallbackNoticeText(outcome));
    }
    const replyText = outcome.reply.trim();
    // 5) 直答模型识别出要动手办的事（【要办】）才建任务
    if (replyText.startsWith(REPLY_TASK_HANDOFF_PREFIX)) {
      return createTaskFromText(text, {
        channel,
        ...(input.userId === undefined ? {} : { userId: input.userId }),
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      });
    }
    const answerText = stripMarkdownForFeishu(replyText);
    // 成功的直答记一轮共享近期对话（直答与任务都能再读到）；写失败不影响回复。
    if (deps.conversation !== undefined) {
      try {
        deps.conversation.append(readKey, text, answerText);
      } catch (err) {
        log(`写共享近期对话失败（不影响回复）：${String(err).slice(0, 120)}`);
      }
    }
    return answer(answerText);
  }

  async function handle(rawBody: unknown): Promise<{ status: number; body: UnifiedMessageBody }> {
    const body = bodyRecord(rawBody);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const messageId = typeof body.message_id === "string" ? body.message_id.trim() : "";
    if (text === "") {
      return {
        status: 400,
        body: { ok: false, error: "bad_text", message: "text 必填，且要是非空字符串", text: "" },
      };
    }
    if (messageId === "" || messageId.length > 512) {
      return {
        status: 400,
        body: { ok: false, error: "bad_message_id", message: "message_id 必填，且要是非空字符串（≤512 字）", text: "" },
      };
    }
    const channel = optionalString(body.channel) ?? "feishu";
    const userId = optionalString(body.user_id);
    const sessionId = optionalString(body.session_id);

    const cached = readState(deps.statePath, log)[messageId];
    if (cached !== undefined && Date.now() - cached.at < STATE_TTL_MS) {
      return { status: cached.status, body: cached.body };
    }
    const running = inFlight.get(messageId);
    if (running !== undefined) return running;

    const task = (async (): Promise<{ status: number; body: UnifiedMessageBody }> => {
      const out = await processMessage({
        text,
        channel,
        messageId,
        ...(userId === undefined ? {} : { userId }),
        ...(sessionId === undefined ? {} : { sessionId }),
      });
      try {
        const entries = readState(deps.statePath, log);
        entries[messageId] = { at: Date.now(), status: out.status, body: out.body };
        writeState(deps.statePath, entries, log);
      } catch (err) {
        log(`幂等状态保存失败：${String(err).slice(0, 120)}`);
      }
      return out;
    })();
    inFlight.set(messageId, task);
    try {
      return await task;
    } finally {
      inFlight.delete(messageId);
    }
  }

  return { handle };
}
