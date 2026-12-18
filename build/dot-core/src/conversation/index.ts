/**
 * src/conversation/index.ts —— 大脑的「共享近期对话」存储（工单 03，2026-12-18）。
 *
 * 所有入口共享的一份近期对话，按用户聚合（取代入口自己存的 feishu-chat-history.json）：
 * - 默认每用户保留最近 12 轮「用户原话 + 回答正文」、总渲染长度 ≤ 4000 字、最多 200 个用户；
 *   可用 opts(turns/maxChars/maxUsers) 或环境变量 DOT_CONVERSATION_TURNS /
 *   DOT_CONVERSATION_MAX_CHARS / DOT_CONVERSATION_MAX_USERS 覆盖；turns=0 关闭（不读不写）。
 * - 落盘 <dot>/state/conversation.json（DOT_CONVERSATION_FILE 可覆盖）；坏 JSON / 坏结构 /
 *   残缺条目一律当空并记日志，绝不抛；写盘失败只在内存里保留、记日志。
 * - 只存用户原话与回答正文，不存工具原始输出、凭据、token。
 * - 现有飞书单聊历史 state/feishu-chat-history.json 可一次性幂等迁入（迁移标记落盘，
 *   重复执行不重复写入）。
 * - 直答（统一消息入口）与任务（按任务 source_ref 里的用户/会话键）都读同一份。
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const CONVERSATION_DEFAULT_TURNS = 12;
export const CONVERSATION_DEFAULT_MAX_CHARS = 4000;
export const CONVERSATION_MAX_USERS = 200;
export const CONVERSATION_FILE_VERSION = 1;
export const CONVERSATION_FILE_NAME = "conversation.json";
export const CONVERSATION_HEADER = "最近几轮对话（旧的在前）：";

const MIGRATION_KEY_FEISHU = "feishu-chat-history";

export type ConversationEnv = Record<string, string | undefined>;

export interface ConversationTurn {
  user: string;
  reply: string;
}

export interface ConversationLimits {
  turns?: number;
  maxChars?: number;
  maxUsers?: number;
}

export interface ConversationStoreOptions extends ConversationLimits {
  path?: string;
  env?: ConversationEnv;
  log?: (line: string) => void;
  now?: () => Date;
}

export interface FeishuMigrationResult {
  migrated: boolean;
  users: number;
  turns: number;
  reason?: string;
}

interface MigrationRecord {
  at: string;
  users: number;
  turns: number;
}

interface ResolvedLimits {
  turns: number;
  maxChars: number;
  maxUsers: number;
}

export interface ConversationStore {
  path: string;
  /** 取某用户的近期对话文本（没有/关闭时返回空串）。 */
  context(userKey: string, opts?: ConversationLimits): string;
  /** 记一轮用户原话 + 回答正文；成功返回 true（写盘失败仍保留内存并返回 true）。 */
  append(userKey: string, userText: string, replyText: string, opts?: ConversationLimits): boolean;
  /** 把旧飞书单聊历史一次性迁入；重复执行不重复写入。 */
  migrateFromFeishuHistory(filePath: string): FeishuMigrationResult;
}

/** 生产默认路径；DOT_CONVERSATION_FILE 显式给了就用它（测试注入临时路径）。 */
export function resolveConversationPath(
  env: ConversationEnv = process.env,
  homeDir: string = homedir(),
): string {
  const override = env?.DOT_CONVERSATION_FILE;
  if (typeof override === "string" && override.trim() !== "") return override.trim();
  return join(homeDir, ".allbot", "dot", "state", CONVERSATION_FILE_NAME);
}

function intFromEnv(env: ConversationEnv, key: string, fallback: number): number {
  const raw = env?.[key];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return fallback;
  return n;
}

function resolveLimits(opts: ConversationLimits & { env?: ConversationEnv } = {}): ResolvedLimits {
  const env = opts.env ?? process.env;
  const turns =
    Number.isInteger(opts.turns) && (opts.turns as number) >= 0
      ? (opts.turns as number)
      : intFromEnv(env, "DOT_CONVERSATION_TURNS", CONVERSATION_DEFAULT_TURNS);
  const maxCharsEnv = intFromEnv(env, "DOT_CONVERSATION_MAX_CHARS", CONVERSATION_DEFAULT_MAX_CHARS);
  const maxChars =
    Number.isInteger(opts.maxChars) && (opts.maxChars as number) > 0
      ? (opts.maxChars as number)
      : maxCharsEnv > 0
        ? maxCharsEnv
        : CONVERSATION_DEFAULT_MAX_CHARS;
  const maxUsersEnv = intFromEnv(env, "DOT_CONVERSATION_MAX_USERS", CONVERSATION_MAX_USERS);
  const maxUsers =
    Number.isInteger(opts.maxUsers) && (opts.maxUsers as number) > 0
      ? (opts.maxUsers as number)
      : maxUsersEnv > 0
        ? maxUsersEnv
        : CONVERSATION_MAX_USERS;
  return { turns, maxChars, maxUsers };
}

