/**
 * src/maintenance/recheck-contract.ts —— 给「活干完了但结算判错」的任务重验契约并合法转 done。
 *
 * 三类历史错配（2026-11-30）：
 *  1. paused：content_forbid 把业务术语「占位」误伤，文件其实早就补全；
 *  2. failed（步数耗尽）：到 40 步还没收工判失败，但交付物已写出、契约其实满足；
 *  3. failed（模型中断）：模型调用失败后任务被判失败，交付物后来补完了。
 * 只处理明确属于这三类的任务；重验必须交付物齐全且硬约束全过，才用
 * setTaskState 合法转 done（写 task_state_changed 事件、保留哈希链）。不直接 UPDATE state。
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import type { LedgerDb } from "../ledger/db.ts";
import type { TaskRow } from "../ledger/index.ts";
import { getTask, setTaskState } from "../ledger/records.ts";
import type { ContractCheckReport, TaskContract } from "../plan/contract.ts";

/** 依赖注入：maintenance 只能依赖 ledger，hands/plan 的契约函数由调用方传进来。 */
export interface RecheckContractDeps {
  parseContract(task: TaskRow): TaskContract | null;
  checkContract(db: LedgerDb, taskId: string): ContractCheckReport | null;
  declaredWorkspaceOf(task: TaskRow): string | null;
}

const VAGUE_FORBID_WORDS = ["占位", "待补", "待填", "TODO", "FIXME"];
const SAFE_FORBID_PATTERN = "TODO|FIXME|待补内容|内容待写|此处省略|略";

/** 与 run-dispatcher 的 normalizeForbid 同口径：纯裸词拼接才收敛。 */
export function safeForbidOf(raw: string): string | null {
  const parts = raw.split("|").map((s) => s.trim());
  const allVague = parts.length > 1 && parts.every((p) => VAGUE_FORBID_WORDS.includes(p));
  if (allVague || VAGUE_FORBID_WORDS.includes(raw)) return SAFE_FORBID_PATTERN;
  return null;
}

/**
 * 复核「未完成项是否只是旧禁词误伤」。
 * 只有当每个未完成项都满足：file 类型、证据是「命中禁止模式」、旧模式是纯裸词拼接、
 * 用收敛后的正则重读文件内容不再命中、且文件存在/字节达标/时间戳合格，才返回 true。
 */
