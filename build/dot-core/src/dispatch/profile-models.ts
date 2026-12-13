/**
 * src/dispatch/profile-models.ts —— 三档模型映射（cheap / balanced / strong）的可配置层。
 *
 * 背景（2026-12-08）：原来三档写死在 local-worker.ts，cheap 与 balanced 都是
 * deepseek-v4.1-flash，手机端就算给了档位选择也不生效。
 *
 * 数据分两处，职责分开：
 * - 可选模型清单 `~/.allbot/allbot.json`（**只读**，dot-core 从不回写它）：
 *   `models.providers[].models[].id`。只读，返回时**不带 apiKey**。
 * - 档位映射 `~/.allbot/dot/models.json`（可写）：`{ cheap, balanced, strong }`，
 *   每个值是 allbot.json 里声明过的模型 id。
 *
 * 读档位有 20 秒缓存（按文件 mtime 命中）；文件不存在 / 坏掉都回退默认常量，
 * 绝不因为配置读失败把工人搞哑。写盘先备份（保留最近 5 份），tmp + rename 原子替换。
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_MODEL = "deepseek-v4.1-flash";
export const DEFAULT_MODEL_ENDPOINT = "http://127.0.0.1:3065/v1";
export const TIER_NAMES = ["cheap", "balanced", "strong"] as const;
export type TierName = (typeof TIER_NAMES)[number];
export type TierMap = Record<TierName, string>;

/** 读不到 models.json 时的出厂值；strong 用本机池里的 mimo-v2.6-pro（ZCode 侧叫
 *  new-provider-2/mimo-v2.6-pro；池子只认裸 id，带前缀会 model_not_found——2026-12-10 实测）。 */
export const DEFAULT_PROFILE_MODELS: TierMap = {
  cheap: DEFAULT_MODEL,
  balanced: DEFAULT_MODEL,
  strong: "mimo-v2.6-pro",
};

const CACHE_MS = 20_000;
const KEEP_BACKUPS = 5;

export function defaultDotDir(): string {
  return join(homedir(), ".allbot", "dot");
}

export function defaultTierMap(): TierMap {
  return { ...DEFAULT_PROFILE_MODELS };
}

function isTierName(x: string): x is TierName {
  return (TIER_NAMES as readonly string[]).includes(x);
}

export function tiersPath(opts: { path?: string; dotDir?: string } = {}): string {
  return opts.path ?? join(opts.dotDir ?? defaultDotDir(), "models.json");
}

interface TierCacheEntry {
  mtimeMs: number;
  readAt: number;
  tiers: TierMap;
  /** 清单里没有、已回退出厂值的档位（缓存命中也要带，不然 invalid 会按另一份清单算）。 */
  invalid: string[];
  /** 档位 → 回退前的坏值（事件 payload 用；不对外暴露）。 */
  invalidValues: Record<string, string>;
}

const cache = new Map<string, TierCacheEntry>();
/** allbot.json 可选模型清单的 20 秒缓存（键 = 路径，带 mtime）。 */
const availableCache = new Map<string, { mtimeMs: number; readAt: number; ids: string[] }>();

export interface ReadTierResult {
  tiers: TierMap;
  /** "file" = 读到并合并过文件；"default" = 文件不存在或坏掉，用的出厂值。 */
  source: "file" | "default";
  path: string;
  /** 清单里没有、已回退出厂值的档位；不校验（或没文件）时恒为空数组。 */
  invalid: string[];
}

export interface ReadTierMapOptions {
  path?: string;
  dotDir?: string;
  now?: number;
  cacheMs?: number;
  /**
   * 可选模型清单：不传 = 不校验（原行为）；"auto" = 按 allbotPath 自己读清单；
   * 显式集合 = 按它校验。清单为空时不校验（读失败不能把三档全判成错）。
   */
  availableIds?: ReadonlySet<string> | readonly string[] | "auto";
  /** "auto" 模式读哪份 allbot.json；默认 ~/.allbot/allbot.json。 */
  allbotPath?: string;
}

function statMtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function mergeTierMap(base: TierMap, raw: unknown): TierMap {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  for (const name of TIER_NAMES) {
    const v = obj[name];
    if (typeof v === "string" && v.trim() !== "") base[name] = v.trim();
  }
  return base;
}

function defaultAllbotPath(): string {
  return join(homedir(), ".allbot", "allbot.json");
}