function cleanTurns(value: unknown): ConversationTurn[] {
  const out: ConversationTurn[] = [];
  if (!Array.isArray(value)) return out;
  for (const turn of value) {
    if (turn === null || typeof turn !== "object") continue;
    const rec = turn as Record<string, unknown>;
    const user = typeof rec.user === "string" ? rec.user.trim() : "";
    const reply = typeof rec.reply === "string" ? rec.reply.trim() : "";
    if (user === "" || reply === "") continue;
    out.push({ user, reply });
  }
  return out;
}

function renderTurns(turns: readonly ConversationTurn[]): string {
  const lines: string[] = [];
  for (const turn of turns) {
    lines.push(`问：${turn.user}`);
    lines.push(`答：${turn.reply}`);
  }
  return `${CONVERSATION_HEADER}\n${lines.join("\n")}`;
}

/** 裁到每用户轮数/总长上限：只留最近 turns 轮，再从最旧一轮丢到不超 maxChars。 */
function trimTurns(turns: ConversationTurn[], limits: ResolvedLimits): ConversationTurn[] {
  if (limits.turns <= 0) return [];
  let kept = turns.slice(Math.max(0, turns.length - limits.turns));
  while (kept.length > 1 && renderTurns(kept).length > limits.maxChars) kept = kept.slice(1);
  return kept.map((t) => ({ user: t.user, reply: t.reply }));
}

function lruTrim(users: Map<string, ConversationTurn[]>, maxUsers: number): void {
  while (users.size > maxUsers) {
    const oldest = users.keys().next().value;
    if (oldest === undefined) break;
    users.delete(oldest);
  }
}

function readJsonFile(path: string, log?: (line: string) => void): unknown {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code !== "ENOENT") {
      log?.(`共享近期对话：状态文件读不了，先当空（${String(err).slice(0, 120)}）`);
    }
    return undefined;
  }
  if (raw.trim() === "") return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    log?.(`共享近期对话：文件不是合法 JSON，先当空（${String(err).slice(0, 120)}）`);
    return undefined;
  }
}

function parseMigrations(value: unknown): Record<string, MigrationRecord> {
  const out: Record<string, MigrationRecord> = {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.at !== "string" || rec.at.trim() === "") continue;
    out[key] = {
      at: rec.at,
      users: typeof rec.users === "number" && Number.isFinite(rec.users) ? rec.users : 0,
      turns: typeof rec.turns === "number" && Number.isFinite(rec.turns) ? rec.turns : 0,
    };
  }
  return out;
}

function parseFileData(
  value: unknown,
  limits: ResolvedLimits,
  log?: (line: string) => void,
): { users: Map<string, ConversationTurn[]>; migrations: Record<string, MigrationRecord> } {
  const users = new Map<string, ConversationTurn[]>();
  if (limits.turns <= 0) return { users, migrations: {} };
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { users, migrations: {} };
  const rec = value as Record<string, unknown>;
  if (!Array.isArray(rec.users)) {
    if (Object.keys(rec).length > 0) {
      log?.("共享近期对话：状态文件结构不对（缺 users 数组），先当空");
    }
    return { users, migrations: parseMigrations(rec.migrations) };
  }
  for (const entry of rec.users) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const userId = typeof item.userId === "string" ? item.userId.trim() : "";
    if (userId === "") continue;
    const cleaned = cleanTurns(item.turns);
    if (cleaned.length === 0) continue;
    const trimmed = trimTurns(cleaned, limits);
    if (trimmed.length === 0) continue;
    // 重复 userId 以后一条为准，并保持最近使用在末尾的顺序。
    users.delete(userId);
    users.set(userId, trimmed);
  }
  lruTrim(users, limits.maxUsers);
  return { users, migrations: parseMigrations(rec.migrations) };
}

