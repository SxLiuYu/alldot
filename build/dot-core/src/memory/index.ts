/**
 * src/memory/index.ts —— 跨会话记忆（对标 Muse 的 persistent memory）。
 *
 * 2026-11-26：用户要求「实现 muse 那样的产品」。Muse 的核心体验之一是
 * AI 记得你之前说过什么、做过什么、偏好什么。charlie 之前每次会话都重来。
 *
 * 设计：
 * - 记忆存在 ~/.allbot/dot/memory.jsonl（每行一条记忆）
 * - 记忆分三类：user（用户偏好）、task（任务经验）、context（环境信息）
 * - 每条记忆有 scope（影响范围）和 confidence（置信度 0-1）
 * - 检索：按 scope + 任务相似度排序，取 top-K 注入系统提示词
 *
 * 不做的事：不做向量检索（本地 JSONL 够用）、不自动删除（记忆宁多勿漏）。
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { inferMemoryMeta } from "./recall-filter.ts";

// ── 类型 ──────────────────────────────────────────────────────────────────────

export type MemoryKind = "user" | "task" | "context" | "profile";

export type MemoryStatus = "active" | "superseded" | "deprecated";

export interface MemoryEntry {
  /** 记忆 id（时间戳+随机）。 */
  id: string;
  /** 记忆类别。 */
  kind: MemoryKind;
  /** 记忆内容（一句话到一段话）。 */
  content: string;
  /** 影响范围：哪些关键词匹配时想起这条（空 = 通用）。 */
  scope: string[];
  /** 置信度 0-1（旧记忆/不确定的信息置信度低）。 */
  confidence: number;
  /** 来源（哪个任务/会话产生）。 */
  source: string;
  /** 创建时间 ISO。 */
  created_at: string;
  /** 状态（缺省 "active"）。 */
  status?: MemoryStatus;
  /** 这条记忆取代了哪条（id），取代链是单向的——被取代的条保持存在但状态变 superseded。 */
  supersedes?: string;
  /** 过期时间 ISO（永久 = undefined）。 */
  valid_until?: string;
  /** 直答提炼的用户本人记忆：用户原话出处（去掉首尾包裹引号）；老条目没有这个字段。 */
  quote?: string;
  /** 来源消息编号（2026-12-16 评估补：有就存，没有就缺省；老条目没有这个字段）。 */
  message_id?: string;
  /** 涉及的人（DONG-5，按人召回；老条目没有这个字段）。 */
  person?: string;
  /** 所属项目（DONG-5，按项目召回/归档；老条目没有这个字段）。 */
  project?: string;
  /** 话题标签（DONG-5，按话题召回；老条目没有这个字段）。 */
  topics?: string[];
  /** 事情发生时间 ISO 日期（DONG-5，时间窗召回；老条目没有这个字段，回退 created_at）。 */
  occurred_at?: string;
}

export interface MemorySearchResult {
  entry: MemoryEntry;
  score: number;
}

// ── 记忆存储 ──────────────────────────────────────────────────────────────────

export class MemoryStore {
  private readonly path: string;
  private entries: MemoryEntry[] = [];
  /** 上次整份读盘的时刻（`reloadIfStale` 的节流基准）。 */
  private lastReloadAt = 0;

  constructor(path?: string) {
    // DOT_MEMORY_PATH：测试把记忆库指到临时文件。不隔离的话，测试收工时 autoExtract
    // 会把「成功完成：派个后台活…」这类假任务写进真实 ~/.allbot/dot/memory.jsonl，
    // 下一轮测试的系统提示词又把它们读回来（2026-12-10 background-agent 曾因此假红）。
    this.path = path ?? process.env.DOT_MEMORY_PATH ?? join(homedir(), ".allbot", "dot", "memory.jsonl");
    this.load();
  }

  /** 重新从磁盘读整份文件（只保留本次读到的条目）。多实例共写一份 JSONL 时，
   *  读写前先调用它，避免拿旧快照整文件覆写，把别的实例后来写的条目丢掉。 */
  reload(): void {
    this.entries = [];
    this.load();
  }

