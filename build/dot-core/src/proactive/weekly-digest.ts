/**
 * src/proactive/weekly-digest.ts —— 每周自动复盘（J5：每周一 09:00 推一份周报）。
 *
 * 只读账本汇总最近 7 天：任务状态、失败分类（主/子分开）、子任务成功率、
 * 审批积压与决策耗时、花费 token 最多的任务，按规则给一条改进建议。
 * 与 pending-digest 同一套路：不调模型不派发；命中时建一条已完成主动任务
 * （桌面端据此弹托盘提醒），再通过注入的 sendNotice 发通知；同一周只推一次。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  appendEvent,
  createTask,
  setTaskState,
  type LedgerDb,
} from "../ledger/index.ts";

/** 默认复盘窗口（天）。 */
export const WEEKLY_DIGEST_DAYS = 7;

/** 默认推送时刻：每周一 09:00（本地时间）。 */
export const WEEKLY_DIGEST_WEEKDAY = 1;
export const WEEKLY_DIGEST_HOUR = 9;

const DAY_MS = 24 * 3_600_000;
const TOP_SPENT_LIMIT = 3;

export interface WeeklyDigest {
  generatedAt: string;
  windowDays: number;
  tasks: {
    total: number;
    byState: Record<string, number>;
    totalSpentTokens: number;
    topSpent: Array<{ shortId: string; intent: string; tokens: number }>;
  };
  failures: { root: Record<string, number>; sub: Record<string, number> };
  subtasks: { done: number; failed: number; successRatePct: number | null };
  approvals: {
    created: number;
    byStatus: Record<string, number>;
    pendingNow: number;
    oldestPendingHours: number | null;
    medianDecisionMinutes: number | null;
  };
  suggestions: string[];
}

