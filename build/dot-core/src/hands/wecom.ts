/**
 * src/hands/wecom.ts —— 企业微信手：读本地解密库 + 受控发送。
 *
 * 读：企业微信没有 wechat-mcp 那样的现成服务，能读到的唯一数据来源是
 * D:/项目/IM/wxwork_export 那套「Frida 抓钥匙 + 解密」产出的 SQLite 副本
 * （live/base.db）。读类动作只做**只读查询**，不动客户端、不写库，判 1 档、不需要审批。
 *
 * 写：send 走 ~/.allbot/dot/tools/wecom-driver.exe（零侵入 Win32 驱动，
 * 驱动源码在 build/tools/wecom-driver/）。白名单（wecom-allow.json）和
 * 发送前标题 OCR 核对都在驱动里做，这只手只转发；副作用 unknown，必须人点审批。
 * 驱动 exe 不能放在 Documents 目录下——那里的截屏会被安全软件拦掉。
 *
 * 三个库的分工（都是解密后的副本，只读打开）：
 *   - base.db    message_table（message_id / sender_id / conversation_id / content_type /
 *                send_time / content）。content 是 protobuf（文本在 field1->field2->field1），
 *                解析逻辑从 D:/项目/IM/wxwork_export/wx_content.py 移植。
 *   - session.db conversation_table（id / name / last_message_time），会话名与最近活跃时间。
 *   - user.db    user_table（id / name），发送者显示名（机器人叫「推送机器人」这类）。
 *
 * 两个要说清的前提（不是这只手的毛病）：
 * 1. 库是**解密后的快照**，不是实时的。status 会对比源库 message.db 的修改时间，
 *    过旧就明说「要重新解密才能看到新消息」，不假装读到最新。
 * 2. 库是**解密后的快照**，不是实时的。这只手读之前会先做一次自检：源库比快照新
 *    就找 wecom_refresh.py 的小工刷一次（请求文件 → 结果文件，最多等 180 秒），
 *    刷成功就接着读新库；刷不动就照旧读快照，并在结果里明说滞后了多久。
 *    解密钥匙放 ~/.allbot/dot/wecom-key（不进仓库），刷新小工常驻在 127.0.0.1:18796。
 */

import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { GateInput, TierVerdict } from "../gate/types.ts";
import type {
  HandActResult,
  HandDeps,
  HandOutcome,
  HandPrepareResult,
  HandRequest,
  HandRunOverrides,
  HandSpec,
} from "./shell.ts";
import { runHandShell } from "./shell.ts";
import { dataAge, withDataAge, type DataAgeInfo } from "./data-age.ts";

import { WECOM_TOOL_NAME } from "./tool-names.ts";
export { WECOM_TOOL_NAME };

export const WECOM_ACTIONS = ["status", "chats", "read", "history", "search", "refresh", "send"] as const;

export type WecomAction = (typeof WECOM_ACTIONS)[number];

/** 只读动作（读本地解密库；refresh 只重建本地副本，不碰客户端）；send 是写动作，必须走审批。 */
export const WECOM_READONLY_ACTIONS: readonly WecomAction[] = Object.freeze([
  "status",
  "chats",
  "read",
  "history",
  "search",
  "refresh",
] as const);

export const WECOM_ACTION_HELP =
  "企业微信只认这些动作：status（库在哪、有多少条、覆盖到什么时候，排错/确认新旧先用它）/ " +
  "chats（会话列表，按最近活跃排序，可带 limit）/ " +
  "read（读某个会话最近的消息，要 name 或 conversation_id；可选 limit、since、until）/ " +
  "history（同 read，但要按时间范围读历史，先跑 chats 拿名字；limit 默认 200）/ " +
  "search（在最近 N 天消息里按关键词找，要 keyword；可选 name/conversation_id、days、limit）/ " +
  "refresh（把加密源库重新解密到本地快照；读类动作发现快照落后会自动刷，不用手动叫）/ " +
  "send（往指定群发一条消息，要 to（群名，必须在白名单里）和 text；可选 dry_run=true 只走到发送前一步；" +
  "发送前会 OCR 核对会话标题，对不上不发）";

export interface WecomPaths {
  /** 解密后的消息库（base.db）。 */
  dbPath: string;
  /** 解密后的会话库（session.db）。 */
  sessionDbPath: string;
  /** 解密后的用户库（user.db）。 */
  userDbPath: string;
  /** 加密源库，只用来比较新旧；空串 = 不比较。 */
  sourceDbPath: string;
}

export interface WecomPathsInput {
  db_path?: string;
  session_db_path?: string;
  user_db_path?: string;
  source_db_path?: string;
}

/** 企业微信里「我」的 user id（monitor.py 的 UID），用来把发送者标成「我」。 */
export const WECOM_SELF_ID = "10000000000003";

function localWecomSelfIds(): string[] {
  const out: string[] = [];
  const env = process.env.CHARLIE_WECOM_SELF_IDS;
  if (env) out.push(...env.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean));
  try {
    const file = join(homedir(), ".allbot", "dot", "wecom-self-ids.txt");
    if (existsSync(file)) {
      out.push(...readFileSync(file, "utf8").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean));
    }
  } catch {
    /* 本机覆盖文件读不到就只用默认值 */
  }
  return out;
}

/**
 * charlie 自己往企微发消息用的**应用账号**（不是真人：user_table 1084 人里查不到它）。
 * 它发的消息在库里同样是「别人发的」，2026-12-21 查出 charlie 的一条回话因此被当成
 * 别人派的活落成待办（todo_1e884a5d4b0d7c73）。这是企业级应用 id，同企业内一致。
 */
export const WECOM_ASSISTANT_ID = "36131023332812341";

/** 真机上「我」还有账号 vid 这一种 id（message_table.sender_id 用它），都算「我」。 */
export const WECOM_SELF_IDS: readonly string[] = [
  WECOM_SELF_ID,
  "10000000000004",
  WECOM_ASSISTANT_ID,
  ...localWecomSelfIds(),
];

function isSelf(senderId: string): boolean {
  return WECOM_SELF_IDS.includes(senderId);
}