  /**
   * 读取节流（D9）：只在距上次读盘超过 maxAgeMs 时才重读整份 JSONL。
   * 直答每来一句就注入一次记忆，全量 parse 每请求一次太浪费；本进程自己 add() 过的
   * 条目已经在内存里，节流只影响「别的进程写的」可见性（最多晚 maxAgeMs）。
   */
  reloadIfStale(maxAgeMs = 5_000): void {
    if (Date.now() - this.lastReloadAt < maxAgeMs) return;
    this.reload();
  }

  private load(): void {
    this.lastReloadAt = Date.now();
    if (!existsSync(this.path)) return;
    try {
      const raw = readFileSync(this.path, "utf8");
      for (const line of raw.split("\n")) {
        if (line.trim() === "") continue;
        try {
          this.entries.push(JSON.parse(line) as MemoryEntry);
        } catch { /* 跳过坏行 */ }
      }
    } catch { /* 文件不存在或读不了 */ }
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const lines = this.entries.map((e) => JSON.stringify(e));
    writeFileSync(this.path, lines.join("\n") + "\n", "utf8");
  }

  /** 添加一条记忆。写前先对齐磁盘当前内容：多实例共写一份 JSONL 时，
   *  若直接用本实例的旧快照整文件覆写，会把别的实例（界面删除、另一工人）后来的
   *  变更冲掉——典型就是「界面删掉的记忆被工人下次 add 写回复活」。 */
  add(
    kind: MemoryKind,
    content: string,
    opts: {
      scope?: string[];
      confidence?: number;
      source?: string;
      status?: MemoryStatus;
      supersedes?: string;
      valid_until?: string;
      quote?: string;
      message_id?: string;
      person?: string;
      project?: string;
      topics?: string[];
      occurred_at?: string;
    } = {},
  ): MemoryEntry {
    const entry = buildMemoryEntryForAdd(kind, content, opts);
    this.reload(); // 写前对齐磁盘，避免拿旧快照整文件覆写别的实例后来的删除/新增
    this.entries.push(entry);
    this.save();
    return entry;
  }

