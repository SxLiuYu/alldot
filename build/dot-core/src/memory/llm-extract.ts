/**
 * src/memory/llm-extract.ts —— 用模型提炼记忆 + 记忆整理（dream）。
 *
 * 移植自 zai-org/ZCode（Apache-2.0）apps/zcode-cli/packages/core/src/memory：
 * - extraction.ts 的提炼提示词与跳过规则（全部用户消息都太短就不跑提炼；
 *   先对照已有记忆清单防重；没值得存的只回哨兵词）；
 * - dream.ts 的整理时机门槛（24 小时最小间隔 + 10 分钟扫描节流）。
 *
 * 两处适配：
 * 1. ZCode 的记忆是「目录 + markdown 文件 + manifest」，提炼由一个只读子代理
 *    改文件；charlie 的记忆是 JSONL 结构化条目（kind/scope/confidence），所以
 *    提炼产物约定为 JSON 数组，由 parseMemoryCandidates 校验后入库。
 * 2. dream 的整理执行不移植子代理循环，移植它的时机门槛 + 确定性去重合并
 *    （内容规范化后完全相同才合并，保留置信度高的、scope 并集——「宁多勿漏」
 *    的口径不变，只有完全重复才合并）。
 */

import type { MemoryStore, MemoryEntry, MemoryKind } from "./index.ts";
import type { WorkerMessage } from "../dispatch/local-worker.ts";

const NOTHING_TO_SAVE = "NOTHING_TO_SAVE";
/** 比这还短的用户消息不值得提炼（对齐 extraction.ts 的 MINIMUM_USER_WORDS）。 */
const MINIMUM_USER_WORDS = 3;
const CONTENT_MAX_CHARS = 500;
const MEMORY_KINDS: readonly MemoryKind[] = ["user", "task", "context", "profile"];

/**
 * 真矛盾词对（全库扫出来只有这 4 条语义对立，其余是近似重复，交由 normalizeContent 防重）。
 * 每一对是 "先" vs "后" 两个词，取条目正文和已有条目正文各跑一遍。
 */
const CONTRADICTION_PAIRS: ReadonlyArray<[RegExp, RegExp]> = [
  [/先写骨架/, /一次性写(?:出|完)?/], // "先写骨架" vs "一次性写出"
  [/一次性写出整篇|一次性写(?:出|完)?|全程.*(?:一次|直接)|一步到位/, /先写骨架|先建骨架|先搭骨架|先写后补/], // 上一版那条矛盾的翻版
];

/**
 * 「要 X / 不要 X」这类成对偏好：中文 \b 不生效，裸的「要/不要」互对会把
 * 不相干的偏好误标 superseded。这里要求动词+对象一致（都是「用中文」才算矛盾），
 * 避免 scope 只有 1 词交集时把无关条目踢出注入。
 */
const SAME_OBJECT_PAIRS: ReadonlyArray<[RegExp, RegExp]> = [
  // 「别用 / 不要用 / 不用」三种否定开头都认；`\b` 在纯中文前永不匹配，已去掉。
  // 两侧各两个捕获组（动词+对象），areContradictions 取 [2] 做对象比较。
  // 第 2 对（只捕获对象、取 [2] 恒 undefined）已删：pair1 覆盖它的全部形态。
  [/(?:总是|应该|要)?\s*(用|做|写|读|改|发)\s*([^\s，。；、]{2,12})/, /(?:不要|不用|别用)\s*(用|做|写|读|改|发)?\s*([^\s，。；、]{2,12})/],
];

/** 把「不要/别用/禁止…」开头的片段抹掉。SAME_OBJECT_PAIRS 的 left 正则在任意
 *  位置找「动词+对象」，如果不先抹否定，一条「不要读文件内容」会被当成肯定式
 *  「读文件内容」，跟另一条同样是否定的「[禁止] 读文件内容」判成互相矛盾。
 *  2026-12-08 真库里 20 多条假阳性全出自这里（规则提取把一句约束切成两条碎片）。 */
function stripNegation(text: string): string {
  return text.replace(/(?:不要|不用|别用|禁止|不允许|不许)[^\s，。；、]{0,8}/g, "");
}

