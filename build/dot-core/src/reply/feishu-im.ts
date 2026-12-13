/**
 * src/reply/feishu-im.ts —— 给只回答通道挂的「查飞书群消息」只读工具。
 *
 * 对应 hands/feishu.ts 的只读消息动作（FEISHU_READONLY_ACTIONS 里的 chats / messages）：
 *   ① GET /open-apis/im/v1/chats                       机器人能看到的群/会话
 *   ② GET /open-apis/im/v1/messages?container_id_type=chat&container_id=<chat_id>
 *      读某个群的最近消息（先 chats 拿 chat_id；时间窗默认最近 24 小时）
 * 全程不写飞书任何东西；create / cancel 不在工具定义里。
 *
 * run 永不抛：失败折成「飞书消息查询失败：…」回喂，让模型照实说取不到。
 */

import type { FeishuCreds } from "../hands/feishu.ts";
import type { ReplyToolRunner, SourceFetch } from "./index.ts";

export const FEISHU_IM_TOOL_NAME = "query_feishu_im";

const FEISHU_IM_TOOL_DEF = {
  type: "function",
  function: {
    name: FEISHU_IM_TOOL_NAME,
    description:
      "查飞书机器人能看到的群和群里最近的消息（只读，不发消息）。" +
      "chats=群/会话列表；messages=读某个群的消息（要 chat_id，先跑 chats）。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["chats", "messages"], description: "chats/messages" },
        chat_id: { type: "string", description: "messages 必填：群的 chat_id（chats 里拿）" },
        time_min: { type: "string", description: "messages 起始时间，默认 24 小时前；如 2026-12-11 09:00" },
        time_max: { type: "string", description: "messages 截止时间，默认现在" },
        page_size: { type: "number", description: "条数，messages 默认 50" },
      },
      required: ["action"],
    },
  },
};

export interface FeishuImToolOptions {
  /** 凭据；null 返回 undefined（接线按「谁齐挂谁」聚合）。 */
  creds: FeishuCreds | null;
  /** 测试用：替掉 fetch。 */
  fetchImpl?: typeof fetch;
  /** 测试用：固定「现在」（messages 默认时间窗）。 */
  now?: () => Date;
  timeoutMs?: number;
}

