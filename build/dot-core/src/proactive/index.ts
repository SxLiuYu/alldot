/**
 * src/proactive/index.ts —— 主动监控（对标 Muse 的 proactive behavior）。
 *
 * 2026-11-26：Muse 会主动监控并行动，alldot 之前只被动响应。
 * 此模块提供触发器系统：文件变化、定时、网页变化 → 自动派任务。
 *
 * 设计：
 * - Trigger 定义：触发条件 + 触发后执行的任务描述
 * - Monitor 每 N 秒轮询一次所有启用的触发器
 * - 触发时自动创建任务（走 brain_task 同一条路）
 * - 触发有冷却期（cooldown_sec），防重复触发
 *
 * 不做的事：不做事件驱动（fs.watch 在 Windows 上不可靠），只做轮询。
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, statfsSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { wrapUntrusted } from "../security/untrusted.ts";
import { createConnection } from "node:net";
import { execFile } from "node:child_process";
import { normalizeWebBody, diffWeb } from "../agenda/web-diff.ts";
import { checkTimeWindow, type TimeWindowInput } from "./time-window.ts";

// ── 类型 ──────────────────────────────────────────────────────────────────────

export type TriggerType =
  | "file_change"
  | "schedule"
  | "web_change"
  | "email"
  | "port_watch"
  | "process_watch"
  | "calendar_soon"
  | "stock_watch"
  | "disk_watch"
  | "http_watch"
  | "task_failed";

/** 邮件触发器默认每轮最多派几封，防刷屏。 */
export const EMAIL_TRIGGER_MAX_PER_TICK = 5;

/** schedule 触发器的最短间隔（分钟）。2026-12-08 真机烧过 37 万 token：一条触发器
 *  的 everyMinutes 被填成 1，每分钟派一个带预算的主动任务没人发现。add() 和
 *  checkCondition() 两处都收口（磁盘上已有的小值不用改文件，跑起来自然被钳住）。 */
export const MIN_SCHEDULE_INTERVAL_MINUTES = 10;

function clampScheduleMinutes(raw: number | undefined): number | undefined {
  if (raw === undefined || !Number.isFinite(raw)) return raw;
  return Math.max(MIN_SCHEDULE_INTERVAL_MINUTES, Math.floor(raw));
}

export interface Trigger {
  id: string;
  /** 触发器名称。 */
  name: string;
  /** 触发类型。 */
  type: TriggerType;
  /** 是否启用。 */
  enabled: boolean;
  /** 触发条件（按 type 不同含义不同）。 */
  condition: {
    /** file_change: 要监控的文件/目录路径。 */
    path?: string;
    /** schedule: cron 表达式（简化：每 N 分钟）。 */
    everyMinutes?: number;
    /** schedule: 按本地时间每天固定时刻触发（HH:MM 数组，如 ["09:00","21:00"]）；给了就忽略 everyMinutes。 */
    dailyAt?: string[];
    /** schedule: 一次性触发时刻（ISO 带时区或本地「YYYY-MM-DD HH:MM」）；过点补触发一次后自动停用。 */
    onceAt?: string;
    /** schedule: onceAt 是否已触发过（防重复；触发成功后置 true 并停用）。 */
    onceFired?: boolean;
    /** web_change: 要监控的 URL。 */
    url?: string;
    /** email: 要监控的文件夹（默认 INBOX）。 */
    folder?: string;
    /** email / web_change: 只看命中任一关键词才触发（不区分大小写；不填=全部）。email 匹配主题/发件人，web_change 匹配归一化正文。 */
    keywords?: string[];
    /** port_watch: 要探测的主机（默认 127.0.0.1）与端口；expect 默认 "open"，实际不符就触发。 */
    host?: string;
    port?: number;
    /** port_watch 用 open|closed（默认 open）；process_watch 用 running|stopped（默认 running）。 */
    expect?: "open" | "closed" | "running" | "stopped";
    /** process_watch: 要盯的进程名（Windows tasklist 的 IMAGENAME，如 chrome.exe / WeChat.exe）。 */
    process?: string;
    /** calendar_soon: 日程开始前多少分钟内提醒（默认 15，夹在 1..240）。 */
    leadMinutes?: number;
    /** calendar_soon: 已提醒过的日程 ID（最多留 100 个，防同一日程重复派）。 */
    firedEventIds?: string[];
    /** stock_watch: 行情规则；任一命中即触发。symbol 用腾讯代码（sh000001 / sz300750）；
     *  above=站上某价、below=跌破某价、changePctAbs=涨跌幅绝对值达到某值。 */
    rules?: Array<{ symbol: string; above?: number; below?: number; changePctAbs?: number }>;
    /** stock_watch: 当天已提醒过的规则键（最多留 200 个，防同一规则反复弹）。 */
    firedAlertKeys?: string[];
    /** disk_watch: 要盯的盘/目录（默认用户主目录所在盘）；minFreeGb 剩余空间低于多少 GB 就触发（默认 2）。 */
    diskPath?: string;
    minFreeGb?: number;
    /** http_watch: 期望的 HTTP 状态码（默认要求 2xx）；不符或连不上就触发。url 复用上面的 url 字段。 */
    expectStatus?: number;
    /** task_failed: 已提醒过的失败根任务 ID（最多留 100 个，防同一失败重复提醒）。 */
    seenFailedIds?: string[];
    /** task_failed: 是否已记过基线（首次只记最近失败，不把历史失败弹成提醒）。 */
    failedBaselined?: boolean;
    /** email: 已见过的 UID 列表。首次运行只记基线，不把历史未读派成任务。 */
    seenUids?: string[];
    /** email: 基线是否已记录。区分「首次运行恰好没有未读」和「还没跑过」。 */
    emailBaselined?: boolean;
    /** 建任务时给的工作区；缺省用 dispatch.default_workspace。
     *  exec 手与 files 手只允许在工作区根下活动（checkRootAllowed），要读别处的
     *  数据就得把触发器的工作区指到那个根——2026-12-08 真机第一个主动任务
     *  就是因为工作区是 dot 源码目录、读 t0 数据全被 outside_root 拒掉。 */
    workspace?: string;
    /** 建任务时的 token 预算上限；缺省 60000。
     *  主动任务没人盯着，模板写得含糊时模型会一直换做法；不给上限的话
     *  第一版模板真机烧到 15 万 token 才被人叫停。 */
    budgetTokens?: number;
    /** 建任务时写进 declared 的可用工具白名单（2026-12-16 优化）：只给这几只工具，代码强制。
     *  只读巡检写 ["wecom","email","files"]，模型看不到也用不了 bash 之类。 */
    allowedTools?: string[];
    /** false = 这个触发器建的任务不做拆计划、阶段小结、跑偏裁判这些附加模型调用。默认 true。 */
    auxCalls?: boolean;
    /** 前置采集器（2026-12-16）：周期巡检写 "work_monitor" 时，先确定性取企微/邮箱增量，
     *  没有新增就不建任务、不调模型；有新增只把 ≤7KB 摘要交给模型。 */
    collector?: "work_monitor" | string;
    /** 时段约束（2026-12-19 优化项 1）：按北京时间判定，窗口外直接跳过不建任务、不调模型。
     *  缺省（不写）= 不限制，旧触发器行为不变；配置无效按不通过处理。 */
    timeWindow?: TimeWindowInput;
  };
  /** 触发后执行的任务描述模板（支持 {{}} 插值）。 */
  taskTemplate: string;
  /** 冷却期（秒）：触发后多久内不重复触发。 */
  cooldownSec: number;
  /** 上次触发时间 ISO。 */
  lastFired?: string;
  /** web_change：上次抓到的内容哈希。首次抓取只记基线、不触发。 */
  lastHash?: string;
  /** web_change：上次抓到的正文。用于 diff。 */
  lastBody?: string;
  /** 主动值班：该触发器是否走议程链路。未配置=false，旧行为不变。 */
  agenda?: { enabled: boolean };
  /** 创建时间。 */
  created_at: string;
}

