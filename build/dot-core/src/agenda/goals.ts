/**
 * src/agenda/goals.ts —— 长期目标/项目的服务层与纯 HTTP 调度（JIE-6）。
 *
 * - getGoalService(dotDir)：按规范化绝对路径缓存的单例，共用 goal-store 的写队列；
 * - handleGoalsHttp：纯函数调度，主会话挂到 /goals 路由下；
 * - report / contextBrief：进度汇报与跨会话续接简报。
 */

import { resolve } from "node:path";
import {
  GOAL_STATUSES,
  goalsFilePath,
  mutateGoalsFile,
  newGoalId,
  newMilestoneId,
  readGoalsFile,
  type Goal,
  type GoalMilestone,
  type GoalStatus,
  type GoalUpdate,
  type GoalsFile,
} from "./goal-store.ts";

export type { Goal, GoalMilestone, GoalStatus, GoalUpdate, GoalsFile };
export { goalsFilePath, readGoalsFile, GOAL_STATUSES };

export const MAX_GOAL_TITLE_CHARS = 200;
export const MAX_GOAL_MILESTONES = 50;
export const MAX_GOAL_LINKED_TASKS = 50;
export const MAX_GOAL_UPDATES = 100;
export const MAX_CONTEXT_BRIEF_CHARS = 600;

export class GoalValidationError extends Error {}

export interface GoalCreateInput {
  title: string;
  description?: string;
  targetDate?: string;
  milestones?: string[];
}

export interface GoalUpdateInput {
  id: string;
  note?: string;
  progress?: number;
  status?: string;
  milestoneId?: string;
  milestoneDone?: boolean;
  linkTaskId?: string;
}

export interface GoalReport {
  report: string;
  contextBrief: string;
}

export interface GoalService {
  list(filter?: { status?: string }): Goal[];
  get(id: string): Goal | undefined;
  create(input: GoalCreateInput): Promise<Goal>;
  update(input: GoalUpdateInput): Promise<Goal | undefined>;
  report(id: string): Promise<GoalReport | undefined>;
}

const STATUS_LABELS: Record<GoalStatus, string> = {
  active: "进行中",
  paused: "暂停",
  done: "已完成",
  archived: "已归档",
};

export function goalStatusLabel(status: GoalStatus): string {
  return STATUS_LABELS[status] ?? status;
}

export function isGoalStatus(value: unknown): value is GoalStatus {
  return typeof value === "string" && (GOAL_STATUSES as readonly string[]).includes(value);
}

export function clampProgress(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/** 有里程碑时按已完成比例四舍五入；没有里程碑时用显式进度（夹 0..100）。 */
export function computeGoalProgress(
  milestones: readonly GoalMilestone[],
  explicitProgress?: number,
): number {
  if (milestones.length > 0) {
    const done = milestones.filter((m) => m.done).length;
    return Math.round((done / milestones.length) * 100);
  }
  return clampProgress(explicitProgress ?? 0);
}

export function validateGoalTitle(raw: unknown): string {
  const title = typeof raw === "string" ? raw.trim() : "";
  if (title === "") throw new GoalValidationError("title 不能为空");
  if (title.length > MAX_GOAL_TITLE_CHARS) {
    throw new GoalValidationError(`title 最多 ${MAX_GOAL_TITLE_CHARS} 字`);
  }
  return title;
}

/** 里程碑输入：字符串数组或逗号/换行分隔字符串；去空白、丢空项。 */
export function normalizeMilestoneTitles(raw: unknown): string[] {
  let items: unknown[];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === "string") {
    items = raw.split(/[,，\n]/);
  } else {
    return [];
  }
  const out: string[] = [];
  for (const item of items) {
    const text = typeof item === "string" ? item.trim() : "";
    if (text !== "") out.push(text);
  }
  return out;
}

function validateMilestoneTitles(titles: readonly string[]): void {
  if (titles.length > MAX_GOAL_MILESTONES) {
    throw new GoalValidationError(`里程碑最多 ${MAX_GOAL_MILESTONES} 个`);
  }
  for (const title of titles) {
    if (title.length > MAX_GOAL_TITLE_CHARS) {
      throw new GoalValidationError(`里程碑标题最多 ${MAX_GOAL_TITLE_CHARS} 字`);
    }
  }
}

