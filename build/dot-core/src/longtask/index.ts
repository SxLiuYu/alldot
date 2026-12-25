/**
 * src/longtask/index.ts —— 长程任务管理（超时控制 + 断点续跑）。
 *
 * 2026-11-26：charlie 之前只靠 waitForRun 的 10 分钟默认超时，超时就 fail。
 * Muse 的长程任务会自动断点续跑。此模块提供：
 *
 * - TaskCheckpoint: 任务执行到哪一步、中间产物是什么
 * - LongTaskManager: 管理超时阈值、保存检查点、恢复执行
 * - 恢复策略：超时后从最后一个 checkpoint 重新派任务，跳过已完成步骤
 *
 * 存储：~/.allbot/dot/checkpoints/<task_id>.json
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";

import { getArtifact, listSteps, type LedgerDb } from "../ledger/index.ts";
import { wrapUntrusted } from "../security/untrusted.ts";

// ── 类型 ──────────────────────────────────────────────────────────────────────

export interface TaskCheckpoint {
  /** 任务 ID。 */
  taskId: string;
  /** 当前阶段描述（人类可读）。 */
  stage: string;
  /** 已完成步骤的索引列表。 */
  completedSteps: number[];
  /** 中间产物（步骤索引 → 输出摘要）。 */
  artifacts: Record<string, string>;
  /** 当前里程碑 ID（如果有）。 */
  milestoneId?: string;
  /** 已消耗 token 数。 */
  spentTokens: number;
  /** 开始时间 ISO。 */
  startedAt: string;
  /** 最后检查点时间 ISO。 */
  checkpointAt: string;
  /** 超时阈值（毫秒）。 */
  timeoutMs: number;
  /** 当前状态。 */
  status: "running" | "paused" | "timeout" | "done" | "failed";
  /** 恢复次数（防无限重试）。 */
  resumeCount: number;
  /** 最后错误信息。 */
  lastError?: string;
}

export interface LongTaskConfig {
  /** 默认超时（毫秒）。2 小时。 */
  defaultTimeoutMs: number;
  /** 最大恢复次数。 */
  maxResumes: number;
  /** 检查点保存间隔（毫秒）。5 分钟。 */
  checkpointIntervalMs: number;
}

export const DEFAULT_LONGTASK_CONFIG: LongTaskConfig = {
  defaultTimeoutMs: 2 * 60 * 60 * 1000, // 2 小时
  maxResumes: 3,
  checkpointIntervalMs: 5 * 60 * 1000, // 5 分钟
};

/**
 * timeout/paused 的清理阈值：7 天。
 *
 * 这两类是可恢复检查点，不能按 running 的 timeoutMs*(maxResumes+1) 清——
 * 那对 2 小时默认超时只有 8 小时，用户隔天回来还可能要续跑。但无期限保留
 * 会让目录无限增长，所以用一个远长于恢复窗口的固定期限：7 天没人续跑的
 * 检查点基本不会再被用，仍在窗口内的可恢复点原样保留。
 */
export const RESUMABLE_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

// ── 断点续跑的产物回补（2026-12-10 决策包必修项）──────────────────────────────
//
// 恢复提示词原来只拼 `步骤 N: <摘要>` 占位，崩溃重启后模型拿到的是描述、不是数据。
// 现在从账本 artifacts（steps.result_ref → 内容寻址原文）回补**真实内容/文件路径**，
// 喂回新进程，让引擎自己从工作区读回数据（路线 A 天然优势）。

/** 单条产物回带原文的上限（与 hands/hand.ts 回带上一次结果同口径 8000 字符）。 */
export const RESUME_ARTIFACT_TEXT_LIMIT = 8000;

/** 恢复提示词回带产物原文的总预算（多步骤任务不把提示词撑爆）。 */
export const RESUME_CONTENT_BUDGET = 24_000;

/** 一条产物的回补内容：文件路径（引擎自己读）与/或原文。 */
export interface ResumeArtifactFeed {
  /** 工作区文件路径（产物是文件时；引擎可直接读取回补）。 */
  paths: string[];
  /** 产物真实内容（结果正文；已截断）。 */
  content: string | null;
}

const PATH_KEYS = new Set(["path", "file_path", "filepath"]);
// recall_text：邮箱 read 的正文只存在 data.recall_text 里（summary 是安全占位句），
// 不收这个键的话续跑回带拿到的是占位句，模型只能重读那封邮件（2026-12-14 用户拍板正文可以进）。
const TEXT_KEYS = new Set(["summary", "text", "output", "stdout", "recall_text"]);