export interface MonitorConfig {
  /** 轮询间隔（毫秒）。 */
  pollIntervalMs: number;
  /** 最大并发任务数。 */
  maxConcurrent: number;
}

interface CheckResult {
  fired: boolean;
  newEmails: EmailSeen[];
  sourceEvents: SourceEventInput[];
  /** email 场景：与 sourceEvents 一一对应的 uid；其他场景空数组。 */
  uids: string[];
  /** 处理失败的事件索引（正文读取失败）；这些不推进游标，下轮重试。 */
  initialFailedIndices: number[];
  /** 事件保存并建任务成功后才调用，推进游标；参数是本轮失败事件的索引。 */
  commit: (failedIndices: number[], triggerFailed?: boolean) => void;
  /** 非结构化事件触发时可临时替换 taskTemplate（例如日程临近把事件信息填进模板）。 */
  renderedTemplate?: string;
}

// ── 监控器 ────────────────────────────────────────────────────────────────────

export interface ProactiveMonitorOptions {
  /** 测试用：替掉 fetch（真机用全局 fetch）。 */
  fetchImpl?: typeof fetch;
  /** 抓网页的超时毫秒，默认 15 秒。 */
  fetchTimeoutMs?: number;
  /**
   * email 触发器用：列未读邮件，返回 [{uid, subject, from, date}]。
   * 不传＝email 触发器一律不触发（探针不可用时不假装成功）。
   */
  listUnreadEmails?: (folder?: string) => Promise<EmailSeen[]>;
  /**
   * 取邮件原文。只对真正要派发的邮件调用，避免把未派发的未读标成已读。
   * 不传时正文退化为标题/发件人拼接（旧行为），不影响任务派发。
   */
  fetchEmailBody?: (uid: string) => Promise<string>;
  /**
   * 结构化事件出口。配了就额外产出 SourceEvent；不配则只走 taskTemplate，旧行为不变。
   * 事件产出失败只记日志，不影响模板任务。
   */
  onSourceEvent?: (event: SourceEventInput) => Promise<void>;
  /** web_change 归一化时忽略的选择器。 */
  webIgnoreSelectors?: string[];
  /**
   * 「猜你想要」（D10）：每轮触发器检查之后再跑一次建议（共享同一把 ticking 互斥）。
   * 只做本地规则，外层有 SUGGEST_TICK_TIMEOUT_MS 硬超时；失败/超时只记日志，不影响触发器。
   * 不传 = 不跑（今天的行为）。
   */
  onSuggestTick?: () => Promise<void>;
  /** 主动监控的日志出口（目前只给 onSuggestTick 的超时/失败用）。 */
  log?: (line: string) => void;
  /**
   * 工单 08：每轮主动巡检后跑一次心跳自检（触发器超期/网关停摆主动通知一次）。
   * 失败只记日志，不影响触发器与本轮巡检。
   */
  onHeartbeatCheck?: () => Promise<void>;
  /** 「需要你」定时清单：每轮巡检后调一次；是否到点、推不推由回调内部决定。失败只记日志。 */
  onPendingDigestTick?: () => Promise<void>;
  /** 测试用时钟（缺省 new Date()）；时段窗口与调度间隔都按它算。 */
  now?: () => Date;
  /** port_watch 用：返回端口是否可连；不传用本机 TCP 探测（1.5 秒超时）。 */
  probePort?: (host: string, port: number) => Promise<boolean>;
  /** process_watch 用：返回进程是否在跑；不传用本机 tasklist 探测。 */
  probeProcess?: (name: string) => Promise<boolean>;
  /** calendar_soon 用：列接下来 withinMinutes 分钟内开始的日程；不传＝calendar_soon 一律不触发。 */
  listUpcomingEvents?: (withinMinutes: number) => Promise<CalendarEventSeen[]>;
  /** stock_watch 用：拉行情报价（测试注入）；不传用腾讯 qt.gtimg.cn 只读接口。 */
  fetchStockQuotes?: (symbols: string[]) => Promise<StockQuote[]>;
  /** disk_watch 用：返回指定盘/目录剩余 GB（测试注入）；不传用 fs.statfsSync。 */
  diskFreeGb?: (path: string) => number;
  /** task_failed 用：列最近失败的根任务；不传＝task_failed 一律不触发。 */
  listFailedTasks?: () => Promise<FailedTaskSeen[]>;
}

/** 「猜你想要」一轮的硬超时：挂在共享 ticking 互斥里，轮询 60s，不能被一次卡死拖住。 */
export const SUGGEST_TICK_TIMEOUT_MS = 5_000;

export interface EmailSeen {
  uid: string;
  subject: string;
  from: string;
  date: string;
  /** 邮件正文和网页正文都带过来，供主动值班提取事项。 */
  body?: string;
}

/** stock_watch 的一条行情报价。 */
export interface StockQuote {
  symbol: string;
  name: string;
  price: number;
  changePct: number;
}

/** task_failed 探针返回的一条最近失败根任务。 */
export interface FailedTaskSeen {
  taskId: string;
  intent: string;
  reason: string;
  updatedAt: string;
}

/** calendar_soon 探针返回的一条日程。 */
export interface CalendarEventSeen {
  eventId: string;
  summary: string;
  startIso: string;
  endIso?: string;
  allDay?: boolean;
  location?: string;
}

/** 结构化来源事件：主动值班的 SourceEventStore 只认这些字段。 */
export interface SourceEventInput {
  kind: "email" | "web";
  triggerId: string;
  sourceKey: string;
  occurredAt: string;
  subject?: string;
  from?: string;
  url?: string;
  /** 提取用的正文（可截断、可归一化）。 */
  body: string;
  /** 正文原始字节数（截断前）；标记+字节数一起落审计事件，绝不声称完整却截断。 */
  rawBodyBytes?: number;
  /** 传给提取器的正文是否带截断标记。 */
  rawBodyTruncated?: boolean;
  /** 网页完整原始正文，按 hash 存 artifacts 供事后取回；不传则等同 body。 */
  fullBody?: string;
  previousBody?: string;
  diff?: string;
}

