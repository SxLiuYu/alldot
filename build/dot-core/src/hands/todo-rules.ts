/**
 * src/hands/todo-rules.ts —— 用户自己维护个人待办口径的手（只有工人能用）。
 *
 * show：只读，回当前规则（没有文件就明说没有）；落 1 档，不出卡。
 * update：按补丁增删三类规则条目，永远出审批卡；批准后由这只手自己备份、原子写入
 * ~/.allbot/dot/todo-rules.json。写入路径由 opts.rulesPath 注入，参数里没有路径。
 *
 * 闸门只收 { tool, action }：补丁和路径都不能进 GateInput（judge.ts 对 .allbot/dot/
 * 的写动作直接判 6 档，且 labelText 会读 args 里的语义键）。判档缺口在 adjustVerdict
 * 里按动作补齐。文件读写、备份、锁、改名重试全包在 try/catch 里，错误统一转成
 * todo_rules_failed，不让 SyntaxError/EACCES 之类冒到 runHandShell 外面。
 */

import * as nodeFs from "node:fs";
import {
  normalizeTodoRules,
  TODO_RULES_MAX_BYTES,
  TODO_SOURCE_LABELS,
} from "../reply/todo-source.ts";
import {
  runHandShell,
  type HandActResult,
  type HandApprovalCard,
  type HandData,
  type HandDeps,
  type HandOutcome,
  type HandPrepareResult,
  type HandRequest,
  type HandResultExtra,
  type HandRunOverrides,
  type HandSpec,
} from "./shell.ts";
import { createHandTool } from "./hand-tool.ts";
import type { TierVerdict } from "../gate/types.ts";

import { TODO_RULES_TOOL_NAME } from "./tool-names.ts";
export { TODO_RULES_TOOL_NAME };

export const TODO_RULES_TOOL_DESCRIPTION = [
  "todo_rules：show 看当前待办口径（只读）；update 按 params.add / params.remove 增删条目（要审批）。",
  "三类口径：ignoreConversations（忽略会话，source 取 email/wechat/wecom/feishu 之一，nameContains≤100字）、",
  "explicitOnlyTopics（这些主题只有明确要求时才提醒）、alwaysRemindTopics（这些主题每次都提醒）。",
  "add/remove 同形状；同一条既 add 又 remove 等于编辑。单次合计最多 10 条，每类最多 50 条，关键词最多 20 项、每项≤50字。",
].join("");

const CLASS_KEYS = ["ignoreConversations", "explicitOnlyTopics", "alwaysRemindTopics"] as const;
type RuleClass = (typeof CLASS_KEYS)[number];
const CLASS_LABELS: Record<RuleClass, string> = {
  ignoreConversations: "忽略会话",
  explicitOnlyTopics: "只认明确要求",
  alwaysRemindTopics: "总是提醒",
};
const PATCH_MAX_ENTRIES = 10;
const CLASS_MAX_ENTRIES = 50;
const NAME_MAX_CHARS = 100;
const KEYWORDS_MAX_ITEMS = 20;
const KEYWORD_MAX_CHARS = 50;

interface IgnoreEntry {
  source: string;
  nameContains: string;
}
interface TopicEntry {
  keywords: string[];
}
type ValidEntry = IgnoreEntry | TopicEntry;
type ClassEntries = Partial<Record<RuleClass, ValidEntry[]>>;
interface TodoPatch {
  add?: ClassEntries;
  remove?: ClassEntries;
}
interface Counts {
  ignoreConversations: number;
  explicitOnlyTopics: number;
  alwaysRemindTopics: number;
}
interface ReadState {
  kind: "missing" | "empty" | "no_rules" | "large" | "read_error" | "parse_error" | "non_object" | "bad_shape" | "object";
  obj: Record<string, unknown>;
  invalidEntries: number;
  counts: Counts;
}
interface Plan {
  next: Record<string, unknown>;
  added: number;
  removed: number;
  removedDuplicates: number;
  after: Counts;
  overLimitOld: number;
}

/** 测试可替换文件操作；默认全走 node:fs。失败路径不靠 chmod 造，靠这里注入抛错。 */
export interface TodoRulesFs {
  lstatSync(path: string): { isSymbolicLink(): boolean; mtimeMs: number };
  statSync(path: string): { size: number };
  readFileSync(path: string, encoding: "utf8"): string;
  copyFileSync(src: string, dest: string): void;
  openSync(path: string, flags: string): number;
  writeFileSync(fd: number, data: string, encoding: "utf8"): void;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
  unlinkSync(path: string): void;
  renameSync(from: string, to: string): void;
}

