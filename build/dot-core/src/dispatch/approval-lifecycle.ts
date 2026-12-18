/**
 * src/dispatch/approval-lifecycle.ts —— 审批卡统一生命周期（大脑侧）。
 *
 * 四件事：
 * 1. TTL 到期的 pending 卡转 expired（沿用账本 expireDueApprovals）；
 * 2. 任务已经结束（done/failed/cancelled）的 pending 卡自动作废（revoked），
 *    不再等用户点了才发现「任务已经结束」；
 * 3. 批过但没执行、任务已结束的卡自动回收（revoked），不再逐张提醒；
 * 4. 同任务同动作键（ask_once_key）遗留的多张 pending 只留最早一张，其余回收。
 *
 * 一轮回收只落一条 `approval_lifecycle_reclaimed` 事件，推送侧据此合并成单条提示，
 * 不再每张卡一条、也不再用「另有 N 张同类卡没逐条列出」刷屏。
 */

import {
  appendEvent,
  expireDueApprovals,
  getApproval,
  getTask,
  listApprovals,
  parseJsonOrNull,
  revokeApproval,
  type ApprovalRow,
  type LedgerDb,
} from "../ledger/index.ts";
import { TERMINAL_TASK_STATES } from "../ledger/types.ts";
import { findUnexecutedApproved } from "./orphan-approvals.ts";

export const APPROVAL_LIFECYCLE_EVENT = "approval_lifecycle_reclaimed";

export interface ApprovalLifecycleResult {
  /** TTL 到期转 expired 的张数。 */
  expired: number;
  /** 任务已结束被作废的 pending 张数。 */
  taskEnded: number;
  /** 批过没执行、任务已结束被回收的张数。 */
  approvedUnexecuted: number;
  /** 同任务同动作键重复的 pending 被回收的张数（多出来的那些）。 */
  duplicates: number;
  /** 本轮回收的全部审批单 id。 */
  ids: string[];
  /** 落账的合并事件 seq（没有回收时缺省）。 */
  eventSeq?: number;
}

export interface ReclaimedPayload {
  count: number;
  expired: number;
  task_ended: number;
  approved_unexecuted: number;
  duplicates: number;
  approval_ids: string[];
}

function askOnceKeyOf(row: ApprovalRow): string | null {
  const detail = parseJsonOrNull(row.detail_json);
  if (detail === null || typeof detail !== "object" || Array.isArray(detail)) return null;
  const key = (detail as Record<string, unknown>)["ask_once_key"];
  return typeof key === "string" && key !== "" ? key : null;
}

function isTerminalTask(db: LedgerDb, taskId: string | null): boolean {
  if (taskId === null || taskId === "") return false;
  const task = getTask(db, taskId);
  if (task === null) return true;
  return (TERMINAL_TASK_STATES as readonly string[]).includes(task.state);
}

/**
 * 跑一轮审批卡回收。只写状态回收与一条合并事件；可重复调用，幂等。
 */
