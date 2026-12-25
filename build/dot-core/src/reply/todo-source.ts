/**
 * src/reply/todo-source.ts —— 个人待办的收集、判定、去重/完成、三态回答与工具（D12）。
 *
 * 用户 2026-12-12 拍板（U1）：个人待办只从**邮箱、微信、企业微信、飞书**四个程序拿。
 * 这一节全部按「宁可漏报，不许编造」写：
 *   - 判定是纯函数 judgeTodoRow（T1–T6 六条确定性规则，全过才算一条待办）；
 *   - 去重是纯函数 dedupeCandidates（同来源引用 / 归一化文本指纹 / 二元组 Jaccard ≥ 0.8）；
 *   - 完成只有两种确定性证据（同线程高重合的「已完成」消息、跨线程更高重合），没有证据就保持 open；
 *   - 三态回答由纯函数 deriveTodoAnswer 得出：「本来没有」与「都完成了」只在**四个来源全部 ok** 时
 *     才允许说；任一来源 not_configured/failed/timeout/unparsed 都按来源名如实说明。
 *     新增 partial（部分没读成）单独成句，不进共用点名句，同样不许下全清结论。
 *
 * 四个来源的取数器全部是注入依赖（测试用假 helper / 假 MCP 客户端 / 假 fetch / 临时 SQLite），
 * 本文件不读真邮箱、真微信、真企微库、真飞书（约束 3）。
 */

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

import type { LedgerDb } from "../ledger/index.ts";
import { listTodoItems, upsertTodoItem, type TodoItemRow } from "../ledger/index.ts";
import type { ReplyToolRunner, SourceFetch, TodoCollectionView } from "./index.ts";

/** 窗口天数（常量，不是 token 闸）：窗口外的 open 条目不报、不算「还剩」，也不自动删。 */
export const TODO_WINDOW_DAYS = 7;
/** 工具名（提示词规则 6 与 dot-core 接线按它认）。 */
export const PERSONAL_TODO_TOOL_NAME = "query_personal_todo";

export const TODO_SOURCE_LABELS = {
  email: "邮箱",
  wechat: "微信",
  wecom: "企业微信",
  feishu: "飞书",
  local: "本机待办",
} as const;
export type TodoSourceName = keyof typeof TODO_SOURCE_LABELS;
export type TodoSourceStatus = "ok" | "not_configured" | "failed" | "timeout" | "unparsed" | "partial";

/** 用户自定义口径：忽略某个来源里名称包含指定字串的会话。 */
export interface TodoIgnoreConversationRule {
  source: TodoSourceName;
  nameContains: string;
}
/** 用户自定义口径：一组主题关键词（包含匹配，大小写不敏感）。 */
export interface TodoTopicRule {
  keywords: readonly string[];
}
/**
 * 用户自定义口径文件（JSON）的形状。所有字段都可省；字段或条目格式不对就跳过那一条，
 * 整个文件读不出来/解析不出来就当没有规则，收集照常跑。
 */
export interface TodoRules {
  version?: number;
  ignoreConversations?: readonly TodoIgnoreConversationRule[];
  explicitOnlyTopics?: readonly TodoTopicRule[];
  alwaysRemindTopics?: readonly TodoTopicRule[];
}

export interface NormalizedTodoRules {
  ignoreConversations: TodoIgnoreConversationRule[];
  explicitOnlyTopics: TodoTopicRule[];
  alwaysRemindTopics: TodoTopicRule[];
}

/** 各来源的默认超时（毫秒，并行跑，最坏约 30s，远小于直答 150s 预算）。 */
export const TODO_SOURCE_TIMEOUTS: Readonly<Record<TodoSourceName, number>> = Object.freeze({
  email: 20_000,
  wecom: 8_000,
  feishu: 15_000,
  wechat: 30_000,
  local: 1_000,
});

/** 规则文件大小上限：默认读取器读前先看大小，超过就不读，避免请求路径同步读大文件。 */
export const TODO_RULES_MAX_BYTES = 1024 * 1024;

const SOURCE_ORDER: readonly TodoSourceName[] = ["email", "wechat", "wecom", "feishu"];

// ── 判定规则（T1–T6，全部确定性） ───────────────────────────────────────────

const ADDRESSEE_RE = /(请你|请把|麻烦你|麻烦把|需要你|你那边|你尽快|你今天|你明天|发我|给我|回我|帮我|交给我|由你)/;
const ACTION_TODO_RE = /(发|交|提交|回复|确认|处理|跟进|准备|写|报|整理|安排|取消|改|补|传|签字|审批|核对|报销|预约|预定)/;
const DUE_RE = /(今天|今晚|明天|后天|本周|这周|下周|月底|月初|周[一二三四五六日天]|星期[一二三四五六日天]|\d{1,2} ?点|\d{1,2} ?号|截止|之前|以前|尽快|马上|立刻)/;
const DELIVERABLE_RE = /(周报|日报|月报|报表|材料|文件|合同|发票|文档|方案|清单|纪要|附件|表格|PPT|ppt)/;
// 词表拆两张（K3）：硬完成词是真回执标志，整句命中即排除候选；客套词只说明礼貌成分，
// 与完整请求同句时保留请求。OK/ok 只当独立词：前后是字母数字就不算（订单号/URL/base64 里的
// ok 子串不算完成证据，2026-12-13 修：夹具里复现过「book、Aok3f9 这类子串经 E1 同线程 0.6
// 阈值把 open 待办整批误关」）。
// 边界检查不放正则里：lookaround 会让 V8 放弃字面量优化、整体退回逐位置回溯，完成证据扫描
// （每行一次 test）实测从 ~1.9s 涨到 ~4.5s。改成「字面量正则保持快扫，命不中再走
// containsStandaloneOk（全局字面量正则 + 字符码查边界）」，两个分支都是快路径。
/** 硬完成词：真回执的标志，整句命中即排除候选（口径不变）。 */
const HARD_DONE_RE = /(已完成|已处理|已发|已提交|已回复|已确认|搞定|办完了|做完了)/;
/** 客套词：几乎总作礼貌成分出现；独立 ok 也归这一类。 */
const POLITE_RE = /(收到|谢谢|感谢|辛苦了|好的)/;
const OK_WORD_RE = /(?:OK|ok)/g;

function isAlnumCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** ok 是不是以独立词出现（前后都不是字母/数字；串首/串尾算边界，NaN 的比较为 false 也算边界）。 */
function containsStandaloneOk(text: string): boolean {
  OK_WORD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = OK_WORD_RE.exec(text)) !== null) {
    const before = m.index > 0 ? text.charCodeAt(m.index - 1) : 0;
    const after = text.charCodeAt(m.index + 2);
    if (!isAlnumCode(before) && !isAlnumCode(after)) return true;
    OK_WORD_RE.lastIndex = m.index + 1; // 允许重叠（「okok」里第二个 ok 也要查）
  }
  return false;
}

function hasHardDone(text: string): boolean {
  return HARD_DONE_RE.test(text);
}
function hasPolite(text: string): boolean {
  return POLITE_RE.test(text) || containsStandaloneOk(text);
}
const CHAT_RE = /(哈哈|在吗|吃饭|下班|早上好|晚安)/;
/** 只用于判断「整行是不是客套回执」：去掉这些词和标点后还有字就不算纯回执。 */
const POLITE_STRIP_RE = /(?:收到|谢谢|感谢|辛苦了|好的|OK|ok)/g;

function isPoliteReceiptOnly(text: string): boolean {
  if (!hasPolite(text)) return false;
  return text.replace(POLITE_STRIP_RE, "").replace(/[\s\p{P}\p{S}]/gu, "") === "";
}

/** 一条来源原始行（各来源取数器先映射成这个形状）。 */
export interface TodoRawRow {
  source: TodoSourceName;
  /** 稳定出处：email:<账号>/<folder>/uid:<uid>、wecom:<会话 id>/<消息 id>、feishu:<chatId>/<messageId>、wechat:<会话名>#L<行号>。 */
  sourceRef: string;
  /** 线程键：企微/飞书 = 会话 id；微信 = 会话名；邮箱 = 归一化主题。 */
  threadKey: string;
  /** 会话显示名（邮箱填文件夹名）；用户的忽略会话规则按它做包含匹配。 */
  conversationName?: string;
  text: string;
  sender: string;
  /** ISO 时间；认不出就空串。 */
  occurredAt: string;
}

