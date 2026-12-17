/**
 * src/reply/wechat-query.ts —— 给只回答通道挂的「查微信消息」只读工具。
 *
 * 走 wechat-mcp（与 hands/wechat.ts 同一个 HTTP 入口），只开放本地历史库的只读动作：
 *   chats / history（都走 wxdb 解密库，不切微信桌面）。
 * 界面动作 list/messages/read 和 open/send/commit 不在工具定义里，叫了也拒：
 * 2026-12-17 实测 query_wechat 暴露 read 时，模型反复调 wx_read_conversation
 * （切虚拟桌面失败）把直答拖到 131 秒超时；历史库路径更快也更稳。
 *
 * chats 只回最近 N 个会话摘要（避免 75KB 全量列表把上下文撑到 9 万 token），
 * history 默认 40 条、voice=0（不触发语音转写）。
 * 待办取数走同一个文件里的 fetchWechatRecentMessages：内部 28 秒汇总，给收集器 30 秒留余量。
 */

import { McpHttpClient, toolResultText } from "../mcp/client.ts";
import { filterWechatParams, normalizeWechatAction, validateWechatRequest, WECHAT_TOOL_MAP, type WechatAction } from "../hands/wechat.ts";
import type { ReplyToolRunner, SourceFetch } from "./index.ts";

export const WECHAT_QUERY_TOOL_NAME = "query_wechat";

/** 只回答通道允许的动作（本地历史库只读子集，不含界面动作与写动作）。 */
export const WECHAT_QUERY_ACTIONS = ["chats", "history"] as const;

/** 单次工具调用上限：history 冷读 30 秒级，给 40 秒余量；超时折文本，不拖死直答。 */
export const WECHAT_QUERY_TIMEOUT_MS = 40_000;

/** 待办路径的内部总预算、逐会话保底与单次等待下限（给收集器 30 秒留 2 秒）。 */
const WECHAT_TODO_BUDGET_MS = 28_000;
const WECHAT_TODO_RESERVE_MS = 2_000;
const WECHAT_TODO_MIN_CAP_MS = 1_000;

const WECHAT_QUERY_CHATS_DEFAULT = 15;
const WECHAT_QUERY_CHATS_MAX = 50;
const WECHAT_QUERY_HISTORY_DEFAULT = 40;
const WECHAT_QUERY_HISTORY_MAX = 200;