export function reconcileApprovalLifecycle(
  db: LedgerDb,
  now: Date = new Date(),
): ApprovalLifecycleResult {
  const nowText = now.toISOString();
  const expiredIds = listApprovals(db, { status: "pending", limit: 1000 })
    .filter((row) => row.pending_until < nowText)
    .map((row) => row.id);
  const expired = expireDueApprovals(db, now);

  const ids: string[] = [];
  let taskEnded = 0;
  let approvedUnexecuted = 0;
  let duplicates = 0;

  // 2) 任务已结束的 pending 卡：自动作废。
  for (const row of listApprovals(db, { status: "pending", limit: 1000 })) {
    if (!isTerminalTask(db, row.task_id)) continue;
    if (revokeApproval(db, row.id, "任务已结束，自动回收")) {
      taskEnded += 1;
      ids.push(row.id);
    }
  }

  // 3) 批过没执行、任务已结束（或挂太久）的卡：自动回收。
  //    intent/question 卡不归这里管（建议卡归 sweepApprovedIntents、提案卡归网关）。
  for (const orphan of findUnexecutedApproved(db, { now, maxAgeDays: 36500 })) {
    const note = orphan.reason === "task_ended" ? "任务已结束，未执行自动回收" : "挂太久未执行，自动回收";
    if (revokeApproval(db, orphan.id, note)) {
      approvedUnexecuted += 1;
      ids.push(orphan.id);
    }
  }

  // 4) 同任务同动作键只保留一张 pending（老的遗留重复卡在这里收口；新卡在建单入口就复用）。
  const pendingTools = listApprovals(db, { status: "pending", limit: 1000 })
    .filter((row) => row.kind === "tool_call" && row.task_id !== null && row.task_id !== "")
    .sort((a, b) => (a.created_at === b.created_at ? a.id.localeCompare(b.id) : a.created_at.localeCompare(b.created_at)));
  const kept = new Set<string>();
  for (const row of pendingTools) {
    const key = askOnceKeyOf(row);
    if (key === null) continue;
    const group = `${row.task_id}\u0000${key}`;
    if (!kept.has(group)) {
      kept.add(group);
      continue;
    }
    if (revokeApproval(db, row.id, "同任务同动作重复卡，自动回收")) {
      duplicates += 1;
      ids.push(row.id);
    }
  }

  for (const id of expiredIds) ids.push(id);
  const uniqueIds = [...new Set(ids)];
  const count = expired + taskEnded + approvedUnexecuted + duplicates;
  const result: ApprovalLifecycleResult = {
    expired,
    taskEnded,
    approvedUnexecuted,
    duplicates,
    ids: uniqueIds,
  };
  if (count > 0) {
    const payload: ReclaimedPayload = {
      count,
      expired,
      task_ended: taskEnded,
      approved_unexecuted: approvedUnexecuted,
      duplicates,
      approval_ids: uniqueIds,
    };
    const appended = appendEvent(db, {
      type: APPROVAL_LIFECYCLE_EVENT,
      task_id: null,
      payload,
    });
    result.eventSeq = appended.seq;
  }
  return result;
}

/** 把合并回收事件渲染成一条人话。不逐张列标题，也不出现「另有 N 张」。 */
export function approvalLifecycleNotice(payload: ReclaimedPayload): string {
  const parts: string[] = [];
  if (payload.expired > 0) parts.push(`过期 ${payload.expired} 张`);
  if (payload.task_ended > 0) parts.push(`任务已结束 ${payload.task_ended} 张`);
  if (payload.approved_unexecuted > 0) parts.push(`批过没执行 ${payload.approved_unexecuted} 张`);
  if (payload.duplicates > 0) parts.push(`同类重复 ${payload.duplicates} 张`);
  const detail = parts.length > 0 ? `（${parts.join("、")}）` : "";
  return `已自动回收 ${payload.count} 张失效的审批卡${detail}，不用逐张点；以后同类卡只留一张。`;
}

/** 统计账本里当前失效的审批卡（排除当前正在点的那张），用于把提示合并成一条。 */
export function staleApprovalSummary(
  db: LedgerDb,
  excludeId?: string,
  now: Date = new Date(),
): { count: number; text: string } {
  const excluded = excludeId ?? "";
  const stale = new Set<string>();
  for (const status of ["expired", "revoked", "failed"] as const) {
    for (const row of listApprovals(db, { status, limit: 1000 })) {
      if (row.id !== excluded) stale.add(row.id);
    }
  }
  for (const row of listApprovals(db, { status: "pending", limit: 1000 })) {
    if (row.id === excluded) continue;
    if (row.pending_until < now.toISOString() || isTerminalTask(db, row.task_id)) stale.add(row.id);
  }
  for (const orphan of findUnexecutedApproved(db, { now, maxAgeDays: 36500 })) {
    if (orphan.id !== excluded) stale.add(orphan.id);
  }
  const count = stale.size;
  return {
    count,
    text: count > 0 ? `另有 ${count} 张失效卡已合并回收，不用逐张点` : "",
  };
}

/** 读一条回收事件 payload（容错：坏了就返回 null）。 */
export function parseReclaimedPayload(raw: string | null | undefined): ReclaimedPayload | null {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const num = (key: string): number => (typeof rec[key] === "number" && Number.isFinite(rec[key]) ? (rec[key] as number) : 0);
    const count = num("count");
    if (count <= 0) return null;
    const ids = Array.isArray(rec["approval_ids"]) ? (rec["approval_ids"] as unknown[]).map(String) : [];
    return {
      count,
      expired: num("expired"),
      task_ended: num("task_ended"),
      approved_unexecuted: num("approved_unexecuted"),
      duplicates: num("duplicates"),
      approval_ids: ids,
    };
  } catch {
    return null;
  }
}

/** 按 id 重读审批单（供测试/调用方确认状态）。 */
export function readApprovalRow(db: LedgerDb, id: string): ApprovalRow | null {
  return getApproval(db, id);
}
