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
 *    改文件；alldot 的记忆是 JSONL 结构化条目（kind/scope/confidence），所以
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
const MEMORY_KINDS: readonly MemoryKind[] = ["user", "task", "context"];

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
  const existing =
    input.existingMemories.length > 0
      ? `\n\n## 已有记忆（先对照这份清单，更新已有条目而不是写重复的）\n${input.existingMemories
          .map((entry) => `- [${entry.kind}] ${entry.content.slice(0, 120)}`)
          .join("\n")}\n`
      : "";
  const dialogue = input.userMessages.length > 0
    ? `用户在本次任务里说过的话：\n${input.userMessages.map((m) => `- ${m.slice(0, 300)}`).join("\n")}\n\n`
    : "";
  return [
    `你是记忆提炼器。分析下面这次任务的 ${input.messageCount} 条信息，决定要不要更新持久记忆。`,
    "",
    dialogue,
    `任务意图：${input.taskIntent.slice(0, 300)}`,
    input.success ? "任务结果：成功完成" : `任务结果：失败（${(input.error ?? "").slice(0, 200)}）`,
    input.resultSummary ? `结果摘要：${input.resultSummary.slice(0, 300)}` : "",
    "",
    "规则：",
    "- 只用上面给出的内容做判断，不要试图去验证或进一步调查",
    "- 用户明确说「记住…」「以后…」的立即存为 user 类",
    "- 已经在已有记忆清单里的不要再存",
    "- 没有任何值得存的，只输出 NOTHING_TO_SAVE，不要解释",
    "",
    "有值得存的就输出一个 JSON 数组（不要 markdown 代码块之外的解释）：",
    '[{"kind":"user|task|context","content":"一句话记忆","scope":["触发词"],"confidence":0.8}]',
    existing,
  ].filter(Boolean).join("\n");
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
    out.push({ kind, content, scope, confidence });
  }
  return out;
}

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
  complete: (input: { messages: WorkerMessage[]; tools: unknown[] }) => Promise<{ text: string; usage?: { input_tokens: number; output_tokens: number } }>,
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
  const turn = await complete({ messages: [{ role: "user" as const, content: prompt }], tools: [] });
  const candidates = parseMemoryCandidates(turn.text);
  let added = 0;
  for (const candidate of candidates) {
    // 防重：与已有条目内容规范化后完全相同的不入库（对齐 extraction.ts 的防重清单）
    const normalized = candidate.content.replace(/\s+/g, "").toLowerCase();
    if (existing.some((entry) => entry.content.replace(/\s+/g, "").toLowerCase() === normalized)) continue;
    store.add(candidate.kind, candidate.content, {
      scope: candidate.scope,
      confidence: candidate.confidence,
      source: `llm:${ctx.taskId ?? "auto"}`,
    });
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
 * 返回（合并掉的条目数）；整理结果由 store.replaceAll 落盘。
 */
export function consolidateMemories(entries: readonly MemoryEntry[]): { entries: MemoryEntry[]; merged: number } {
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
    const keep = existing.confidence >= entry.confidence ? existing : entry;
    const scope = [...new Set([...existing.scope, ...entry.scope])];
    byKey.set(key, { ...keep, scope });
  }
  for (const entry of byKey.values()) merged.push(entry);
  merged.sort((a, b) => a.created_at.localeCompare(b.created_at));
  return { entries: merged, merged: mergedCount };
}
