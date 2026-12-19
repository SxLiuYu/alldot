/**
 * src/reply/esp32-query.ts —— 直答通道的「查 ESP32 小智肢体」只读工具。
 *
 * 数据源：xiaozhi_limb.py（18801 语音 sidecar）每 15s 原子写入的状态文件
 * （默认 ~/.allbot/dot/state/xiaozhi.json，可用 env XIAOZHI_STATE_FILE 或构造参数覆盖）。
 * 只读文件，不能给设备发指令；不存语音原文（只有长度/时间/最近错误摘要）。
 * 心跳超过 45s 视为过期（18801 没在跑），返回固定失败文案让模型照实说。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ReplyToolRunner } from "./index.ts";

export const ESP32_QUERY_TOOL_NAME = "query_esp32";
export const ESP32_READONLY_ACTIONS = ["status"] as const;
export const ESP32_HEARTBEAT_STALE_MS = 45_000;
export const ESP32_STALE_FAILURE = "小智查询失败：语音肢体状态文件缺失/过期（确认 18801 是否在跑）。";

const ESP32_QUERY_TOOL_DEF = {
  type: "function",
  function: {
    name: ESP32_QUERY_TOOL_NAME,
    description:
      "查 ESP32 小智语音肢体的只读状态（读 18801 sidecar 写的状态文件，不下发指令、不改设备）：" +
      "是否在线、device_key/session、最近连接/断开时间、最近一轮耗时/回复字数、最近错误、心跳是否过期。",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...ESP32_READONLY_ACTIONS],
          description: "只支持 status",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
};

export interface Esp32QueryOptions {
  /** 状态文件路径（测试注入优先于 env）。 */
  stateFile?: string;
  /** dot 目录（默认 ~/.allbot/dot）；状态文件在其下 state/xiaozhi.json。 */
  dotDir?: string;
  /** 心跳过期阈值（默认 45000ms）。 */
  staleMs?: number;
  now?: () => number;
}

interface XiaozhiState {
  connected?: unknown;
  session_id?: unknown;
  device_key?: unknown;
  connected_at?: unknown;
  disconnected_at?: unknown;
  last_stt_chars?: unknown;
  last_stt_at?: unknown;
  last_reply_chars?: unknown;
  last_turn_ms?: unknown;
  last_error?: unknown;
  heartbeat_at?: unknown;
  pid?: unknown;
}

export function resolveXiaozhiStatePath(opts: Esp32QueryOptions = {}, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (opts.stateFile ?? "").trim();
  if (explicit !== "") return explicit;
  const fromEnv = (env.XIAOZHI_STATE_FILE ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  const dotDir = (opts.dotDir ?? "").trim() !== "" ? opts.dotDir! : join(homedir(), ".allbot", "dot");
  return join(dotDir, "state", "xiaozhi.json");
}

function redact(text: string): string {
  return text
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[已脱敏]")
    .replace(/\b(?:bearer|token|password|passwd|secret|api[_-]?key)\s*[=:]\s*\S+/gi, "[已脱敏]")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[已脱敏]");
}

function asString(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

function asNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function formatTime(v: unknown): string {
  const raw = asString(v);
  if (raw === null) return "无";
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw.slice(0, 40);
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function failure(detail: string): string {
  const clean = redact(detail).replace(/\s+/g, " ").trim();
  return clean === "" ? "小智查询失败：查不到。" : `小智查询失败：${clean.endsWith("。") ? clean : `${clean}。`}`;
}

function formatState(state: XiaozhiState, nowMs: number, heartbeatMs: number): string {
  const connected = state.connected === true;
  const lines: string[] = [];
  lines.push(`小智语音肢体：${connected ? "在线（已连接）" : "未连接（离线）"}`);
  const deviceKey = asString(state.device_key);
  const sessionId = asString(state.session_id);
  lines.push(`设备：${deviceKey ?? "无"}；会话：${sessionId ?? "无"}`);
  lines.push(`最近连接：${formatTime(state.connected_at)}；最近断开：${formatTime(state.disconnected_at)}`);
  const sttChars = asNumber(state.last_stt_chars);
  const sttAt = asString(state.last_stt_at);
  const replyChars = asNumber(state.last_reply_chars);
  const turnMs = asNumber(state.last_turn_ms);
  const parts: string[] = [];
  parts.push(`最近识别字数：${sttChars === null ? "无" : String(Math.trunc(sttChars))}${sttAt === null ? "" : `（${formatTime(sttAt)}）`}`);
  parts.push(`最近回复字数：${replyChars === null ? "无" : String(Math.trunc(replyChars))}`);
  parts.push(`最近一轮耗时：${turnMs === null ? "无" : `${(turnMs / 1000).toFixed(1)} 秒`}`);
  lines.push(parts.join("；"));
  const lastError = asString(state.last_error);
  lines.push(`最近错误：${lastError === null ? "无" : redact(lastError).slice(0, 120)}`);
  const ageSec = Math.max(0, Math.round((nowMs - heartbeatMs) / 1000));
  lines.push(`心跳：${ageSec} 秒前（${formatTime(state.heartbeat_at)}）`);
  return lines.join("\n");
}

export function createEsp32QueryToolRunner(opts: Esp32QueryOptions = {}): ReplyToolRunner {
  const staleMs = opts.staleMs ?? ESP32_HEARTBEAT_STALE_MS;
  const now = opts.now ?? (() => Date.now());

  return {
    tools: [ESP32_QUERY_TOOL_DEF],
    async run(name: string, argumentsJson: string): Promise<string> {
      if (name !== ESP32_QUERY_TOOL_NAME) return `没有这个工具：${name}`;
      let raw: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(argumentsJson === "" ? "{}" : argumentsJson);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return failure("参数要是 JSON 对象。");
        }
        raw = parsed as Record<string, unknown>;
      } catch {
        return failure("参数不是合法 JSON。");
      }
      const action = raw["action"] === undefined ? "status" : typeof raw["action"] === "string" ? raw["action"].trim().toLowerCase() : "";
      if (!(ESP32_READONLY_ACTIONS as readonly string[]).includes(action)) {
        return failure("query_esp32 只读，动作只能是 status。");
      }
      const statePath = resolveXiaozhiStatePath(opts);
      let text: string;
      try {
        text = readFileSync(statePath, "utf8");
      } catch {
        return ESP32_STALE_FAILURE;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
      } catch {
        return failure("语音肢体状态文件读不懂。");
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return failure("语音肢体状态文件格式不对。");
      }
      const state = parsed as XiaozhiState;
      const heartbeatRaw = asString(state.heartbeat_at);
      const heartbeatMs = heartbeatRaw === null ? NaN : Date.parse(heartbeatRaw);
      const nowMs = now();
      if (!Number.isFinite(heartbeatMs) || nowMs - heartbeatMs > staleMs) {
        return ESP32_STALE_FAILURE;
      }
      return redact(formatState(state, nowMs, heartbeatMs));
    },
  };
}