export function normalizeWecomAction(action: unknown): WecomAction | null {
  const a = typeof action === "string" ? action.trim().toLowerCase() : "";
  if (a === "") return null;
  const alias: Record<string, WecomAction> = {
    status: "status",
    info: "status",
    "状态": "status",
    chats: "chats",
    list: "chats",
    conversations: "chats",
    "会话列表": "chats",
    read: "read",
    messages: "read",
    "读": "read",
    history: "history",
    "历史": "history",
    "聊天记录": "history",
    search: "search",
    find: "search",
    grep: "search",
    "搜索": "search",
    refresh: "refresh",
    "刷新": "refresh",
    "更新": "refresh",
    send: "send",
    "发送": "send",
    "发消息": "send",
  };
  return alias[a] ?? null;
}

export function isWecomReadOnly(action: WecomAction | string | undefined): boolean {
  if (action === undefined) return false;
  return (WECOM_READONLY_ACTIONS as readonly string[]).includes(String(action));
}

/** 动作参数白名单裁剪：只把查询认识的键留下。 */
export function filterWecomParams(
  action: WecomAction,
  raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const p = raw ?? {};
  const limit = intOf(p["limit"], action === "chats" ? 50 : action === "history" ? 200 : 30);
  switch (action) {
    case "status":
      return {};
    case "refresh":
      return p["force"] === true ? { force: true } : {};
    case "chats":
      return { limit: Math.min(500, limit) };
    case "read":
    case "history": {
      const out: Record<string, unknown> = { limit: Math.min(1000, limit) };
      const name = textOf(p["name"]) ?? textOf(p["to"]) ?? textOf(p["conversation"]);
      if (name !== undefined) out["name"] = name;
      const cid = textOf(p["conversation_id"]) ?? textOf(p["chat_id"]);
      if (cid !== undefined) out["conversation_id"] = cid;
      const since = timeOf(p["since"]);
      if (since !== undefined) out["since"] = since;
      const until = timeOf(p["until"]);
      if (until !== undefined) out["until"] = until;
      return out;
    }
    case "search": {
      const out: Record<string, unknown> = {
        limit: Math.min(500, intOf(p["limit"], 50)),
        days: Math.min(3650, intOf(p["days"], 30)),
      };
      const keyword = textOf(p["keyword"]) ?? textOf(p["text"]) ?? textOf(p["q"]);
      if (keyword !== undefined) out["keyword"] = keyword;
      const name = textOf(p["name"]) ?? textOf(p["to"]) ?? textOf(p["conversation"]);
      if (name !== undefined) out["name"] = name;
      const cid = textOf(p["conversation_id"]) ?? textOf(p["chat_id"]);
      if (cid !== undefined) out["conversation_id"] = cid;
      const since = timeOf(p["since"]);
      if (since !== undefined) out["since"] = since;
      const until = timeOf(p["until"]);
      if (until !== undefined) out["until"] = until;
      return out;
    }
    case "send": {
      const out: Record<string, unknown> = {};
      const to = textOf(p["to"]) ?? textOf(p["name"]) ?? textOf(p["conversation"]);
      if (to !== undefined) out["to"] = to;
      const text = typeof p["text"] === "string" ? p["text"] : undefined;
      if (text !== undefined) out["text"] = text;
      if (p["dry_run"] === true) out["dry_run"] = true;
      return out;
    }
    default:
      return {};
  }
}

export function validateWecomRequest(
  action: WecomAction,
  params: Record<string, unknown>,
): { code: string; text: string } | null {
  if ((action === "read" || action === "history")
    && typeof params["name"] !== "string"
    && typeof params["conversation_id"] !== "string") {
    return { code: "missing_name", text: `${action} 要 name（会话名，先跑 chats）或 conversation_id` };
  }
  if (action === "search" && typeof params["keyword"] !== "string") {
    return { code: "missing_keyword", text: "search 要 keyword（要找的词）" };
  }
  if (action === "send") {
    if (typeof params["to"] !== "string" || params["to"].trim() === "") {
      return { code: "missing_to", text: "send 要 to（发到哪个群，必须在白名单里）" };
    }
    if (typeof params["text"] !== "string" || params["text"].trim() === "") {
      return { code: "missing_text", text: "send 要 text（发什么内容）" };
    }
    if (/[\r\n]/.test(params["text"] as string)) {
      return { code: "multiline_text", text: "send 的 text 不支持换行（v1 只发单行）" };
    }
  }
  return null;
}

// ── 参数小工具 ──────────────────────────────────────────────────────────────

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function intOf(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * since/until 允许三种写法：秒级时间戳（monitor.py 里的 send_time 就是秒）、
 * 毫秒级时间戳、ISO 日期/时间。统一成秒。
 */
export function timeOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const s = value.trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? Math.floor(n / 1000) : n;
  }
  const t = Date.parse(s);
  if (Number.isNaN(t)) return undefined;
  return Math.floor(t / 1000);
}

// ── protobuf 正文解析（移植自 wx_content.py） ───────────────────────────────

function readVarint(b: Uint8Array, i: number): { value: number; next: number } | null {
  let v = 0;
  let shift = 0;
  for (let n = 0; n < 10; n++) {
    if (i >= b.length) return null;
    const c = b[i]!;
    i += 1;
    v += (c & 0x7f) * 2 ** shift;
    if ((c & 0x80) === 0) return { value: v, next: i };
    shift += 7;
  }
  return null;
}

type ProtoField = { fno: number; wt: number; v: number | Uint8Array };

export function parseProtoFields(b: Uint8Array): ProtoField[] {
  const out: ProtoField[] = [];
  let i = 0;
  while (i < b.length) {
    const key = readVarint(b, i);
    if (key === null || key.value === 0) break;
    i = key.next;
    const fno = key.value >>> 3;
    const wt = key.value & 7;
    if (wt === 0) {
      const v = readVarint(b, i);
      if (v === null) break;
      out.push({ fno, wt, v: v.value });
      i = v.next;
    } else if (wt === 2) {
      const n = readVarint(b, i);
      if (n === null || n.value < 0 || i + n.value > b.length) break;
      i = n.next;
      out.push({ fno, wt, v: b.subarray(i, i + n.value) });
      i += n.value;
    } else if (wt === 5) {
      out.push({ fno, wt, v: b.subarray(i, Math.min(b.length, i + 4)) });
      i += 4;
    } else if (wt === 1) {
      out.push({ fno, wt, v: b.subarray(i, Math.min(b.length, i + 8)) });
      i += 8;
    } else {
      break;
    }
  }
  return out;
}