/** 整条就是禁令（`[禁止] …` / `不要…` / `别…` / `禁止…`）。这类条目的正文里
 *  虽然可能出现「用 practice」这种肯定式片段，但整句是否定，不能当肯定式去跟
 *  另一条禁令比对——两条「不要用X」是同一个意思，不是矛盾。 */
function isProhibition(text: string): boolean {
  return /^(?:\[禁止\]|不要|别|禁止|不许|不允许)/.test(text.trim());
}

/** 两条记忆是否构成真矛盾（同 kind + scope 有交集 + 至少一对矛盾词命中）。 */
function areContradictions(a: MemoryEntry, b: MemoryEntry): boolean {
  if (a.kind !== b.kind) return false;
  // scope 交集 ≥ 1
  const aScope = new Set(a.scope.map((s) => s.toLowerCase()));
  const intersects = b.scope.some((s) => aScope.has(s.toLowerCase()));
  if (!intersects) return false;
  const aContent = a.content;
  const bContent = b.content;
  for (const [left, right] of CONTRADICTION_PAIRS) {
    const aLeft = left.test(aContent);
    const aRight = right.test(aContent);
    const bLeft = left.test(bContent);
    const bRight = right.test(bContent);
    // 两条都同时含左右词（例如都写成「一次性写出整篇，不要先建骨架」）时判不出方向，
    // 不构成矛盾——否则同一说法的两个版本会互相取代。
    if (aLeft && aRight && bLeft && bRight) continue;
    if ((aLeft && bRight) || (bLeft && aRight)) return true;
  }
  // 成对模板：动词+对象相同才算矛盾（用中文 / 不要用中文）。
  for (const [left, right] of SAME_OBJECT_PAIRS) {
    for (const [x, y] of [[aContent, bContent], [bContent, aContent]]) {
      // 整条是禁令的那侧不能当肯定式：`[禁止] 用 practice 读文件` 剥掉开头的
      // 「禁止」后还剩「用 practice」，会被 left 当肯定式，跟另一条「不要用 practice」
      // 撞成矛盾——两条禁令其实是同一个意思。
      if (isProhibition(x)) continue;
      // 先把否定片段抹掉，否则「不要读X」会被 left 当成肯定式「读X」。
      const l = left.exec(stripNegation(x));
      const r = right.exec(y);
      if (l === null || r === null) continue;
      const lo = l[2];
      const ro = r[2];
      if (lo === undefined || ro === undefined) continue;
      // 对象必须全等。原来的包含关系（lo.includes(ro) || ro.includes(lo)）会把
      // 「用中文回复」与「不用回复」当成同一偏好，方向是多踢旧条目（与宁多勿漏相反）。
      // supersedes 虽不删条目，措辞差一个字的偏好不该互相取代。
      if (lo === ro) return true;
    }
  }
  return false;
}

// ── 提炼提示词（extraction.ts 的中文化）──────────────────────────────────────

