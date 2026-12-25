/**
 * src/bridge/message-router.ts —— 统一消息入口的判断与分流（命令 → 状态 → 动作/查询 → 直答/建任务）。
 *
 * 直答失败只回一条失败说明；动作类请求由大脑在这里直接建任务（直答失败/未接入也照样建）；
 * 纯对话与数据查询走直答；直答模型回【要办】仍建任务。入站附件（image_key/file_key）
 * 进直答上下文和任务的 source_ref，供飞书手读取/下载/发送。
 */

import {
  REPLY_MAX_INTENT_CHARS,
  REPLY_MAX_MAX_CHARS,
  VOICE_CONVERSATION_MAX_CHARS,
  VOICE_CONVERSATION_TURNS,
  VOICE_VIA,
  cleanVoiceReply,
  isTaskHandoffReply,
  replyErrorMessage,
} from "../reply/index.ts";
import { parseProfileCommand, parseUnifiedCommand } from "./message-commands.ts";
import { handleProfileCommand, handleUnifiedCommand } from "./message-command-handlers.ts";
import {
  ACTION_RE,
  CORRECTION_NOTICE_TEXT,
  CORRECTION_RE,
  PERSONAL_TODO_RE,
  QUERY_RE,
  STATEMENT_NOTICE_TEXT,
  STATUS_RE,
  detectDirectQuestion,
  isDataSourceStatusQuestion,
  isDirectThinkingRequest,
  isPureNegatedAction,
  isReadOnlyDataQuestion,
  looksLikeStatement,
  negatedActionNotice,
} from "./message-intent.ts";
import { DEFAULT_PROFILE } from "../personalize/index.ts";
import { SHARED_CONVERSATION_KEY, isVoiceEntryChannel, voiceConversationKey } from "../conversation/index.ts";
import {
  attachmentNotice,
  buildFallbackNoticeText,
  cleanOutgoingText,
  stripMarkdownForFeishu,
} from "./message-format.ts";
import { statusText } from "./message-tasks.ts";
import type {
  InternalInvoke,
  UnifiedAttachment,
  UnifiedMessageResult,
} from "./message-entry-types.ts";
import { VOICE_TASK_ACK_TEXT } from "./message-entry-types.ts";
import type { ConversationContextStore } from "./message-entry-types.ts";
import type { LedgerDb } from "../ledger/index.ts";
import type { ReplyFn, ReplyOutcome } from "../reply/index.ts";
import { optionalString } from "./message-entry-helpers.ts";

export interface MessageRouterDeps {
  db: () => LedgerDb;
  reply?: ReplyFn;
  conversation?: ConversationContextStore;
  invoke: InternalInvoke;
  /** 当前 persona（名字/头像）；确定性身份问句用名字回，不调模型。 */
  persona?: () => { name: string; avatar?: string } | null;
  now?: () => Date;
  log?: (line: string) => void;
}

export function normalizeAttachments(raw: unknown): UnifiedAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: UnifiedAttachment[] = [];
  for (const item of raw.slice(0, 20)) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const att: UnifiedAttachment = {};
    const type = optionalString(rec["type"]);
    if (type !== undefined) att.type = type;
    const imageKey = optionalString(rec["image_key"]);
    if (imageKey !== undefined) att.image_key = imageKey;
    const fileKey = optionalString(rec["file_key"]);
    if (fileKey !== undefined) att.file_key = fileKey;
    const fileName = optionalString(rec["file_name"]);
    if (fileName !== undefined) att.file_name = fileName;
    if (att.type === undefined && att.image_key === undefined && att.file_key === undefined) continue;
    out.push(att);
  }
  return out;
}

export interface ProcessMessageInput {
  text: string;
  channel: string;
  messageId: string;
  userId?: string;
  sessionId?: string;
  /** 语音端稳定标识；有它时语音近期对话按 channel + endpointId + conversationId 隔离。 */
  endpointId?: string;
  conversationId?: string;
  voiceSessionId?: string;
  voiceDelivery?: string;
  attachments?: UnifiedAttachment[];
}

function sameSelfName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === "charlie" || lower === "charlie";
}