function looksText(b: Uint8Array): boolean {
  if (b.length < 2) return false;
  let s: string;
  try {
    s = new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    return false;
  }
  for (const c of s) {
    const code = c.codePointAt(0) ?? 0;
    if (code < 32 && c !== "\r" && c !== "\n" && c !== "\t") return false;
  }
  let cn = 0;
  let alpha = 0;
  for (const c of s) {
    if (c >= "\u4e00" && c <= "\u9fff") cn += 1;
    if (/\p{L}/u.test(c)) alpha += 1;
  }
  return cn > 0 || (alpha >= 2 && s.length <= 200);
}

export function extractText(blob: unknown, depth = 0): string {
  if (typeof blob === "string") return blob;
  if (!(blob instanceof Uint8Array)) return "";
  if (looksText(blob)) return new TextDecoder("utf-8").decode(blob);
  if (depth > 4) return "";
  const parts: string[] = [];
  for (const f of parseProtoFields(blob)) {
    if (f.wt === 2) {
      const t = extractText(f.v, depth + 1);
      if (t !== "") parts.push(t);
    }
  }
  return parts.join("\n");
}

/** 非文本消息在正文里的占位（类型号取自 monitor.py 的 TYPE_NAMES）。 */
export function wecomTypeLabel(contentType: number): string | null {
  const text = new Set([0, 2, 80]);
  if (text.has(contentType)) return null;
  if ([1, 3, 4, 123].includes(contentType)) return "[图片]";
  if ([14, 15].includes(contentType)) return "[文件]";
  if (contentType === 13) return "[图文]";
  if (contentType === 35) return "[链接]";
  if (contentType === 40) return "[通话]";
  if ([1011, 503, 1002].includes(contentType)) return "[系统]";
  if (contentType === 1010) return "[表情]";
  if (contentType === 25) return "[语音]";
  return `[消息类型 ${contentType}]`;
}

// ── 库查询 ──────────────────────────────────────────────────────────────────

function openReadOnly(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true, timeout: 5000 });
}

function exists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "未知时间";
  const d = new Date(sec * 1000);
  const now = new Date();
  const mmdd = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.getFullYear() === now.getFullYear() ? `${mmdd} ${hm}` : `${d.getFullYear()}-${mmdd} ${hm}`;
}

export interface ConversationRow {
  id: string;
  name: string;
  lastTime: number;
}

export function listConversations(paths: WecomPaths): ConversationRow[] {
  if (!exists(paths.sessionDbPath)) return [];
  const db = openReadOnly(paths.sessionDbPath);
  try {
    // 群名多数存在 roomname_remark（自定义群名），name 常为空：先取 name，空了退到备注名。
    let rows: Array<{ id: string; name: string | null; last_message_time: number | null }>;
    try {
      rows = db
        .prepare(
          "SELECT id, COALESCE(NULLIF(trim(name), ''), NULLIF(trim(roomname_remark), ''), '') AS name, " +
            "last_message_time FROM conversation_table ORDER BY last_message_time DESC",
        )
        .all() as Array<{ id: string; name: string | null; last_message_time: number | null }>;
    } catch {
      // 老库没有 roomname_remark 列，退回只用 name。
      rows = db
        .prepare(
          "SELECT id, name, last_message_time FROM conversation_table ORDER BY last_message_time DESC",
        )
        .all() as Array<{ id: string; name: string | null; last_message_time: number | null }>;
    }
    return rows.map((r) => ({
      id: String(r.id ?? ""),
      name: typeof r.name === "string" && r.name.trim() !== "" ? r.name.trim() : "",
      lastTime: Number(r.last_message_time ?? 0),
    }));
  } finally {
    db.close();
  }
}

/** 会话名模糊匹配：精确名优先，其次包含；多个命中返回第一个（最近的）。 */
export function resolveConversation(
  conversations: ConversationRow[],
  name?: string,
  conversationId?: string,
): ConversationRow | null {
  if (conversationId !== undefined) {
    return conversations.find((c) => c.id === conversationId) ?? { id: conversationId, name: "", lastTime: 0 };
  }
  if (name === undefined) return null;
  const exact = conversations.find((c) => c.name === name);
  if (exact !== undefined) return exact;
  const lower = name.toLowerCase();
  return conversations.find((c) => c.name !== "" && c.name.toLowerCase().includes(lower)) ?? null;
}

interface RawMessage {
  message_id: number;
  /** 17 位用户号超过 2^53，SQL 里 CAST 成文本，避免 node:sqlite 报「Value is too large」。 */
  sender_id: string;
  conversation_id: string;
  content_type: number;
  send_time: number;
  content: Uint8Array | string | null;
}

