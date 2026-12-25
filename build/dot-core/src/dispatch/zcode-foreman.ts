/**
 * src/dispatch/zcode-foreman.ts —— 把 ZCode 接成本机工人的「编码工头」。
 *
 * 边界（与方案 D8/D9 一致）：
 * - ZCode 只在 guarded 模式下跑，工具调用经钩子桥回到 dot-core 的六档闸门；
 * - 判定、审批、快照、steps/events 全部留在 dot-core，ZCode 侧没有第二本账；
 * - 探测不到 ZCode 时返回 unavailable，调用方回落到原来的本机子工人。
 *
 * 这里只注册编码任务真正需要的手：files / read / exec。
 * 桌面与浏览器仍由 charlie 自己的手负责（本机工人路径），不在这条链路上。
 */

import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { ZCodeBridge } from "../agents/zcode/bridge.ts";
import { DelegationManager } from "../agents/zcode/delegation.ts";
import { detectZCode } from "../agents/zcode/detect.ts";
import type { ZCodeProcessManager } from "../agents/zcode/runner.ts";
import type { DelegationContract, DelegationResult, ZCodeCapability } from "../agents/zcode/types.ts";
import type { LedgerDb } from "../ledger/index.ts";
import { GovernedExecutor } from "../runtime/execution.ts";
import { LocalFileAdapter } from "../runtime/fake-adapters.ts";
import { ProcessExecutionAdapter } from "../runtime/process-adapter.ts";

export interface ZCodeForemanRequest {
  taskId: string;
  milestoneId: string;
  goal: string;
  workspace: string;
  allowedPaths: string[];
  doneWhen: string[];
  acceptanceCommands: string[];
  budget: { tokens?: number | null; timeMs?: number | null };
  skills?: string[];
  delegationId?: string;
  /** D7：usage 事件语义（snapshot / delta），透传到 DelegationManager → runner。 */
  usageSemantics?: "snapshot" | "delta";
  /** D7：是否写运行中的 live 花费行，透传到 runner（runner 侧默认关）。 */
  liveUsage?: boolean;
}

export type ZCodeForemanResult =
  | { status: "done" | "failed"; result: DelegationResult }
  /** 没装 ZCode / 起不来：调用方可以直接回落到本机子工人，没有副作用。 */
  | { status: "unavailable"; reason: string };

export interface ZCodeForeman {
  available(): boolean;
  delegate(request: ZCodeForemanRequest): Promise<ZCodeForemanResult>;
  close(): Promise<void>;
}

export interface ZCodeForemanDeps {
  db: LedgerDb;
  snapshotsRoot: string;
  /** 临时 home / run 目录的根，放在 ~/.allbot/dot 下。 */
  runtimeDir?: string;
  /** build/tools/zcode-hook.mjs 的绝对路径。 */
  hookScript: string;
  realHome?: string;
  capability?: ZCodeCapability;
  detect?: () => ZCodeCapability;
  /** 前置探测开关；**默认关**，必须显式开（施工单第一组验收 5：真 ZCode 探针必须 opt-in）。
   *  理由：探针依赖本机装了 ZCode 0.18.3 且模型可用，不是确定性检查；默认开会让每次委派
   *  多起一次真 ZCode（最长 probeTimeoutMs），也会在模型临时不可用时把本来能跑的委派判成
   *  unavailable。上两轮改成默认开是为了「忘设 env 时钩子失效仍静默」——本轮已把
   *  eventCount<1/超时/异常改成 fail-closed（价值 blocking 2），探测开了就真的会拦住，
   *  默认关不再等于静默放行：显式开的人拿到的是强校验，不开的人走的是原来的 noNewSteps 降级。
   *  开关：deps.probeEnabled 显式传 true，或环境变量 CHARLIE_ZCODE_PROBE=1。 */
  probeEnabled?: boolean;
  /** 负向测试用：写盘前篡改钩子配置形状。 */
  corruptConfig?: (config: unknown) => void;
  /** 验收命令等批准的最长毫秒数；不传按 90000。线上取 config.approvals.inline_wait_ms。 */
  approvalWaitMs?: number;
  /** 自动同意上限的实时 getter（runtime/live-config.ts）；不给 = 每次问（fail-closed）。 */
  autoApproveMaxTier?: () => number;
  /**
   * 仅测试注入用：替换 DelegationManager 里的 runner，断言 D7 的配置值真的透传到
   * `DelegateOptions`（照 `DelegationManagerOptions.runner` 的写法）。
   */
  runner?: ZCodeProcessManager;
  logger?: (level: "info" | "warn" | "error", message: string) => void;
}