  /** 按 id 删一条。删到返回 true、没有这条返回 false；删完自动 save。 */
  remove(id: string): boolean {
    this.reload();
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx === -1) return false;
    this.entries.splice(idx, 1);
    this.save();
    return true;
  }

  /** 按类别列出。 */
  listByKind(kind: MemoryKind): MemoryEntry[] {
    return this.entries.filter((e) => e.kind === kind);
  }

  /** 用户档案：稳定的人物信息（profile），按置信度排，过滤失效/被取代。 */
  profileEntries(): MemoryEntry[] {
    const now = new Date().toISOString();
    return this.entries
      .filter((e) => e.kind === "profile")
      .filter((e) => (e.status ?? "active") === "active")
      .filter((e) => e.valid_until === undefined || e.valid_until > now)
      .sort((a, b) => b.confidence - a.confidence);
  }

  /**
   * 把历史里「其实是人物档案」的 user 条目升级成 profile（幂等）。
   * 只认明确的自我介绍 / 长期环境 / 长期习惯；来源是某次任务的（task:*、llm:task_*）不动。
   * `dryRun` 只返回会改的条目，不落盘。
   */
  promoteProfileCandidates(opts: { dryRun?: boolean } = {}): MemoryEntry[] {
    if (opts.dryRun === true) return this.entries.filter(isProfileCandidate);
    this.reload(); // 写前对齐磁盘，别把别的实例后来的增删冲掉
    const hits: MemoryEntry[] = [];
    for (const entry of this.entries) {
      if (!isProfileCandidate(entry)) continue;
      hits.push(entry);
      entry.kind = "profile";
    }
    if (hits.length > 0) this.save();
    return hits;
  }

  /** 检索记忆。query 是当前任务描述/上下文。已被取代（superseded）或已过期的条目不参与。 */
  search(query: string, topK = 5): MemorySearchResult[] {
    const q = query.toLowerCase();
    if (q.trim() === "") return []; // 空查询不该靠 scope/关键词蒙中
    const now = new Date().toISOString();
    const scored = this.entries
      .filter((entry) => (entry.status ?? "active") === "active")
      .filter((entry) => entry.valid_until === undefined || entry.valid_until > now)
      .map((entry) => ({
        entry,
        score: this.relevanceScore(q, entry),
      }));
    return scored
      .filter((s) => s.score > 0.1)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  private relevanceScore(query: string, entry: MemoryEntry): number {
    // scope 匹配加分
    let score = 0;
    for (const scope of entry.scope) {
      if (scope !== "" && query.includes(scope.toLowerCase())) score += 0.5;
    }
    // content 词重叠：中文按二元组切（原来整句当一个词，导致「股票」搜不到任何中文记忆）
    const qTokens = tokenSet(query);
    if (qTokens.size > 0) {
      const contentTokens = tokenSet(entry.content.toLowerCase());
      let overlap = 0;
      for (const token of qTokens) {
        if (contentTokens.has(token)) overlap++;
      }
      if (overlap > 0) score += 0.6 * (overlap / qTokens.size);
    }
    // 置信度作为权重
    score *= entry.confidence;
    // user 类记忆加权（偏好更重要）
    if (entry.kind === "user") score *= 1.3;
    return Math.min(score, 1);
  }

  /** 整理后整体替换并落盘（src/memory/llm-extract.ts 的 consolidateMemories 用）。
   *  注意：传进来的 entries 就是最终要落盘的全量内容，本方法不会与磁盘合并。
   *  调用方必须先 `reload()` 再取 `all()` 做 consolidate，否则界面在另一个进程删掉的
   *  条目会随旧快照整份写回复活（M1/R2 同类洞）。这里不 reload 是因为 reload 只更新
   *  `this.entries`，不能改变调用方已经算好的 entries，放了反而给人「安全了」的错觉。 */
  replaceAll(entries: readonly MemoryEntry[]): void {
    this.entries = [...entries];
    this.save();
  }

  /** 获取所有用户偏好记忆（按 relevanceScore 排序，供注入/界面读）。
   *  `excludeOneOff=true` 时把单次任务约束剔掉——注入侧用它，界面看全量时不用。
   *  这些条目仍留在库里，按 scope 当 task 经验匹配。 */
  userPreferences(opts: { excludeOneOff?: boolean } = {}): MemoryEntry[] {
    const now = new Date().toISOString();
    const scored = this.entries
      .filter((e) => e.kind === "user")
      .filter((e) => (e.status ?? "active") === "active")
      .filter((e) => e.valid_until === undefined || e.valid_until > now)
      .filter((e) => (opts.excludeOneOff === true ? this.isLongTermPreference(e) : true))
      .map((e) => ({ entry: e, score: this.userPreferenceScore(e) }));
    scored.sort((a, b) => b.score - a.score);
    return scored.map((s) => s.entry);
  }

  /** 长期偏好的判据：不是「[禁止]」开头，也不是从单个任务里抽出来的做法。
   *  2026-12-08 真账本查出 55 条 user 里 40 条是 `[禁止]+task:*`、13 条是
   *  `llm:task_*` 的单任务做法——把这类无条件当「用户偏好」注入新任务，
   *  会平白限制工人（例如某次说「不要用 exec」，之后所有任务都不敢用）。 */
  private isLongTermPreference(entry: MemoryEntry): boolean {
    if (entry.content.startsWith("[禁止]")) return false;
    if (/^task:/.test(entry.source)) return false;
    if (/^llm:task_/.test(entry.source)) return false;
    return true;
  }

  /** 用户偏好的专用评分（无 query 时的绝对排序）：
   *  confidence * 基础权重；[禁止] 开头 + 来源 task:* 降权（不删，只是往后排）。 */
  private userPreferenceScore(entry: MemoryEntry): number {
    let base = entry.confidence;
    if (/^\[禁止\]/.test(entry.content) && /^task:/.test(entry.source)) base *= 0.5;
    return base;
  }

  /** 获取相关经验（任务执行前调用）。
   *  2026-12-08 真机查出：降级成 task 的 `[禁止]` 单次约束仍会从「相关经验」进来
   *  （`[禁止] 用 exec 和 desktop` 这类），以及「成功完成…结果：任务成功完成」
   *  这种零信息流水。注入前剔掉，多取几条再截 3 条，免得过滤完不够用。 */
  taskExperience(query: string): MemoryEntry[] {
    return this.search(query, 6)
      .filter((s) => s.entry.kind === "task")
      .filter((s) => !isUselessExperience(s.entry.content))
      .slice(0, 3)
      .map((s) => s.entry);
  }

  /** 总数。 */
  count(): number {
    return this.entries.length;
  }

  /** 导出全部（调试用）。 */
  all(): MemoryEntry[] {
    return [...this.entries];
  }
}