const defaultFs: TodoRulesFs = {
  lstatSync: (p) => nodeFs.lstatSync(p),
  statSync: (p) => nodeFs.statSync(p),
  readFileSync: (p, enc) => nodeFs.readFileSync(p, enc),
  copyFileSync: (src, dest) => nodeFs.copyFileSync(src, dest),
  openSync: (p, flags) => nodeFs.openSync(p, flags),
  writeFileSync: (fd, data, enc) => nodeFs.writeFileSync(fd, data, enc),
  fsyncSync: (fd) => nodeFs.fsyncSync(fd),
  closeSync: (fd) => nodeFs.closeSync(fd),
  unlinkSync: (p) => nodeFs.unlinkSync(p),
  renameSync: (from, to) => nodeFs.renameSync(from, to),
};

export interface TodoRulesHandOptions {
  /** 与读取器 index.ts 的 rulesPath 用同一个表达式。 */
  rulesPath: string;
  /** 只在测试里替换；生产不传。 */
  fs?: TodoRulesFs;
  /** 测试用固定时钟，用来复现同一毫秒的备份撞名。 */
  now?: () => Date;
}

interface TodoRulesContext {
  rulesPath: string;
  fs: TodoRulesFs;
  now: () => Date;
  logger?: (level: "info" | "warn" | "error", message: string) => void;
  action: "show" | "update";
  patch: TodoPatch;
  state: ReadState;
  plan: Plan | null;
  counts: Counts;
  summary: string;
}

class TodoRulesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TodoRulesError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function emptyCounts(): Counts {
  return { ignoreConversations: 0, explicitOnlyTopics: 0, alwaysRemindTopics: 0 };
}

/** 与 todo-source.ts 的 normalizedKeywords 同口径：非字符串与空串丢掉、trim + 小写。 */
function normalizedKeywords(value: unknown): string[] {
  const raw = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const keyword = item.trim().toLowerCase();
    if (keyword !== "") out.push(keyword);
  }
  return [...new Set(out)];
}

/** 主题相等键：排序后 JSON.stringify，避免 \u0000 拼接把 ["a\u0000b"] 和 ["a","b"] 算同一条。 */
function topicKey(keywords: readonly string[]): string {
  return `t:${JSON.stringify(normalizedKeywords(keywords).sort())}`;
}

/** 相等判断、批内去重、主题键三处共用这一套。 */
function entryKey(entry: ValidEntry): string {
  if (isIgnoreEntry(entry)) {
    return `i:${entry.source}:${entry.nameContains.trim().toLowerCase()}`;
  }
  return topicKey(entry.keywords);
}

function isIgnoreEntry(entry: ValidEntry): entry is IgnoreEntry {
  return Object.hasOwn(entry, "source");
}

function normalizedEntryKey(value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  const source = value["source"];
  const nameContains = value["nameContains"];
  if (typeof source === "string" && Object.hasOwn(TODO_SOURCE_LABELS, source)) {
    if (typeof nameContains !== "string" || nameContains.trim() === "") return null;
    return `i:${source}:${nameContains.trim().toLowerCase()}`;
  }
  if (Object.hasOwn(value, "keywords")) {
    const keywords = normalizedKeywords(value["keywords"]);
    if (keywords.length === 0) return null;
    return topicKey(keywords);
  }
  return null;
}

/** CSV 里的旧条目用读取器自己的口径判「认不认」，不另写一套。 */
function recognizedCount(obj: Record<string, unknown>, cls: RuleClass): { total: number; invalid: number } {
  const raw = obj[cls];
  if (!Array.isArray(raw)) return { total: 0, invalid: 0 };
  let invalid = 0;
  for (const item of raw) {
    if (normalizeTodoRules({ [cls]: [item] })[cls].length !== 1) invalid += 1;
  }
  return { total: raw.length, invalid };
}

function readForUpdate(path: string, fs: TodoRulesFs): ReadState {
  const empty: ReadState = {
    kind: "missing",
    obj: {},
    invalidEntries: 0,
    counts: emptyCounts(),
  };
  try {
    if (fs.statSync(path).size > TODO_RULES_MAX_BYTES) {
      return { ...empty, kind: "large" };
    }
  } catch (err) {
    if (!isEnoent(err)) return { ...empty, kind: "read_error" };
    return empty;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  } catch (err) {
    if (isEnoent(err)) return empty;
    return { ...empty, kind: "read_error" };
  }
  if (raw.trim() === "") return { ...empty, kind: "empty" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...empty, kind: "parse_error" };
  }
  // 只有 null 和空数组当「没有规则」；非空数组（例如 [{...}]）是格式不对，不能覆盖。
  if (parsed === null || (Array.isArray(parsed) && parsed.length === 0)) return { ...empty, kind: "no_rules" };
  if (!isPlainObject(parsed)) return { ...empty, kind: "non_object" };
  let invalidEntries = 0;
  for (const cls of CLASS_KEYS) {
    if (parsed[cls] !== undefined && !Array.isArray(parsed[cls])) {
      return { ...empty, kind: "bad_shape", obj: parsed };
    }
    invalidEntries += recognizedCount(parsed, cls).invalid;
  }
  const n = normalizeTodoRules(parsed);
  return {
    kind: "object",
    obj: parsed,
    invalidEntries,
    counts: {
      ignoreConversations: n.ignoreConversations.length,
      explicitOnlyTopics: n.explicitOnlyTopics.length,
      alwaysRemindTopics: n.alwaysRemindTopics.length,
    },
  };
}

