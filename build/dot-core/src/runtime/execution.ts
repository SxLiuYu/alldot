/**
 * 可注入执行器与统一治理壳。适配器只负责桌面/浏览器/HTTP 的实际动作；
 * 六档判定、审批、快照、单例锁、steps/events 全部留在 dot-core。
 */

import { isAbsolute, relative, resolve } from "node:path";

import { judgeTier } from "../gate/judge.ts";
import type { GateInput, TierVerdict } from "../gate/types.ts";
import {
  appendEvent,
  beginStep,
  computeSubjectKey,
  endStep,
  findOpenApprovalBySubjectKey,
  getApproval,
  getTask,
  listApprovals,
  putArtifact,
  recordSpend,
  setTaskState,
  type ApprovalRow,
  type LedgerDb,
  type StepRow,
  type TaskRow,
} from "../ledger/index.ts";
import { snapshotPath, type SnapshotDeps } from "../hands/snapshot.ts";
import { acquireHandLock, type HandLockOptions } from "../hands/singleton.ts";
import { workspaceFromDeclared } from "../context/anchor.ts";
import {
  ApprovalService,
  HUMAN_HANDOFF_QUESTION,
  renderHumanHandoffCard,
  type ApprovalCard,
} from "./approval-service.ts";
import { clampAutoApproveTier } from "./live-config.ts";

export interface AdapterRequest {
  taskId: string;
  milestoneId: string | null;
  sessionKey: string | null;
  tool: string;
  action: string;
  args: Record<string, unknown>;
  target: string | null;
  workspace: string | null;
  externalCallId?: string | null;
  /** 子进程执行超时（毫秒）；由调用方传入，适配器决定是否遵守。 */
  timeoutMs?: number;
  /** 累计 stdout+stderr 上限（字节）；超过则终止子进程并返回 output_too_large。 */
  maxOutputBytes?: number;
}

export interface AdapterResult {
  ok: boolean;
  text: string;
  data?: unknown;
  error?: string | null;
  spend?: { inputTokens?: number; outputTokens?: number; model?: string; id?: string } | null;
}

export interface ExecutionAdapter {
  readonly name: string;
  execute(request: AdapterRequest): Promise<AdapterResult>;
}

export interface GovernedCall extends Omit<GateInput, "args"> {
  taskId: string;
  milestoneId?: string | null;
  sessionKey?: string | null;
  parentId?: string | null;
  runEpoch?: number;
  args?: unknown;
  subjectParams?: unknown;
  externalCallId?: string | null;
  approvalWaitMs?: number;
  /** PreToolUse 先只询问，不建单；把建单/等待留给 PermissionRequest。 */
  deferApproval?: boolean;
  /** 仅由 dot-core 协议层在完成声明范围核对后提供，执行器/适配器不能自带判定。 */
  verdictOverride?: TierVerdict;
  /** 第 2 档快照目标；不传则从 path/file_path/target 推断。 */
  snapshotTarget?: string | null;
  workerId?: string | null;
  /** 执行超时与输出上限，透传给适配器；不进闸门判定。 */
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export type AuthorizationDecision =
  | "allow"
  | "snapshot"
  | "ask"
  | "approved"
  | "auto_approved"
  | "denied"
  | "human"
  | "pending"
  | "rejected"
  | "already_executed"
  | "busy"
  | "error";

export interface Authorization {
  allowed: boolean;
  decision: AuthorizationDecision;
  verdict: TierVerdict;
  task: TaskRow;
  stepId: string | null;
  approvalId: string | null;
  snapshotId: string | null;
  reason: string;
  card?: ApprovalCard;
  release?: () => void;
}

export interface ExecutionResult extends AdapterResult {
  ok: boolean;
  executed: boolean;
  decision: AuthorizationDecision;
  tier: number;
  rule: string;
  stepId: string | null;
  approvalId: string | null;
  snapshotId: string | null;
  authorization: Authorization;
}

export interface GovernedExecutorOptions {
  adapters?: Record<string, ExecutionAdapter>;
  snapshotsRoot: string;
  approvalService?: ApprovalService;
  now?: () => Date;
  workerId?: string;
  /** 自动同意上限的实时 getter（接 runtime/live-config.ts 的 createLiveAutoApproveMaxTier）；
   *  不给 = 0（每次问，fail-closed）。取值 clamp 0..4，5/6 档永不自动同意。 */
  autoApproveMaxTier?: () => number;
}

function asArgs(args: unknown): Record<string, unknown> {
  return args !== null && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};
}