/** 该入口的历史分桶键（2026-12-24 前写入用；共享桶为空时回落读）。 */
function legacyConversationKeys(input: ProcessMessageInput): string[] {
  if (input.endpointId !== undefined && isVoiceEntryChannel(input.channel)) {
    return [voiceConversationKey(input.channel, input.endpointId, input.conversationId)];
  }
  const keys: string[] = [];
  for (const candidate of [input.userId, input.sessionId]) {
    if (candidate !== undefined && candidate !== "" && !keys.includes(candidate)) keys.push(candidate);
  }
  return keys;
}

interface TaskSourceMeta {
  channel: string;
  userId?: string;
  sessionId?: string;
  endpointId?: string;
  conversationId?: string;
  voiceSessionId?: string;
  voiceDelivery?: string;
  attachments: UnifiedAttachment[];
}

/** source_ref 带用户/会话键：任务侧据此读同一份共享近期对话（src/conversation）；
 * 语音入口带 endpoint_id/conversation_id/voice_delivery，任务结果由出口回投到对应端点。
 * 附件把飞书 image_key/file_key 带给任务侧，工人可用飞书手读取/下载/发送。 */
function buildTaskSourceRef(meta: TaskSourceMeta): Record<string, unknown> {
  const sourceRef: Record<string, unknown> = { via: "dot-bridge", channel: meta.channel };
  if (meta.userId !== undefined) sourceRef.user_id = meta.userId;
  if (meta.sessionId !== undefined) sourceRef.session_id = meta.sessionId;
  if (meta.endpointId !== undefined) sourceRef.endpoint_id = meta.endpointId;
  if (meta.conversationId !== undefined) sourceRef.conversation_id = meta.conversationId;
  if (meta.voiceSessionId !== undefined) sourceRef.voice_session_id = meta.voiceSessionId;
  if (meta.voiceDelivery !== undefined) sourceRef.voice_delivery = meta.voiceDelivery;
  if (meta.attachments.length > 0) sourceRef.attachments = meta.attachments;
  return sourceRef;
}

