/**
 * src/maintenance/recheck-contract.ts —— 给「活干完了但结算判错」的任务重验契约并合法转 done。
 *
 * 两类历史错配（2026-11-30）：
 *  1. paused：content_forbid 把业务术语「占位」误伤，文件其实早就补全；
 *  2. failed：到 40 步还没收工判失败，但交付物已写出、契约其实满足。
 * 只处理明确属于这两类的任务；重验必须交付物齐全且硬约束全过，才用
 * setTaskState 合法转 done（写 task_state_changed 事件、保留哈希链）。不直接 UPDATE state。
 */

import type { LedgerDb } from "../ledger/db.ts";
import { getTask, setTaskState } from "../ledger/records.ts";
import { checkContract } from "../plan/contract.ts";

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
export function recheckOne(db: LedgerDb, taskId: string, dry = false): RecheckResult {
  const task = getTask(db, taskId);
  if (task === null) return { taskId, action: "skipped", detail: "任务不存在" };
  if (!["paused", "failed"].includes(task.state) || !isRecheckable(task.state_reason)) {
    return { taskId, action: "skipped", detail: `state=${task.state}，理由=${(task.state_reason ?? "").slice(0, 40)}，非可重验类型` };
  }
  const report = checkContract(db, taskId);
  if (report === null) return { taskId, action: "skipped", detail: "契约解析不出来" };
  const brokenHard = report.constraints.filter(
    (c) => c.severity === "hard" && !c.satisfied && !c.configError,
  );
  if (report.outstanding.length > 0 || brokenHard.length > 0) {
    return {
      taskId,
      action: "kept",
      detail: `还有 ${report.outstanding.length} 个交付物、${brokenHard.length} 条硬约束没过`,
    };
  }
  const origin =
    task.state === "paused"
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

/** 列出所有可重验的任务 id（paused 契约误伤 / failed 步数耗尽）。 */
export function listRecheckable(db: LedgerDb): string[] {
  const rows = db.prepare("select id, state, state_reason from tasks where state in ('paused','failed')").all() as Array<{
    id: string;
    state: string;
    state_reason: string | null;
  }>;
  return rows.filter((r) => isRecheckable(r.state_reason)).map((r) => r.id);
}