function userNameMap(paths: WecomPaths, ids: Array<string | number>): Map<string, string> {
  const out = new Map<string, string>();
  if (!exists(paths.userDbPath) || ids.length === 0) return out;
  const db = openReadOnly(paths.userDbPath);
  try {
    const uniq = [...new Set(ids.map(String))].slice(0, 500);
    const placeholders = uniq.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT CAST(id AS TEXT) AS id, name FROM user_table WHERE CAST(id AS TEXT) IN (${placeholders})`)
      .all(...uniq) as Array<{ id: string; name: string | null }>;
    for (const r of rows) {
      const name = typeof r.name === "string" ? r.name.trim() : "";
      if (name !== "") out.set(String(r.id), name);
    }
  } catch {
    // 用户表缺了不影响读消息，发送者退回显示 id。
  } finally {
    db.close();
  }
  return out;
}

function formatMessages(
  paths: WecomPaths,
  rows: RawMessage[],
  meta: { conversationName: string },
): string {
  if (rows.length === 0) return `「${meta.conversationName || "该会话"}」在给定范围内没有消息`;
  const ids = rows.map((r) => r.sender_id);
  const names = userNameMap(paths, ids);
  const lines: string[] = [];
  for (const r of rows) {
    const senderId = String(r.sender_id ?? "");
    const sender = isSelf(senderId) ? "我" : names.get(senderId) ?? `用户${senderId.slice(-6)}`;
    const t = fmtTime(Number(r.send_time));
    const label = wecomTypeLabel(Number(r.content_type));
    const text = label ?? extractText(r.content);
    const body = text === "" ? "[无正文]" : text;
    lines.push(`[${t}] ${sender}: ${body}`);
  }
  return lines.join("\n");
}

export function readMessages(
  paths: WecomPaths,
  conv: ConversationRow,
  opts: { limit: number; since?: number; until?: number },
): string {
  const db = openReadOnly(paths.dbPath);
  try {
    const cond = ["conversation_id = ?"];
    const args: Array<string | number> = [conv.id];
    if (opts.since !== undefined) {
      cond.push("send_time >= ?");
      args.push(opts.since);
    }
    if (opts.until !== undefined) {
      cond.push("send_time <= ?");
      args.push(opts.until);
    }
    const sql =
      "SELECT message_id, CAST(sender_id AS TEXT) AS sender_id, conversation_id, content_type, send_time, content " +
      `FROM message_table WHERE ${cond.join(" AND ")} ` +
      "ORDER BY message_id DESC LIMIT ?";
    args.push(opts.limit);
    const rows = db.prepare(sql).all(...args) as unknown as RawMessage[];
    rows.reverse();
    return formatMessages(paths, rows, { conversationName: conv.name });
  } finally {
    db.close();
  }
}

/** 一条企微消息的结构化结果（D12 待办收集用；非文本消息跳过，照 searchMessages 的口径）。 */
export interface WecomRawMessage {
  messageId: string;
  conversationId: string;
  conversationName: string;
  sender: string;
  isSelf: boolean;
  /** 秒级时间戳（库里的 send_time）。 */
  sendTime: number;
  text: string;
}

/**
 * 结构化读最近消息（D12）：按会话最近活跃排序取前 N 个（默认 10），每个会话取窗口内最近
 * limit 条（默认 40），非文本消息跳过。复用同文件的只读打开、extractText、wecomTypeLabel、
 * userNameMap、isSelf——所以只能加在这个文件里（这些辅助都是模块私有）。
 * 解密库不在返回空数组（调用方按 not_configured 处理，与工具「库不在不挂」同口径）。
 */
export function readRecentMessages(
  paths: WecomPaths,
  opts: {
    /** 秒级时间戳。 */
    since?: number;
    until?: number;
    /** 每会话条数上限，默认 40。 */
    limit?: number;
    /** 取最近几个会话，默认 10。 */
    conversations?: number;
    /** 会话 id → 显示名；不传用 session.db 里的名字。 */
    names?: Map<string, string>;
  } = {},
): WecomRawMessage[] {
  if (!exists(paths.dbPath)) return [];
  const convs = listConversations(paths).slice(0, Math.max(1, opts.conversations ?? 10));
  const perConv = Math.max(1, Math.min(1000, opts.limit ?? 40));
  const out: WecomRawMessage[] = [];
  const db = openReadOnly(paths.dbPath);
  try {
    for (const conv of convs) {
      const cond = ["conversation_id = ?"];
      const args: Array<string | number> = [conv.id];
      if (opts.since !== undefined) {
        cond.push("send_time >= ?");
        args.push(opts.since);
      }
      if (opts.until !== undefined) {
        cond.push("send_time <= ?");
        args.push(opts.until);
      }
      const sql =
        "SELECT message_id, CAST(sender_id AS TEXT) AS sender_id, conversation_id, content_type, send_time, content " +
        `FROM message_table WHERE ${cond.join(" AND ")} ORDER BY message_id DESC LIMIT ?`;
      args.push(perConv);
      const rows = db.prepare(sql).all(...args) as unknown as RawMessage[];
      rows.reverse();
      const names = userNameMap(paths, rows.map((r) => String(r.sender_id ?? "")));
      const convName = opts.names?.get(conv.id) ?? (conv.name === "" ? conv.id : conv.name);
      for (const r of rows) {
        const label = wecomTypeLabel(Number(r.content_type));
        if (label !== null) continue;
        const text = extractText(r.content);
        if (text === "") continue;
        const senderId = String(r.sender_id ?? "");
        const self = isSelf(senderId);
        out.push({
          messageId: String(r.message_id),
          conversationId: r.conversation_id,
          conversationName: convName,
          sender: self ? "我" : names.get(senderId) ?? `用户${senderId.slice(-6)}`,
          isSelf: self,
          sendTime: Number(r.send_time),
          text,
        });
      }
    }
  } finally {
    db.close();
  }
  return out;
}

export interface SearchHit {
  conversationId: string;
  conversationName: string;
  sender: string;
  sendTime: number;
  text: string;
}

export function searchMessages(
  paths: WecomPaths,
  opts: {
    keyword: string;
    days: number;
    limit: number;
    conv?: ConversationRow | null;
    since?: number;
    until?: number;
    names: Map<string, string>;
  },
): SearchHit[] {
  const db = openReadOnly(paths.dbPath);
  try {
    const since = opts.since ?? Math.floor(Date.now() / 1000) - opts.days * 86400;
    const cond = ["send_time >= ?"];
    const args: Array<string | number> = [since];
    if (opts.until !== undefined) {
      cond.push("send_time <= ?");
      args.push(opts.until);
    }
    if (opts.conv !== null && opts.conv !== undefined) {
      cond.push("conversation_id = ?");
      args.push(opts.conv.id);
    }
    const sql =
      "SELECT message_id, CAST(sender_id AS TEXT) AS sender_id, conversation_id, content_type, send_time, content " +
      `FROM message_table WHERE ${cond.join(" AND ")} ORDER BY message_id DESC`;
    const rows = db.prepare(sql).all(...args) as unknown as RawMessage[];
    const needle = opts.keyword.toLowerCase();
    const convs = opts.names;
    const matched: Array<{ senderId: string; conversationId: string; sendTime: number; text: string }> = [];
    for (const r of rows) {
      const label = wecomTypeLabel(Number(r.content_type));
      if (label !== null) continue;
      const text = extractText(r.content);
      if (text === "" || !text.toLowerCase().includes(needle)) continue;
      matched.push({
        senderId: String(r.sender_id ?? ""),
        conversationId: r.conversation_id,
        sendTime: Number(r.send_time),
        text,
      });
      if (matched.length >= opts.limit) break;
    }
    // 只给命中的这几条查发送者名字（命中上限只有几十条，不会把整张用户表拖进来）。
    const senderNames = userNameMap(paths, matched.map((m) => m.senderId));
    return matched.map((m) => ({
      conversationId: m.conversationId,
      conversationName: convs.get(m.conversationId) ?? m.conversationId,
      sender: isSelf(m.senderId) ? "我" : senderNames.get(m.senderId) ?? `用户${m.senderId.slice(-6)}`,
      sendTime: m.sendTime,
      text: m.text,
    }));
  } finally {
    db.close();
  }
}

export interface WecomStatus {
  ok: boolean;
  dbPath: string;
  exists: boolean;
  sizeMb: number;
  messages: number;
  conversations: number;
  firstTime: number | null;
  lastTime: number | null;
  sourcePath: string;
  sourceNewer: boolean;
  note: string;
}

export function wecomStatus(paths: WecomPaths): WecomStatus {
  const present = exists(paths.dbPath);
  const base: WecomStatus = {
    ok: present,
    dbPath: paths.dbPath,
    exists: present,
    sizeMb: 0,
    messages: 0,
    conversations: 0,
    firstTime: null,
    lastTime: null,
    sourcePath: paths.sourceDbPath,
    sourceNewer: false,
    note: "",
  };
  if (!present) {
    base.note = `解密库不存在：${paths.dbPath}（要跑 D:/项目/IM/wxwork_export 的解密脚本）`;
    return base;
  }
  base.sizeMb = Math.round((statSync(paths.dbPath).size / 1048576) * 10) / 10;
  const db = openReadOnly(paths.dbPath);
  try {
    const row = db
      .prepare("SELECT count(*) AS n, min(send_time) AS lo, max(send_time) AS hi FROM message_table")
      .get() as { n: number; lo: number | null; hi: number | null };
    base.messages = Number(row.n ?? 0);
    base.firstTime = row.lo === null ? null : Number(row.lo);
    base.lastTime = row.hi === null ? null : Number(row.hi);
  } finally {
    db.close();
  }
  base.conversations = listConversations(paths).length;
  const stale = wecomStaleness(paths);
  base.sourceNewer = stale.stale;
  base.note = base.sourceNewer
    ? `源库比解密库新：快照滞后约 ${Math.max(1, Math.round(stale.lagSec / 60))} 分钟，下次读的时候会自动刷一次`
    : "解密库与源库相比没有更新的数据";
  return base;
}

export function statusText(paths: WecomPaths): string {
  const s = wecomStatus(paths);
  const lines = [
    `企业微信解密库：${s.dbPath}`,
    s.exists
      ? `大小 ${s.sizeMb} MB，${s.messages} 条消息，${s.conversations} 个会话`
      : "库不存在",
  ];
  if (s.firstTime !== null && s.lastTime !== null) {
    lines.push(`覆盖时间：${fmtTime(s.firstTime)} ～ ${fmtTime(s.lastTime)}`);
  }
  if (s.sourcePath !== "") lines.push(`源库：${s.sourcePath}`);
  if (s.note !== "") lines.push(s.note);
  return lines.join("\n");
}

// ── 自动刷新（对接 wecom_refresh.py 小工） ─────────────────────────────────
//
// 刷新是「拷源库 → 逐页解密 → 叠 WAL → 校验 → 原子替换」，18～50 秒，不能在手里面
// 同步做，所以由常驻小工干：手写 ~/.allbot/dot/wecom-refresh.req，小工写
// wecom-refresh.res.json。小工没起（18796 不通）就退回自己 spawn 一次 --once。

/** 刷新小工的脚本、解释器与健康端口（dot-up.ps1 / keeper-start.json 用同一组值）。 */
export const WECOM_REFRESH_SCRIPT = "D:\\项目\\IM\\wxwork_export\\wecom_refresh.py";
export const WECOM_REFRESH_PYTHON = "C:\\Users\\user\\AppData\\Local\\Programs\\Python\\Python311\\python.exe";
export const WECOM_REFRESH_PORT = 18796;

export interface WecomStaleness {
  /** 源库比本地快照新到值得刷（没有密钥文件就一律 false，避免白等）。 */
  stale: boolean;
  sourceMtime: number;
  liveMtime: number;
  /** 落后多少秒。 */
  lagSec: number;
}

export interface WecomRefreshResult {
  ok: boolean;
  skipped?: boolean;
  messages?: number | null;
  latest?: number | null;
  conversations?: number | null;
  users?: number | null;
  reason?: string;
  at?: string;
  elapsed?: number;
}

export interface WecomRefresher {
  staleness(paths: WecomPaths): WecomStaleness;
  refresh(force: boolean): Promise<WecomRefreshResult>;
}

export const WECOM_REFRESH_KEY = "wecom-key";

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** 源库三本（message/session/user 同目录）最新 mtime 对本地三本最新 mtime。 */
export function wecomStaleness(
  paths: WecomPaths,
  opts: { keyPath?: string; toleranceMs?: number } = {},
): WecomStaleness {
  const keyPath = opts.keyPath ?? join(homedir(), ".allbot", "dot", WECOM_REFRESH_KEY);
  const tolerance = opts.toleranceMs ?? 1000;
  const srcDir = paths.sourceDbPath === "" ? "" : dirname(paths.sourceDbPath);
  const sourceMtime = Math.max(
    mtimeOf(paths.sourceDbPath),
    srcDir === "" ? 0 : mtimeOf(join(srcDir, "session.db")),
    srcDir === "" ? 0 : mtimeOf(join(srcDir, "user.db")),
  );
  const liveMtime = Math.max(
    mtimeOf(paths.dbPath),
    mtimeOf(paths.sessionDbPath),
    mtimeOf(paths.userDbPath),
  );
  const stale =
    mtimeOf(keyPath) > 0 &&
    sourceMtime > 0 &&
    liveMtime > 0 &&
    sourceMtime > liveMtime + tolerance;
  return {
    stale,
    sourceMtime,
    liveMtime,
    lagSec: sourceMtime > 0 && liveMtime > 0 ? Math.max(0, Math.round((sourceMtime - liveMtime) / 1000)) : 0,
  };
}

/** 解密快照的数据时间：取三本本地库最新的 mtime；源库更新或缓存太旧都算 stale。 */
function wecomDataAge(refresher: WecomRefresher, paths: WecomPaths): DataAgeInfo {
  const st = refresher.staleness(paths);
  return dataAge({ asOf: st.liveMtime > 0 ? st.liveMtime : null, stale: st.stale });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function daemonAlive(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(port, "127.0.0.1");
    let settled = false;
    const done = (v: boolean): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/** 解析 `python wecom_refresh.py --once` 的输出（最后一行 JSON）。 */
export function parseRefreshOutput(stdout: string, stderr: string, exitCode: number | null): WecomRefreshResult {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .at(-1);
  if (line === undefined) {
    return { ok: false, reason: `刷新脚本没有输出（exit ${exitCode ?? "null"}）：${stderr.slice(0, 200)}` };
  }
  try {
    return JSON.parse(line) as WecomRefreshResult;
  } catch {
    return { ok: false, reason: `刷新脚本输出不是 JSON：${line.slice(0, 160)}` };
  }
}

export interface WecomRefresherOptions {
  pythonPath?: string;
  scriptPath?: string;
  /** 默认 ~/.allbot/dot（密钥、请求、结果、状态都在这）。 */
  homeDir?: string;
  port?: number;
  timeoutMs?: number;
  pollMs?: number;
  /** 两次自动刷新之间至少隔多久（只读动作连跑时别每次都等 18 秒）。 */
  cooldownMs?: number;
  now?: () => number;
}

export function createWecomRefresher(opts: WecomRefresherOptions = {}): WecomRefresher {
  const home = opts.homeDir ?? join(homedir(), ".allbot", "dot");
  const keyPath = join(home, WECOM_REFRESH_KEY);
  const reqFile = join(home, "wecom-refresh.req");
  const resFile = join(home, "wecom-refresh.res.json");
  const scriptPath = opts.scriptPath ?? WECOM_REFRESH_SCRIPT;
  const pythonPath = opts.pythonPath ?? WECOM_REFRESH_PYTHON;
  const port = opts.port ?? WECOM_REFRESH_PORT;
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const pollMs = opts.pollMs ?? 500;
  const cooldownMs = opts.cooldownMs ?? 15_000;
  const now = opts.now ?? Date.now;
  let lastDone = 0;
  let lastResult: WecomRefreshResult | null = null;

  return {
    staleness: (paths) => wecomStaleness(paths, { keyPath }),

    async refresh(force) {
      if (!force && lastResult !== null && now() - lastDone < cooldownMs) return lastResult;
      const startedAt = now();
      if (!(await daemonAlive(port))) {
        // 小工没起：自己跑一次（串行，最多等 timeoutMs）
        const r = spawnSync(
          pythonPath,
          ["-I", scriptPath, "--once", ...(force ? ["--force"] : [])],
          { encoding: "utf8", timeout: timeoutMs, windowsHide: true },
        );
        lastResult = parseRefreshOutput(String(r.stdout ?? ""), String(r.stderr ?? ""), r.status);
        lastDone = now();
        return lastResult;
      }
      const nonce = `${startedAt}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        writeFileSync(`${reqFile}.tmp`, JSON.stringify({ force, nonce, at: new Date(startedAt).toISOString() }), "utf8");
        renameSync(`${reqFile}.tmp`, reqFile);
      } catch (err) {
        lastResult = { ok: false, reason: `写刷新请求失败：${(err as Error).message}` };
        lastDone = now();
        return lastResult;
      }
      const deadline = startedAt + timeoutMs;
      while (now() < deadline) {
        await sleep(pollMs);
        try {
          const res = JSON.parse(readFileSync(resFile, "utf8")) as WecomRefreshResult & { nonce?: string };
          if (res["nonce"] === nonce) {
            lastResult = res;
            lastDone = now();
            return res;
          }
        } catch {
          // 结果文件还没写/写了一半，继续等
        }
      }
      lastResult = { ok: false, reason: `刷新小工 ${Math.round(timeoutMs / 1000)} 秒没回结果（看 18796 小工日志）` };
      lastDone = now();
      return lastResult;
    },
  };
}