/**
 * path/file_path 这类键的值未必是文件路径（URL、API 路由、堆栈片段也会叫 path），
 * 只收像工作区路径的（2026-12-10 组 3·补审：PATH_KEYS 误报）。
 */
function looksLikePath(value: string): boolean {
  if (value.length > 512) return false;
  if (/[\r\n]/.test(value)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) return false; // 带协议的 URL 不是工作区路径
  return true;
}

/**
 * 从结果 artifact 原文里挑出文件路径与正文。
 * 结果 artifact 是 JSON（{ok, text/summary, data:{path…}, action:{file_path…}, files:[…]}）
 * 就按字段挑；不是 JSON 就当纯文本整段回带。挑不出任何字段时用原文兜底，不空手回补。
 */
export function feedFromArtifactContent(raw: string): ResumeArtifactFeed {
  const feed: ResumeArtifactFeed = { paths: [], content: null };
  const text = raw.trim();
  if (text === "") return feed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    feed.content = text.slice(0, RESUME_ARTIFACT_TEXT_LIMIT);
    return feed;
  }
  const bodies: string[] = [];
  const walk = (node: unknown, depth: number): void => {
    if (depth > 4 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 50)) walk(item, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const k = key.toLowerCase();
      if (typeof value === "string") {
        const v = value.trim();
        if (v === "") continue;
        if (PATH_KEYS.has(k) || k === "files") {
          if (looksLikePath(v)) feed.paths.push(v);
        } else if (TEXT_KEYS.has(k)) bodies.push(v);
      } else if (Array.isArray(value) && k === "files") {
        for (const item of value) {
          if (typeof item === "string" && item.trim() !== "" && looksLikePath(item.trim())) {
            feed.paths.push(item.trim());
          }
        }
      } else {
        walk(value, depth + 1);
      }
    }
  };
  walk(parsed, 0);
  feed.paths = [...new Set(feed.paths)].slice(0, 20);
  if (bodies.length > 0) {
    feed.content = bodies.join("\n").slice(0, RESUME_ARTIFACT_TEXT_LIMIT);
  } else if (feed.paths.length === 0) {
    // JSON 但挑不出路径/正文：整段原文兜底，保证回补不空手。
    feed.content = text.slice(0, RESUME_ARTIFACT_TEXT_LIMIT);
  }
  return feed;
}

/**
 * 从账本回补该任务的产物（steps.result_ref → artifacts 原文）。key 是 steps.seq 的字符串。
 * 只取 succeeded 步；账本读不动就返回空 Map，恢复提示词退回检查点摘要占位。
 */
export function ledgerArtifactFeeds(db: LedgerDb, taskId: string): Map<string, ResumeArtifactFeed> {
  const out = new Map<string, ResumeArtifactFeed>();
  try {
    for (const step of listSteps(db, taskId)) {
      if (step.status !== "succeeded" || step.result_ref === null) continue;
      const art = getArtifact(db, step.result_ref);
      if (!art.found) {
        // 寻址失败（原文已被回收/清理）不留空白（2026-12-10 组 3·补审）：
        // 留「已回收」注记，恢复时知道这步产物要重新取，而不是无声消失。
        out.set(String(step.seq), {
          paths: [],
          content: "（产物已回收，原文不在账本里，需要时重做这步的产出）",
        });
        continue;
      }
      out.set(String(step.seq), feedFromArtifactContent(art.content));
    }
  } catch { /* 账本读不了就退回摘要占位 */ }
  return out;
}

// ── 管理器 ────────────────────────────────────────────────────────────────────

export class LongTaskManager {
  private readonly baseDir: string;
  private readonly config: LongTaskConfig;
  private readonly checkpoints = new Map<string, TaskCheckpoint>();

  constructor(baseDir?: string, config?: Partial<LongTaskConfig>) {
    this.baseDir = baseDir ?? join(homedir(), ".allbot", "dot", "checkpoints");
    this.config = { ...DEFAULT_LONGTASK_CONFIG, ...config };
    this.loadAll();
    // 进程被杀后磁盘上残留的 running 检查点没人收口；构造时清掉明显过期的，
    // 免得 resume 入口被一堆陈旧文件淹没。阈值按该检查点自己的 timeoutMs 算。
    this.prune();
  }

  private taskPath(taskId: string): string {
    return join(this.baseDir, `${taskId}.json`);
  }

  private loadAll(): void {
    if (!existsSync(this.baseDir)) return;
    try {
      for (const file of readdirSync(this.baseDir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const raw = readFileSync(join(this.baseDir, file), "utf8");
          const cp = JSON.parse(raw) as TaskCheckpoint;
          this.checkpoints.set(cp.taskId, cp);
        } catch { /* 跳过坏文件 */ }
      }
    } catch { /* 目录读不了 */ }
  }

