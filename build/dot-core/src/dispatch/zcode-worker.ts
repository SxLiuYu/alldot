/**
 * src/dispatch/zcode-worker.ts —— 无头 ZCode 工人壳（施工单 20261210 组 1，路线 A）。
 *
 * 把 ZCode 无头 CLI（`-p` + stream-json）接成 `SubagentRuntimeLike`：
 * 派发器一行不改，把 subagent 换成这个就行（与 local-worker 同一形状）。
 * 判定、审批、记账全部留在 dot-core（钩子桥 → GovernedExecutor），ZCode 侧没有第二本账。
 *
 * 关键事实（施工单 §1 三个实验 + 冒烟输出 20261209，本文件按它们定型）：
 * - 无头启动**必须**设 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 指向构建自带的
 *   `dist/provider/zcode-builtin.json`，否则「Bundled 与 Active ZCode Built-in Release
 *   均不可用」直接退出（冒烟 §五实测）。个人配置用 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`
 *   指向按档位生成的 per-run 文件；两个变量都在时 ZCode 走 early-return 直接采用。
 * - 审批载体是 PreToolUse 钩子内同步等待（钩子是同步 `process` 型），不是
 *   PermissionRequest——无头下 deny broker 秒胜、钩子进程根本不起（§1.2 exp2/exp2b）。
 *   拒绝理由经 `permissionDecisionReason` 原样进模型上下文（§1.3）。
 *   两段式 deferApproval 由组 2 改成 PreToolUse 直接等批。
 * - spawn 契约照冒烟：`--mode guarded`（不许 yolo）、`--output-format stream-json`、
 *   `--cwd` 工作区、每任务独立 HOME（这些由 agents/zcode/runner.ts 统一生成）。
 * - `result` 行是 stream-json 的终止符（之后不得再有业务行），runner 已按此解析。
 *
 * 模型档位（K8-3 更正）：per-run 个人 provider 配置的生成代码保留（按 `task.profile`
 * 三档 PROFILE_MODELS 复用真配置的 providerRules、只改 `config.defaultModelSelection`，
 * 生成失败 fail-closed 拒绝派单），但 **Windows 实测引擎不认 HOME/USERPROFILE/ZCODE_HOME
 * 环境变量引导、读的是真实家目录**，所以不能依赖它强制选档。路由侧因此对非 cheap 任务
 * 不再交给无头引擎（见 worker-router.ts 的认真度闸）。
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type {
  SubagentRunParamsLike,
  SubagentRunResultLike,
  SubagentRuntimeLike,
  SubagentWaitResultLike,
} from "../plugin-api.ts";
import { appendEvent, getMilestone, getTask, listSteps, type LedgerDb } from "../ledger/index.ts";
import { wrapUntrusted } from "../security/untrusted.ts";
import { workspaceFromDeclared } from "../context/anchor.ts";
import { ZCodeBridge } from "../agents/zcode/bridge.ts";
import { detectZCode } from "../agents/zcode/detect.ts";
import { ZCodeProcessManager, type ZCodeRunResult } from "../agents/zcode/runner.ts";
import type { DelegationContract, ZCodeCapability } from "../agents/zcode/types.ts";
import { GovernedExecutor } from "../runtime/execution.ts";
import { LocalFileAdapter } from "../runtime/fake-adapters.ts";
import { ProcessExecutionAdapter } from "../runtime/process-adapter.ts";
import { classifyProgress, recordProgressCheck, PROGRESS_STALL_LIMIT, type ProgressWindowStep } from "../progress/index.ts";
import { getLongTaskManager } from "../longtask/index.ts";
import { PROFILE_MODELS } from "./local-worker.ts";
import { NEEDS_INPUT_PREFIX, WORKER_CRASH_PREFIX } from "./settle.ts";

// ── 模型配置生成（施工单 §2a：按 profile 生成 per-run provider 配置）─────────

export interface GenerateProviderConfigInput {
  /** 真个人配置（默认 `<HOME>/.zcode/v2/provider_config.json`，env 可覆盖）。 */
  sourcePath: string;
  /** 生成文件写到这里（run 结束即删：副本里有明文凭据）。 */
  outPath: string;
  modelId: string;
}

export interface GeneratedProviderConfig {
  outPath: string;
  providerId: string;
  modelId: string;
  /** true = 模型不在真配置的清单里，只在生成副本里补进清单（真配置不动）。 */
  extendedModelList: boolean;
}