/** 把一次刷新结果说成人话，附在读类动作的结果后面。 */
function refreshNote(res: WecomRefreshResult, stale: WecomStaleness): string {
  if (res.ok && res.skipped === true) return "（解密库本来就是新的，没重刷）";
  if (res.ok) {
    const n = typeof res.messages === "number" ? `，共 ${res.messages} 条` : "";
    const latest = typeof res.latest === "number" && res.latest > 0 ? `，最新 ${fmtTime(res.latest)}` : "";
    const sec = typeof res.elapsed === "number" ? `，耗时 ${res.elapsed}s` : "";
    return `（解密库已刷新${n}${latest}${sec}）`;
  }
  const lag = stale.lagSec > 0 ? `，快照滞后约 ${Math.max(1, Math.round(stale.lagSec / 60))} 分钟` : "";
  return `（自动刷新没成功：${res.reason ?? "原因不明"}；下面是旧快照${lag}）`;
}

/** 读之前自检：落后就刷。返回要附在结果里的说明（空串 = 不用提）。 */
async function ensureFresh(
  paths: WecomPaths,
  refresher: WecomRefresher,
  force: boolean,
): Promise<{ res: WecomRefreshResult | null; note: string }> {
  const stale = refresher.staleness(paths);
  if (!force && !stale.stale) return { res: null, note: "" };
  const res = await refresher.refresh(force);
  return { res, note: refreshNote(res, stale) };
}