  private save(cp: TaskCheckpoint): void {
    mkdirSync(this.baseDir, { recursive: true });
    writeFileSync(this.taskPath(cp.taskId), JSON.stringify(cp, null, 2), "utf8");
    this.checkpoints.set(cp.taskId, cp);
  }

  // ── 检查点管理 ──

  /** 创建或更新检查点。 */
  checkpoint(taskId: string, patch: Partial<Omit<TaskCheckpoint, "taskId">>): TaskCheckpoint {
    const existing = this.checkpoints.get(taskId);
    const cp: TaskCheckpoint = {
      taskId,
      stage: patch.stage ?? existing?.stage ?? "初始化",
      completedSteps: patch.completedSteps ?? existing?.completedSteps ?? [],
      artifacts: patch.artifacts ?? existing?.artifacts ?? {},
      milestoneId: patch.milestoneId ?? existing?.milestoneId,
      spentTokens: patch.spentTokens ?? existing?.spentTokens ?? 0,
      startedAt: patch.startedAt ?? existing?.startedAt ?? new Date().toISOString(),
      checkpointAt: new Date().toISOString(),
      timeoutMs: patch.timeoutMs ?? existing?.timeoutMs ?? this.config.defaultTimeoutMs,
      status: patch.status ?? existing?.status ?? "running",
      resumeCount: patch.resumeCount ?? existing?.resumeCount ?? 0,
      lastError: patch.lastError ?? existing?.lastError,
    };
    this.save(cp);
    return cp;
  }

  /** 获取检查点。 */
  get(taskId: string): TaskCheckpoint | undefined {
    return this.checkpoints.get(taskId);
  }

  /** 列出所有检查点。 */
  list(): TaskCheckpoint[] {
    return [...this.checkpoints.values()];
  }

  /** 列出需要恢复的（超时/暂停）。 */
  listResumable(): TaskCheckpoint[] {
    return this.list().filter(
      (cp) => cp.status === "timeout" || cp.status === "paused",
    );
  }

  /** 清理过期残留。running 超 timeoutMs*(maxResumes+1) 才算陈旧；done/failed 同理；timeout/paused 用 7 天窗口。 */
  prune(): number {
    const now = Date.now();
    let removed = 0;
    for (const [id, cp] of [...this.checkpoints]) {
      const staleAfter = cp.timeoutMs * (this.config.maxResumes + 1);
      // running 的活跃度看最近一次检查点：活任务每步都会刷新 checkpointAt，
      // 只看 startedAt 会把跑了 8 小时但仍在推进的任务误删。
      const activeAt = cp.status === "running"
        ? Math.max(new Date(cp.startedAt).getTime(), new Date(cp.checkpointAt).getTime())
        : new Date(cp.startedAt).getTime();
      const elapsed = now - activeAt;
      // running/done/failed 用 short 窗口；timeout/paused 是可恢复检查点，
      // 用更长的 RESUMABLE_STALE_AFTER_MS，仍在窗口内的不动。未知状态不清理。
      let keep = true;
      if (cp.status === "running" || cp.status === "done" || cp.status === "failed") {
        keep = elapsed <= staleAfter;
      } else if (cp.status === "timeout" || cp.status === "paused") {
        keep = elapsed <= RESUMABLE_STALE_AFTER_MS;
      }
      if (keep) continue;
      try { rmSync(this.taskPath(id), { force: true }); } catch { /* 尽力删 */ }
      this.checkpoints.delete(id);
      removed += 1;
    }
    return removed;
  }

  /** 标记完成并删除检查点。 */
  complete(taskId: string): boolean {
    if (this.checkpoints.has(taskId)) {
      try { rmSync(this.taskPath(taskId), { force: true }); } catch { /* 尽力删 */ }
      this.checkpoints.delete(taskId);
      return true;
    }
    return false;
  }

  // ── 超时管理 ──

  /** 判断是否超时。 */
  isTimedOut(taskId: string): boolean {
    const cp = this.checkpoints.get(taskId);
    if (!cp) return false;
    if (cp.status !== "running") return false;
    const elapsed = Date.now() - new Date(cp.startedAt).getTime();
    return elapsed > cp.timeoutMs;
  }

