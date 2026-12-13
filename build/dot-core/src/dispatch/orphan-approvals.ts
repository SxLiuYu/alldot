/**
 * src/dispatch/orphan-approvals.ts —— 「批过没执行的卡」只读检测（D4，非 AC 增强项）。
 *
 * 现状：已批的卡只在工人重调同一动作时被消费（hands/hand.ts 查到 approved 就放行）；
 * 任务转 failed 后 resume 的状态守卫把它挡在外面，孤儿扫描又只管 executing。
 * 结果是用户点了「同意」，任务已经结束，卡还在账本里 approved——用户完全不知道。
 *
 * 这里只做**只读检测**，不做自动重放（S3：外部世界可能已变，重复副作用不可接受；
 * 确定性重放执行器不存在；默认卡参数也不完备）。消费点在 8799 桥的推送循环
 * （`pickPushEvents` 的 `orphanSweepEnabled`），本模块自己不开账本、不写任何东西。
 *
 * 判据：
 * - `status='approved'` 且 `executed_at IS NULL`；
 * - `kind` 只认 `tool_call` 与 `handoff`——排除 `question`（自我优化提案卡）与
 *   `intent`（D10 自己的建议卡，归 sweepApprovedIntents）；
 * - 任务存在且状态为 failed / cancelled / done；或 `task_id` 为空且 `created_at`
 *   超过 minAgeHours（默认 24）。
 */

import { getTask, type LedgerDb, type TaskRow } from "../ledger/index.ts";

/** 一张「批过没执行」的卡。 */
export interface UnexecutedApproval {
  id: string;
  task_id: string | null;
  kind: string;
  title: string;
  created_at: string;
  /** task_ended = 任务已结束；stale = 没有任务且挂太久。 */
  reason: "task_ended" | "stale";
  /** 任务结束时的状态（reason=task_ended 时才有）。 */
  task_state?: TaskRow["state"];
}

export interface FindUnexecutedOptions {
  now: Date;
  /** task_id 为空时的判定门槛（小时），默认 24。 */
  minAgeHours?: number;
  /** 只扫最近 N 天创建的卡（默认 7）。更早的是历史存量——升级前账本里躺着
   *  几十张老卡，全量推会刷屏；窗口外的一律不提醒（等效于存量一次性清掉）。 */
  maxAgeDays?: number;
}

/** 只读：找出此刻「批过没执行」的卡。接收已打开的 db（调用方自己只读打开账本）。 */
export function findUnexecutedApproved(
  db: LedgerDb,
  opts: FindUnexecutedOptions,
): UnexecutedApproval[] {
  const minAgeMs = Math.max(0, opts.minAgeHours ?? 24) * 3_600_000;
  const nowMs = opts.now.getTime();
  const minCreatedAtMs = nowMs - Math.max(0, opts.maxAgeDays ?? 7) * 86_400_000;
  let rows: Array<{ id?: string; task_id?: string | null; kind?: string; title?: string; created_at?: string }> = [];
  try {
    rows = db
      .prepare(
        `SELECT id, task_id, kind, title, created_at FROM approvals
           WHERE status = 'approved' AND executed_at IS NULL
           ORDER BY created_at ASC`,
      )
      .all() as typeof rows;
  } catch {
    return [];
  }
  const out: UnexecutedApproval[] = [];
  for (const row of rows) {
    const id = String(row.id ?? "");
    if (id === "") continue;
    const kind = String(row.kind ?? "");
    // 只认会真的动手的两类：question 是提案卡，intent 是建议卡（另有收口）。
    if (kind !== "tool_call" && kind !== "handoff") continue;
    const taskId = row.task_id === undefined || row.task_id === null ? null : String(row.task_id);
    const title = String(row.title ?? "");
    const createdAt = String(row.created_at ?? "");
    // 7 天窗口：老卡是升级前的历史存量，一律不再提醒（见 FindUnexecutedOptions.maxAgeDays）。
    const createdAtMs = Date.parse(createdAt);
    if (!Number.isFinite(createdAtMs) || createdAtMs < minCreatedAtMs) continue;
    if (taskId === null) {
      if (nowMs - createdAtMs <= minAgeMs) continue;
      out.push({ id, task_id: null, kind, title, created_at: createdAt, reason: "stale" });
      continue;
    }
    const task = getTask(db, taskId);
    if (task === null) continue;
    if (task.state !== "failed" && task.state !== "cancelled" && task.state !== "done") continue;
    out.push({
      id,
      task_id: taskId,
      kind,
      title,
      created_at: createdAt,
      reason: "task_ended",
      task_state: task.state,
    });
  }
  return out;
}