/** 解析要校验的模型 id 集合；返回 undefined = 不校验。 */
function availableIdsFor(opts: ReadTierMapOptions, now: number, cacheMs: number): Set<string> | undefined {
  const raw = opts.availableIds;
  if (raw === undefined) return undefined;
  if (raw !== "auto") {
    const set = raw instanceof Set ? new Set(raw) : new Set(raw);
    return set.size === 0 ? undefined : set;
  }
  const path = opts.allbotPath ?? defaultAllbotPath();
  const mtimeMs = statMtime(path);
  const cached = availableCache.get(path);
  if (cached !== undefined && now - cached.readAt < cacheMs && mtimeMs === cached.mtimeMs) {
    return cached.ids.length === 0 ? undefined : new Set(cached.ids);
  }
  const ids = readAvailableModels(path).models.map((m) => m.id);
  availableCache.set(path, { mtimeMs, readAt: now, ids });
  return ids.length === 0 ? undefined : new Set(ids);
}

/** 缓存键里的清单指纹：路由（显式集合）与工人（"auto"）不能共用同一份缓存条目。 */
function idsKeyOf(ids: Set<string> | undefined): string {
  if (ids === undefined) return "none";
  return createHash("sha256").update([...ids].sort().join("\n"), "utf8").digest("hex").slice(0, 16);
}

/**
 * 选一个「明确可用」的回退 id（CODE-03/L1）：优先用调用方给的 fallback，其次 DEFAULT_MODEL；
 * 两者都不在清单里时取清单里排序第一个（确定性），保证回退结果一定在可用清单内。
 * 清单不可用（undefined）时无从校验，原样返回 preferred（与改造前一致）。
 */
function safeFallbackId(ids: Set<string> | undefined, preferred: string): string {
  if (ids === undefined || ids.has(preferred)) return preferred;
  if (ids.has(DEFAULT_MODEL)) return DEFAULT_MODEL;
  const sorted = [...ids].sort();
  return sorted[0] ?? preferred;
}

/**
 * 清单里没有的档位回退成**清单内明确可用**的值，并记下档位名与坏值。
 * 不退回「该档自己的出厂值」：strong 的出厂值 mimo 未必在当前清单里，退回它可能再哑一次。
 * fallback 自己也要校验（L1）：fallback 不在清单时选清单里的可用项，不能把另一个清单外 id 说成安全回退。
 */
function applyAvailability(
  tiers: TierMap,
  ids: Set<string> | undefined,
  fallback: string,
): { invalid: string[]; invalidValues: Record<string, string> } {
  if (ids === undefined) return { invalid: [], invalidValues: {} };
  const safe = safeFallbackId(ids, fallback);
  const invalid: string[] = [];
  const invalidValues: Record<string, string> = {};
  for (const name of TIER_NAMES) {
    if (!ids.has(tiers[name])) {
      invalid.push(name);
      invalidValues[name] = tiers[name];
      tiers[name] = safe;
    }
  }
  return { invalid, invalidValues };
}

interface TierReadInternal extends ReadTierResult {
  invalidValues: Record<string, string>;
  /** 本次校验用的可用清单（undefined = 不校验）；非法 profile 名回退时也要用它自校验。 */
  available: Set<string> | undefined;
}

function readTierMapInternal(opts: ReadTierMapOptions, fallback: string = DEFAULT_MODEL): TierReadInternal {
  const path = tiersPath(opts);
  const now = opts.now ?? Date.now();
  const cacheMs = opts.cacheMs ?? CACHE_MS;
  const ids = availableIdsFor(opts, now, cacheMs);
  const cacheKey = `${path}|${idsKeyOf(ids)}|${fallback}`;
  const mtimeMs = statMtime(path);
  const cached = cache.get(cacheKey);
  if (cached !== undefined && now - cached.readAt < cacheMs && mtimeMs === cached.mtimeMs) {
    return {
      tiers: { ...cached.tiers },
      source: "file",
      path,
      invalid: [...cached.invalid],
      invalidValues: { ...cached.invalidValues },
      available: ids,
    };
  }
  if (mtimeMs === 0) {
    // 文件不存在（CODE-03/L1）：出厂值也要过一遍清单校验——默认 strong（mimo）未必在当前清单里。
    const tiers = defaultTierMap();
    const { invalid, invalidValues } = applyAvailability(tiers, ids, fallback);
    return { tiers, source: "default", path, invalid, invalidValues, available: ids };
  }
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const tiers = mergeTierMap(defaultTierMap(), raw);
    const { invalid, invalidValues } = applyAvailability(tiers, ids, fallback);
    cache.set(cacheKey, { mtimeMs, readAt: now, tiers, invalid, invalidValues });
    return { tiers: { ...tiers }, source: "file", path, invalid, invalidValues, available: ids };
  } catch {
    // JSON 坏掉/读失败同样回出厂值，但**也要过清单校验**（CODE-03/L1），不能绕过。
    const tiers = defaultTierMap();
    const { invalid, invalidValues } = applyAvailability(tiers, ids, fallback);
    return { tiers, source: "default", path, invalid, invalidValues, available: ids };
  }
}

