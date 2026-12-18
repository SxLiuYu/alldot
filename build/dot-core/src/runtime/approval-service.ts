/**
 * 统一审批服务。桥、内置工具、ZCode 钩子都只通过这里创建/等待/消费审批，
 * 状态迁移仍由 ledger 的条件更新完成，不另建审批表。
 */

import {
  appendEvent,
  getApproval,
  getTask,
  listApprovals,
  listOpenApprovals,
  markApprovalExecuted,
  markApprovalExecuting,
  setTaskState,
  expireDueApprovals as ledgerSweepExpired,
  type ApprovalRow,
  type LedgerDb,
} from "../ledger/index.ts";
import {
  createApproval as createGateApproval,
  decideApproval as decideGateApproval,
  type GateDecision,
  type GateApprovalRequest,
} from "../gate/approval.ts";
import { resumeAfterDecision } from "../dispatch/resume.ts";
import { reconcileApprovalLifecycle } from "../dispatch/approval-lifecycle.ts";

export const DEFAULT_INLINE_WAIT_MS = 90_000;
export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
export const HUMAN_HANDOFF_QUESTION = "这一步你来";

export interface ApprovalCard {
  title: string;
  question: string;
  options: string[];
  detail: string;
}

export function renderToolApprovalCard(input: {
  taskIntent: string;
  tool: string;
  action?: string | null;
  target?: string | null;
  reason: string;
}): ApprovalCard {
  const where = input.target ? `\n目标：${input.target}` : "";
  return {
    title: `要执行：${input.tool}${input.action ? `/${input.action}` : ""}`,
    question: `允许这一步吗：${input.reason}`,
    options: ["同意", "拒绝"],
    detail: `${input.taskIntent}\n工具：${input.tool}${input.action ? `/${input.action}` : ""}${where}`,
  };
}

export function renderHumanHandoffCard(input: {
  taskIntent: string;
  tool: string;
  action?: string | null;
  reason: string;
}): ApprovalCard {
  return {
    title: `这一步你来：${input.tool}${input.action ? `/${input.action}` : ""}`,
    question: HUMAN_HANDOFF_QUESTION,
    options: ["我来处理", "取消任务"],
    detail: `${input.taskIntent}\n工具：${input.tool}${input.action ? `/${input.action}` : ""}\n原因：${input.reason}`,
  };
}

export interface RequestApprovalInput extends Omit<GateApprovalRequest, "detail" | "title"> {
  title?: string;
  card?: ApprovalCard;
  waitMs?: number;
  notify?: (approval: ApprovalRow) => void | Promise<void>;
}

export interface RequestApprovalResult {
  approval: ApprovalRow;
  reused: boolean;
  status: ApprovalRow["status"];
  timedOut: boolean;
  waitedMs: number;
}

export interface ApprovalServiceOptions {
  inlineWaitMs?: number;
  ttlMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  resumeAfterDecision?: (db: LedgerDb, approvalId: string) => unknown;
}

export class ApprovalService {
  private readonly db: LedgerDb;
  private readonly waiters = new Map<string, number>();
  private readonly inlineWaitMs: number;
  private readonly ttlMs: number;
  private readonly pollMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly resume: (db: LedgerDb, approvalId: string) => unknown;

  constructor(
    db: LedgerDb,
    opts: ApprovalServiceOptions = {},
  ) {
    this.db = db;
    this.inlineWaitMs = Math.max(0, opts.inlineWaitMs ?? DEFAULT_INLINE_WAIT_MS);
    this.ttlMs = Math.max(1, opts.ttlMs ?? DEFAULT_APPROVAL_TTL_MS);
    this.pollMs = Math.max(1, opts.pollMs ?? 50);
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.resume = opts.resumeAfterDecision ?? resumeAfterDecision;
  }

