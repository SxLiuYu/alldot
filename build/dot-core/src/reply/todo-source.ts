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
 *
 * 四个来源的取数器全部是注入依赖（测试用假 helper / 假 MCP 客户端 / 假 fetch / 临时 SQLite），
 * 本文件不读真邮箱、真微信、真企微库、真飞书（约束 3）。
 */

import { createHash } from "node:crypto";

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
} as const;
export type TodoSourceName = keyof typeof TODO_SOURCE_LABELS;
export type TodoSourceStatus = "ok" | "not_configured" | "failed" | "timeout" | "unparsed";

/** 各来源的默认超时（毫秒，并行跑，最坏约 30s，远小于直答 150s 预算）。 */
export const TODO_SOURCE_TIMEOUTS: Readonly<Record<TodoSourceName, number>> = Object.freeze({
  email: 20_000,
  wecom: 8_000,
  feishu: 15_000,
  wechat: 30_000,
});

const SOURCE_ORDER: readonly TodoSourceName[] = ["email", "wechat", "wecom", "feishu"];

// ── 判定规则（T1–T6，全部确定性） ───────────────────────────────────────────

const ADDRESSEE_RE = /(请你|请把|麻烦你|麻烦把|需要你|你那边|你尽快|你今天|你明天|发我|给我|回我|帮我|交给我|由你)/;
const ACTION_TODO_RE = /(发|交|提交|回复|确认|处理|跟进|准备|写|报|整理|安排|取消|改|补|传|签字|审批|核对|报销|预约|预定)/;
const DUE_RE = /(今天|今晚|明天|后天|本周|这周|下周|月底|月初|周[一二三四五六日天]|星期[一二三四五六日天]|\d{1,2} ?点|\d{1,2} ?号|截止|之前|以前|尽快|马上|立刻)/;
const DELIVERABLE_RE = /(周报|日报|月报|报表|材料|文件|合同|发票|文档|方案|清单|纪要|附件|表格|PPT|ppt)/;
// OK/ok 只当独立词：前后是字母数字就不算（订单号/URL/base64 里的 ok 子串不算完成证据，
// 2026-12-13 修：夹具里复现过「book、Aok3f9 这类子串经 E1 同线程 0.6 阈值把 open 待办整批误关」）。
// 边界检查不放 DONE_RE 里：lookaround 会让 V8 放弃字面量优化、整体退回逐位置回溯，
// 完成证据扫描（每行一次 test）实测从 ~1.9s 涨到 ~4.5s。改成「字面量 DONE_RE 保持快扫，
// 命不中再走 containsStandaloneOk（全局字面量正则 + 字符码查边界）」，两个分支都是快路径。
const DONE_RE = /(已完成|已处理|已发|已提交|已回复|已确认|搞定|办完了|做完了|收到|谢谢|感谢|辛苦了|好的)/;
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

/** 一行文本是不是完成/回执：中文词命中，或 ok 以独立词出现。 */
function isDoneText(text: string): boolean {
  return DONE_RE.test(text) || containsStandaloneOk(text);
}
const CHAT_RE = /(哈哈|在吗|吃饭|下班|早上好|晚安)/;