export function createZCodeForeman(deps: ZCodeForemanDeps): ZCodeForeman {
  const log = deps.logger ?? (() => {});
  const detect = deps.detect ?? (() => detectZCode({ realHome: deps.realHome }));
  let capability: ZCodeCapability | null = deps.capability ?? null;
  let bridge: ZCodeBridge | null = null;
  let delegationReady: DelegationManager | null = null;
  let starting: Promise<DelegationManager | null> | null = null;

  function capabilityOf(): ZCodeCapability {
    if (capability === null) {
      try {
        capability = detect();
      } catch (err) {
        capability = {
          available: false,
          status: "unavailable",
          version: null,
          runtime: null,
          command: null,
          args: [],
          zcodeCjs: null,
          zcodeExe: null,
          reason: `探测失败：${(err as Error).message}`,
          probedAt: new Date().toISOString(),
          attempts: [],
        };
      }
    }
    return capability;
  }

  async function ensureManager(): Promise<DelegationManager | null> {
    const cap = capabilityOf();
    if (!cap.available) return null;
    if (delegationReady !== null) return delegationReady;
    if (starting !== null) return starting;
    starting = (async () => {
      try {
        const runtimeDir = deps.runtimeDir ?? join(homedir(), ".allbot", "dot", "zcode-runtime");
        mkdirSync(runtimeDir, { recursive: true });
        const hook = deps.hookScript;
        if (!existsSync(hook)) throw new Error(`zcode_hook_missing: ${hook}`);
        const fileHand = new LocalFileAdapter();
        const executor = new GovernedExecutor(deps.db, {
          snapshotsRoot: deps.snapshotsRoot,
          adapters: { files: fileHand, read: fileHand, exec: new ProcessExecutionAdapter() },
          workerId: "zcode-foreman",
          ...(deps.autoApproveMaxTier === undefined ? {} : { autoApproveMaxTier: deps.autoApproveMaxTier }),
        });
        bridge = new ZCodeBridge({ db: deps.db, executor, logger: (line) => log("info", line) });
        await bridge.start();
        delegationReady = new DelegationManager({
          db: deps.db,
          executor,
          bridge,
          capability: cap,
          runtimeDir,
          realHome: deps.realHome,
          hookScript: hook,
          approvalWaitMs: deps.approvalWaitMs,
          ...(deps.runner === undefined ? {} : { runner: deps.runner }),
          logger: (line) => log("info", line),
        });
        log("info", `ZCode 工头就绪（${cap.runtime ?? "unknown"}，${cap.version ?? "版本未知"}）`);
        return delegationReady;
      } catch (err) {
        log("warn", `ZCode 工头起不来，delegate 回落本机子工人：${(err as Error).message}`);
        await close().catch(() => undefined);
        return null;
      }
    })();
    return starting;
  }

  async function close(): Promise<void> {
    const current = bridge;
    bridge = null;
    delegationReady = null;
    starting = null;
    if (current !== null) await current.close().catch(() => undefined);
  }

  return {
    available(): boolean {
      return capabilityOf().available;
    },
    async delegate(request: ZCodeForemanRequest): Promise<ZCodeForemanResult> {
      const ready = await ensureManager();
      if (ready === null) return { status: "unavailable", reason: capabilityOf().reason };
      const contract: DelegationContract = {
        taskId: request.taskId,
        milestoneId: request.milestoneId,
        goal: request.goal,
        workspace: request.workspace,
        allowedPaths: [...request.allowedPaths],
        doneWhen: [...request.doneWhen],
        budget: { ...request.budget },
        acceptanceCommands: [...request.acceptanceCommands],
        skills: [...(request.skills ?? [])],
      };
      try {
        const result = await ready.delegate(contract, {
          prefer: "zcode",
          delegationId: request.delegationId,
          probe: deps.probeEnabled ?? process.env.CHARLIE_ZCODE_PROBE === "1",
          corruptConfig: deps.corruptConfig,
          ...(request.usageSemantics === undefined ? {} : { usageSemantics: request.usageSemantics }),
          ...(request.liveUsage === undefined ? {} : { liveUsage: request.liveUsage }),
        });
        if (result.hookNotEffective) {
          return { status: "unavailable", reason: result.error ?? "hook_not_effective" };
        }
        return { status: result.ok ? "done" : "failed", result };
      } catch (err) {
        // 契约没通过校验（路径越界、done_when 空等）是调用方的问题，不降级重跑。
        log("warn", `ZCode 委派被拒：${(err as Error).message}`);
        return {
          status: "unavailable",
          reason: `delegation_rejected: ${(err as Error).message}`,
        };
      }
    },
    close,
  };
}
