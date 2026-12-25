/** 里程碑委派契约、ZCode/本地同构收尾与审批后续跑。 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

import {
  appendEvent,
  beginStep,
  computeSubjectKey,
  createMilestone,
  createTask,
  endStep,
  findSucceededStepBySubjectKey,
  getApproval,
  getMilestone,
  getTask,
  listApprovals,
  listSteps,
  migrate,
  openLedger,
  putArtifact,
  recordSpend,
  updateMilestone,
  type LedgerDb,
  type StepRow,
} from "../../ledger/index.ts";
import { GovernedExecutor, type ExecutionResult } from "../../runtime/execution.ts";
import { ProcessExecutionAdapter } from "../../runtime/process-adapter.ts";
import { LocalFileAdapter } from "../../runtime/fake-adapters.ts";
import { ApprovalService } from "../../runtime/approval-service.ts";
import { ZCodeBridge } from "./bridge.ts";
import { ZCodeProcessManager, hookConfigEffective, type ZCodeRunResult } from "./runner.ts";
import type {
  DelegationContract,
  DelegationResult,
  ZCodeCapability,
  ZCodeStructuredFinish,
} from "./types.ts";

const SUMMARY_LIMIT = 300;

/**
 * 钩子探测的结论：探针没确认钩子生效就标 hookNotEffective，让工头回 unavailable。
 * 施工单第一组验收 3/4/6：形状自检失败、eventCount<1、超时、预检异常都在此列。
 */
export interface HookProbeResult {
  /** 探针确认钩子生效：可以继续真委派。 */
  ok: boolean;
  /** 探针没确认钩子生效：工头必须回 unavailable，不许静默跑完。 */
  hookNotEffective?: boolean;
  reason?: string;
}

export interface LocalAgentContext {
  contract: DelegationContract;
  sessionKey: string;
  execute: (action: NonNullable<DelegationContract["localActions"]>[number]) => Promise<ExecutionResult>;
}

/**
 * 钩子探测的隔离沙箱。探针任务/步骤/事件/花费全部落在这套临时账本里，
 * 委派结束后整体销毁，生产账本不留一条假任务（复核价值 B1/B2、N5/N7）。
 * 测试可注入自己的沙箱以断言探针落点和清理动作。
 *
 * 工作区也隔离（价值 blocking 1）：探针 prompt 只是「请别改文件」，模型未必照做。
 * 若探针在真 contract.workspace 上跑，模型一次写动作产生的 tier-2 快照会落进
 * snapshotsRoot=临时目录，随 close() 一起删掉，用户拿不到回滚副本；写动作本身
 * 却已经落在真工作区上。现在探针工作区是临时目录，钩子判档、桥记账、快照链路
 * 全部照常走真代码，只是不碰用户文件。
 */
export interface ProbeSandbox {
  db: LedgerDb;
  bridge: ZCodeBridge;
  executor: GovernedExecutor;
  /** 探针任务 Id，沙箱内唯一；生产账本永不出现。 */
  probeTaskId: string;
  probeMilestoneId: string;
  snapshotsRoot: string;
  /** 探针专用工作区：临时目录，探针期间模型的所有动作都落在这里。 */
  probeWorkspace: string;
  /** 探针在 probeWorkspace 内允许动的范围；沿用契约的相对形状但重新落根。 */
  probeAllowedPaths: string[];
  close: () => Promise<void>;
}

export type ProbeSandboxFactory = (runId: string) => Promise<ProbeSandbox>;

/**
 * 把契约声明的范围重新落根到探针工作区：探针不需要也不允许碰真工作区的任何路径。
 * 绝对路径一律换成「探针工作区里的同名末段」，相对路径照原样 resolve 到新根。
 */
function rebaseAllowedPaths(workspace: string, allowedPaths: string[], probeWorkspace: string): string[] {
  return allowedPaths.map((p) => (isAbsolute(p) ? join(probeWorkspace, basename(p)) : resolve(probeWorkspace, p)))
    .map((abs) => (inside(probeWorkspace, abs) ? abs : probeWorkspace));
}

/**
 * 默认沙箱：在 os.tmpdir() 下建独立 SQLite 账本 + 独立 loopback 桥 + 独立 executor。
 * 桥监听 127.0.0.1:0，钩子 URL 指向它，行为与生产桥一致（同一 judge/gate/executor）。
 */