/** 一条来源原始行（各来源取数器先映射成这个形状）。 */
export interface TodoRawRow {
  source: TodoSourceName;
  /** 稳定出处：email:<账号>/<folder>/uid:<uid>、wecom:<会话 id>/<消息 id>、feishu:<chatId>/<messageId>、wechat:<会话名>#L<行号>。 */
  sourceRef: string;
  /** 线程键：企微/飞书 = 会话 id；微信 = 会话名；邮箱 = 归一化主题。 */
  threadKey: string;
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

/** 归一化正文：去空白与标点、转小写、取前 80 字（去重与完成判定的唯一口径）。 */
export function normalizeCore(text: string): string {
  return text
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
 * T1 有稳定 sourceRef；T2 指向我；T3 有动作；T4 有时限或交付物；T5 不是已完成/回执；T6 不是问句闲聊。
 * 任一条不满足返回 null（宁可漏报不许编造）。
 */
export function judgeTodoRow(row: TodoRawRow): TodoCandidate | null {
  const text = row.text.trim();
  if (row.sourceRef.trim() === "" || text === "") return null; // T1
  if (CHAT_RE.test(text)) return null; // T6
  if (isQuestionOnly(text)) return null; // T6
  const addressee = firstMatch(ADDRESSEE_RE, text); // T2
  const action = firstMatch(ACTION_TODO_RE, text); // T3
  const due = firstMatch(DUE_RE, text) ?? firstMatch(DELIVERABLE_RE, text); // T4
  if (addressee === null || action === null || due === null) return null;
  if (isDoneText(text)) return null; // T5（同一句既含请求又含已完成 → 排除）
  return {
    ...row,
    text,
    title: text.slice(0, 60),
    snippet: text.slice(0, 120),
    matched: { addressee, action, due },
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
 *  桶内不再全扫——每个桶带一张 bigram 倒排索引，查询时按「缺失上界」取最稀有的若干
 *  bigram 拉候选，再验 Jaccard（见 gramsByRarity 的注释）。 */
function bucketKeyOf(core: string): string {
  return core.slice(0, 4);
}

interface DedupeBucket {
  /** bigram 倒排：近似重复候选对的预筛（上界可证，见 gramsByRarity）。 */
  bIndex: Map<string, Set<TodoCandidate>>;
  /**
   * 桶内已索引条目 bigram 数的最小值（只减不增）。门控尾段的 pick 只服务「比 A 短」的
   * 候选；模板+流水号这类数据全桶同长时 minGrams ≥ |A|，尾段整段跳过，省掉大批
   * 逐条门控（10-复核后补：同形状负载下 2s 断言压线）。条目 re-add 时会带上更小的
   * gram 数，minGrams 跟着下修，不会把真实存在的更短候选漏掉。
   */
  minGrams: number;
}

/** 长度比是 Jaccard 的必要上界：min/max < 阈值 时不可能达到阈值。 */
function lengthRatioOk(a: number, b: number, threshold: number): boolean {
  const max = Math.max(a, b);
  if (max === 0) return false;
  return Math.min(a, b) / max >= threshold;
}

/**
 * 全部 gram 按「桶内文档频率」升序排（最稀有在前）。两个用途：
 * 一、取前 k 个当候选预筛的 pick（k 见下面的上界推导）；二、整个顺序交给
 * jaccardAtLeastOrdered，让近失配对尽早退出。
 *
 * 上界推导（为什么这不会漏掉该合并的对象）：长度比 ≥ 0.8 且 J ≥ 0.8 时，
 * |A∩B| ≥ 0.8(|A|+|B|-|A∩B|) ⟹ |A∩B| ≥ 0.8(|A|+|B|)/1.8 ⟹ |A\B| ≤ |A| - 0.8(|A|+|B|)/1.8。
 * 最坏在 |B| = 0.8|A|（A 是较长的一方）时取到 |A\B| ≤ 0.2|A|。
 * 所以取 k = ⌊0.2·|A|⌋+1 个**任意** gram，其中必有一个在 B 里；挑最稀有的是为了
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
    bucket = { bIndex: new Map(), minGrams: bgrams.size };
    buckets.set(key, bucket);
  } else if (bgrams.size < bucket.minGrams) {
    bucket.minGrams = bgrams.size;
  }
  indexInto(bucket.bIndex, bgrams, item);
}

/** 两个时间取较晚的（空串当没有）。 */
function laterIso(a: string, b: string): string {
  if (a === "") return b;
  if (b === "") return a;
  return a > b ? a : b;
}

/**
 * 去重：同 sourceRef 视为同一条；跨来源/同来源不同引用按 dedupeKey 相同或 Jaccard ≥ 0.8 合并，
 * 保留 occurredAt 最早的一条为主条目（display 用最早那次），latestOccurredAt 记最新一次
 * （L3：完成证据必须晚于最新一次请求，旧回执不能关掉后来重复提出的新待办）。
 * 归一化文本与 Jaccard 只算一次，精确指纹走 Map、近似走前 4 字分桶（PERF-1）。
 */

/**
 * 第二层预筛的 k1 上界（07-r2 §4.2 的长前缀形状靠它保持线性）：|B| ≥ |A| 且 J ≥ 0.8
 * 要求 |A\B| ≤ (1-t)/(1+t)·|A| = |A|/9（0.2/1.8 恰等于 1/9）。候选若连最稀有的这
 * |A|/9 个 gram 都一个不共享，且不比 A 短，Jaccard 数学上到不了 0.8，直接跳过。
 * 用整数除法：0.2/1.8 的浮点值略小于 1/9，floor 乘法在 |A| 为 9 的倍数时会少 1，
 * 导致 J 恰为 0.8 的等长合法重复漏合并（10-复核 2-1，a=9/18 两方向有复现）。
 */
const k1TopPickCount = (gramCount: number): number => Math.max(1, Math.floor(gramCount / 9) + 1);

export function dedupeCandidates(candidates: readonly TodoCandidate[]): TodoCandidate[] {
  const out: TodoCandidate[] = [];
  const seenRefs = new Set<string>();
  const byKey = new Map<string, TodoCandidate>();
  const buckets = new Map<string, DedupeBucket>();
  // R2-PERF-1：归一化文本与 bigram 集合只算一次并跟着候选缓存，比较时不再重建。
  const gramsOf = new Map<TodoCandidate, Set<string>>();
  for (const c of candidates) {
    const ref = refOf(c);
    if (seenRefs.has(ref)) continue;
    seenRefs.add(ref);
    const core = normalizeCore(c.text);
    const grams = bigrams(core);
    let target = byKey.get(c.dedupeKey);
    if (target === undefined) {
      const bucket = buckets.get(bucketKeyOf(core));
      if (bucket !== undefined) {
        // bigram 稀有候选，0.2 是「长度比 ≥0.8 且 J ≥0.8」下 |A\B| 的可证上界（见 gramsByRarity 注释）。
        const ordered = gramsByRarity(bucket.bIndex, grams);
        const picks = ordered.slice(0, Math.min(ordered.length, Math.max(1, Math.floor(grams.size / 5) + 1)));
        const topPickCount = k1TopPickCount(grams.size);
        // 已真核过的候选不重复核（一个候选会出现在多个 pick 的倒 postings 里）。
        const checked = new Set<TodoCandidate>();
        // gateShorter：这批 pick 只服务「比 A 短」的候选——|B| ≥ |A| 的真配对必在前 topPickCount
        // 个 pick 的 postings 里（k1 上界），其余 pick 里遇到 ≥ 尺寸的直接跳过。
        // 桶内没有比 A 短的候选时（模板+流水号数据全桶同长），门控尾段整段跳过。
        const hasShorter = bucket.minGrams < grams.size;
        const verify = (o: TodoCandidate, gateShorter: boolean): boolean => {
          const og = gramsOf.get(o);
          if (og === undefined) return false;
          if (gateShorter && og.size >= grams.size) return false;
          if (checked.has(o)) return false;
          checked.add(o);
          if (!lengthRatioOk(og.size, grams.size, 0.8)) return false;
          return jaccardAtLeastOrdered(ordered, og, 0.8);
        };
        for (let pi = 0; pi < picks.length && target === undefined; pi++) {
          if (pi >= topPickCount && !hasShorter) break;
          for (const o of bucket.bIndex.get(picks[pi]!) ?? []) {
            if (verify(o, pi >= topPickCount)) {
              target = o;
              break;
            }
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
      addToBucket(buckets, newCore, target, newGrams);
    }
  }
  return out;
}

/**
 * 完成证据（只有两种确定性证据；没有就保持 open，绝不因为「之后没再催」判完成）：
 * E1 同线程：同一 threadKey 里含 DONE_RE 且与该待办 Jaccard ≥ 0.6 的消息；
 * E2 跨线程：任意来源含 DONE_RE 且 Jaccard ≥ 0.8 的消息。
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
  /** bigram 倒排：跨线程 Jaccard ≥0.8 的候选对预筛（上界可证，见 gramsByRarity）。 */
  bIndex: Map<string, Set<PreparedDoneRow>>;
  /** 同线程先按 threadKey 取（E1 阈值 0.6，逐条验算）。 */
  threadIndex: Map<string, PreparedDoneRow[]>;
  /** 证据行 bigram 数的最小值：没有更短的候选时门控尾段整段跳过（与 DedupeBucket.minGrams 同理）。 */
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
    if (!isDoneText(row.text)) return;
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
  // 跨线程：bigram 稀有候选（J≥0.8 的缺失上界 0.2）；同线程走 threadIndex 全量（E1 的 0.6 不走预筛）。
  const ordered = gramsByRarity(prepared.bIndex, coreGrams);
  // 需要扫的 pick 数按「实际存在的候选尺寸」收紧：
  // - ≥ 尺寸的候选只看前 k1 = ⌊a/9⌋+1 个（k1TopPickCount）；
  // - 更短的候选（长度比 ≥0.8 才可能命中，最小可通过尺寸是 ⌈4a/5⌉）在 b ≥ effMin 时
  //   |A\B| ≤ ⌊(5a-4b)/9⌋，所以 ⌊(5a-4·effMin)/9⌋+1 个 pick 必含一个共享 gram。
  //   全整数运算：0.8/1.8 的浮点近似在 9 的倍数上会下偏（10-复核 2-1 的教训），比例上界
  //   用 floor((4a+4)/5) = ⌈4a/5⌉ 的整数式，不碰浮点。
  //   全部证据行都比待办长时（effMin ≥ a）只有 k1 生效。
  const effMin = Math.max(prepared.minGrams, Math.floor((4 * coreGrams.size + 4) / 5));
  const shorterBound = Math.floor((5 * coreGrams.size - 4 * effMin) / 9) + 1;
  const scanPicks = Math.max(k1TopPickCount(coreGrams.size), Math.min(shorterBound, Math.floor(coreGrams.size / 5) + 1));
  const picks = ordered.slice(0, Math.min(ordered.length, Math.max(1, scanPicks)));
  const topPickCount = k1TopPickCount(coreGrams.size);
  const sameThread = prepared.threadIndex.get(item.threadKey) ?? [];
  // 命中先收集再按原行序取最早，保持「返回第一条命中」的既有语义；已真核过的候选不重复核。
  const hits = new Set<PreparedDoneRow>();
  const checked = new Set<PreparedDoneRow>();
  const consider = (p: PreparedDoneRow, threadSame: boolean, gateShorter: boolean): void => {
    const r = p.row;
    if (refOf(r) === refOf(item)) return;
    if (!Number.isFinite(p.at) || p.at < requestAt) return;
    if (gateShorter && !threadSame && p.grams.size >= coreGrams.size) return;
    if (checked.has(p)) return;
    checked.add(p);
    if (!lengthRatioOk(coreGrams.size, p.grams.size, 0.6)) return;
    if (threadSame) {
      if (jaccardAtLeastOrdered(ordered, p.grams, 0.6)) hits.add(p);
    } else {
      if (jaccardAtLeastOrdered(ordered, p.grams, 0.8)) hits.add(p);
    }
  };
  for (let pi = 0; pi < picks.length; pi++) {
    // 门控尾段只服务「比 A 短」的跨线程候选；证据行没有更短的就整段跳过（同 dedupe 的 minGrams 修剪）。
    if (pi >= topPickCount && prepared.minGrams >= coreGrams.size) break;
    for (const p of prepared.bIndex.get(picks[pi]!) ?? []) {
      consider(p, p.row.threadKey === item.threadKey, pi >= topPickCount);
    }
  }
  for (const p of sameThread) consider(p, true, false);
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
  const why = `判定：指向我「${item.matched.addressee}」+ 动作「${item.matched.action}」+ 时限/交付物「${item.matched.due}」`;
  // 出处太多会把一行撑爆（PERF-1）：最多列 6 个、单条限长，其余用「等 N 处」交代。
  const refsShown = item.mergedRefs.slice(0, 6).map((r) => clip(r, TODO_REF_MAX_CHARS));
  const more = item.mergedRefs.length > refsShown.length ? `等 ${item.mergedRefs.length} 处` : "";
  const refs = refsShown.length > 0 ? `；出处 ${refsShown.join("、")}${more}` : "";
  return `${n}. [${where}] ${item.snippet}（${why}${refs}）`;
}

const TODO_TAIL = "（日程和 alldot 自己的执行任务不算待办。）";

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
 * 「全部完成 / 都完成了」只在 all_done 时出现；任一来源非 ok 时，末尾追加点名句。
 * 条目超过 20 条或超过字符预算时只列一部分，并明说「其余 N 条」。
 */
export function deriveTodoAnswer(input: {
  sources: TodoCollection["sources"];
  open: readonly TodoCandidate[];
  done: readonly TodoCandidate[];
  windowDays: number;
}): { state: TodoCollection["state"]; answer: string } {
  const sourcesOk = input.sources.every((s) => s.status === "ok");
  const bad = badSourceList(input.sources);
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
    const lines = [
      `还剩 ${input.open.length} 条个人待办（最近 ${input.windowDays} 天）：`,
      ...listed.lines,
      ...omittedLine(listed.omitted),
      ...(sourcesOk ? [] : [`注意：${bad}没查成，下面这些只是查到的部分。`]),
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
  return {
    state: "unknown",
    answer: [
      `查到的来源里没有待办，但${bad}没查成，所以我不能说『本来没有』或『都完成了』。`,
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
}
export interface FeishuLikeRow {
  chatId: string;
  chatName: string;
  messageId: string;
  sender: string;
  text: string;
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
}

function mapRows(source: TodoSourceName, items: readonly unknown[]): TodoRawRow[] {
  const out: TodoRawRow[] = [];
  for (const raw of items) {
    const row = raw as Record<string, unknown>;
    if (source === "email") {
      const r = row as unknown as EmailLikeRow;
      const subject = String(r.subject ?? "");
      const from = Array.isArray(r.from) ? r.from.map((v) => String(v)) : [];
      out.push({
        source,
        sourceRef: `email:${r.accountLabel ?? ""}/${r.folder ?? "INBOX"}/uid:${String(r.uid ?? "")}`,
        threadKey: `email:${emailThreadSubject(subject)}`,
        text: subject,
        sender: from[0] ?? "",
        occurredAt: dateToIso(r.date ?? ""),
      });
      continue;
    }
    if (source === "wecom") {
      const r = row as unknown as WecomLikeRow;
      if (r.isSelf === true) continue; // 企微能判「是不是我发的」：自己发的不算别人派给我的活
      out.push({
        source,
        sourceRef: `wecom:${r.conversationId}/${String(r.messageId)}`,
        threadKey: `wecom:${r.conversationId}`,
        text: String(r.text ?? ""),
        sender: String(r.sender ?? ""),
        occurredAt: Number.isFinite(r.sendTime) ? new Date(r.sendTime * 1000).toISOString() : "",
      });
      continue;
    }
    if (source === "feishu") {
      const r = row as unknown as FeishuLikeRow;
      out.push({
        source,
        sourceRef: `feishu:${r.chatId}/${String(r.messageId)}`,
        threadKey: `feishu:${r.chatId}`,
        text: String(r.text ?? ""),
        sender: String(r.sender ?? ""),
        occurredAt: String(r.occurredAt ?? ""),
      });
      continue;
    }
    const r = row as unknown as WechatLikeRow;
    out.push({
      source,
      sourceRef: `wechat:${r.conversationName}#L${String(r.line)}`,
      threadKey: `wechat:${r.conversationName}`,
      text: String(r.text ?? ""),
      sender: String(r.sender ?? ""),
      occurredAt: String(r.occurredAt ?? ""),
    });
  }
  return out;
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
      return {
        source,
        label,
        status: "ok",
        ...(res.detail === undefined ? {} : { detail: res.detail }),
        rows: mapRows(source, res.items),
      };
    } catch (err) {
      return { source, label, status: "failed", detail: err instanceof Error ? err.message : String(err), rows: [] };
    }
  };

  const settled = await Promise.allSettled(SOURCE_ORDER.map((s) => runOne(s)));
  const results: TodoSourceResult[] = settled.map((r, i) =>
    r.status === "fulfilled"
      ? r.value
      : {
          source: SOURCE_ORDER[i]!,
          label: TODO_SOURCE_LABELS[SOURCE_ORDER[i]!],
          status: "failed" as const,
          detail: r.reason instanceof Error ? r.reason.message : String(r.reason),
          rows: [],
        },
  );

  // 窗口内的原始行（完成证据也要在这里面找：窗口外的完成消息看不到 → 保持 open）。
  const allRows: TodoRawRow[] = [];
  for (const res of results) {
    for (const row of res.rows) {
      if (row.occurredAt === "" || row.occurredAt >= sinceIso) allRows.push(row);
    }
  }
  const judged = allRows.map((row) => judgeTodoRow(row)).filter((c): c is TodoCandidate => c !== null);
  const items = dedupeCandidates(judged);
  // 完成证据只可能在含 DONE_RE 的行里：先筛一遍，避免每个待办都全表扫（PERF-1）。
  const doneRows = allRows.filter((r) => isDoneText(r.text));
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
        "查用户的个人待办（邮箱、微信、企业微信、飞书四个来源，最近 7 天）。问个人待办就调它，按它给的口径和措辞答。" +
        "无参数。它会把没查成的来源点名说清；照它说的转述，不要自己推断『本来没有』或『全部完成』。",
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
