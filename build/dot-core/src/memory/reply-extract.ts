/**
 * src/memory/reply-extract.ts —— 直答通道的记忆提炼入口（D9，AC7）。
 *
 * 工人任务结束后的提炼走 `llm-extract.ts` 的 autoExtract（任务上下文）。直答通道
 * （brain_reply）不建任务，原来完全没有产出档案的入口——真账本里 profile 一直是 0 条。
 * 这里补一个**显式注入**的入口：dot-core 只在 `reply.memory_extract_enabled` 为真时
 * 把 `extractFromReply` 的薄包装注入 `ReplyServiceDeps.extract`；不注入 = 今天的行为
 * （既有 reply 测试不会多出一次模型调用）。
 *
 * 口径（与设计包 D9 一致）：
 * - 门控：用户原话命中档案句式或含「记住 / 以后 / 每次」才调模型，其余直接返回（不花 token）；
 * - 只收 profile / user 两类；profile 条要过 `isProfileShaped`（kind=profile 也能过）；
 *   user 条不许 `[禁止]` 开头、source 不落 `^task:` / `^llm:task_`（与 isLongTermPreference 同口径，
 *   它是 MemoryStore 的私有方法，这里按同一口径自己判，不 import）；
 * - 这两类「用户本人」的候选必须带 quote：去掉首尾空白/成对引号后，quote 要能在
 *   本轮 userText 里逐字找到连续子串，否则按 reason=quote 丢掉；出处存进记忆条目的 quote 字段。
 *   来源消息编号（messageId）由调用方（桥路由 ← 飞书入站事件）透传，有就一起存 message_id；
 *   没传（比如旧调用方）只存 quote 与 source，不编编号；其余类（task/context）维持原规则；
 * - 形态不通过的候选要可见：落 `profile_candidate_rejected` 事件，只记原因与 sha256，不记原话；
 * - 每次最多 1 条（取 confidence 最高），source 固定 `reply:<via>`，confidence 0.7；
 * - 冷却查最近一条 `reply_memory_extracted` 事件的 ts（跨重启有效）。用 `scanEventsDesc`
 *   倒序扫：`queryEvents` 是升序窗口，事件一多最近一条不在前 N 条里，冷却会失效
 *   （范围成本 r4 §4 第 9 条）；
 * - 提炼调用的 token 单独记 spend（task_id=NULL、worker_id='bridge-reply-extract'），
 *   不进直答那条 spend；
 * - 任何失败只记日志，不影响直答结果（本函数永不抛）。
 */

import { createHash } from "node:crypto";

import { appendEvent, recordSpend, scanEventsDesc, type LedgerDb } from "../ledger/index.ts";
import {
  buildMemoryExtractionPrompt,
  parseMemoryCandidates,
  type MemoryCandidate,
} from "./llm-extract.ts";
import { isProfileShaped, matchesProfilePattern, type MemoryEntry, type MemoryStore } from "./index.ts";

/** 门控词：用户明确要求「记住/以后/每次」也触发提炼（即使句子不是自我介绍句式）。 */
const EXTRACT_INTENT_RE = /(记住|以后|每次)/;

/** 直答提炼的 worker_id（spend 记账用，与直答那条 'bridge-reply' 分开）。 */
export const REPLY_EXTRACT_WORKER_ID = "bridge-reply-extract";

export type ReplyExtractSkipReason = "gate" | "cooldown" | "nothing";

export interface ReplyExtractResult {
  /** 本次落库的记忆条数（0 或 1）。 */
  extracted: number;
  /** 被形态校验/kind/禁用词挡下的候选条数。 */
  rejected: number;
  /** 没提炼的原因；真正写了记忆时为 null。 */
  skipped: ReplyExtractSkipReason | null;
}

