/**
 * src/dispatch/resume.ts —— 审批有结论之后，把任务放回派发队列（A.6 的「重新派发」）。
 *
 * 为什么必须在这里做：派发出来的工人会话是一次性的（`deliver:false` 单轮），
 * 被闸门拦下的动作会在 `awaiting_approval` 结束会话，会话本身不会再重调那个动作。
 * 如果决定之后没人把任务放回 queued，任务就永远停在 `awaiting_approval`——
 * 批了也一样。审核用探针实测过这条死路（P6）。
 *
 * 两个去向：
 * - 同意 → `requeueTask`：run_epoch+1（旧会话被 fencing）、状态回 queued，派发器下一轮重领。
 *   批准单在 `approved` 状态，新会话重调同一动作时 `findOpenApprovalBySubjectKey` 会直接放行。
 * - 拒绝 → agenda 多事项任务只终结当前提案，切到下一条后重排；单事项任务终止。
 *
 * 还有别的未决审批单时不放行：一次只推进一步，别让同一任务的几张单互相踩。
 */

import {
  appendEvent,
  cancelTask,
  getApproval,
  getTask,
  inTransaction,
  listOpenApprovals,
  requeueTask,
  setTaskState,
  type LedgerDb,
  type TaskRow,
} from "../ledger/index.ts";

import { AgendaStore, type AgendaProposalRow } from "../agenda/store.ts";
import { proposalRowForTask } from "../agenda/coordinator.ts";

export type DecisionResumeAction = "requeued" | "cancelled" | "paused" | "left";

export interface DecisionResumeResult {
  action: DecisionResumeAction;
  approvalId: string;
  taskId: string | null;
  /** 放回队列后的任务行（action=requeued 时有值）。 */
  task: TaskRow | null;
  detail: string;
}

/**
 * 同一任务还有别的**等人点**的审批单（只算 pending，不算 approved/executing）。
 *
 * 用于「批准」分支：approved/executing 是「已经有人批了，等下一轮执行」，
 * 不该拦住批准后的重排，否则那张单反而永远没人跑。
 */