const WECHAT_QUERY_TOOL_DEF = {
  type: "function",
  function: {
    name: WECHAT_QUERY_TOOL_NAME,
    description:
      "查微信的会话和消息（只读，走本地微信历史库，不切桌面）。" +
      "动作：chats=列出最近会话（默认按最近消息倒序 15 个，可带 limit 1..50；第一步先跑它）、" +
      "history=按名字读该会话历史（要 name；可带 since/until/limit/voice，limit 默认 40、voice 默认 0 不转语音）。" +
      "先 chats 找最近会话，再对要紧的会话调 history。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...WECHAT_QUERY_ACTIONS], description: "chats/history" },
        name: { type: "string", description: "会话名（history 必填；先跑 chats 拿名字）" },
        limit: { type: "number", description: "chats 返回最近会话数（默认 15，最多 50）；history 消息条数（默认 40，最多 200）" },
        since: { type: "string", description: "history 起始时间，如 2026-12-01" },
        until: { type: "string", description: "history 截止时间" },
        voice: { type: "number", description: "history 里最多转几条语音成文字（0=只要占位，默认 0）" },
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
  /** 结构化路径：is_me === true 时为 true；纯文本路径不填。 */
  isMe?: boolean;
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
 * 认一行纯文本消息（兼容旧路径，一字不改）：
 *   `[2026-12-11 10:00] 张三: 内容` 与 `张三 2026-12-11 10:00: 内容`。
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

function cleanText(text: string): string {
  return text.replace(/^\uFEFF/, "").trim();
}

/** 起始日取 UTC 零点与本地零点中更早的一个（堵住「起始日当天早上」的盲区）。 */
function sinceMsOf(since: string | undefined): number | null {
  if (typeof since !== "string") return null;
  const s = since.trim();
  if (s === "") return null;
  const utc = Date.parse(s);
  const local = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00`) : Number.NaN;
  const cands = [utc, local].filter((v) => Number.isFinite(v));
  return cands.length === 0 ? null : Math.min(...cands);
}

/** 会话在列表里记的最后消息时间（毫秒）；没有数字 last_ts 就是 null。 */
interface ChatSelection {
  name: string;
  lastTsMs: number | null;
}

type ChatOutcome =
  | { kind: "ok"; items: WechatRawMessage[] }
  | { kind: "failed"; reason: "call" | "empty" | "unparsed" | "mismatch" | "timeout" };

type ChatsParse =
  | { kind: "empty" }
  | { kind: "unparsed" }
  | { kind: "chats"; chats: ChatSelection[] };

type HistoryParse =
  | { kind: "empty" }
  | { kind: "unparsed" }
  | { kind: "ok"; items: WechatRawMessage[]; maxTsMs: number | null };

type ToolCallResult = Awaited<ReturnType<McpHttpClient["callTool"]>>;
type RaceResult<T> = { kind: "value"; value: T } | { kind: "error"; error: unknown } | { kind: "timeout" };

/** 每次调用都折成结果；定时器在成功/报错后清掉，迟到的拒绝挂 catch 防未处理异常。 */
async function raceCall<T>(p: Promise<T>, ms: number): Promise<RaceResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<RaceResult<T>>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), ms);
  });
  p.catch(() => undefined);
  try {
    return await Promise.race([
      p.then(
        (value) => ({ kind: "value" as const, value }),
        (error: unknown) => ({ kind: "error" as const, error }),
      ),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 会话列表：结构化优先，认不出再走旧纯文本；旧路径的花括号守卫只拦四个单字符名。 */
function parseChatsText(text: string, max: number): ChatsParse {
  if (text === "") return { kind: "empty" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const names = parseChatNames(text, max);
    if (names.some((n) => n === "{" || n === "}" || n === "[" || n === "]")) return { kind: "unparsed" };
    if (names.length === 0) {
      return /没有|暂无|无会话/.test(text) ? { kind: "empty" } : { kind: "unparsed" };
    }
    return { kind: "chats", chats: names.map((name) => ({ name, lastTsMs: null })) };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "unparsed" };
  const rawChats = (parsed as Record<string, unknown>)["chats"];
  if (!Array.isArray(rawChats)) return { kind: "unparsed" };
  if (rawChats.length === 0) return { kind: "empty" };
  const candidates: ChatSelection[] = [];
  for (const raw of rawChats) {
    const c = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const name = typeof c["name"] === "string" ? c["name"].trim() : "";
    if (name === "") continue;
    const last = c["last_ts"];
    const lastTsMs = typeof last === "number" && Number.isFinite(last) ? last * 1000 : null;
    candidates.push({ name, lastTsMs });
  }
  if (candidates.length === 0) return { kind: "unparsed" };
  candidates.sort((a, b) => {
    if (a.lastTsMs === null && b.lastTsMs === null) return 0;
    if (a.lastTsMs === null) return 1;
    if (b.lastTsMs === null) return -1;
    return b.lastTsMs - a.lastTsMs;
  });
  const seen = new Set<string>();
  const chosen: ChatSelection[] = [];
  for (const c of candidates) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    chosen.push(c);
    if (chosen.length >= max) break;
  }
  return { kind: "chats", chats: chosen };
}

function historyTimeOf(ts: unknown, time: unknown): string {
  if (typeof ts === "number" && Number.isFinite(ts)) return new Date(ts * 1000).toISOString();
  if (typeof time === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(time)) {
    const parsed = Date.parse(time.replace(" ", "T"));
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
  }
  return "";
}

function senderOf(senderName: unknown, sender: unknown): string {
  if (typeof senderName === "string" && senderName.trim() !== "") return senderName.trim();
  if (typeof sender === "string" && sender.trim() !== "") return sender.trim();
  return "";
}

/** 单个会话的消息：结构化映射（含 is_me / maxTsMs），认不出再退回旧纯文本路径。 */
function parseHistoryText(text: string, chat: ChatSelection): HistoryParse {
  if (text === "") return { kind: "empty" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const items: WechatRawMessage[] = [];
    let lineNo = 0;
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      lineNo += 1;
      const p = parseMessageLine(line);
      if (p === null) continue;
      items.push({
        conversationName: chat.name,
        sender: p.sender,
        text: p.text,
        occurredAt: p.occurredAt,
        line: lineNo,
      });
    }
    return items.length === 0 ? { kind: "unparsed" } : { kind: "ok", items, maxTsMs: null };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "unparsed" };
  const messages = (parsed as Record<string, unknown>)["messages"];
  if (!Array.isArray(messages)) return { kind: "unparsed" };
  const items: WechatRawMessage[] = [];
  let maxTsMs: number | null = null;
  for (let i = 0; i < messages.length; i += 1) {
    const raw = messages[i];
    const m = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    if (typeof m["ts"] === "number" && Number.isFinite(m["ts"])) {
      const v = m["ts"] * 1000;
      maxTsMs = maxTsMs === null ? v : Math.max(maxTsMs, v);
    }
    if (typeof m["text"] !== "string") continue;
    items.push({
      conversationName: chat.name,
      sender: senderOf(m["sender_name"], m["sender"]),
      text: m["text"].trim(),
      occurredAt: historyTimeOf(m["ts"], m["time"]),
      line: i + 1,
      isMe: m["is_me"] === true,
    });
  }
  if (messages.length > 0 && items.length === 0) return { kind: "unparsed" };
  return { kind: "ok", items, maxTsMs };
}

/** 列表证明起始日范围内有消息，却读不到那条或更新的消息 → 多半是重名读错，判没读成。 */
function matchesChat(parse: Extract<HistoryParse, { kind: "ok" }>, chat: ChatSelection, since: string | undefined): boolean {
  const sinceMs = sinceMsOf(since);
  if (chat.lastTsMs === null || sinceMs === null || chat.lastTsMs < sinceMs) return true;
  return parse.items.length > 0 && parse.maxTsMs !== null && parse.maxTsMs >= chat.lastTsMs;
}

/** 失败说明里的会话名：最多三个，多了补「等 N 个」。 */
function chatNameList(names: readonly string[]): string {
  const shown = names.slice(0, 3).map((n) => `「${n}」`).join("、");
  return names.length > 3 ? `${shown}等 ${names.length} 个` : shown;
}

/** 同步调用一次 MCP；同步抛错也折成 error，不让它越过 race。 */
async function raceCallTool<T>(call: () => Promise<T>, ms: number): Promise<RaceResult<T>> {
  let p: Promise<T>;
  try {
    p = call();
  } catch (error) {
    return { kind: "error", error };
  }
  return raceCall(p, ms);
}

async function readOneChat(
  client: McpHttpClient,
  chat: ChatSelection,
  opts: WechatFetchOptions,
  cap: number,
): Promise<ChatOutcome> {
  const params: Record<string, unknown> = { name: chat.name, limit: opts.perChat ?? 40, voice: 0 };
  if (opts.since !== undefined) params["since"] = opts.since;
  if (opts.until !== undefined) params["until"] = opts.until;
  const raced = await raceCallTool(() => client.callTool(WECHAT_TOOL_MAP["history"], params), cap);
  if (raced.kind === "timeout") return { kind: "failed", reason: "timeout" };
  if (raced.kind === "error") return { kind: "failed", reason: "call" };
  const res = raced.value as ToolCallResult;
  if (!res.ok) return { kind: "failed", reason: "call" };
  const parse = parseHistoryText(cleanText(toolResultText(res.result)), chat);
  if (parse.kind === "empty") return { kind: "failed", reason: "empty" };
  if (parse.kind === "unparsed") return { kind: "failed", reason: "unparsed" };
  if (!matchesChat(parse, chat, opts.since)) return { kind: "failed", reason: "mismatch" };
  return { kind: "ok", items: parse.items };
}

/**
 * 待办来源取数：先 wx_chats 拿会话名，再对选中的会话各调 wx_history。
 * 会话按 last_ts 新到旧、同名只读一次；单个会话失败/慢/对不上只记它自己，已读到的行保留。
 * 内部 28 秒汇总，任何对外 detail 都是固定人话，不拼内部报错、工具名或参数对象。
 */
export async function fetchWechatRecentMessages(opts: WechatFetchOptions): Promise<SourceFetch<WechatRawMessage>> {
  if (opts.enabled === false) return { ok: false, status: "not_configured", detail: "微信开关关着" };
  const mcpUrl = typeof opts.mcpUrl === "string" ? opts.mcpUrl.trim() : "";
  if (opts.client === undefined && mcpUrl === "") {
    return { ok: false, status: "not_configured", detail: "没配 wechat-mcp 地址" };
  }
  const deadline = Date.now() + WECHAT_TODO_BUDGET_MS;
  const client =
    opts.client ??
    new McpHttpClient({
      url: mcpUrl,
      timeoutMs: Math.min(opts.timeoutMs ?? WECHAT_QUERY_TIMEOUT_MS, WECHAT_TODO_BUDGET_MS),
    });
  try {
    const listCap = Math.max(0, deadline - Date.now());
    const listed = await raceCallTool(() => client.callTool(WECHAT_TOOL_MAP["chats"], {}), listCap);
    if (listed.kind === "timeout") return { ok: false, status: "failed", detail: "读取会话列表超时" };
    if (listed.kind === "error") return { ok: false, status: "failed", detail: "读取会话列表失败" };
    const chatsRes = listed.value as ToolCallResult;
    if (!chatsRes.ok) {
      return {
        ok: false,
        status: "failed",
        detail: chatsRes.code === "timeout" ? "读取会话列表超时" : "读取会话列表失败",
      };
    }
    const parsedChats = parseChatsText(cleanText(toolResultText(chatsRes.result)), opts.maxChats ?? 5);
    if (parsedChats.kind === "empty") return { ok: true, items: [] };
    if (parsedChats.kind === "unparsed") {
      return { ok: false, status: "unparsed", detail: "微信会话列表结构认不出" };
    }
    const selected = parsedChats.chats;
    if (selected.length === 0) return { ok: true, items: [] };

    const items: WechatRawMessage[] = [];
    const failedNames: string[] = [];
    const failedReasons: string[] = [];
    let started = 0;
    let succeeded = 0;
    let notStarted = 0;
    for (let i = 0; i < selected.length; i += 1) {
      const chat = selected[i]!;
      const remaining = deadline - Date.now();
      const remainingChats = selected.length - i;
      if (remaining < WECHAT_TODO_MIN_CAP_MS) {
        notStarted = selected.length - i;
        break;
      }
      const cap = Math.max(
        WECHAT_TODO_MIN_CAP_MS,
        remaining - WECHAT_TODO_RESERVE_MS * (remainingChats - 1),
      );
      started += 1;
      try {
        const outcome = await readOneChat(client, chat, opts, cap);
        if (outcome.kind === "ok") {
          succeeded += 1;
          items.push(...outcome.items);
        } else {
          failedNames.push(chat.name);
          failedReasons.push(outcome.reason);
        }
      } catch {
        // 单个会话解析/读取抛错（如 ts 超出 Date 范围）：只记它没读成，前面读到的行照留，继续读其余会话。
        failedNames.push(chat.name);
        failedReasons.push("call");
      }
    }

    const more = notStarted > 0 ? `，另有 ${notStarted} 个会话没来得及读取` : "";
    if (succeeded === 0 && started === 0) {
      return { ok: false, status: "failed", detail: "读取会话列表用了太久，没来得及读会话" };
    }
    if (succeeded === 0) {
      const names = chatNameList(failedNames);
      if (failedReasons.every((r) => r === "unparsed")) {
        return {
          ok: false,
          status: "unparsed",
          detail: `读了 ${started} 个会话，消息结构都认不出：${names}${more}`,
        };
      }
      return {
        ok: false,
        status: "failed",
        detail: `读了 ${started} 个会话，都没读成：${names}${more}`,
      };
    }
    if (failedNames.length > 0 || notStarted > 0) {
      const m = failedNames.length;
      const detail =
        m > 0 && notStarted > 0
          ? `读了 ${started} 个会话，其中 ${m} 个没读成${more}`
          : m > 0
            ? `读了 ${started} 个会话，其中 ${m} 个没读成`
            : `读了 ${started} 个会话${more}`;
      return { ok: true, partial: true, items, detail };
    }
    return { ok: true, items };
  } catch {
    return { ok: false, status: "failed", detail: "读取过程出错" };
  }
}

/** 把 wx_chats 的全量列表压成最近 N 个会话摘要；认不出 JSON 就原样返回。 */
function compactChatsResult(text: string, limit: number): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return text;
  const rawChats = (parsed as Record<string, unknown>)["chats"];
  if (!Array.isArray(rawChats)) return text;
  const items = rawChats
    .map((raw) => {
      const c = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const name = typeof c["name"] === "string" ? c["name"].trim() : "";
      if (name === "") return null;
      const last = typeof c["last_ts"] === "number" && Number.isFinite(c["last_ts"]) ? c["last_ts"] : 0;
      const count = typeof c["count"] === "number" && Number.isFinite(c["count"]) ? c["count"] : 0;
      return { name, last_ts: last, count };
    })
    .filter((x): x is { name: string; last_ts: number; count: number } => x !== null);
  if (items.length === 0) return text;
  items.sort((a, b) => b.last_ts - a.last_ts || b.count - a.count);
  const shown = items.slice(0, limit).map((x) => ({
    name: x.name,
    last_time: x.last_ts > 0 ? new Date(x.last_ts * 1000).toISOString() : "",
    count: x.count,
  }));
  return JSON.stringify({
    total: rawChats.length,
    shown: shown.length,
    note: shown.length < rawChats.length ? `只列最近 ${shown.length} 个会话；需要更早的会话可以加大 limit` : undefined,
    chats: shown,
  });
}

function positiveLimit(raw: unknown, fallback: number, max: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(max, Math.floor(n))) : fallback;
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
        return "微信查询失败：query_wechat 只读，动作只能是 chats/history；发消息走工人任务。";
      }
      const action = normalized as WechatAction;
      const params = filterWechatParams(action, raw);
      if (action === "history") {
        params["limit"] = positiveLimit(raw["limit"], WECHAT_QUERY_HISTORY_DEFAULT, WECHAT_QUERY_HISTORY_MAX);
        if (raw["voice"] === undefined || raw["voice"] === null) params["voice"] = 0;
      }
      const bad = validateWechatRequest(action, params);
      if (bad !== null) return `微信查询失败：${bad.text}`;
      try {
        const res = await client.callTool(WECHAT_TOOL_MAP[action], params);
        if (!res.ok) return `微信查询失败：${res.detail}`;
        const text = toolResultText(res.result);
        if (text === "") return `${action} 完成（微信没回正文）`;
        if (action === "chats") {
          return compactChatsResult(text, positiveLimit(raw["limit"], WECHAT_QUERY_CHATS_DEFAULT, WECHAT_QUERY_CHATS_MAX));
        }
        return text;
      } catch (err) {
        return `微信查询失败：${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}