/** 「成功完成：<意图>。结果：任务成功完成」——只说了做完了，没说什么做成了，注入就是占字数。 */
const EMPTY_TASK_RESULT = /^成功完成：[\s\S]*结果：任务成功完成\s*$/;

/** 检索切词：中文按二元组（「股票短线」→ 股票/票短/短线），英文/数字按词。
 *  旧做法把整句当一个词，query 里只要不是整句相同就一分不得，「股票」搜不到任何中文记忆。 */
const CJK_RUN = /[\u4e00-\u9fff]+/g;
const ALNUM_TOKEN = /[a-z0-9][a-z0-9_.+#-]*/g;

function tokenSet(text: string, limit = 400): Set<string> {
  const out = new Set<string>();
  for (const run of text.match(CJK_RUN) ?? []) {
    // 单字不切（「的」会把一切都算命中）；二元组足够覆盖中文关键词。
    for (let i = 0; i + 1 < run.length; i++) {
      out.add(run.slice(i, i + 2));
      if (out.size >= limit) return out;
    }
  }
  for (const word of text.match(ALNUM_TOKEN) ?? []) {
    if (word.length >= 2) out.add(word);
    if (out.size >= limit) break;
  }
  return out;
}

/** 按字数预算取前 N 条，不再用固定条数硬截断。 */
function takeWithin<T>(
  items: readonly T[],
  textOf: (item: T) => string,
  maxChars: number,
  maxItems: number,
): T[] {
  const out: T[] = [];
  let used = 0;
  for (const item of items) {
    if (out.length >= maxItems) break;
    const cost = textOf(item).length + 3;
    if (out.length > 0 && used + cost > maxChars) break;
    out.push(item);
    used += cost;
  }
  return out;
}

/** 当「相关经验」注入没有信息量的条目。 */
function isUselessExperience(content: string): boolean {
  const text = content.trim();
  if (text.startsWith("[禁止]")) return true;
  return EMPTY_TASK_RESULT.test(text);
}

/** 明确的人物档案句式：自我介绍、长期所在地/工作、长期设备/习惯。 */
const PROFILE_PATTERNS: readonly RegExp[] = [
  /^我(?:叫|是|姓|住|在.{1,20}(?:工作|上班|生活))/,
  /^我的(?:名字|工作|职业|公司|设备|电脑|手机|常用|习惯|偏好)/,
  /^我(?:平时|一般|通常|每天|习惯|主要)/,
  /^我(?:用|在做|做的是)/,
];

/** 内容是否像一条稳定的人物档案（与 kind 无关，D9 拆开形态校验）。
 *  口径与 `isProfileCandidate` 原来那段一致：剥掉开头的 `[...]` 标签再 trim。 */
export function matchesProfilePattern(content: string): boolean {
  const text = content.replace(/^\[[^\]]*\]\s*/, "").trim();
  return PROFILE_PATTERNS.some((re) => re.test(text));
}

/** 「形状上是一条可用的人物档案」：active ∧ 不是单任务来源 ∧ 命中档案句式。**不看 kind**。
 *  D9 让 kind=profile 的直答提炼候选也能过这道校验（原来只认 kind=user）。 */
export function isProfileShaped(entry: MemoryEntry): boolean {
  if ((entry.status ?? "active") !== "active") return false;
  if (/^task:/.test(entry.source) || /^llm:task_/.test(entry.source)) return false;
  return matchesProfilePattern(entry.content);
}

/** user 条目是否其实是稳定的人物信息（用于把历史记忆迁移成 profile）。
 *  来源是单次任务的（task:*、llm:task_*）不动——那是做法，不是人物档案。
 *  行为与拆开前逐字一致：`kind === "user"` ∧ 形状校验。 */