function writeJsonAtomic(filePath: string, value: unknown, log?: (line: string) => void): boolean {
  const body = JSON.stringify(value);
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const cleanup = (): void => {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // 临时文件清不掉不影响
    }
  };
  try {
    mkdirSync(dirname(filePath), { recursive: true });
  } catch (err) {
    log?.(`共享近期对话：建目录失败（${String(err).slice(0, 120)}）`);
    return false;
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeFileSync(tmp, body, "utf8");
      renameSync(tmp, filePath);
      return true;
    } catch (err) {
      cleanup();
      if (attempt < 2) continue;
      log?.(`共享近期对话：改名失败，退回直接写（${String(err).slice(0, 120)}）`);
      try {
        writeFileSync(filePath, body, "utf8");
        return true;
      } catch (err2) {
        log?.(`共享近期对话：直接写也失败（${String(err2).slice(0, 120)}）`);
        return false;
      }
    }
  }
  return false;
}

/**
 * 创建共享近期对话存储：构造时读盘恢复（坏数据当空），append 后落盘。
 */
export function createConversationStore(opts: ConversationStoreOptions = {}): ConversationStore {
  const env = opts.env ?? process.env;
  const log = opts.log;
  const now = opts.now ?? (() => new Date());
  const path = opts.path ?? resolveConversationPath(env);
  const baseLimits = resolveLimits({ ...opts, env });

  const loaded = parseFileData(readJsonFile(path, log), baseLimits, log);
  const users = loaded.users;
  const migrations = loaded.migrations;

  const limitsFor = (override?: ConversationLimits): ResolvedLimits => {
    if (override === undefined) return baseLimits;
    const merged: ConversationLimits = {};
    if (override.turns !== undefined) merged.turns = override.turns;
    if (override.maxChars !== undefined) merged.maxChars = override.maxChars;
    if (override.maxUsers !== undefined) merged.maxUsers = override.maxUsers;
    return resolveLimits({ ...merged, env });
  };

  const persist = (limits: ResolvedLimits): void => {
    const serialized: Array<{ userId: string; turns: ConversationTurn[] }> = [];
    for (const [userId, rawTurns] of users) {
      const key = String(userId).trim();
      if (key === "") continue;
      const cleaned = cleanTurns(rawTurns);
      if (cleaned.length === 0) continue;
      const trimmed = trimTurns(cleaned, limits);
      if (trimmed.length === 0) continue;
      serialized.push({ userId: key, turns: trimmed });
    }
    const kept = serialized.slice(Math.max(0, serialized.length - limits.maxUsers));
    const payload: Record<string, unknown> = {
      version: CONVERSATION_FILE_VERSION,
      users: kept,
    };
    if (Object.keys(migrations).length > 0) payload.migrations = migrations;
    writeJsonAtomic(path, payload, log);
  };

  return {
    path,
    context(userKey: string, override?: ConversationLimits): string {
      const limits = limitsFor(override);
      if (limits.turns <= 0) return "";
      const key = String(userKey ?? "").trim();
      if (key === "") return "";
      const turns = users.get(key);
      if (turns === undefined || turns.length === 0) return "";
      // LRU touch：读也算用过。
      users.delete(key);
      users.set(key, turns);

      let slice = turns.slice(Math.max(0, turns.length - limits.turns));
      let text = renderTurns(slice);
      while (text.length > limits.maxChars && slice.length > 1) {
        slice = slice.slice(1);
        text = renderTurns(slice);
      }
      if (text.length > limits.maxChars) text = text.slice(text.length - limits.maxChars);
      return text;
    },
    append(userKey: string, userText: string, replyText: string, override?: ConversationLimits): boolean {
      const limits = limitsFor(override);
      if (limits.turns <= 0) return false;
      const key = String(userKey ?? "").trim();
      const user = String(userText ?? "").trim();
      const reply = String(replyText ?? "").trim();
      if (key === "" || user === "" || reply === "") return false;

      const kept = users.get(key) ?? [];
      kept.push({ user, reply });
      const trimmed = trimTurns(kept, limits);
      users.delete(key);
      users.set(key, trimmed);
      lruTrim(users, limits.maxUsers);
      persist(limits);
      return true;
    },
    migrateFromFeishuHistory(filePath: string): FeishuMigrationResult {
      if (baseLimits.turns <= 0) return { migrated: false, users: 0, turns: 0, reason: "disabled" };
      if (migrations[MIGRATION_KEY_FEISHU] !== undefined) {
        return { migrated: false, users: 0, turns: 0, reason: "already_migrated" };
      }
      let raw: string;
      try {
        raw = readFileSync(filePath, "utf8");
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code !== "ENOENT") {
          log?.(`共享近期对话：旧飞书历史读不了（${String(err).slice(0, 120)}）`);
        }
        return { migrated: false, users: 0, turns: 0, reason: code === "ENOENT" || code === undefined ? "missing" : "unreadable" };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch (err) {
        log?.(`共享近期对话：旧飞书历史不是合法 JSON，先跳过（${String(err).slice(0, 120)}）`);
        return { migrated: false, users: 0, turns: 0, reason: "invalid" };
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        log?.("共享近期对话：旧飞书历史结构不对，先跳过");
        return { migrated: false, users: 0, turns: 0, reason: "invalid" };
      }
      const legacyChats = (parsed as Record<string, unknown>).chats;
      if (!Array.isArray(legacyChats)) {
        log?.("共享近期对话：旧飞书历史缺 chats 数组，先跳过");
        return { migrated: false, users: 0, turns: 0, reason: "invalid" };
      }

      let importedUsers = 0;
      let importedTurns = 0;
      for (const entry of legacyChats) {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
        const item = entry as Record<string, unknown>;
        const chatId = typeof item.chatId === "string" ? item.chatId.trim() : "";
        if (chatId === "") continue;
        const cleaned = cleanTurns(item.turns);
        if (cleaned.length === 0) continue;
        const existing = users.get(chatId) ?? [];
        const seen = new Set(existing.map((t) => `${t.user}\u0000${t.reply}`));
        const fresh = cleaned.filter((t) => {
          const key = `${t.user}\u0000${t.reply}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        const merged = trimTurns([...fresh, ...existing], baseLimits);
        if (merged.length === 0) continue;
        users.delete(chatId);
        users.set(chatId, merged);
        importedUsers += 1;
        importedTurns += fresh.length;
      }
      lruTrim(users, baseLimits.maxUsers);
      migrations[MIGRATION_KEY_FEISHU] = {
        at: now().toISOString(),
        users: importedUsers,
        turns: importedTurns,
      };
      persist(baseLimits);
      return { migrated: true, users: importedUsers, turns: importedTurns };
    },
  };
}

// ── 进程内共享单例（路由与工人读同一份、同一路径） ────────────────────────────

let sharedStore: ConversationStore | null = null;
let sharedStorePath: string | null = null;

export function getSharedConversationStore(opts: ConversationStoreOptions = {}): ConversationStore {
  const path = opts.path ?? resolveConversationPath(opts.env ?? process.env);
  if (sharedStore === null || sharedStorePath !== path) {
    sharedStore = createConversationStore({ ...opts, path });
    sharedStorePath = path;
  }
  return sharedStore;
}

/** 测试用：丢掉进程内单例（换临时目录/路径前调）。 */
export function resetSharedConversationStore(): void {
  sharedStore = null;
  sharedStorePath = null;
}

/** 从任务 source_ref（统一消息入口建任务时带 user_id/session_id）取全部对话键，按优先级去重。 */
export function conversationKeysFromSourceRef(sourceRef: string | null | undefined): string[] {
  if (typeof sourceRef !== "string" || sourceRef.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(sourceRef) as unknown;
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const rec = parsed as Record<string, unknown>;
  const keys: string[] = [];
  for (const field of ["user_id", "userId", "session_id", "sessionId"]) {
    const value = rec[field];
    if (typeof value === "string" && value.trim() !== "") {
      const key = value.trim();
      if (!keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

/** 从任务 source_ref 取首选对话用户键；不是对象 / 没有键时返回 null（不读盘）。 */
export function conversationUserKeyFromSourceRef(sourceRef: string | null | undefined): string | null {
  return conversationKeysFromSourceRef(sourceRef)[0] ?? null;
}

/**
 * 任务侧读共享近期对话：按 source_ref 里的 user_id → session_id 依次找，取第一个有内容的键。
 * 旧飞书历史按 chatId 迁入、直答续写也在 session_id 上；只认 user_id 会读不到。
 * 没有键或读不到返回空串。
 */
export function conversationContextForTask(
  sourceRef: string | null | undefined,
  opts: ConversationStoreOptions = {},
): string {
  const keys = conversationKeysFromSourceRef(sourceRef);
  if (keys.length === 0) return "";
  try {
    const store = getSharedConversationStore(opts);
    for (const key of keys) {
      const ctx = store.context(key);
      if (ctx !== "") return ctx;
    }
  } catch {
    // 共享近期对话读不了不影响任务执行
  }
  return "";
}