function baseUrl(creds: FeishuCreds): string {
  return creds.domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** 消息正文：text 解析出纯文本；其它类型只给中文占位，绝不把原始 JSON 贴给模型。 */
function messageText(msgType: string, content: unknown): string {
  if (msgType === "text" && typeof content === "string") {
    try {
      const parsed = JSON.parse(content) as { text?: unknown };
      if (typeof parsed.text === "string") return parsed.text;
    } catch {
      // 不是 JSON 就退回占位
    }
  }
  const table: Record<string, string> = {
    image: "[图片]",
    file: "[文件]",
    audio: "[语音]",
    media: "[视频]",
    video: "[视频]",
    interactive: "[卡片]",
  };
  return table[msgType] ?? `[${msgType || "消息"}]`;
}

/** 毫秒字符串（飞书 create_time）翻成本地可读时间。 */
function msTimeText(value: unknown): string {
  const raw = typeof value === "number" || typeof value === "string" ? textOf(String(value)) : undefined;
  if (raw !== undefined && /^\d+$/.test(raw)) {
    return new Date(Number(raw)).toLocaleString("zh-CN", { hour12: false });
  }
  return "?";
}

/** 认 ISO 带时区、也认「2026-12-11 09:00」；返回 unix 秒，认不出来返回 null。 */
function parseWhen(value: unknown): number | null {
  const raw = textOf(value);
  if (raw === undefined) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw) ? raw.replace(" ", "T") : raw;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/**
 * 飞书 tenant token + GET 的公共实现（D12 抽出来给工具与结构化取数共用：
 * 同一份凭据、同一套换 token/错误口径，不再各抄一份）。
 */
export function makeFeishuImApi(
  creds: FeishuCreds,
  doFetch: typeof fetch,
  timeoutMs = 15_000,
): <T>(path: string) => Promise<T> {
  let token: { value: string; at: number } | null = null;
  return async function api<T>(path: string): Promise<T> {
    if (token === null || Date.now() - token.at > 100 * 60 * 1000) {
      const res = await doFetch(`${baseUrl(creds)}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ app_id: creds.appId, app_secret: creds.appSecret }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const j = (await res.json()) as { code?: number; msg?: string; tenant_access_token?: string };
      if (typeof j.tenant_access_token !== "string" || j.tenant_access_token === "") {
        throw new Error(`换飞书 token 失败：${j.code ?? "?"} ${j.msg ?? ""}`.trim());
      }
      token = { value: j.tenant_access_token, at: Date.now() };
    }
    const res = await doFetch(`${baseUrl(creds)}/open-apis${path}`, {
      method: "GET",
      headers: { authorization: `Bearer ${token.value}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = (await res.json()) as { code?: number; msg?: string; data?: unknown };
    if (j.code !== 0) throw new Error(`飞书接口 ${path} 回 ${j.code ?? "?"}：${j.msg ?? ""}`.trim());
    return j.data as T;
  };
}

export function createFeishuImToolRunner(opts: FeishuImToolOptions): ReplyToolRunner | undefined {
  if (opts.creds === null) return undefined;
  // 提到独立常量：下面 api() 等是函数声明（会提升），直接用 opts.creds 收窄不进去。
  const creds: FeishuCreds = opts.creds;
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const now = opts.now ?? (() => new Date());
  const api = makeFeishuImApi(creds, doFetch, timeoutMs);

  async function queryChats(): Promise<string> {
    const data = await api<{ items?: Array<Record<string, unknown>> }>("/im/v1/chats?page_size=100");
    const items = Array.isArray(data?.items) ? data.items : [];
    if (items.length === 0) return "飞书上没有机器人能看到的群/会话。";
    const lines = items.slice(0, 30).map((c) => {
      const name = textOf(c["name"]) ?? "(无名)";
      return `· ${name}（${String(c["chat_id"] ?? "?")}）`;
    });
    return `机器人能看到 ${items.length} 个群/会话：\n${lines.join("\n")}`;
  }

  async function queryMessages(args: Record<string, unknown>): Promise<string> {
    const chatId = textOf(args["chat_id"]) ?? textOf(args["chat"]);
    if (chatId === undefined) throw new Error("messages 要 chat_id（先跑 chats 拿）");
    const end = parseWhen(args["time_max"]) ?? Math.floor(now().getTime() / 1000);
    const start = parseWhen(args["time_min"]) ?? end - 24 * 3600;
    const pageSize = Math.max(1, Math.min(50, Number(args["page_size"] ?? 50) || 50));
    const qs = new URLSearchParams({
      container_id_type: "chat",
      container_id: chatId,
      start_time: String(start),
      end_time: String(end),
      page_size: String(pageSize),
      sort_type: "ByCreateTimeDesc",
    });
    const data = await api<{ items?: Array<Record<string, unknown>> }>(`/im/v1/messages?${qs.toString()}`);
    const items = Array.isArray(data?.items) ? data.items : [];
    const fmt = (sec: number): string => new Date(sec * 1000).toLocaleString("zh-CN", { hour12: false });
    if (items.length === 0) return `这个时间窗（${fmt(start)} → ${fmt(end)}）群里没有消息。`;
    const lines = items.slice(0, 30).map((m) => {
      const msgType = typeof m["msg_type"] === "string" ? m["msg_type"] : "";
      const text = messageText(msgType, asRecord(m["body"])["content"]);
      const sender = asRecord(m["sender"]);
      const who = typeof sender["name"] === "string" ? sender["name"] : String(sender["id"] ?? "?");
      return `· ${who} ${msTimeText(m["create_time"])}：${text.slice(0, 120)}`;
    });
    return `群里 ${items.length} 条消息（${fmt(start)} → ${fmt(end)}）：\n${lines.join("\n")}`;
  }

  return {
    tools: [FEISHU_IM_TOOL_DEF],
    async run(name: string, argumentsJson: string): Promise<string> {
      if (name !== FEISHU_IM_TOOL_NAME) return `没有这个工具：${name}`;
      let args: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(argumentsJson === "" ? "{}" : argumentsJson);
        args = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
      } catch {
        return "飞书消息查询失败：参数不是合法 JSON。";
      }
      const action = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
      if (action !== "chats" && action !== "messages") {
        return "飞书消息查询失败：动作只能是 chats 或 messages。";
      }
      try {
        return action === "chats" ? await queryChats() : await queryMessages(args);
      } catch (err) {
        return `飞书消息查询失败：${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

/** 一条飞书群消息的结构化结果（D12 待办收集用）。 */
export interface FeishuImRawMessage {
  chatId: string;
  chatName: string;
  messageId: string;
  sender: string;
  text: string;
  /** ISO 时间（create_time 是毫秒字符串）。 */
  occurredAt: string;
}

export interface FeishuImFetchOptions {
  /** 凭据；null → not_configured。 */
  creds: FeishuCreds | null;
  /** 测试用：替掉 fetch。 */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** 最多读几个群（默认 10）与每群几条（默认 50，飞书接口上限）。 */
  maxChats?: number;
  perChat?: number;
  /** 起始时间（ISO 或 YYYY-MM-DD）；不给默认窗口 7 天。 */
  since?: string;
  until?: string;
  now?: () => Date;
}

function isoFromMs(value: unknown): string {
  const raw = typeof value === "number" || typeof value === "string" ? String(value).trim() : "";
  if (!/^\d+$/.test(raw)) return "";
  const parsed = Date.parse(new Date(Number(raw)).toISOString());
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
}

/**
 * 结构化取飞书群最近消息（D12）：与 query_feishu_im 同一个 makeFeishuImApi、同一份凭据。
 * 先 /im/v1/chats（page_size 100，取前 maxChats 个），再对每个群读窗口内的消息
 * （ByCreateTimeDesc，page_size 50）。飞书取的是**机器人能看到的群消息**，不是飞书任务/待办 API。
 * 没凭据 → not_configured；接口报错 → failed；调用方（待办收集器）负责超时。
 */
export async function fetchFeishuImRecentMessages(
  opts: FeishuImFetchOptions,
): Promise<SourceFetch<FeishuImRawMessage>> {
  if (opts.creds === null) return { ok: false, status: "not_configured", detail: "没配飞书凭据" };
  const creds: FeishuCreds = opts.creds;
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const now = opts.now ?? (() => new Date());
  const api = makeFeishuImApi(creds, doFetch, timeoutMs);
  const perChat = Math.max(1, Math.min(50, opts.perChat ?? 50));
  const end = parseWhen(opts.until) ?? Math.floor(now().getTime() / 1000);
  const start = parseWhen(opts.since) ?? end - 7 * 24 * 3600;
  try {
    const chatData = await api<{ items?: Array<Record<string, unknown>> }>("/im/v1/chats?page_size=100");
    const chats = Array.isArray(chatData?.items) ? chatData.items.slice(0, Math.max(1, opts.maxChats ?? 10)) : [];
    const items: FeishuImRawMessage[] = [];
    for (const chat of chats) {
      const chatId = String(chat["chat_id"] ?? "").trim();
      if (chatId === "") continue;
      const chatName = textOf(chat["name"]) ?? chatId;
      const qs = new URLSearchParams({
        container_id_type: "chat",
        container_id: chatId,
        start_time: String(start),
        end_time: String(end),
        page_size: String(perChat),
        sort_type: "ByCreateTimeDesc",
      });
      const data = await api<{ items?: Array<Record<string, unknown>> }>(`/im/v1/messages?${qs.toString()}`);
      const rows = Array.isArray(data?.items) ? data.items : [];
      for (const m of rows) {
        const messageId = String(m["message_id"] ?? "").trim();
        if (messageId === "") continue;
        const msgType = typeof m["msg_type"] === "string" ? m["msg_type"] : "";
        const sender = asRecord(m["sender"]);
        const who = typeof sender["name"] === "string" ? sender["name"] : String(sender["id"] ?? "");
        items.push({
          chatId,
          chatName,
          messageId,
          sender: who,
          text: messageText(msgType, asRecord(m["body"])["content"]),
          occurredAt: isoFromMs(m["create_time"]),
        });
      }
    }
    return { ok: true, items };
  } catch (err) {
    return { ok: false, status: "failed", detail: err instanceof Error ? err.message : String(err) };
  }
}
