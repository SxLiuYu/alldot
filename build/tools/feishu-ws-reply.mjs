// 飞书直答的会话历史（feishu-ws 的直答上下文，单独成文件是为了能测——feishu-ws.mjs 一 import 就挂长连接）。
//
// D13 / AC2（2026-12-15）：
// - 只对**单聊**（chat_type === "p2p"）累积；群聊不保留历史（群里一句问一句答，不串上下文）；
// - 每个会话只留最近 N 轮「用户原话 + 直答正文」，N 默认 12，`DOT_REPLY_HISTORY_TURNS=0` 关闭；
// - 只存用户原话与直答正文：不存工具原始输出、不存任何凭据、token；
// - 落盘持久化在 feishu-chat-history.mjs（~/.allbot/dot/state/feishu-chat-history.json），
//   重启后同一 chat 能恢复；这里保留纯内存逻辑与序列化/恢复用的纯函数；
// - 总长受 REPLY_MAX_CONTEXT_CHARS（4000）约束，超长从最旧一轮开始丢；
// - Map 上限 200 个 chat_id，超过按最近使用淘汰最旧的（LRU）。
//
// 这里只有可测的纯函数：调用方（feishu-ws.mjs）自己建 Map（或持久化句柄）并传进来。

/** 默认保留轮数（AC2：默认至少 12 轮，可设 0 关闭）。 */
export const REPLY_HISTORY_DEFAULT_TURNS = 12;
/** 上下文总长上限，与 reply/index.ts 的 REPLY_MAX_CONTEXT_CHARS 对齐。 */
export const REPLY_HISTORY_MAX_CONTEXT_CHARS = 4000;
/** 内存里最多记多少个会话（LRU）。 */
export const REPLY_HISTORY_MAX_CHATS = 200;

const HISTORY_HEADER = "最近几轮对话（同一会话，旧的在前）：";

/** 轮数从环境变量取；没设/非法都回默认值，0 表示关闭。 */
function turnsFromEnv(env) {
  const raw = env?.DOT_REPLY_HISTORY_TURNS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return REPLY_HISTORY_DEFAULT_TURNS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return REPLY_HISTORY_DEFAULT_TURNS;
  return n;
}

function resolveTurns(opts) {
  if (opts !== undefined && Number.isInteger(opts.turns)) return opts.turns;
  return turnsFromEnv(opts?.env ?? process.env);
}

/** 轮数解析（供落盘模块复用）：opts.turns 显式值优先，否则读环境变量。 */
export function resolveHistoryTurns(opts = {}) {
  return resolveTurns(opts);
}

/**
 * 记一轮「用户问 + 直答正文」。群聊/空文本/关闭历史时什么都不做，返回 false。
 * opts.turns 覆盖环境变量；opts.maxChats 覆盖会话上限（测试用）。
 */
export function appendHistoryTurn(store, chatId, chatType, userText, replyText, opts = {}) {
  if (chatType !== "p2p") return false;
  const turns = resolveTurns(opts);
  if (turns <= 0) return false;
  const chat = String(chatId ?? "");
  const user = String(userText ?? "").trim();
  const reply = String(replyText ?? "").trim();
  if (chat === "" || user === "" || reply === "") return false;

  const kept = store.get(chat) ?? [];
  kept.push({ user, reply });
  while (kept.length > turns) kept.shift();

  // LRU：先删再插，Map 的插入顺序就是最近使用顺序。
  store.delete(chat);
  store.set(chat, kept);
  const maxChats = Number.isInteger(opts.maxChats) ? opts.maxChats : REPLY_HISTORY_MAX_CHATS;
  while (store.size > maxChats) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
  return true;
}

function render(kept) {
  const lines = [];
  for (const turn of kept) {
    lines.push(`问：${turn.user}`);
    lines.push(`答：${turn.reply}`);
  }
  return lines.join("\n");
}

/** 把若干轮拼成带表头的上下文文本（纯函数，historyContext 与落盘裁剪共用）。 */
export function renderHistoryTurns(turns) {
  return `${HISTORY_HEADER}\n${render(turns)}`;
}

/**
 * 拼出要塞进 context 的历史文本；没有历史/关闭历史时返回空串。
 * 超过总长上限就从最旧一轮开始丢；只剩一轮还超长时保留尾部（最新内容）。
 */