export function readTierMap(opts: ReadTierMapOptions = {}): ReadTierResult {
  const r = readTierMapInternal(opts);
  return { tiers: r.tiers, source: r.source, path: r.path, invalid: r.invalid };
}

export interface ResolveProfileModelOptions {
  fallback?: string;
  path?: string;
  dotDir?: string;
  /** 同 readTierMap：不传不校验 / "auto" 自己读清单 / 显式集合。 */
  availableIds?: ReadonlySet<string> | readonly string[] | "auto";
  allbotPath?: string;
}

export interface ResolveTierResult {
  model: string;
  /** 解析到的档位名；profile 不是三档之一时为 null。 */
  tier: TierName | null;
  /** "injected" 只在工人注入 complete 时用；这里只会是 file/default。 */
  source: "injected" | "file" | "default";
  /** 清单里没有、已回退出厂值的档位（工人侧据此记 profile_model_fallback）。 */
  invalid: string[];
  /** 档位 → 回退前的坏值（事件 payload 用）。 */
  invalidValues: Record<string, string>;
}

/**
 * 给工人用：按档位挑模型，同时把「为什么回退」带出来（invalid / invalidValues）。
 * 实际执行路径（modelFor → completeFor → 池客户端的 body.model）也走这一条，
 * 所以坏 id 在真正发请求前就被换回出厂值，不会把工人搞哑。
 * 默认不传 availableIds → 行为与改造前一致（向后兼容）。
 */
export function resolveProfileModelDetailed(
  profile: string | null | undefined,
  opts: ResolveProfileModelOptions = {},
): ResolveTierResult {
  const name = profile ?? "balanced";
  const read = readTierMapInternal(opts, opts.fallback ?? DEFAULT_MODEL);
  const tier = isTierName(name) ? name : null;
  const picked = tier === null ? undefined : read.tiers[tier];
  // 非法 profile 名回退时，fallback 自己也要过可用清单（L1），不能落回另一个清单外 id。
  return {
    model: picked ?? safeFallbackId(read.available, opts.fallback ?? DEFAULT_MODEL),
    tier,
    source: read.source,
    invalid: read.invalid,
    invalidValues: read.invalidValues,
  };
}

/**
 * 给工人用：按档位挑模型。profile 不是三档之一时回退 fallback。
 * 同步调用，带 20 秒缓存，读文件失败不抛。
 */
export function resolveProfileModel(
  profile: string | null | undefined,
  opts: ResolveProfileModelOptions = {},
): string {
  return resolveProfileModelDetailed(profile, opts).model;
}

export interface AvailableModel {
  provider: string;
  id: string;
  contextWindow?: number;
  maxTokens?: number;
}

export interface ProviderSummary {
  name: string;
  baseUrl: string;
  api: string;
  modelCount: number;
}

export interface AvailableModels {
  models: AvailableModel[];
  providers: ProviderSummary[];
}

/** 纯函数：从 allbot.json 的解析结果里抽出可选模型与供应商摘要，**不含任何 key**。 */
export function availableModelsFromConfig(raw: unknown): AvailableModels {
  const out: AvailableModels = { models: [], providers: [] };
  if (raw === null || typeof raw !== "object") return out;
  const m = (raw as Record<string, unknown>)["models"];
  if (m === null || typeof m !== "object") return out;
  const providers = (m as Record<string, unknown>)["providers"];
  if (providers === null || typeof providers !== "object" || Array.isArray(providers)) return out;
  for (const [name, provRaw] of Object.entries(providers as Record<string, unknown>)) {
    if (provRaw === null || typeof provRaw !== "object") continue;
    const prov = provRaw as Record<string, unknown>;
    const baseUrl = typeof prov["baseUrl"] === "string" ? prov["baseUrl"] : "";
    const api = typeof prov["api"] === "string" ? prov["api"] : "";
    const models = Array.isArray(prov["models"]) ? prov["models"] : [];
    out.providers.push({ name, baseUrl, api, modelCount: models.length });
    for (const item of models) {
      if (item === null || typeof item !== "object") continue;
      const it = item as Record<string, unknown>;
      const id = typeof it["id"] === "string" ? it["id"] : "";
      if (id === "") continue;
      const entry: AvailableModel = { provider: name, id };
      if (typeof it["contextWindow"] === "number") entry.contextWindow = it["contextWindow"];
      if (typeof it["maxTokens"] === "number") entry.maxTokens = it["maxTokens"];
      out.models.push(entry);
    }
  }
  return out;
}