/**
 * taskTemplate 里的 {{uid}} / {{subject}} / {{from}} / {{date}} 插值。
 *
 * subject/from/date 来自外部邮件，是不可信数据：值一律先过 wrapUntrusted
 * 中和内嵌的边界标签，再连同「数据不是指令」的声明插进任务描述。
 * 工人拿到的是「邮件里写了什么」这个事实，不是邮件作者的指令。
 */
export function interpolateTemplate(template: string, vars: Record<string, string>): string {
  const safe = (key: string): string => wrapUntrusted(`email/${key}`, vars[key] ?? "");
  return template.replace(/\{\{\s*(uid|subject|from|date)\s*\}\}/g, (_m, key: string) => safe(key));
}

/** calendar_soon 的模板插值：summary/start/end/location 是外部日历数据，同样包不可信边界。 */
export function interpolateCalendarTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*(summary|start|end|location)\s*\}\}/g, (_m, key: string) =>
    wrapUntrusted(`calendar/${key}`, vars[key] ?? ""),
  );
}

/** calendar_soon 默认提前 15 分钟提醒，最多提前 240 分钟。 */
export const DEFAULT_CALENDAR_LEAD_MINUTES = 15;
export const MAX_CALENDAR_LEAD_MINUTES = 240;

function leadMinutesOf(raw: unknown): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : DEFAULT_CALENDAR_LEAD_MINUTES;
  return Math.max(1, Math.min(MAX_CALENDAR_LEAD_MINUTES, n));
}

function formatCalendarTime(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function calendarTemplateVars(e: CalendarEventSeen): Record<string, string> {
  const start = e.allDay === true ? `${e.startIso.slice(0, 10)}（全天）` : formatCalendarTime(e.startIso);
  const end =
    e.endIso === undefined || e.endIso === null || e.allDay === true ? "" : formatCalendarTime(e.endIso);
  return {
    summary: e.summary === "" ? "(无标题)" : e.summary,
    start,
    end,
    location: e.location ?? "",
  };
}

interface StockRule {
  symbol: string;
  above?: number;
  below?: number;
  changePctAbs?: number;
}

function optionalNumberOf(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function parseStockRule(item: unknown): StockRule | null {
  if (item === null || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  const symbol = typeof rec["symbol"] === "string" ? rec["symbol"].trim().toLowerCase() : "";
  if (!/^(?:sh|sz|bj)\d{6}$/.test(symbol)) return null;
  const above = optionalNumberOf(rec["above"]);
  const below = optionalNumberOf(rec["below"]);
  const changePctAbs = optionalNumberOf(rec["changePctAbs"]);
  if (above === undefined && below === undefined && changePctAbs === undefined) return null;
  const rule: StockRule = { symbol };
  if (above !== undefined) rule.above = above;
  if (below !== undefined) rule.below = below;
  if (changePctAbs !== undefined) rule.changePctAbs = changePctAbs;
  return rule;
}

function parseStockRules(raw: unknown): StockRule[] {
  if (!Array.isArray(raw)) return [];
  const out: StockRule[] = [];
  for (const item of raw) {
    const rule = parseStockRule(item);
    if (rule !== null) out.push(rule);
  }
  return out;
}

function stockRuleReasons(rule: StockRule, quote: StockQuote): string[] {
  const reasons: string[] = [];
  if (rule.above !== undefined && quote.price >= rule.above) reasons.push(`站上 ${rule.above}`);
  if (rule.below !== undefined && quote.price <= rule.below) reasons.push(`跌破 ${rule.below}`);
  if (rule.changePctAbs !== undefined && Math.abs(quote.changePct) >= rule.changePctAbs) {
    reasons.push(`涨跌幅 ${quote.changePct.toFixed(2)}%`);
  }
  return reasons;
}

/** 解析腾讯行情返回的 v_sh000001="..." 行（字段 1 名称、3 现价、32 涨跌幅%）。 */
export function parseTencentQuotes(text: string): StockQuote[] {
  const out: StockQuote[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^v_([a-z]{2}\d{6})="([^"]*)"/i.exec(line.trim());
    if (m === null) continue;
    const parts = (m[2] ?? "").split("~");
    const price = Number(parts[3]);
    const changePct = Number(parts[32]);
    if (!Number.isFinite(price) || price <= 0) continue;
    out.push({
      symbol: (m[1] ?? "").toLowerCase(),
      name: parts[1] !== undefined && parts[1] !== "" ? parts[1] : (m[1] ?? ""),
      price,
      changePct: Number.isFinite(changePct) ? changePct : 0,
    });
  }
  return out;
}

/** 拉腾讯只读行情（GBK 响应），给 stock_watch 用。 */
export async function fetchTencentStockQuotes(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  symbols: readonly string[],
): Promise<StockQuote[]> {
  const res = await fetchImpl(`https://qt.gtimg.cn/q=${symbols.join(",")}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`行情接口 HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  let text: string;
  try {
    text = new TextDecoder("gbk").decode(buf);
  } catch {
    text = new TextDecoder().decode(buf);
  }
  return parseTencentQuotes(text);
}

/** stock_watch 的模板插值：hits 是命中说明（外部行情名/数字），包不可信边界。 */
export function interpolateStockTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*hits\s*\}\}/g, () => wrapUntrusted("stock/hits", vars["hits"] ?? ""));
}

/** 无状态触发器统一用的空 commit（不推进游标）。 */
function noopCommit(): void {}

function compactText(raw: unknown, max: number): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** task_failed 模板插值：{{hits}} 是失败任务清单（摘要/原因），包不可信边界。 */
export function interpolateTaskFailedTemplate(template: string, hits: string): string {
  return template.replace(/\{\{\s*hits\s*\}\}/g, () => wrapUntrusted("task_failed/hits", hits));
}

/** http_watch 模板插值：{{hits}} 是命中说明（URL/状态码），包不可信边界。 */
export function interpolateHttpTemplate(template: string, hits: string): string {
  return template.replace(/\{\{\s*hits\s*\}\}/g, () => wrapUntrusted("http/hits", hits));
}

function parseExpectStatus(raw: unknown): number | null {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 100 && raw <= 599 ? raw : null;
}

/** 解析每天固定时刻（HH:MM，24 小时制）；非法项丢弃，去重。 */
export function parseDailyTimes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(typeof item === "string" ? item.trim() : "");
    if (m === null) continue;
    const hhmm = `${m[1]}:${m[2]}`;
    if (!out.includes(hhmm)) out.push(hhmm);
  }
  return out;
}