  async request(input: RequestApprovalInput): Promise<RequestApprovalResult> {
    const task = input.taskId ? getTask(this.db, input.taskId) : null;
    const card =
      input.card ??
      renderToolApprovalCard({
        taskIntent: task?.intent ?? "(未找到任务原话)",
        tool: input.tool,
        action: input.kind === "handoff" ? "handoff" : null,
        // 没给 title 时也要有事由：「允许这一步吗：需要人工决定」这种没内容的话
        // 是 2026-12-10 真机投诉的空卡，不许再出现（2026-12-11 说人话补漏）。
        reason: input.title ?? "会真实动手，影响真实环境",
      });
    const created = createGateApproval(this.db, {
      ...input,
      title: input.title ?? card.title,
      detail: card,
      ttlMs: input.ttlMs ?? this.ttlMs,
    });
    let approval = created.approval;

    if (approval.status === "pending" && input.taskId) {
      setTaskState(this.db, input.taskId, "awaiting_approval", {
        reason: `等审批 #${approval.id}`,
        blocked_on: { type: "human", reason: "approval", approval_ids: [approval.id] },
        expect: ["queued", "running", "awaiting_approval", "paused"],
      });
      if (created.reused === false) {
        appendEvent(this.db, {
          task_id: input.taskId,
          type: "approval_card_rendered",
          payload: { approval_id: approval.id, card },
        });
      }
      if (input.notify) await input.notify(approval);
    }

    const waitMs = Math.max(0, input.waitMs ?? this.inlineWaitMs);
    const startedAt = Date.now();
    let timedOut = false;
    if (approval.status === "pending" && waitMs > 0) {
      this.waiters.set(approval.id, (this.waiters.get(approval.id) ?? 0) + 1);
      try {
        const deadline = startedAt + waitMs;
        while (Date.now() < deadline) {
          await this.sleep(Math.min(this.pollMs, Math.max(1, deadline - Date.now())));
          const current = getApproval(this.db, approval.id);
          if (current !== null && current.status !== "pending") {
            approval = current;
            break;
          }
        }
        const current = getApproval(this.db, approval.id);
        if (current !== null) approval = current;
        timedOut = approval.status === "pending";
      } finally {
        const count = this.waiters.get(approval.id) ?? 1;
        if (count <= 1) this.waiters.delete(approval.id);
        else this.waiters.set(approval.id, count - 1);
      }
    } else {
      timedOut = approval.status === "pending";
    }

    return {
      approval,
      reused: created.reused,
      status: approval.status,
      timedOut,
      waitedMs: Date.now() - startedAt,
    };
  }

  /** 条件更新；重复点击返回 false，且不会再次触发续跑。 */
  decide(id: string, decision: GateDecision | "approved" | "rejected"): boolean {
    const changed = decideGateApproval(this.db, id, decision);
    if (!changed) return false;
    if (!this.waiters.has(id)) this.resume(this.db, id);
    return true;
  }

  wait(id: string, timeoutMs = this.inlineWaitMs): ApprovalRow {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let row = getApproval(this.db, id);
    while (row !== null && row.status === "pending" && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(this.pollMs, Math.max(1, deadline - Date.now())));
      row = getApproval(this.db, id);
    }
    if (row === null) throw new Error(`approval_not_found: ${id}`);
    return row;
  }

  claim(id: string): boolean {
    return markApprovalExecuting(this.db, id);
  }

  finish(id: string, ok: boolean): boolean {
    return markApprovalExecuted(this.db, id, ok);
  }

  sweep(now = new Date()): number {
    const pending = listApprovals(this.db, { status: "pending", limit: 500 });
    const expired = ledgerSweepExpired(this.db, now);
    for (const row of pending) {
      if (getApproval(this.db, row.id)?.status === "expired") this.resume(this.db, row.id);
    }
    // 任务已结束/批过没执行/同类重复的卡一并回收（大脑统一生命周期）。
    try {
      reconcileApprovalLifecycle(this.db, now);
    } catch {
      // 生命周期回收失败不拖累到期扫描；下一轮再来。
    }
    return expired;
  }

  open(taskId?: string): ApprovalRow[] {
    return listOpenApprovals(this.db, taskId);
  }
}

export function approvalDetail(row: ApprovalRow): Record<string, unknown> {
  try {
    const parsed = JSON.parse(row.detail_json) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
