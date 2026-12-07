/**
 * src/agenda/recovery.ts —— 启动恢复扫描（收尾修复方案 2.2）。
 *
 * 目标：事件已经落盘但任务没建出（进程正好在中间退出）时补建任务，
 * 避免 UID 已推进、事项却丢失。只处理基线之后的来源，不补派历史邮件。
 *
 * 阶段 B：recorded / dispatched 且无任务都在 BEGIN IMMEDIATE 事务里重读来源、
 * 按 tasks.declared_json 二次查重、建任务并条件推进 dispatched。
 * 同来源任务明确区分「找到」与「未找到」：找到时按状态复用或转 needs_review，
 * 绝不给已终结来源再造第二个任务；只有完全没有任何同来源任务时才补建。
 * waiting_approval 无未结审批单转 needs_review。扫描/写入失败必须抛错，不能静默跳过。
 */

import {
  appendEvent,
  createTask,
  inTransaction,
  listApprovals,
  parseJsonOrNull,
  requeueTask,
  setTaskState,
  type LedgerDb,
} from "../ledger/index.ts";
import type { AgendaProposalRow } from "./store.ts";
import { AgendaStore, type AgendaSourceStatus } from "./store.ts";
import { loadProposalById, proposalRowForTask, recoverCreateSideEffect } from "./coordinator.ts";
import type { FeishuHandLike } from "./feishu-calendar.ts";

function closeProposalTask(
  db: LedgerDb,
  taskId: string,
  status: "done" | "paused",
  reason: string,
): void {
  if (taskId === "") return;
  setTaskState(db, taskId, status, {
    reason,
    ...(status === "paused" ? { blocked_on: { type: "human" as const, reason } } : { blocked_on: null }),
    expect: ["queued", "running", "paused", "awaiting_approval"],
  });
}

/** 未命中时显式写 uncertain + needs_review，不把"未查到"伪装成"确定没有执行"。 */
function markProposalUncertain(db: LedgerDb, proposalId: string, taskId: string, reason: string): void {
  const store = new AgendaStore(db);
  const row = store.getProposal(proposalId);
  if (row === null) return;
  inTransaction(db, () => {
    const latest = store.getProposal(row.id) ?? row;
    if (latest.status === "needs_review") {
      store.setProposalExecution(latest.id, latest.status, {
        executionState: "uncertain",
        lastError: reason.slice(0, 500),
      });
    } else {
      store.setProposalExecution(latest.id, latest.status, {
        executionState: "uncertain",
        lastError: reason.slice(0, 500),
      });
      store.advanceProposal(latest.id, latest.status, "needs_review");
    }
    appendEvent(db, {
      task_id: taskId,
      type: "agenda_proposal_uncertain",
      payload: { proposal_id: row.id, reason },
    });
  });
}

export interface RecoveryResult {
  createdTasks: string[];
  needsReview: string[];
}

type SourceTaskLookup =
  | { found: true; taskId: string }
  | { found: false };

/**
 * 查同来源任务：先明确区分「找到」和「未找到」。
 * 终态任务优先命中；活动任务复用，但都不会让调用方再建第二个任务。
 */
function taskIdForSource(db: LedgerDb, sourceId: string): SourceTaskLookup {
  const rows = db.prepare("SELECT id, declared_json, state FROM tasks").all() as Array<{
    id: string;
    declared_json: string | null;
    state: string;
  }>;
  const sameSource = rows.filter((row) => {
    const declared = parseJsonOrNull(row.declared_json ?? "");
    return declared !== null && typeof declared === "object"
      && (declared as Record<string, unknown>)["source_event_id"] === sourceId;
  });
  if (sameSource.length === 0) return { found: false };
  const task = sameSource.find((row) => (
    row.state === "done" || row.state === "failed" || row.state === "cancelled"
  )) ?? sameSource[0]!;
  return { found: true, taskId: task.id };
}