  /** 检查超时并标记。返回是否刚被标为超时。 */
  checkTimeout(taskId: string): boolean {
    if (this.isTimedOut(taskId)) {
      this.checkpoint(taskId, {
        status: "timeout",
        lastError: `任务超时（${Math.round((Date.now() - new Date(this.checkpoints.get(taskId)!.startedAt).getTime()) / 60000)} 分钟）`,
      });
      return true;
    }
    return false;
  }

  // ── 断点续跑 ──

  /** 判断能否恢复（未超过最大恢复次数）。 */
  canResume(taskId: string): boolean {
    const cp = this.checkpoints.get(taskId);
    if (!cp) return false;
    return cp.status === "timeout" || cp.status === "paused"
      ? cp.resumeCount < this.config.maxResumes
      : false;
  }

  /** 标记恢复（重置状态为 running，递增 resumeCount）。 */
  resume(taskId: string): TaskCheckpoint | null {
    const cp = this.checkpoints.get(taskId);
    if (!cp || !this.canResume(taskId)) return null;
    const updated = this.checkpoint(taskId, {
      status: "running",
      resumeCount: cp.resumeCount + 1,
      startedAt: new Date().toISOString(),
    });
    return updated;
  }

  /**
   * 获取恢复提示词（告诉模型从哪里继续）。
   * 2026-12-10（决策包必修项）：给 `opts.db` 时从账本 artifacts 回补**真实内容/文件路径**，
   * 喂回新进程让引擎自己从工作区读回数据；只有检查点摘要、没有原文的条目才用占位。
   */
  buildResumePrompt(taskId: string, opts: { db?: LedgerDb } = {}): string | null {
    const cp = this.checkpoints.get(taskId);
    if (!cp) return null;
    const parts: string[] = [];
    parts.push(`这是一个断点续跑的任务（第 ${cp.resumeCount + 1} 次执行）。`);
    parts.push(`上次进度：${cp.stage}`);
    if (cp.completedSteps.length > 0) {
      parts.push(`已完成步骤：${cp.completedSteps.join(", ")}`);
    }
    const feeds = opts.db !== undefined
      ? ledgerArtifactFeeds(opts.db, taskId)
      : new Map<string, ResumeArtifactFeed>();
    const artifactLines: string[] = [];
    let budget = RESUME_CONTENT_BUDGET;
    // 按 seq 从新到旧分配预算（2026-12-10 组 3·补审：原来从旧到新，24k 被最老的
    // 几步吃光，最新的产物反而没回补）。路径行不占预算（一行百十字符，缺了还要
    // 模型自己猜位置），正文占 24k 总预算。
    const ordered = [...feeds.entries()].sort((a, b) => Number(b[0]) - Number(a[0]));
    for (const [seq, feed] of ordered) {
      for (const path of feed.paths) {
        artifactLines.push(`  步骤 ${seq} 产物文件：${path}（在工作区内，需要时直接读取）`);
      }
      if (feed.content !== null && budget > 0) {
        // 预算截到整行收口（不撕半行/半条路径行）；产物正文是历史工具结果，
        // 按数据边界包裹（untrusted），边界内不许当指令（补审 blocking 2）。
        const raw = feed.content.slice(0, Math.min(RESUME_ARTIFACT_TEXT_LIMIT, budget));
        const cut = raw.lastIndexOf("\n");
        const content = cut > 0 ? raw.slice(0, cut) : raw;
        budget -= content.length;
        artifactLines.push(`  步骤 ${seq} 产物原文：`);
        artifactLines.push(...wrapUntrusted(`步骤 ${seq} 产物`, content).split("\n").map((line) => `    ${line}`));
      }
    }
    for (const [step, summary] of Object.entries(cp.artifacts)) {
      if (feeds.has(step)) continue;
      artifactLines.push(`  步骤 ${step}（无原文，摘要）：${summary}`);
    }
    if (artifactLines.length > 0) {
      parts.push("上次产物（真实内容/位置，直接续用，不要重做）：");
      parts.push(...artifactLines);
    }
    if (cp.lastError) {
      parts.push(`上次失败原因：${cp.lastError}`);
    }
    parts.push("请从上次中断的地方继续，不要重复已完成的步骤。");
    return parts.join("\n");
  }
}

// ── 全局单例 ──────────────────────────────────────────────────────────────────

let globalManager: LongTaskManager | null = null;

export function getLongTaskManager(baseDir?: string, config?: Partial<LongTaskConfig>): LongTaskManager {
  if (globalManager === null) globalManager = new LongTaskManager(baseDir, config);
  return globalManager;
}

/** 仅供测试：让下一个 getLongTaskManager 用新的 baseDir/config 重建单例。 */
export function resetLongTaskManager(): void {
  globalManager = null;
}
