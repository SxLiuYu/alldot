/**
 * src/maintenance/recheck-contract.ts —— 给「契约没完成」而 paused 的任务重验契约。
 *
 * 背景（2026-11-30）：t0 两个源码解读任务因 content_forbid 把业务术语「占位」
 * 误伤而 paused；文件早已补全、禁词也清了，只是账本状态没回头。
 * 只处理 state=paused 且 state_reason 含「契约没完成」的任务；重验必须交付物
 * 齐全且硬约束全过，才用 setTaskState 合法转 done（写 task_state_changed 事件、
 * 保留哈希链）。不直接 UPDATE state。
 */

import type { LedgerDb } from "../ledger/db.ts";
import { getTask, setTaskState } from "../ledger/records.ts";
import { checkContract } from "../plan/contract.ts";

export interface RecheckResult {
  taskId: string;
  action: "done" | "kept" | "skipped" | "race";
  detail: string;
}

/** 判断一个 paused 任务是否属于「契约没完成」这一类。 */
export function isContractPaused(reason: string | null): boolean {
  return (reason ?? "").includes("契约没完成");
}

/** 重验单个任务。dry=true 只报告不写库。 */
export function recheckOne(db: LedgerDb, taskId: string, dry = false): RecheckResult {
  const task = getTask(db, taskId);
  if (task === null) return { taskId, action: "skipped", detail: "任务不存在" };
  if (task.state !== "paused" || !isContractPaused(task.state_reason)) {
    return { taskId, action: "skipped", detail: `state=${task.state}，非契约暂停` };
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
  const reason =
    `契约重验通过：${report.deliverables.length} 个交付物齐全、硬约束全满足（原 paused 因禁词误伤）`;
  if (dry) return { taskId, action: "done", detail: `[dry] 将转 done：${reason}` };
  const after = setTaskState(db, taskId, "done", {
    reason,
    blocked_on: null,
    expect: ["paused"],
  });
  return after === null
    ? { taskId, action: "race", detail: "状态竞态，未改" }
    : { taskId, action: "done", detail: reason };
}

/** 列出所有「契约没完成」而 paused 的任务 id。 */
export function listContractPaused(db: LedgerDb): string[] {
  const rows = db.prepare("select id, state_reason from tasks where state='paused'").all() as Array<{
    id: string;
    state_reason: string | null;
  }>;
  return rows.filter((r) => isContractPaused(r.state_reason)).map((r) => r.id);
}