function isEnoent(err: unknown): boolean {
  return err !== null && typeof err === "object" && (err as { code?: unknown }).code === "ENOENT";
}

function bad(message: string): { ok: false; code: "bad_action"; text: string } {
  return { ok: false, code: "bad_action", text: message };
}

function validatePatch(params: Record<string, unknown> | undefined): { patch?: TodoPatch; text?: string } {
  const raw = params === undefined ? {} : params;
  if (!isPlainObject(raw)) return { text: "参数不对：补丁要放在 params 里。" };
  // 工人 executeHand 会把顶层 task_id 铺平进 params（local-worker.ts:1253-1258），
  // 这是壳键，不是补丁字段。只认 add / remove / task_id。
  const unexpected = Object.keys(raw).filter((k) => k !== "add" && k !== "remove" && k !== "task_id");
  if (unexpected.length > 0) return { text: "补丁里有多余字段，只认 add 和 remove。" };
  const patch: TodoPatch = {};
  let total = 0;
  for (const side of ["add", "remove"] as const) {
    const sideValue = raw[side];
    if (sideValue === undefined) continue;
    if (!isPlainObject(sideValue)) return { text: `补丁 ${side} 不是对象。` };
    const sideKeys = Object.keys(sideValue);
    if (sideKeys.some((k) => !CLASS_KEYS.includes(k as RuleClass))) {
      return { text: `补丁 ${side} 里有多余的类型。` };
    }
    const entries: ClassEntries = {};
    for (const cls of CLASS_KEYS) {
      const value = sideValue[cls];
      if (value === undefined) continue;
      if (!Array.isArray(value)) return { text: `补丁 ${side}/${cls} 不是数组。` };
      total += value.length;
      if (total > PATCH_MAX_ENTRIES) {
        return { text: `单次补丁合计最多 ${PATCH_MAX_ENTRIES} 条。` };
      }
      const cleaned: ValidEntry[] = [];
      const seen = new Set<string>();
      for (let i = 0; i < value.length; i += 1) {
        const parsed = validateEntry(cls, value[i], i + 1);
        if ("text" in parsed) return { text: parsed.text };
        const key = entryKey(parsed.entry);
        if (seen.has(key)) {
          return { text: `补丁 ${side}/${cls} 第 ${i + 1} 条和前面重复。` };
        }
        seen.add(key);
        cleaned.push(parsed.entry);
      }
      entries[cls] = cleaned;
    }
    patch[side] = entries;
  }
  const sideCount = (side: ClassEntries | undefined): number =>
    side === undefined ? 0 : CLASS_KEYS.reduce((sum, cls) => sum + (side[cls]?.length ?? 0), 0);
  if (sideCount(patch.add) === 0 && sideCount(patch.remove) === 0) {
    return { text: "补丁是空的：add 和 remove 至少填一个。" };
  }
  return { patch };
}

function validateEntry(
  cls: RuleClass,
  value: unknown,
  index: number,
): { entry: ValidEntry } | { text: string } {
  const where = `补丁第 ${index} 条（${CLASS_LABELS[cls]}）`;
  if (!isPlainObject(value)) return { text: `${where}不是对象。` };
  const allowed = cls === "ignoreConversations" ? ["source", "nameContains"] : ["keywords"];
  if (Object.keys(value).some((k) => !allowed.includes(k))) {
    return { text: `${where}有多余字段。` };
  }
  if (cls === "ignoreConversations") {
    const source = value["source"];
    const nameContains = value["nameContains"];
    if (typeof source !== "string" || !Object.hasOwn(TODO_SOURCE_LABELS, source)) {
      return { text: `${where}的 source 写错了。` };
    }
    if (typeof nameContains !== "string" || nameContains.trim() === "") {
      return { text: `${where}的 nameContains 是空值。` };
    }
    const trimmed = nameContains.trim();
    if (trimmed.length > NAME_MAX_CHARS) return { text: `${where}的 nameContains 超过上限。` };
    return { entry: { source, nameContains: trimmed } };
  }
  const raw = value["keywords"];
  if (!Array.isArray(raw) || raw.length === 0) return { text: `${where}的 keywords 不是非空数组。` };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || item.trim() === "") {
      return { text: `${where}的 keywords 里有不是字符串或空串的项。` };
    }
    const trimmed = item.trim();
    if (trimmed.length > KEYWORD_MAX_CHARS) return { text: `${where}的关键词超过长度上限。` };
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed);
    if (out.length > KEYWORDS_MAX_ITEMS) {
      return { text: `${where}的关键词超过 ${KEYWORDS_MAX_ITEMS} 项。` };
    }
  }
  return { entry: { keywords: out } };
}