// ── 手（七步壳） ────────────────────────────────────────────────────────────

class WecomQueryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WecomQueryError";
    this.code = code;
  }
}

interface WecomContext {
  paths: WecomPaths;
  action: WecomAction;
  params: Record<string, unknown>;
  taskId: string;
}

export interface WecomHandOptions {
  /** 覆盖配置里的三个库路径（测试/脚本用）。 */
  paths?: Partial<WecomPathsInput>;
  /** 发送驱动 CLI 路径（默认 ~/.allbot/dot/tools/wecom-driver.exe）。 */
  driverPath?: string;
  /** 测试注入：替代真实 spawn 的驱动执行器。 */
  driverRunner?: WecomDriverRunner;
  /** 测试注入：替代真实请求文件/小工的刷新器。 */
  refresher?: WecomRefresher;
}

/** 驱动 CLI 默认位置；exe 不能放在 Documents 下（截屏被拦），所以放 .allbot。 */
export const WECOM_DRIVER_DEFAULT = "C:\\Users\\user\\.allbot\\dot\\tools\\wecom-driver.exe";

export interface WecomDriverOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type WecomDriverRunner = (exe: string, args: string[]) => WecomDriverOutput;

function defaultDriverRunner(exe: string, args: string[]): WecomDriverOutput {
  const r = spawnSync(exe, args, { encoding: "utf8", timeout: 90_000 });
  return {
    exitCode: typeof r.status === "number" ? r.status : -1,
    stdout: typeof r.stdout === "string" ? r.stdout : "",
    stderr: typeof r.stderr === "string" ? r.stderr : String(r.error ?? ""),
  };
}