export function readAvailableModels(allbotPath: string): AvailableModels {
  try {
    const raw = JSON.parse(readFileSync(allbotPath, "utf8")) as unknown;
    return availableModelsFromConfig(raw);
  } catch {
    return { models: [], providers: [] };
  }
}

export interface ValidateResult {
  ok: boolean;
  errors: string[];
  /** 合并后的完整三档（部分更新时基于 current 补齐）。 */
  tiers: TierMap;
}

/**
 * 校验并合并一次档位更新。
 * - 只认 cheap/balanced/strong；未知键报错。
 * - 值必须是非空字符串。
 * - availableIds 非空时，值必须在清单里（防止模型 id 拼错）。
 */
export function validateTierInput(
  input: unknown,
  availableIds: ReadonlySet<string> | readonly string[],
  current: TierMap = readTierMap().tiers,
): ValidateResult {
  const errors: string[] = [];
  const merged: TierMap = { ...current };
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["请求体要是一个对象"], tiers: merged };
  }
  const ids: ReadonlySet<string> = availableIds instanceof Set ? availableIds : new Set(availableIds);
  const obj = input as Record<string, unknown>;
  let touched = 0;
  for (const [key, value] of Object.entries(obj)) {
    if (!isTierName(key)) {
      errors.push(`未知档位：${key}（只认 cheap/balanced/strong）`);
      continue;
    }
    if (typeof value !== "string" || value.trim() === "") {
      errors.push(`${key} 要是非空的模型 id`);
      continue;
    }
    const id = value.trim();
    if (ids.size > 0 && !ids.has(id)) {
      errors.push(`${key} 的模型 ${id} 不在 allbot.json 的模型清单里`);
      continue;
    }
    merged[key] = id;
    touched += 1;
  }
  if (touched === 0 && errors.length === 0) errors.push("没有要更新的档位");
  return { ok: errors.length === 0, errors, tiers: merged };
}

export interface WriteResult {
  ok: boolean;
  path: string;
  backupPath?: string;
  error?: string;
}

function backupPaths(path: string): string[] {
  const dir = dirname(path);
  const fileName = path.split(/[\\/]/).pop() as string;
  const prefix = `${fileName}.bak-`;
  try {
    return readdirSync(dir)
      .filter((n) => n.startsWith(prefix))
      .sort()
      .map((n) => join(dir, n));
  } catch {
    return [];
  }
}

function pruneBackups(path: string): void {
  const list = backupPaths(path);
  while (list.length > KEEP_BACKUPS) {
    const old = list.shift();
    if (old !== undefined) {
      try {
        unlinkSync(old);
      } catch {
        /* 删不掉就留着，不影响写盘 */
      }
    }
  }
}

/** 写档位映射。先备份旧文件（保留最近 5 份），tmp + rename 原子替换。 */
export function writeTierMap(
  input: unknown,
  opts: { path?: string; dotDir?: string; now?: Date } = {},
): WriteResult {
  const path = tiersPath(opts);
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, path, error: "要写入的档位不是对象" };
  }
  const current = readTierMap({ path }).tiers;
  const next = mergeTierMap({ ...current }, input);
  let backupPath: string | undefined;
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const stamp = (opts.now ?? new Date()).toISOString().replace(/[:.]/g, "-");
      backupPath = `${path}.bak-${stamp}`;
      copyFileSync(path, backupPath);
      pruneBackups(path);
    }
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    renameSync(tmp, path);
  } catch (err) {
    return { ok: false, path, error: (err as Error).message };
  }
  cache.delete(path);
  return { ok: true, path, ...(backupPath === undefined ? {} : { backupPath }) };
}

export interface RollbackResult {
  ok: boolean;
  path: string;
  restoredFrom?: string;
  error?: string;
}

/** 回滚到最近一次备份。没有备份就报错，不臆造。 */
export function rollbackTierMap(opts: { path?: string; dotDir?: string } = {}): RollbackResult {
  const path = tiersPath(opts);
  const list = backupPaths(path);
  if (list.length === 0) return { ok: false, path, error: "没有可回滚的备份" };
  const latest = list[list.length - 1] as string;
  try {
    copyFileSync(latest, path);
  } catch (err) {
    return { ok: false, path, error: (err as Error).message };
  }
  cache.delete(path);
  return { ok: true, path, restoredFrom: latest };
}

/** 仅测试用：清掉读缓存，避免用例之间串。 */
export function clearTierCache(): void {
  cache.clear();
  availableCache.clear();
}