interface ProviderRuleLike {
  providerId: string;
  config: {
    personalModelIds?: unknown;
    modelOrder?: unknown;
    [key: string]: unknown;
  };
}

function providerConfigError(code: string, message: string): Error {
  const error = new Error(`${code}: ${message}`);
  (error as Error & { code?: string }).code = code;
  return error;
}

function ruleModels(rule: ProviderRuleLike): string[] {
  const out: string[] = [];
  for (const key of ["personalModelIds", "modelOrder"]) {
    const list = rule.config[key];
    if (Array.isArray(list)) {
      for (const item of list) if (typeof item === "string") out.push(item);
    }
  }
  return out;
}

/**
 * 解析 modelId 该绑哪个 provider。顺序固定（确定性，不乱选）：
 * 1. providerRules 里模型清单（personalModelIds/modelOrder）直接含该模型；
 * 2. modelConfigRules.providerModelRules 里该模型绑定的 provider（且在 providerRules 里）；
 * 3. providerRules 只有一个 → 绑它并在生成副本里补清单（池模型未登记的场景）。
 * 都不中就抛错，调用方 fail-closed。
 */
export function resolveProviderForModel(config: unknown, modelId: string): { providerId: string; extend: boolean } {
  const root = config as { config?: Record<string, unknown> } | null;
  const cfg = root !== null && typeof root === "object" ? root.config : undefined;
  if (cfg === undefined || cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw providerConfigError("provider_config_invalid", "缺 config 对象");
  }
  const pcr = cfg["providerConfigRules"] as { providerRules?: unknown } | undefined;
  const rawRules = Array.isArray(pcr?.providerRules) ? pcr.providerRules : [];
  const rules = rawRules.filter((rule): rule is ProviderRuleLike => {
    const record = rule as ProviderRuleLike | null;
    return (
      record !== null &&
      typeof record === "object" &&
      typeof record.providerId === "string" &&
      record.providerId !== "" &&
      typeof record.config === "object" &&
      record.config !== null
    );
  });
  if (rules.length === 0) {
    throw providerConfigError("provider_rules_missing", "providerConfigRules.providerRules 里没有可用的 provider");
  }
  const want = modelId.trim().toLowerCase();
  for (const rule of rules) {
    if (ruleModels(rule).some((model) => model.toLowerCase() === want)) {
      return { providerId: rule.providerId, extend: false };
    }
  }
  const mcr = cfg["modelConfigRules"] as { providerModelRules?: unknown } | undefined;
  const modelRules = Array.isArray(mcr?.providerModelRules) ? mcr.providerModelRules : [];
  for (const entry of modelRules) {
    const record = entry as { modelId?: unknown; providerId?: unknown } | null;
    if (record === null || typeof record?.modelId !== "string") continue;
    if (record.modelId.trim().toLowerCase() !== want) continue;
    const bound = rules.find((rule) => rule.providerId === record.providerId);
    if (bound !== undefined) return { providerId: bound.providerId, extend: true };
  }
  if (rules.length === 1) return { providerId: rules[0].providerId, extend: true };
  throw providerConfigError(
    "model_provider_unbound",
    `模型 ${modelId} 不在任何 provider 的模型清单里，provider 又不唯一，拒绝乱选`,
  );
}

/**
 * 生成 per-run 个人 provider 配置：深拷贝真配置的 providerRules（凭据原样保留），
 * 只改 `config.defaultModelSelection = { providerId, modelId }`。
 * 来源读不动、JSON 坏、模型绑不上 provider 一律抛错（fail-closed，上层拒绝派单）。
 */