function planPatch(state: ReadState, patch: TodoPatch): { plan?: Plan; text?: string } {
  // 文件不存在/空/null/[] 都按空规则继续，允许创建；别的情况（坏 JSON、超大、非对象、
  // 三类不是数组、条目读不出）在 prepare 和 act 里都拒。
  if (state.kind !== "object" && state.kind !== "missing" && state.kind !== "empty" && state.kind !== "no_rules") {
    return { text: "待办口径文件读不出或格式不对，先手工清理。" };
  }
  if (state.invalidEntries > 0) {
    return { text: `旧文件里有 ${state.invalidEntries} 条读不出，先手工清理，这次不改。` };
  }
  const next: Record<string, unknown> = { ...state.obj };
  let added = 0;
  let removed = 0;
  let removedDuplicates = 0;
  let overLimitOld = 0;
  const after = emptyCounts();
  for (const cls of CLASS_KEYS) {
    const oldArr = (Array.isArray(state.obj[cls]) ? state.obj[cls] : []) as unknown[];
    overLimitOld += Math.max(0, oldArr.length - CLASS_MAX_ENTRIES);
  }
  for (const cls of CLASS_KEYS) {
    const adds = patch.add?.[cls];
    const removes = patch.remove?.[cls];
    const oldArr = (Array.isArray(state.obj[cls]) ? state.obj[cls] : []) as unknown[];
    if (adds === undefined && removes === undefined) {
      after[cls] = oldArr.length;
      continue;
    }
    const removeKeys = new Set((removes ?? []).map(entryKey));
    for (const key of removeKeys) {
      if (!oldArr.some((entry) => normalizedEntryKey(entry) === key)) {
        return { text: `${CLASS_LABELS[cls]}要删的条目不在文件里，这次不改。` };
      }
    }
    let kept = 0;
    const filtered: unknown[] = [];
    for (const entry of oldArr) {
      const key = normalizedEntryKey(entry);
      if (key !== null && removeKeys.has(key)) {
        removed += 1;
        kept += 1;
        continue;
      }
      filtered.push(entry);
    }
    removedDuplicates += Math.max(0, kept - removeKeys.size);
    const existing = new Set(filtered.map((entry) => normalizedEntryKey(entry)).filter((k): k is string => k !== null));
    for (const entry of adds ?? []) {
      const key = entryKey(entry);
      if (existing.has(key)) {
        return { text: `${CLASS_LABELS[cls]}里已有这条，不用再写。` };
      }
      existing.add(key);
      filtered.push({ ...entry, ...(isIgnoreEntry(entry) ? {} : { keywords: [...entry.keywords] }) });
      added += 1;
    }
    // 只有「加了之后」超过上限才拒；旧文件本来就超限、这次只删不加时放行。
    if ((adds ?? []).length > 0 && filtered.length > CLASS_MAX_ENTRIES) {
      return { text: `${CLASS_LABELS[cls]}加了以后超过 ${CLASS_MAX_ENTRIES} 条。` };
    }
    after[cls] = filtered.length;
    next[cls] = filtered;
  }
  return { plan: { next, added, removed, removedDuplicates, after, overLimitOld } };
}

/** 同一张卡：换 add 顺序、换关键词顺序、改大小写都得到同一个主题键。 */
function canonicalTodoPatch(patch: TodoPatch): Record<string, unknown> {
  const side = (entries: ClassEntries | undefined): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const cls of CLASS_KEYS) {
      const list = entries?.[cls];
      if (list === undefined || list.length === 0) continue;
      const canonical = list.map((entry) =>
        isIgnoreEntry(entry)
          ? { source: entry.source, nameContains: entry.nameContains.trim().toLowerCase() }
          : { keywords: [...new Set(entry.keywords.map((k) => k.trim().toLowerCase()))].sort() },
      );
      // 不依赖 locale：同一主题键在任意机器上算出来一样。
      canonical.sort((a, b) => {
        const ka = JSON.stringify(a);
        const kb = JSON.stringify(b);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      out[cls] = canonical;
    }
    return out;
  };
  const out: Record<string, unknown> = {};
  const add = side(patch.add);
  if (Object.keys(add).length > 0) out["add"] = add;
  const remove = side(patch.remove);
  if (Object.keys(remove).length > 0) out["remove"] = remove;
  return out;
}

function countsText(counts: Counts, prefix: string): string {
  return (
    `${prefix}忽略会话 ${counts.ignoreConversations} 条 / ` +
    `只认明确要求 ${counts.explicitOnlyTopics} 条 / 总是提醒 ${counts.alwaysRemindTopics} 条。` +
    "（总是提醒优先于只认明确要求。）"
  );
}