export interface ReplyExtractDeps {
  store: MemoryStore;
  db: LedgerDb;
  /** 一次模型调用：提示词进、正文（与可选 usage）出。失败抛错即可，本函数兜住。 */
  complete: (prompt: string) => Promise<{
    text: string;
    usage?: { input_tokens?: number; output_tokens?: number };
  }>;
  /** 来源通道（如 feishu-ws / api），落进 source 的 `reply:<via>`。 */
  via: string;
  /** 来源消息编号（飞书入站 message_id 一类）；没传就不写 message_id，不编。 */
  messageId?: string;
  userText: string;
  replyText: string;
  cooldownSec: number;
  model?: string;
  now?: () => Date;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 最近一条 `reply_memory_extracted` 事件的时刻（毫秒）；没有或读不了回 null。 */
function lastExtractAtMs(db: LedgerDb): number | null {
  try {
    const hit = scanEventsDesc<number>(db, {
      type: "reply_memory_extracted",
      match: (event) => {
        const at = Date.parse(event.ts);
        return Number.isFinite(at) ? at : null;
      },
    });
    return hit;
  } catch {
    // 扫满上限仍未命中：按「没有事件」处理（最多少提炼一次，不会多花钱）。
    return null;
  }
}

/** user 条的口径：不以 `[禁止]` 开头（与 MemoryStore.isLongTermPreference 同口径）。 */
function isUsableUserCandidate(candidate: MemoryCandidate, source: string): boolean {
  if (candidate.content.startsWith("[禁止]")) return false;
  if (/^task:/.test(source) || /^llm:task_/.test(source)) return false;
  return true;
}

/** 剥掉 quote 外层空白与成对引号（全角/半角都认）；只动首尾，不改内部空白。 */
function unwrapQuote(quote: string): string {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["「", "」"], ["『", "』"], ["“", "”"], ["‘", "’"], ['"', '"'], ["'", "'"],
  ];
  let text = quote.trim();
  for (let changed = true; changed;) {
    changed = false;
    for (const [left, right] of pairs) {
      if (text.length >= left.length + right.length && text.startsWith(left) && text.endsWith(right)) {
        text = text.slice(left.length, text.length - right.length).trim();
        changed = true;
        break;
      }
    }
  }
  return text;
}

/** 用户本人候选的原话出处：quote 必须是本轮 userText 的连续子串；剥壳后的片段落库。 */
function userQuoteOf(candidate: MemoryCandidate, userText: string): string | null {
  const quote = unwrapQuote(candidate.quote);
  return quote !== "" && userText.includes(quote) ? quote : null;
}

/** 造一个候选对应的 MemoryEntry 形状（只用于形态校验，不落盘）。 */
function asEntry(candidate: MemoryCandidate, source: string, nowIsoText: string): MemoryEntry {
  return {
    id: "candidate",
    kind: candidate.kind,
    content: candidate.content,
    scope: candidate.scope,
    confidence: candidate.confidence,
    source,
    created_at: nowIsoText,
  };
}

/**
 * 从一条直答里提炼记忆。永不抛；返回本次提炼结果（测试与日志用）。
 * 门控不中、冷却未到、模型没给可用候选时都不写盘、不记账。
 */