export function buildMemoryExtractionPrompt(input: {
  existingMemories: readonly MemoryEntry[];
  messageCount: number;
  userMessages: readonly string[];
  taskIntent: string;
  resultSummary?: string;
  success: boolean;
  error?: string;
}): string {
  // 顺序：稳定内容在前（角色行 → 已有记忆清单 → 规则 → 输出格式），易变内容在后
  // （对话 → 任务意图 → 任务结果 → 结果摘要）。前缀缓存只能命中稳定前缀，清单放前面
  // 才吃得到缓存；文案与分段都不变，只换顺序。
  const existing =
    input.existingMemories.length > 0
      ? `## 已有记忆（先对照这份清单，更新已有条目而不是写重复的）\n${input.existingMemories
          .map((entry) => `- [${entry.kind}] ${entry.content.slice(0, 120)}`)
          .join("\n")}`
      : "";
  const dialogue = input.userMessages.length > 0
    ? `用户在本次任务里说过的话：\n${input.userMessages.map((m) => `- ${m.slice(0, 300)}`).join("\n")}\n`
    : "";
  const roleLine = `你是记忆提炼器。分析下面这次任务的 ${input.messageCount} 条信息，决定要不要更新持久记忆。`;
  const rulesBlock = [
    "规则：",
    "- 只用下面给出的内容做判断，不要试图去验证或进一步调查",
    "- 用户明确说「记住…」「以后…」的立即存为 user 类",
    "- 「我是谁 / 住哪 / 用什么设备 / 长期习惯」这类稳定的人物信息存为 profile 类（不是 user）",
    "- 已经在已有记忆清单里的不要再存",
    "- 每条候选都要带 quote：从下面「用户说过的话」里逐字复制的一小段连续原文；挑不到填空字符串 \"\"。不要复制结果摘要或 Charlie 的回话，不要编消息编号、时间或原文里没有的字",
    "- 没有任何值得存的，只输出 NOTHING_TO_SAVE，不要解释",
  ].join("\n");
  const formatBlock = [
    "有值得存的就输出一个 JSON 数组（不要 markdown 代码块之外的解释）：",
    '[{"kind":"user|task|context|profile","content":"一句话记忆","scope":["触发词"],"confidence":0.8,"quote":"用户原话里的连续片段"}]',
  ].join("\n");
  // 易变部分（每次都变）：对话 → 任务意图 → 任务结果 → 结果摘要。放最后，前面的稳定前缀才吃得到缓存。
  const volatileBlock = [
    dialogue,
    `任务意图：${input.taskIntent.slice(0, 300)}`,
    input.success ? "任务结果：成功完成" : `任务结果：失败（${(input.error ?? "").slice(0, 200)}）`,
    input.resultSummary ? `结果摘要：${input.resultSummary.slice(0, 300)}` : "",
  ]
    .filter((line) => line !== "")
    .join("\n");
  const blocks = [roleLine];
  if (existing !== "") blocks.push(existing);
  blocks.push(rulesBlock, formatBlock, volatileBlock);
  return blocks.join("\n\n");
}

/** 全部用户消息都太短（<3 词）就不值得跑提炼（skip: no-user-prose）。 */
export function hasEligibleUserProse(userMessages: readonly string[]): boolean {
  return userMessages.some((message) => {
    const words = message.trim().split(/\s+/).filter(Boolean);
    return words.length >= MINIMUM_USER_WORDS || message.trim().length >= MINIMUM_USER_WORDS;
  });
}

export interface MemoryCandidate {
  kind: MemoryKind;
  content: string;
  scope: string[];
  confidence: number;
  /** 模型从用户原话里逐字复制的连续片段；挑不到为空。直答通道用它校验 user/profile 出处。 */
  quote: string;
}

/** 从模型回复里解析记忆候选：支持 ```json 包裹；非法条目丢弃，不全盘失败。 */
export function parseMemoryCandidates(text: string): MemoryCandidate[] {
  if (text.trim().toUpperCase() === NOTHING_TO_SAVE) return [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = (fenced !== null ? fenced[1] : text).trim();
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start === -1 || end === -1 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: MemoryCandidate[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const kind = typeof record.kind === "string" && (MEMORY_KINDS as readonly string[]).includes(record.kind)
      ? (record.kind as MemoryKind)
      : null;
    const content = typeof record.content === "string" ? record.content.trim().slice(0, CONTENT_MAX_CHARS) : "";
    if (kind === null || content === "") continue;
    const scope = Array.isArray(record.scope)
      ? record.scope.filter((s): s is string => typeof s === "string" && s.trim() !== "").map((s) => s.trim().toLowerCase())
      : [];
    const confidenceRaw = Number(record.confidence);
    const confidence = Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(1, confidenceRaw)) : 0.8;
    const quote = typeof record.quote === "string" ? record.quote.trim().slice(0, 500) : "";
    out.push({ kind, content, scope, confidence, quote });
  }
  return out;
}

/** 强承诺词：说了这些才当长期偏好（对齐 auto-extract.ts 的 EXPLICIT_USER_SPEECH）。 */
const STRONG_COMMIT = /(?:以后|之后|今后|总是|一直|每次|都要|记得|记住|别忘了?)/;

