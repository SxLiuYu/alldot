/**
 * src/reply/phone-query.ts —— 直答通道的「查手机」只读工具。
 *
 * 数据源与 hands/phone.ts 同一套：言出 APK 的 Streamable HTTP MCP（USB 默认
 * http://127.0.0.1:8765/mcp，Bearer token 读 phone-mcp-token 文件）。直答不带
 * 任务/账本，所以这里只提供五个只读动作，run 永不抛：没配 token、手机没连上、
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

export const PHONE_QUERY_ACTIONS = ["status", "screen", "apps", "notifications", "calls"] as const;

const PHONE_QUERY_TOOL_DEF = {
  type: "function",
  function: {
    name: PHONE_QUERY_TOOL_NAME,
    description:
      "查手机上的只读数据（通过言出 APK 的电脑连接 MCP，不操作手机）：" +
      "status=设备状态（亮屏/锁屏/解锁/无障碍助手是否可用/远程唤醒解锁许可）、screen=当前屏幕文字（可带 ocr、elements、max_chars）、" +
      "apps=已装应用（可带 query、limit）、notifications=最近通知（可带 limit、since_ms）、calls=通话状态。" +
      "远程唤醒/解锁许可和锁屏凭据是手机本地设置，只影响远程唤醒/解锁，未开启不代表没连上，也不影响只读查询；" +
      "手机没连上、没配令牌或读取失败会如实说查不到。",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...PHONE_QUERY_ACTIONS],
          description: "要做什么：status/screen/apps/notifications/calls",
        },
        ocr: { type: "boolean", description: "screen 时是否在无障碍树不够用时用 OCR，默认 true" },
        elements: { type: "boolean", description: "screen 时是否返回界面元素，默认 false" },
        max_chars: { type: "number", description: "screen 文字上限，200..20000，默认 8000" },
        query: { type: "string", description: "apps 时按应用名或包名过滤（不区分大小写）" },
        limit: { type: "number", description: "apps 默认 200（1..500）；notifications 默认 20（1..50）" },
        since_ms: { type: "number", description: "notifications 只看这个毫秒时间戳之后（含）的" },
      },
      required: ["action"],
      additionalProperties: false,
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
        return "手机查询失败：query_phone 只读，动作只能是 status/screen/apps/notifications/calls。";
      }
      try {
        return await query(action, raw);
      } catch (err) {
        return `手机查询失败：${phoneMcp.redact(err instanceof Error ? err.message : String(err))}`;
      }
    },
  };
}
