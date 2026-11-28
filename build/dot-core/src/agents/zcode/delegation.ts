/** 里程碑委派契约、ZCode/本地同构收尾与审批后续跑。 */

import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import {
  appendEvent,
  beginStep,
  computeSubjectKey,
  endStep,
  findSucceededStepBySubjectKey,
  getApproval,
  getMilestone,
  getTask,
  listApprovals,
  listSteps,
  putArtifact,
  recordSpend,
  updateMilestone,
  type LedgerDb,
  type StepRow,
} from "../../ledger/index.ts";
import type { ExecutionResult, GovernedExecutor } from "../../runtime/execution.ts";
import { ProcessExecutionAdapter } from "../../runtime/process-adapter.ts";
import { LocalFileAdapter } from "../../runtime/fake-adapters.ts";
import type { ZCodeBridge } from "./bridge.ts";
import { ZCodeProcessManager, type ZCodeRunResult } from "./runner.ts";
import type {
  DelegationContract,
  DelegationResult,
  ZCodeCapability,
  ZCodeStructuredFinish,
} from "./types.ts";

const SUMMARY_LIMIT = 300;

export interface LocalAgentContext {
  contract: DelegationContract;
  sessionKey: string;
  execute: (action: NonNullable<DelegationContract["localActions"]>[number]) => Promise<ExecutionResult>;
}

export type LocalAgent = (context: LocalAgentContext) => Promise<ZCodeStructuredFinish>;

export interface DelegationManagerOptions {
  db: LedgerDb;
  executor: GovernedExecutor;
  bridge: ZCodeBridge;
  capability: ZCodeCapability;
  runtimeDir: string;
  realHome?: string;
  hookScript: string;
  fixturePath?: string;
  localAgent?: LocalAgent;
  runner?: ZCodeProcessManager;
  logger?: (line: string) => void;
}

export interface DelegateOptions {
  prefer?: "auto" | "zcode" | "local";
  delegationId?: string;
  resume?: boolean;
  resumeSessionId?: string | null;
  fixtureScenario?: string | null;
  fixtureActionsPath?: string | null;
  fixtureStatePath?: string | null;
  timeoutMs?: number;
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel));
}

export function validateDelegationContract(db: LedgerDb, input: DelegationContract): DelegationContract {
  if (!input || typeof input !== "object") throw new Error("delegation_contract_required");
  for (const key of ["taskId", "milestoneId", "goal", "workspace"] as const) {
    if (typeof input[key] !== "string" || input[key].trim() === "") throw new Error(`delegation_contract_${key}_required`);
  }
  const task = getTask(db, input.taskId);
  if (task === null) throw new Error("task_not_found");
  const milestone = getMilestone(db, input.milestoneId);
  if (milestone === null || milestone.task_id !== input.taskId) throw new Error("milestone_not_found_or_mismatch");
  const workspace = resolve(input.workspace);
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) throw new Error("workspace_not_directory");
  if (!Array.isArray(input.allowedPaths) || input.allowedPaths.length === 0) throw new Error("allowed_paths_required");
  const allowedPaths = input.allowedPaths.map((p) => {
    if (typeof p !== "string" || p.trim() === "") throw new Error("bad_allowed_path");
    const abs = isAbsolute(p) ? resolve(p) : resolve(workspace, p);
    if (!inside(workspace, abs)) throw new Error(`allowed_path_outside_workspace: ${p}`);
    return abs;
  });
  if (!Array.isArray(input.doneWhen) || input.doneWhen.length === 0 || input.doneWhen.some((x) => typeof x !== "string" || !x.trim())) {
    throw new Error("done_when_required");
  }
  if (!input.budget || typeof input.budget !== "object") throw new Error("budget_required");
  if (!(Number(input.budget.tokens) > 0 || Number(input.budget.timeMs) > 0)) throw new Error("budget_limit_required");
  if (!Array.isArray(input.acceptanceCommands) || input.acceptanceCommands.length === 0 || input.acceptanceCommands.some((x) => typeof x !== "string" || !x.trim())) {
    throw new Error("acceptance_commands_required");
  }
  return {
    ...input,
    workspace,
    allowedPaths,
    doneWhen: [...input.doneWhen],
    acceptanceCommands: [...input.acceptanceCommands],
    skills: [...(input.skills ?? [])],
  };
}

function clipSummary(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= SUMMARY_LIMIT) return oneLine;
  return `${oneLine.slice(0, SUMMARY_LIMIT - 5)}…（已截）`;
}

function maxStepSeq(db: LedgerDb, taskId: string): number {
  const row = db.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM steps WHERE task_id = ?").get(taskId) as { n?: number };
  return Number(row?.n ?? 0);
}