export function historyContext(store, chatId, opts = {}) {
  const turns = resolveTurns(opts);
  if (turns <= 0) return "";
  const chat = String(chatId ?? "");
  const kept = store.get(chat);
  if (kept === undefined || kept.length === 0) return "";
  // LRU touch：读也算用过。
  store.delete(chat);
  store.set(chat, kept);

  const maxChars = Number.isInteger(opts.maxChars) ? opts.maxChars : REPLY_HISTORY_MAX_CONTEXT_CHARS;
  let slice = kept.slice(Math.max(0, kept.length - turns));
  let text = renderHistoryTurns(slice);
  while (text.length > maxChars && slice.length > 1) {
    slice = slice.slice(1);
    text = renderHistoryTurns(slice);
  }
  if (text.length > maxChars) text = text.slice(text.length - maxChars);
  return text;
}

function cleanTurns(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const turn of list) {
    if (turn === null || typeof turn !== "object") continue;
    const user = typeof turn.user === "string" ? turn.user.trim() : "";
    const reply = typeof turn.reply === "string" ? turn.reply.trim() : "";
    if (user === "" || reply === "") continue;
    out.push({ user, reply });
  }
  return out;
}

/** 裁到每会话轮数/总长上限：只留最近 turns 轮，再从最旧一轮开始丢到不超 maxChars。 */
function trimTurns(list, turns, maxChars) {
  let kept = list.slice(Math.max(0, list.length - turns));
  while (kept.length > 1 && renderHistoryTurns(kept).length > maxChars) kept = kept.slice(1);
  return kept.map((t) => ({ user: t.user, reply: t.reply }));
}

/** 落盘版本号；文件结构不对时整份当空。 */
export const REPLY_HISTORY_FILE_VERSION = 1;

/**
 * 把内存 Map 转成可落盘的纯数据：只保留 chatId 与 [{ user, reply }]，
 * 不写工具原始输出、凭据、token。落盘前按轮数/字数/会话数上限裁剪；
 * 关闭历史（turns<=0）时返回 null（调用方不写盘）。
 */
export function serializeHistory(store, opts = {}) {
  const turns = resolveTurns(opts);
  if (turns <= 0) return null;
  const maxChats = Number.isInteger(opts.maxChats) ? opts.maxChats : REPLY_HISTORY_MAX_CHATS;
  const maxChars = Number.isInteger(opts.maxChars) ? opts.maxChars : REPLY_HISTORY_MAX_CONTEXT_CHARS;
  const chats = [];
  for (const [rawChatId, rawTurns] of store) {
    const chatId = String(rawChatId ?? "").trim();
    if (chatId === "") continue;
    const cleaned = cleanTurns(rawTurns);
    if (cleaned.length === 0) continue;
    chats.push({ chatId, turns: trimTurns(cleaned, turns, maxChars) });
  }
  return {
    version: REPLY_HISTORY_FILE_VERSION,
    chats: chats.slice(Math.max(0, chats.length - maxChats)),
  };
}

/**
 * 从落盘数据恢复内存 Map；坏结构/缺字段一律忽略并当空。
 * 恢复时按轮数/字数/会话数上限裁剪（落盘文件即使被手改超限也收得回来）。
 */
export function restoreHistory(value, opts = {}) {
  const store = new Map();
  const turns = resolveTurns(opts);
  if (turns <= 0) return store;
  if (value === null || typeof value !== "object" || !Array.isArray(value.chats)) return store;
  const maxChats = Number.isInteger(opts.maxChats) ? opts.maxChats : REPLY_HISTORY_MAX_CHATS;
  const maxChars = Number.isInteger(opts.maxChars) ? opts.maxChars : REPLY_HISTORY_MAX_CONTEXT_CHARS;
  for (const entry of value.chats) {
    if (entry === null || typeof entry !== "object") continue;
    const chatId = typeof entry.chatId === "string" ? entry.chatId.trim() : "";
    if (chatId === "") continue;
    const cleaned = cleanTurns(entry.turns);
    if (cleaned.length === 0) continue;
    // 重复 chatId 以后一条为准，并保持最近使用在末尾的顺序。
    store.delete(chatId);
    store.set(chatId, trimTurns(cleaned, turns, maxChars));
  }
  while (store.size > maxChats) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
  return store;
}

// ── D12 失败说明与 Markdown 清洗：单一来源在大脑 bridge/message-format.ts ────────
// 这里保留旧的位置参数签名给旧调用方；文案逻辑只维护大脑那一份。
import {
  buildFallbackNoticeText as buildFallbackNoticeFromBrain,
  stripMarkdownForFeishu,
} from "../dot-core/src/bridge/message-format.ts";

export { stripMarkdownForFeishu };

export function buildFallbackNoticeText(failedSources, attemptedSources, todoSources) {
  return buildFallbackNoticeFromBrain({
    failed_sources: failedSources,
    attempted_sources: attemptedSources,
    todo_sources: todoSources,
  });
}