function compact(text: unknown, max: number): string {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function shortId(id: string): string {
  return id.startsWith("task_") ? id.slice(5, 13) : id.slice(0, 8);
}

function failureKind(reason: unknown): string {
  const t = String(reason ?? "");
  if (/步还没收工|步数.*(?:用尽|上限)/.test(t)) return "step_limit";
  if (/workspace_missing|缺工作区|没声明工作区/.test(t)) return "workspace_missing";
  if (/denied|拒绝执行/.test(t)) return "denied";
  if (/进程重启/.test(t)) return "restart";
  if (/needs-input|human_required|转人工/.test(t)) return "needs_human";
  return "other";
}

function median(nums: readonly number[]): number | null {
  const sorted = nums.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function tallyFailure(bucket: Record<string, number>, kind: string): void {
  bucket[kind] = (bucket[kind] ?? 0) + 1;
}

interface TaskRow {
  id: string;
  parent_id: string | null;
  state: string;
  state_reason: string | null;
  intent: string;
  spent_tokens: number | null;
}

function isSubtask(t: TaskRow): boolean {
  return t.parent_id !== null && t.parent_id !== "";
}

function countStates(rows: readonly TaskRow[]): { byState: Record<string, number>; totalSpentTokens: number } {
  const byState: Record<string, number> = {};
  let totalSpentTokens = 0;
  for (const t of rows) {
    byState[t.state] = (byState[t.state] ?? 0) + 1;
    totalSpentTokens += Number(t.spent_tokens ?? 0);
  }
  return { byState, totalSpentTokens };
}

function countFailuresAndSubtasks(rows: readonly TaskRow[]): Pick<WeeklyDigest, "failures" | "subtasks"> {
  const root: Record<string, number> = {};
  const sub: Record<string, number> = {};
  const doneOrFailed = { done: 0, failed: 0 };
  for (const t of rows) {
    const isSub = isSubtask(t);
    if (isSub && t.state === "done") doneOrFailed.done += 1;
    else if (isSub && t.state === "failed") doneOrFailed.failed += 1;
    if (t.state === "failed") tallyFailure(isSub ? sub : root, failureKind(t.state_reason));
  }
  const subTotal = doneOrFailed.done + doneOrFailed.failed;
  const successRatePct = subTotal === 0 ? null : Math.round((doneOrFailed.done / subTotal) * 1000) / 10;
  return {
    failures: { root, sub },
    subtasks: { ...doneOrFailed, successRatePct },
  };
}

function summarizeTasks(rows: readonly TaskRow[]): Pick<WeeklyDigest, "tasks" | "failures" | "subtasks"> {
  const { byState, totalSpentTokens } = countStates(rows);
  const { failures, subtasks } = countFailuresAndSubtasks(rows);
  return {
    tasks: { total: rows.length, byState, totalSpentTokens, topSpent: [] },
    failures,
    subtasks,
  };
}

function topSpentTasks(rows: readonly TaskRow[]): WeeklyDigest["tasks"]["topSpent"] {
  return rows
    .filter((t) => (t.parent_id === null || t.parent_id === "") && Number(t.spent_tokens ?? 0) > 0)
    .sort((a, b) => Number(b.spent_tokens ?? 0) - Number(a.spent_tokens ?? 0))
    .slice(0, TOP_SPENT_LIMIT)
    .map((t) => ({
      shortId: shortId(t.id),
      intent: compact(t.intent, 60),
      tokens: Number(t.spent_tokens ?? 0),
    }));
}

function summarizeApprovals(db: LedgerDb, sinceIso: string, now: Date): WeeklyDigest["approvals"] {
  const created = db
    .prepare("SELECT status, created_at, decided_at FROM approvals WHERE created_at >= ?")
    .all(sinceIso) as Array<Record<string, unknown>>;
  const pendings = db
    .prepare("SELECT created_at FROM approvals WHERE status = 'pending'")
    .all() as Array<Record<string, unknown>>;
  const byStatus: Record<string, number> = {};
  const decisionMs: number[] = [];
  for (const a of created) {
    const status = String(a["status"] ?? "");
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    const decidedAt = a["decided_at"];
    if (typeof decidedAt !== "string" || decidedAt === "") continue;
    const ms = Date.parse(decidedAt) - Date.parse(String(a["created_at"] ?? ""));
    if (Number.isFinite(ms) && ms >= 0) decisionMs.push(ms);
  }
  const ages = pendings
    .map((p) => (now.getTime() - Date.parse(String(p["created_at"] ?? ""))) / 3_600_000)
    .filter((n) => Number.isFinite(n) && n >= 0);
  const med = median(decisionMs);
  return {
    created: created.length,
    byStatus,
    pendingNow: pendings.length,
    oldestPendingHours: ages.length === 0 ? null : Math.round(Math.max(...ages) * 10) / 10,
    medianDecisionMinutes: med === null ? null : Math.round((med / 60_000) * 10) / 10,
  };
}

function topFailureKind(rec: Record<string, number>): string | null {
  let best: string | null = null;
  let bestN = 0;
  for (const [k, v] of Object.entries(rec)) {
    if (v > bestN) {
      best = k;
      bestN = v;
    }
  }
  return best;
}

const FAILURE_HINTS: Record<string, string> = {
  step_limit: "步数耗尽偏多：把任务拆小或给更明确的收口要求",
  workspace_missing: "有任务缺工作区：派单时写清工作区",
  denied: "有动作被权限拒绝：检查闸门或补白名单",
  restart: "有任务因进程重启失败：属偶发，可重跑",
  needs_human: "有任务转人工：看审批积压",
};

function weeklySuggestions(d: Omit<WeeklyDigest, "suggestions">): string[] {
  const out: string[] = [];
  const worst = topFailureKind(d.failures.root) ?? topFailureKind(d.failures.sub);
  if (worst !== null) out.push(FAILURE_HINTS[worst] ?? `失败最多的是 ${worst}：抽查最近几条失败原因`);
  if (d.approvals.oldestPendingHours !== null && d.approvals.oldestPendingHours >= 12) {
    out.push(`有审批卡等了 ${d.approvals.oldestPendingHours} 小时，尽快点掉或让它过期`);
  }
  if (d.subtasks.successRatePct !== null && d.subtasks.successRatePct < 80 && d.subtasks.done + d.subtasks.failed >= 5) {
    out.push(`子任务成功率 ${d.subtasks.successRatePct}%，偏低：考虑把子任务再拆小`);
  }
  if (out.length === 0) out.push("本周运行平稳，继续保持");
  return out;
}

export interface BuildWeeklyDigestOptions {
  now?: Date;
  days?: number;
}

/** 只读账本汇总最近 days 天的周报。 */
export function buildWeeklyDigest(db: LedgerDb, opts: BuildWeeklyDigestOptions = {}): WeeklyDigest {
  const now = opts.now ?? new Date();
  const days = opts.days ?? WEEKLY_DIGEST_DAYS;
  const sinceIso = new Date(now.getTime() - days * DAY_MS).toISOString();
  const rows = db
    .prepare(
      "SELECT id, parent_id, state, state_reason, intent, spent_tokens FROM tasks WHERE created_at >= ?",
    )
    .all(sinceIso) as unknown as TaskRow[];
  const summary = summarizeTasks(rows);
  const tasks = { ...summary.tasks, topSpent: topSpentTasks(rows) };
  const approvals = summarizeApprovals(db, sinceIso, now);
  const base = {
    generatedAt: now.toISOString(),
    windowDays: days,
    tasks,
    failures: summary.failures,
    subtasks: summary.subtasks,
    approvals,
  };
  return { ...base, suggestions: weeklySuggestions(base) };
}

function localDateKey(d: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 本周一 09:00（本地时间）是否已到；到了返回该周一日期键，没到返回 null。 */
export function weeklyDigestSlot(
  now: Date,
  weekday: number = WEEKLY_DIGEST_WEEKDAY,
  hour: number = WEEKLY_DIGEST_HOUR,
): string | null {
  const day = now.getDay(); // 0=周日
  const back = (day - weekday + 7) % 7;
  const due = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, hour, 0, 0, 0);
  if (now.getTime() < due.getTime()) return null;
  return localDateKey(due);
}

function pctText(v: number | null): string {
  return v === null ? "—" : `${v}%`;
}

function failureLines(d: WeeklyDigest): string[] {
  const kinds = new Set([...Object.keys(d.failures.root), ...Object.keys(d.failures.sub)]);
  if (kinds.size === 0) return [];
  const lines = ["失败分类（主任务 / 子任务）："];
  for (const k of [...kinds].sort()) {
    lines.push(`- ${k}: ${d.failures.root[k] ?? 0} / ${d.failures.sub[k] ?? 0}`);
  }
  return lines;
}

function spentLines(d: WeeklyDigest): string[] {
  if (d.tasks.topSpent.length === 0) return [];
  const lines = ["花费最多："];
  for (const t of d.tasks.topSpent) lines.push(`- #${t.shortId} ${t.intent}（${t.tokens} token）`);
  return lines;
}

/** 渲染周报文本；全周无任务也无审批时返回空串（不打扰）。 */
export function formatWeeklyDigest(d: WeeklyDigest): string {
  const quiet = d.tasks.total === 0 && d.approvals.created === 0 && d.approvals.pendingNow === 0;
  if (quiet) return "";
  const pad = (n: number): string => String(n).padStart(2, "0");
  const gen = new Date(d.generatedAt);
  const stamp = `${gen.getFullYear()}-${pad(gen.getMonth() + 1)}-${pad(gen.getDate())}`;
  const lines = [
    `Charlie 周报（最近 ${d.windowDays} 天，${stamp}）`,
    `任务：新建 ${d.tasks.total}｜done ${d.tasks.byState["done"] ?? 0}｜failed ${d.tasks.byState["failed"] ?? 0}｜cancelled ${d.tasks.byState["cancelled"] ?? 0}｜paused ${d.tasks.byState["paused"] ?? 0}`,
    `子任务：done ${d.subtasks.done}｜failed ${d.subtasks.failed}｜成功率 ${pctText(d.subtasks.successRatePct)}`,
    `审批：新建 ${d.approvals.created}｜等待中 ${d.approvals.pendingNow}｜最久待批 ${d.approvals.oldestPendingHours ?? "—"} 小时｜决策耗时中位 ${d.approvals.medianDecisionMinutes ?? "—"} 分钟`,
    `花费：${d.tasks.totalSpentTokens} token`,
  ];
  const sections = [failureLines(d), spentLines(d), ["建议：", ...d.suggestions.map((s) => `- ${s}`)]];
  for (const sec of sections) {
    if (sec.length === 0) continue;
    lines.push("", ...sec);
  }
  return lines.join("\n");
}

interface WeeklyState {
  lastSlot: string | null;
}

function readWeeklyState(path: string): WeeklyState {
  if (!existsSync(path)) return { lastSlot: null };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return { lastSlot: typeof raw["lastSlot"] === "string" ? raw["lastSlot"] : null };
  } catch {
    return { lastSlot: null };
  }
}

function writeWeeklyState(path: string, state: WeeklyState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2), "utf8");
}