/** 给模型看的写入回话：只报数，不报群名和关键词；text 也进 artifact 供崩溃恢复回带。 */
function writtenText(counts: Counts, added: number, removed: number): string {
  return (
    `已写入：新增 ${added} 条、删除 ${removed} 条；现有 ` +
    `忽略会话 ${counts.ignoreConversations} 条 / ` +
    `只认明确要求 ${counts.explicitOnlyTopics} 条 / ` +
    `总是提醒 ${counts.alwaysRemindTopics} 条。（总是提醒优先于只认明确要求。）`
  );
}

function stateStatusText(state: ReadState): string {
  if (state.kind === "large") return "待办口径文件超过 1 MB，没读。";
  if (state.kind === "read_error") return "待办口径文件读不出。";
  if (state.kind === "parse_error" || state.kind === "bad_shape") return "待办口径文件格式不对，读不出。";
  if (state.kind === "non_object") return "待办口径文件格式不对。";
  return "";
}

const NO_RULES_TEXT = "现在没有待办口径。";
const PRIORITY_NOTE = "（总是提醒优先于只认明确要求。）";

function showText(state: ReadState, counts: Counts, subtask: boolean): string {
  const status = stateStatusText(state);
  const badEntries = state.invalidEntries > 0 ? `有 ${state.invalidEntries} 条读不出。` : "";
  if (subtask) {
    const line = status || badEntries || (counts.ignoreConversations + counts.explicitOnlyTopics + counts.alwaysRemindTopics === 0
      ? NO_RULES_TEXT
      : countsText(counts, "当前待办口径："));
    return `${line}（子任务只回条数。）`;
  }
  if (status === "" && badEntries === "" && counts.ignoreConversations + counts.explicitOnlyTopics + counts.alwaysRemindTopics === 0) {
    return NO_RULES_TEXT + PRIORITY_NOTE;
  }
  if (status !== "" && badEntries === "") return status + PRIORITY_NOTE;
  const n = normalizeTodoRules(state.obj);
  const lines: string[] = [status || (badEntries === "" ? "当前待办口径：" : "")];
  if (badEntries !== "") lines.push(`${badEntries}下面只列能读的。`);
  for (const rule of n.ignoreConversations) {
    lines.push(`· 忽略会话：${TODO_SOURCE_LABELS[rule.source]} 的会话名包含「${rule.nameContains}」`);
  }
  for (const cls of ["explicitOnlyTopics", "alwaysRemindTopics"] as const) {
    for (const rule of n[cls]) {
      lines.push(`· ${CLASS_LABELS[cls]}：关键词 ${rule.keywords.join("、")}`);
    }
  }
  lines.push("总是提醒优先于只认明确要求。");
  return lines.filter((line) => line !== "").join("\n");
}

function backupName(path: string, now: Date, fs: TodoRulesFs): string {
  const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
  const base = `${path}.bak-${stamp}`;
  // 固定时钟下同一毫秒两次改动不能覆盖第一份备份；最多加 20 次后缀。
  for (let i = 0; i <= 20; i += 1) {
    const candidate = i === 0 ? base : `${base}-${i}`;
    try {
      fs.lstatSync(candidate);
    } catch (err) {
      if (isEnoent(err)) return candidate;
      throw err;
    }
  }
  throw new TodoRulesError("备份文件名 20 次都撞了，没有写入。");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 自己的文件锁：100ms 轮询、最多 5 秒；mtime 30 秒没变才当死锁清一次。 */
async function withRulesLock<T>(lockPath: string, fs: TodoRulesFs, fn: () => Promise<T>): Promise<T> {
  let fd: number | null = null;
  const deadline = Date.now() + 5000;
  let staleRetried = false;
  let firstMtime: number | null = null;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, "wx");
      break;
    } catch (err) {
      if (isEnoent(err) || !isLockContention(err)) throw new TodoRulesError("拿不到待办口径文件锁，没有写入。");
      let mtime: number | null = null;
      try {
        mtime = fs.lstatSync(lockPath).mtimeMs;
      } catch {
        mtime = null;
      }
      // 清死锁前再查一次：mtime 变了说明有人正在用，不能删。
      const unchanged = mtime !== null && (firstMtime === null || mtime === firstMtime);
      if (firstMtime === null && mtime !== null) firstMtime = mtime;
      const stale = mtime !== null && unchanged && Date.now() - mtime > 30_000;
      if (stale && !staleRetried) {
        staleRetried = true;
        let current: number | null = null;
        try {
          current = fs.lstatSync(lockPath).mtimeMs;
        } catch {
          // 两次查看之间锁没了：别人放锁了，下一轮 openSync 重试即可。
          continue;
        }
        if (current === mtime) {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // 别人先清了：下一轮 openSync 重试即可
          }
        }
        continue;
      }
      if (Date.now() >= deadline) throw new TodoRulesError("等不到待办口径文件锁，没有写入。");
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      if (fd !== null) fs.closeSync(fd);
      fs.unlinkSync(lockPath);
    } catch {
      // 锁释放失败不能覆盖真正的写入结果；下次 openSync 会走死锁清理
    }
  }
}

