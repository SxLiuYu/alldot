/**
 * src/bridge/shortcut-routes.ts —— iOS 快捷指令 / Siri 的薄封装（T4）。
 *
 * 只做入参校验、复用现有统一消息入口的字段映射、把 brain_status 压成一行适合朗读的中文。
 * 不新增任务状态、不新增鉴权入口：路由注册在 server.ts 的 token 校验之后。
 */

import { randomUUID } from "node:crypto";

export const SHORTCUT_CHANNEL = "shortcut";
export const SHORTCUT_USER_ID = "ios-shortcut";
/** 快捷指令通道不主动推回任务结果，受理语必须说清在哪看结果。 */
export const SHORTCUT_TASK_ACK_TEXT = "已受理，结果请在言出里查看或用查进度";
const MAX_TEXT_CHARS = 2000;
const MAX_ID_CHARS = 128;
const MAX_SPOKEN_CHARS = 300;

export interface ShortcutAskInput {
  text: string;
  message_id: string;
  conversation_id?: string;
}

export interface ShortcutAskResponse {
  ok: boolean;
  kind?: string;
  text: string;
  spoken: string;
  task_id: string | null;
  error?: string;
  message?: string;
}

export function parseShortcutAsk(body: unknown):
  | { ok: true; value: ShortcutAskInput }
  | { ok: false; response: ShortcutAskResponse } {
  const rec = asRecord(body);
  const text = typeof rec.text === "string" ? rec.text.trim() : "";
  if (text === "" || text.length > MAX_TEXT_CHARS) {
    return {
      ok: false,
      response: errorResponse("bad_text", `text 必填，且要是 1~${MAX_TEXT_CHARS} 字的字符串`),
    };
  }
  const rawMessageId = typeof rec.message_id === "string" ? rec.message_id.trim() : "";
  if (rawMessageId !== "" && rawMessageId.length > 512) {
    return { ok: false, response: errorResponse("bad_message_id", "message_id 不能超过 512 字") };
  }
  const conversationId = typeof rec.conversation_id === "string" ? rec.conversation_id.trim() : "";
  if (conversationId.length > MAX_ID_CHARS) {
    return { ok: false, response: errorResponse("bad_conversation_id", `conversation_id 不能超过 ${MAX_ID_CHARS} 字`) };
  }
  return {
    ok: true,
    value: {
      text,
      message_id: rawMessageId !== "" ? rawMessageId : `ios-${randomUUID()}`,
      ...(conversationId !== "" ? { conversation_id: conversationId } : {}),
    },
  };
}

/** 生成送进现有 /bridge/v2/messages 的请求体；固定 channel/user_id，不碰 voice_delivery。 */
export function buildShortcutGatewayBody(input: ShortcutAskInput): Record<string, unknown> {
  return {
    text: input.text,
    message_id: input.message_id,
    channel: SHORTCUT_CHANNEL,
    user_id: SHORTCUT_USER_ID,
    ...(input.conversation_id === undefined ? {} : { conversation_id: input.conversation_id }),
  };
}

/** 把统一消息入口的响应映射成快捷指令固定字段（获取 URL 内容 → 朗读 text/spoken）。 */
export function mapShortcutAskResponse(
  status: number,
  body: unknown,
): { status: number; body: ShortcutAskResponse } {
  const rec = asRecord(body);
  if (status >= 200 && status < 300 && rec.ok === true) {
    return successResponse(rec);
  }
  const errCode = typeof rec.error === "string" && rec.error !== "" ? rec.error : "shortcut_failed";
  const message = typeof rec.message === "string" && rec.message !== ""
    ? rec.message
    : (typeof rec.text === "string" && rec.text !== "" ? rec.text : `大脑回了 HTTP ${status}`);
  return { status: status >= 400 && status < 600 ? status : 502, body: errorResponse(errCode, message) };
}

function successResponse(rec: Record<string, unknown>): { status: 200; body: ShortcutAskResponse } {
  const kind = typeof rec.kind === "string" ? rec.kind : "answer";
  const taskId = typeof rec.task_id === "string" && rec.task_id !== "" ? rec.task_id : null;
  const rawText = typeof rec.text === "string" ? rec.text.trim() : "";
  // 任务受理类统一用准确口径，覆盖网关可能回的「收到，办完告诉你」。
  if (kind === "task") {
    return {
      status: 200,
      body: { ok: true, kind, text: SHORTCUT_TASK_ACK_TEXT, spoken: SHORTCUT_TASK_ACK_TEXT, task_id: taskId },
    };
  }
  const text = rawText !== "" ? rawText : (rec.silent === true ? SHORTCUT_TASK_ACK_TEXT : "");
  return {
    status: 200,
    body: { ok: true, kind, text, spoken: text, task_id: taskId },
  };
}

export function parseShortcutStatusTaskId(raw: string | null): string | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (value === "") return null;
  if (value.length > MAX_ID_CHARS) return "__too_long__";
  return value;
}

/** 压成一行中文，供 Siri 直接朗读；不读 JSON、不念任务编号。 */
export function formatShortcutStatus(raw: string, taskId?: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return taskId === undefined ? "现在没有在跑的任务，也没有待批的事。" : "没查到这个任务的进度。";
  if (trimmed.startsWith("{")) {
    const parsed = parseStatusJson(trimmed);
    if (parsed !== null) return parsed;
  }
  return oneLine(trimmed);
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_SPOKEN_CHARS);
}

function parseStatusJson(raw: string): string | null {
  const rec = parseJsonRecord(raw);
  if (rec === null) return null;
  // /bridge/v1/status 的真实键名：card / task.card / cards[] / tasks[].card / tasks[].intent / approvals[].title。
  const card = statusCardLine(rec);
  if (card !== null) return oneLine(card);
  const message = firstString(rec.message);
  if (rec.ok === false && message !== null) return oneLine(message);
  const parts = statusSummaryParts(rec);
  if (parts.length > 0) return oneLine(parts.join("；"));
  return "现在没有在跑的任务，也没有待批的事。";
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return null;
  return obj as Record<string, unknown>;
}

function statusCardLine(rec: Record<string, unknown>): string | null {
  const direct = firstString(rec.card);
  if (direct !== null) return direct;
  const fromTask = firstString(asRecord(rec.task).card);
  if (fromTask !== null) return fromTask;
  const cards = nonEmptyStringCards(rec.cards);
  if (cards.length > 0) return cards.map((c) => oneLine(c)).join("；");
  return firstString(firstRecord(rec.tasks).card);
}

function nonEmptyStringCards(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((c): c is string => typeof c === "string" && c.trim() !== "");
}

function firstRecord(value: unknown): Record<string, unknown> {
  return Array.isArray(value) ? asRecord(value[0]) : {};
}

function statusSummaryParts(rec: Record<string, unknown>): string[] {
  const parts: string[] = [];
  if (Array.isArray(rec.tasks) && rec.tasks.length > 0) {
    parts.push(`${rec.tasks.length} 个任务在跑`);
    const first = firstString(asRecord(rec.tasks[0]).intent);
    if (first !== null) parts.push(`最近一个：${first}`);
  }
  if (Array.isArray(rec.approvals) && rec.approvals.length > 0) {
    parts.push(`${rec.approvals.length} 个待批`);
    const first = firstString(asRecord(rec.approvals[0]).title);
    if (first !== null) parts.push(`先批：${first}`);
  }
  return parts;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function firstString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function errorResponse(error: string, message: string): ShortcutAskResponse {
  return { ok: false, error, message, text: message, spoken: message, task_id: null };
}
