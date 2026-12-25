/**
 * src/agenda/goal-store.ts —— 长期目标/项目的 JSON 存储层。
 *
 * 文件位置：<dotDir>/state/goals.json，结构 {version:1, goals:[...]}。
 * 原子写（tmp + rename，覆盖前留 .bak）、坏 JSON 备份成 .corrupt-<ts> 不崩、
 * 按 dotDir 维度串行写入（进程内 Promise 链），避免并发 POST 互相覆盖。
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";

export const GOAL_STATUSES = ["active", "paused", "done", "archived"] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

export interface GoalMilestone {
  id: string;
  title: string;
  done: boolean;
  doneAt: string | null;
}

export interface GoalUpdate {
  at: string;
  text: string;
  progress?: number;
}

export interface Goal {
  id: string;
  title: string;
  description: string;
  status: GoalStatus;
  progress: number;
  milestones: GoalMilestone[];
  linkedTaskIds: string[];
  updates: GoalUpdate[];
  targetDate: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GoalsFile {
  version: 1;
  goals: Goal[];
}

export function goalsFilePath(dotDir: string): string {
  return join(dotDir, "state", "goals.json");
}

export function emptyGoalsFile(): GoalsFile {
  return { version: 1, goals: [] };
}

export function newGoalId(): string {
  return `goal_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
}

export function newMilestoneId(): string {
  return `ms_${randomBytes(4).toString("hex")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asIso(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() !== "" ? value : fallback;
}

function normalizeMilestone(raw: unknown): GoalMilestone | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw["id"]).trim();
  const title = asString(raw["title"]).trim();
  if (id === "" || title === "") return null;
  const done = raw["done"] === true;
  return {
    id,
    title,
    done,
    doneAt: done ? (typeof raw["doneAt"] === "string" ? raw["doneAt"] : null) : null,
  };
}

function normalizeUpdate(raw: unknown): GoalUpdate | null {
  if (!isRecord(raw)) return null;
  const text = asString(raw["text"]).trim();
  if (text === "") return null;
  const at = asIso(raw["at"], new Date(0).toISOString());
  const progress = typeof raw["progress"] === "number" && Number.isFinite(raw["progress"])
    ? Math.max(0, Math.min(100, Math.round(raw["progress"])))
    : undefined;
  return progress === undefined ? { at, text } : { at, text, progress };
}

function normalizeGoal(raw: unknown): Goal | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw["id"]).trim();
  const title = asString(raw["title"]).trim();
  if (id === "" || title === "") return null;
  const nowIso = new Date(0).toISOString();
  const statusRaw = asString(raw["status"], "active");
  const status = (GOAL_STATUSES as readonly string[]).includes(statusRaw) ? (statusRaw as GoalStatus) : "active";
  const milestones = Array.isArray(raw["milestones"])
    ? raw["milestones"].map(normalizeMilestone).filter((m): m is GoalMilestone => m !== null)
    : [];
  const updates = Array.isArray(raw["updates"])
    ? raw["updates"].map(normalizeUpdate).filter((u): u is GoalUpdate => u !== null)
    : [];
  const linkedTaskIds = Array.isArray(raw["linkedTaskIds"])
    ? raw["linkedTaskIds"].filter((t): t is string => typeof t === "string" && t.trim() !== "")
    : [];
  const progressRaw = typeof raw["progress"] === "number" && Number.isFinite(raw["progress"])
    ? Math.max(0, Math.min(100, Math.round(raw["progress"])))
    : 0;
  const createdAt = asIso(raw["createdAt"], nowIso);
  return {
    id,
    title,
    description: asString(raw["description"]),
    status,
    progress: progressRaw,
    milestones,
    linkedTaskIds,
    updates,
    targetDate: typeof raw["targetDate"] === "string" && raw["targetDate"].trim() !== "" ? raw["targetDate"].trim() : null,
    createdAt,
    updatedAt: asIso(raw["updatedAt"], createdAt),
  };
}

/** 读 goals.json；不存在返回空文件，坏 JSON 先备份 .corrupt-<ts> 再返回空文件。 */
export function readGoalsFile(dotDir: string): GoalsFile {
  const path = goalsFilePath(dotDir);
  if (!existsSync(path)) return emptyGoalsFile();
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return emptyGoalsFile();
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed["goals"])) return emptyGoalsFile();
    return {
      version: 1,
      goals: parsed["goals"].map(normalizeGoal).filter((g): g is Goal => g !== null),
    };
  } catch {
    try {
      copyFileSync(path, `${path}.corrupt-${Date.now()}`);
    } catch {
      // 备份失败也不崩：返回空文件。
    }
    return emptyGoalsFile();
  }
}

/** 同步原子写：覆盖前留 .bak，写临时文件再 rename。 */
export function writeGoalsFileSync(dotDir: string, file: GoalsFile): void {
  const path = goalsFilePath(dotDir);
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    try {
      copyFileSync(path, `${path}.bak`);
    } catch {
      // 备份失败不影响主写入。
    }
  }
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(file, null, 2), "utf8");
  renameSync(tmp, path);
}

const writeQueues = new Map<string, Promise<void>>();

/** 按规范化 dotDir 串行执行写任务（进程内 Promise 链）。 */
export function withGoalsWriteLock<T>(dotDir: string, task: () => T | Promise<T>): Promise<T> {
  const key = resolve(dotDir);
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const run = prev.then(() => task());
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  writeQueues.set(key, tail);
  void tail.then(() => {
    if (writeQueues.get(key) === tail) writeQueues.delete(key);
  });
  return run;
}

/**
 * 在写队列里做「读-改-写」。mutator 返回 undefined 视为无变更、不落盘；
 * 抛错时不落盘，异常原样抛给调用方。
 */
export function mutateGoalsFile<T>(
  dotDir: string,
  mutator: (file: GoalsFile) => T | undefined,
): Promise<T | undefined> {
  return withGoalsWriteLock(dotDir, () => {
    const file = readGoalsFile(dotDir);
    const result = mutator(file);
    if (result !== undefined) writeGoalsFileSync(dotDir, file);
    return result;
  });
}
