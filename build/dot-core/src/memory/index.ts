/**
 * src/memory/index.ts —— 跨会话记忆（对标 Muse 的 persistent memory）。
 *
 * 2026-11-26：用户要求「实现 muse 那样的产品」。Muse 的核心体验之一是
 * AI 记得你之前说过什么、做过什么、偏好什么。alldot 之前每次会话都重来。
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
}

export interface MemorySearchResult {
  entry: MemoryEntry;
  score: number;
}

// ── 记忆存储 ──────────────────────────────────────────────────────────────────

export class MemoryStore {
  private readonly path: string;
  private entries: MemoryEntry[] = [];

  constructor(path?: string) {
    this.path = path ?? join(homedir(), ".allbot", "dot", "memory.jsonl");
    this.load();
  }

  /** 重新从磁盘读整份文件（只保留本次读到的条目）。多实例共写一份 JSONL 时，
   *  读写前先调用它，避免拿旧快照整文件覆写，把别的实例后来写的条目丢掉。 */
  reload(): void {
    this.entries = [];
    this.load();
  }

  private load(): void {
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
    } = {},
  ): MemoryEntry {
    const entry: MemoryEntry = {
      id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      kind,
      content: content.trim().slice(0, 2000),
      scope: (opts.scope ?? []).map((s) => s.toLowerCase()),
      confidence: Math.max(0, Math.min(1, opts.confidence ?? 0.8)),
      source: opts.source ?? "session",
      created_at: new Date().toISOString(),
      status: opts.status,
      supersedes: opts.supersedes,
      valid_until: opts.valid_until,
    };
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

  /** 检索记忆。query 是当前任务描述/上下文。已被取代（superseded）的条目不参与。 */
  search(query: string, topK = 5): MemorySearchResult[] {
    const q = query.toLowerCase();
    const scored = this.entries
      .filter((entry) => (entry.status ?? "active") === "active")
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
      if (query.includes(scope)) score += 0.5;
    }
    // content 关键词匹配（简单分词）
    const words = entry.content.toLowerCase().split(/[\s,.;:!?，。；：！？、]+/).filter((w) => w.length >= 2);
    for (const w of words) {
      if (query.includes(w)) score += 0.15;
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

/** 当「相关经验」注入没有信息量的条目。 */
function isUselessExperience(content: string): boolean {
  const text = content.trim();
  if (text.startsWith("[禁止]")) return true;
  return EMPTY_TASK_RESULT.test(text);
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
 */
export function buildMemoryContext(store: MemoryStore, taskIntent: string): string {
  const parts: string[] = [];

  // 用户偏好（取前 5 条按分数排好的；单次任务约束不进这里）
  const prefs = store.userPreferences({ excludeOneOff: true });
  if (prefs.length > 0) {
    parts.push("## 用户偏好（记住这些）");
    for (const p of prefs.slice(0, 5)) {
      parts.push(`- ${p.content}`);
    }
  }

  // 相关任务经验
  const experience = store.taskExperience(taskIntent);
  if (experience.length > 0) {
    parts.push("## 相关经验（之前做过类似的事）");
    for (const e of experience) {
      parts.push(`- ${e.content}`);
    }
  }

  return parts.length > 0 ? "\n\n" + parts.join("\n") : "";
}