function buildGoal(input: GoalCreateInput, nowIso: string): Goal {
  const title = validateGoalTitle(input.title);
  const titles = normalizeMilestoneTitles(input.milestones);
  validateMilestoneTitles(titles);
  const milestones: GoalMilestone[] = titles.map((t) => ({
    id: newMilestoneId(),
    title: t,
    done: false,
    doneAt: null,
  }));
  return {
    id: newGoalId(),
    title,
    description: typeof input.description === "string" ? input.description.trim() : "",
    status: "active",
    progress: computeGoalProgress(milestones, 0),
    milestones,
    linkedTaskIds: [],
    updates: [],
    targetDate: typeof input.targetDate === "string" && input.targetDate.trim() !== "" ? input.targetDate.trim() : null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function applyGoalUpdate(goal: Goal, input: GoalUpdateInput, nowIso: string): boolean {
  let changed = false;
  if (applyGoalStatusPatch(goal, input)) changed = true;
  if (applyGoalMilestonePatch(goal, input, nowIso)) changed = true;
  if (applyGoalProgressPatch(goal, input)) changed = true;
  if (applyGoalLinkTaskPatch(goal, input)) changed = true;
  if (appendGoalNoteUpdate(goal, input, nowIso)) changed = true;
  return changed;
}

function shortTime(iso: string): string {
  const t = iso.indexOf("T");
  return (t > 0 ? `${iso.slice(0, t)} ${iso.slice(t + 1, t + 6)}` : iso).trim();
}

export function buildGoalReport(goal: Goal): GoalReport {
  const doneCount = goal.milestones.filter((m) => m.done).length;
  const total = goal.milestones.length;
  const recent = goal.updates.slice(-2);
  const nextMs = goal.milestones.find((m) => !m.done);

  const lines: string[] = [
    `目标：${goal.title}`,
    `状态：${goalStatusLabel(goal.status)}（${goal.status}），进度 ${goal.progress}%`,
  ];
  if (total > 0) lines.push(`里程碑：${doneCount}/${total} 已完成`);
  if (goal.targetDate !== null) lines.push(`目标日期：${goal.targetDate}`);
  if (recent.length > 0) {
    lines.push("最近进展：");
    for (const u of recent) {
      lines.push(`- ${shortTime(u.at)} ${u.text}${u.progress !== undefined ? `（${u.progress}%）` : ""}`);
    }
  } else {
    lines.push("最近进展：暂无记录");
  }
  lines.push(
    nextMs !== undefined
      ? `下一步：推进里程碑「${nextMs.title}」`
      : total > 0
        ? "下一步：里程碑已全部完成，可以标记目标完成（status=done）"
        : "下一步：补充里程碑或更新进度",
  );

  const brief: string[] = [`【长期目标续接】${goal.title}（${goal.id}）`];
  brief.push(
    `状态：${goalStatusLabel(goal.status)}，进度 ${goal.progress}%` +
      (total > 0 ? `，里程碑 ${doneCount}/${total}` : "") +
      (goal.targetDate !== null ? `，截止 ${goal.targetDate}` : ""),
  );
  const undone = goal.milestones.filter((m) => !m.done);
  if (undone.length > 0) {
    brief.push(`未完成里程碑：${undone.map((m) => `${m.title}（${m.id}）`).join("；")}`);
  }
  const recent3 = goal.updates.slice(-3);
  if (recent3.length > 0) {
    brief.push(`最近进展：${recent3.map((u) => `${shortTime(u.at)} ${u.text}`).join("；")}`);
  }
  if (goal.linkedTaskIds.length > 0) {
    brief.push(`关联任务：${goal.linkedTaskIds.join("、")}`);
  }
  brief.push(
    nextMs !== undefined
      ? `建议下一步：推进里程碑「${nextMs.title}」并更新进展`
      : total > 0
        ? "建议下一步：确认目标是否完成，可标记 done"
        : "建议下一步：更新进度或补充里程碑",
  );

  return {
    report: lines.join("\n"),
    contextBrief: brief.join("\n").slice(0, MAX_CONTEXT_BRIEF_CHARS),
  };
}

function validateUpdateInput(input: GoalUpdateInput): void {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (id === "") throw new GoalValidationError("缺少目标 id");
  if (input.status !== undefined && !isGoalStatus(input.status)) {
    throw new GoalValidationError(`status 只能是 ${GOAL_STATUSES.join("/")}`);
  }
  if (input.progress !== undefined && (typeof input.progress !== "number" || !Number.isFinite(input.progress))) {
    throw new GoalValidationError("progress 要是 0..100 的数字");
  }
  if (input.milestoneId !== undefined && typeof input.milestoneDone !== "boolean") {
    throw new GoalValidationError("标里程碑要同时给 milestoneDone（true/false）");
  }
}

export function createGoalService(dotDir: string): GoalService {
  return {
    list(filter) {
      const file = readGoalsFile(dotDir);
      const goals = filter?.status === undefined || filter.status === ""
        ? file.goals
        : file.goals.filter((g) => g.status === filter.status);
      return goals.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    get(id) {
      return readGoalsFile(dotDir).goals.find((g) => g.id === id);
    },
    async create(input) {
      const nowIso = new Date().toISOString();
      const goal = buildGoal(input, nowIso);
      const saved = await mutateGoalsFile(dotDir, (file) => {
        file.goals.push(goal);
        return goal;
      });
      return saved ?? goal;
    },
    async update(input) {
      validateUpdateInput(input);
      const id = input.id.trim();
      return await mutateGoalsFile(dotDir, (file) => {
        const goal = file.goals.find((g) => g.id === id);
        if (goal === undefined) return undefined;
        const nowIso = new Date().toISOString();
        const changed = applyGoalUpdate(goal, input, nowIso);
        if (changed) goal.updatedAt = nowIso;
        return goal;
      });
    },
    async report(id) {
      const goal = readGoalsFile(dotDir).goals.find((g) => g.id === id);
      if (goal === undefined) return undefined;
      return buildGoalReport(goal);
    },
  };
}

const services = new Map<string, GoalService>();

/** 按规范化绝对路径缓存的单例（内部共用同一写队列与存储）。 */
export function getGoalService(dotDir: string): GoalService {
  const key = resolve(dotDir);
  const existing = services.get(key);
  if (existing !== undefined) return existing;
  const created = createGoalService(dotDir);
  services.set(key, created);
  return created;
}

/** 清空服务缓存（测试与跨会话恢复用）。 */
export function resetGoalServiceCache(): void {
  services.clear();
}

/**
 * 给 hands/goal-track.ts 用的服务提供者（hands 不能静态 import agenda，否则模块图新增环边）。
 * 本模块加载时挂到 globalThis 的共享 symbol 上；goal_track 手按同一个 Symbol.for 取。
 */
const GOAL_SERVICE_PROVIDER_KEY = Symbol.for("dot.goalServiceProvider");
(globalThis as Record<symbol, unknown>)[GOAL_SERVICE_PROVIDER_KEY] = getGoalService;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseHttpBody(body: unknown): Record<string, unknown> | null {
  if (body === null || body === undefined) return {};
  if (typeof body === "string") {
    const text = body.trim();
    if (text === "") return {};
    try {
      const parsed = JSON.parse(text) as unknown;
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return isRecord(body) ? body : null;
}

/**
 * sub 约定：去掉 /goals 前缀后的路径，带前导斜杠或空串均可：
 * "" / "/"（列表、新建）、"/update"（更新）、"/report"（汇报）。也容忍传 "/goals/update"。
 */
function normalizeGoalSub(raw: string): string {
  let sub = typeof raw === "string" ? raw.trim() : "";
  if (sub === "/goals") sub = "";
  if (sub.startsWith("/goals/")) sub = sub.slice("/goals".length);
  if (sub === "" || sub === "/") return "/";
  if (!sub.startsWith("/")) sub = `/${sub}`;
  while (sub.length > 1 && sub.endsWith("/")) sub = sub.slice(0, -1);
  return sub;
}

function pickString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === "string" ? value : undefined;
}

export async function handleGoalsHttp(input: {
  method: string;
  sub: string;
  query: URLSearchParams;
  body: unknown;
  dotDir: string;
}): Promise<{ status: number; body: unknown }> {
  const method = (input.method ?? "").toUpperCase();
  const sub = normalizeGoalSub(input.sub);
  const svc = getGoalService(input.dotDir);
  try {
    if (method === "GET" && sub === "/") return handleGoalsListHttp(input.query, svc);
    if (method === "POST" && sub === "/") return await handleGoalsCreateHttp(input.body, svc);
    if (method === "POST" && sub === "/update") return await handleGoalsUpdateHttp(input.body, svc);
    if (method === "GET" && sub === "/report") return await handleGoalsReportHttp(input.query, svc);
  } catch (err) {
    if (err instanceof GoalValidationError) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
    throw err;
  }
  return { status: 404, body: { ok: false, error: "not_found" } };
}

function applyGoalStatusPatch(goal: Goal, input: GoalUpdateInput): boolean {
  if (input.status === undefined || goal.status === input.status) return false;
  goal.status = input.status as GoalStatus;
  return true;
}

function applyGoalMilestonePatch(goal: Goal, input: GoalUpdateInput, nowIso: string): boolean {
  if (input.milestoneId === undefined) return false;
  const ms = goal.milestones.find((m) => m.id === input.milestoneId);
  if (ms === undefined) throw new GoalValidationError(`没找到里程碑 ${input.milestoneId}`);
  const done = input.milestoneDone === true;
  if (ms.done === done) return false;
  ms.done = done;
  ms.doneAt = done ? nowIso : null;
  return true;
}

function applyGoalProgressPatch(goal: Goal, input: GoalUpdateInput): boolean {
  if (goal.milestones.length > 0) {
    const computed = computeGoalProgress(goal.milestones);
    if (goal.progress === computed) return false;
    goal.progress = computed;
    return true;
  }
  if (input.progress === undefined) return false;
  const clamped = clampProgress(input.progress);
  if (goal.progress === clamped) return false;
  goal.progress = clamped;
  return true;
}

function applyGoalLinkTaskPatch(goal: Goal, input: GoalUpdateInput): boolean {
  const linkTaskId = typeof input.linkTaskId === "string" ? input.linkTaskId.trim() : "";
  if (linkTaskId === "" || goal.linkedTaskIds.includes(linkTaskId)) return false;
  if (goal.linkedTaskIds.length >= MAX_GOAL_LINKED_TASKS) {
    throw new GoalValidationError(`关联任务最多 ${MAX_GOAL_LINKED_TASKS} 个`);
  }
  goal.linkedTaskIds.push(linkTaskId);
  return true;
}

function appendGoalNoteUpdate(goal: Goal, input: GoalUpdateInput, nowIso: string): boolean {
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (note === "") return false;
  const entry: GoalUpdate = { at: nowIso, text: note, progress: goal.progress };
  goal.updates.push(entry);
  if (goal.updates.length > MAX_GOAL_UPDATES) goal.updates = goal.updates.slice(-MAX_GOAL_UPDATES);
  return true;
}

function handleGoalsListHttp(query: URLSearchParams, svc: GoalService): { status: number; body: unknown } {
  const status = query.get("status")?.trim() ?? "";
  const goals = svc.list(status === "" ? undefined : { status });
  return { status: 200, body: { ok: true, goals } };
}

async function handleGoalsCreateHttp(bodyUnknown: unknown, svc: GoalService): Promise<{ status: number; body: unknown }> {
  const body = parseHttpBody(bodyUnknown);
  if (body === null) return { status: 400, body: { ok: false, error: "body 要是 JSON 对象" } };
  const goal = await svc.create({
    title: typeof body["title"] === "string" ? body["title"] : "",
    description: pickString(body, "description"),
    targetDate: pickString(body, "targetDate"),
    milestones: normalizeMilestoneTitles(body["milestones"]),
  });
  return { status: 200, body: { ok: true, goal } };
}

async function handleGoalsUpdateHttp(bodyUnknown: unknown, svc: GoalService): Promise<{ status: number; body: unknown }> {
  const body = parseHttpBody(bodyUnknown);
  if (body === null) return { status: 400, body: { ok: false, error: "body 要是 JSON 对象" } };
  const id = pickString(body, "id") ?? "";
  const goal = await svc.update({
    id,
    note: pickString(body, "note"),
    progress: body["progress"] as number | undefined,
    status: body["status"] as string | undefined,
    milestoneId: pickString(body, "milestoneId"),
    milestoneDone: body["milestoneDone"] as boolean | undefined,
    linkTaskId: pickString(body, "linkTaskId"),
  });
  if (goal === undefined) return { status: 404, body: { ok: false, error: "not_found" } };
  return { status: 200, body: { ok: true, goal } };
}

async function handleGoalsReportHttp(query: URLSearchParams, svc: GoalService): Promise<{ status: number; body: unknown }> {
  const id = query.get("id")?.trim() ?? "";
  if (id === "") return { status: 400, body: { ok: false, error: "缺少 id" } };
  const rep = await svc.report(id);
  if (rep === undefined) return { status: 404, body: { ok: false, error: "not_found" } };
  return { status: 200, body: { ok: true, report: rep.report, contextBrief: rep.contextBrief } };
}