export interface TodoCandidate extends TodoRawRow {
  title: string;
  snippet: string;
  /** 命中的具体词（写进回答让用户能核对）。 */
  matched: { addressee: string; action: string; due: string };
  dedupeKey: string;
  /** 全部出处（主条目 + 合并进来的引用）。 */
  mergedRefs: string[];
  /**
   * 合并后**最新一次出现**的时间（L3：重复提出的新实例不能丢时间语义）。
   * 完成证据必须晚于或等于它，否则视为旧回执、不判完成。
   */
  latestOccurredAt: string;
  status: "open" | "done";
  doneEvidence?: { source: string; sourceRef: string; at: string };
}

export interface TodoSourceResult {
  source: TodoSourceName;
  label: string;
  status: TodoSourceStatus;
  detail?: string;
  rows: TodoRawRow[];
}

export interface TodoCollection {
  windowDays: number;
  sources: Array<{ source: TodoSourceName; label: string; status: TodoSourceStatus; detail?: string }>;
  items: TodoCandidate[];
  open: TodoCandidate[];
  done: TodoCandidate[];
  state: "remaining" | "all_done" | "none" | "unknown";
  answer: string;
}

function firstMatch(re: RegExp, text: string): string | null {
  const m = re.exec(text);
  return m === null ? null : (m[1] ?? m[0]);
}

function isQuestionOnly(text: string): boolean {
  const t = text.trim();
  if (!/[?？]$/.test(t)) return false;
  return !DUE_RE.test(t);
}

/** T2+T3+T4 的完整请求信号；judgeTodoRow 与证据资格共用，避免两套词表漂移。 */
function requestSignals(text: string): { addressee: string; action: string; due: string } | null {
  const addressee = firstMatch(ADDRESSEE_RE, text);
  const action = firstMatch(ACTION_TODO_RE, text);
  const due = firstMatch(DUE_RE, text) ?? firstMatch(DELIVERABLE_RE, text);
  if (addressee === null || action === null || due === null) return null;
  return { addressee, action, due };
}

// ── 用户自定义口径（读取/归一化/应用） ───────────────────────────────────────

function emptyRules(): NormalizedTodoRules {
  return { ignoreConversations: [], explicitOnlyTopics: [], alwaysRemindTopics: [] };
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 关键词可写字符串或字符串数组；空串丢掉，统一转小写供 includes 用。 */
function normalizedKeywords(value: unknown): string[] {
  const raw = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const keyword = item.trim().toLowerCase();
    if (keyword !== "") out.push(keyword);
  }
  return out;
}

/** 规则文件坏成什么样都不抛：只收下能认出的条目，其余当没有。 */
export function normalizeTodoRules(value: unknown): NormalizedTodoRules {
  if (!isPlainJsonObject(value)) return emptyRules();
  const out = emptyRules();
  if (Array.isArray(value["ignoreConversations"])) {
    for (const item of value["ignoreConversations"]) {
      if (!isPlainJsonObject(item)) continue;
      const source = item["source"];
      const nameContains = item["nameContains"];
      if (typeof source !== "string" || !Object.hasOwn(TODO_SOURCE_LABELS, source)) continue;
      if (typeof nameContains !== "string" || nameContains.trim() === "") continue;
      out.ignoreConversations.push({
        source: source as TodoSourceName,
        nameContains: nameContains.trim().toLowerCase(),
      });
    }
  }
  for (const key of ["explicitOnlyTopics", "alwaysRemindTopics"] as const) {
    const raw = value[key];
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      if (!isPlainJsonObject(item)) continue;
      const keywords = normalizedKeywords(item["keywords"]);
      if (keywords.length > 0) out[key].push({ keywords });
    }
  }
  return out;
}

export interface TodoRulesReadOptions {
  rulesPath?: string;
  readRulesFile?: (path: string) => string;
  ruleWarning?: (message: string) => void;
}

/**
 * 读 todo-rules.json 并归一化（待办读取器与工作巡检采集器共用同一份解析）。
 * 文件不存在、为空、JSON 坏掉、太大都回空规则；读不出/解析不出时打一条警告，
 * 警告只带路径，不带文件内容。
 */
export function readTodoRulesFile(opts: TodoRulesReadOptions = {}): NormalizedTodoRules {
  const path = opts.rulesPath;
  const warn = opts.ruleWarning ?? console.warn;
  try {
    if (path === undefined || path === "") return emptyRules();
    let text: string;
    if (opts.readRulesFile !== undefined) {
      text = opts.readRulesFile(path);
    } else {
      try {
        if (statSync(path).size > TODO_RULES_MAX_BYTES) {
          warn(`待办规则文件超过 1 MB，未读取，按没有规则处理（${path}）`);
          return emptyRules();
        }
      } catch {
        // stat 失败交给下面的 readFileSync 统一报一次，避免重复警告。
      }
      text = readFileSync(path, "utf8");
    }
    // 编辑器的 UTF-8 BOM 不是 JSON 的一部分，先剥掉再解析。
    const cleaned = text.replace(/^\uFEFF/, "");
    if (cleaned.trim() === "") return emptyRules();
    const parsed: unknown = JSON.parse(cleaned);
    return normalizeTodoRules(parsed);
  } catch {
    warn(`待办规则文件读不出或格式不对，按没有规则处理（${path ?? ""}）`);
    return emptyRules();
  }
}

function resolveTodoRules(deps: PersonalTodoDeps): NormalizedTodoRules {
  if (deps.rules !== undefined) return normalizeTodoRules(deps.rules);
  return readTodoRulesFile({
    rulesPath: deps.rulesPath,
    readRulesFile: deps.readRulesFile,
    ruleWarning: deps.ruleWarning,
  });
}

/** 文本是否命中一组主题关键词（包含匹配，关键词已归一化小写）。 */
export function todoTopicMatches(text: string, keywords: readonly string[]): boolean {
  if (keywords.length === 0) return false;
  const lower = text.toLowerCase();
  return keywords.some((keyword) => lower.includes(keyword));
}

/** 文本有没有明确派活信号（T2+T3+T4 全过）。 */
export function hasExplicitTodoRequest(text: string): boolean {
  return requestSignals(text) !== null;
}

function matchesTopic(text: string, keywords: readonly string[]): boolean {
  return todoTopicMatches(text, keywords);
}

/** 工作巡检 intent 用的规则摘要；没有任何规则时返回空串（不往 intent 里塞空段落）。 */
export function formatTodoRulesSummary(rules: unknown): string {
  const n = normalizeTodoRules(rules);
  const lines: string[] = [];
  if (n.ignoreConversations.length > 0) {
    const items = n.ignoreConversations.map(
      (r) => `${TODO_SOURCE_LABELS[r.source] ?? r.source} 名称含「${r.nameContains}」`,
    );
    lines.push(`- 忽略会话：${items.join("；")}`);
  }
  const keywordsOf = (list: readonly TodoTopicRule[]): string =>
    [...new Set(list.flatMap((r) => r.keywords))].join("、");
  if (n.explicitOnlyTopics.length > 0) {
    lines.push(`- 只有明确要求才提醒：${keywordsOf(n.explicitOnlyTopics)}`);
  }
  if (n.alwaysRemindTopics.length > 0) {
    lines.push(`- 总是提醒（优先）：${keywordsOf(n.alwaysRemindTopics)}`);
  }
  if (lines.length === 0) return "";
  return [
    "【待办规则摘要】",
    ...lines,
    "（被忽略会话里的消息不要捡、不要提；只有明确要求才提醒的主题没人明确派活就别提；总是提醒的主题必须提到。）",
  ].join("\n");
}

function isIgnoredConversation(row: TodoRawRow, rules: NormalizedTodoRules): boolean {
  const name = (row.conversationName ?? "").toLowerCase();
  if (name === "") return false;
  return rules.ignoreConversations.some(
    (rule) => rule.source === row.source && name.includes(rule.nameContains),
  );
}

/** 「总是提醒」只放宽请求信号；完成词/闲聊词不再误伤，纯客套回执与纯提问仍排除。 */
function canRuleRemind(text: string): boolean {
  return !isPoliteReceiptOnly(text) && !isQuestionOnly(text);
}

/** 规则命中的条目仍走同一套去重/判完成/落库，只是 matched 的三个展示位写明来源是规则。 */
function ruleReminderCandidate(row: TodoRawRow, text: string): TodoCandidate {
  return {
    ...row,
    text,
    title: text.slice(0, 60),
    snippet: text.slice(0, 120),
    matched: { addressee: "规则", action: "总是提醒", due: "主题命中" },
    dedupeKey: dedupeKeyOf(text),
    mergedRefs: [row.sourceRef],
    latestOccurredAt: row.occurredAt,
    status: "open",
  };
}