function findFinishedDelegation(db: LedgerDb, taskId: string, runId: string): Record<string, unknown> | null {
  const rows = db.prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'delegation_finished' ORDER BY seq DESC LIMIT 50")
    .all(taskId) as Array<{ payload_json: string }>;
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      if (payload.run_id === runId) return payload;
    } catch { /* 链校验会报告坏行 */ }
  }
  return null;
}

export class DelegationManager {
  private readonly options: DelegationManagerOptions;
  private readonly runner: ZCodeProcessManager;
  get activeProcessCount(): number { return this.runner.activeCount; }
  private readonly active = new Map<string, {
    contract: DelegationContract;
    sessionId: string | null;
    path: "zcode" | "local";
    options: DelegateOptions;
    delegationId: string;
  }>();

  constructor(options: DelegationManagerOptions) {
    this.options = options;
    this.runner = options.runner ?? new ZCodeProcessManager();
    options.executor.registerAdapter(new ProcessExecutionAdapter());
    const files = new LocalFileAdapter();
    options.executor.registerAdapter(files, ["read"]);
  }

  async delegate(input: DelegationContract, options: DelegateOptions = {}): Promise<DelegationResult> {
    const contract = validateDelegationContract(this.options.db, input);
    const task = getTask(this.options.db, contract.taskId);
    if (task === null) throw new Error("task_not_found");
    if (["done", "failed", "cancelled"].includes(task.state)) throw new Error(`task_terminal:${task.state}`);
    if (task.state === "queued") {
      this.options.db.prepare("UPDATE tasks SET state = 'running', updated_at = ? WHERE id = ? AND state = 'queued'")
        .run(new Date().toISOString(), task.id);
    }
    const milestone = getMilestone(this.options.db, contract.milestoneId);
    if (milestone?.state === "pending") updateMilestone(this.options.db, contract.milestoneId, { state: "active" });
    const beforeSeq = maxStepSeq(this.options.db, contract.taskId);
    const runId = options.delegationId ?? `del_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    if (options.resume === true && options.delegationId) {
      const prior = findFinishedDelegation(this.options.db, contract.taskId, runId);
      if (prior?.ok === true) {
        return {
          ok: true,
          path: prior.path === "local" ? "local" : "zcode",
          taskId: contract.taskId,
          milestoneId: contract.milestoneId,
          sessionId: typeof prior.session_id === "string" ? prior.session_id : null,
          runId,
          summary: String(prior.summary ?? ""),
          files: Array.isArray(prior.files) ? prior.files.filter((x): x is string => typeof x === "string") : [],
          tests: Array.isArray(prior.tests) ? prior.tests as DelegationResult["tests"] : [],
          cost: prior.cost as DelegationResult["cost"] ?? { tokens: 0, amount: 0 },
          stepIds: Array.isArray(prior.step_ids) ? prior.step_ids.filter((x): x is string => typeof x === "string") : [],
          timedOut: false,
          error: null,
          reused: true,
        };
      }
    }
    const prefer = options.prefer ?? "auto";
    const useZcode = prefer !== "local" && (prefer === "zcode" || this.options.capability.available);
    const sessionKey = contract.sessionKey ?? `task:${contract.taskId}`;

    appendEvent(this.options.db, {
      task_id: contract.taskId,
      type: "delegation_started",
      payload: { run_id: runId, path: useZcode ? "zcode" : "local", contract },
    });

    let result: DelegationResult;
    if (useZcode) {
      result = await this.runZcode(contract, options, runId, beforeSeq, sessionKey);
      const noNewSteps = maxStepSeq(this.options.db, contract.taskId) === beforeSeq;
      const waitingApproval = getTask(this.options.db, contract.taskId)?.state === "awaiting_approval";
      if (!result.ok && noNewSteps && !waitingApproval && prefer === "auto") {
        this.options.logger?.(`ZCode 未能启动，降级本地子助手：${result.error ?? "unknown"}`);
        appendEvent(this.options.db, {
          task_id: contract.taskId,
          type: "zcode_fallback",
          payload: { run_id: runId, reason: result.error, to: "local" },
        });
        result = await this.runLocal(contract, options, runId, beforeSeq, sessionKey);
      }
    } else {
      result = await this.runLocal(contract, options, runId, beforeSeq, sessionKey);
    }
    return result;
  }

  private recordSkills(contract: DelegationContract, sessionKey: string, epoch: number): void {
    for (const name of contract.skills ?? []) {
      const source = resolve(this.options.realHome ?? process.env.HOME ?? "", ".zcode", "skills", name);
      const available = existsSync(source);
      const step = beginStep(this.options.db, {
        task_id: contract.taskId,
        milestone_id: contract.milestoneId,
        run_epoch: epoch,
        kind: "tool",
        tool: "zcode.skill",
        subject_key: `zcode-skill:${name}`,
        side_effect: "safe",
        tier: 1,
        session_key: sessionKey,
      });
      endStep(this.options.db, step.id, {
        status: available ? "succeeded" : "failed",
        error: available ? null : `skill_not_found:${name}`,
      });
      appendEvent(this.options.db, {
        task_id: contract.taskId,
        type: "zcode_skill_selected",
        payload: { skill: name, source, available, copied: false },
      });
    }
  }

  private async runZcode(
    contract: DelegationContract,
    options: DelegateOptions,
    runId: string,
    beforeSeq: number,
    sessionKey: string,
  ): Promise<DelegationResult> {
    const task = getTask(this.options.db, contract.taskId);
    if (task === null) throw new Error("task_not_found");
    this.recordSkills(contract, sessionKey, task.run_epoch);
    const registered = this.options.bridge.registerRun(contract, {
      runId,
      sessionId: options.resumeSessionId ?? null,
      epoch: task.run_epoch,
      workerId: `zcode:${runId}`,
    });
    this.active.set(contract.taskId, {
      contract,
      sessionId: options.resumeSessionId ?? null,
      path: "zcode",
      options,
      delegationId: runId,
    });
    let run: ZCodeRunResult;
    try {
      run = await this.runner.run({
        db: this.options.db,
        bridge: this.options.bridge,
        capability: this.options.capability,
        contract,
        registered,
        epoch: task.run_epoch,
        runtimeDir: this.options.runtimeDir,
        hookScript: this.options.hookScript,
        fixturePath: this.options.fixturePath,
        realHome: this.options.realHome,
        resumeSessionId: options.resumeSessionId,
        timeoutMs: options.timeoutMs,
        fixtureScenario: options.fixtureScenario,
        fixtureStatePath: options.fixtureStatePath,
        env: options.fixtureActionsPath ? { ZCODE_FIXTURE_ACTIONS: options.fixtureActionsPath } : undefined,
        onSession: (sessionId) => {
          const active = this.active.get(contract.taskId);
          if (active) active.sessionId = sessionId;
        },
      });
    } catch (error) {
      return this.failureResult(contract, runId, options.resumeSessionId ?? null, beforeSeq, `ZCode 启动失败：${(error as Error).message}`);
    }

    if (!run.ok || run.structured === null) {
      const error = run.error ?? "ZCode 缺少结构化收尾 JSON";
      return this.failureResult(contract, runId, run.sessionId, beforeSeq, error, run);
    }
    return this.finish(contract, runId, run.sessionId, beforeSeq, run.structured, {
      path: "zcode",
      ok: true,
      timedOut: run.timedOut,
      error: null,
      rawEvents: run.events,
      usageTokens: run.usage?.totalTokens ?? run.structured.cost.tokens,
    }, sessionKey);
  }

  private async runLocal(
    contract: DelegationContract,
    options: DelegateOptions,
    runId: string,
    beforeSeq: number,
    sessionKey: string,
  ): Promise<DelegationResult> {
    const task = getTask(this.options.db, contract.taskId);
    if (task === null) throw new Error("task_not_found");
    this.active.set(contract.taskId, { contract, sessionId: null, path: "local", options, delegationId: runId });
    const executed: ExecutionResult[] = [];
    const resume = options.resume === true || options.resumeSessionId != null;
    const execute = async (action: NonNullable<DelegationContract["localActions"]>[number]): Promise<ExecutionResult> => {
      const tool = action.tool === "write" ? "files" : action.tool;
      const actionName = action.action ?? (action.tool === "write" ? "write" : undefined);
      const args = action.args ?? {};
      const subjectKey = computeSubjectKey(task.id, tool, { action: actionName ?? null, args });
      if (resume) {
        const prior = findSucceededStepBySubjectKey(this.options.db, task.id, subjectKey);
        if (prior !== null) {
          const skipped = beginStep(this.options.db, {
            task_id: task.id,
            milestone_id: contract.milestoneId,
            run_epoch: task.run_epoch,
            kind: "tool",
            tool,
            parent_id: `local-subagent:${runId}`,
            subject_key: subjectKey,
            side_effect: "safe",
            tier: 1,
            session_key: sessionKey,
            worker_id: `local-subagent:${runId}`,
          });
          const note = `续跑：同一步已成功（seq ${prior.seq}），未重做`;
          endStep(this.options.db, skipped.id, { status: "skipped", result_ref: prior.result_ref, error: note });
          const reused: ExecutionResult = {
            ok: true,
            executed: false,
            decision: "already_executed",
            tier: prior.tier ?? 1,
            rule: "resume_subject_succeeded",
            stepId: skipped.id,
            approvalId: null,
            snapshotId: null,
            text: note,
            authorization: {
              allowed: false,
              decision: "already_executed",
              verdict: {
                tier: (prior.tier ?? 1) as 1 | 2 | 3 | 4 | 5 | 6,
                rule: "resume_subject_succeeded",
                reason: note,
                handling: "allow",
                sideEffect: prior.side_effect,
                judgeNeeded: false,
              },
              task,
              stepId: skipped.id,
              approvalId: null,
              snapshotId: null,
              reason: note,
            },
          };
          executed.push(reused);
          return reused;
        }
      }
      const result = await this.options.executor.execute({
        taskId: contract.taskId,
        milestoneId: contract.milestoneId,
        sessionKey,
        parentId: `local-subagent:${runId}`,
        runEpoch: task.run_epoch,
        workerId: `local-subagent:${runId}`,
        tool,
        action: actionName,
        args,
        target: action.target,
        workspace: contract.workspace,
        approvalWaitMs: 0,
      });
      executed.push(result);
      return result;
    };

    try {
      let finish: ZCodeStructuredFinish;
      if (this.options.localAgent) {
        finish = await this.options.localAgent({ contract, sessionKey, execute });
      } else {
        for (const action of contract.localActions ?? []) {
          const result = await execute(action);
          if (!result.ok) return this.failureResult(contract, runId, null, beforeSeq, result.text, undefined, "local");
        }
        finish = {
          summary: `本地子助手完成 ${executed.length} 个动作`,
          files: executed.map((r) => String((r as ExecutionResult & { data?: unknown }).data ?? "")).filter(Boolean),
          tests: [],
          cost: { tokens: 0, amount: 0 },
        };
      }
      return this.finish(contract, runId, null, beforeSeq, finish, {
        path: "local",
        ok: true,
        timedOut: false,
        error: null,
        rawEvents: [],
        usageTokens: finish.cost.tokens,
      }, sessionKey);
    } catch (error) {
      return this.failureResult(contract, runId, null, beforeSeq, `本地子助手失败：${(error as Error).message}`, undefined, "local");
    }
  }

  private async runAcceptance(contract: DelegationContract, runId: string, sessionKey: string): Promise<{
    tests: Array<{ command: string; ok: boolean; output?: string }>;
    stepIds: string[];
    ok: boolean;
  }> {
    const tests: Array<{ command: string; ok: boolean; output?: string }> = [];
    const stepIds: string[] = [];
    let ok = true;
    for (let index = 0; index < contract.acceptanceCommands.length; index += 1) {
      const command = contract.acceptanceCommands[index] as string;
      const result = await this.options.executor.execute({
        taskId: contract.taskId,
        milestoneId: contract.milestoneId,
        sessionKey,
        runEpoch: getTask(this.options.db, contract.taskId)?.run_epoch,
        workerId: `acceptance:${runId}`,
        tool: "exec",
        action: "exec",
        args: { command },
        command,
        workspace: contract.workspace,
        inWorkspace: true,
        externalCallId: `acceptance:${runId}:${index}`,
        approvalWaitMs: 0,
      });
      if (result.stepId) stepIds.push(result.stepId);
      tests.push({ command, ok: result.ok, output: result.text.slice(0, 4000) });
      if (!result.ok) ok = false;
    }
    return { tests, stepIds, ok };
  }

  private async finish(
    contract: DelegationContract,
    runId: string,
    sessionId: string | null,
    beforeSeq: number,
    inputFinish: ZCodeStructuredFinish,
    meta: {
      path: "zcode" | "local";
      ok: boolean;
      timedOut: boolean;
      error: string | null;
      rawEvents: unknown[];
      usageTokens: number;
    },
    sessionKey: string,
  ): Promise<DelegationResult> {
    const acceptance = await this.runAcceptance(contract, runId, sessionKey);
    const ok = meta.ok && acceptance.ok;
    const tests = acceptance.tests.length > 0 ? acceptance.tests : inputFinish.tests;
    const usageTokens = Math.max(meta.usageTokens, Number(inputFinish.cost.tokens) || 0);
    if (meta.path === "local" && usageTokens > 0) {
      recordSpend(this.options.db, {
        id: `local-usage:${runId}`,
        task_id: contract.taskId,
        worker_id: `local-subagent:${runId}`,
        model: "local_subagent",
        input_tokens: usageTokens,
        output_tokens: 0,
      });
    }
    const fullFinish = {
      ...inputFinish,
      acceptance: tests,
      path: meta.path,
      runId,
      sessionId,
    };
    const artifact = putArtifact(this.options.db, JSON.stringify(fullFinish));
    const summary = clipSummary(inputFinish.summary || (ok ? "里程碑完成" : "里程碑未完成"));
    const task = getTask(this.options.db, contract.taskId);
    if (task === null) throw new Error("task_not_found");
    const finalStep = beginStep(this.options.db, {
      task_id: contract.taskId,
      milestone_id: contract.milestoneId,
      run_epoch: task.run_epoch,
      kind: "tool",
      tool: meta.path === "zcode" ? "zcode" : "local_subagent",
      subject_key: `delegation-finish:${runId}`,
      side_effect: "safe",
      tier: 1,
      session_key: sessionKey,
      worker_id: meta.path === "zcode" ? `zcode:${runId}` : `local-subagent:${runId}`,
    });
    endStep(this.options.db, finalStep.id, {
      status: ok ? "succeeded" : "failed",
      result_ref: artifact.hash,
      result_hash: artifact.hash,
      error: ok ? null : tests.filter((t) => !t.ok).map((t) => t.output).join("\n").slice(0, 2000) || meta.error,
    });
    const allSteps = listSteps(this.options.db, contract.taskId).filter((step) => step.seq > beforeSeq);
    if (ok) {
      updateMilestone(this.options.db, contract.milestoneId, { summary, state: "done", ended_at: new Date().toISOString() });
    } else {
      updateMilestone(this.options.db, contract.milestoneId, { summary: `未完成：${summary}`.slice(0, SUMMARY_LIMIT) });
    }
    appendEvent(this.options.db, {
      task_id: contract.taskId,
      type: "delegation_finished",
      payload: {
        run_id: runId,
        path: meta.path,
        ok,
        session_id: sessionId,
        summary,
        artifact_hash: artifact.hash,
        files: inputFinish.files,
        step_ids: allSteps.map((s) => s.id),
        tests,
        cost: { ...inputFinish.cost, tokens: usageTokens },
      },
    });
    return {
      ok,
      path: meta.path,
      taskId: contract.taskId,
      milestoneId: contract.milestoneId,
      sessionId,
      runId,
      summary,
      files: inputFinish.files,
      tests,
      cost: { ...inputFinish.cost, tokens: usageTokens },
      stepIds: allSteps.map((s) => s.id),
      timedOut: meta.timedOut,
      error: ok ? null : meta.error ?? "验收命令未通过",
      rawEvents: meta.rawEvents,
    };
  }

  private failureResult(
    contract: DelegationContract,
    runId: string,
    sessionId: string | null,
    beforeSeq: number,
    error: string,
    run?: ZCodeRunResult,
    path: "zcode" | "local" = "zcode",
  ): DelegationResult {
    const steps = listSteps(this.options.db, contract.taskId).filter((step) => step.seq > beforeSeq);
    appendEvent(this.options.db, {
      task_id: contract.taskId,
      type: "delegation_failed",
      payload: { run_id: runId, session_id: sessionId, error, timed_out: run?.timedOut ?? false },
    });
    return {
      ok: false,
      path,
      taskId: contract.taskId,
      milestoneId: contract.milestoneId,
      sessionId,
      runId,
      summary: "",
      files: [],
      tests: [],
      cost: { tokens: run?.usage?.totalTokens ?? 0, amount: run?.usage?.cost ?? null },
      stepIds: steps.map((s) => s.id),
      timedOut: run?.timedOut ?? false,
      error,
      rawEvents: run?.events,
    };
  }

  async resumeApproved(approvalId: string): Promise<DelegationResult | null> {
    const approval = getApproval(this.options.db, approvalId);
    if (approval === null || approval.status !== "approved" || approval.task_id === null) return null;
    const active = this.active.get(approval.task_id);
    if (!active) return null;
    return this.delegate(active.contract, {
      ...active.options,
      prefer: active.path === "zcode" ? "zcode" : "local",
      resumeSessionId: active.sessionId,
      delegationId: active.delegationId,
      resume: true,
    });
  }

  async resumeApprovedDelegations(): Promise<DelegationResult[]> {
    const rows = listApprovals(this.options.db, { status: "approved", limit: 50 });
    const results: DelegationResult[] = [];
    for (const row of rows) {
      if (row.task_id === null || !this.active.has(row.task_id)) continue;
      const result = await this.resumeApproved(row.id);
      if (result) results.push(result);
    }
    return results;
  }

  async close(): Promise<void> {
    await this.runner.closeAll();
  }
}