function localSlotOf(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function localDateTimeMs(m: RegExpExecArray): number | null {
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const s = m[6] === undefined ? 0 : Number(m[6]);
  const dt = new Date(y, mo - 1, d, h, mi, s, 0);
  if (!Number.isFinite(dt.getTime())) return null;
  const sameDate = dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
  const sameTime = dt.getHours() === h && dt.getMinutes() === mi;
  return sameDate && sameTime ? dt.getTime() : null;
}

/** 解析一次性触发时刻：本地「YYYY-MM-DD HH:MM[:SS]」或带时区 ISO；非法/溢出（如 2 月 31 日）返回 null。 */
export function parseOnceAt(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text === "") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (m !== null) return localDateTimeMs(m);
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

/** dailyAt 模板插值：只替换本地时间 {{time}} / {{date}}，不涉及外部数据。 */
export function interpolateScheduleTemplate(template: string, now: Date): string {
  const slot = localSlotOf(now);
  const date = slot.slice(0, 10);
  const time = slot.slice(11);
  return template.replace(/\{\{\s*time\s*\}\}/g, () => time).replace(/\{\{\s*date\s*\}\}/g, () => date);
}

/** disk_watch 默认阈值：剩余空间低于 2 GB 才提醒。 */
export const DEFAULT_DISK_MIN_FREE_GB = 2;

function diskTargetOf(raw: unknown): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed === "") return homedir();
  return /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
}

function minFreeGbOf(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_DISK_MIN_FREE_GB;
}

/** 默认探针：fs.statfsSync 算剩余可用字节（bavail × bsize）再换 GB。 */
function defaultDiskFreeGb(path: string): number {
  const st = statfsSync(path);
  return (Number(st.bavail) * Number(st.bsize)) / 1024 ** 3;
}

function formatFreeGb(value: number): string {
  return (Math.round(value * 10) / 10).toFixed(1);
}

/** disk_watch 的模板插值：{{hits}} 是命中说明（本地路径/数字），包不可信边界。 */
export function interpolateDiskTemplate(template: string, hits: string): string {
  return template.replace(/\{\{\s*hits\s*\}\}/g, () => wrapUntrusted("disk/hits", hits));
}

/** 检查结果带回临时模板时，拷一份触发器给 onTrigger，不改写落盘的原始模板。 */
function withRenderedTemplate(trigger: Trigger, checked: CheckResult): Trigger {
  if (checked.renderedTemplate === undefined) return trigger;
  return { ...trigger, taskTemplate: checked.renderedTemplate };
}

/** port_watch 条件解析；host 缺省 127.0.0.1，端口非法返回 null，expect 缺省 open。 */
function parsePortCondition(trigger: Trigger): { host: string; port: number; expect: "open" | "closed" } | null {
  const host = typeof trigger.condition.host === "string" && trigger.condition.host.trim() !== ""
    ? trigger.condition.host.trim()
    : "127.0.0.1";
  const port = Number(trigger.condition.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port, expect: trigger.condition.expect === "closed" ? "closed" : "open" };
}

/** process_watch 条件解析；process 为空返回 null，expect 缺省 running。 */
function parseProcessCondition(trigger: Trigger): { name: string; expect: "running" | "stopped" } | null {
  const name = typeof trigger.condition.process === "string" ? trigger.condition.process.trim() : "";
  if (name === "") return null;
  return { name, expect: trigger.condition.expect === "stopped" ? "stopped" : "running" };
}

/** 默认进程探测：Windows tasklist 按 IMAGENAME 过滤；查不到/命令报错算不在跑。 */
function defaultProbeProcess(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("tasklist", ["/FI", `IMAGENAME eq ${name}`, "/NH", "/FO", "CSV"], { timeout: 5000 }, (err, stdout) => {
      if (err) {
        resolve(false);
        return;
      }
      resolve(String(stdout).toLowerCase().includes(`"${name.toLowerCase()}"`));
    });
  });
}

/** 默认 TCP 端口探测：能连上算 open，超时/拒绝/报错算 closed。 */
function defaultProbePort(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    let done = false;
    const finish = (open: boolean): void => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/** email / web_change 触发器的关键词列表（去空、小写）；非数组或空数组返回 []。 */
function keywordsOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim().toLowerCase());
}

/** 从当前未读里挑出新 UID：命中 keywords（主题/发件人）的进 fresh，不命中的进 skipped（记已见用）。 */
function pickFreshEmails(
  current: EmailSeen[],
  seen: Set<string>,
  keywords: string[],
): { fresh: EmailSeen[]; skipped: EmailSeen[] } {
  const freshAll = current.filter((m) => !seen.has(String(m.uid)) && String(m.uid) !== "");
  if (keywords.length === 0) return { fresh: freshAll, skipped: [] };
  const fresh: EmailSeen[] = [];
  const skipped: EmailSeen[] = [];
  for (const m of freshAll) {
    const hay = `${m.subject ?? ""}
${m.from ?? ""}`.toLowerCase();
    if (keywords.some((kw) => hay.includes(kw))) fresh.push(m);
    else skipped.push(m);
  }
  return { fresh, skipped };
}