function weeklySummary(d: WeeklyDigest): string {
  return `任务 ${d.tasks.total}（失败 ${d.tasks.byState["failed"] ?? 0}）、审批等待中 ${d.approvals.pendingNow}`;
}

export interface RunWeeklyDigestInput {
  db: LedgerDb;
  statePath: string;
  now?: Date;
  days?: number;
  sendNotice?: (text: string) => void;
  log?: (line: string) => void;
}

export type WeeklyDigestRunResult =
  | { status: "skip"; slot: string | null; reason: "not_due" | "already_sent" }
  | { status: "empty"; slot: string }
  | { status: "sent"; slot: string; taskId: string; text: string };

/** 到点就跑一次：生成周报 → 建已完成主动任务 → 发通知 → 记本周已推。 */
export function runWeeklyDigest(input: RunWeeklyDigestInput): WeeklyDigestRunResult {
  const now = input.now ?? new Date();
  const slot = weeklyDigestSlot(now);
  if (slot === null) return { status: "skip", slot: null, reason: "not_due" };
  const state = readWeeklyState(input.statePath);
  if (state.lastSlot === slot) return { status: "skip", slot, reason: "already_sent" };
  const digest = buildWeeklyDigest(input.db, {
    now,
    ...(input.days === undefined ? {} : { days: input.days }),
  });
  const text = formatWeeklyDigest(digest);
  if (text === "") {
    writeWeeklyState(input.statePath, { lastSlot: slot });
    return { status: "empty", slot };
  }
  const row = createTask(input.db, {
    intent: `每周复盘：${weeklySummary(digest)}`,
    declared: { weekly_digest: true },
    source: "proactive",
    source_ref: { via: "weekly_digest", slot },
  });
  appendEvent(input.db, { task_id: row.id, type: "worker_conclusion", payload: { text } });
  setTaskState(input.db, row.id, "done", { reason: "weekly_digest" });
  input.sendNotice?.(text);
  writeWeeklyState(input.statePath, { lastSlot: slot });
  input.log?.(`每周复盘已推送（${slot}）`);
  return { status: "sent", slot, taskId: row.id, text };
}
