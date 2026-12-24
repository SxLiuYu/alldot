/**
 * src/bridge/messages.ts —— 大脑统一消息入口（POST /dot/bridge/v1/messages）的编排层。
 *
 * 入口（飞书适配器等肢体）只调一次这里，拿到一条对用户可见的 text 发出去。
 * 本文件只做入参校验、幂等（同一 message_id 只处理一次、重复调用返回同一结果）与组合；
 * 分流判断在 message-router.ts，设置命令处理在 message-command-handlers.ts，
 * 文案在 message-format.ts，幂等落盘在 message-state.ts。
 */

import { createMessageRouter, normalizeAttachments, type ProcessMessageInput } from "./message-router.ts";
import { readState, writeState, STATE_TTL_MS } from "./message-state.ts";
import { bodyRecord, optionalString } from "./message-entry-helpers.ts";
import type {
  InternalInvoke,
  InternalInvokeRequest,
  InternalInvokeResult,
  UnifiedMessageDeps,
  UnifiedMessageResult,
} from "./message-entry-types.ts";

export type {
  ConversationContextStore,
  InternalInvoke,
  InternalInvokeRequest,
  InternalInvokeResult,
  UnifiedKind,
  UnifiedMessageBody,
  UnifiedMessageDeps,
} from "./message-entry-types.ts";

export {
  ACTION_RE,
  CORRECTION_NOTICE_TEXT,
  CORRECTION_RE,
  DATA_SOURCE_RE,
  PERSONAL_TODO_RE,
  QUERY_RE,
  SELF_TASK_RE,
  STATEMENT_NOTICE_TEXT,
  STATUS_RE,
} from "./message-intent.ts";
export { stripMarkdownForFeishu, buildFallbackNoticeText } from "./message-format.ts";
export { findTaskByShort, listCancelCandidates } from "./message-tasks.ts";
export { normalizeAttachments } from "./message-router.ts";

interface ParsedMessageBody {
  body: Record<string, unknown>;
  text: string;
  messageId: string;
}

function parseMessageBody(rawBody: unknown):
  | { ok: true; value: ParsedMessageBody }
  | { ok: false; result: UnifiedMessageResult } {
  const body = bodyRecord(rawBody);
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (text === "") {
    return {
      ok: false,
      result: {
        status: 400,
        body: { ok: false, error: "bad_text", message: "text 必填，且要是非空字符串", text: "" },
      },
    };
  }
  const messageId = typeof body.message_id === "string" ? body.message_id.trim() : "";
  if (messageId === "" || messageId.length > 512) {
    return {
      ok: false,
      result: {
        status: 400,
        body: { ok: false, error: "bad_message_id", message: "message_id 必填，且要是非空字符串（≤512 字）", text: "" },
      },
    };
  }
  return { ok: true, value: { body, text, messageId } };
}

function assignDefined<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined) target[key] = value;
}

/**
 * 创建统一消息入口处理器。返回 handle(body) → { status, body }。
 * 幂等：同一 message_id 第二次调用直接返回第一次的响应，不重复调直答/写账本。
 */
export function createUnifiedMessageEntry(deps: UnifiedMessageDeps): {
  handle: (rawBody: unknown) => Promise<UnifiedMessageResult>;
} {
  const log = deps.log ?? (() => {});
  const router = createMessageRouter(deps);
  const inFlight = new Map<string, Promise<UnifiedMessageResult>>();

  async function handle(rawBody: unknown): Promise<UnifiedMessageResult> {
    const parsed = parseMessageBody(rawBody);
    if (!parsed.ok) return parsed.result;
    const { body, text, messageId } = parsed.value;
    const channel = optionalString(body.channel) ?? "feishu";
    const userId = optionalString(body.user_id);
    const sessionId = optionalString(body.session_id);
    const endpointId = optionalString(body.endpoint_id);
    const conversationId = optionalString(body.conversation_id);
    const voiceSessionId = optionalString(body.voice_session_id);
    const deliveryRaw = optionalString(body.voice_delivery)?.toLowerCase();
    const voiceDelivery = deliveryRaw === "inbox" || deliveryRaw === "feishu" ? deliveryRaw : undefined;
    const attachments = normalizeAttachments(body.attachments);

    const cached = readState(deps.statePath, log)[messageId];
    if (cached !== undefined && Date.now() - cached.at < STATE_TTL_MS) {
      return { status: cached.status, body: cached.body };
    }
    const running = inFlight.get(messageId);
    if (running !== undefined) return running;

    const task = (async (): Promise<UnifiedMessageResult> => {
      const input: ProcessMessageInput = { text, channel, messageId };
      assignDefined(input, "userId", userId);
      assignDefined(input, "sessionId", sessionId);
      assignDefined(input, "endpointId", endpointId);
      assignDefined(input, "conversationId", conversationId);
      assignDefined(input, "voiceSessionId", voiceSessionId);
      assignDefined(input, "voiceDelivery", voiceDelivery);
      if (attachments.length > 0) input.attachments = attachments;
      const out = await router.processMessage(input);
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