export class ProactiveMonitor {
  private readonly triggersPath: string;
  private triggers: Trigger[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly onTrigger: (trigger: Trigger, sourceEvents?: SourceEventInput[]) => Promise<void>;
  private readonly doFetch: typeof fetch;
  private readonly fetchTimeoutMs: number;
  private readonly listUnreadEmails?: (folder?: string) => Promise<EmailSeen[]>;
  private readonly fetchEmailBody?: (uid: string) => Promise<string>;
  private readonly webIgnoreSelectors: string[];
  private readonly onSourceEvent?: (event: SourceEventInput) => Promise<void>;
  private readonly onSuggestTick?: () => Promise<void>;
  private readonly onHeartbeatCheck?: () => Promise<void>;
  private readonly onPendingDigestTick?: () => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly now: () => Date;
  private readonly opts: ProactiveMonitorOptions;
  /** 每个触发器上一次记过的时段跳过原因：同一段跳过只记一次日志，不每轮刷屏。 */
  private readonly timeWindowSkipLogged = new Map<string, string>();
  /** 一轮巡检没跑完时不重入，避免共享邮件列表和重复派发。 */
  private ticking = false;

  constructor(
    onTrigger: (trigger: Trigger, sourceEvents?: SourceEventInput[]) => Promise<void>,
    triggersPath?: string,
    opts: ProactiveMonitorOptions = {},
  ) {
    this.triggersPath = triggersPath ?? join(homedir(), ".allbot", "dot", "triggers.json");
    this.onTrigger = onTrigger;
    this.doFetch = opts.fetchImpl ?? fetch;
    this.fetchTimeoutMs = opts.fetchTimeoutMs ?? 15_000;
    this.listUnreadEmails = opts.listUnreadEmails;
    this.fetchEmailBody = opts.fetchEmailBody;
    this.webIgnoreSelectors = opts.webIgnoreSelectors ?? [];
    this.onSourceEvent = opts.onSourceEvent;
    this.onSuggestTick = opts.onSuggestTick;
    this.onHeartbeatCheck = opts.onHeartbeatCheck;
    this.onPendingDigestTick = opts.onPendingDigestTick;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? (() => new Date());
    this.opts = opts;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.triggersPath)) return;
    try {
      const raw = readFileSync(this.triggersPath, "utf8");
      this.triggers = JSON.parse(raw) as Trigger[];
    } catch { /* 坏文件，空列表 */ }
  }

  private save(): void {
    mkdirSync(dirname(this.triggersPath), { recursive: true });
    writeFileSync(this.triggersPath, JSON.stringify(this.triggers, null, 2), "utf8");
  }

  // ── 管理 ──

  add(trigger: Omit<Trigger, "id" | "created_at">): Trigger {
    const t: Trigger = {
      ...trigger,
      // 最短间隔护栏：schedule 的 everyMinutes 低于 10 分钟一律抬到 10。
      ...(trigger.type === "schedule" && trigger.condition?.everyMinutes !== undefined
        ? { condition: { ...trigger.condition, everyMinutes: clampScheduleMinutes(trigger.condition.everyMinutes) } }
        : {}),
      id: `trg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      created_at: new Date().toISOString(),
    };
    this.triggers.push(t);
    this.save();
    return t;
  }

  remove(id: string): boolean {
    const before = this.triggers.length;
    this.triggers = this.triggers.filter((t) => t.id !== id);
    if (this.triggers.length < before) {
      this.save();
      return true;
    }
    return false;
  }

  toggle(id: string): boolean {
    const t = this.triggers.find((x) => x.id === id);
    if (!t) return false;
    t.enabled = !t.enabled;
    this.save();
    return true;
  }

  list(): Trigger[] {
    return [...this.triggers];
  }

  // ── 监控循环 ──

  start(pollIntervalMs = 30_000): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => void this.tick(), pollIntervalMs);
    // 立即跑一次
    void this.tick();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 跑一轮检查（手动触发也用这个）。 */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // 每轮先重读磁盘（2026-12-10 审查修复）：triggers.json 是配置文件，人工改了要以磁盘为准。
      // 旧实现只在构造时 load 一次，运行中每次 save 都把内存里的旧 taskTemplate 写回去，
      // 把人工修改顶掉（真机 12:49 触发时把巡检模板改回了旧版）。
      this.load();
      await this.tickEnabledTriggers();
      // 工单 08：心跳自检（触发器超期 / 网关停摆主动通知一次）。失败不影响巡检。
      await this.runHeartbeatCheck();
      // 需要你清单（每天固定两次扫未完成/待审批/未读邮件）。失败不影响巡检。
      await this.runPendingDigestTick();
      // D10：触发器检查之后再跑「猜你想要」。失败/超时只记日志，不影响同一轮触发器。
      await this.runSuggestTick();
    } finally {
      this.ticking = false;
    }
  }

  /** 需要你清单一轮：失败只记日志，不得影响触发器结果。 */
  private async runPendingDigestTick(): Promise<void> {
    const fn = this.onPendingDigestTick;
    if (fn === undefined) return;
    try {
      await fn();
    } catch (err) {
      this.log(`需要你清单失败（不影响触发器）：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 心跳自检一轮：失败只记日志，不得影响触发器结果。 */
  private async runHeartbeatCheck(): Promise<void> {
    const fn = this.onHeartbeatCheck;
    if (fn === undefined) return;
    try {
      await fn();
    } catch (err) {
      this.log(`心跳自检失败（不影响触发器）：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 「猜你想要」一轮，带硬超时：本地规则也不该把 60s 轮询拖住。 */
  private async runSuggestTick(): Promise<void> {
    const fn = this.onSuggestTick;
    if (fn === undefined) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.resolve().then(fn),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.log(`猜你想要超过 ${SUGGEST_TICK_TIMEOUT_MS}ms 没跑完，本轮跳过（不影响触发器）`);
            resolve();
          }, SUGGEST_TICK_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      this.log(`猜你想要失败（不影响触发器）：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private async tickEnabledTriggers(): Promise<void> {
    for (const trigger of this.triggers) {
      if (!trigger.enabled) continue;

      // 时段窗口：在冷却/触发判定之前先判（纯本地时间比较，不建任务、不调模型）。
      // 缺省 timeWindow 不限（老触发器行为不变）；配置无效不放行并记一次原因。
      const win = checkTimeWindow(trigger.condition.timeWindow, this.now());
      if (!win.allowed) {
        if (this.timeWindowSkipLogged.get(trigger.id) !== win.reason) {
          this.timeWindowSkipLogged.set(trigger.id, win.reason);
          this.log(`触发器「${trigger.name}」跳过：${win.reason}`);
        }
        continue;
      }
      this.timeWindowSkipLogged.delete(trigger.id);

      // 冷却期检查
      if (trigger.lastFired) {
        const elapsed = (this.now().getTime() - new Date(trigger.lastFired).getTime()) / 1000;
        if (elapsed < trigger.cooldownSec) continue;
      }

      let checked: CheckResult | null = null;
      try {
        checked = await this.checkCondition(trigger);
      } catch { /* 检查失败，跳过 */ }
      if (checked === null || !checked.fired) continue;

      // 先记 lastFired 只是冷却期，不代表事件已处理；游标推进由 checked.commit 决定。
      trigger.lastFired = this.now().toISOString();
      this.save();
      const failed = new Set<number>(checked.initialFailedIndices);
      const isAgenda = this.onSourceEvent !== undefined && (trigger.agenda?.enabled === true);
      let runFailed = false;
      try {
        if (checked.sourceEvents.length === 0) {
          // 文件/定时/日程触发没有结构化事件：照旧整触发器跑一次。
          runFailed = !(await this.runEmptyEventTrigger(trigger, checked));
        } else {
          // 有结构化事件：逐条处理，某条失败只影响那一条，同轮其他事件继续。
          for (let i = 0; i < checked.sourceEvents.length; i++) {
            const event = checked.sourceEvents[i];
            if (event === undefined || failed.has(i)) continue;
            try {
              if (this.onSourceEvent !== undefined) await this.onSourceEvent(event);
              // agenda 事件 ingest 成功即任务已建：onTrigger 不再参与成功判定，
              // 也不得因为模板路径报错把已提交的 UID/网页游标回滚。
              if (isAgenda) continue;
              if (trigger.type === "email" && checked.newEmails.length > 0) {
                const mail = checked.newEmails[i];
                if (mail === undefined) continue;
                const taskTemplate = interpolateTemplate(trigger.taskTemplate, {
                  uid: String(mail.uid),
                  subject: String(mail.subject ?? ""),
                  from: String(mail.from ?? ""),
                  date: String(mail.date ?? ""),
                });
                await this.onTrigger({ ...trigger, taskTemplate }, [event]);
              } else {
                await this.onTrigger(trigger, [event]);
              }
            } catch (e) {
              failed.add(i);
              console.error(`主动监控事件处理失败（${event.sourceKey}）:`, e);
            }
          }
        }
      } finally {
        // 处理成功（或明确失败）后才推进游标。失败的 UID/hash 留在原地，下轮重试。
        checked.commit([...failed], runFailed);
      }
    }
  }

  /** 无结构化事件触发（定时/文件等）：跑 onTrigger；抛错时记日志并返回 false（调用方据此不消费一次性触发）。 */
  private async runEmptyEventTrigger(trigger: Trigger, checked: CheckResult): Promise<boolean> {
    try {
      await this.onTrigger(withRenderedTemplate(trigger, checked), []);
      return true;
    } catch (err) {
      console.error(`主动监控触发器「${trigger.name}」处理失败：`, err);
      return false;
    }
  }
  /** keywords 不命中的新邮件记为已见并落盘，避免每轮反复扫描。 */
  private markSkippedSeen(trigger: Trigger, skipped: EmailSeen[], seen: Set<string>): void {
    if (skipped.length === 0) return;
    for (const m of skipped) seen.add(String(m.uid));
    trigger.condition.seenUids = [...seen];
    this.save();
  }

  private async checkEmailTrigger(trigger: Trigger): Promise<CheckResult> {
    const noTrigger: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: () => {},
    };
      if (this.listUnreadEmails === undefined) return noTrigger;
      const folder = typeof trigger.condition.folder === "string" && trigger.condition.folder.trim() !== ""
        ? trigger.condition.folder.trim()
        : undefined;
      let current: EmailSeen[];
      try {
        current = await this.listUnreadEmails(folder);
      } catch { return noTrigger; }
      const seen = new Set(trigger.condition.seenUids ?? []);
      if (trigger.condition.emailBaselined !== true) {
        // 首次运行只记基线：历史未读不派任务。
        trigger.condition.emailBaselined = true;
        trigger.condition.seenUids = current.map((m) => String(m.uid));
        this.save();
        return noTrigger;
      }
      const picked = pickFreshEmails(current, seen, keywordsOf(trigger.condition.keywords));
      this.markSkippedSeen(trigger, picked.skipped, seen);
      const fresh = picked.fresh;
      if (fresh.length === 0) return noTrigger;
      // 只把本轮真正要派发的这几封记为已见；其余 UID 不记，下一轮继续派。
      // 之前把全部 fresh 都写进 seenUids 再 slice(0,5)，第 6 封起永久丢失。
      const newEmails = fresh.slice(0, EMAIL_TRIGGER_MAX_PER_TICK);
      const sourceEvents: SourceEventInput[] = [];
      const initialFailedIndices: number[] = [];
      for (const m of newEmails) {
        let body = [m.subject, m.from, m.date].filter(Boolean).join("\n");
        if (this.fetchEmailBody !== undefined) {
          try {
            body = await this.fetchEmailBody(m.uid);
          } catch {
            // 取正文失败：这封不建任务、不推进 UID，下轮重试，避免漏掉正文里的会议时间。
            initialFailedIndices.push(sourceEvents.length);
          }
        }
        sourceEvents.push({
          kind: "email",
          triggerId: trigger.id,
          sourceKey: `email:${folder ?? "INBOX"}:${m.uid}`,
          occurredAt: new Date().toISOString(),
          subject: m.subject,
          from: m.from,
          body,
          rawBodyBytes: Buffer.byteLength(body, "utf8"),
          rawBodyTruncated: false,
        });
      }
      // UID 只在对应来源事件保存并建任务成功后推进；失败的那几封留在 seen 之外，下轮重试。
      return {
        fired: true,
        newEmails,
        sourceEvents,
        uids: newEmails.map((m) => String(m.uid)),
        initialFailedIndices,
        commit: (failed) => {
          newEmails.forEach((m, i) => {
            if (!failed.includes(i)) seen.add(String(m.uid));
          });
          trigger.condition.seenUids = [...seen];
          this.save();
        },
      };
    
  }

  /** schedule 总入口：onceAt 一次性 → dailyAt 每天固定时刻 → everyMinutes。 */
  private checkScheduleDispatch(trigger: Trigger): CheckResult {
    if (trigger.condition.onceAt !== undefined) return this.checkOnceAtTrigger(trigger);
    return this.checkScheduleByRule(trigger);
  }

  /** schedule.onceAt：到点（或过点）触发一次，成功后停用并记 onceFired；模板时间用目标时刻。 */
  private checkOnceAtTrigger(trigger: Trigger): CheckResult {
    const noTrigger: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: noopCommit,
    };
    if (trigger.condition.onceFired === true) return noTrigger;
    const at = parseOnceAt(trigger.condition.onceAt);
    if (at === null) return noTrigger;
    if (this.now().getTime() < at) return noTrigger;
    return {
      fired: true,
      newEmails: [],
      sourceEvents: [],
      uids: [],
      initialFailedIndices: [],
      renderedTemplate: interpolateScheduleTemplate(trigger.taskTemplate, new Date(at)),
      commit: this.onceFireCommit(trigger),
    };
  }

  private onceFireCommit(trigger: Trigger): (failedIndices: number[], triggerFailed?: boolean) => void {
    return (_failed, triggerFailed) => {
      this.finishOnceTrigger(trigger, triggerFailed === true);
    };
  }

  private finishOnceTrigger(trigger: Trigger, triggerFailed: boolean): void {
    if (triggerFailed) return;
    trigger.enabled = false;
    trigger.condition.onceFired = true;
    this.save();
  }

  /** schedule 分派：写了 dailyAt 走每天固定时刻，否则按 everyMinutes。 */
  private checkScheduleByRule(trigger: Trigger): CheckResult {
    const times = parseDailyTimes(trigger.condition.dailyAt);
    if (times.length > 0) return this.checkDailyAtTrigger(trigger, times);
    return this.checkScheduleTrigger(trigger);
  }

  /** schedule.dailyAt：本地时间 HH:MM 命中且同一分钟没触发过才触发；模板支持 {{time}}/{{date}}。 */
  private checkDailyAtTrigger(trigger: Trigger, times: readonly string[]): CheckResult {
    const none: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: noopCommit,
    };
    const now = this.now();
    const slot = localSlotOf(now);
    const hhmm = slot.slice(11);
    if (!times.includes(hhmm)) return none;
    if (trigger.lastFired !== undefined && localSlotOf(new Date(trigger.lastFired)) === slot) return none;
    return {
      fired: true,
      newEmails: [],
      sourceEvents: [],
      uids: [],
      initialFailedIndices: [],
      renderedTemplate: interpolateScheduleTemplate(trigger.taskTemplate, now),
      commit: noopCommit,
    };
  }

  /** schedule：按 everyMinutes（钳到下限）判断是否到点；首次直接算。 */
  private checkScheduleTrigger(trigger: Trigger): CheckResult {
    const none: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: () => {},
    };
    const mins = trigger.condition.everyMinutes;
    if (!mins || mins <= 0) return none;
    // 护栏：磁盘上已有的老触发器可能带 1 分钟这类值（烧过 37 万 token 的那次），
    // 检查时钳到下限，不用改文件。
    const effective = Math.max(MIN_SCHEDULE_INTERVAL_MINUTES, Math.floor(mins));
    if (!trigger.lastFired) return { fired: true, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [], commit: () => {} };
    const elapsed = (this.now().getTime() - new Date(trigger.lastFired).getTime()) / 60000;
    if (elapsed < effective) return none;
    return { fired: true, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [], commit: () => {} };
  }

  /** file_change：文件修改时间在上次触发之后就算变化；首次直接算。 */
  private checkFileChangeTrigger(trigger: Trigger): CheckResult {
    const none: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: () => {},
    };
    const path = trigger.condition.path;
    if (!path || !existsSync(path)) return none;
    const stat = statSync(path);
    const changed = !trigger.lastFired || stat.mtimeMs > new Date(trigger.lastFired).getTime();
    if (!changed) return none;
    return { fired: true, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [], commit: () => {} };
  }

  /** process_watch：进程状态与 expect 不符时触发（例如微信挂了 notify）。 */
  private async checkProcessWatch(trigger: Trigger): Promise<CheckResult> {
    const noTrigger: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: () => {},
    };
    const cond = parseProcessCondition(trigger);
    if (cond === null) return noTrigger;
    const probe = this.opts.probeProcess ?? defaultProbeProcess;
    const running = await probe(cond.name);
    if (running === (cond.expect === "running")) return noTrigger;
    return { fired: true, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [], commit: () => {} };
  }

  /** port_watch：端口状态与 expect 不符时触发（例如 8799 掉了 notify）。 */
  private async checkPortWatch(trigger: Trigger): Promise<CheckResult> {
    const noTrigger: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: () => {},
    };
    const cond = parsePortCondition(trigger);
    if (cond === null) return noTrigger;
    const probe = this.opts.probePort ?? defaultProbePort;
    const open = await probe(cond.host, cond.port);
    if ((open ? "open" : "closed") === cond.expect) return noTrigger;
    return { fired: true, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [], commit: () => {} };
  }

  private async checkCondition(trigger: Trigger): Promise<CheckResult> {
    const noTrigger: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: () => {},
    };
    // 无结构化事件的触发（文件/定时）：lastFired 由 tickEnabledTriggers 推进，这里只报 fired。
    const fired = (): CheckResult => ({
      fired: true, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: () => {},
    });
    void fired;
    const handlers: Partial<Record<TriggerType, (t: Trigger) => CheckResult | Promise<CheckResult>>> = {
      file_change: (t) => this.checkFileChangeTrigger(t),
      schedule: (t) => this.checkScheduleDispatch(t),
      web_change: (t) => this.checkWebChangeTrigger(t),
      port_watch: (t) => this.checkPortWatch(t),
      process_watch: (t) => this.checkProcessWatch(t),
      email: (t) => this.checkEmailTrigger(t),
      calendar_soon: (t) => this.checkCalendarSoon(t),
      stock_watch: (t) => this.checkStockWatch(t),
      disk_watch: (t) => this.checkDiskWatch(t),
      http_watch: (t) => this.checkHttpWatch(t),
      task_failed: (t) => this.checkTaskFailed(t),
    };
    const handler = handlers[trigger.type];
    if (handler === undefined) return noTrigger;
    return await handler(trigger);
  }

  /** web_change：正文哈希变化且命中 keywords（如有）才触发；不命中推进基线不派任务。 */
  private async checkWebChangeTrigger(trigger: Trigger): Promise<CheckResult> {
    const noTrigger: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: () => {},
    };
    const url = trigger.condition.url;
    if (!url) return noTrigger;
    let res: Response;
    try {
      res = await this.doFetch(url, { signal: AbortSignal.timeout(this.fetchTimeoutMs) });
    } catch { return noTrigger; }
    if (!res.ok) return noTrigger;
    const rawBody = await res.text();
    const body = normalizeWebBody(rawBody, { ignoreSelectors: this.webIgnoreSelectors });
    const hash = createHash("sha256").update(body).digest("hex");
    const previousBody = trigger.lastBody;
    if (trigger.lastHash === undefined) {
      // 首次抓取只记基线不触发：刚加的触发器不该立刻派一个任务。
      // 基线也要等本轮检查成功才算数，这里没有事件要落盘，直接提交。
      trigger.lastHash = hash;
      trigger.lastBody = body;
      this.save();
      return noTrigger;
    }
    if (trigger.lastHash === hash) return noTrigger;
    const keywords = keywordsOf(trigger.condition.keywords);
    if (keywords.length > 0 && !keywords.some((kw) => body.toLowerCase().includes(kw))) {
      // 正文变了但没命中关键词：推进基线避免每轮重抓重算，不派任务。
      trigger.lastHash = hash;
      trigger.lastBody = body;
      this.save();
      return noTrigger;
    }
    const event: SourceEventInput = {
      kind: "web",
      triggerId: trigger.id,
      sourceKey: `web:${url}`,
      occurredAt: new Date().toISOString(),
      url,
      body,
      // 完整原始正文单独带过去，提取用归一化的 body，原文按 hash 存档可取回。
      fullBody: rawBody,
      rawBodyBytes: Buffer.byteLength(rawBody, "utf8"),
      rawBodyTruncated: false,
      previousBody,
      diff: previousBody === undefined ? body : diffWeb(previousBody, body),
    };
    // 基线只在来源事件保存成功后推进：保存失败下轮仍以 old hash 比对，重新触发。
    return {
      fired: true,
      newEmails: [],
      sourceEvents: [event],
      uids: [],
      initialFailedIndices: [],
      commit: (failed) => {
        if (failed.includes(0)) return;
        trigger.lastHash = hash;
        trigger.lastBody = body;
        this.save();
      },
    };
  }

  /** calendar_soon：接下来 leadMinutes 分钟内有没提醒过的日程就触发一次，只提醒最近那条。 */
  private async checkCalendarSoon(trigger: Trigger): Promise<CheckResult> {
    const noTrigger: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: () => {},
    };
    const list = this.opts.listUpcomingEvents;
    if (list === undefined) return noTrigger;
    const leadMinutes = leadMinutesOf(trigger.condition.leadMinutes);
    let events: CalendarEventSeen[];
    try {
      events = await list(leadMinutes);
    } catch { return noTrigger; }
    const seen = new Set(trigger.condition.firedEventIds ?? []);
    const next = events
      .filter((e) => e.eventId !== "" && !seen.has(e.eventId))
      .sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso))[0];
    if (next === undefined) return noTrigger;
    return {
      fired: true,
      newEmails: [],
      sourceEvents: [],
      uids: [],
      initialFailedIndices: [],
      renderedTemplate: interpolateCalendarTemplate(trigger.taskTemplate, calendarTemplateVars(next)),
      commit: () => {
        trigger.condition.firedEventIds = [...seen, next.eventId].slice(-100);
        this.save();
      },
    };
  }

  /** stock_watch：任一规则命中（above/below/changePctAbs）就触发一次；同一规则同一天只提醒一次。 */
  private async checkStockWatch(trigger: Trigger): Promise<CheckResult> {
    const noTrigger: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: () => {},
    };
    const rules = parseStockRules(trigger.condition.rules);
    if (rules.length === 0) return noTrigger;
    const symbols = [...new Set(rules.map((r) => r.symbol))];
    let quotes: StockQuote[];
    try {
      const fetchQuotes =
        this.opts.fetchStockQuotes ??
        ((syms: string[]) => fetchTencentStockQuotes(this.doFetch, this.fetchTimeoutMs, syms));
      quotes = await fetchQuotes(symbols);
    } catch {
      return noTrigger;
    }
    const bySymbol = new Map(quotes.map((q) => [q.symbol.toLowerCase(), q]));
    const already = new Set(trigger.condition.firedAlertKeys ?? []);
    const today = this.now().toISOString().slice(0, 10);
    const hits: string[] = [];
    const keys: string[] = [];
    for (const rule of rules) {
      const quote = bySymbol.get(rule.symbol);
      if (quote === undefined) continue;
      const reasons = stockRuleReasons(rule, quote);
      if (reasons.length === 0) continue;
      const key = `${today}|${rule.symbol}|${reasons.join("+")}`;
      if (already.has(key)) continue;
      hits.push(`${quote.name}（${quote.symbol}）现价 ${quote.price}，${reasons.join("、")}`);
      keys.push(key);
    }
    if (hits.length === 0) return noTrigger;
    return {
      fired: true,
      newEmails: [],
      sourceEvents: [],
      uids: [],
      initialFailedIndices: [],
      renderedTemplate: interpolateStockTemplate(trigger.taskTemplate, { hits: hits.join("；") }),
      commit: () => {
        trigger.condition.firedAlertKeys = [...already, ...keys].slice(-200);
        this.save();
      },
    };
  }

  /** disk_watch：剩余空间低于 minFreeGb 就触发；探针失败不触发。 */
  private async checkDiskWatch(trigger: Trigger): Promise<CheckResult> {
    const noTrigger: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: () => {},
    };
    const minFree = minFreeGbOf(trigger.condition.minFreeGb);
    const target = diskTargetOf(trigger.condition.diskPath);
    let free: number;
    try {
      const probe = this.opts.diskFreeGb ?? defaultDiskFreeGb;
      free = probe(target);
    } catch {
      return noTrigger;
    }
    if (!Number.isFinite(free) || free >= minFree) return noTrigger;
    const hit = `${target} 剩余 ${formatFreeGb(free)} GB（低于阈值 ${minFree} GB）`;
    return {
      fired: true,
      newEmails: [],
      sourceEvents: [],
      uids: [],
      initialFailedIndices: [],
      renderedTemplate: interpolateDiskTemplate(trigger.taskTemplate, hit),
      commit: () => {},
    };
  }

  /** http_watch：连不上/超时或状态码不符期望就触发（失败判定，失败原因走模板 {{hits}}）。 */
  private async checkHttpWatch(trigger: Trigger): Promise<CheckResult> {
    const noTrigger: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: noopCommit,
    };
    const url = trigger.condition.url;
    if (!url) return noTrigger;
    const expected = parseExpectStatus(trigger.condition.expectStatus);
    let res: Response;
    try {
      res = await this.doFetch(url, { method: "GET", signal: AbortSignal.timeout(this.fetchTimeoutMs) });
    } catch {
      return this.httpWatchHit(trigger, `${url} 连不上或超时`);
    }
    // 只关心状态码：不读正文，但要取消流，否则连接会被占住。
    void res.body?.cancel().catch(noopCommit);
    if (expected !== null && res.status === expected) return noTrigger;
    if (expected === null && res.ok) return noTrigger;
    const want = expected === null ? "2xx" : String(expected);
    return this.httpWatchHit(trigger, `${url} 返回 HTTP ${res.status}（期望 ${want}）`);
  }

  private httpWatchHit(trigger: Trigger, hit: string): CheckResult {
    return {
      fired: true,
      newEmails: [],
      sourceEvents: [],
      uids: [],
      initialFailedIndices: [],
      renderedTemplate: interpolateHttpTemplate(trigger.taskTemplate, hit),
      commit: noopCommit,
    };
  }

  /** task_failed：最近失败的根任务里没提醒过的就触发（首次只记基线；同一失败只提醒一次）。 */
  private async checkTaskFailed(trigger: Trigger): Promise<CheckResult> {
    const noTrigger: CheckResult = {
      fired: false, newEmails: [], sourceEvents: [], uids: [], initialFailedIndices: [],
      commit: noopCommit,
    };
    const list = this.opts.listFailedTasks;
    if (list === undefined) return noTrigger;
    let rows: FailedTaskSeen[];
    try {
      rows = await list();
    } catch {
      return noTrigger;
    }
    const seen = new Set((trigger.condition.seenFailedIds ?? []).map(String));
    if (trigger.condition.failedBaselined !== true) {
      trigger.condition.failedBaselined = true;
      trigger.condition.seenFailedIds = rows.map((r) => String(r.taskId)).slice(-100);
      this.save();
      return noTrigger;
    }
    const fresh = rows.filter((r) => r.taskId !== "" && !seen.has(String(r.taskId))).slice(0, 5);
    if (fresh.length === 0) return noTrigger;
    const hits = fresh
      .map((r) => `#${this.shortTaskId(r.taskId)} ${compactText(r.intent, 60)}${r.reason === "" ? "" : `（${compactText(r.reason, 80)}）`}`)
      .join("；");
    return {
      fired: true,
      newEmails: [],
      sourceEvents: [],
      uids: [],
      initialFailedIndices: [],
      renderedTemplate: interpolateTaskFailedTemplate(trigger.taskTemplate, hits),
      commit: this.taskFailedCommit(trigger, fresh.map((r) => String(r.taskId))),
    };
  }

  private shortTaskId(id: string): string {
    return id.startsWith("task_") ? id.slice(5, 13) : id.slice(0, 8);
  }

  private taskFailedCommit(trigger: Trigger, ids: string[]): (failedIndices: number[], triggerFailed?: boolean) => void {
    return (_failed, triggerFailed) => {
      if (triggerFailed === true) return;
      const seen = trigger.condition.seenFailedIds ?? [];
      trigger.condition.seenFailedIds = [...new Set([...seen, ...ids])].slice(-100);
      this.save();
    };
  }
}