function isLockContention(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "EEXIST" || code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

async function writeRules(
  path: string,
  fs: TodoRulesFs,
  now: () => Date,
  logger: ((level: "info" | "warn" | "error", message: string) => void) | undefined,
  patch: TodoPatch,
): Promise<Plan> {
  let st: { isSymbolicLink(): boolean };
  try {
    st = fs.lstatSync(path);
    if (st.isSymbolicLink()) throw new TodoRulesError("待办口径文件是链接，没有写入。");
  } catch (err) {
    if (err instanceof TodoRulesError) throw err;
    if (!isEnoent(err)) throw new TodoRulesError("待办口径文件检查失败，没有写入。");
  }
  return await withRulesLock(`${path}.lock`, fs, async () => {
    // 批准后重新排队：文件可能被人改过，这里重读、重体检、重算补丁，全过才写。
    const fresh = readForUpdate(path, fs);
    const replayed = planPatch(fresh, patch);
    if (replayed.plan === undefined) {
      throw new TodoRulesError(`待办口径文件已变化，没通过复查，没有写入。${replayed.text ?? ""}`);
    }
    const p = replayed.plan;
    // 文件只要在盘上就先备份：空文件、null、[] 也算。
    let backup: string | null = null;
    if (fresh.kind !== "missing") {
      backup = backupName(path, now(), fs);
      try {
        fs.copyFileSync(path, backup);
      } catch {
        throw new TodoRulesError("备份待办口径文件失败，没有写入。");
      }
    }
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
    const content = `${JSON.stringify(p.next, null, 2)}\n`;
    let tmpOpened = false;
    let renamed = false;
    try {
      const fd = fs.openSync(tmp, "wx");
      tmpOpened = true;
      try {
        fs.writeFileSync(fd, content, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      for (const delay of [0, 50, 200, 500]) {
        if (delay > 0) await sleep(delay);
        try {
          fs.renameSync(tmp, path);
          renamed = true;
          break;
        } catch {
          // Windows 上目标被别的进程短暂占用，按 50/200/500ms 重试三次
        }
      }
      if (!renamed) throw new TodoRulesError("写入待办口径文件失败，原文件没动。");
    } finally {
      if (!renamed && tmpOpened) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // 临时文件留着也不影响原文件，下次不会读它
        }
      }
    }
    const backupLabel = backup === null ? "无（原文件不存在）" : backup.split(/[\\/]/).pop() ?? "未知";
    const check = readForUpdate(path, fs);
    if (check.kind === "read_error") {
      // 改名已经成功，读回只是校验手段；读不出来按成功返回，但日志里要留痕。
      logger?.("warn", "todo_rules 写后读回失败，按成功返回，请用 show 自行核对");
      return p;
    }
    if (check.kind !== "object" || check.invalidEntries > 0) {
      throw new TodoRulesError(`已写入但校验失败，备份在 ${backupLabel}`);
    }
    // 写后读回的逐条比对复用 entryKey / topicKey，和相等判断同一口径。
    const keysOf = (obj: Record<string, unknown>): string[] =>
      CLASS_KEYS.map((cls) => {
        const rules = normalizeTodoRules(obj)[cls];
        const keys = rules.map((entry) => entryKey(entry as ValidEntry));
        return `${cls}:${keys.sort().join("|")}`;
      });
    if (JSON.stringify(keysOf(p.next)) !== JSON.stringify(keysOf(check.obj))) {
      throw new TodoRulesError(`已写入但校验失败，备份在 ${backupLabel}`);
    }
    return p;
  });
}

function prepareTodoRules(
  deps: HandDeps,
  opts: TodoRulesHandOptions,
  task: { parent_id?: string | null; run_epoch?: number },
  action: "show" | "update",
  req: HandRequest,
): HandPrepareResult<TodoRulesContext> {
  const fs = opts.fs ?? defaultFs;
  if (task.parent_id !== null && task.parent_id !== undefined && task.parent_id !== "" && action === "update") {
    return bad("子任务不能改待办口径，只许 show。");
  }
  let state: ReadState;
  let patch: TodoPatch = {};
  let planned: ReturnType<typeof planPatch> | null = null;
  try {
    state = readForUpdate(opts.rulesPath, fs);
    if (action === "update") {
      const parsed = validatePatch(req.params);
      if (parsed.text !== undefined || parsed.patch === undefined) {
        return bad(parsed.text ?? "补丁参数不对。");
      }
      patch = parsed.patch;
      planned = planPatch(state, patch);
      if (planned.text !== undefined || planned.plan === undefined) {
        const why = planned.text ?? "补丁不能用。";
        const recovery = (task.run_epoch ?? 0) > 0
          ? why.includes("已有这条")
            ? "这轮是恢复重跑，上一轮可能已经写成了。"
            : why.includes("要删的条目不在文件里")
              ? "这轮是恢复重跑，上一轮可能已经删掉了。"
              : ""
          : "";
        return bad(`${why}${recovery}`);
      }
    }
  } catch {
    return bad("待办口径文件读不出或格式不对，先手工清理。");
  }
  const subtask = task.parent_id !== null && task.parent_id !== undefined && task.parent_id !== "";
  const counts = state.counts;
  const plan = action === "update" ? (planned?.plan ?? null) : null;
  const summary = action === "show" ? showText(state, counts, subtask) : "";
  return {
    ok: true,
    ctx: {
      rulesPath: opts.rulesPath,
      fs,
      now: opts.now ?? (() => new Date()),
      logger: deps.logger,
      action,
      patch,
      state,
      plan,
      counts,
      summary,
    },
  };
}

function renderEntry(cls: RuleClass, entry: ValidEntry): string {
  if (isIgnoreEntry(entry)) {
    return `· ${CLASS_LABELS[cls]}：source=${entry.source}，nameContains=${entry.nameContains}`;
  }
  return `· ${CLASS_LABELS[cls]}：关键词 ${entry.keywords.join("、")}`;
}

function questionOf(ctx: TodoRulesContext): string {
  const plan = ctx.plan;
  if (plan === null) return "允许查看待办口径吗？";
  const sideCount = (side: ClassEntries | undefined): Counts => {
    const out = emptyCounts();
    for (const cls of CLASS_KEYS) out[cls] = side?.[cls]?.length ?? 0;
    return out;
  };
  const add = sideCount(ctx.patch.add);
  const remove = sideCount(ctx.patch.remove);
  const lines = [
    `允许按下面改待办口径吗？新增 ${plan.added} 条（忽略会话 ${add.ignoreConversations}、只认明确要求 ${add.explicitOnlyTopics}、总是提醒 ${add.alwaysRemindTopics}），` +
      `删除 ${plan.removed} 条（忽略会话 ${remove.ignoreConversations}、只认明确要求 ${remove.explicitOnlyTopics}、总是提醒 ${remove.alwaysRemindTopics}）。` +
      "批准后还要等工人执行一次才生效。",
  ];
  if (plan.removedDuplicates > 0) lines.push(`删除里有 ${plan.removedDuplicates} 条重复条目。`);
  if (plan.overLimitOld > 0) lines.push(`旧文件里有 ${plan.overLimitOld} 条超过当前上限，这次不动它们。`);
  lines.push("新增：");
  for (const cls of CLASS_KEYS) for (const entry of ctx.patch.add?.[cls] ?? []) lines.push(renderEntry(cls, entry));
  lines.push("删除：");
  for (const cls of CLASS_KEYS) for (const entry of ctx.patch.remove?.[cls] ?? []) lines.push(renderEntry(cls, entry));
  // 不写具体小时数：手不读审批 TTL 配置，配置改了卡上的数字会过期。
  lines.push("批准后下一次问待办就按新口径；旧文件存在时会备份成 todo-rules.json.bak-<时间>；长时间不点会自动取消。");
  lines.push("批准后还要等工人执行一次，写进文件才生效；没写进去不算。");
  return lines.join("\n");
}

const spec: HandSpec<TodoRulesContext> = {
  toolName: TODO_RULES_TOOL_NAME,
  gateTool: TODO_RULES_TOOL_NAME,
  normalize: (req) => {
    const action = typeof req.action === "string" ? req.action.trim().toLowerCase() : "";
    return action === "show" || action === "update" ? action : null;
  },
  badActionText: "action 只支持 show / update",
  prepare(deps, task, action, req) {
    const opts = (deps as HandDeps & { todoRules?: TodoRulesHandOptions }).todoRules;
    if (opts === undefined) {
      return bad("这只手没有配规则文件路径，不能用。");
    }
    return prepareTodoRules(deps, opts, task, action as "show" | "update", req);
  },
  gateInput(action, _req, _ctx) {
    return { tool: TODO_RULES_TOOL_NAME, action };
  },
  adjustVerdict(verdict, action) {
    if (action === "show" && verdict.rule === "unclear" && verdict.handling === "ask") {
      return {
        tier: 1,
        rule: "todo_rules_show",
        reason: "只读查看待办口径",
        handling: "allow",
        sideEffect: "safe",
        judgeNeeded: false,
      };
    }
    if (
      action === "update" &&
      verdict.tier <= 4 &&
      (verdict.handling === "allow" || verdict.handling === "snapshot")
    ) {
      return {
        tier: 4,
        rule: "todo_rules_requires_approval",
        reason: "改待办口径必须先批准",
        handling: "ask",
        sideEffect: "unknown",
        judgeNeeded: false,
      };
    }
    return verdict;
  },
  approvalPolicy(action) {
    return action === "update" ? { mode: "always" } : { mode: "auto" };
  },
  subjectParams(action, _req, ctx) {
    return action === "show"
      ? { action: "show" }
      : { action: "update", patch: canonicalTodoPatch(ctx.patch) };
  },
  snapshotTarget() {
    return null;
  },
  async act(action, _req, ctx) {
    if (action === "show") {
      // data 只留计数：规则内容只在 summary（给模型的即时回话）里，不进 data，也不进 artifact。
      return {
        data: { action, counts: ctx.state.counts } as unknown as HandData,
        summary: ctx.summary,
      };
    }
    const plan = ctx.plan;
    if (plan === null) throw new TodoRulesError("补丁算不出来，没有写入。");
    const applied = await writeRules(ctx.rulesPath, ctx.fs, ctx.now, ctx.logger, ctx.patch);
    const text = writtenText(applied.after, applied.added, applied.removed);
    return {
      data: { action, counts: applied.after, added: applied.added, removed: applied.removed, text } as unknown as HandData,
      summary: text,
    };
  },
  errorCode() {
    return "todo_rules_failed";
  },
  approvalCard(action, _req, ctx): HandApprovalCard {
    const question = questionOf(ctx);
    return {
      args: { action, params: ctx.patch },
      title: "待办口径改动需要批准",
      detail: {
        question,
        options: ["同意", "拒绝"],
        detail: JSON.stringify(ctx.plan?.next ?? ctx.state.obj, null, 2).slice(0, 800),
        // gate/createApproval 这层只转 detail，不转 card.args；同份补丁放 detail 里
        // 才能真的落进本地账本（审批卡仍照设计传 args）。
        args: { action, params: ctx.patch },
      },
    };
  },
  stepArgs(action, _req, ctx, extra) {
    const counts = ctx.plan?.after ?? ctx.state.counts;
    return {
      action,
      task_id: extra.taskId,
      approval_id: extra.approvalId,
      counts,
      ...(ctx.plan === null ? {} : { added: ctx.plan.added, removed: ctx.plan.removed }),
    };
  },
  resultArtifact(action, _req, ctx, extra: HandResultExtra) {
    const data = extra.data !== null && typeof extra.data === "object" ? (extra.data as Record<string, unknown>) : {};
    const counts = data["counts"] ?? ctx.counts;
    // show 没有 data.text：用只含条数的回话，别把 ctx.summary（带群名和关键词）写进 artifact。
    const text = typeof data["text"] === "string" ? data["text"] as string : countsText(ctx.counts, "当前待办口径：");
    return {
      ok: true,
      tool: TODO_RULES_TOOL_NAME,
      action,
      data: { counts, text },
    };
  },
  artifactIncludesSummary: false,
};

/** 造一只待办口径手；opts.rulesPath 与读取器用同一个表达式。 */
export function createTodoRulesHand(
  deps: HandDeps,
  opts: TodoRulesHandOptions,
): { run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome> } {
  const localDeps = {
    ...deps,
    todoRules: opts,
  } as HandDeps & { todoRules: TodoRulesHandOptions };
  return {
    run: (req, overrides) => runHandShell(localDeps, req, spec, overrides),
  };
}

/** 插件路径用的工具对象（只转交 action/task_id/嵌套 params，补丁写在 params 里）。 */
export function createTodoRulesTool(
  deps: HandDeps,
  opts: TodoRulesHandOptions,
): ReturnType<typeof createHandTool> {
  const hand = createTodoRulesHand(deps, opts);
  return createHandTool({
    name: TODO_RULES_TOOL_NAME,
    description: TODO_RULES_TOOL_DESCRIPTION,
    parameters: TODO_RULES_TOOL_PARAMETERS,
    run: (req, overrides) => hand.run(req, overrides),
  });
}

const TOPIC_RULES_SCHEMA: Record<string, unknown> = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    required: ["keywords"],
    properties: {
      keywords: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20 },
    },
  },
};

const RULE_PROPERTIES: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    ignoreConversations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["source", "nameContains"],
        properties: {
          source: { type: "string", enum: Object.keys(TODO_SOURCE_LABELS) },
          nameContains: { type: "string" },
        },
      },
    },
    explicitOnlyTopics: TOPIC_RULES_SCHEMA,
    alwaysRemindTopics: TOPIC_RULES_SCHEMA,
  },
};

export const TODO_RULES_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: ["show", "update"] },
    task_id: { type: "string" },
    params: {
      type: "object",
      additionalProperties: false,
      properties: { add: RULE_PROPERTIES, remove: RULE_PROPERTIES },
    },
  },
};