/** 已有任务：关联来源并转 needs_review；终态任务保留原状态，不新建、不重跑。 */
function attachExistingTask(
  db: LedgerDb,
  store: AgendaStore,
  sourceId: string,
  from: AgendaSourceStatus,
  lookup: Extract<SourceTaskLookup, { found: true }>,
): string | null {
  if (!store.advanceSource(sourceId, from, "needs_review", lookup.taskId)) {
    throw new Error(`来源 ${sourceId} 状态 ${from} 已变，关联任务失败`);
  }
  return null;
}

/**
 * recorded / dispatched 且无任务：仅当完全没有任何同来源任务时才补建。
 * 事务用 BEGIN IMMEDIATE 拿写锁，两个连接不能各建一个任务。
 */
function recoverMissingTask(db: LedgerDb, store: AgendaStore, sourceId: string): string | null {
  return inTransaction(db, () => {
    const source = store.getSource(sourceId);
    if (source === null || source.taskId !== null) return null;
    const existing = taskIdForSource(db, source.id);
    if (existing.found) {
      return attachExistingTask(db, store, source.id, source.status, existing);
    }
    const task = createTask(db, {
      intent: "主动值班：启动恢复补建",
      source: "proactive",
      declared: { kind: "agenda", source_event_id: source.id, proposal_id: "" },
    });
    // 条件 SQL：并发/重入时状态已变就直接失败，不吞错、不留下半个任务。
    if (!store.advanceSource(source.id, source.status, "dispatched", task.id)) {
      throw new Error(`来源 ${source.id} 状态 ${source.status} 已变，补建失败`);
    }
    appendEvent(db, {
      task_id: task.id,
      type: "agenda_recovered",
      payload: { source_id: source.id, reason: `${source.status}_without_task` },
    });
    return task.id;
  });
}

/** 阶段 C 增量：记录恢复查重命中/未命中/失败，供启动与桥 resume 复用。 */
export interface AgendaRecoveryResult {
  recovered: string[];
  needsReview: string[];
  notFound: string[];
  failed: string[];
}

export interface AgendaRecoveryDeps {
  feishu?: FeishuHandLike;
  taskIdFor?: (proposal: AgendaProposalRow) => string | null;
  /**
   * 仅恢复扫描用：先把 executing 的提案标 uncertain，避免扫描/查重中途崩溃时
   * 下一轮又把它当 executing 重试；resume 的人主动入口不需要这一步。
   */
  markExecutingUncertain?: boolean;
}

function proposalTime(row: AgendaProposalRow): { start?: string; end?: string } {
  return row.startMinute === "" ? {} : { start: `${row.startMinute}:00Z`, end: `${row.startMinute}:00Z` };
}

/**
 * 扫 executing / failed / uncertain 的待恢复提案：先查飞书双标记，命中补记 scheduled，
 * 未命中或查询失败转 needs_review + uncertain；没有 feishu 手一律转人工。
 */