function parseDeclared(text: string | null): Record<string, unknown> {
  try {
    const v = JSON.parse(text || "{}") as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function hasOtherOpenApprovals(db: LedgerDb, taskId: string, approvalId: string): boolean {
  return listOpenApprovals(db, taskId).some((row) => row.id !== approvalId && row.status === "pending");
}

/**
 * 同一任务还有别的**未决或已批未执行**的审批单（pending + approved，不算 executing）。
 *
 * 2026-11-25 真机踩到的连坐：一张 create 已经 approved 还没被用掉，另一张被拒/过期；
 * 若此时把任务 cancelTask，那张 approved 单就永久悬空，再也没人消费它。
 * 所以拒绝/过期分支看到这种兄弟单时先 left（任务留在 awaiting_approval），
 * agenda 与非 agenda 两条路都走同一判断。
 */
function hasOtherPendingOrApprovedApprovals(db: LedgerDb, taskId: string, approvalId: string): boolean {
  return listOpenApprovals(db, taskId).some(
    (row) => row.id !== approvalId && (row.status === "pending" || row.status === "approved"),
  );
}

/**
 * 按审批单的最终状态决定任务去留。幂等：同一张单重复调用，任务已不在
 * awaiting_approval/paused 时返回 left，不会重复改。
 */
/** 当前且匹配审批的提案置 dismissed；再切 declared 到下一条。全部提案终结时只收敛任务与来源，不取消任务。 */
  function dismissAndAdvance(
    db: LedgerDb,
    taskId: string,
    approvalId: string,
    sourceId: string,
    currentProposalId: string,
  ): boolean {
    const store = new AgendaStore(db);
    let allTerminal = false;
    const status = getApproval(db, approvalId)?.status ?? "denied";
    inTransaction(db, () => {
      const latestProposal = store.getProposal(currentProposalId);
      if (latestProposal !== null && latestProposal.status !== "scheduled" && latestProposal.status !== "dismissed") {
        if (latestProposal.approvalId !== null && latestProposal.approvalId !== approvalId) {
          throw new Error(`提案 ${currentProposalId} 审批已切换，拒绝结论不能 dismissal`);
        }
        store.setProposalExecution(latestProposal.id, latestProposal.status, {
          lastError: `approval_${status}`,
        });
        if (!store.advanceProposal(latestProposal.id, latestProposal.status, "dismissed")) {
          throw new Error(`提案 ${currentProposalId} 状态已变，不能标 dismissed`);
        }
      }
      // 按创建顺序取第一条未终结提案；needs_review/uncertain 不跳过，草稿也不能插队。
      const rows = store.listProposalsOfSource(sourceId);
      const next = rows.find((p) => p.status !== "scheduled" && p.status !== "dismissed");
      allTerminal = rows.length > 0 && next === undefined;
      if (next !== null && next !== undefined) {
        const latest = getTask(db, taskId);
        if (latest === null) throw new Error(`任务 ${taskId} 不存在，不能切换提案`);
        const latestDeclared = parseDeclared(latest.declared_json);
        latestDeclared["kind"] = "agenda";
        latestDeclared["source_event_id"] = sourceId;
        latestDeclared["proposal_id"] = next.id;
        delete latestDeclared["retry_version"];
        delete latestDeclared["previous_proposal_id"];
        db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify(latestDeclared), taskId);
      } else if (allTerminal) {
        const anyScheduled = rows.some((p) => p.status === "scheduled");
        const source = store.getSource(sourceId);
        // B5：提取未完成时来源不判死，不能因为兜底提案全终结就把来源设成终态。
        if (source !== null && source.extractionStatus === "complete"
          && source.status !== "scheduled" && source.status !== "dismissed") {
          store.advanceSource(source.id, source.status, anyScheduled ? "scheduled" : "dismissed");
        }
      }
      appendEvent(db, {
        task_id: taskId,
        type: "agenda_dismissed",
        payload: { approval_id: approvalId, reason: status, source_event_id: sourceId, proposal_id: currentProposalId },
      });
    });
    return allTerminal;
  }

export function resumeAfterDecision(db: LedgerDb, approvalId: string): DecisionResumeResult {
  const approval = getApproval(db, approvalId);
  if (approval === null) {
    return { action: "left", approvalId, taskId: null, task: null, detail: `没有批单 ${approvalId}` };
  }
  const taskId = approval.task_id;
  if (taskId === null) {
    return { action: "left", approvalId, taskId: null, task: null, detail: "这张单不挂在任务上，任务状态不动" };
  }
  const task = getTask(db, taskId);
  if (task === null) {
    return { action: "left", approvalId, taskId, task: null, detail: `批单指向的任务 ${taskId} 不存在` };
  }
  if (task.state !== "awaiting_approval" && task.state !== "paused") {
    return {
      action: "left",
      approvalId,
      taskId,
      task,
      detail: `任务 ${taskId} 现在是 ${task.state}，不需要按审批结论重排`,
    };
  }

  if (approval.status === "approved") {
    if (hasOtherOpenApprovals(db, taskId, approvalId)) {
      return {
        action: "left",
        approvalId,
        taskId,
        task,
        detail: `任务 ${taskId} 还有别的审批单没决，等齐了一次重排`,
      };
    }
    const declared = parseDeclared(task.declared_json);
    // A2：覆盖「审批已批、create 已发出但回写 executing 前崩溃」的窗口。
    // 提案仍在 executing 且 approval_id 为空或就是本单时，降回 approved 再重排，
    // 下一轮建前查重按 normal 走，防重复建。
    if (declared["kind"] === "agenda") {
      const proposal = proposalRowForTask(db, taskId);
      if (proposal !== null && proposal.executionState === "executing"
        && (proposal.approvalId === null || proposal.approvalId === "" || proposal.approvalId === approvalId)) {
        const store = new AgendaStore(db);
        inTransaction(db, () => {
          const latest = store.getProposal(proposal.id);
          if (latest === null || latest.executionState !== "executing") return;
          if (latest.approvalId !== null && latest.approvalId !== "" && latest.approvalId !== approvalId) return;
          if (!store.setProposalExecution(latest.id, latest.status, {
            executionState: "approved",
          })) return;
          appendEvent(db, {
            task_id: taskId,
            type: "agenda_proposal_approved_requeued",
            payload: { proposal_id: latest.id, approval_id: approvalId, from_execution_state: "executing" },
          });
        });
      }
    }
    const after = requeueTask(db, taskId, {
      reason: `审批 #${approvalId} 已通过，重新排队`,
      expect: ["awaiting_approval", "paused"],
    });
    if (after === null) {
      return { action: "left", approvalId, taskId, task, detail: `任务 ${taskId} 重排没生效（状态已变）` };
    }
    return {
      action: "requeued",
      approvalId,
      taskId,
      task: after,
      detail: `任务 ${taskId} 已放回 queued（run_epoch=${after.run_epoch}），下一轮派发重试`,
    };
  }

  // 动作执行失败或执行中崩溃：副作用不确定，绝不自动重发飞书 POST（会重复建日程）。
  // 转人工并按来源标记留事件，由启动恢复/人工确认决定补记成功还是重试。
  if (approval.status === "failed" || approval.status === "executing") {
    if (hasOtherOpenApprovals(db, taskId, approvalId)) {
      return {
        action: "left",
        approvalId,
        taskId,
        task,
        detail: `任务 ${taskId} 还有别的审批单没决，先不动`,
      };
    }
    const declared = parseDeclared(task.declared_json);
    const agenda = declared["kind"] === "agenda";
    // A2：审批单 failed/executing 但提案已明确「无副作用」（execution_state=none）时，
    // 任务可以安全重排重试，不该停在人可见的 paused。
    const proposal = agenda ? proposalRowForTask(db, taskId) : null;
    const noSideEffect = proposal !== null && proposal.executionState === "none";
    if (noSideEffect) {
      const after = requeueTask(db, taskId, {
        reason: `审批 #${approvalId} ${approval.status}，提案无副作用，安全重排重试`,
        expect: ["awaiting_approval", "paused", "running"],
      });
      return {
        action: after === null ? "left" : "requeued",
        approvalId,
        taskId,
        task: after ?? task,
        detail: after === null
          ? `任务 ${taskId} 状态已变，没重排`
          : `任务 ${taskId} 已安全重排（审批 ${approval.status}，提案无副作用）`,
      };
    }
    if (agenda) {
      appendEvent(db, {
        task_id: taskId,
        type: "agenda_needs_review",
        payload: { approval_id: approvalId, approval_status: approval.status, reason: "副作用不确定，转人工确认" },
      });
    }
    // 非 agenda 也转人工：副作用不确定的动作绝不自动重发，任务必须停在人能确认的状态，
    // 否则会永远挂在 awaiting_approval（孤儿 executing 单关掉后尤其明显）。
    const reason = `审批 #${approvalId} ${approval.status}，副作用不确定，转人工确认（不自动重发）`;
    const paused = setTaskState(db, taskId, "paused", {
      reason,
      blocked_on: {
        type: "human",
        reason: agenda ? "审批执行状态不确定，需人工核对飞书日历" : "审批执行状态不确定，需人工确认",
      },
      expect: ["awaiting_approval", "paused", "running"],
    });
    return {
      action: paused === null ? "left" : "paused",
      approvalId,
      taskId,
      task: paused ?? task,
      detail: paused === null ? `任务 ${taskId} 状态已变，没转人工` : `任务 ${taskId} 已转人工确认（审批 ${approval.status}）`,
    };
  }

  if (approval.status === "rejected" || approval.status === "revoked" || approval.status === "expired") {
    // 还有别的 pending 或已批未执行的单时不收口：cancel 会让那张 approved 单永久悬空。
    // agenda 走 dismissAndAdvance、非 agenda 走 cancelTask，两条路共用这个判断。
    if (hasOtherPendingOrApprovedApprovals(db, taskId, approvalId)) {
      return {
        action: "left",
        approvalId,
        taskId,
        task,
        detail: `任务 ${taskId} 还有别的未决或已批未执行的审批单，先不动`,
      };
    }
    const declared = parseDeclared(task.declared_json);
    if (declared["kind"] === "agenda") {
      const sourceId = typeof declared["source_event_id"] === "string" ? declared["source_event_id"] : "";
      const currentProposalId = typeof declared["proposal_id"] === "string" ? declared["proposal_id"] : "";
      if (sourceId !== "" && currentProposalId !== "") {
        // A3 口径：提案 execution_state=executing/uncertain 表示副作用可能已发生，
        // 拒绝/过期不能把它直接 dismissed（那会把已建日程丢掉且禁止人核对）。
        // 先转人工，等恢复查重确认后再由人决定 dismiss 还是补记。
        const currentProposal = new AgendaStore(db).getProposal(currentProposalId);
        if (currentProposal !== null
          && (currentProposal.executionState === "executing" || currentProposal.executionState === "uncertain")) {
          const reason = `审批 #${approvalId} ${approval.status}，提案副作用未确认（${currentProposal.executionState}），禁止自动 dismiss，转人工核对`;
          const paused = setTaskState(db, taskId, "paused", {
            reason,
            blocked_on: { type: "human", reason: "审批拒绝/过期时提案副作用未确认，需人工核对飞书日历" },
            expect: ["awaiting_approval", "paused"],
          });
          appendEvent(db, {
            task_id: taskId,
            type: "agenda_needs_review",
            payload: { approval_id: approvalId, approval_status: approval.status, reason: "approval_denied_side_effect_unknown" },
          });
          return {
            action: paused === null ? "left" : "paused",
            approvalId,
            taskId,
            task: paused ?? task,
            detail: paused === null
              ? `任务 ${taskId} 状态已变，没转人工`
              : `任务 ${taskId} 已转人工核对（审批 ${approval.status}，提案副作用未确认）`,
          };
        }
        const allTerminal = dismissAndAdvance(db, taskId, approvalId, sourceId, currentProposalId);
        if (allTerminal) {
          const after = requeueTask(db, taskId, {
            reason: `审批 #${approvalId} ${approval.status}，来源所有事项已终结，重排收尾`,
            expect: ["awaiting_approval", "paused"],
          });
          return {
            action: after === null ? "left" : "requeued",
            approvalId,
            taskId,
            task: after ?? task,
            detail: after === null ? `任务 ${taskId} 状态已变，没收敛` : `任务 ${taskId} 已按来源全部终结重排收尾（审批 ${approval.status}）`,
          };
        }
        const after = requeueTask(db, taskId, {
          reason: `审批 #${approvalId} ${approval.status}，该事项已 dismissed，继续下一条事项`,
          expect: ["awaiting_approval", "paused"],
        });
        if (after === null) {
          return { action: "left", approvalId, taskId, task, detail: `任务 ${taskId} 状态已变，不能继续下一条事项` };
        }
        return {
          action: "requeued",
          approvalId,
          taskId,
          task: after,
          detail: `任务 ${taskId} 已切到下一条提案，继续排队审批`,
        };
      }
    }
    const after = cancelTask(db, taskId, `审批 #${approvalId} ${approval.status === "rejected" ? "被拒" : "失效"}，任务终止`);
    return {
      action: after === null ? "left" : "cancelled",
      approvalId,
      taskId,
      task: after,
      detail:
        after === null
          ? `任务 ${taskId} 状态已变，没取消`
          : `任务 ${taskId} 已终止（审批 ${approval.status}）`,
    };
  }

  return {
    action: "left",
    approvalId,
    taskId,
    task,
    detail: `批单还是 ${approval.status}，没有结论可执行`,
  };
}