/**
 * 记忆提炼请求的固定会话标识（发给模型池的 `X-Session-Id` 头）。
 * 为什么固定：模型池按这个头做账号粘性，没有它就只能按请求内容哈希，粘不住同一个账号
 * （实测粘住时缓存命中 82.5%，没粘住 5.5%）。提炼提示词的稳定前缀（角色行 + 已有记忆清单
 * + 规则）每次都一样，固定会话标识让请求一直落在同一账号上，才吃得到前缀缓存。
 */
export const MEMORY_EXTRACT_SESSION_ID = "charlie-memory-extract";

export interface LlmExtractContext {
  userMessages: readonly string[];
  taskIntent: string;
  resultSummary?: string;
  success: boolean;
  error?: string;
  taskId?: string;
}

/**
 * 用模型提炼记忆。模型没给出可用候选（含 NOTHING_TO_SAVE）时返回 0，
 * 调用方据此回落规则提取；抛错由调用方兜住。
 */
export async function extractWithModel(
  store: MemoryStore,
  ctx: LlmExtractContext,
  complete: (input: { messages: WorkerMessage[]; tools: unknown[]; sessionId?: string }) => Promise<{ text: string; usage?: { input_tokens: number; output_tokens: number } }>,
  model: string,
): Promise<number> {
  if (!hasEligibleUserProse(ctx.userMessages)) return 0;
  const existing = store.all();
  const prompt = buildMemoryExtractionPrompt({
    existingMemories: existing,
    messageCount: ctx.userMessages.length + 2,
    userMessages: ctx.userMessages,
    taskIntent: ctx.taskIntent,
    resultSummary: ctx.resultSummary,
    success: ctx.success,
    error: ctx.error,
  });
  const turn = await complete({
    messages: [{ role: "user" as const, content: prompt }],
    tools: [],
    sessionId: MEMORY_EXTRACT_SESSION_ID,
  });
  const candidates = parseMemoryCandidates(turn.text);
  let added = 0;
  for (const candidate of candidates) {
    // 防重：与已有条目内容规范化后完全相同的不入库（对齐 extraction.ts 的防重清单）
    const normalized = candidate.content.replace(/\s+/g, "").toLowerCase();
    const dup = existing.find((entry) => entry.content.replace(/\s+/g, "").toLowerCase() === normalized);
    if (dup) continue;
    // 来源是任务、又没有「以后/记住/每次」这类承诺词的 user 候选，压成 task：
    // 它只是这一次任务的要求，不是长期偏好。真库里 13 条 `llm:task_*` 的 user
    // 就是这样误落成偏好的（2026-12-08 查出）。
    const kind: MemoryKind =
      candidate.kind === "user" && ctx.taskId !== undefined && !STRONG_COMMIT.test(candidate.content)
        ? "task"
        : candidate.kind;
    // 矛盾链：同 kind + scope 有交集 + 矛盾词对命中 → 新条 supersedes 旧条，旧条不删。
    const contradictor = existing.find(
      (entry) => entry.kind === kind && areContradictions(entry, {
        id: "", kind, content: candidate.content,
        scope: candidate.scope, confidence: candidate.confidence,
        source: "", created_at: "",
      }),
    );
    const opts: {
      scope?: string[];
      confidence?: number;
      source?: string;
      supersedes?: string;
    } = {
      scope: candidate.scope,
      confidence: candidate.confidence,
      source: `llm:${ctx.taskId ?? "auto"}`,
    };
    if (contradictor) opts.supersedes = contradictor.id;
    store.add(kind, candidate.content, opts);
    added += 1;
  }
  void model;
  return added;
}

// ── 整理（dream.ts 的时机门槛 + 确定性去重）──────────────────────────────────

export const AUTO_CONSOLIDATE_MINIMUM_INTERVAL_MS = 24 * 60 * 60_000;
export const CONSOLIDATE_SCAN_THROTTLE_MS = 10 * 60_000;

export type AutoConsolidateDecision =
  | { decision: "run" }
  | { decision: "skip"; reason: "minimum-interval" | "scan-throttled" };