export async function recoverAgendaSideEffects(
  db: LedgerDb,
  deps: AgendaRecoveryDeps = {},
): Promise<AgendaRecoveryResult> {
  const store = new AgendaStore(db);
  const allStatuses = ["needs_review", "waiting_approval", "approved", "draft"] as const;
  const candidates = allStatuses.flatMap((status) =>
    store.listProposalsByStatus(status).filter((row) => (
      ["executing", "uncertain", "failed"].includes(String(row.executionState)) || row.status === "needs_review"
    )),
  );
  const result: AgendaRecoveryResult = { recovered: [], needsReview: [], notFound: [], failed: [] };
  // 同一来源的多条事项只收口一次：命中提案本身进 scheduled，其他仍待处理的事项
  // 重排任务继续下一条；只有全部提案 scheduled/dismissed 才 done 并推进来源终态。
  const sourcesToRequeue = new Set<string>();
  const finishHit = (row: AgendaProposalRow, taskId: string, reason: string): void => {
    inTransaction(db, () => {
      const latest = store.getProposal(row.id);
      if (latest === null) return;
      if (latest.status !== "scheduled" && latest.status !== "dismissed") {
        if (!store.advanceProposal(latest.id, latest.status, "scheduled", "")) {
          throw new Error(`提案 ${latest.id} 状态已变，恢复命中不能标 scheduled`);
        }
      }
      const proposals = store.listProposalsOfSource(row.sourceId);
      const allTerminal = proposals.every((p) => (
        p.status === "scheduled" || p.status === "dismissed"
      ));
      if (allTerminal) {
        const source = store.getSource(row.sourceId);
        if (source !== null && source.status !== "scheduled" && source.status !== "dismissed") {
          store.advanceSource(source.id, source.status, "scheduled");
        }
        closeProposalTask(db, taskId, "done", reason);
      } else {
        sourcesToRequeue.add(row.sourceId);
        closeProposalTask(db, taskId, "paused", `${reason}；同来源还有事项，重排后继续下一条`);
      }
      appendEvent(db, {
        task_id: taskId,
        type: "agenda_recovered",
        payload: { proposal_id: latest.id, source_id: row.sourceId, reason },
      });
    });
  };
  for (const row of candidates) {
    if (row.status === "scheduled" || row.status === "dismissed") continue;
    const taskId = deps.taskIdFor?.(row) ?? row.taskId ?? "";
    const props = loadProposalById(db, row.id);
    if (props === null) {
      if (store.advanceProposal(row.id, row.status, "needs_review")) result.needsReview.push(row.id);
      closeProposalTask(db, taskId, "paused", "恢复查重失败：提案正文不可用，请人工确认");
      continue;
    }
    if (deps.feishu === undefined || taskId === "") {
      if (store.advanceProposal(row.id, row.status, "needs_review")) result.needsReview.push(row.id);
      closeProposalTask(db, taskId, "paused", "恢复查重失败：飞书手不可用或任务关联缺失");
      result.failed.push(row.id);
      continue;
    }
    const checked = await recoverCreateSideEffect(props, {
      db,
      feishu: deps.feishu,
      taskId,
      toolCallId: `agenda-recover:${taskId}:${row.id}`,
    });
    if (checked.status === "hit" || checked.status === "already_done") {
      result.recovered.push(row.id);
      finishHit(row, taskId, `飞书日程已存在（${checked.eventId}），恢复完成`);
    } else if (checked.status === "failed") {
      result.failed.push(row.id);
      closeProposalTask(db, taskId, "paused", `恢复查重失败：${checked.reason}`);
    } else {
      // 未命中也不能自动 create：启动扫描只补记或转人工。
      markProposalUncertain(db, row.id, taskId, "恢复查重未命中，需人工决定是否重发");
      closeProposalTask(db, taskId, "paused", "恢复查重未命中，需人工决定是否重发");
      result.notFound.push(row.id);
    }
  }
  for (const sourceId of sourcesToRequeue) {
    const source = store.getSource(sourceId);
    if (source?.taskId === null || source?.taskId === undefined) continue;
    const task = db.prepare("SELECT state FROM tasks WHERE id = ?").get(source.taskId) as { state?: string } | undefined;
    if (task?.state === "paused") {
      requeueTask(db, source.taskId, {
        reason: "恢复命中日程但同来源仍有事项，重排继续下一条",
        expect: ["paused"],
      });
    }
  }
  // 审批单已落库、任务状态尚未收尾时崩溃：保留原审批，条件重排，避免永久卡死。
  // 只处理没有任何活动任务锁的 agenda 任务，不能干扰正在执行的 worker。
  const interrupted = db.prepare(
    "SELECT id, declared_json FROM tasks WHERE state IN ('awaiting_approval','running')",
  ).all() as Array<{ id?: string; declared_json?: string }>;
  for (const row of interrupted) {
    const taskId = String(row.id ?? "");
    const declared = parseJsonOrNull(row.declared_json ?? "") as Record<string, unknown> | null;
    if (taskId === "" || declared?.["kind"] !== "agenda") continue;
    const activeLock = db.prepare("SELECT 1 FROM locks WHERE task_id = ? LIMIT 1").get(taskId);
    if (activeLock !== undefined) continue;
    const approvals = listApprovals(db, { task_id: taskId });
    if (!approvals.some((a) => a.status === "pending" || a.status === "approved")) continue;
    requeueTask(db, taskId, {
      reason: "启动恢复：审批已登记但任务收尾中断，保留审批并继续",
      expect: ["awaiting_approval", "running"],
    });
  }

  // 失败批单在启动时同样进侧效果恢复扫描，不能只在人手动 resume 时才处理。
  for (const approval of listApprovals(db)) {
    if (approval.status !== "failed" && approval.status !== "executing") continue;
    const taskId = approval.task_id;
    if (taskId === null) continue;
    const taskRow = db.prepare("SELECT declared_json FROM tasks WHERE id = ?").get(taskId) as { declared_json?: string } | undefined;
    const declared = parseJsonOrNull(taskRow?.declared_json ?? "") as Record<string, unknown> | null;
    if (declared?.["kind"] !== "agenda") continue;
    // A6：只有提案执行态为 executing/uncertain 才是副作用未知，需要暂停等人。
    // 已写回 none（明确无副作用失败）的提案交给调度器重排，不能被这张旧失败单永久暂停。
    const proposal = proposalRowForTask(db, taskId);
    if (proposal !== null && proposal.executionState !== "executing" && proposal.executionState !== "uncertain") continue;
    setTaskState(db, taskId, "paused", {
      reason: `启动恢复：审批 ${approval.id} ${approval.status}，副作用未确认`,
      blocked_on: { type: "human", reason: "飞书创建结果需人工确认" },
      expect: ["awaiting_approval", "paused", "running"],
    });
  }

  return result;
}