function firstPath(call: GovernedCall, args: Record<string, unknown>): string | null {
  if (typeof call.target === "string" && call.target !== "") return call.target;
  for (const key of ["path", "file_path", "filePath", "target", "destination", "dest"]) {
    const value = args[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

/** ask 请示卡的标题说人话（真机投诉：卡片只剩「需要人工决定」没法审）：
 * 「要执行：<命令前 80 字>」「要写文件：<路径>」，不用内部工具名当标题。 */
export function humanAskTitle(call: GovernedCall, args: Record<string, unknown>): string {
  const command = [call.command, args["command"], args["cmd"]].find(
    (x) => typeof x === "string" && x.trim() !== "",
  ) as string | undefined;
  if (command !== undefined) return `要执行：${command.trim().replace(/\s+/g, " ").slice(0, 80)}`;
  const target = firstPath(call, args);
  const action = String(call.action ?? "").toLowerCase();
  if (target !== null && /(write|edit|create|delete|save|append|mkdir|touch|move|copy|rename)/.test(action)) {
    return `要写文件：${target}`;
  }
  if (target !== null && /(read|glob|grep|list|view)/.test(action)) return `要读文件：${target}`;
  return `要执行：${target ?? (action !== "" ? action : "这一步")}`;
}

/** ask 请示卡：title 说人话，question 带判档事由（不再回退成「需要人工决定」）。 */
function askCardFor(
  task: TaskRow,
  call: GovernedCall,
  args: Record<string, unknown>,
  verdict: TierVerdict,
): ApprovalCard {
  const target = firstPath(call, args);
  return {
    title: humanAskTitle(call, args),
    question: `允许这一步吗：${verdict.reason}`,
    options: ["同意", "拒绝"],
    detail:
      `${task.intent}\n工具：${call.tool}${call.action ? `/${call.action}` : ""}` +
      `${target !== null ? `\n目标：${target}` : ""}\n判档：第 ${verdict.tier} 档（${verdict.rule}）`,
  };
}

function resolveWorkspace(task: TaskRow, call: GovernedCall): string | null {
  if (call.workspace) return resolve(call.workspace);
  const declared = workspaceFromDeclared(task);
  return declared ? resolve(declared) : null;
}

function resolveSnapshotSource(call: GovernedCall, workspace: string | null, target: string | null): string | null {
  const raw = call.snapshotTarget ?? target;
  if (raw === null || raw === "") return workspace;
  if (isAbsolute(raw)) return resolve(raw);
  if (workspace === null) return null;
  return resolve(workspace, raw);
}

export class GovernedExecutor {
  private readonly db: LedgerDb;
  private readonly opts: GovernedExecutorOptions;
  readonly approvals: ApprovalService;
  private readonly adapters = new Map<string, ExecutionAdapter>();
  private readonly leases = new Map<string, Authorization>();
  private readonly workerId: string;

  constructor(
    db: LedgerDb,
    opts: GovernedExecutorOptions,
  ) {
    this.db = db;
    this.opts = opts;
    this.approvals = opts.approvalService ?? new ApprovalService(db);
    this.workerId = opts.workerId ?? "runtime-executor";
    for (const [name, adapter] of Object.entries(opts.adapters ?? {})) this.adapters.set(name, adapter);
  }

  registerAdapter(adapter: ExecutionAdapter, names?: string[]): void {
    this.adapters.set(adapter.name, adapter);
    for (const name of names ?? []) this.adapters.set(name, adapter);
  }

  private gateInput(call: GovernedCall): GateInput {
    const {
      taskId: _taskId,
      milestoneId: _milestoneId,
      sessionKey: _sessionKey,
      parentId: _parentId,
      runEpoch: _runEpoch,
      subjectParams: _subjectParams,
      externalCallId: _externalCallId,
      approvalWaitMs: _approvalWaitMs,
      deferApproval: _deferApproval,
      verdictOverride: _verdictOverride,
      snapshotTarget: _snapshotTarget,
      workerId: _workerId,
      timeoutMs: _timeoutMs,
      maxOutputBytes: _maxOutputBytes,
      ...rest
    } = call;
    return rest as GateInput;
  }

  private decisionEvent(taskId: string, call: GovernedCall, verdict: TierVerdict, decision: string, extra: Record<string, unknown> = {}): void {
    appendEvent(this.db, {
      task_id: taskId,
      type: "tool_decision",
      payload: {
        external_call_id: call.externalCallId ?? null,
        tool: call.tool,
        action: call.action ?? null,
        tier: verdict.tier,
        rule: verdict.rule,
        decision,
        reason: verdict.reason,
        ...extra,
      },
    });
  }

  private startStep(task: TaskRow, call: GovernedCall, verdict: TierVerdict, subjectKey: string): StepRow {
    return beginStep(this.db, {
      task_id: task.id,
      milestone_id: call.milestoneId ?? task.milestone_id,
      run_epoch: call.runEpoch ?? task.run_epoch,
      kind: "tool",
      tool: call.tool,
      parent_id: call.parentId ?? null,
      subject_key: subjectKey,
      side_effect: verdict.sideEffect,
      tier: verdict.tier,
      session_key: call.sessionKey ?? null,
      worker_id: call.workerId ?? this.workerId,
    });
  }

  private finishWithoutExecution(
    task: TaskRow,
    call: GovernedCall,
    verdict: TierVerdict,
    subjectKey: string,
    status: "failed" | "skipped",
    error: string,
  ): string | null {
    if (["done", "failed", "cancelled"].includes(task.state)) return null;
    try {
      const step = this.startStep(task, call, verdict, subjectKey);
      endStep(this.db, step.id, { status, error });
      return step.id;
    } catch {
      return null;
    }
  }

  async authorize(call: GovernedCall): Promise<Authorization> {
    const task = getTask(this.db, call.taskId);
    if (task === null) throw new Error(`task_not_found: ${call.taskId}`);
    const verdict = call.verdictOverride ?? judgeTier(this.gateInput(call));
    const args = asArgs(call.args);
    const subjectKey = computeSubjectKey(
      task.id,
      call.tool,
      call.subjectParams ?? { action: call.action ?? null, args },
    );
    const base = {
      allowed: false,
      verdict,
      task,
      snapshotId: null,
    } as const;

    // 预算不再拦工具（2026-12-09 用户拍板「不设置预算」）。这里原来有一道
    // 「paused + budget_exhausted 就拒」，现在 recordSpend 不再置这个状态；
    // 留着只会让手工改过 state_reason 的老任务莫名被拒。

    if (verdict.tier === 6 || verdict.handling === "deny") {
      this.decisionEvent(task.id, call, verdict, "rejected");
      const stepId = this.finishWithoutExecution(task, call, verdict, subjectKey, "failed", `rejected: ${verdict.rule}`);
      return {
        ...base,
        decision: "denied",
        stepId,
        approvalId: null,
        reason: `拒绝执行：${verdict.reason}（规则 ${verdict.rule}）`,
      };
    }

    if (verdict.tier === 5 || verdict.handling === "human") {
      const card = renderHumanHandoffCard({
        taskIntent: task.intent,
        tool: call.tool,
        action: call.action,
        reason: verdict.reason,
      });
      const stepId = this.finishWithoutExecution(task, call, verdict, subjectKey, "skipped", HUMAN_HANDOFF_QUESTION);
      const requested = await this.approvals.request({
        taskId: task.id,
        stepId,
        kind: "handoff",
        tier: 5,
        tool: call.tool,
        args,
        subjectKey,
        title: card.title,
        card,
        waitMs: 0,
      });
      setTaskState(this.db, task.id, "awaiting_approval", {
        reason: "等待本人接管",
        blocked_on: { type: "human", reason: HUMAN_HANDOFF_QUESTION, approval_ids: [requested.approval.id], step_ids: stepId ? [stepId] : [] },
        expect: ["queued", "running", "awaiting_approval", "paused"],
      });
      this.decisionEvent(task.id, call, verdict, "human", { approval_id: requested.approval.id, card });
      return {
        ...base,
        decision: "human",
        stepId,
        approvalId: requested.approval.id,
        card,
        reason: `${HUMAN_HANDOFF_QUESTION}：${verdict.reason}`,
      };
    }

    // 自动同意（口径对齐 hands/hand.ts）：ask 档且 tier ≤ auto_approve_max_tier 时不再逐条
    // 弹卡，直接放行，仍落 tool_decision(auto_approved) 与步骤记账。上限取构造时给的实时
    // getter（runtime/live-config.ts，改 config.json 最多 20 秒生效），clamp 0..4；5/6 档
    // 在上面已拦。四类敏感数据（verdict.dataClass）不吃自动同意——本地工人那边即使自动同意
    // 开到 4 档也必须出卡（hand.ts 的 forcedAlways 同款）。
    let approvalId: string | null = null;
    let autoApproved = false;
    if (verdict.handling === "ask") {
      const autoMax = clampAutoApproveTier(this.opts.autoApproveMaxTier?.() ?? 0);
      if (verdict.dataClass === undefined && verdict.tier < 5 && verdict.tier <= autoMax) {
        autoApproved = true;
      }
    }
    if (verdict.handling === "ask" && !autoApproved) {
      const askCard = askCardFor(task, call, args, verdict);
      const latest = listApprovals(this.db, { task_id: task.id, limit: 200 }).find((row) => row.subject_key === subjectKey);
      const open = findOpenApprovalBySubjectKey(this.db, subjectKey) ?? (latest?.status === "approved" || latest?.status === "executing" ? latest : null);
      if (call.deferApproval === true && (open === null || open.status === "pending")) {
        this.decisionEvent(task.id, call, verdict, "ask", { deferred_to: "PermissionRequest" });
        return { ...base, decision: "ask", stepId: null, approvalId: open?.id ?? null, reason: verdict.reason };
      }
      if (open?.status === "executing") {
        return { ...base, decision: "already_executed", stepId: null, approvalId: open.id, reason: "同一审批正在执行，拒绝重复执行" };
      }
      if (open?.status === "approved") {
        if (!this.approvals.claim(open.id)) {
          return { ...base, decision: "already_executed", stepId: null, approvalId: open.id, reason: "审批已被其他执行者消费" };
        }
        approvalId = open.id;
      } else if (open?.status === "pending") {
        const requested = await this.approvals.request({
          taskId: task.id,
          stepId: null,
          tier: verdict.tier,
          tool: call.tool,
          args,
          subjectKey,
          title: askCard.title,
          card: askCard,
          waitMs: call.approvalWaitMs,
        });
        if (requested.status !== "approved" || !this.approvals.claim(requested.approval.id)) {
          this.decisionEvent(task.id, call, verdict, "pending", { approval_id: requested.approval.id });
          return {
            ...base,
            decision: requested.status === "pending" ? "pending" : "rejected",
            stepId: null,
            approvalId: requested.approval.id,
            reason: requested.status === "pending" ? `等批准 #${requested.approval.id}` : `审批状态 ${requested.status}`,
          };
        }
        approvalId = requested.approval.id;
      } else if (
        latest !== undefined &&
        ["rejected", "expired", "revoked", "executed", "failed"].includes(latest.status) &&
        // 孤儿 executing 单被扫描关成 failed 时，副作用未知且旧单已不占部分唯一索引，
        // 同一动作必须能重新出单；其他终态仍按「同一动作只批一次」拒绝。
        !(latest.status === "failed" && (latest.decision_note ?? "").startsWith("orphaned_execution:"))
      ) {
        return { ...base, decision: "rejected", stepId: null, approvalId: latest.id, reason: `同一动作已有终态审批 ${latest.status}` };
      } else {
        const requested = await this.approvals.request({
          taskId: task.id,
          stepId: null,
          tier: verdict.tier,
          tool: call.tool,
          args,
          subjectKey,
          title: askCard.title,
          card: askCard,
          waitMs: call.approvalWaitMs,
        });
        if (requested.status !== "approved" || !this.approvals.claim(requested.approval.id)) {
          return {
            ...base,
            decision: requested.status === "pending" ? "pending" : "rejected",
            stepId: null,
            approvalId: requested.approval.id,
            reason: requested.status === "pending" ? `等批准 #${requested.approval.id}` : `审批状态 ${requested.status}`,
          };
        }
        approvalId = requested.approval.id;
      }
    }

    const workspace = resolveWorkspace(task, call);
    const target = firstPath(call, args);
    let lockRelease: (() => void) | undefined;
    if (call.tool === "logged_browser" || call.tool === "clean_browser" || call.tool === "browser") {
      const resource = call.tool === "clean_browser" ? "browser:clean" : "browser:logged";
      const lock = acquireHandLock({
        db: this.db,
        resource,
        taskId: task.id,
        workerId: call.workerId ?? this.workerId,
        ttlMs: 60_000,
      } satisfies HandLockOptions);
      if (!lock.ok) {
        if (approvalId) this.approvals.finish(approvalId, false);
        return { ...base, decision: "busy", stepId: null, approvalId, reason: lock.detail };
      }
      lockRelease = lock.release;
    }

    let step: StepRow;
    try {
      step = this.startStep(task, call, verdict, subjectKey);
    } catch (error) {
      lockRelease?.();
      if (approvalId) this.approvals.finish(approvalId, false);
      throw error;
    }

    let snapshotId: string | null = null;
    if (verdict.handling === "snapshot") {
      const source = resolveSnapshotSource(call, workspace, target);
      if (source === null) {
        const error = "第 2 档缺少可核验的工作区/快照目标，拒绝执行";
        endStep(this.db, step.id, { status: "failed", error });
        lockRelease?.();
        if (approvalId) this.approvals.finish(approvalId, false);
        return { ...base, decision: "error", stepId: step.id, approvalId, reason: error };
      }
      try {
        const snapshot = snapshotPath(
          { db: this.db, snapshotsRoot: this.opts.snapshotsRoot, now: this.opts.now } satisfies SnapshotDeps,
          {
            taskId: task.id,
            milestoneId: call.milestoneId ?? task.milestone_id,
            sourcePath: source,
            label: target ? target.replace(/^[A-Za-z]:[\\/]/, "").replace(/^\/+/, "") : "workspace",
          },
        );
        snapshotId = snapshot.id;
      } catch (error) {
        const message = `快照失败，动作未执行：${(error as Error).message}`;
        endStep(this.db, step.id, { status: "failed", error: message });
        lockRelease?.();
        if (approvalId) this.approvals.finish(approvalId, false);
        return { ...base, decision: "error", stepId: step.id, approvalId, reason: message };
      }
    }

    this.decisionEvent(task.id, call, verdict, approvalId ? "approved" : autoApproved ? "auto_approved" : verdict.handling, {
      step_id: step.id,
      approval_id: approvalId,
      snapshot_id: snapshotId,
    });
    const authorization: Authorization = {
      allowed: true,
      decision: approvalId ? "approved" : autoApproved ? "auto_approved" : verdict.handling === "snapshot" ? "snapshot" : "allow",
      verdict,
      task,
      stepId: step.id,
      approvalId,
      snapshotId,
      reason: verdict.reason,
      release: lockRelease,
    };
    if (call.externalCallId) this.leases.set(call.externalCallId, authorization);
    return authorization;
  }

  /** 外部进程在 PostToolUse 时收尾；重复调用不会重复结束步骤或消费审批。 */
  complete(authorization: Authorization, result: AdapterResult): ExecutionResult {
    const stepId = authorization.stepId;
    if (stepId) {
      const artifact = putArtifact(this.db, JSON.stringify(result));
      endStep(this.db, stepId, {
        status: result.ok ? "succeeded" : "failed",
        result_ref: artifact.hash,
        result_hash: artifact.hash,
        error: result.ok ? null : result.error ?? result.text,
      });
    }
    if (authorization.approvalId) this.approvals.finish(authorization.approvalId, result.ok);
    authorization.release?.();
    if (authorization.stepId) {
      const step = this.db.prepare("SELECT status FROM steps WHERE id = ?").get(authorization.stepId) as { status?: string } | undefined;
      if (step?.status === "succeeded" && result.spend) {
        const spend = result.spend;
        recordSpend(this.db, {
          id: spend.id,
          task_id: authorization.task.id,
          worker_id: this.workerId,
          model: spend.model ?? null,
          input_tokens: spend.inputTokens ?? 0,
          output_tokens: spend.outputTokens ?? 0,
        });
      }
    }
    if (authorization.stepId) this.leases.delete(authorization.stepId);
    return {
      ...result,
      executed: true,
      decision: authorization.decision,
      tier: authorization.verdict.tier,
      rule: authorization.verdict.rule,
      stepId,
      approvalId: authorization.approvalId,
      snapshotId: authorization.snapshotId,
      authorization,
    };
  }

  async execute(call: GovernedCall): Promise<ExecutionResult> {
    if (call.externalCallId) {
      const existing = this.leases.get(call.externalCallId);
      if (existing !== undefined) {
        return {
          ok: true,
          executed: false,
          text: "同一外部调用已在执行，未重复执行",
          decision: "already_executed",
          tier: existing.verdict.tier,
          rule: existing.verdict.rule,
          stepId: existing.stepId,
          approvalId: existing.approvalId,
          snapshotId: existing.snapshotId,
          authorization: existing,
        };
      }
    }
    const authorization = await this.authorize(call);
    if (!authorization.allowed) {
      return {
        ok: false,
        executed: false,
        text: authorization.reason,
        error: authorization.reason,
        decision: authorization.decision,
        tier: authorization.verdict.tier,
        rule: authorization.verdict.rule,
        stepId: authorization.stepId,
        approvalId: authorization.approvalId,
        snapshotId: authorization.snapshotId,
        authorization,
      };
    }
    const adapter = this.adapters.get(call.tool);
    if (!adapter) {
      const result = { ok: false, text: `没有注册执行适配器：${call.tool}`, error: "adapter_missing" };
      return this.complete(authorization, result);
    }
    try {
      const result = await adapter.execute({
        taskId: authorization.task.id,
        milestoneId: call.milestoneId ?? authorization.task.milestone_id,
        sessionKey: call.sessionKey ?? null,
        tool: call.tool,
        action: call.action ?? "execute",
        args: asArgs(call.args),
        target: firstPath(call, asArgs(call.args)),
        workspace: resolveWorkspace(authorization.task, call),
        externalCallId: call.externalCallId,
        timeoutMs: call.timeoutMs,
        maxOutputBytes: call.maxOutputBytes,
      });
      return this.complete(authorization, result);
    } catch (error) {
      const result = { ok: false, text: `执行器异常：${(error as Error).message}`, error: (error as Error).message };
      return this.complete(authorization, result);
    }
  }

  getApproval(id: string): ApprovalRow | null {
    return getApproval(this.db, id);
  }

  hasLease(callId: string): boolean {
    return this.leases.has(callId);
  }

  forgetLease(callId: string): void {
    this.leases.delete(callId);
  }
}

/** 供文件类适配器判断目标是否真的在工作区；不存在的路径也按词法围栏检查。 */
export function pathInsideWorkspace(workspace: string | null, target: string | null): boolean {
  if (!workspace || !target) return false;
  const root = resolve(workspace);
  const abs = isAbsolute(target) ? resolve(target) : resolve(root, target);
  const rel = relative(root, abs);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel));
}
