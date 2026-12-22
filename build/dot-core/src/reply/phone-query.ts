/**
 * src/reply/phone-query.ts —— 直答通道的「查手机」只读工具。
 *
 * 数据源与 hands/phone.ts 同一套：言出 APK 的 Streamable HTTP MCP（USB 默认
 * http://127.0.0.1:8765/mcp，Bearer token 读 phone-mcp-token 文件）。直答不带
 * 任务/账本，所以这里只提供九个只读动作，run 永不抛：没配 token、手机没连上、
 * MCP 报错都折成「手机查询失败：…」回喂，让模型照实说查不到，不编数据。
 */

import type { ReplyToolRunner } from "./index.ts";
import type { McpTransport } from "../mcp/client.ts";
import { createPhoneMcpClient } from "../phone-mcp.ts";
import {
  PHONE_TOOL_MAP,
  filterPhoneParams,
  formatPhoneSummary,
  normalizePhoneAction,
  type PhoneAction,
} from "../hands/phone.ts";

export const PHONE_QUERY_TOOL_NAME = "query_phone";

export const PHONE_QUERY_ACTIONS = ["status", "device_status", "files", "screen", "apps", "notifications", "notification_history", "app_usage", "calls"] as const;

const PHONE_QUERY_TOOL_DEF = {
  type: "function",
  function: {
    name: PHONE_QUERY_TOOL_NAME,
    description:
      "查手机只读：status（状态）/device_status（电量/内存/存储/网络）/files（共享文件，需 path）/screen/apps/notifications/notification_history（通知历史/时间/包名/关键词，需通知权）/app_usage（使用记录/时间/包名，需授权）/calls；查不到如实说。",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...PHONE_QUERY_ACTIONS],
        },
        ocr: { type: "boolean" },
        elements: { type: "boolean" },
        max_chars: { type: "number" },
        query: { type: "string" },
        path: { type: "string" },
        limit: { type: "number" },
        offset: { type: "number" },
        since_ms: { type: "number" },
        until_ms: { type: "number" },
        package: { type: "string" },
        keyword: { type: "string" },
      },
      required: ["action"],
    },
  },
};

export interface PhoneQueryToolOptions {
  enabled?: boolean;
  mcpUrl?: string;
  tokenFile?: string;
  /** 测试注入：给了就不读 token 文件。 */
  token?: string;
  /** 测试注入：不连真 MCP 服务器。 */
  transport?: McpTransport;
  timeoutMs?: number;
}

function failureText(code: string, detail: string): string {
  const clean = detail.trim();
  return clean === "" || clean === code ? `手机查询失败：${code}` : `手机查询失败：${code}：${clean}`;
}

export function createPhoneQueryToolRunner(opts: PhoneQueryToolOptions = {}): ReplyToolRunner | undefined {
  if (opts.enabled === false) return undefined;
  const mcpUrl = (opts.mcpUrl ?? "").trim();
  if (mcpUrl === "") return undefined;
  const phoneMcp = createPhoneMcpClient({
    mcpUrl,
    tokenFile: opts.tokenFile,
    token: opts.token,
    transport: opts.transport,
    timeoutMs: opts.timeoutMs,
    clientName: "dot-core-phone-query",
  });

  async function query(action: PhoneAction, raw: Record<string, unknown>): Promise<string> {
    const params = filterPhoneParams(action, raw);
    const out = await phoneMcp.call(PHONE_TOOL_MAP[action], params);
    if (!out.ok) return failureText(out.code, phoneMcp.redact(out.detail));
    return phoneMcp.redact(formatPhoneSummary(action, out.data));
  }

  return {
    tools: [PHONE_QUERY_TOOL_DEF],
    async run(name: string, argumentsJson: string): Promise<string> {
      if (name !== PHONE_QUERY_TOOL_NAME) return `没有这个工具：${name}`;
      let raw: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(argumentsJson === "" ? "{}" : argumentsJson);
        raw = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      } catch {
        return "手机查询失败：参数不是合法 JSON。";
      }
      const action = normalizePhoneAction(raw["action"]);
      if (action === null || !(PHONE_QUERY_ACTIONS as readonly string[]).includes(action)) {
        return "手机查询失败：query_phone 只读，动作只能是 status/device_status/files/screen/apps/notifications/notification_history/app_usage/calls。";
      }
      try {
        return await query(action, raw);
      } catch (err) {
        return `手机查询失败：${phoneMcp.redact(err instanceof Error ? err.message : String(err))}`;
      }
    },
  };
}