/** 解析驱动 CLI 的 JSON 行输出；ok=false 时抛出带错误码的 WecomQueryError。 */
export function parseDriverOutcome(raw: WecomDriverOutput): Record<string, unknown> {
  const line = raw.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .at(-1);
  if (line === undefined) {
    throw new WecomQueryError(
      "driver_no_output",
      `企微发送驱动没有输出（exit ${raw.exitCode}）：${raw.stderr.slice(0, 300)}`,
    );
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new WecomQueryError("driver_bad_json", `企微发送驱动输出不是 JSON：${line.slice(0, 200)}`);
  }
  if (parsed["ok"] !== true) {
    const err = String(parsed["error"] ?? "driver_failed");
    throw new WecomQueryError(err.split(":")[0] ?? "driver_failed", `企微发送驱动拒绝：${err}`);
  }
  return parsed;
}

export interface WecomHand {
  run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome>;
  readonly paths: WecomPaths;
}

function localWecomSourcePath(): string {
  try {
    const file = join(homedir(), ".allbot", "dot", "wecom-source.txt");
    if (existsSync(file)) return readFileSync(file, "utf8").trim();
  } catch {
    /* 本机覆盖文件读不到就忽略 */
  }
  return "";
}

export function resolveWecomPaths(deps: HandDeps, override?: Partial<WecomPathsInput>): WecomPaths {
  const cfg = deps.config.wecom;
  let sourceDbPath = override?.source_db_path ?? cfg.source_db_path;
  if (sourceDbPath.includes("10000000000004")) {
    const local = localWecomSourcePath();
    if (local) sourceDbPath = local;
  }
  return {
    dbPath: override?.db_path ?? cfg.db_path,
    sessionDbPath: override?.session_db_path ?? cfg.session_db_path,
    userDbPath: override?.user_db_path ?? cfg.user_db_path,
    sourceDbPath,
  };
}

