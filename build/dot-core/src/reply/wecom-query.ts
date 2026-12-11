/**
 * src/reply/wecom-query.ts —— 给只回答通道挂的「查企微消息」只读工具。
 *
 * 数据源与 hands/wecom.ts 完全同一套（本地解密 SQLite 快照，node:sqlite 只读打开），
 * 但这里**只读**：
 *   - 动作只有 status/chats/read/history/search（= WECOM_READONLY_ACTIONS 去掉 refresh）；
 *   - send / refresh 不在工具定义里，模型叫了也拒——写操作照旧走工人任务 + 审批；
 *   - 快照可能滞后：结果里如实说「滞后约 N 分钟」，不假装实时，也不在这里自动刷新。
 *
 * run 永不抛：参数不对 / 库读失败一律折成「企微查询失败：…」回喂，让模型照实说查不到。
 */

import { statSync } from "node:fs";

import type { ReplyToolRunner } from "./index.ts";
import {
  filterWecomParams,
  fmtTime,
  listConversations,
  normalizeWecomAction,
  readMessages,
  resolveConversation,
  searchMessages,
  statusText,
  validateWecomRequest,
  wecomStaleness,
  type WecomAction,
  type WecomPaths,
} from "../hands/wecom.ts";

export const WECOM_QUERY_TOOL_NAME = "query_wecom";

/** 只回答通道允许的动作：WECOM_READONLY_ACTIONS 去掉 refresh（刷新会写本地副本，直答不带）。 */
export const WECOM_QUERY_ACTIONS = ["status", "chats", "read", "history", "search"] as const;

const WECOM_QUERY_TOOL_DEF = {
  type: "function",
  function: {
    name: WECOM_QUERY_TOOL_NAME,
    description:
      "查企业微信的会话和消息（只读本地解密快照，可能滞后；不发消息、不刷新）。" +
      "动作：status=库状态与新旧、chats=会话列表、read=读某会话最近消息、history=按时间读历史、search=按关键词搜。",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...WECOM_QUERY_ACTIONS],
          description: "要做什么：status/chats/read/history/search",
        },
        name: { type: "string", description: "会话名（read/history 要它或 conversation_id；search 可选）" },
        conversation_id: { type: "string", description: "会话 id（会话名对不上时用）" },
        keyword: { type: "string", description: "search 必填：要找的词" },
        days: { type: "number", description: "search 搜最近几天，默认 30" },
        limit: { type: "number", description: "条数上限：chats 默认 50、read 默认 30、history 默认 200" },
        since: { type: "string", description: "起始时间：秒时间戳或 2026-12-11 10:00 这类日期串" },
        until: { type: "string", description: "截止时间，写法同 since" },
      },
      required: ["action"],
    },
  },
};

export interface WecomQueryToolOptions {
  paths: WecomPaths;
  /** 配置里的 wecom 总开关；显式 false 就不挂（与工人手一致）。 */
  enabled?: boolean;
}

function dbAvailable(paths: WecomPaths): boolean {
  try {
    return statSync(paths.dbPath).isFile();
  } catch {
    return false;
  }
}

function intParam(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 依赖（开关开 + 解密库在）不满足返回 undefined：接线按「谁齐挂谁」聚合。 */
export function createWecomQueryToolRunner(opts: WecomQueryToolOptions): ReplyToolRunner | undefined {
  if (opts.enabled === false) return undefined;
  const paths = opts.paths;
  if (!dbAvailable(paths)) return undefined;

  function staleNote(): string {
    try {
      const st = wecomStaleness(paths);
      if (!st.stale) return "";
      return `\n（本地快照滞后约 ${Math.max(1, Math.round(st.lagSec / 60))} 分钟；直答工具只读不刷新，要最新得让工人刷一次）`;
    } catch {
      return "";
    }
  }

  function query(action: WecomAction, raw: Record<string, unknown>): string {
    const params = filterWecomParams(action, raw);
    const bad = validateWecomRequest(action, params);
    if (bad !== null) return `企微查询失败：${bad.text}`;
    if (action === "status") return statusText(paths);

    const conversations = listConversations(paths);
    if (action === "chats") {
      const limit = intParam(params["limit"], 50);
      const picked = conversations.slice(0, limit);
      if (picked.length === 0) {
        return "企微会话库为空或不存在（session.db）；只能按 conversation_id 直接读消息。" + staleNote();
      }
      const lines = picked.map((c, i) => `${i + 1}. ${c.name === "" ? `（未命名）${c.id}` : c.name}｜最近 ${fmtTime(c.lastTime)}`);
      return `企业微信会话 ${conversations.length} 个，列出最近 ${picked.length} 个：\n${lines.join("\n")}` + staleNote();
    }

    if (action === "read" || action === "history") {
      const conv = resolveConversation(
        conversations,
        typeof params["name"] === "string" ? params["name"] : undefined,
        typeof params["conversation_id"] === "string" ? params["conversation_id"] : undefined,
      );
      if (conv === null) return "企微查询失败：没有这个会话，先跑 chats 看名字。";
      const text = readMessages(paths, conv, {
        limit: intParam(params["limit"], action === "history" ? 200 : 30),
        ...(typeof params["since"] === "number" ? { since: params["since"] } : {}),
        ...(typeof params["until"] === "number" ? { until: params["until"] } : {}),
      });
      return `「${conv.name === "" ? conv.id : conv.name}」\n${text}` + staleNote();
    }

    // search
    const hasConvHint = params["name"] !== undefined || params["conversation_id"] !== undefined;
    const conv = hasConvHint
      ? resolveConversation(
          conversations,
          typeof params["name"] === "string" ? params["name"] : undefined,
          typeof params["conversation_id"] === "string" ? params["conversation_id"] : undefined,
        )
      : null;
    if (conv === null && hasConvHint) return "企微查询失败：没有这个会话，先跑 chats 看名字。";
    const keyword = String(params["keyword"] ?? "");
    const days = intParam(params["days"], 30);
    const hits = searchMessages(paths, {
      keyword,
      days,
      limit: intParam(params["limit"], 50),
      conv,
      ...(typeof params["since"] === "number" ? { since: params["since"] } : {}),
      ...(typeof params["until"] === "number" ? { until: params["until"] } : {}),
      names: new Map(conversations.map((c) => [c.id, c.name])),
    });
    if (hits.length === 0) return `最近 ${days} 天没有含「${keyword}」的消息` + staleNote();
    const lines = hits.map((h) => {
      const place = h.conversationName === "" ? h.conversationId : h.conversationName;
      return `[${fmtTime(h.sendTime)}] ${place} · ${h.sender}: ${h.text}`;
    });
    return `命中 ${hits.length} 条：\n${lines.join("\n")}` + staleNote();
  }

  return {
    tools: [WECOM_QUERY_TOOL_DEF],
    async run(name: string, argumentsJson: string): Promise<string> {
      if (name !== WECOM_QUERY_TOOL_NAME) return `没有这个工具：${name}`;
      let raw: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(argumentsJson === "" ? "{}" : argumentsJson);
        raw = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
      } catch {
        return "企微查询失败：参数不是合法 JSON。";
      }
      const normalized = normalizeWecomAction(raw["action"]);
      if (normalized === null || !(WECOM_QUERY_ACTIONS as readonly string[]).includes(normalized)) {
        return "企微查询失败：query_wecom 只读，动作只能是 status/chats/read/history/search；发消息或刷新走工人任务。";
      }
      try {
        return query(normalized as WecomAction, raw);
      } catch (err) {
        return `企微查询失败：${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}