export function evaluateAutoConsolidateTiming(input: {
  lastConsolidatedAtMs: number;
  lastScanAtMs: number;
  nowMs: number;
}): AutoConsolidateDecision {
  if (input.nowMs - input.lastConsolidatedAtMs < AUTO_CONSOLIDATE_MINIMUM_INTERVAL_MS) {
    return { decision: "skip", reason: "minimum-interval" };
  }
  if (input.nowMs - input.lastScanAtMs < CONSOLIDATE_SCAN_THROTTLE_MS) {
    return { decision: "skip", reason: "scan-throttled" };
  }
  return { decision: "run" };
}

function normalizeContent(content: string): string {
  return content.replace(/\s+/g, "").toLowerCase();
}

/**
 * 确定性整理：内容规范化后完全相同的条目合并为一条——保留置信度最高的正文与
 * 来源，scope 并集，id 取最早那条。「宁多勿漏」口径不变：只有完全重复才合并。
 * 再主动扫一遍矛盾（同 kind + scope 交集 + 矛盾词对 → 较晚那条 supersedes 较早那条），
 * 然后统一把被取代的条目标 status: "superseded"（不删）。
 * 返回（合并掉的条目数 + 标 superseded 的条目数）；整理结果由 store.replaceAll 落盘。
 */
export function consolidateMemories(entries: readonly MemoryEntry[]): {
  entries: MemoryEntry[];
  merged: number;
  supersededCount: number;
} {
  const byKey = new Map<string, MemoryEntry>();
  const merged: MemoryEntry[] = [];
  let mergedCount = 0;
  const sorted = [...entries].sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const entry of sorted) {
    const key = `${entry.kind}:${normalizeContent(entry.content)}`;
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, entry);
      continue;
    }
    mergedCount += 1;
    // content/confidence/source 取置信度高者；id/created_at 取最早那条（existing）。
    const keepConfidence = entry.confidence > existing.confidence ? entry : existing;
    const scope = [...new Set([...existing.scope, ...entry.scope])];
    byKey.set(key, {
      id: existing.id,
      kind: existing.kind,
      content: keepConfidence.content,
      scope,
      confidence: keepConfidence.confidence,
      source: keepConfidence.source,
      created_at: existing.created_at,
      status: existing.status,
      supersedes: existing.supersedes,
      valid_until: existing.valid_until,
      quote: keepConfidence.quote,
    });
  }
  for (const entry of byKey.values()) merged.push(entry);

  // 主动矛盾扫描：supersedes 链只在模型提炼恰好撞上时才有，规则提取写的和历史
  // 条目都没链。这里补一遍确定性扫描：同一 kind、scope 有交集、命中矛盾词对的
  // 两条，较晚那条记 supersedes 指向较早那条（只登记链，status 由下面统一标）。
  // 2026-12-08 真账本：219 条里那条「先写后补 vs 一次性写出整篇」正是这样漏掉的——
  // 两条都是 11-30 模型提炼写的，但矛盾词对是之后才加的，所以从未被标。
  const chrono = [...merged].sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const entry of chrono) {
    if ((entry.status ?? "active") !== "active" || entry.supersedes) continue;
    // 只对长期信念（user/context）做矛盾消解。task 是一次次任务的流水记录，
    // 两条不同任务的「成功完成：…」和「[禁止] …」不是互相矛盾，硬比只会产生噪声
    // ——2026-12-08 真库试跑时 219 条里冒出 20 多条假阳性全出自 task 对 task。
    if (entry.kind !== "user" && entry.kind !== "context") continue;
    const older = chrono.find(
      (o) =>
        o.id !== entry.id &&
        (o.status ?? "active") === "active" &&
        o.created_at < entry.created_at &&
        areContradictions(o, entry),
    );
    if (older !== undefined) entry.supersedes = older.id;
  }

  // 扫 supersedes：存在 supersedes 字段时把被取代条目标成 superseded。
  const idIndex = new Map<string, MemoryEntry>();
  for (const e of merged) idIndex.set(e.id, e);
  let supersededCount = 0;
  for (const e of merged) {
    if (e.supersedes) {
      const target = idIndex.get(e.supersedes);
      if (target && target.status !== "superseded") {
        target.status = "superseded";
        supersededCount += 1;
      }
    }
  }

  merged.sort((a, b) => a.created_at.localeCompare(b.created_at));
  return { entries: merged, merged: mergedCount, supersededCount };
}