/** 能不能进完成证据池。K8-2：算候选的客套混句不能自证完成。 */
function isCompletionEvidenceText(text: string): boolean {
  if (hasHardDone(text)) return true;
  if (!hasPolite(text)) return false;
  return requestSignals(text) === null;
}

/**
 * 引用回复的前缀：`“范久霜：…` / `"张三：…` / `「李四：…`。**只在带引号时才剥**，
 * 避免把「主题：正文」这种正常写法也剥掉（2026-12-21 真账本：范久霜 18 分钟后引用原文
 * 又发一遍，前缀让她那段跟原话 Jaccard 掉到 0.68，重复没合并）。
 */
const QUOTE_PREFIX_RE = /^[“"「『][^：:\n]{1,12}[：:]\s*/;
/** @人 不参与指纹：同一件事换个 @ 名单还是同一件事（同上真账本的第二处差异）。 */
const MENTION_RE = /@[^\s@]{1,20}/g;

/** 归一化正文：剥引用前缀与 @人，去空白与标点、转小写、取前 80 字（去重与完成判定的唯一口径）。 */
export function normalizeCore(text: string): string {
  return text
    .replace(QUOTE_PREFIX_RE, "")
    .replace(MENTION_RE, "")
    .replace(/[\s\p{P}\p{S}]/gu, "")
    .toLowerCase()
    .slice(0, 80);
}

function bigrams(core: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 1 < core.length; i++) out.add(core.slice(i, i + 2));
  return out;
}