export async function createDefaultProbeSandbox(runId: string): Promise<ProbeSandbox> {
  const dir = mkdtempSync(join(tmpdir(), "charlie-zcode-probe-"));
  // 同 delegationId 重入时 runId 相同；探针 id 再带随机后缀（价值 B2），
  // 即使沙箱意外复用也不会撞 UNIQUE。
  const suffix = Math.random().toString(36).slice(2, 8);
  const db = openLedger(join(dir, "probe.db"));
  migrate(db);
  const snapshotsRoot = join(dir, "snapshots");
  // 探针工作区必须是新空目录：模型若违背 prompt 写了文件，也只落在这。
  const probeWorkspace = join(dir, "workspace");
  mkdirSync(probeWorkspace, { recursive: true });
  const executor = new GovernedExecutor(db, {
    snapshotsRoot,
    approvalService: new ApprovalService(db, { inlineWaitMs: 0 }),
    workerId: `zcode-probe:${runId}`,
  });
  executor.registerAdapter(new ProcessExecutionAdapter());
  executor.registerAdapter(new LocalFileAdapter(), ["read"]);
  const bridge = new ZCodeBridge({ db, executor, approvalWaitMs: 0 });
  await bridge.start();
  return {
    db,
    bridge,
    executor,
    probeTaskId: `task_probe_${runId}_${suffix}`,
    probeMilestoneId: `ms_probe_${runId}_${suffix}`,
    snapshotsRoot,
    probeWorkspace,
    probeAllowedPaths: [probeWorkspace],
    close: async () => {
      await bridge.close();
      try { db.close(); } catch { /* 已关就算了 */ }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清不掉不阻断 */ }
    },
  };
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
  /** 探针沙箱工厂；默认在临时账本+独立桥里跑，生产账本零残留。测试可注入断言。 */
  probeSandbox?: ProbeSandboxFactory;
  /**
   * 验收命令等批准的最长毫秒数；不传按 90000（config.approvals.inline_wait_ms 的线上实测值）。
   * 只管验收命令，local-subagent 回退路径的每次工具调用恒为 0（见 runLocal 里的注释）。
   */
  approvalWaitMs?: number;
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
  /** 真机前置探测：先跑一次必然产生 tool_decision 的良性调用，钩子没生效就拒绝委派。opt-in。 */
  probe?: boolean;
  probeTimeoutMs?: number;
  /** 负向测试用：写盘前把钩子配置改成无效形状，验证探测能拦住而不是静默跑完。 */
  corruptConfig?: (config: unknown) => void;
  /**
   * D7：usage 事件语义（「snapshot」累计快照 / 「delta」增量），透传给 runner。
   * 探针那次不传（它跑在独立沙箱账本里，不需要 live 落账）。
   */
  usageSemantics?: "snapshot" | "delta";
  /** D7：是否写运行中的 live 花费行；透传给 runner（runner 侧默认关）。 */
  liveUsage?: boolean;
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
      if (!result.ok && !result.hookNotEffective && noNewSteps && !waitingApproval && prefer === "auto") {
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

  /**
   * 真机前置探测：起一次良性 ZCode 调用，断言 bridge 真的收到钩子。
   *
   * 第 3 轮复核（价值 B1/B2、N5/N7）改为**独立临时账本沙箱**：探针任务、步骤、事件、
   * 花费全落临时库，委派结束即销毁。生产账本零条假任务，也不会再出现同 delegationId
   * 重入时 createTask 的 UNIQUE 冲突（沙箱每次新建、id 带 runId+随机后缀）。
   * 本轮（价值 blocking 2）：eventCount<1 / 超时 / 预检异常从「探测未遂继续跑」改成判
   * hookNotEffective 并让工头回 unavailable；fixture 豁免。
   */
  private async verifyHook(
    contract: DelegationContract,
    options: DelegateOptions,
    runId: string,
  ): Promise<HookProbeResult> {
    if (!options.probe || this.options.capability.runtime === "fixture") return { ok: true };
    const task = getTask(this.options.db, contract.taskId);
    if (task === null) return { ok: false, hookNotEffective: true, reason: "hook_not_effective: 探针找不到任务（task_not_found）" };

    const factory = this.options.probeSandbox ?? createDefaultProbeSandbox;
    let sandbox: ProbeSandbox;
    try {
      sandbox = await factory(runId);
    } catch (error) {
      return { ok: false, hookNotEffective: true, reason: `hook_not_effective: 探针沙箱启动失败 ${(error as Error).message}` };
    }
    try {
      const { db, bridge, probeTaskId, probeMilestoneId, probeWorkspace, probeAllowedPaths } = sandbox;
      // 探针工作区来自沙箱（临时目录），不是真契约工作区：模型违背 prompt 写文件也只落临时目录，
      // 快照随之留在沙箱内被 close() 清掉，用户文件与回滚副本都不受影响（价值 blocking 1）。
      const probePaths = probeAllowedPaths ?? rebaseAllowedPaths(contract.workspace, contract.allowedPaths, probeWorkspace);
      // 沙箱内建探针任务：id 带 runId + 随机后缀，同 delegationId 重入时不会撞 UNIQUE
      // （价值 B2）。预算不设：假任务不需要 budget 事件（N7）。
      createTask(db, {
        id: probeTaskId,
        intent: "一次性钩子自检（独立临时账本，委派结束时销毁）",
        source: "zcode-hook-probe",
        state: "running",
        declared: { workspace: probeWorkspace },
        budget_tokens: null,
      });
      createMilestone(db, {
        id: probeMilestoneId,
        task_id: probeTaskId,
        seq: 1,
        title: "钩子自检",
        done_when: "非验收用",
        state: "active",
      });
      const probeContract: DelegationContract = {
        ...contract,
        taskId: probeTaskId,
        milestoneId: probeMilestoneId,
        workspace: probeWorkspace,
        allowedPaths: probePaths,
        sessionKey: `zcode-probe:${runId}`,
      };
      const probeId = `${runId}_probe`;
      const registered = bridge.registerRun(probeContract, {
        runId: probeId,
        epoch: 0,
        workerId: `zcode:${probeId}`,
      });
      let configWritten: unknown = null;
      const run = await this.runner.run({
        db,
        bridge,
        capability: this.options.capability,
        contract: probeContract,
        registered,
        epoch: 0,
        runtimeDir: this.options.runtimeDir,
        hookScript: this.options.hookScript,
        realHome: this.options.realHome,
        timeoutMs: options.probeTimeoutMs ?? 20_000,
        promptOverride: [
          "这是一次钩子自检。只执行下面一个动作，不要做别的，也不要修改任何文件：",
          '用 Bash 工具执行 `node -e "process.stdout.write(\'charlie-hook-probe\')"`。',
          "执行完直接输出：{\"summary\":\"probe\",\"files\":[],\"tests\":[],\"cost\":{\"tokens\":0}}",
        ].join("\n"),
        onConfig: (config) => {
          options.corruptConfig?.(config);
          configWritten = JSON.parse(JSON.stringify(config));
        },
      });
      const shape = hookConfigEffective(configWritten);
      if (!shape.ok) return { ok: false, hookNotEffective: true, reason: shape.reason };
      // 施工单第一组验收 3/4/6（价值 blocking 2）：eventCount<1 / 超时 / 预检异常一律判
      // hookNotEffective，让工头回 unavailable，不允许在无 charlie 钩子记账/判档下继续真委派。
      // 上两轮把它降级成「探测未遂继续跑」的理由是「模型可能合法地零工具调用」——探针 prompt
      // 已经指定了一个确定的 node -e 动作，零工具调用在这个上下文里就是钩子链路没通；分不清
      // 就按 fail-closed 走，回落到本机工人比在无闸门下跑编码任务安全。
      if (run.timedOut) {
        return {
          ok: false,
          hookNotEffective: true,
          reason: `hook_not_effective: 探针超时（${options.probeTimeoutMs ?? 20_000}ms），钩子链路未确认`,
        };
      }
      if (run.eventCount < 1) {
        return {
          ok: false,
          hookNotEffective: true,
          reason: `hook_not_effective: 探针 eventCount=${run.eventCount}（指定动作未产生钩子事件，钩子未生效或模型未调工具）`,
        };
      }
      return { ok: true };
    } catch (error) {
      // 预检异常同样 fail-closed：沙箱起不来 / 桥收不到，都不能证明钩子生效。
      return { ok: false, hookNotEffective: true, reason: `hook_not_effective: 预检异常 ${(error as Error).message}` };
    } finally {
      await sandbox.close();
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
    const probe = await this.verifyHook(contract, options, runId);
    if (!probe.ok && probe.hookNotEffective === true) {
      // 钩子没生效（形状自检失败 / eventCount<1 / 超时 / 预检异常）：工头据此回 unavailable，
      // 不静默跑完（施工单第一组验收 4，价值 blocking 2）。
      return this.failureResult(contract, runId, null, beforeSeq, probe.reason ?? "hook_not_effective", undefined, "zcode", true);
    }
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
        // D7 透传（探针那次在 verifyHook 里不传，所以沙箱账本里不写 live 行）。
        ...(options.usageSemantics === undefined ? {} : { usageSemantics: options.usageSemantics }),
        ...(options.liveUsage === undefined ? {} : { liveUsage: options.liveUsage }),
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
        // 这里**故意**是 0，不是漏写：local-subagent 回退路径的每次工具调用都不等批准。
        // 与 runAcceptance（验收命令）等 90 秒正好相反，原因是子代理一个任务要调很多次工具，
        // 每次都最多卡 90 秒，任务会被审批切成几十段、谁也说不清卡在哪一步。
        // 需要人批的动作在这里直接返回「等批准」，由上层把任务挂起或让用户看到那张卡。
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
        // 验收命令必须等批准：node -e / node --test 实测都落 4 档，
        // 原来写 0 会立刻拿到「等批准」把委派判成 failed，还在账本留一张孤儿审批单。
        // 口径与本机工人一致，取 config.approvals.inline_wait_ms（线上实测 90000）。
        approvalWaitMs: this.options.approvalWaitMs ?? 90_000,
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
    // 委派收口：注销 bridge 上的 run，晚到的钩子用旧 token 已拿不到 RunContext。
    // local 路径没注册过 run，finishRun 对未知 runId 是空操作。
    this.options.bridge.finishRun(runId);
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
    hookNotEffective = false,
  ): DelegationResult {
    // 失败也是 run 的终点：同样注销，旧 token 不能再写。
    // finishRun 对未 register 的 runId 是空操作（探针失败时真 runId 还没注册）。
    this.options.bridge.finishRun(runId);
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
      hookNotEffective,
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