export async function extractFromReply(deps: ReplyExtractDeps): Promise<ReplyExtractResult> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => new Date());
  const source = `reply:${deps.via}`;
  try {
    if (!matchesProfilePattern(deps.userText) && !EXTRACT_INTENT_RE.test(deps.userText)) {
      return { extracted: 0, rejected: 0, skipped: "gate" };
    }
    const nowMs = now().getTime();
    const lastAt = lastExtractAtMs(deps.db);
    if (lastAt !== null && deps.cooldownSec > 0 && nowMs - lastAt < deps.cooldownSec * 1000) {
      return { extracted: 0, rejected: 0, skipped: "cooldown" };
    }

    const prompt = [
      buildMemoryExtractionPrompt({
        existingMemories: deps.store.all(),
        messageCount: 2,
        userMessages: [deps.userText],
        taskIntent: "用户在直答通道里说的一句话",
        resultSummary: deps.replyText.slice(0, 300),
        success: true,
      }),
      "",
      // 档案句式（PROFILE_PATTERNS）全是「我…」，模型写第三人称会被形态校验静默丢掉。
      "档案与偏好一律用第一人称写（「我是…」「我平时…」），不要写「用户是…」。",
    ].join("\n");

    let text = "";
    let usage: { input_tokens?: number; output_tokens?: number } | undefined;
    try {
      const turn = await deps.complete(prompt);
      text = turn.text;
      usage = turn.usage;
    } catch (err) {
      log("warn", `直答记忆提炼：模型调用失败，本次跳过：${err instanceof Error ? err.message : String(err)}`);
      return { extracted: 0, rejected: 0, skipped: "nothing" };
    }

    const candidates = parseMemoryCandidates(text);
    const nowIsoText = now().toISOString();
    const accepted: MemoryCandidate[] = [];
    let rejected = 0;
    for (const candidate of candidates) {
      if (candidate.kind !== "profile" && candidate.kind !== "user") {
        rejected += 1;
        appendEvent(deps.db, {
          type: "profile_candidate_rejected",
          task_id: null,
          payload: { kind: candidate.kind, reason: "kind", content_sha256: sha256(candidate.content) },
        });
        continue;
      }
      if (candidate.kind === "profile") {
        if (!isProfileShaped(asEntry(candidate, source, nowIsoText))) {
          rejected += 1;
          appendEvent(deps.db, {
            type: "profile_candidate_rejected",
            task_id: null,
            payload: { kind: candidate.kind, reason: "shape", content_sha256: sha256(candidate.content) },
          });
          continue;
        }
      } else if (!isUsableUserCandidate(candidate, source)) {
        rejected += 1;
        appendEvent(deps.db, {
          type: "profile_candidate_rejected",
          task_id: null,
          payload: { kind: candidate.kind, reason: "prohibition", content_sha256: sha256(candidate.content) },
        });
        continue;
      }
      if ((candidate.kind === "user" || candidate.kind === "profile") && userQuoteOf(candidate, deps.userText) === null) {
        rejected += 1;
        appendEvent(deps.db, {
          type: "profile_candidate_rejected",
          task_id: null,
          payload: { kind: candidate.kind, reason: "quote", content_sha256: sha256(candidate.content) },
        });
        continue;
      }
      accepted.push(candidate);
    }

    if (accepted.length === 0) {
      return { extracted: 0, rejected, skipped: "nothing" };
    }
    // 每次最多 1 条：取 confidence 最高（并列取解析顺序靠前的）。
    const best = accepted.reduce((a, b) => (b.confidence > a.confidence ? b : a));
    const bestQuote = best.kind === "user" || best.kind === "profile" ? userQuoteOf(best, deps.userText) : null;

    deps.store.add(best.kind, best.content, {
      scope: best.scope,
      confidence: 0.7,
      source,
      quote: bestQuote ?? undefined,
      ...(deps.messageId === undefined ? {} : { message_id: deps.messageId }),
    });
    appendEvent(deps.db, {
      type: "reply_memory_extracted",
      task_id: null,
      payload: {
        kind: best.kind,
        content_sha256: sha256(best.content),
        via: deps.via,
        message_id: deps.messageId ?? null,
        model: deps.model ?? null,
      },
    });
    // 提炼的 token 单独记账，不进直答那条 spend（task_id 恒为 NULL）。
    try {
      recordSpend(deps.db, {
        task_id: null,
        worker_id: REPLY_EXTRACT_WORKER_ID,
        model: deps.model ?? null,
        input_tokens: usage?.input_tokens ?? 0,
        output_tokens: usage?.output_tokens ?? 0,
      });
    } catch (err) {
      log("warn", `直答记忆提炼：记 spend 失败：${err instanceof Error ? err.message : String(err)}`);
    }
    return { extracted: 1, rejected, skipped: null };
  } catch (err) {
    log("warn", `直答记忆提炼失败（不影响直答）：${err instanceof Error ? err.message : String(err)}`);
    return { extracted: 0, rejected: 0, skipped: "nothing" };
  }
}
