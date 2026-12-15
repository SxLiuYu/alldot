// 飞书单聊直答历史的落盘持久化（AC2，2026-12-15）。
//
// - 文件默认 ~/.allbot/dot/state/feishu-chat-history.json；
//   DOT_FEISHU_HISTORY_FILE 可覆盖路径（测试/排障注入临时路径，不写用户真实状态文件）。
// - 启动时读盘恢复，重启后同一 chat 能接上历史；只存「用户原话 + 直答正文」，
//   不存工具原始输出、凭据或 token（结构见 feishu-ws-reply.mjs 的 serializeHistory）。
// - 坏 JSON / 读不到 / 结构不对一律当空历史；目录不存在自动建（writeJsonAtomic）；
//   写盘失败只记日志，绝不影响正常回复。
// - 关闭开关（DOT_REPLY_HISTORY_TURNS=0 或 turns:0）时既不读也不写。
// - 继续受每会话 12 轮（默认）、4000 字、200 会话 LRU 约束，读写盘都按上限裁剪。

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { writeJsonAtomic } from "./feishu-atomic-write.mjs";
import {
  appendHistoryTurn,
  historyContext,
  restoreHistory,
  serializeHistory,
} from "./feishu-ws-reply.mjs";

export const CHAT_HISTORY_FILE_NAME = "feishu-chat-history.json";

/** 生产默认路径；env.DOT_FEISHU_HISTORY_FILE 显式给了就用它（测试注入临时路径）。 */
export function resolveChatHistoryPath(env = process.env, homeDir = homedir()) {
  const override = env?.DOT_FEISHU_HISTORY_FILE;
  if (typeof override === "string" && override.trim() !== "") return override.trim();
  return join(homeDir, ".allbot", "dot", "state", CHAT_HISTORY_FILE_NAME);
}

/** 从文件读恢复历史；文件不存在/坏 JSON/结构不对都回空 Map，绝不抛。 */
export function loadChatHistory(filePath, opts = {}) {
  const { log, ...rest } = opts;
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return new Map();
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log?.(`飞书直答历史：文件不是合法 JSON，先当空（${String(err).slice(0, 120)}）`);
    return new Map();
  }
  try {
    return restoreHistory(parsed, rest);
  } catch (err) {
    log?.(`飞书直答历史：文件结构不对，先当空（${String(err).slice(0, 120)}）`);
    return new Map();
  }
}

/** 写盘；失败只记日志返回 false，不抛。关闭历史时返回 false 且不写文件。 */
export function saveChatHistory(filePath, store, opts = {}) {
  const { log, ...rest } = opts;
  let payload;
  try {
    payload = serializeHistory(store, rest);
  } catch (err) {
    log?.(`飞书直答历史：打包失败（${String(err).slice(0, 120)}）`);
    return false;
  }
  if (payload === null) return false;
  try {
    return writeJsonAtomic(filePath, payload, log);
  } catch (err) {
    log?.(`飞书直答历史：写盘失败（${String(err).slice(0, 120)}）`);
    return false;
  }
}

/**
 * 生产用的持久化历史句柄：构造时读盘恢复，append 成功后写盘。
 * 同一进程内共用一个 Map；进程重启后重新读盘，同一 chat 的历史接得上。
 */
export function createChatHistoryStore({ filePath, env = process.env, log } = {}) {
  const path = filePath ?? resolveChatHistoryPath(env);
  const store = loadChatHistory(path, { env, log });
  return {
    path,
    store,
    /** 取某会话的历史上下文（群聊/关闭历史时为空串）。 */
    context(chatId, opts = {}) {
      return historyContext(store, chatId, { env, ...opts });
    },
    /** 记一轮用户原话 + 直答正文；写盘失败不影响返回值与内存历史。 */
    append(chatId, chatType, userText, replyText, opts = {}) {
      const added = appendHistoryTurn(store, chatId, chatType, userText, replyText, { env, ...opts });
      if (added) saveChatHistory(path, store, { env, ...opts, log });
      return added;
    },
  };
}