export function isProfileCandidate(entry: MemoryEntry): boolean {
  return entry.kind === "user" && isProfileShaped(entry);
}

// ── 全局单例 ──────────────────────────────────────────────────────────────────

let globalStore: MemoryStore | null = null;

export function getMemoryStore(path?: string): MemoryStore {
  if (globalStore === null) globalStore = new MemoryStore(path);
  return globalStore;
}

/**
 * 生成注入系统提示词的记忆上下文。
 * 调用时机：工人开工前，把用户偏好和相关经验加进 extraSystemPrompt。
 *
 * `opts.sections`（D9）：只取其中几段。直答只用 `["profile", "user"]`（不注入任务经验，
 * 省 token）；不传 = 三段全开，工人调用（local-worker.ts）行为逐字不变。
 */
export function buildMemoryContext(
  store: MemoryStore,
  taskIntent: string,
  opts: { sections?: ReadonlyArray<"profile" | "user" | "experience"> } = {},
): string {
  const parts: string[] = [];
  const sections = opts.sections ?? ["profile", "user", "experience"];

  // 用户档案（稳定信息：身份/环境/长期习惯）。按 600 字预算取，最多 8 条（2026-12-16 从 4 提到 8，避免低置信度身份被挤掉）。
  if (sections.includes("profile")) {
    const profiles = takeWithin(store.profileEntries(), (e) => e.content, 600, 8);
    if (profiles.length > 0) {
      parts.push("## 用户档案（稳定信息）");
      for (const p of profiles) {
        parts.push(`- ${p.content}`);
      }
    }
  }

  // 用户偏好（按分数排好的；单次任务约束不进这里）。最多 8 条/900 字，
  // 原来 slice(0,5) 会让真正靠后但更值钱的长期偏好永远进不来。
  if (sections.includes("user")) {
    const prefs = takeWithin(store.userPreferences({ excludeOneOff: true }), (e) => e.content, 900, 8);
    if (prefs.length > 0) {
      parts.push("## 用户偏好（记住这些）");
      for (const p of prefs) {
        parts.push(`- ${p.content}`);
      }
    }
  }

  // 相关任务经验
  if (sections.includes("experience")) {
    const experience = takeWithin(store.taskExperience(taskIntent), (e) => e.content, 600, 3);
    if (experience.length > 0) {
      parts.push("## 相关经验（之前做过类似的事）");
      for (const e of experience) {
        parts.push(`- ${e.content}`);
      }
    }
  }

  return parts.length > 0 ? "\n\n" + parts.join("\n") : "";
}

type MemoryAddOpts = NonNullable<Parameters<MemoryStore["add"]>[2]>;

function buildMemoryEntryForAdd(kind: MemoryKind, content: string, opts: MemoryAddOpts): MemoryEntry {
  const text = content.trim().slice(0, 2000);
  // DONG-5：调用方没显式给结构化字段时，从内容里保守推断（普通文本不猜人名）。
  const inferred = inferMemoryMeta(text);
  const person = opts.person ?? inferred.person;
  const project = opts.project ?? inferred.project;
  const topics = opts.topics ?? inferred.topics;
  const occurred_at = opts.occurred_at ?? inferred.occurred_at;
  const entry: MemoryEntry = {
    id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    kind,
    content: text,
    scope: (opts.scope ?? []).map(lowerCaseStr),
    confidence: Math.max(0, Math.min(1, opts.confidence ?? 0.8)),
    source: opts.source ?? "session",
    created_at: new Date().toISOString(),
    status: opts.status,
    supersedes: opts.supersedes,
    valid_until: opts.valid_until,
    quote: opts.quote,
    ...(opts.message_id === undefined ? {} : { message_id: opts.message_id }),
    ...(person === undefined ? {} : { person }),
    ...(project === undefined ? {} : { project }),
    ...(topics === undefined || topics.length === 0 ? {} : { topics }),
    ...(occurred_at === undefined ? {} : { occurred_at }),
  };
  return entry;
}

function lowerCaseStr(s: string): string {
  return s.toLowerCase();
}

