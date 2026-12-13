/**
 * src/reply/wechat-query.ts —— 给只回答通道挂的「查微信消息」只读工具。
 *
 * 走 wechat-mcp（与 hands/wechat.ts 同一个 HTTP 入口），只开放只读动作：
 *   chats / list / messages / read / history（WECHAT_READONLY_ACTIONS 去掉 status 和 screenshot：
 *   status 实测 150 秒、screenshot 是图，都不适合直答）。
 * open / send / commit 不在工具定义里，叫了也拒——写操作照旧走工人任务 + 审批。
 *
 * 微信读走界面/wxdb，慢（history 冷读 30 秒级），所以这里自带超时（默认 40 秒）：
 * 超了折成「微信查询失败：…」回喂，不让模型干等，也不会把整条直答拖死。
 */

import { McpHttpClient, toolResultText } from "../mcp/client.ts";
import { filterWechatParams, normalizeWechatAction, validateWechatRequest, WECHAT_TOOL_MAP, type WechatAction } from "../hands/wechat.ts";
import type { ReplyToolRunner, SourceFetch } from "./index.ts";

export const WECHAT_QUERY_TOOL_NAME = "query_wechat";

/** 只回答通道允许的动作（只读子集，不含 status/screenshot/open/send/commit）。 */
export const WECHAT_QUERY_ACTIONS = ["chats", "list", "messages", "read", "history"] as const;

/** 单次工具调用上限：history 冷读 30 秒级，给 40 秒余量；超时折文本，不拖死直答。 */
export const WECHAT_QUERY_TIMEOUT_MS = 40_000;

const WECHAT_QUERY_TOOL_DEF = {
  type: "function",
  function: {
    name: WECHAT_QUERY_TOOL_NAME,
    description:
      "查微信的会话和消息（只读，走微信界面读，可能慢十几秒）。" +
      "动作：chats=历史库里的全部会话（第一步先跑它）、list=当前可见会话、messages=当前会话正文、" +
      "read=按名字读某会话、history=按名字读历史（可带 since/until/limit/voice）。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...WECHAT_QUERY_ACTIONS], description: "chats/list/messages/read/history" },
        name: { type: "string", description: "会话名（read/history 必填；先跑 chats 拿名字）" },
        limit: { type: "number", description: "条数上限：read 默认 12、history 默认 200" },
        since: { type: "string", description: "history 起始时间，如 2026-12-01" },
        until: { type: "string", description: "history 截止时间" },
        voice: { type: "number", description: "history 里最多转几条语音成文字（0=只要占位，默认 3）" },
      },
      required: ["action"],
    },
  },
};

export interface WechatQueryToolOptions {
  /** 配置里的 wechat 总开关；显式 false 就不挂。 */
  enabled?: boolean;
  /** wechat-mcp 的 streamable-HTTP 地址；空着不挂（挂了也只会调不动）。 */
  mcpUrl?: string;
  timeoutMs?: number;
  /** 测试用：替掉 MCP 客户端。 */
  client?: McpHttpClient;
}

/** 一条微信消息的结构化结果（D12 待办收集用；原始行文本一起带出）。 */
export interface WechatRawMessage {
  conversationName: string;
  sender: string;
  text: string;
  /** ISO 时间；行里认不出时间就空串。 */
  occurredAt: string;
  /** 该会话里的行号（从 1 起，含认不出的行），sourceRef 用它。 */
  line: number;
}

export interface WechatFetchOptions {
  enabled?: boolean;
  mcpUrl?: string;
  timeoutMs?: number;
  /** 测试用：替掉 MCP 客户端。 */
  client?: McpHttpClient;
  /** 最多读几个会话（默认 5）与每会话几条（默认 40）。 */
  maxChats?: number;
  perChat?: number;
  since?: string;
  until?: string;
}

/** 会话列表的一行：去掉列表标记、`｜最近 …` 后缀与括号里的 id。 */
function parseChatNames(text: string, max: number): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (line === "") continue;
    line = line.replace(/^(?:[-·•*]|\d+[.、)])\s*/, "");
    const name = line.split(/[｜|]/)[0]!.replace(/[（(][^）)]*[）)]\s*$/, "").trim();
    if (name === "" || /^[\d\s.、)]+$/.test(name)) continue;
    if (!out.includes(name)) out.push(name);
    if (out.length >= max) break;
  }
  return out;
}

function isoOf(date: string, time: string): string {
  const t = time.length === 5 ? `${time}:00` : time;
  const parsed = Date.parse(`${date}T${t}`);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
}

/**
 * 认一行消息。wechat-mcp 的真实输出结构未验证（设计 S13），所以只认两种最常见写法：
 *   `[2026-12-11 10:00] 张三: 内容` 与 `张三 2026-12-11 10:00: 内容`。
 * 一行都认不出 → 整个来源按 unparsed 如实说（不冒充「没有待办」）。
 */