export function generateProviderConfig(input: GenerateProviderConfigInput): GeneratedProviderConfig {
  let raw: string;
  try {
    raw = readFileSync(input.sourcePath, "utf8");
  } catch (error) {
    throw providerConfigError(
      "provider_config_unreadable",
      `读不到个人 provider 配置 ${input.sourcePath}：${(error as Error).message}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw providerConfigError("provider_config_invalid", `个人 provider 配置不是 JSON：${input.sourcePath}`);
  }
  const modelId = input.modelId.trim();
  const { providerId, extend } = resolveProviderForModel(parsed, modelId);
  const doc = parsed as { config: Record<string, unknown> };
  if (extend) {
    // 只补生成副本：把模型登记进该 provider 的清单；真配置一个字节都不动。
    const pcr = doc.config["providerConfigRules"] as { providerRules: ProviderRuleLike[] };
    for (const rule of pcr.providerRules) {
      if (rule.providerId !== providerId) continue;
      for (const key of ["personalModelIds", "modelOrder"]) {
        const list = Array.isArray(rule.config[key])
          ? (rule.config[key] as unknown[]).filter((item): item is string => typeof item === "string")
          : [];
        if (!list.some((model) => model.toLowerCase() === modelId.toLowerCase())) list.push(modelId);
        rule.config[key] = list;
      }
    }
  }
  doc.config["defaultModelSelection"] = { providerId, modelId };
  mkdirSync(dirname(input.outPath), { recursive: true });
  writeFileSync(input.outPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  return { outPath: input.outPath, providerId, modelId, extendedModelList: extend };
}

/** 三档 → 模型 id（与本机工人同一个来源：local-worker 的 PROFILE_MODELS）。 */
export function modelIdForProfile(profile: string | null | undefined): string {
  return PROFILE_MODELS[profile ?? "balanced"] ?? PROFILE_MODELS["balanced"];
}

// ── 无头工人运行时 ──────────────────────────────────────────────────────────

// ── 置进度监督（组 3·决策包步骤 7）────────────────────────────────────────
//
// 新工人不进 runLoop，ProgressTracker 在环打断/打回/催笔自然不发生。进度监督上移：
// 桥的钩子事件统计（statsOf）+ 查账本（steps.result_ref 有没有新产物），每拍一次；
// 停滞/打转从这里截停，借 [needs-input]/打转 通道上交，settle 落 paused/failed。
// 引擎自带的「完成」只当辅助信号（决策包步骤 8）。

/** 打转原因（与 settle 的守门同文案；桥拒第 N 次同调用后由这里上交）。 */
export function spinReasonOf(spin: { count: number; tool: string; argsPreview: string }): string {
  return `[严格打转·重复动作] 一个动作已经重复 ${spin.count} 次（${spin.tool} ${spin.argsPreview}），结果没变——判打转，停下收尾`;
}

export interface ProgressWatchdogDeps {
  db: LedgerDb;
  taskId: string;
  /** 的钩子事件统计（含在飞调用与打转判定）。 */
  stats: () => { eventCount: number; activeCalls: number; spin: { count: number; tool: string; argsPreview: string } | null };
  /** 连续几拍「钩子事件和账本步骤都没动」判停滞。默认 8（× progressPollMs）。 */
  idlePollsLimit?: number;
}

/**
 * 一拍进度审查。永不抛；返回非 null = 该停下来（原因带 [needs-input] 或打转文案）。
 * 据两路（决策包步骤 7）：
 * - 查账本：窗口里 steps.result_ref 有没有 seenRefs 之外的新产物（classifyProgress，
 *   与 ProgressTracker 判据；连续 PROGRESS_STALL_LIMIT 个窗口没新产物 = 停滞）；
 * - 子事件统计：事件数/步骤数都不动且无在飞调用 = 停滞（忙时在飞调用会豁免）。
 * 口没步骤不算没推进（只读/慢工具豁免，同 progress 块的 no_data 径）。
 */
export class ProgressWatchdog {
  private readonly seenRefs = new Set<string>();
  private lastSeq = 0;
  private stallCount = 0;
  private idlePolls = 0;
  private lastEventCount = 0;
  /** 动过（有过钩子事件/步骤/在飞调用）才开始数空转：引擎启动与首轮思考的纯静默留给 runTimeoutMs。 */
  private seenActivity = false;
  private readonly deps: ProgressWatchdogDeps;
  private readonly idlePollsLimit: number;

  constructor(deps: ProgressWatchdogDeps) {
    this.deps = deps;
    this.idlePollsLimit = Math.max(1, deps.idlePollsLimit ?? 8);
  }

  pulse(): string | null {
    const stats = this.deps.stats();
    if (stats.spin !== null) return spinReasonOf(stats.spin);

    let window: ProgressWindowStep[] = [];
    let readable = false;
    try {
      window = listSteps(this.deps.db, this.deps.taskId)
        .filter((s) => s.seq > this.lastSeq)
        .map((s) => ({ seq: s.seq, tool: s.tool, resultRef: s.result_ref }));
      readable = true;
    } catch { /* 账本读不到：本拍按无新步骤处理 */ }

    const hasNewSteps = window.length > 0;
    const hasNewEvents = stats.eventCount !== this.lastEventCount;
    this.lastEventCount = stats.eventCount;

    if (hasNewSteps || hasNewEvents || stats.activeCalls > 0) {
      this.seenActivity = true;
      this.idlePolls = 0;
    } else if (this.seenActivity) {
      this.idlePolls += 1;
      if (this.idlePolls >= this.idlePollsLimit) {
        return `${NEEDS_INPUT_PREFIX} 这一段没在推进：连续 ${this.idlePolls} 检查里钩子事件和账本步骤都没动，停下来问你`;
      }
    }

    if (!readable || !hasNewSteps) return null;

    const judgement = classifyProgress(window, this.seenRefs);
    for (const s of window) {
      const ref = (s.resultRef ?? "").trim();
      if (ref !== "") this.seenRefs.add(ref);
    }
    this.lastSeq = Math.max(this.lastSeq, window[window.length - 1]!.seq);
    recordProgressCheck(this.deps.db, {
      taskId: this.deps.taskId,
      judgement,
      stallCount: this.stallCount,
    });
    if (judgement.verdict === "advancing") {
      this.stallCount = 0;
      return null;
    }
    if (judgement.verdict === "no_data") return null;
    this.stallCount += 1;
    if (this.stallCount >= PROGRESS_STALL_LIMIT) {
      return `${NEEDS_INPUT_PREFIX} 连续 ${this.stallCount} 次审查没有新产物：${judgement.why}。这一段没在推进，停下来问你`;
    }
    return null;
  }
}

/** 程没干完的形状：非 0 退出 / 信号 / 退出码。豁免「被闸门拦下」的收尾（blocked: 续跑也过不了）。 */
function isCrashShaped(result: ZCodeRunResult, error: string): boolean {
  if (result.response.startsWith("blocked:")) return false;
  if (error.startsWith("hook_not_effective")) return false;
  return result.signal !== null || result.exitCode !== 0;
}

export interface ZCodeWorkerDeps {
  db: LedgerDb;
  /** 第 2 档快照根（GovernedExecutor 用，与工头同口径）。 */
  snapshotsRoot: string;
  /** build/tools/zcode-hook.mjs 的绝对路径。 */
  hookScript: string;
  /** 临时 home / runs / provider 副本的根，默认 ~/.allbot/dot/zcode-runtime。 */
  runtimeDir?: string;
  realHome?: string;
  /** 能力探测结果；不给就 detectZCode。测试注入 fixture 能力。 */
  capability?: ZCodeCapability;
  detect?: () => ZCodeCapability;
  /** 钩子桥等审批的毫秒；线上取 config.approvals.inline_wait_ms（默认 90000）。 */
  approvalWaitMs?: number;
  /** 自动同意上限的实时 getter（runtime/live-config.ts）；不给 = 每次问（fail-closed）。 */
  autoApproveMaxTier?: () => number;
  /** 单次无头进程的上限（runner 到点 kill 进程组）。默认 600000，对齐 session_timeout_ms。 */
  runTimeoutMs?: number;
  /** 外置进度监督的拍距（毫秒）。默认 15000；测试注入小值。 */
  progressPollMs?: number;
  /** 连续几拍「钩子事件和账本步骤都没动」判停滞（× progressPollMs）。默认 8。 */
  stallIdlePolls?: number;
  logger?: (level: "info" | "warn" | "error", message: string) => void;
  /**
   * 进程级单实例键（照 dispatcher.lockKey 的 globalThis 登记表：网关会把插件装两次，
   * 两份模块副本只有 globalThis 共享）。不给就不做单例（单元测试直接构造时用）。
   */
  lockKey?: string;
  /** 测试注入口：夹具脚本（build/tools/fixtures/zcode-fixture.mjs）与场景。 */
  fixturePath?: string | null;
  fixtureScenario?: string | null;
  /** 测试注入口：夹具状态文件路径（跨 run 保留已完成动作，kill -9 续跑验收用）。 */
  fixtureStatePath?: string | null;
  /** 覆盖三档映射（测试用）；默认 PROFILE_MODELS。 */
  modelForProfile?: (profile: string | null | undefined) => string;
  /** 生成器的来源配置路径；默认 env ZCODE_PERSONAL_PROVIDER_CONFIG_FILE 或 ~/.zcode/v2/provider_config.json。 */
  personalConfigPath?: string | null;
  /** ZCODE_BUILTIN_PROVIDER_CONFIG_FILE 的值；默认 <zcodeCjs>/provider/zcode-builtin.json。 */
  builtinConfigPath?: string | null;
  /** 验收/调试用：拿到 runner 解析完的整包结果（含 result 行解析出的 response/usage）。 */
  onRunResult?: (runId: string, result: ZCodeRunResult) => void;
}

export interface ZCodeWorkerRuntime extends SubagentRuntimeLike {
  run(params: SubagentRunParamsLike): Promise<SubagentRunResultLike>;
  waitForRun(params: { runId: string; timeoutMs?: number }): Promise<SubagentWaitResultLike>;
  cancel(params: { runId: string }): void;
  /** 停桥并注销单例登记（测试收尾用；之后再 run 会重新起桥）。 */
  close(): Promise<void>;
}

interface WorkerRun {
  promise: Promise<SubagentWaitResultLike>;
  aborted: boolean;
  manager: ZCodeProcessManager | null;
}

interface WorkerRegistry {
  entries: Map<string, ZCodeWorkerRuntime>;
}

const WORKER_REGISTRY_KEY = Symbol.for("dot-core.dispatch.zcode-worker");

function workerRegistry(): WorkerRegistry {
  const slot = globalThis as unknown as Record<symbol, WorkerRegistry | undefined>;
  const existing = slot[WORKER_REGISTRY_KEY];
  if (existing !== undefined) return existing;
  const created: WorkerRegistry = { entries: new Map() };
  slot[WORKER_REGISTRY_KEY] = created;
  return created;
}

function builtinConfigPathFor(cap: ZCodeCapability, override: string | null | undefined): string | null {
  if (typeof override === "string" && override !== "") return override;
  const cjs = cap.zcodeCjs;
  if (typeof cjs === "string" && cjs !== "") return join(dirname(cjs), "provider", "zcode-builtin.json");
  return null;
}

function personalConfigSource(override: string | null | undefined, realHome: string | undefined): string {
  if (typeof override === "string" && override !== "") return override;
  const fromEnv = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  if (typeof fromEnv === "string" && fromEnv !== "") return fromEnv;
  return join(realHome ?? homedir(), ".zcode", "v2", "provider_config.json");
}

/** 从 sessionKey（task:<id>）或消息里取任务号；取不到返回空串（local-worker 同口径）。 */
function taskIdOf(sessionKey: string | undefined, message: string): string {
  const key = typeof sessionKey === "string" ? sessionKey : "";
  const byKey = /(?:^|[:\s])task:([A-Za-z0-9_]+)/.exec(key);
  if (byKey !== null) return byKey[1] ?? "";
  const byMsg = /(?:^|[:\s])task:([A-Za-z0-9_]+)/.exec(message ?? "");
  return byMsg !== null ? byMsg[1] ?? "" : "";
}

export function createZCodeWorkerRuntime(deps: ZCodeWorkerDeps): ZCodeWorkerRuntime {
  const lockKey = typeof deps.lockKey === "string" && deps.lockKey !== "" ? deps.lockKey : null;
  if (lockKey !== null) {
    const existing = workerRegistry().entries.get(lockKey);
    if (existing !== undefined) return existing;
  }

  const log = deps.logger ?? (() => {});
  const runtimeDir = deps.runtimeDir ?? join(homedir(), ".allbot", "dot", "zcode-runtime");
  const runTimeoutMs = deps.runTimeoutMs ?? 600_000;
  const approvalWaitMs = deps.approvalWaitMs ?? 90_000;
  const runs = new Map<string, WorkerRun>();
  let bridge: ZCodeBridge | null = null;
  let bridgeStarting: Promise<ZCodeBridge> | null = null;
  let seq = 0;

  function ensureBridge(): Promise<ZCodeBridge> {
    if (bridge !== null) return Promise.resolve(bridge);
    if (bridgeStarting !== null) return bridgeStarting;
    bridgeStarting = (async () => {
      const fileHand = new LocalFileAdapter();
      const executor = new GovernedExecutor(deps.db, {
        snapshotsRoot: deps.snapshotsRoot,
        adapters: { files: fileHand, read: fileHand, exec: new ProcessExecutionAdapter() },
        workerId: "zcode-worker",
        ...(deps.autoApproveMaxTier === undefined ? {} : { autoApproveMaxTier: deps.autoApproveMaxTier }),
      });
      const created = new ZCodeBridge({
        db: deps.db,
        executor,
        approvalWaitMs,
        logger: (line) => log("info", line),
      });
      await created.start();
      bridge = created;
      log("info", "无头工人钩子桥就绪");
      return created;
    })();
    return bridgeStarting;
  }

  async function execute(
    taskId: string,
    params: SubagentRunParamsLike,
    runId: string,
    entry: WorkerRun,
  ): Promise<SubagentWaitResultLike> {
    const task = getTask(deps.db, taskId);
    if (task === null) return { status: "error", error: `任务不存在：${taskId}` };
    if (["done", "failed", "cancelled"].includes(task.state)) {
      return { status: "error", error: `任务 ${taskId} 已是终态 ${task.state}，不再派无头工人` };
    }
    const workspace = workspaceFromDeclared(task);
    if (workspace === null || workspace === "") {
      return { status: "error", error: `${NEEDS_INPUT_PREFIX} 任务 ${task.id} 没声明工作区，无头工人开不了工` };
    }

    let cap: ZCodeCapability;
    try {
      cap = deps.capability ?? (deps.detect ?? (() => detectZCode({ realHome: deps.realHome })))();
    } catch (error) {
      return { status: "error", error: `ZCode 探测失败：${(error as Error).message}` };
    }
    if (!cap.available) {
      return { status: "error", error: `ZCode 不可用，拒绝派单：${cap.reason}` };
    }

    // 模型配置按档位生成；生成失败 fail-closed，不降级乱选。
    const modelId = (deps.modelForProfile ?? modelIdForProfile)(task.profile);
    const providerOut = join(runtimeDir, "provider", `${runId}.json`);
    let generated: GeneratedProviderConfig;
    try {
      generated = generateProviderConfig({
        sourcePath: personalConfigSource(deps.personalConfigPath, deps.realHome),
        outPath: providerOut,
        modelId,
      });
    } catch (error) {
      return { status: "error", error: `模型配置生成失败，拒绝派单（fail-closed）：${(error as Error).message}` };
    }
    log("info", `无头工人 ${runId} 模型档位：${task.profile ?? "balanced"} → ${generated.providerId}/${generated.modelId}`);

    // 冒烟 §五：builtin 目录文件不设/不对，启动即挂；真机运行 fail-closed。
    const builtin = builtinConfigPathFor(cap, deps.builtinConfigPath);
    if (cap.runtime !== "fixture") {
      if (builtin === null || !existsSync(builtin)) {
        return {
          status: "error",
          error: `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE 没有着落（${builtin ?? "capability 缺 zcodeCjs"}），无头启动必挂，拒绝派单`,
        };
      }
    }
    const env: NodeJS.ProcessEnv = {
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: generated.outPath,
      ...(builtin === null ? {} : { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin }),
    };

    const milestone = task.milestone_id !== null ? getMilestone(deps.db, task.milestone_id) : null;
    const contract: DelegationContract = {
      taskId: task.id,
      milestoneId: task.milestone_id ?? "",
      goal: task.intent,
      workspace,
      allowedPaths: ["."],
      doneWhen: milestone?.done_when ? [milestone.done_when] : [task.intent],
      // tokens 预算不设上限（红线 4）；timeMs 只是进程超时。
      budget: { tokens: task.budget_tokens, timeMs: runTimeoutMs },
      acceptanceCommands: [],
      skills: [],
      sessionKey: `task:${task.id}`,
    };

    let activeBridge: ZCodeBridge;
    try {
      activeBridge = await ensureBridge();
    } catch (error) {
      return { status: "error", error: `钩子桥起不来：${(error as Error).message}` };
    }
    const registered = activeBridge.registerRun(contract, {
      runId,
      sessionId: null,
      epoch: Number(task.run_epoch),
      workerId: `zcode:${runId}`,
    });

    const manager = new ZCodeProcessManager();
    entry.manager = manager;
    let prompt = [params.extraSystemPrompt ?? "", params.message]
      .filter((text) => text.trim() !== "")
      .join("\n\n");
    // 断点续跑（组 3·决策包必修项）：有可恢复检查点就把上次产物的真实内容/文件路径
    // 回新进程（buildResumePrompt 从账本回补），引擎自己从工作区读回数据。
    try {
      const ltMgr = getLongTaskManager();
      if (ltMgr.canResume(task.id)) {
        const resumePrompt = ltMgr.buildResumePrompt(task.id, { db: deps.db });
        if (resumePrompt !== null) {
          // 恢复提示词含历史工具结果/产物原文（外部数据），按数据边界包裹再进初始 prompt
          // （2026-12-10 组 3·补审 blocking 2）。
          prompt = `${prompt}\n\n${wrapUntrusted("断点续跑回补", resumePrompt)}`;
          ltMgr.resume(task.id);
          log("info", `任务 ${task.id} 无头工人断点续跑（第 ${ltMgr.get(task.id)?.resumeCount ?? 1} ）`);
        }
      }
    } catch { /* 检查点模块不可用不影响开工 */ }

    // 外置进度监督（组 3·决策包步骤 7）：每拍查桥统计 + 账本；停滞/打转截停并收掉进程。
    const watchdog = new ProgressWatchdog({
      db: deps.db,
      taskId: task.id,
      stats: () => activeBridge.statsOf(runId),
      idlePollsLimit: deps.stallIdlePolls ?? 8,
    });
    let stopReason: string | null = null;
    const progressPollMs = Math.max(20, deps.progressPollMs ?? 15_000);
    const pollTimer = setInterval(() => {
      if (stopReason !== null) return;
      let reason: string | null = null;
      try {
        reason = watchdog.pulse();
      } catch { /* 监督自身出错不打扰运行 */ }
      if (reason === null) return;
      stopReason = reason;
      log("warn", `无头工人 ${runId} 进度监督截停：${reason}`);
      void manager.closeAll().catch(() => undefined);
    }, progressPollMs);
    pollTimer.unref?.();

    try {
      const result = await manager.run({
        db: deps.db,
        bridge: activeBridge,
        capability: cap,
        contract,
        registered,
        epoch: Number(task.run_epoch),
        runtimeDir,
        hookScript: deps.hookScript,
        realHome: deps.realHome,
        timeoutMs: runTimeoutMs,
        approvalWaitMs,
        env,
        promptOverride: prompt,
        fixturePath: deps.fixturePath,
        fixtureScenario: deps.fixtureScenario,
        fixtureStatePath: deps.fixtureStatePath,
        // 期检查点（组 3·审查 1；对比 local-worker.ts:2328-2339）：工具事件一到就把
        // 已完成步骤记进检查点（不写 status，超时/暂停标记归收口路径管），dot-core
        // 重启后能续跑。不发明新表，查的就是 steps。
        onEvent: (event) => {
          if (!/^tool\./i.test(event.type)) return;
          try {
            const steps = listSteps(deps.db, task.id);
            getLongTaskManager().checkpoint(task.id, {
              stage: `执行第 ${steps.length} 步`,
              completedSteps: steps.filter((s) => s.status === "succeeded").map((s) => s.seq),
              spentTokens: 0,
            });
          } catch { /* 查点失败不影响运行 */ }
        },
      });
      deps.onRunResult?.(runId, result);
      // 先定结局再收口检查点（下面的 return 走同一条收口，不会漏）。
      const spinInfo = activeBridge.spinOf(runId);
      let runError: string | null = null;
      if (entry.aborted) {
        runError = "无头工人已被 cancel 停掉";
      } else if (stopReason !== null) {
        // 进度监督截停（停滞/打转）优先：进程是被收掉的，错误按截停原因报。
        runError = stopReason;
      } else if (spinInfo !== null) {
        runError = spinReasonOf(spinInfo);
      } else if (!result.ok) {
        runError = result.error ?? "ZCode 无头运行失败";
      } else {
        // 钩子没生效却动了工具 = 过治理闸门在跑：不认这个 ok（施工单 §5「桥鉴权被绕」同源）。
        // 零工具调用的合法收尾（纯问答）不在此列。
        const touchedTools = result.events.some((event) => /^tool\./i.test(event.type));
        if (touchedTools && activeBridge.eventCountOf(runId) < 1) {
          runError = "hook_not_effective: 具调用没经过治理钩子（eventCount=0），结果不认账";
        }
      }
      // 进程没干完 = 溃/被硬杀/超时：检查点标 timeout 可续跑，报错带 WORKER_CRASH_PREFIX，
      // 度器转 paused，/tasks/<id>/resume 得上（组 3·审查 1）。打转不续跑（重跑还会打转），
      // 其余错误标 failed 保留但不续跑。
      const resumable =
        runError !== null &&
        !entry.aborted &&
        stopReason === null &&
        spinInfo === null &&
        (result.timedOut || isCrashShaped(result, runError));
      // 查点收口（与 local-worker 同口径）：成功才删；超时/暂停留给 resume；
      // 取消不是失败；其余错误标 failed 保留但不续跑。调度器已留 timeout/paused
      // 恢复标记的原样保留（它先写标记再 cancel，旧工人不许抹掉）。
      try {
        const ltMgr = getLongTaskManager();
        if (runError === null) {
          ltMgr.complete(task.id);
        } else if (entry.aborted) {
          // 取消（如新 epoch 管）不是任务失败，别乱写 failed。
        } else if (runError.startsWith(NEEDS_INPUT_PREFIX)) {
          ltMgr.checkpoint(task.id, { status: "paused", lastError: runError });
        } else {
          const cp = ltMgr.get(task.id);
          if (cp?.status !== "timeout" && cp?.status !== "paused") {
            ltMgr.checkpoint(task.id, {
              status: resumable ? "timeout" : "failed",
              timeoutMs: runTimeoutMs,
              lastError: runError,
            });
          }
        }
      } catch { /* 检查点模块不可用不影响收尾 */ }
      if (runError !== null) {
        const prefixed = resumable && !runError.startsWith(WORKER_CRASH_PREFIX)
          ? `${WORKER_CRASH_PREFIX} ${runError}`
          : runError;
        return { status: "error", error: prefixed };
      }
      return { status: "ok" };
    } catch (error) {
      return { status: "error", error: `ZCode 启动失败：${(error as Error).message}` };
    } finally {
      clearInterval(pollTimer);
      activeBridge.finishRun(runId);
      // 生成副本里有明文凭据：run 一结束就删。
      try {
        rmSync(providerOut, { force: true });
      } catch { /* 尽力清理 */ }
      entry.manager = null;
    }
  }

  const runtime: ZCodeWorkerRuntime = {
    async run(params: SubagentRunParamsLike): Promise<SubagentRunResultLike> {
      seq += 1;
      const taskId = taskIdOf(params.sessionKey, params.message);
      const runId = `zcode-${seq}-${taskId === "" ? "orphan" : taskId}`;
      const entry: WorkerRun = {
        promise: Promise.resolve({ status: "error", error: "runLoop 尚未启动" }),
        aborted: false,
        manager: null,
      };
      runs.set(runId, entry);
      if (taskId === "") {
        // 归不到任务就别假装跑：直接回一个立刻失败的 run（local-worker 同口径）。
        entry.promise = Promise.resolve({
          status: "error",
          error: `会话 ${params.sessionKey ?? "(无)"} 归不到任务`,
        });
        return { runId };
      }
      entry.promise = execute(taskId, params, runId, entry);
      return { runId };
    },

    async waitForRun(params: { runId: string; timeoutMs?: number }): Promise<SubagentWaitResultLike> {
      const entry = runs.get(params.runId);
      if (entry === undefined) return { status: "error", error: `没有这个无头 run：${params.runId}` };
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<SubagentWaitResultLike>((resolvePromise) => {
        timer = setTimeout(() => resolvePromise({ status: "timeout" }), params.timeoutMs ?? 600_000);
      });
      const result = await Promise.race([entry.promise, timeout]);
      if (timer !== undefined) clearTimeout(timer);
      // 跑完就丢掉这条 run；超时的留着，下次 waitForRun 还要能查（local-worker 同口径）。
      if (result.status !== "timeout") runs.delete(params.runId);
      return result;
    },

    cancel(params: { runId: string }): void {
      const entry = runs.get(params.runId);
      if (entry === undefined || entry.aborted) return;
      entry.aborted = true;
      log("info", `无头 run ${params.runId} 收到取消请求，清理进程组`);
      const manager = entry.manager;
      if (manager !== null) void manager.closeAll().catch(() => undefined);
      try {
        appendEvent(deps.db, {
          task_id: null,
          type: "zcode_run_cancelled",
          payload: { run_id: params.runId },
        });
      } catch (error) {
        log("warn", `记录 zcode_run_cancelled 失败：${(error as Error).message}`);
      }
    },

    async close(): Promise<void> {
      const current = bridge;
      bridge = null;
      bridgeStarting = null;
      if (lockKey !== null && workerRegistry().entries.get(lockKey) === runtime) {
        workerRegistry().entries.delete(lockKey);
      }
      if (current !== null) await current.close().catch(() => undefined);
    },
  };

  if (lockKey !== null) workerRegistry().entries.set(lockKey, runtime);
  return runtime;
}