export function createWecomHand(deps: HandDeps, opts: WecomHandOptions = {}): WecomHand {
  const paths = resolveWecomPaths(deps, opts.paths);
  const driverPath = opts.driverPath ?? WECOM_DRIVER_DEFAULT;
  const driverRunner = opts.driverRunner ?? defaultDriverRunner;
  const refresher = opts.refresher ?? createWecomRefresher();

  const spec: HandSpec<WecomContext> = {
    toolName: WECOM_TOOL_NAME,
    gateTool: WECOM_TOOL_NAME,
    normalize: (req) => normalizeWecomAction(req.action),
    badActionText: WECOM_ACTION_HELP,

    prepare(_deps, task, action, req): HandPrepareResult<WecomContext> {
      const typed = action as WecomAction;
      const params = filterWecomParams(typed, asRecord(req.params));
      const bad = validateWecomRequest(typed, params);
      if (bad !== null) return { ok: false, code: "bad_action", text: bad.text };
      if (typed !== "status" && typed !== "refresh" && typed !== "send" && !exists(paths.dbPath)) {
        return {
          ok: false,
          code: "failed",
          text:
            `企业微信解密库不存在：${paths.dbPath}。` +
            "要读消息得先在 D:/项目/IM/wxwork_export 跑一次解密（spawn_verify.py + 分批解密）。",
        };
      }
      return { ok: true, ctx: { paths, action: typed, params, taskId: task.id } };
    },

    gateInput(action, _req, ctx): GateInput {
      // 只读 safe；send 不可重放、有外部副作用 → unknown（要人点）。
      const typed = action as WecomAction;
      return {
        tool: WECOM_TOOL_NAME,
        action,
        args: {
          action: typed,
          side_effect: isWecomReadOnly(typed) ? "safe" : "unknown",
          ...ctx.params,
        },
      };
    },

    // 企微发消息必须人工点批（2026-12-10 用户拍板）：send 出卡后不许自动同意；
    // 其他动作（status/chats/read/…）照旧按档自动批。
    forceManualApproval(action): boolean {
      return action === "send";
    },

    adjustVerdict(verdict: TierVerdict, action): TierVerdict {
      // 只读动作最多 1 档；闸门对不认识的工具会保守抬高，这里压回来。send 不压。
      if (isWecomReadOnly(action) && verdict.tier > 1) {
        return {
          tier: 1,
          rule: "wecom_readonly",
          reason: "企业微信只读查询（解密库只读打开，不碰客户端）",
          handling: "allow",
          sideEffect: "safe",
          judgeNeeded: false,
        };
      }
      return verdict;
    },

    subjectParams(_action, _req, ctx) {
      return ctx.params;
    },

    snapshotTarget() {
      return null;
    },

    approvalCard(action, _req, ctx) {
      const typed = action as WecomAction;
      const params = JSON.stringify(ctx.params).slice(0, 400);
      if (typed !== "send") {
        return {
          args: { action, params: ctx.params },
          title: `企业微信操作需要批准：${typed}`,
          detail: {
            question: `允许这一步吗：wecom/${typed}`,
            options: ["同意", "拒绝"],
            detail: `参数：${params}`,
          },
        };
      }
      const to = String(ctx.params["to"] ?? "");
      const text = String(ctx.params["text"] ?? "");
      const dry = ctx.params["dry_run"] === true;
      return {
        args: { action, params: ctx.params },
        title: `企业微信发送需要批准：${to}`,
        detail: {
          question: `允许把这条消息发到「${to}」吗？`,
          options: ["同意", "拒绝"],
          detail:
            `内容：${text}\n` +
            (dry ? "（dry_run：只走到发送前预检，不真发）" : "（真发：OCR 核对标题通过后按回车）"),
        },
      };
    },

    async act(action, _req, ctx): Promise<HandActResult> {
      const typed = action as WecomAction;
      // 读类动作的原始结果（不含数据时间）；出口统一包一次 withDataAge（2026-12-16 评估：
      // 原来 status/chats/read/history/search 六处各自包，重复且容易漏）。
      const readTyped = async (t: WecomAction): Promise<{ summary: string; data: Record<string, unknown> }> => {
        if (t === "status") {
          return { summary: statusText(ctx.paths), data: { action: t } };
        }
        // 读之前自检一次：源库比快照新就自动刷；刷不动就照旧读，并在下面说明滞后。
        const fresh = await ensureFresh(ctx.paths, refresher, false);
        const note = fresh.note === "" ? "" : `\n${fresh.note}`;
        const conversations = listConversations(ctx.paths);
        const byId = new Map(conversations.map((c) => [c.id, c.name]));

        if (t === "chats") {
          const limit = intOf(ctx.params["limit"], 50);
          const picked = conversations.slice(0, limit);
          if (picked.length === 0) {
            return {
              summary: "会话库为空或不存在（session.db）；只能按 conversation_id 直接读消息" + note,
              data: { action: t, chats: [], refresh: fresh.res },
            };
          }
          const lines = picked.map((c, i) => {
            const name = c.name === "" ? `（未命名）${c.id}` : c.name;
            return `${i + 1}. ${name}｜最近 ${fmtTime(c.lastTime)}`;
          });
          const head = `企业微信会话 ${conversations.length} 个，列出最近 ${picked.length} 个：`;
          return {
            summary: [head, ...lines].join("\n") + note,
            data: { action: t, total: conversations.length, chats: picked, refresh: fresh.res },
          };
        }

        if (t === "read" || t === "history") {
          const conv = resolveConversation(
            conversations,
            textOf(ctx.params["name"]),
            textOf(ctx.params["conversation_id"]),
          );
          if (conv === null) {
            throw new WecomQueryError("conversation_not_found", "没有这个会话；先跑 chats 看名字");
          }
          const text = readMessages(ctx.paths, conv, {
            limit: intOf(ctx.params["limit"], t === "history" ? 200 : 30),
            since: ctx.params["since"] as number | undefined,
            until: ctx.params["until"] as number | undefined,
          });
          return {
            summary: `「${conv.name || conv.id}」\n${text}` + note,
            data: { action: t, conversation: conv, text: text.slice(0, 8000), refresh: fresh.res },
          };
        }

        // search
        const keyword = String(ctx.params["keyword"] ?? "");
        const conv =
          ctx.params["name"] !== undefined || ctx.params["conversation_id"] !== undefined
            ? resolveConversation(
                conversations,
                textOf(ctx.params["name"]),
                textOf(ctx.params["conversation_id"]),
              )
            : null;
        if (conv === null && (ctx.params["name"] !== undefined || ctx.params["conversation_id"] !== undefined)) {
          throw new WecomQueryError("conversation_not_found", "没有这个会话；先跑 chats 看名字");
        }
        const hits = searchMessages(ctx.paths, {
          keyword,
          days: intOf(ctx.params["days"], 30),
          limit: intOf(ctx.params["limit"], 50),
          conv,
          since: ctx.params["since"] as number | undefined,
          until: ctx.params["until"] as number | undefined,
          names: byId,
        });
        if (hits.length === 0) {
          return {
            summary: `最近 ${ctx.params["days"]} 天没有含「${keyword}」的消息` + note,
            data: { action: t, hits: [], refresh: fresh.res },
          };
        }
        const lines = hits.map((h) => {
          const place = h.conversationName === "" ? h.conversationId : h.conversationName;
          return `[${fmtTime(h.sendTime)}] ${place} · ${h.sender}: ${h.text}`;
        });
        return {
          summary: `命中 ${hits.length} 条（最多显示 ${ctx.params["limit"]} 条）：\n${lines.join("\n")}` + note,
          data: { action: t, hits, refresh: fresh.res },
        };
      };
      try {
        if (typed === "send") {
          // 发送走零侵入驱动 CLI：白名单 + 标题 OCR 核对都在驱动里做，这里只转发。
          const to = String(ctx.params["to"] ?? "");
          const text = String(ctx.params["text"] ?? "");
          const dry = ctx.params["dry_run"] === true;
          const args = ["send", "--to", to, "--text", text];
          if (dry) args.push("--dry-run");
          const out = parseDriverOutcome(driverRunner(driverPath, args));
          const sent = out["sent"] === true;
          const title = typeof out["verified_title"] === "string" ? out["verified_title"].trim() : "";
          return {
            summary: dry
              ? `预检通过：会发到「${to}」（标题核对：${title === "" ? "无" : title}），尚未发送`
              : `已发送到「${to}」（标题核对：${title === "" ? "无" : title}）`,
            data: { action: typed, to, dry_run: dry, sent, verified_title: title },
          };
        }
        if (typed === "refresh") {
          const force = ctx.params["force"] === true;
          const stale = refresher.staleness(ctx.paths);
          const res = await refresher.refresh(force);
          const lines = [
            res.ok
              ? res.skipped === true
                ? "解密库本来就是新快照（源库没变），没有重刷"
                : "已把加密源库重新解密到本地快照"
              : `刷新失败：${res.reason ?? "原因不明"}`,
          ];
          if (typeof res.messages === "number") {
            const latest = typeof res.latest === "number" && res.latest > 0 ? `，最新 ${fmtTime(res.latest)}` : "";
            lines.push(`消息 ${res.messages} 条${latest}`);
          }
          if (typeof res.conversations === "number") {
            lines.push(`会话 ${res.conversations} 个，用户 ${res.users ?? "?"} 个`);
          }
          if (typeof res.elapsed === "number") lines.push(`耗时 ${res.elapsed}s`);
          if (!res.ok) lines.push(refreshNote(res, stale));
          return { summary: lines.join("\n"), data: { action: typed, refresh: res } };
        }
        // 读类动作：刷新后再取一次 mtime（刷成功就报新时间，刷不动就报旧快照的时间），出口统一带数据时间。
        const raw = await readTyped(typed);
        return withDataAge(raw, wecomDataAge(refresher, ctx.paths));
      } catch (err) {
        if (err instanceof WecomQueryError) throw err;
        throw new WecomQueryError("query_failed", `读企业微信库失败：${(err as Error).message}`);
      }
    },

    errorCode(err) {
      return err instanceof WecomQueryError ? err.code : "unexpected";
    },

    stepArgs(action, _req, ctx, extra) {
      return {
        tool: WECOM_TOOL_NAME,
        action,
        params: ctx.params,
        task_id: extra.taskId,
        approval_id: extra.approvalId,
      };
    },

    resultArtifact(action, _req, ctx, extra) {
      return { ok: true, tool: WECOM_TOOL_NAME, action, params: ctx.params, data: extra.data };
    },

    lockResource() {
      // 只读打开 SQLite 副本，不抢单例锁。
      return null;
    },
  };

  return {
    paths,
    run: (req: HandRequest, overrides?: HandRunOverrides) =>
      runHandShell(deps, req, spec, overrides),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