export function createMessageRouter(deps: MessageRouterDeps): {
  processMessage: (input: ProcessMessageInput) => Promise<UnifiedMessageResult>;
} {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const commandDeps = { db: deps.db, invoke: deps.invoke, log };

  const answer = (text: string): UnifiedMessageResult => ({
    status: 200,
    body: { ok: true, kind: "answer", text: cleanOutgoingText(text) },
  });
  const command = (text: string): UnifiedMessageResult => ({
    status: 200,
    body: { ok: true, kind: "command", text: cleanOutgoingText(text) },
  });

  const pad = (n: number): string => String(n).padStart(2, "0");
  const weekdayNames = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"] as const;
  const CN_DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"] as const;
  const cnMinute = (m: number): string => {
    if (m < 10) return `零${CN_DIGITS[m]}`;
    if (m === 10) return "十";
    if (m < 20) return `十${CN_DIGITS[m - 10]}`;
    const tens = Math.floor(m / 10);
    const ones = m % 10;
    return `${CN_DIGITS[tens]}十${ones === 0 ? "" : CN_DIGITS[ones]}`;
  };
  /** 语音通道的口语时间：「现在是下午三点三十七」，不读日期和括号。 */
  const spokenTime = (d: Date): string => {
    const h = d.getHours();
    const m = d.getMinutes();
    let period: string;
    let hour: number;
    if (h === 0) {
      period = "凌晨";
      hour = 12;
    } else if (h < 6) {
      period = "凌晨";
      hour = h;
    } else if (h < 9) {
      period = "早上";
      hour = h;
    } else if (h < 12) {
      period = "上午";
      hour = h;
    } else if (h === 12) {
      period = "中午";
      hour = 12;
    } else if (h < 18) {
      period = "下午";
      hour = h - 12;
    } else {
      period = "晚上";
      hour = h - 12;
    }
    const hourText = hour === 10 ? "十" : hour === 11 ? "十一" : hour === 12 ? "十二" : CN_DIGITS[hour];
    return `现在是${period}${hourText}点${m === 0 ? "" : cnMinute(m)}`;
  };
  const personaName = (): string => {
    try {
      const p = deps.persona?.() ?? null;
      const name = p !== null && typeof p.name === "string" ? p.name.trim() : "";
      return name !== "" ? name : DEFAULT_PROFILE.name;
    } catch {
      return DEFAULT_PROFILE.name;
    }
  };
  const identityText = (): string => {
    const name = personaName();
    return sameSelfName(name)
      ? "我是 Charlie，飞书、语音、手机都是同一个大脑、同一本账。"
      : `我是 Charlie，平时也叫 ${name}，飞书、语音、手机都是同一个大脑、同一本账。`;
  };

  /** 动作词要建任务的判断：否定撤销句、整理思路（聊天）、设备只读查询都不建任务。 */
  const wantsActionTask = (text: string): boolean =>
    ACTION_RE.test(text) &&
    !isPureNegatedAction(text) &&
    !isDirectThinkingRequest(text) &&
    !isReadOnlyDataQuestion(text);

  async function createTaskFromText(
    text: string,
    meta: TaskSourceMeta,
  ): Promise<UnifiedMessageResult> {
    const intent = text.replace(/\s+/g, " ").trim().slice(0, 500);
    const sourceRef = buildTaskSourceRef(meta);
    const created = await deps.invoke({ method: "POST", path: "/tasks", body: { intent, source_ref: sourceRef } });
    if (created.status === 201 && created.body.ok === true) {
      const taskId = typeof created.body.task_id === "string" ? created.body.task_id : undefined;
      // 受理回执按入口通道决定：飞书仍静默（结果由出口统一发）；
      // 语音入口同步回一句短确认让用户知道被听见了，任务结果由出口/收件箱按来源投递。
      const ack = VOICE_VIA.has(meta.channel)
        ? { text: VOICE_TASK_ACK_TEXT }
        : { text: "", silent: true as const };
      return {
        status: 200,
        body: {
          ok: true,
          kind: "task",
          ...ack,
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

  async function processMessage(input: ProcessMessageInput): Promise<UnifiedMessageResult> {
    const { text, channel, messageId } = input;
    const attachments = input.attachments ?? [];
    // 共享近期对话（2026-12-24 起所有入口共享一份：哪端说的，其他端下一次对话都能当上下文）。
    // 读：优先共享桶 shared，空时回落该入口的旧分桶键（历史过渡用）；写：一律写共享桶。
    const keys = [SHARED_CONVERSATION_KEY, ...legacyConversationKeys(input)];
    const voiceChannel = VOICE_VIA.has(channel);
    const taskMeta: TaskSourceMeta = {
      channel,
      ...(input.userId === undefined ? {} : { userId: input.userId }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.endpointId === undefined ? {} : { endpointId: input.endpointId }),
      ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
      ...(input.voiceSessionId === undefined ? {} : { voiceSessionId: input.voiceSessionId }),
      ...(input.voiceDelivery === undefined ? {} : { voiceDelivery: input.voiceDelivery }),
      attachments,
    };
    let recentConversation = "";
    if (deps.conversation !== undefined) {
      // 语音通道（2026-12-20 提速）：只读最近 VOICE_CONVERSATION_TURNS 轮、总长上限更小，省 prompt tokens。
      const convLimits = voiceChannel
        ? { turns: VOICE_CONVERSATION_TURNS, maxChars: VOICE_CONVERSATION_MAX_CHARS }
        : undefined;
      for (const key of keys) {
        try {
          const ctx = deps.conversation.context(key, convLimits);
          if (ctx !== "") {
            recentConversation = ctx;
            break;
          }
        } catch (err) {
          log(`读共享近期对话失败（不影响直答）：${String(err).slice(0, 120)}`);
        }
      }
    }

    // 1) 设置/任务/个性化类命令（不建任务）
    const feishuCmd = parseUnifiedCommand(text);
    if (feishuCmd !== null) {
      return command(await handleUnifiedCommand(commandDeps, feishuCmd));
    }
    const profileCmd = parseProfileCommand(text);
    if (profileCmd !== null) {
      return command(await handleProfileCommand(commandDeps, profileCmd, channel));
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

    // 3) 否定/撤销类（「不用提醒了」「别提醒我」「取消提醒」）：明确不建任务，别被动作词「提醒」抓走。
    //    只认纯否定句：夹着别的动作（「别提醒我，取消明天的会议」）仍按原逻辑建任务。
    if (isPureNegatedAction(text) && !QUERY_RE.test(text)) {
      return answer(negatedActionNotice(text));
    }
    // 4) 纠正语 / 纯告知短路（旧入口的防误建任务护栏）
    if (CORRECTION_RE.test(text) && !ACTION_RE.test(text) && !QUERY_RE.test(text)) {
      return answer(CORRECTION_NOTICE_TEXT);
    }
    if (!ACTION_RE.test(text) && !QUERY_RE.test(text) && looksLikeStatement(text)) {
      return answer(STATEMENT_NOTICE_TEXT);
    }

    // 5) 动作类请求：旧入口按动手词直接建任务（「帮我发邮件给老板」这类不先浪费一次直答）。
    //    「帮我整理一下思路」是聊天/梳理，仍走直答；设备只读查询（查电脑/蓝牙/局域网/手机/小智）
    //    即使带「发我」「发」也走直答只读工具，不建任务。
    if (wantsActionTask(text)) {
      return createTaskFromText(text, taskMeta);
    }

    // 6) 确定性问句（时间/日期/星期/身份）：整句只问这一件事就短路直答，不调模型、不建任务。
    //      复合句（夹带日程/手机状态/动作）由 detectDirectQuestion 返回 null，照常走下面的直答/工具。
    const directKind = detectDirectQuestion(text);
    if (directKind !== null) {
      const current = now();
      const dateStr = `${current.getFullYear()}-${pad(current.getMonth() + 1)}-${pad(current.getDate())}`;
      const timeStr = `${pad(current.getHours())}:${pad(current.getMinutes())}`;
      const weekday = weekdayNames[current.getDay()] ?? "星期日";
      if (directKind === "time") {
        return answer(VOICE_VIA.has(channel) ? `${spokenTime(current)}。` : `现在是 ${dateStr} ${timeStr}（本地时间）。`);
      }
      if (directKind === "date") return answer(`今天是 ${dateStr}，${weekday}。`);
      if (directKind === "weekday") return answer(`今天是${weekday}。`);
      return answer(identityText());
    }

    // 7) 直答（可调只读手）；失败只给一条失败说明，不建任务
    if (deps.reply === undefined) {
      return answer(replyErrorMessage("reply_not_wired"));
    }
    const current = now();
    const nowLine = `现在是 ${current.getFullYear()}-${pad(current.getMonth() + 1)}-${pad(current.getDate())} ${pad(current.getHours())}:${pad(current.getMinutes())}（本地时间）。`;
    const via = /^[a-z0-9_-]{1,32}$/.test(channel) ? channel : "messages";
    const attachmentNote = attachmentNotice(attachments);
    let outcome: ReplyOutcome;
    try {
      outcome = await deps.reply({
        intent: text.slice(0, REPLY_MAX_INTENT_CHARS),
        maxChars: REPLY_MAX_MAX_CHARS,
        via,
        messageId,
        context: [nowLine, recentConversation, attachmentNote].filter((s) => s !== "").join("\n\n"),
      });
    } catch (err) {
      log(`直答异常：${String(err).slice(0, 160)}`);
      if (wantsActionTask(text)) {
        return createTaskFromText(text, taskMeta);
      }
      return answer(buildFallbackNoticeText({}));
    }
    if (!outcome.ok) {
      log(`直答未成功 error=${outcome.error} status=${outcome.status}`);
      if (wantsActionTask(text)) {
        return createTaskFromText(text, taskMeta);
      }
      return answer(buildFallbackNoticeText(outcome));
    }
    const replyText = outcome.reply.trim();
    // 8) 直答模型识别出要动手办的事（【要办】）才建任务；允许最前面带一小段说明。
    if (isTaskHandoffReply(replyText)) {
      return createTaskFromText(text, taskMeta);
    }
    const answerText = stripMarkdownForFeishu(replyText);
    // 语音通道（ESP32 / OpenSky）：不读表情/括号报错原文，超长按句界截断。
    const spokenText = voiceChannel ? cleanVoiceReply(answerText) : answerText;
    // 成功的直答记一轮共享近期对话（直答与任务都能再读到）；写失败不影响回复。
    if (deps.conversation !== undefined) {
      try {
        deps.conversation.append(SHARED_CONVERSATION_KEY, text, spokenText);
      } catch (err) {
        log(`写共享近期对话失败（不影响回复）：${String(err).slice(0, 120)}`);
      }
    }
    return answer(spokenText);
  }

  return { processMessage };
}