export function onlyStaleForbidMisses(db: LedgerDb, taskId: string, deps: RecheckContractDeps): boolean {
  const { parseContract, checkContract, declaredWorkspaceOf } = deps;
  const task = getTask(db, taskId);
  if (task === null) return false;
  const contract = parseContract(task);
  if (contract === null) return false;
  const report = checkContract(db, taskId);
  if (report === null || report.outstanding.length === 0) return false;
  const ws = declaredWorkspaceOf(task);
  if (ws === null) return false;

  for (const id of report.outstanding) {
    const d = contract.deliverables.find((x) => x.id === id);
    const res = report.deliverables.find((x) => x.deliverableId === id);
    if (d === undefined || res === undefined || d.type !== "file" || d.path === undefined) return false;
    if (!res.evidence.includes("命中禁止模式")) return false;
    const oldForbid = d.content_forbid ?? "";
    const safe = safeForbidOf(oldForbid);
    if (safe === null) return false;
    const abs = isAbsolute(d.path) ? resolve(d.path) : resolve(ws, d.path);
    try {
      const content = readFileSync(abs, "utf8");
      if (d.min_bytes !== undefined && Buffer.byteLength(content, "utf8") < d.min_bytes) return false;
      const created = Date.parse(task.created_at);
      if (Number.isFinite(created) && statSync(abs).mtimeMs + 1000 < created) return false;
      if (new RegExp(safe).test(content)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export interface RecheckResult {
  taskId: string;
  action: "done" | "kept" | "skipped" | "race";
  detail: string;
}

/** 判断一个任务的失败理由是否属于「结算错配」可重验类型。 */
export function isRecheckable(reason: string | null): boolean {
  const r = reason ?? "";
  // paused：契约误伤（禁词把业务术语当占位骨架）
  if (r.includes("契约没完成")) return true;
  // failed：步数耗尽 / 模型调用中断，活可能已补完；这类才允许重验
  if (/步还没收工/.test(r) || r.includes("模型调用失败")) return true;
  return false;
}

/** 重验单个任务。dry=true 只报告不写库。 */
export function recheckOne(
  db: LedgerDb,
  taskId: string,
  deps: RecheckContractDeps,
  dry = false,
): RecheckResult {
  const task = getTask(db, taskId);
  if (task === null) return { taskId, action: "skipped", detail: "任务不存在" };
  if (!["paused", "failed"].includes(task.state) || !isRecheckable(task.state_reason)) {
    return { taskId, action: "skipped", detail: `state=${task.state}，理由=${(task.state_reason ?? "").slice(0, 40)}，非可重验类型` };
  }
  const { checkContract } = deps;
  const report = checkContract(db, taskId);
  if (report === null) return { taskId, action: "skipped", detail: "契约解析不出来" };
  const brokenHard = report.constraints.filter(
    (c) => c.severity === "hard" && !c.satisfied && !c.configError,
  );
  const staleForbid = report.outstanding.length > 0 && onlyStaleForbidMisses(db, taskId, deps);
  if ((report.outstanding.length > 0 && !staleForbid) || brokenHard.length > 0) {
    return {
      taskId,
      action: "kept",
      detail: `还有 ${report.outstanding.length} 个交付物、${brokenHard.length} 条硬约束没过`,
    };
  }
  const origin =
    task.state === "paused" && staleForbid
      ? "原 paused 因契约禁词过时误伤（已按收敛规则复核）"
      : task.state === "paused"
        ? "原 paused 因禁词误伤"
        : "原 failed 因会话中断但交付已达标";
  const reason = `契约重验通过：${report.deliverables.length} 个交付物齐全、硬约束全满足（${origin}）`;
  if (dry) return { taskId, action: "done", detail: `[dry] 将转 done：${reason}` };
  const after = setTaskState(db, taskId, "done", {
    reason,
    blocked_on: null,
    expect: [task.state as "paused" | "failed"],
  });
  return after === null
    ? { taskId, action: "race", detail: "状态竞态，未改" }
    : { taskId, action: "done", detail: reason };
}

export interface RecheckCliArgs {
  dry: boolean;
  help: boolean;
  ids: string[];
  error: string | null;
}

/**
 * 解析重验工具的命令行参数（纯函数，便于单测）。
 *
 * 2026-12-01 真机：敲 `--help` 想看用法，旧逻辑把 `--` 开头的参数全过滤掉后
 * 执行了全量翻案——帮助请求触发了批量写库。这里显式识别 --help/--dry，
 * 未知 --flag 直接报错退出，绝不静默当成「无参数」跑全量。
 */
export function parseRecheckArgs(argv: readonly string[]): RecheckCliArgs {
  const dry = argv.includes("--dry");
  const help = argv.includes("--help") || argv.includes("-h");
  const ids: string[] = [];
  for (const a of argv) {
    if (a === "--dry" || a === "--help" || a === "-h") continue;
    if (a.startsWith("--")) return { dry, help, ids, error: `未知参数：${a}` };
    ids.push(a);
  }
  // 帮助请求优先：即使同时给了任务 id 也不解析，杜绝误执行。
  return { dry, help, ids: help ? [] : ids, error: null };
}

/** 列出所有可重验的任务 id（paused 契约误伤 / failed 步数耗尽）。 */
export function listRecheckable(db: LedgerDb): string[] {
  const rows = db.prepare("select id, state, state_reason from tasks where state in ('paused','failed')").all() as Array<{
    id: string;
    state: string;
    state_reason: string | null;
  }>;
  return rows.filter((r) => isRecheckable(r.state_reason)).map((r) => r.id);
}