function parseMessageLine(line: string): { sender: string; occurredAt: string; text: string } | null {
  const t = line.trim();
  if (t === "") return null;
  const bracket = /^\[?(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\]?\s+([^:：\n]{1,40})[:：]\s*(.*)$/.exec(t);
  if (bracket !== null) {
    return { occurredAt: isoOf(bracket[1]!, bracket[2]!), sender: bracket[3]!.trim(), text: (bracket[4] ?? "").trim() };
  }
  const senderFirst = /^([^:：\n]{1,20})\s+(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*[:：]?\s*(.*)$/.exec(t);
  if (senderFirst !== null) {
    return {
      occurredAt: isoOf(senderFirst[2]!, senderFirst[3]!),
      sender: senderFirst[1]!.trim(),
      text: (senderFirst[4] ?? "").trim(),
    };
  }
  return null;
}

/**
 * 结构化取微信最近消息（D12）：同一个 McpHttpClient、同一个 40s 超时。
 * 先 wx_chats 拿会话名，再对最近 N 个会话各调 wx_history（voice: 0 不转语音）。
 * 开关关/没配地址 → not_configured；某个会话读失败 → failed（不静默少读）；
 * 查到了内容但一行都认不出 → unparsed。调用方（待办收集器）负责超时。
 */
export async function fetchWechatRecentMessages(opts: WechatFetchOptions): Promise<SourceFetch<WechatRawMessage>> {
  if (opts.enabled === false) return { ok: false, status: "not_configured", detail: "微信开关关着" };
  const mcpUrl = typeof opts.mcpUrl === "string" ? opts.mcpUrl.trim() : "";
  if (opts.client === undefined && mcpUrl === "") {
    return { ok: false, status: "not_configured", detail: "没配 wechat-mcp 地址" };
  }
  const client = opts.client ?? new McpHttpClient({ url: mcpUrl, timeoutMs: opts.timeoutMs ?? WECHAT_QUERY_TIMEOUT_MS });
  try {
    const chatsRes = await client.callTool(WECHAT_TOOL_MAP["chats"], {});
    if (!chatsRes.ok) return { ok: false, status: "failed", detail: chatsRes.detail };
    const chatsText = toolResultText(chatsRes.result);
    const names = parseChatNames(chatsText, opts.maxChats ?? 5);
    if (names.length === 0) {
      const raw = chatsText.trim();
      if (raw === "" || /没有|暂无|无会话/.test(raw)) return { ok: true, items: [] };
      return { ok: false, status: "unparsed", detail: "微信会话列表结构认不出" };
    }
    const items: WechatRawMessage[] = [];
    let parsedAny = false;
    let sawContent = false;
    for (const name of names) {
      const params: Record<string, unknown> = { name, limit: opts.perChat ?? 40, voice: 0 };
      if (opts.since !== undefined) params["since"] = opts.since;
      if (opts.until !== undefined) params["until"] = opts.until;
      const res = await client.callTool(WECHAT_TOOL_MAP["history"], params);
      if (!res.ok) {
        return { ok: false, status: "failed", detail: `读会话「${name}」失败：${res.detail}` };
      }
      const text = toolResultText(res.result);
      if (text.trim() !== "") sawContent = true;
      let lineNo = 0;
      for (const line of text.split(/\r?\n/)) {
        if (line.trim() === "") continue;
        lineNo += 1;
        const parsed = parseMessageLine(line);
        if (parsed === null) continue;
        parsedAny = true;
        items.push({
          conversationName: name,
          sender: parsed.sender,
          text: parsed.text,
          occurredAt: parsed.occurredAt,
          line: lineNo,
        });
      }
    }
    if (sawContent && !parsedAny) {
      return { ok: false, status: "unparsed", detail: "微信消息结构认不出（没有可识别的「时间/发送者/正文」行）" };
    }
    return { ok: true, items };
  } catch (err) {
    return { ok: false, status: "failed", detail: err instanceof Error ? err.message : String(err) };
  }
}

/** 依赖（开关开 + 配了服务地址）不满足返回 undefined：接线按「谁齐挂谁」聚合。 */
export function createWechatQueryToolRunner(opts: WechatQueryToolOptions): ReplyToolRunner | undefined {
  if (opts.enabled === false) return undefined;
  const mcpUrl = typeof opts.mcpUrl === "string" ? opts.mcpUrl.trim() : "";
  if (opts.client === undefined && mcpUrl === "") return undefined;
  const client =
    opts.client ??
    new McpHttpClient({ url: mcpUrl, timeoutMs: opts.timeoutMs ?? WECHAT_QUERY_TIMEOUT_MS });

  return {
    tools: [WECHAT_QUERY_TOOL_DEF],
    async run(name: string, argumentsJson: string): Promise<string> {
      if (name !== WECHAT_QUERY_TOOL_NAME) return `没有这个工具：${name}`;
      let raw: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(argumentsJson === "" ? "{}" : argumentsJson);
        raw = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
      } catch {
        return "微信查询失败：参数不是合法 JSON。";
      }
      const normalized = normalizeWechatAction(raw["action"]);
      if (normalized === null || !(WECHAT_QUERY_ACTIONS as readonly string[]).includes(normalized)) {
        return "微信查询失败：query_wechat 只读，动作只能是 chats/list/messages/read/history；发消息走工人任务。";
      }
      const action = normalized as WechatAction;
      const params = filterWechatParams(action, raw);
      const bad = validateWechatRequest(action, params);
      if (bad !== null) return `微信查询失败：${bad.text}`;
      try {
        const res = await client.callTool(WECHAT_TOOL_MAP[action], params);
        if (!res.ok) return `微信查询失败：${res.detail}`;
        const text = toolResultText(res.result);
        return text === "" ? `${action} 完成（微信没回正文）` : text;
      } catch (err) {
        return `微信查询失败：${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}