function jaccardSets(sa: Set<string>, sb: Set<string>): number {
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const g of sa) if (sb.has(g)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

/**
 * 「Jaccard ≥ t」的精确判定，与 jaccardSets(...) >= t 完全等价，但按调用方给的
 * **稀有度升序**（最稀有的 gram 在前）扫描 A、数「缺失」：
 * J ≥ t ⟺ inter ≥ t(|A|+|B|)/(1+t) ⟺ |A\B| ≤ |A| - t(|A|+|B|)/(1+t)。
 * 缺失数一旦超过这个预算立刻返回 false。近失配对（同前缀模板+唯一单号，J≈0.7）
 * 的差异恰好集中在各自的稀有 gram 上，按这个顺序扫通常十几个 gram 就能退出，
 * 而全量验算要扫完两个集合（PPJoin 的自适应排序思想）。
 */
function jaccardAtLeastOrdered(aOrdered: readonly string[], b: Set<string>, t: number): boolean {
  const a = aOrdered.length;
  if (a === 0 || b.size === 0) return false;
  const need = (t * (a + b.size)) / (1 + t);
  const missBudget = a - need;
  let inter = 0;
  let miss = 0;
  for (const g of aOrdered) {
    if (b.has(g)) inter += 1;
    else if ((miss += 1) > missBudget) return false;
  }
  return inter >= need - 1e-9;
}

/** 二元组 Jaccard；任一为空算 0。 */
export function jaccard(a: string, b: string): number {
  return jaccardSets(bigrams(a), bigrams(b));
}

export function dedupeKeyOf(text: string): string {
  return createHash("sha256").update(normalizeCore(text), "utf8").digest("hex").slice(0, 32);
}

/**
 * 六条确定性判定规则（全过才算一条待办）：
 * T1 有稳定 sourceRef；T2 指向我；T3 有动作；T4 有时限或交付物；
 * T5 整句含硬完成词才排除（客套词与完整请求同句时保留请求，K3）；T6 不是问句闲聊。
 * 任一条不满足返回 null（宁可漏报不许编造）。
 */
export function judgeTodoRow(row: TodoRawRow): TodoCandidate | null {
  const text = row.text.trim();
  if (row.sourceRef.trim() === "" || text === "") return null; // T1
  if (CHAT_RE.test(text)) return null; // T6
  if (isQuestionOnly(text)) return null; // T6
  const signals = requestSignals(text); // T2+T3+T4
  if (signals === null) return null;
  if (hasHardDone(text)) return null; // T5（只认硬完成词）
  return {
    ...row,
    text,
    title: text.slice(0, 60),
    snippet: text.slice(0, 120),
    matched: signals,
    dedupeKey: dedupeKeyOf(text),
    mergedRefs: [row.sourceRef],
    latestOccurredAt: row.occurredAt,
    status: "open",
  };
}

/** 出处就是 sourceRef（它本身已带来源前缀：email:/wecom:/feishu:/wechat:）。 */
function refOf(c: TodoRawRow): string {
  return c.sourceRef;
}

/** 近似重复的粗桶：归一化文本前 4 个字。Jaccard ≥ 0.8 的两段文本绝大多数前 4 字相同。
 *  桶内不再全扫——每个桶带一张 bigram 倒排索引，查询时按缺失上界做组合前缀探针
 *  （见 probeByGroups）拉候选，再验 Jaccard。 */
function bucketKeyOf(core: string): string {
  return core.slice(0, 4);
}

interface DedupeBucket {
  /** bigram 倒排：近似重复候选对的预筛（上界可证，见 probeByGroups）。 */
  bIndex: Map<string, Set<TodoCandidate>>;
  /**
   * minGrams 参与缺失上界 `mBound` 的计算（`bMin = max(minGrams, ⌈4a/5⌉)`）：桶内最短的
   * 条目决定「比 A 短的候选」最多能有多短，进而收紧 A\B 的上界。条目 re-add 时会带上
   * 更小的 gram 数，minGrams 跟着下修，不会把真实存在的更短候选漏掉。
   */
  minGrams: number;
  /** 桶内已索引条目集合（主条目被更早一条替换后的 re-add 由 Set 去重）。探针用它算稀有池上限。 */
  items: Set<TodoCandidate>;
}

/** 长度比是 Jaccard 的必要上界：min/max < 阈值 时不可能达到阈值。 */
function lengthRatioOk(a: number, b: number, threshold: number): boolean {
  const max = Math.max(a, b);
  if (max === 0) return false;
  return Math.min(a, b) / max >= threshold;
}

/**
 * 全部 gram 按「桶内文档频率」升序排（最稀有在前）。两个用途：
 * 一、整条稀有度序交给组合前缀探针分组（见 probeByGroups）；二、整个顺序交给
 * jaccardAtLeastOrdered，让近失配对尽早退出。
 *
 * 上界推导（探针为什么不会漏掉该合并的对象）：长度比 ≥ 0.8 且 J ≥ 0.8 时，
 * |A∩B| ≥ 0.8(|A|+|B|-|A∩B|) ⟹ |A∩B| ≥ 0.8(|A|+|B|)/1.8 ⟹ |A\B| ≤ |A| - 0.8(|A|+|B|)/1.8。
 * 最坏在 |B| = 0.8|A|（A 是较长的一方）时取到 |A\B| ≤ 0.2|A|。
 * 所以「组数 > |A\B|」的分组里必有一组整体落在 B 里；挑最稀有的分组是为了
 * 让候选池尽量小（性能选择，正确性不依赖稀有性）。
 * 注意：这个上界只在「验算的相似度口径与预筛的 gram 类型一致（都是 bigram）」时成立——
 * 07-r2 R4-P1 证明过拿 4-gram 做预筛、拿 bigram 验算是会漏的，4-gram 路径已整体移除。
 */
function gramsByRarity<T>(index: Map<string, Set<T>>, grams: Set<string>): string[] {
  return [...grams]
    .map((g) => ({ g, df: index.get(g)?.size ?? 0 }))
    .sort((a, b) => a.df - b.df)
    .map((s) => s.g);
}

/**
 * 组合前缀探针：返回「至少完整包含一组 gram」的索引条目（未验算）。
 *
 * 无损性（设计包 §6.2）：`A\B` 至多 `mBound` 个 gram，其中 `zeroCount` 个（df=0，必然不在
 * 任何候选里）先被剔出池并从预算扣掉，所以池内至多 `budget` 个缺失 gram；组互斥 ⇒ 至多
 * `budget` 个组含缺失 gram；共 `budget + 1` 个组 ⇒ 至少一组整体落在 B 里。高频 gram
 * （df > ⌈N/2⌉，过滤力≈0）排除出池不影响这个论证：池外的 gram 不进任何组，排除只会让组
 * 更容易完整，不会漏。稀有池不够分组时按稀有度补足到 `groupCount` 个；稀有池为空时退化
 * 成 `width = 1` 的逐 gram 扫描（仍是无损的旧形态）。
 * 交叉方式是逐步交集式（按 postings 从短到长，交集为空即停）。
 */
function probeByGroups<T>(
  index: Map<string, Set<T>>,
  ordered: readonly string[],
  mBound: number,
  indexSize: number,
): Set<T> {
  const out = new Set<T>();
  const a = ordered.length;
  if (a === 0 || mBound < 0) return out;
  const dfOf = (g: string): number => index.get(g)?.size ?? 0;
  let zeroCount = 0;
  const usable: string[] = [];
  for (const g of ordered) {
    const df = dfOf(g);
    if (df === 0) zeroCount += 1;
    else usable.push(g);
  }
  const budget = mBound - zeroCount;
  if (budget < 0) return out;
  const groupCount = Math.min(budget + 1, usable.length);
  if (groupCount <= 0) return out;
  const dfCap = Math.ceil(indexSize / 2);
  let poolSize = 0;
  while (poolSize < usable.length && dfOf(usable[poolSize]!) <= dfCap) poolSize += 1;
  if (poolSize < groupCount) poolSize = groupCount; // 稀有池不够分组：按稀有度补足
  const width = Math.floor(poolSize / groupCount); // ≥ 1
  for (let gi = 0; gi < groupCount; gi += 1) {
    const group = usable.slice(gi * width, (gi + 1) * width);
    const lists: Array<Set<T>> = [];
    let missing = false;
    for (const g of group) {
      const list = index.get(g);
      if (list === undefined || list.size === 0) {
        missing = true; // 防御性：组内任一 gram 没有 postings 时整组跳过（等价于该 gram ∈ A\B）
        break;
      }
      lists.push(list);
    }
    if (missing) continue;
    lists.sort((x, y) => x.size - y.size); // 从最短的 postings 起步
    let acc: Set<T> = lists[0]!;
    for (let i = 1; i < lists.length && acc.size > 0; i += 1) {
      const other = lists[i]!;
      const next = new Set<T>();
      for (const item of acc) if (other.has(item)) next.add(item);
      acc = next; // 空集即停（循环条件里已判）
    }
    for (const item of acc) out.add(item);
  }
  return out;
}

function indexInto<T>(index: Map<string, Set<T>>, grams: Set<string>, item: T): void {
  for (const g of grams) {
    const list = index.get(g);
    if (list === undefined) index.set(g, new Set([item]));
    else list.add(item);
  }
}

function addToBucket(
  buckets: Map<string, DedupeBucket>,
  core: string,
  item: TodoCandidate,
  bgrams: Set<string>,
): void {
  const key = bucketKeyOf(core);
  let bucket = buckets.get(key);
  if (bucket === undefined) {
    bucket = { bIndex: new Map(), minGrams: bgrams.size, items: new Set() };
    buckets.set(key, bucket);
  } else if (bgrams.size < bucket.minGrams) {
    bucket.minGrams = bgrams.size;
  }
  bucket.items.add(item);
  indexInto(bucket.bIndex, bgrams, item);
}

/** 两个时间取较晚的（空串当没有）。 */
function laterIso(a: string, b: string): string {
  if (a === "") return b;
  if (b === "") return a;
  return a > b ? a : b;
}

/** 包含关系判重的最小长度：太短的正文（「收到」「OK」这类）包含关系没有区分力。 */
const CONTAINMENT_MIN_CHARS = 12;
/**
 * 长的那段比短的多出多少字还算「同一件事加了一句」。
 * 真账本那例只多 10 字（`Oa的也一下 郑家景`）；正文后面接一大段别的内容就不该并
 * （合成诱饵「同前缀 + 64 位哈希」正是这种，并了会把两件事合成一件）。
 */
const CONTAINMENT_MAX_TAIL_CHARS = 20;

/**
 * 引用重发判重：短的那段归一化正文**整段出现**在长的那段里，就是同一件事。
 * 2026-12-21 真账本：范久霜 18 分钟后引用原文又发一遍并追加 @人，Jaccard 只有 0.68，
 * 按阈值 0.8 判不出，落成两条待办。包含关系对这种「原文 + 追加」天然成立。
 */
function containmentTarget(
  bucket: DedupeBucket,
  core: string,
  coreOf: Map<TodoCandidate, string>,
  seqOf: Map<TodoCandidate, number>,
): TodoCandidate | undefined {
  let best: TodoCandidate | undefined;
  let bestSeq = Number.POSITIVE_INFINITY;
  for (const o of bucket.items) {
    const oc = coreOf.get(o);
    if (oc === undefined) continue;
    const [short, long] = core.length <= oc.length ? [core, oc] : [oc, core];
    if (short.length < CONTAINMENT_MIN_CHARS) continue;
    if (long.length - short.length > CONTAINMENT_MAX_TAIL_CHARS) continue;
    if (!long.includes(short)) continue;
    const oSeq = seqOf.get(o);
    if (oSeq !== undefined && oSeq < bestSeq) {
      best = o;
      bestSeq = oSeq;
    }
  }
  return best;
}

/**
 * 去重：同 sourceRef 视为同一条；跨来源/同来源不同引用按 dedupeKey 相同、包含关系（引用重发）
 * 或 Jaccard ≥ 0.8 合并，
 * 保留 occurredAt 最早的一条为主条目（display 用最早那次），latestOccurredAt 记最新一次
 * （L3：完成证据必须晚于最新一次请求，旧回执不能关掉后来重复提出的新待办）。
 * 归一化文本与 Jaccard 只算一次，精确指纹走 Map、近似走前 4 字分桶（PERF-1）。
 * 主条目选择规则（设计包 §6.3）：多候选同时满足 J ≥ 0.8 时，取**输入插入序最小**的那条。
 * 旧规则是「稀有度序第一个命中的 pick 内 postings 插入序」，同样确定，但换了一条确定性规则
 * （设计包 §11 第 14 条按行为变化交付）。
 */
export function dedupeCandidates(candidates: readonly TodoCandidate[]): TodoCandidate[] {
  const out: TodoCandidate[] = [];
  const seenRefs = new Set<string>();
  const byKey = new Map<string, TodoCandidate>();
  const buckets = new Map<string, DedupeBucket>();
  // R2-PERF-1：归一化文本与 bigram 集合只算一次并跟着候选缓存，比较时不再重建。
  const gramsOf = new Map<TodoCandidate, Set<string>>();
  const coreOf = new Map<TodoCandidate, string>();
  // 主条目选择用的插入序（01c R8：不给 TodoCandidate 加公共字段）。主条目被更早一条替换时
  // 不重排序号，保持首次插入序。
  const seqOf = new Map<TodoCandidate, number>();
  let seq = 0;
  for (const c of candidates) {
    const ref = refOf(c);
    if (seenRefs.has(ref)) continue;
    seenRefs.add(ref);
    const core = normalizeCore(c.text);
    const grams = bigrams(core);
    let target = byKey.get(c.dedupeKey);
    if (target === undefined) {
      const bucket = buckets.get(bucketKeyOf(core));
      if (bucket !== undefined) target = containmentTarget(bucket, core, coreOf, seqOf);
      if (target === undefined && bucket !== undefined) {
        const ordered = gramsByRarity(bucket.bIndex, grams);
        const a = grams.size;
        // 缺失上界（与 findDoneEvidence 同式）：候选的 gram 数至少是 bMin，A\B 至多 mBound 个。
        // 全整数运算：0.2/1.8 的浮点值略小于 1/9，floor 乘法在 |A| 为 9 的倍数时会少 1，
        // 导致 J 恰为 0.8 的等长合法重复漏合并（10-复核 2-1，a=9/18 两方向有复现）。
        const effMin = Math.max(bucket.minGrams, Math.floor((4 * a + 4) / 5));
        const mBound = Math.floor((5 * a - 4 * effMin) / 9);
        let bestSeq = Number.POSITIVE_INFINITY;
        for (const o of probeByGroups(bucket.bIndex, ordered, mBound, bucket.items.size)) {
          const og = gramsOf.get(o);
          if (og === undefined) continue;
          if (!lengthRatioOk(og.size, a, 0.8)) continue;
          if (!jaccardAtLeastOrdered(ordered, og, 0.8)) continue;
          const oSeq = seqOf.get(o);
          if (oSeq !== undefined && oSeq < bestSeq) {
            target = o;
            bestSeq = oSeq;
          }
        }
      }
    }
    if (target === undefined) {
      const created: TodoCandidate = {
        ...c,
        mergedRefs: [...new Set(c.mergedRefs)],
        latestOccurredAt: laterIso(c.latestOccurredAt ?? "", c.occurredAt),
      };
      out.push(created);
      byKey.set(created.dedupeKey, created);
      gramsOf.set(created, grams);
      coreOf.set(created, core);
      seqOf.set(created, seq);
      seq += 1;
      addToBucket(buckets, core, created, grams);
      continue;
    }
    target.mergedRefs = [...new Set([...target.mergedRefs, ref, ...c.mergedRefs])];
    target.latestOccurredAt = laterIso(target.latestOccurredAt, laterIso(c.latestOccurredAt ?? "", c.occurredAt));
    // 更早的一条当主条目：换掉主字段，老出处留在 mergedRefs 里。
    if (c.occurredAt !== "" && (target.occurredAt === "" || c.occurredAt < target.occurredAt)) {
      const refs = [...new Set([refOf(target), ...target.mergedRefs, ref, ...c.mergedRefs])];
      const latest = laterIso(target.latestOccurredAt, c.occurredAt);
      Object.assign(target, { ...c, mergedRefs: refs, latestOccurredAt: latest });
      // 主条目文本变了：bigram 缓存与倒排索引跟着更新（旧桶条目保留也无害，验算仍按当前集合）。
      const newCore = normalizeCore(c.text);
      const newGrams = bigrams(newCore);
      gramsOf.set(target, newGrams);
      coreOf.set(target, newCore);
      addToBucket(buckets, newCore, target, newGrams);
    }
  }
  return out;
}

/**
 * 完成证据（只有两种确定性证据；没有就保持 open，绝不因为「之后没再催」判完成）：
 * E1 同线程：同一 threadKey 里含硬完成词（或只含客套词且请求信号不完整）且与该待办 Jaccard ≥ 0.6 的消息；
 * E2 跨线程：任意来源含硬完成词（或只含客套词且请求信号不完整）且 Jaccard ≥ 0.8 的消息。
 * 完成证据也必须在窗口内（窗口外的完成消息看不到 → 保持 open，漏报可接受）。
 * 时间约束（F4/L3）：证据时间必须可解析且不早于待办**最新一次**出现；时间不明或更早的
 * 证据一律不算——旧回执不能把后来重复提出的新待办判成已完成。
 */
interface PreparedDoneRow {
  row: TodoRawRow;
  at: number;
  grams: Set<string>;
  idx: number;
}

interface PreparedDoneRows {
  rows: PreparedDoneRow[];
  /** bigram 倒排：跨线程 Jaccard ≥0.8 的候选对预筛（上界可证，见 probeByGroups）。 */
  bIndex: Map<string, Set<PreparedDoneRow>>;
  /** 同线程先按 threadKey 取（E1 阈值 0.6，逐条验算）。 */
  threadIndex: Map<string, PreparedDoneRow[]>;
  /** 证据行 bigram 数的最小值：参与缺失上界 `mBound` 的计算（与 DedupeBucket.minGrams 同理）。 */
  minGrams: number;
}

/** 同一批 doneRows 会被每个待办各查一次；归一化/bigram/倒排只建一次（WeakMap 跟着数组走）。 */
const preparedDoneCache = new WeakMap<readonly TodoRawRow[], PreparedDoneRows>();

function prepareDoneRows(rows: readonly TodoRawRow[]): PreparedDoneRows {
  const cached = preparedDoneCache.get(rows);
  if (cached !== undefined) return cached;
  const prepared: PreparedDoneRow[] = [];
  const bIndex = new Map<string, Set<PreparedDoneRow>>();
  const threadIndex = new Map<string, PreparedDoneRow[]>();
  let minGrams = Number.POSITIVE_INFINITY;
  rows.forEach((row, idx) => {
    if (!isCompletionEvidenceText(row.text)) return;
    const core = normalizeCore(row.text);
    const p: PreparedDoneRow = { row, at: Date.parse(row.occurredAt), grams: bigrams(core), idx };
    prepared.push(p);
    if (p.grams.size < minGrams) minGrams = p.grams.size;
    indexInto(bIndex, p.grams, p);
    const sameThread = threadIndex.get(row.threadKey);
    if (sameThread === undefined) threadIndex.set(row.threadKey, [p]);
    else sameThread.push(p);
  });
  const out = { rows: prepared, bIndex, threadIndex, minGrams: Number.isFinite(minGrams) ? minGrams : 0 };
  preparedDoneCache.set(rows, out);
  return out;
}

export function findDoneEvidence(
  item: TodoCandidate,
  rows: readonly TodoRawRow[],
): { source: string; sourceRef: string; at: string } | null {
  const core = normalizeCore(item.text);
  const coreGrams = bigrams(core);
  const requestAt = Date.parse(item.latestOccurredAt !== "" ? item.latestOccurredAt : item.occurredAt);
  // 待办本身时间不明：没法证明哪条证据更晚，保守不判完成。
  if (!Number.isFinite(requestAt)) return null;
  const prepared = prepareDoneRows(rows);
  // 跨线程：bigram 稀有候选（J≥0.8 的缺失上界，见 probeByGroups）；同线程走 threadIndex
  // 全量（E1 的 0.6 不走预筛——上界只对 J≥0.8 成立，0.65 相似度的同线程证据会被 0.8 上界漏掉）。
  const ordered = gramsByRarity(prepared.bIndex, coreGrams);
  const a = coreGrams.size;
  // 缺失上界：证据行至少 effMin 个 gram，A\B 至多 mBound 个（同 dedupeCandidates）。
  // 全整数运算：比例上界用 floor((4a+4)/5) = ⌈4a/5⌉ 的整数式，不碰浮点（10-复核 2-1 的教训）。
  const effMin = Math.max(prepared.minGrams, Math.floor((4 * a + 4) / 5));
  const mBound = Math.floor((5 * a - 4 * effMin) / 9);
  const sameThread = prepared.threadIndex.get(item.threadKey) ?? [];
  // 命中先收集再按原行序取最早，保持「返回第一条命中」的既有语义；已真核过的候选不重复核。
  const hits = new Set<PreparedDoneRow>();
  const checked = new Set<PreparedDoneRow>();
  const consider = (p: PreparedDoneRow, threadSame: boolean): void => {
    const r = p.row;
    if (refOf(r) === refOf(item)) return;
    if (!Number.isFinite(p.at) || p.at < requestAt) return;
    if (checked.has(p)) return;
    checked.add(p);
    if (!lengthRatioOk(coreGrams.size, p.grams.size, 0.6)) return;
    if (threadSame) {
      if (jaccardAtLeastOrdered(ordered, p.grams, 0.6)) hits.add(p);
    } else {
      if (jaccardAtLeastOrdered(ordered, p.grams, 0.8)) hits.add(p);
    }
  };
  for (const p of probeByGroups(prepared.bIndex, ordered, mBound, prepared.rows.length)) {
    consider(p, p.row.threadKey === item.threadKey);
  }
  // 同线程必须保留独立全扫（设计包 §6.2 边界 4）：不能挪进探针共用路径。
  for (const p of sameThread) consider(p, true);
  if (hits.size === 0) return null;
  const first = [...hits].sort((a, b) => a.idx - b.idx)[0]!;
  return { source: first.row.source, sourceRef: first.row.sourceRef, at: first.row.occurredAt };
}

// ── 三态回答（纯函数） ──────────────────────────────────────────────────────

const STATUS_TEXT: Readonly<Record<TodoSourceStatus, string>> = Object.freeze({
  ok: "查过了",
  not_configured: "没接上",
  failed: "查询失败",
  timeout: "超时",
  unparsed: "查到了但认不出条目",
  partial: "只读到一部分",
});

/** 工具回答里的单条出处与来源 detail 上限（PERF-1：超长会话名/引用不能绕过字符预算）。 */
export const TODO_REF_MAX_CHARS = 96;
export const TODO_DETAIL_MAX_CHARS = 120;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function badSourceList(sources: TodoCollection["sources"]): string {
  return sources
    .filter((s) => s.status !== "ok")
    .map((s) => {
      const detail = s.detail === undefined ? "" : `：${clip(s.detail, TODO_DETAIL_MAX_CHARS)}`;
      return `${s.label}（${STATUS_TEXT[s.status]}${detail}）`;
    })
    .join("、");
}

/** 「部分没读成」单独成句，不进 badSourceList 的点名句。 */
function partialClause(s: TodoCollection["sources"][number]): string {
  const detail = s.detail === undefined ? "" : `（${clip(s.detail, TODO_DETAIL_MAX_CHARS)}）`;
  return `${s.label}只读到一部分${detail}`;
}

function fmtWhen(iso: string): string {
  if (iso === "") return "时间不明";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const d = new Date(t);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function itemLine(n: number, item: TodoCandidate): string {
  const where = `${TODO_SOURCE_LABELS[item.source]} ${fmtWhen(item.occurredAt)}`;
  // 用户版只留来源、时间和原话；判定依据与出处编号留在结构化条目里，不进对话。
  return `${n}. [${where}] ${item.snippet}`;
}

const TODO_TAIL = "（日程和执行任务不算待办。）";

/**
 * 企微快照滞后的说明文字（设计 D12 来源表：滞后不是失败，但要说出来）。
 * lagSec 不大于 0 或不是数字时返回 undefined——不滞后就不多说。
 */
export function wecomLagDetail(lagSec: number): string | undefined {
  if (!Number.isFinite(lagSec) || lagSec <= 0) return undefined;
  return `快照滞后约 ${Math.max(1, Math.round(lagSec / 60))} 分钟，这之后的消息可能没看到`;
}

/** 工具回答最多逐条展开多少条（PERF-1：工具结果收口，不是任务 token 硬上限）。 */
export const TODO_ANSWER_MAX_LISTED = 20;
/** 逐条展开部分的字符预算（超过就少列几条，用「其余 N 条」交代）。 */
export const TODO_ANSWER_LIST_BUDGET_CHARS = 3_200;

/**
 * 逐条展开：最多 TODO_ANSWER_MAX_LISTED 条，且总字符不超过预算；返回行与没展开的条数。
 * 完整条目仍全部落 todo_items，这里只收口回喂给模型的工具文本。
 */
function listItems(items: readonly TodoCandidate[]): { lines: string[]; omitted: number } {
  const lines: string[] = [];
  let used = 0;
  for (const item of items) {
    if (lines.length >= TODO_ANSWER_MAX_LISTED) break;
    const line = itemLine(lines.length + 1, item);
    // 第一条也必须受字符预算约束（R2-PERF-1）：不能因为 lines 为空就放一条超长行过去。
    if (used + line.length + 1 > TODO_ANSWER_LIST_BUDGET_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return { lines, omitted: items.length - lines.length };
}

/**
 * 三态回答。`sourcesOk = 四个来源全部 ok`；open/done 是窗口内条目按 status 分。
 * 分支口径（K2）：
 *   - remaining：逐条列清单，非 ok 时在清单后追加点名句，done>0 再补「另外已确认完成 N 条」；
 *   - unknown（open=0 但有来源非 ok）：给整段文案，done>0 时把「已确认完成 N 条」写进去；
 *   - all_done / none：只在四个来源全 ok 时出现。
 * unknown 文案里的「本来没有」「都完成了」是否定引用、不是断言。
 * 条目超过 20 条或超过字符预算时只列一部分，并明说「其余 N 条」。
 */
export function deriveTodoAnswer(input: {
  sources: TodoCollection["sources"];
  open: readonly TodoCandidate[];
  done: readonly TodoCandidate[];
  windowDays: number;
}): { state: TodoCollection["state"]; answer: string } {
  const sourcesOk = input.sources.every((s) => s.status === "ok");
  // partial 不进「没查成」点名句：无 partial 时下面的 filter 是恒等映射，旧句逐字不变（AC8）。
  const partials = input.sources.filter((s) => s.status === "partial");
  const bad = badSourceList(input.sources.filter((s) => s.status !== "partial"));
  const hasBad = bad !== "";
  const partialText = partials.length === 0 ? "" : partials.map(partialClause).join("、");
  // 取数成功但数据不是最新的（企微快照滞后）：不算失败、不改三态，但要明说结论可能不全。
  const lagging = input.sources.filter((s) => s.status === "ok" && s.detail !== undefined);
  const lagLine = lagging.length === 0
    ? null
    : `注意：${lagging.map((s) => `${s.label}：${clip(s.detail ?? "", TODO_DETAIL_MAX_CHARS)}`).join("、")}，结论可能不全。`;
  const windowLine = `四个来源都查过了（最近 ${input.windowDays} 天）。`;
  const omittedLine = (omitted: number): string[] =>
    omitted > 0 ? [`（其余 ${omitted} 条没在这里逐条展开，都在最近 ${input.windowDays} 天里。）`] : [];
  if (input.open.length > 0) {
    const listed = listItems(input.open);
    // S2：有来源没查成时清单只是查到的部分；若已有确认完成的条目，一并交代数量（AC4）。
    const doneSuffix = !sourcesOk && input.done.length > 0 ? `另外已确认完成 ${input.done.length} 条。` : "";
    const lines = [
      `还剩 ${input.open.length} 条个人待办（最近 ${input.windowDays} 天）：`,
      ...listed.lines,
      ...omittedLine(listed.omitted),
      ...(hasBad ? [`注意：${bad}没查成，下面这些只是查到的部分。${doneSuffix}`] : []),
      ...(partialText === ""
        ? []
        : [
            hasBad
              ? `注意：${partialText}，结论可能不全。`
              : `注意：${partialText}，下面这些只是查到的部分，结论可能不全。${doneSuffix}`,
          ]),
      ...(lagLine === null ? [] : [lagLine]),
      TODO_TAIL,
    ];
    return { state: "remaining", answer: lines.join("\n") };
  }
  if (input.done.length > 0 && sourcesOk) {
    const listed = listItems(input.done);
    const lines = [
      `查到的 ${input.done.length} 条都已经做完了：`,
      ...listed.lines,
      ...omittedLine(listed.omitted),
      windowLine,
      ...(lagLine === null ? [] : [lagLine]),
      TODO_TAIL,
    ];
    return { state: "all_done", answer: lines.join("\n") };
  }
  if (input.done.length === 0 && sourcesOk) {
    return {
      state: "none",
      answer: [`这四个来源里最近 ${input.windowDays} 天没有你的待办。`, windowLine, ...(lagLine === null ? [] : [lagLine]), TODO_TAIL].join("\n"),
    };
  }
  // K2：unknown 也要把「已确认完成 N 条」带给用户（done=0 时不提，0 条没有信息量）。
  const doneClause = input.done.length > 0 ? `已确认完成 ${input.done.length} 条；` : "";
  // 走到这里至少有一个非 ok；若 hasBad 为 false 则全是 partial，partialText 必非空（否则早被 all_done/none 分支接走）。
  return {
    state: "unknown",
    answer: [
      hasBad
        ? `查到的来源里没有还没做的事，${doneClause}但${bad}没查成，剩下的事项可能不全，所以我不能说『本来没有』或『都完成了』。`
        : `查到的来源里没有还没做的事，${doneClause}但${partialText}，剩下的事项可能不全，所以我不能说『本来没有』或『都完成了』。`,
      ...(hasBad && partialText !== "" ? [`注意：${partialText}，结论可能不全。`] : []),
      TODO_TAIL,
    ].join("\n"),
  };
}

/**
 * 护栏点名句（给 reply 服务用，F4：入参是**本次请求**的收集结果）：
 * 任一来源非 ok 时返回点名句，否则 null。reply 只在模型声称「全部完成/没有待办」时追加。
 */
export function todoCaveatText(collection: TodoCollectionView | null): string | null {
  if (collection === null) return null;
  const bad = collection.sources.filter((s) => s.status !== "ok");
  if (bad.length === 0) return null;
  const names = bad
    .map((s) => `${s.source}（${STATUS_TEXT[(s.status as TodoSourceStatus) ?? "failed"] ?? s.status}）`)
    .join("、");
  return `注意：${names}这次没查成，所以上面不是完整结论。`;
}

// ── 收集（四个来源并行、每源独立超时） ──────────────────────────────────────

const TIMEOUT = Symbol("todo-source-timeout");

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  return new Promise<T | typeof TIMEOUT>((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMEOUT), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** 邮箱列表 → 原始行（只判主题/发件人/日期，不读正文）。 */
export interface EmailLikeRow {
  uid: string;
  subject: string;
  from: string[];
  date: string;
  accountLabel: string;
  folder: string;
}
export interface WecomLikeRow {
  messageId: string;
  conversationId: string;
  conversationName: string;
  sender: string;
  isSelf: boolean;
  sendTime: number;
  text: string;
}
export interface WechatLikeRow {
  conversationName: string;
  sender: string;
  text: string;
  occurredAt: string;
  line: number;
  /** 自己发的消息；收集器按企业微信同一口径跳过。 */
  isMe?: boolean;
}
export interface FeishuLikeRow {
  chatId: string;
  chatName: string;
  messageId: string;
  sender: string;
  text: string;
  occurredAt: string;
}
export interface LocalTodoLikeRow {
  id: string;
  title: string;
  occurredAt: string;
}

/** 邮箱主题去掉回复前缀后当归一化线程键（同一串来回只算一条）。 */
export function emailThreadSubject(subject: string): string {
  return subject
    .replace(/^\s*(?:(?:re|fw|fwd|回复|答复|转发)\s*[:：]\s*)+/gi, "")
    .trim()
    .toLowerCase();
}

function dateToIso(value: string): string {
  if (value.trim() === "") return "";
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : "";
}

export interface PersonalTodoDeps {
  /** 账本；不传就只算不落库（测试与「只看一眼」用）。 */
  db?: LedgerDb | null;
  now?: () => Date;
  windowDays?: number;
  timeouts?: Partial<Record<TodoSourceName, number>>;
  /** 四个来源的取数器（注入；生产在 build/dot-core/index.ts 接线）。 */
  email?: () => Promise<SourceFetch<EmailLikeRow>>;
  wechat?: () => Promise<SourceFetch<WechatLikeRow>>;
  wecom?: () => Promise<SourceFetch<WecomLikeRow>>;
  feishu?: () => Promise<SourceFetch<FeishuLikeRow>>;
  /** 本机手动记的待办（ledger todo_items，source=local）；不接就不列这一来源。 */
  local?: () => Promise<SourceFetch<LocalTodoLikeRow>>;
  /** 用户口径规则直接注入（测试用）；传 null 表示显式不启用。不传时按 rulesPath 读文件。 */
  rules?: TodoRules | null;
  /** 规则文件路径；生产接 ~/.allbot/dot/todo-rules.json。不传就不读文件。 */
  rulesPath?: string;
  /** 注入读文件（测试模拟缺文件/坏文件）；默认 readFileSync。 */
  readRulesFile?: (path: string) => string;
  /** 规则文件读不出/格式不对时的警告回调；默认 console.warn。只传路径，不传文件内容。 */
  ruleWarning?: (message: string) => void;
}

function mapLocalRow(row: Record<string, unknown>): TodoRawRow {
  const r = row as unknown as LocalTodoLikeRow;
  return {
    source: "local",
    sourceRef: `local:${r.id}`,
    threadKey: `local:${r.id}`,
    conversationName: "本机待办",
    text: r.title,
    sender: "",
    occurredAt: r.occurredAt,
  };
}

function mapEmailRow(row: Record<string, unknown>): TodoRawRow {
  const r = row as unknown as EmailLikeRow;
  const subject = String(r.subject ?? "");
  const from = Array.isArray(r.from) ? r.from.map((v) => String(v)) : [];
  return {
    source: "email",
    sourceRef: `email:${r.accountLabel ?? ""}/${r.folder ?? "INBOX"}/uid:${String(r.uid ?? "")}`,
    threadKey: `email:${emailThreadSubject(subject)}`,
    conversationName: String(r.folder ?? "INBOX"),
    text: subject,
    sender: from[0] ?? "",
    occurredAt: dateToIso(r.date ?? ""),
  };
}

function mapWecomRow(row: Record<string, unknown>): TodoRawRow | null {
  const r = row as unknown as WecomLikeRow;
  if (r.isSelf === true) return null; // 企微能判「是不是我发的」：自己发的不算别人派给我的活
  return {
    source: "wecom",
    sourceRef: `wecom:${r.conversationId}/${String(r.messageId)}`,
    threadKey: `wecom:${r.conversationId}`,
    conversationName: String(r.conversationName ?? ""),
    text: String(r.text ?? ""),
    sender: String(r.sender ?? ""),
    occurredAt: Number.isFinite(r.sendTime) ? new Date(r.sendTime * 1000).toISOString() : "",
  };
}

function mapFeishuRow(row: Record<string, unknown>): TodoRawRow {
  const r = row as unknown as FeishuLikeRow;
  return {
    source: "feishu",
    sourceRef: `feishu:${r.chatId}/${String(r.messageId)}`,
    threadKey: `feishu:${r.chatId}`,
    conversationName: String(r.chatName ?? ""),
    text: String(r.text ?? ""),
    sender: String(r.sender ?? ""),
    occurredAt: String(r.occurredAt ?? ""),
  };
}

function mapWechatRow(row: Record<string, unknown>): TodoRawRow | null {
  const r = row as unknown as WechatLikeRow;
  if (r.isMe === true) return null; // 自己发的不算别人派给我的活（与企业微信同一口径）
  return {
    source: "wechat",
    sourceRef: `wechat:${r.conversationName}#L${String(r.line)}`,
    threadKey: `wechat:${r.conversationName}`,
    conversationName: String(r.conversationName ?? ""),
    text: String(r.text ?? ""),
    sender: String(r.sender ?? ""),
    occurredAt: String(r.occurredAt ?? ""),
  };
}

function mapRows(source: TodoSourceName, items: readonly unknown[]): TodoRawRow[] {
  const out: TodoRawRow[] = [];
  for (const raw of items) {
    const row = raw as Record<string, unknown>;
    const mapped =
      source === "local"
        ? mapLocalRow(row)
        : source === "email"
          ? mapEmailRow(row)
          : source === "wecom"
            ? mapWecomRow(row)
            : source === "feishu"
              ? mapFeishuRow(row)
              : mapWechatRow(row);
    if (mapped !== null) out.push(mapped);
  }
  return out;
}

function windowTodoRows(
  results: readonly TodoSourceResult[],
  hasRules: boolean,
  rules: NormalizedTodoRules,
  sinceIso: string,
): TodoRawRow[] {
  // 窗口内的原始行（完成证据也要在这里面找：窗口外的完成消息看不到 → 保持 open）。
  // 被忽略会话的行在这里整段丢掉：既不进候选，也不进完成证据池。
  const allRows: TodoRawRow[] = [];
  for (const res of results) {
    for (const row of res.rows) {
      if (hasRules && isIgnoredConversation(row, rules)) continue;
      if (row.occurredAt === "" || row.occurredAt >= sinceIso) allRows.push(row);
    }
  }
  return allRows;
}

function localCandidate(row: TodoRawRow): TodoCandidate {
  const text = row.text.trim();
  return {
    ...row,
    title: text.slice(0, 80),
    snippet: text.slice(0, 200),
    matched: { addressee: "", action: "", due: "" },
    dedupeKey: `local:${text.toLowerCase()}`,
    mergedRefs: [row.sourceRef],
    latestOccurredAt: row.occurredAt,
    status: "open",
  };
}

function judgeNonLocalRow(
  row: TodoRawRow,
  text: string,
  hasRules: boolean,
  explicitKeywords: readonly string[],
  alwaysKeywords: readonly string[],
): TodoCandidate | null {
  if (!hasRules) return judgeTodoRow(row);
  if (row.sourceRef.trim() === "" || text === "") return null;
  const alwaysHit = matchesTopic(text, alwaysKeywords);
  // 党支部优先：先处理「总是提醒」，再让「只有明确要求时才提醒」拦掉没有请求信号的其余行。
  if (alwaysHit && canRuleRemind(text)) return ruleReminderCandidate(row, text);
  if (matchesTopic(text, explicitKeywords) && requestSignals(text) === null) return null;
  return judgeTodoRow(row);
}

function judgeTodoRows(
  allRows: readonly TodoRawRow[],
  hasRules: boolean,
  explicitKeywords: readonly string[],
  alwaysKeywords: readonly string[],
): TodoCandidate[] {
  const judged: TodoCandidate[] = [];
  for (const row of allRows) {
    const text = row.text.trim();
    const candidate =
      row.source === "local"
        ? text === ""
          ? null
          : localCandidate(row)
        : judgeNonLocalRow(row, text, hasRules, explicitKeywords, alwaysKeywords);
    if (candidate !== null) judged.push(candidate);
  }
  return judged;
}

/**
 * 并行收集四个来源（Promise.allSettled），每源独立超时；窗口内判定、去重、判完成，
 * 落账本（给了 db 才落），最后给出三态回答。
 */
export async function collectPersonalTodos(deps: PersonalTodoDeps): Promise<TodoCollection> {
  const now = deps.now ?? (() => new Date());
  const windowDays = deps.windowDays ?? TODO_WINDOW_DAYS;
  const sinceIso = new Date(now().getTime() - windowDays * 86400_000).toISOString();
  const fetchers: Record<TodoSourceName, (() => Promise<SourceFetch<unknown>>) | undefined> = {
    email: deps.email,
    wechat: deps.wechat,
    wecom: deps.wecom,
    feishu: deps.feishu,
    local: deps.local,
  };

  const runOne = async (source: TodoSourceName): Promise<TodoSourceResult> => {
    const label = TODO_SOURCE_LABELS[source];
    const fn = fetchers[source];
    if (fn === undefined) {
      return { source, label, status: "not_configured", detail: "这次没接这个来源的取数器", rows: [] };
    }
    const timeoutMs = deps.timeouts?.[source] ?? TODO_SOURCE_TIMEOUTS[source];
    try {
      const res = await withTimeout(fn(), timeoutMs);
      if (res === TIMEOUT) {
        const detail = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} 秒没回` : `${timeoutMs} 毫秒没回`;
        return { source, label, status: "timeout", detail, rows: [] };
      }
      if (!res.ok) {
        return {
          source,
          label,
          status: res.status,
          ...(res.detail === undefined ? {} : { detail: res.detail }),
          rows: [],
        };
      }
      // 取数成功时带的说明（企微快照滞后）原样进来源结果，三态回答里要说出来。
      // partial（微信部分会话没读成）保留已读行，但状态单独标出来，不冒充「没查成」。
      return {
        source,
        label,
        status: res.partial === true ? "partial" : "ok",
        ...(res.detail === undefined ? {} : { detail: res.detail }),
        rows: mapRows(source, res.items),
      };
    } catch (err) {
      return { source, label, status: "failed", detail: err instanceof Error ? err.message : String(err), rows: [] };
    }
  };

  const sourceOrder: readonly TodoSourceName[] =
    deps.local === undefined ? SOURCE_ORDER : [...SOURCE_ORDER, "local"];
  const settled = await Promise.allSettled(sourceOrder.map((s) => runOne(s)));
  const results: TodoSourceResult[] = settled.map((r, i) =>
    r.status === "fulfilled"
      ? r.value
      : {
          source: sourceOrder[i]!,
          label: TODO_SOURCE_LABELS[sourceOrder[i]!],
          status: "failed" as const,
          detail: r.reason instanceof Error ? r.reason.message : String(r.reason),
          rows: [],
        },
  );

  // 用户口径规则：每次收集现读，缺文件/坏文件都当没有规则，不改变下面的既有链路。
  const rules = resolveTodoRules(deps);
  const explicitKeywords = rules.explicitOnlyTopics.flatMap((r) => r.keywords);
  const alwaysKeywords = rules.alwaysRemindTopics.flatMap((r) => r.keywords);
  const hasRules =
    rules.ignoreConversations.length > 0 || explicitKeywords.length > 0 || alwaysKeywords.length > 0;

  const allRows = windowTodoRows(results, hasRules, rules, sinceIso);
  const judged = judgeTodoRows(allRows, hasRules, explicitKeywords, alwaysKeywords);
  const items = dedupeCandidates(judged);
  // 完成证据只可能在「含硬完成词，或只含客套词且请求信号不完整」的行里：先筛一遍，
  // 避免每个待办都全表扫（PERF-1）。
  const doneRows = allRows.filter((r) => isCompletionEvidenceText(r.text));
  for (const item of items) {
    const evidence = findDoneEvidence(item, doneRows);
    if (evidence !== null) {
      item.status = "done";
      item.doneEvidence = evidence;
    }
  }

  if (deps.db !== null && deps.db !== undefined) {
    // 批量落库：1150 条待办各自自动提交会慢到秒级；放进一个事务，失败整批回滚
    // （落库失败不影响本次回答，账本写不进不该把「查到的待办」吞掉）。
    // R2-CODE-02/R2-L3：落库后用 upsert 返回的权威行状态生成 open/done/answer，
    // 保证「回答、数据库、事件」三者一致（例如库里已 done、这轮完成证据滑出窗口时，
    // 回答也要保持 done，而不是按本次内存重算成 open）。
    const authoritative = new Map<TodoCandidate, "open" | "done">();
    try {
      deps.db.exec("BEGIN IMMEDIATE");
      for (const item of items) {
        const occurredAt = item.occurredAt === "" ? now().toISOString() : item.occurredAt;
        const latestOccurredAt = item.latestOccurredAt === "" ? occurredAt : item.latestOccurredAt;
        const upserted = upsertTodoItem(deps.db, {
          source: item.source,
          sourceRef: item.sourceRef,
          threadKey: item.threadKey,
          title: item.title,
          snippet: item.snippet,
          sender: item.sender === "" ? null : item.sender,
          occurredAt,
          latestOccurredAt,
          dedupeKey: item.dedupeKey,
          mergedRefs: item.mergedRefs,
          status: item.status,
          ...(item.doneEvidence === undefined
            ? {}
            : { doneAt: item.doneEvidence.at, doneEvidenceJson: JSON.stringify(item.doneEvidence) }),
        });
        authoritative.set(item, upserted.row.status);
      }
      deps.db.exec("COMMIT");
    } catch {
      try {
        deps.db.exec("ROLLBACK");
      } catch {
        /* 事务可能已自动回滚 */
      }
      authoritative.clear();
    }
    for (const [item, status] of authoritative) item.status = status;
  }

  const sources = results.map((r) => ({
    source: r.source,
    label: r.label,
    status: r.status,
    ...(r.detail === undefined ? {} : { detail: r.detail }),
  }));
  const open = items.filter((i) => i.status === "open");
  const done = items.filter((i) => i.status === "done");
  const derived = deriveTodoAnswer({ sources, open, done, windowDays });
  return { windowDays, sources, items, open, done, state: derived.state, answer: derived.answer };
}

/**
 * 待办工具（第六路只读工具）：无参数，不让模型挑来源或缩窗口（否则它可能只查一家就答「本来没有」）。
 *
 * 结构化结果的传递（CODE-01/L6）：不再靠单例 `last` 给 reply 读，而是按**本次工具调用的
 * 唯一 token**（reply 传入，含请求前缀 + tool_call_id）存进一个小的有界 Map；
 * reply 用同一个 token 取本次收集结果。两个并发直答互不覆盖。
 * `lastCollection()` 只保留给诊断/既有测试用，reply 不再读它。
 */
export function createPersonalTodoToolRunner(
  deps: PersonalTodoDeps,
): ReplyToolRunner & {
  lastCollection(): TodoCollectionView | null;
  collectionFor(token: string): TodoCollectionView | null;
} {
  let last: TodoCollection | null = null;
  const byToken = new Map<string, TodoCollectionView>();
  const MAX_TOKENS = 64;
  const toView = (c: TodoCollection): TodoCollectionView => ({
    sources: c.sources.map((s) => ({
      source: s.label,
      status: s.status,
      ...(s.detail === undefined ? {} : { detail: clip(s.detail, TODO_DETAIL_MAX_CHARS) }),
    })),
    answer: c.answer,
    state: c.state,
  });
  const remember = (token: string | undefined, view: TodoCollectionView): void => {
    if (token === undefined || token === "") return;
    byToken.set(token, view);
    while (byToken.size > MAX_TOKENS) {
      const oldest = byToken.keys().next().value;
      if (oldest === undefined) break;
      byToken.delete(oldest);
    }
  };
  const tool = {
    type: "function",
    function: {
      name: PERSONAL_TODO_TOOL_NAME,
      description:
        "查个人待办（只读，多来源近 7 天）；按口径转述，没查成的来源点名说清。",
      parameters: { type: "object", properties: {}, required: [] },
    },
  };
  return {
    tools: [tool],
    async run(name: string, _argumentsJson: string, token?: string): Promise<string> {
      if (name !== PERSONAL_TODO_TOOL_NAME) return `没有这个工具：${name}`;
      // 先清空：本次没收集成功时，lastCollection 不能回上一次请求的结果（F4）。
      last = null;
      try {
        last = await collectPersonalTodos(deps);
        remember(token, toView(last));
        return last.answer;
      } catch (err) {
        return `待办查询失败：${err instanceof Error ? err.message : String(err)}`;
      }
    },
    lastCollection(): TodoCollectionView | null {
      return last === null ? null : toView(last);
    },
    collectionFor(token: string): TodoCollectionView | null {
      return byToken.get(token) ?? null;
    },
  };
}

/** 窗口内、还没做完的条目（测试/诊断用；从账本读）。 */
export function listOpenTodos(db: LedgerDb, windowDays = TODO_WINDOW_DAYS, now: Date = new Date()): TodoItemRow[] {
  const since = new Date(now.getTime() - windowDays * 86400_000).toISOString();
  return listTodoItems(db, { sinceIso: since }).filter((r) => r.status === "open");
}
