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
import type { ReplyToolRunner } from "./index.ts";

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
