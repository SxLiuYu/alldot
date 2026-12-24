#!/usr/bin/env node
/**
 * build/tools/jarvis-weekly.mjs —— 贾维斯周报：P0 可靠性与审批闭环的只读指标。
 *
 * 从账本（只读）汇总最近 N 天（默认 7）：
 * - 任务：新建/完成/失败（主任务与子任务分开）；失败按类别聚合（步数耗尽、缺工作区、denied、重点标记）
 * - 步数耗尽：主任务 vs 子任务；带「收口摘要」的条数
 * - 子任务：done/failed 与成功率
 * - 审批：新建按状态、决策耗时中位数、当前 pending 数与最久 pending 小时数
 * - 预算延展：worker_budget_extended 事件数
 * - 同工作区运行重叠对（按 task_state_changed 还原 running 区间，声明了 workspace 且非 readonly）
 *
 * 用法：node build/tools/jarvis-weekly.mjs [--days 7] [--db <路径>] [--json]
 * 只读打开账本；不给 --db 用 ~/.allbot/dot/ledger/dot.db。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_DB = join(homedir(), ".allbot", "dot", "ledger", "dot.db");
const DAY_MS = 24 * 3600_000;

function parseArgv(argv) {
  const out = { days: 7, db: DEFAULT_DB, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--days") out.days = Math.max(1, Number.parseInt(argv[++i] ?? "7", 10) || 7);
    else if (arg.startsWith("--days=")) out.days = Math.max(1, Number.parseInt(arg.slice(7), 10) || 7);
    else if (arg === "--db") out.db = argv[++i] ?? out.db;
    else if (arg.startsWith("--db=")) out.db = arg.slice(5);
    else if (arg === "--json") out.json = true;
    else {
      console.error(`未知参数：${arg}`);
      process.exit(2);
    }
  }
  return out;
}

function failureKind(reason) {
  const t = String(reason ?? "");
  if (/步还没收工|步数.*(?:用尽|上限)/.test(t)) return "step_limit";
  if (/workspace_missing|缺工作区|没声明工作区/.test(t)) return "workspace_missing";
  if (/denied|拒绝执行/.test(t)) return "denied";
  if (/进程重启/.test(t)) return "restart";
  if (/needs-input|human_required|转人工/.test(t)) return "needs_human";
  return "other";
}

function normalizeWorkspace(path) {
  return String(path).trim().replace(/\\/g, "/").replace(/\/+$/g, "").toLowerCase();
}

function workspaceOfTask(declaredJson) {
  let d = null;
  try {
    d = JSON.parse(declaredJson || "{}");
  } catch {
    return null;
  }
  if (d === null || typeof d !== "object" || Array.isArray(d)) return null;
  if (d.readonly === true) return null;
  for (const k of ["workspace", "root", "workdir", "dir"]) {
    if (typeof d[k] === "string" && d[k].trim() !== "") return normalizeWorkspace(d[k]);
  }
  if (Array.isArray(d.paths)) {
    const first = d.paths.find((p) => typeof p === "string" && p.trim() !== "");
    if (typeof first === "string") return normalizeWorkspace(first);
  }
  return null;
}

function median(nums) {
  const sorted = nums.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function countOverlapPairs(db, sinceIso) {
  const rows = db
    .prepare("SELECT task_id, payload_json, ts FROM events WHERE type = 'task_state_changed' AND ts >= ? ORDER BY ts")
    .all(sinceIso);
  const runs = new Map();
  const open = new Map();
  for (const row of rows) {
    if (typeof row.task_id !== "string" || row.task_id === "") continue;
    let pl = null;
    try {
      pl = JSON.parse(row.payload_json || "{}");
    } catch {
      continue;
    }
    const to = pl?.to ?? pl?.state ?? pl?.new_state;
    if (to === "running" && !open.has(row.task_id)) open.set(row.task_id, row.ts);
    else if (["done", "failed", "cancelled", "awaiting_approval", "paused", "queued"].includes(to) && open.has(row.task_id)) {
      runs.set(row.task_id, [...(runs.get(row.task_id) ?? []), [open.get(row.task_id), row.ts]]);
      open.delete(row.task_id);
    }
  }
  if (open.size > 0) {
    const endIso = new Date().toISOString();
    for (const [tid, start] of open) runs.set(tid, [...(runs.get(tid) ?? []), [start, endIso]]);
  }
  const wsByTask = new Map();
  for (const row of db.prepare("SELECT id, declared_json FROM tasks").all()) {
    const ws = workspaceOfTask(row.declared_json);
    if (ws !== null) wsByTask.set(row.id, ws);
  }
  const byWs = new Map();
  let pairs = 0;
  const intervals = [];
  for (const [tid, ivs] of runs) {
    const ws = wsByTask.get(tid);
    if (ws === undefined) continue;
    for (const [a, b] of ivs) intervals.push({ a, b, ws, tid });
  }
  intervals.sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : 0));
  for (const cur of intervals) {
    const prev = byWs.get(cur.ws) ?? [];
    for (const p of prev) if (p.tid !== cur.tid && cur.a < p.b && p.a < cur.b) pairs += 1;
    prev.push(cur);
    byWs.set(cur.ws, prev);
  }
  return pairs;
}

export function buildWeeklyReport(db, { now = new Date(), days = 7 } = {}) {
  const since = new Date(now.getTime() - days * DAY_MS).toISOString();
  const nowIso = now.toISOString();
  const tasks = db
    .prepare("SELECT id, parent_id, state, state_reason, declared_json, created_at, updated_at FROM tasks WHERE created_at >= ?")
    .all(since);
  const byState = { done: 0, failed: 0, cancelled: 0, paused: 0, queued: 0, running: 0, awaiting_approval: 0 };
  const failKinds = { root: {}, sub: {} };
  const stepLimit = { root: 0, sub: 0, withWrapup: 0 };
  const subtasks = { done: 0, failed: 0, other: 0 };
  for (const t of tasks) {
    const state = String(t.state ?? "");
    if (state in byState) byState[state] += 1;
    const isSub = t.parent_id !== null && t.parent_id !== undefined && t.parent_id !== "";
    if (isSub) {
      if (state === "done") subtasks.done += 1;
      else if (state === "failed") subtasks.failed += 1;
      else if (state === "cancelled") subtasks.other += 1;
    }
    if (state === "failed") {
      const kind = failureKind(t.state_reason);
      const bucket = isSub ? "sub" : "root";
      failKinds[bucket][kind] = (failKinds[bucket][kind] ?? 0) + 1;
      if (kind === "step_limit") {
        stepLimit[isSub ? "sub" : "root"] += 1;
        if (/收口摘要/.test(String(t.state_reason ?? ""))) stepLimit.withWrapup += 1;
      }
    }
  }
  const subTotal = subtasks.done + subtasks.failed;
  const subtaskSuccessRate = subTotal === 0 ? null : Math.round((subtasks.done / subTotal) * 1000) / 10;

  const approvals = db.prepare("SELECT status, created_at, decided_at, pending_until FROM approvals WHERE created_at >= ?").all(since);
  const approvalByStatus = {};
  const decisionMs = [];
  for (const a of approvals) {
    approvalByStatus[a.status] = (approvalByStatus[a.status] ?? 0) + 1;
    if (a.decided_at) {
      const ms = Date.parse(a.decided_at) - Date.parse(a.created_at);
      if (Number.isFinite(ms) && ms >= 0) decisionMs.push(ms);
    }
  }
  const pendings = db.prepare("SELECT created_at, pending_until FROM approvals WHERE status = 'pending'").all();
  const pendingAgesH = pendings
    .map((p) => (now.getTime() - Date.parse(p.created_at)) / 3600_000)
    .filter((n) => Number.isFinite(n) && n >= 0);
  const extensions = db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'worker_budget_extended' AND ts >= ?").get(since)?.n ?? 0;
  const overlaps = countOverlapPairs(db, since);

  return {
    generated_at: nowIso,
    window_days: days,
    since,
    tasks: { total: tasks.length, by_state: byState },
    failures: { root: failKinds.root, sub: failKinds.sub },
    step_limit: stepLimit,
    subtasks: { ...subtasks, success_rate_pct: subtaskSuccessRate },
    approvals: {
      created: approvals.length,
      by_status: approvalByStatus,
      median_decision_minutes: median(decisionMs) === null ? null : Math.round((median(decisionMs) / 60000) * 10) / 10,
      pending_now: pendings.length,
      oldest_pending_hours: pendingAgesH.length === 0 ? null : Math.round(Math.max(...pendingAgesH) * 10) / 10,
    },
    budget_extended: extensions,
    workspace_overlap_pairs: overlaps,
  };
}

function pct(v) {
  return v === null || v === undefined ? "—" : `${v}%`;
}

export function formatWeeklyMarkdown(r) {
  const lines = [];
  lines.push(`# Charlie 周报（最近 ${r.window_days} 天，${r.generated_at.slice(0, 10)}）`);
  lines.push("");
  lines.push(`任务：新建 ${r.tasks.total}｜done ${r.tasks.by_state.done ?? 0}｜failed ${r.tasks.by_state.failed ?? 0}｜cancelled ${r.tasks.by_state.cancelled ?? 0}｜paused ${r.tasks.by_state.paused ?? 0}｜running ${r.tasks.by_state.running ?? 0}｜queued ${r.tasks.by_state.queued ?? 0}｜awaiting_approval ${r.tasks.by_state.awaiting_approval ?? 0}`);
  lines.push(`子任务：done ${r.subtasks.done}｜failed ${r.subtasks.failed}｜成功率 ${pct(r.subtasks.success_rate_pct)}`);
  lines.push(`步数耗尽：主任务 ${r.step_limit.root}｜子任务 ${r.step_limit.sub}｜带收口摘要 ${r.step_limit.withWrapup}｜预算延展 ${r.budget_extended} 次`);
  lines.push(`审批：新建 ${r.approvals.created}（pending_now ${r.approvals.pending_now}，最久待批 ${r.approvals.oldest_pending_hours ?? "—"} 小时；决策耗时中位 ${r.approvals.median_decision_minutes ?? "—"} 分钟）`);
  lines.push(`同工作区运行重叠对：${r.workspace_overlap_pairs}（锁生效前的并发参考）`);
  lines.push("");
  lines.push("失败分类（主任务 / 子任务）：");
  const kinds = new Set([...Object.keys(r.failures.root), ...Object.keys(r.failures.sub)]);
  for (const k of [...kinds].sort()) lines.push(`- ${k}: ${r.failures.root[k] ?? 0} / ${r.failures.sub[k] ?? 0}`);
  return lines.join("\n");
}

export function main(argv = process.argv.slice(2), io = console) {
  const opts = parseArgv(argv);
  if (!existsSync(opts.db)) {
    io.error(`账本不存在：${opts.db}`);
    return 1;
  }
  const db = new DatabaseSync(opts.db, { readOnly: true });
  try {
    const report = buildWeeklyReport(db, { days: opts.days });
    if (opts.json) io.log(JSON.stringify(report, null, 2));
    else io.log(formatWeeklyMarkdown(report));
    return 0;
  } finally {
    try {
      db.close();
    } catch {
      // 关不上不影响输出
    }
  }
}

if (process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, "/")}`).href) {
  process.exit(main());
}