export function recoverAgenda(db: LedgerDb): RecoveryResult {
  const store = new AgendaStore(db);
  const result: RecoveryResult = { createdTasks: [], needsReview: [] };

  // 审批已登记但任务收尾前崩溃：无活动锁时保留审批并重排。
  const interrupted = db.prepare(
    "SELECT id, declared_json FROM tasks WHERE state IN ('awaiting_approval','running')",
  ).all() as Array<{ id?: string; declared_json?: string }>;
  for (const row of interrupted) {
    const taskId = String(row.id ?? "");
    const declared = parseJsonOrNull(row.declared_json ?? "") as Record<string, unknown> | null;
    if (taskId === "" || declared?.["kind"] !== "agenda") continue;
    if (db.prepare("SELECT 1 FROM locks WHERE task_id = ? LIMIT 1").get(taskId) !== undefined) continue;
    const approvals = listApprovals(db, { task_id: taskId });
    if (!approvals.some((a) => a.status === "pending" || a.status === "approved")) continue;
    requeueTask(db, taskId, {
      reason: "启动恢复：审批已登记但任务收尾中断，保留审批并继续",
      expect: ["awaiting_approval", "running"],
    });
  }

  // 1+2）recorded / dispatched 且无任务：补建或关联已有任务，绝不重复建。
  for (const status of ["recorded", "dispatched"] as const) {
    for (const source of store.listSourcesByStatus(status)) {
      const taskId = recoverMissingTask(db, store, source.id);
      if (taskId !== null) result.createdTasks.push(taskId);
    }
  }

  // 3）waiting_approval 无 pending/approved/executing 审批：转 needs_review。
  for (const proposal of store.listProposalsByStatus("waiting_approval")) {
    const approvals = proposal.taskId === null ? [] : listApprovals(db, { task_id: proposal.taskId });
    const hasPending = approvals.some((a) => a.status === "approved" || a.status === "executing" || a.status === "pending");
    if (!hasPending) {
      if (store.advanceProposal(proposal.id, "waiting_approval", "needs_review")) {
        result.needsReview.push(proposal.id);
      }
    }
  }

  return result;
}
