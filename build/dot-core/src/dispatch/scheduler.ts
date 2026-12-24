/**
 * src/dispatch/scheduler.ts —— 取活循环（派发器）。方案 A.9 的入口：把 queued 任务
 * 变成一次工人会话，会话结束后给任务下结论。
 *
 * 一轮 tick 做四件事：
 *   1. 开关 / 运行时 / 完整性校验三道门；任何一道不过就一个都不领。
 *   2. `listTasks({ state: "queued", newestFirst: false })` 按 created_at 先来先做。
 *   3. `claimTask`（账本里的单事务认领：条件 UPDATE + workers 行 + task 锁 + epoch 对齐）。
 *   4. 逐个起工人会话：`runtime.subagent.run`，等 `waitForRun`，再 `settleTask`。
 *
 * 三个边界，写死在代码里：
 * - 派发器**不判档、不批审批**。闸门在钩子里（src/hands/builtin.ts、src/hands/hand.ts），
 *   这里只负责别绕过它：不把任务改成 done，也不替人做决定。
 *   **唯一例外**（2026-11-27 加）：到期的审批单由这里收口（`sweepExpiredApprovals`）。
 *   不点就永远挂着的路是死锁——真机上账本里 4 个任务因此停了一整天（审批过期了，
 *   任务还停在 awaiting_approval）。到期按 A.6 的口径算「不同意」，任务随之终止。
 * - 会话超时按「等满 session_timeout_ms」算，不是按 `waitForRun` 一次的返回算。
 *   一次 waitForRun 超时只说明「这个窗口内没结束」，运行可能还在跑，所以继续等。
 * - 完整性校验**每轮要派任务前都跑一次**（2026-12-17 起默认增量：首次/每 5 分钟全量，
 *   中间只复算新增事件并比对步骤表；发现不一致立刻作废缓存、下次全量重查）。空转不扫全链，
 *   只在有活要派时查。
 *
 * 已知限制（如实写）：
 * - 一次 tick 领到 max_concurrent 个任务后就等它们全部结束才进下一轮；长会话期间
 *   后面的任务排队。这是「先来先做」的直接代价，不是 bug。
 * - 会话被中止时 `waitForRun` 也返回 timeout（allbot-src/src/gateway/server-methods/
 *   agent-job.ts:89-92），本轮没有第二个查询接口，只能按超时处理（→ paused，人可见）。
 * - 派发不传 provider/model：合成客户端没有 admin 权限，传了会被拒
 *   （allbot-src/src/gateway/server-plugins.ts:310-328）。
 */

import {
  acquireLock,
  claimTask,
  appendEvent,
  closeOrphanedExecutingApprovals,
  createTask,
  expireDueApprovals,
  getApproval,
  getLock,
  getTask,
  listTasks,
  markApprovalExecuted,
  markApprovalExecuting,
  parseBlockedOn,
  randomId,
  releaseLock,
  renewLock,
  listApprovals,
  requeueAttempts,
  requeueTask,
  setTaskState,
  upsertWorker,
  verifyLedger,
  type LedgerDb,
  type TaskRow,
  type TaskState,
} from "../ledger/index.ts";
import { IncrementalLedgerVerifier } from "../ledger/incremental-verify.ts";
import { resumeAfterDecision } from "./resume.ts";
import { reconcileApprovalLifecycle } from "./approval-lifecycle.ts";
import { readWakeStamp } from "./wake.ts";
import { budgetDay, isRetryDue, reservedOfSource, retryStateOf } from "../agenda/budget.ts";
import { AGENT_EXTRACTION_RETRY_MARKER, AGENT_PROPOSAL_RETRY_MARKER } from "../agenda/coordinator.ts";
import type { DotCoreConfig } from "../config.ts";
import type { PluginRuntimeLike, SubagentRuntimeLike, SubagentWaitResultLike } from "../plugin-api.ts";
import { buildWorkerPrompt } from "./prompt.ts";
import { checkRootAllowed } from "../hands/files.ts";
import { declaredWorkspaceOfValue, parseTaskDeclared } from "../task-declared.ts";
import { zcodeRunningWorkspaces } from "./zcode-running.ts";
import {
  TIMEOUT_REASON,
  NEEDS_INPUT_PREFIX,
  NEEDS_WORKSPACE_PREFIX,
  WORKER_CRASH_PREFIX,
  settleTask,
  type SettleOutcome,
} from "./settle.ts";

/** 工人在「人在用电脑」时给错误打的标记；调度器见到它把任务判成暂停，而不是失败。 */
export const USER_CONTROL_PREFIX = "[user_control]";
import {
  isAgendaUncertainError,
  type AgendaHandlerContext,
  type AgendaHandlerResult,
  type AgendaTaskState,
  type DispatchLogger,
  type TickReport,
  type TickStatus,
  type WorkerRunReport,
} from "./types.ts";

/** 非 Error 的 throw（字符串/null）也要归一化成可读消息，不能让收尾半途抛错。 */
function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 一次 waitForRun 最多等多久；到点没结果就续锁再等，总时长由 session_timeout_ms 卡。 */
const DEFAULT_WAIT_SLICE_MS = 30_000;
/** 每轮 tick 最多看多少个 queued 任务（够填满 max_concurrent 就行，别一把抓全表）。 */
const QUEUE_SCAN_LIMIT = 50;
/** 超时任务最多自动重排几次（用完留在 paused 等真人）。 */
const MAX_TIMEOUT_REQUEUES = 1;
/** 派发通道没就绪时最多重排几次（第 3 次还起不来就判 failed，别无限重试）。 */
const MAX_DISPATCH_ATTEMPTS = 3;
/** 派发通道失败的重排理由前缀：requeueAttempts 按它只数这一类，别把里程碑推进算进来。 */
const DISPATCH_FAILURE_PREFIX = "派发通道没就绪";
/** 超时补救的重排理由前缀；同样只数这一类。 */
const TIMEOUT_REQUEUE_PREFIX = "超时后重新排队";
/** A4 无副作用失败最多自动重排几次（用完留在 paused 等真人）。 */
const MAX_PROPOSAL_REQUEUES = 2;
/** A4 无副作用失败重排理由前缀，只数这一类。 */
const PROPOSAL_REQUEUE_PREFIX = "无副作用失败后重新排队";

export interface DispatchVerifyResult {
  ok: boolean;
  detail: string;
}

export interface DispatcherDeps {
  db: LedgerDb;
  config: DotCoreConfig;
  /** 插件 api 上的运行时；没有 subagent 就只记日志、不派发。 */
  runtime?: PluginRuntimeLike;
  logger?: DispatchLogger;
  /** 注入时钟，测试用。 */
  now?: () => number;
  /** 注入等待，测试用（默认 setTimeout）。 */
  sleep?: (ms: number) => Promise<void>;
  /** 覆盖完整性校验（测试用）。默认 verifyLedger。 */
  verify?: () => DispatchVerifyResult;
  /** 覆盖单次 waitForRun 的窗口，测试用。 */
  waitSliceMs?: number;
  /**
   * 结算之后的收尾（里程碑快照、阶段小结、推进里程碑、记重排点）。
   * 由 index.ts 注入 src/dispatch/after-settle.ts 的 afterSettle；不给就什么都不做。
   * 抛错只记日志，不影响本轮结算结论。
   */
  afterSettle?: (input: { taskId: string; outcome: SettleOutcome }) => Promise<unknown>;
  /**
   * 进程级独占键（index.ts 传账本路径）。同一个进程里只有拿到这个键的实例真的起循环。
   *
   * 为什么需要：网关会**把插件加载两次**（2026-11-26 日志 gateway-concurrency-1126-060316.log
   * 第 36 行 [gateway] 与第 71 行 [plugins] 各跑了一遍装载，两次都起了派发器）。两次装载是
   * 两个 jiti 模块副本，`this.started` 这种实例字段、模块级变量都跨不过去，所以单个实例的
   * 幂等挡不住。只有挂在 globalThis 上的登记表是两份副本共享的。
   *
   * 不给就不做进程级互斥（单元测试直接构造 Dispatcher 时用）。
   */
  lockKey?: string;
  /**
   * 主动值班任务处理器。返回 null 表示这个任务不属于 agenda，走通用工人。
   * 只处理 declared.kind === "agenda" 的任务；handler 自己负责提案与飞书审批。
   * 调度器负责最终的任务状态、锁和 worker 行，handler 只返回 taskState 请求。
   */
  agendaHandler?: (context: AgendaHandlerContext) => Promise<AgendaHandlerResult | null>;
  /**
   * 启动/定时恢复扫描：扫 needs_review/waiting_approval/approved 的提案，
   * 命中补记 scheduled、未命中转人工。由 index.ts 注入 src/agenda/recovery.ts 的实现；
   * 不给就不扫。返回类型与 AgendaHandlerContext 上的同名字段一致。
   */
  recoverAgendaSideEffects?: () => Promise<{
    recovered: string[];
    needsReview: string[];
    notFound: string[];
    failed: string[];
  }>;
}

/**
 * 进程级「谁在跑派发器」登记表。挂在 globalThis 上、用 Symbol.for 取键：
 * 同一个进程里两份模块副本读到的是同一张表（模块级变量做不到这件事）。
 */
interface DispatchOwnerRegistry {
  owners: Map<string, object>;
}

const OWNER_REGISTRY_KEY = Symbol.for("dot-core.dispatch.owner");

function ownerRegistry(): DispatchOwnerRegistry {
  const slot = globalThis as unknown as Record<symbol, DispatchOwnerRegistry | undefined>;
  const existing = slot[OWNER_REGISTRY_KEY];
  if (existing !== undefined) return existing;
  const created: DispatchOwnerRegistry = { owners: new Map() };
  slot[OWNER_REGISTRY_KEY] = created;
  return created;
}

function formatVerifyResult(result: ReturnType<typeof verifyLedger>): DispatchVerifyResult {
  if (result.ok) return { ok: true, detail: `链 ${result.chain.count} 条、步 ${result.steps.rowCount} 行都对得上` };
  return {
    ok: false,
    detail:
      `完整性校验失败（chain.ok=${result.chain.ok}，brokenAt=${String(result.chain.brokenAt)}，` +
      `steps.ok=${result.steps.ok}，问题 ${result.steps.issues.length} 处）：不派发，先修账本`,
  };
}


/** P0.3 工作区互斥资源名：声明了工作区的写任务串行；declared.readonly === true 豁免（只读可并发）。 */
function workspaceLeaseResource(task: TaskRow): string | null {
  const declared = parseTaskDeclared(task);
  if (declared["readonly"] === true) return null;
  const ws = declaredWorkspaceOfValue(declared);
  if (ws === null) return null;
  const norm = ws.replace(/\\/g, "/").replace(/\/+$/g, "").toLowerCase();
  return norm === "" ? null : `workspace:${norm}`;
}

/** 工作区锁被别的未过期任务占着时返回那个 taskId；过期行不算（recover 只在启动时清理）。 */
function workspaceHeldByTask(db: LedgerDb, resource: string, taskId: string): string | null {
  const held = getLock(db, resource);
  if (held === null || held.task_id === taskId) return null;
  return String(held.expires_at) > new Date().toISOString() ? String(held.task_id) : null;
}

export class Dispatcher {
  private readonly db: LedgerDb;
  private readonly config: DotCoreConfig;
  private readonly runtime: PluginRuntimeLike | undefined;
  private readonly log: DispatchLogger;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly verify: () => DispatchVerifyResult;
  private readonly waitSliceMs: number;
  private readonly afterSettle: ((input: { taskId: string; outcome: SettleOutcome }) => Promise<unknown>) | null;
  private readonly lockKey: string | null;
  private readonly agendaHandler: DispatcherDeps["agendaHandler"];
  /** P0.3：执行中的任务占的工作区互斥锁（taskId → resource）。 */
  private readonly workspaceLocks = new Map<string, string>();
  private readonly recoverAgendaSideEffects: DispatcherDeps["recoverAgendaSideEffects"];

  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private ticking = false;
  private lastCheckOk: boolean | null = null;
  private refusalLogged = false;
  private runtimeErrorLogged = false;
  /** 2026-12-17：afterSettle 等收尾放后台跑，不占派发 tick；测试和停机可等它们收口。 */
  private readonly background = new Set<Promise<void>>();
  /** 2026-12-17：wake() 在 tick 进行中被调用时记住，tick 一结束立刻再扫一轮。 */
  private wakeRequested = false;
  /** tick 代际：防止「tick 刚要收尾排 interval」把同一刻 wake() 设的 0ms 定时器覆盖掉。 */
  private wakeGeneration = 0;
  private wakeWatch: ReturnType<typeof setInterval> | null = null;
  private lastWakeStamp: string | null = null;
  /** 跨进程唤醒轮询间隔（毫秒）。 */
  private static readonly WAKE_POLL_MS = 250;

  constructor(deps: DispatcherDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.runtime = deps.runtime;
    this.log = deps.logger ?? (() => {});
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    if (deps.verify !== undefined) {
      this.verify = deps.verify;
    } else {
      // 2026-12-17 提速：默认走增量校验（首次 + 每 5 分钟全量，其余只查新增事件与步骤表）。
      const incremental = new IncrementalLedgerVerifier(this.db);
      this.verify = () => {
        try {
          return formatVerifyResult(incremental.verify());
        } catch (err) {
          return { ok: false, detail: `完整性校验抛错：${(err as Error).message}（不派发）` };
        }
      };
    }
    this.waitSliceMs = Math.max(1, deps.waitSliceMs ?? DEFAULT_WAIT_SLICE_MS);
    this.afterSettle = deps.afterSettle ?? null;
    this.lockKey = deps.lockKey ?? null;
    this.agendaHandler = deps.agendaHandler;
    this.recoverAgendaSideEffects = deps.recoverAgendaSideEffects;
  }

  get enabled(): boolean {
    return this.config.dispatch.enabled;
  }

  get isStarted(): boolean {
    return this.started;
  }

  /** 运行时是否真的能派发（`api.runtime` 可能是惰性 Proxy，读属性会抛）。 */
  get ready(): boolean {
    return this.subagentOrNull() !== null;
  }

  /**
   * 取 subagent，读不到就返回 null。
   * `api.runtime` 在解析不到插件运行时模块的构建里会在**读属性时**抛
   * （allbot-src/src/plugins/loader.ts:1152），所以每次访问都包一层：
   * 抛错不能让插件加载失败，也不能让 tick 崩。
   */
  private subagentOrNull(): SubagentRuntimeLike | null {
    try {
      return this.runtime?.subagent ?? null;
    } catch (err) {
      if (!this.runtimeErrorLogged) {
        this.runtimeErrorLogged = true;
        this.log(
          "warn",
          `api.runtime 不可用（这套构建没有插件运行时模块）：派发器待命，不派发。原因：${(err as Error).message}`,
        );
      }
      return null;
    }
  }

  /** 只跑一轮，返回这一轮的结论。测试直接用；生产由 start() 的定时器调用。 */
  async tickOnce(): Promise<TickReport> {
    const cfg = this.config.dispatch;
    if (cfg.enabled) {
      try {
        await this.recoverAgendaSideEffects?.();
      } catch (err) {
        this.log("warn", `agenda 副作用恢复扫描失败（下一轮再试）：${errorMessageOf(err)}`);
      }
    }
    if (!cfg.enabled) {
      return { status: "disabled", detail: "dispatch.enabled=false：不认领", claimed: [], results: [] };
    }
    const subagent = this.subagentOrNull();
    if (subagent === null) {
      return {
        status: "no_runtime",
        detail: "api.runtime.subagent 不可用（这套构建没有插件运行时模块，或还没到 gateway_start）",
        claimed: [],
        results: [],
      };
    }
    if (this.ticking) {
      return { status: "idle", detail: "上一轮还没跑完，这一轮跳过", claimed: [], results: [] };
    }

    this.ticking = true;
    try {
      // 先把账本里「该有人管」的任务捞出来：孤儿 executing 单、到期的审批单、
      // 已批准但没重排的、超时后停在 paused、还没补救过的。顺序有意：孤儿先关再收口。
      this.sweepOrphanedExecuting();
      this.sweepExpiredApprovals();
      // 审批卡生命周期（2026-12-18）：过期（上一步已收口）、任务已结束的 pending、
      // 批过没执行、同任务同类重复卡统一回收；一轮只落一条合并事件供推送用。
      try {
        const lifecycle = reconcileApprovalLifecycle(this.db, new Date());
        if (lifecycle.ids.length > 0) {
          this.log(
            "info",
            `审批卡回收：过期 ${lifecycle.expired}、任务结束 ${lifecycle.taskEnded}、批过没执行 ${lifecycle.approvedUnexecuted}、重复 ${lifecycle.duplicates}`,
          );
        }
      } catch (err) {
        this.log("warn", `审批卡回收失败（下一轮再试）：${errorMessageOf(err)}`);
      }
      this.sweepResolvedApprovals();
      // D10：「猜你想要」的建议卡批了以后由这里建任务（intent 单的收口归这里，不归孤儿扫描）。
      this.sweepApprovedIntents();
      const revived = this.reviveTimeoutPaused();
      const agendaRevived = this.reviveAgendaRetryPaused();
      const proposalRevived = this.reviveProposalRetryPaused();
      const queued = listTasks(this.db, {
        state: "queued",
        newestFirst: false,
        limit: QUEUE_SCAN_LIMIT,
        excludeSources: ["delegate"],
      });
      if (queued.length === 0) {
        const totalRevived = [...revived, ...agendaRevived, ...proposalRevived];
        return {
          status: "idle",
          detail: totalRevived.length === 0
            ? "没有 queued 任务"
            : `重排了 ${revived.length} 个超时任务、${agendaRevived.length} 个提取重试任务、${proposalRevived.length} 个无副作用失败任务，等下一轮`,
          claimed: totalRevived,
          results: [],
        };
      }

      // 完整性校验放在「确实有活要派」之后：空转时不每 5 秒扫一遍全链，
      // 但只要这一轮要领任务，就先校验，不缓存在实例上（启动后中途断链照样停手）。
      const check = this.preflight();
      if (!check.ok) {
        return { status: "refused", detail: check.detail, claimed: [], results: [] };
      }

      const claimed: string[] = [];
      const jobs: Array<Promise<WorkerRunReport>> = [];
      for (const candidate of queued) {
        if (claimed.length >= cfg.max_concurrent) break;
        const workerId = randomId("worker");
        const sessionKey = `task:${candidate.id}`;
        const claimedTask = this.claimCandidate(candidate, workerId, sessionKey, cfg.lock_ttl_ms);
        if (claimedTask === null) continue;
        claimed.push(candidate.id);
        // .catch() 兜底：runWorker 同步抛错时（如 buildWorkerPrompt 炸了），
        // Promise.all 不该因此 reject——那会让 finally 立刻清掉 ticking，
        // 下一轮 tick 在本轮工人还没跑完时就进来，绕过 max_concurrent
        // （2026-11-26 真机：6 个任务在同一秒被 claim，max_concurrent=3）。
        jobs.push(
          this.runWorker(claimedTask, workerId, subagent).catch((err: unknown) => ({
            taskId: claimedTask.id,
            workerId,
            sessionKey: `task:${claimedTask.id}`,
            runId: null,
            outcome: "failed" as const,
            state: null,
            detail: `runWorker 抛错：${(err as Error).message}`,
          })),
        );
      }

      if (jobs.length === 0) {
        return { status: "idle", detail: "queued 里的任务都没领到（锁被占或已被别人领走）", claimed, results: [] };
      }

      const results = await Promise.all(jobs);
      return {
        status: "dispatching",
        detail: `派发 ${results.length} 个任务：${results.map((r) => `${r.taskId}=${r.outcome}`).join("，")}`,
        claimed,
        results,
      };
    } finally {
      this.ticking = false;
    }
  }

  /**
   * 起循环。由 gateway_start 钩子调用。
   * 幂等：重复调用只记一条日志。`enabled=false` 时什么都不做（也不再计时）。
   */
  start(): void {
    if (!this.config.dispatch.enabled) {
      this.log("warn", "dispatch.enabled=false：派发器不启动（看门狗停用中）");
      return;
    }
    if (this.subagentOrNull() === null) {
      this.log(
        "warn",
        "api.runtime.subagent 不可用：派发器不启动（这套构建没有插件运行时模块，或不在 gateway_start 之后）",
      );
      return;
    }
    if (this.started) {
      this.log("info", "派发器已在运行，重复 start 忽略");
      return;
    }
    // 进程级独占：网关把插件加载两次时，每份副本各有一个 Dispatcher。实例级 started
    // 拦不住第二份（它是另一个模块副本），所以这里查 globalThis 上的登记表。
    if (this.lockKey !== null) {
      const registry = ownerRegistry();
      const owner = registry.owners.get(this.lockKey);
      if (owner !== undefined && owner !== this) {
        this.log(
          "warn",
          `派发器没启动：这个进程里已有另一份实例在扫同一个账本（${this.lockKey}）；` +
            `并发上限是全局的，第二份不起循环`,
        );
        return;
      }
      registry.owners.set(this.lockKey, this);
    }
    this.started = true;
    this.lastCheckOk = null; // 每次启动重新校验一次账本
    this.refusalLogged = false;
    this.log(
      "info",
      `派发器启动：每 ${this.config.dispatch.interval_ms}ms 扫一次 queued，` +
        `单会话上限 ${this.config.dispatch.session_timeout_ms}ms，一次最多 ${this.config.dispatch.max_concurrent} 个`,
    );
    // 跨进程唤醒：审批决定可能由 8799 的 dot-bridge 写账本，这里盯 wake 文件。
    // lockKey 在线上就是账本路径（index.ts 传 paths.ledgerPath），wake 文件与账本同目录。
    const wakeKey = this.lockKey;
    if (wakeKey !== null) {
      this.lastWakeStamp = readWakeStamp(wakeKey);
      this.wakeWatch = setInterval(() => {
        const stamp = readWakeStamp(wakeKey);
        if (stamp === null || stamp === this.lastWakeStamp) return;
        this.lastWakeStamp = stamp;
        this.wake();
      }, Dispatcher.WAKE_POLL_MS);
      const handle = this.wakeWatch as unknown as { unref?: () => void };
      if (typeof handle.unref === "function") handle.unref();
    }
    this.schedule(0);
  }

  /**
   * 马上叫醒派发器扫一轮（2026-12-17 提速）。
   * tick 正在跑时只记标记，tick 一结束就 0 延迟再扫，不等 interval_ms。
   */
  wake(): void {
    if (!this.started) {
      // 网关会把插件加载两份：请求可能落在未启动那份的闭包里（路由的 onWorkQueued）。
      // 同进程真正在扫账本的实例登记在 globalThis 的 owner 表里，转发给它，别白等 5s 轮询。
      if (this.lockKey !== null) {
        const owner = ownerRegistry().owners.get(this.lockKey) as { wake?: () => void } | undefined;
        if (owner !== undefined && owner !== this && typeof owner.wake === "function") owner.wake();
      }
      return;
    }
    this.wakeGeneration += 1;
    if (this.ticking) {
      this.wakeRequested = true;
      return;
    }
    this.schedule(0);
  }

  /** 停循环。由 gateway_stop 钩子与 DotCoreHandle.stop 调用。已经在跑的会话不打断。 */
  stop(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.wakeWatch !== null) {
      clearInterval(this.wakeWatch);
      this.wakeWatch = null;
    }
    this.wakeRequested = false;
    // 只有持有者才放锁：另一份实例 stop 时不该把别人的锁放掉。
    if (this.lockKey !== null) {
      const registry = ownerRegistry();
      if (registry.owners.get(this.lockKey) === this) registry.owners.delete(this.lockKey);
    }
    if (this.started) this.log("info", "派发器已停（不再从 queued 领新任务）");
    this.started = false;
  }

  private schedule(delayMs: number): void {
    if (!this.started) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runScheduled();
    }, Math.max(0, delayMs));
    // 不拦住进程退出：网关关掉时不应该因为派发器定时器还在等就退不出去。
    const handle = this.timer as unknown as { unref?: () => void };
    if (typeof handle.unref === "function") handle.unref();
  }

  private async runScheduled(): Promise<void> {
    const generationAtStart = this.wakeGeneration;
    try {
      const report = await this.tickOnce();
      if (report.status === "dispatching") {
        this.log("info", `派发：${report.detail}`);
      } else if (report.status === "refused") {
        // preflight 已经把原因记成 error 了；这里只补一次，别每 5 秒刷同一句。
        if (!this.refusalLogged) {
          this.refusalLogged = true;
          this.log("warn", `派发暂停：${report.detail}`);
        }
      } else if (report.status === "no_runtime" && !this.refusalLogged) {
        this.refusalLogged = true;
        this.log("warn", `派发暂停：${report.detail}`);
      }
    } catch (err) {
      // 定时器里抛出去就是未处理的 rejection；这里收住，下一轮照常。
      this.log("error", `派发 tick 抛错（下一轮继续）：${(err as Error).message}`);
    } finally {
      if (this.started) {
        // tick 进行中或 tick 刚结束的缝隙里有人 wake 过，都立即再扫一轮，不被 interval 覆盖。
        if (this.wakeRequested || this.wakeGeneration !== generationAtStart) {
          this.wakeRequested = false;
          this.schedule(0);
        } else {
          this.schedule(this.config.dispatch.interval_ms);
        }
      }
    }
  }

  private preflight(): DispatchVerifyResult {
    // 默认实现是增量校验（首次 + 每 5 分钟全量，其余增量）；注入 verify 的测试每轮都跑它。
    // 只在「本轮真要派任务」时调用，空转不扫全链。
    const result = this.verify();
    if (!result.ok) {
      if (this.lastCheckOk !== false) this.log("error", `派发前完整性校验：${result.detail}`);
      this.lastCheckOk = false;
      this.refusalLogged = true;
      return result;
    }
    if (this.lastCheckOk !== true) this.log("info", `派发前完整性校验：${result.detail}`);
    this.lastCheckOk = true;
    this.refusalLogged = false;
    return result;
  }

  /**
   * 孤儿 executing 单扫描：进程在批准之后、落终态之前崩溃时，审批永远停在 executing，
   * TTL 扫描只管 pending、已决扫描不含 executing，uniq_open_approval 又把它当活动卡，
   * 同一动作再也无法重放。每轮先关单（failed + orphaned_execution 标记），再逐张
   * resumeAfterDecision 把任务转人工。单张异常吞掉留日志，下一轮重试。
   *
   * 不把 failed 加进 sweepResolvedApprovals：那会每轮重复 setTaskState paused 刷事件。
   */
  private sweepOrphanedExecuting(): string[] {
    const at = new Date(this.now());
    let closed: string[] = [];
    try {
      closed = closeOrphanedExecutingApprovals(this.db, at);
    } catch (err) {
      this.log("warn", `孤儿 executing 扫描失败（下一轮再试）：${errorMessageOf(err)}`);
      return [];
    }
    const resumed: string[] = [];
    for (const id of closed) {
      try {
        const result = resumeAfterDecision(this.db, id);
        resumed.push(`${id}→${result.action}`);
        this.log("info", `孤儿审批 ${id} 已关闭，任务收口：${result.detail}`);
      } catch (err) {
        this.log("warn", `孤儿审批 ${id} 收口失败（下一轮再试）：${errorMessageOf(err)}`);
      }
    }
    return resumed;
  }

  /**
   * 到期的审批单在派发这一轮收口（2026-11-27 加）。
   *
   * 为什么必须有人扫：审批只在「有人点」的时候才发现过期（bridge/approvals.ts）。
   * 没人点，pending 就一直挂着，任务永远停在 awaiting_approval——真机账本里
   * 有 4 个任务因此停了一整天（11-26 22:00 建的单，第二天还是 awaiting_approval）。
   *
   * 到期按 A.6 的口径算「不同意」：expired → resumeAfterDecision 把任务终止。
   * 这不是替人做决定，是不让「没人管」变成「永远管不了」。
   */
  /**
   * 扫描「已经有结论、但任务还挂在等人」的审批单，交给 resumeAfterDecision 收口。
   *
   * 2026-11-27 真机：手机上点「同意」走的是桥的 `/api/approvals/answer`，它只往
   * approvals / decisions 两张表写结论（桥从设计上只碰这两张），重排逻辑在网关的
   * routes.ts 里。结果从桥上批准的卡两张都接不上——审批 approved，任务原地停在
   * awaiting_approval，epoch 不动。手机上点同意等于没点。
   *
   * 2026-12-01（P0 第 1 项）：同一条桥路径点「拒绝」把审批写成 rejected，任务同样
   * 停在 awaiting_approval 没人收口（expired 已有 sweepExpiredApprovals 兜底）。
   * rejected / revoked 也并入本扫描，按 A.6 口径取消任务。
   *
   * 这里每轮扫一遍：状态已决、任务还在 awaiting_approval / paused 的，交给
   * resumeAfterDecision（它自己会判「还有别的 pending 就先不动」）。已经收口过的
   * 任务状态不再是 awaiting_approval / paused，下一轮自然扫不到，不会重复 bump epoch
   * 或重复写取消事件。
   */
  private sweepResolvedApprovals(): string[] {
    let rows: Array<{ id?: string }> = [];
    try {
      rows = this.db
        .prepare(
          `SELECT a.id AS id FROM approvals a JOIN tasks t ON t.id = a.task_id
             WHERE a.status IN ('approved', 'rejected', 'revoked')
               AND t.state IN ('awaiting_approval', 'paused')
             LIMIT 20`,
        )
        .all() as Array<{ id?: string }>;
    } catch {
      return [];
    }
    const resumed: string[] = [];
    for (const row of rows) {
      const id = String(row.id ?? "");
      if (id === "") continue;
      try {
        const result = resumeAfterDecision(this.db, id);
        if (result.action !== "left") {
          resumed.push(`${id}→${result.action}`);
          this.log("info", `审批 ${id} 已有结论但任务没收口：补上（${result.detail}）`);
        }
      } catch (err) {
        this.log("warn", `审批 ${id} 补收口失败（下一轮再试）：${(err as Error).message}`);
      }
    }
    return resumed;
  }

  /**
   * D10：已批准的 intent 单（「猜你想要」的建议卡）在这里建任务。
   *
   * 顺序有意（r3 阻断 B2 的修法）：**先 `markApprovalExecuting` 推进到 executing，
   * 再决定 executed 还是 failed**。`markApprovalExecuted` 的 WHERE 是 `status='executing'`，
   * 在 approved 上直接调必然返回 false，卡会永久停在 approved 并占住 `uniq_open_approval`
   * 的 subject_key。确定性任务 id = `task_intent_<审批 id>`，崩溃在 createTask 之后、
   * markApprovalExecuted 之前时，下一轮按「任务已存在」收口，不重复建。
   *
   * 工作区：卡上 `detail.workspace` 优先，否则 `dispatch.default_workspace`；
   * 都没有、或不在 `checkRootAllowed` 白名单里就不建任务，卡落 failed 并落
   * `intent_task_rejected` 事件（用户那边没有推送提示，只有事件与日志）。
   */
  private sweepApprovedIntents(): string[] {
    let rows: Array<{ id?: string }> = [];
    try {
      rows = this.db
        .prepare(
          `SELECT id FROM approvals
             WHERE kind = 'intent' AND status IN ('approved','executing')
               AND task_id IS NULL AND executed_at IS NULL
             LIMIT 20`,
        )
        .all() as Array<{ id?: string }>;
    } catch {
      return [];
    }
    const handled: string[] = [];
    for (const row of rows) {
      const id = String(row.id ?? "");
      if (id === "") continue;
      try {
        const outcome = this.sweepOneIntent(id);
        if (outcome !== null) handled.push(`${id}→${outcome}`);
      } catch (err) {
        this.log("warn", `intent 单 ${id} 收口失败（下一轮再试）：${errorMessageOf(err)}`);
      }
    }
    return handled;
  }

  /** 单张 intent 单的收口；返回处理结果（null = 本轮跳过）。 */
  private sweepOneIntent(id: string): string | null {
    let row = getApproval(this.db, id);
    if (row === null) return null;
    if (row.status === "approved") {
      const advanced = markApprovalExecuting(this.db, id);
      if (!advanced) {
        // 条件更新没成功：重读分流（并发窗口里仍是 approved 就下一轮再来）。
        row = getApproval(this.db, id);
        if (row === null) return null;
        if (row.status === "executing") {
          // 别的进程刚推进，继续往下走。
        } else if (row.status === "approved") {
          return null;
        } else {
          return null;
        }
      }
      row = getApproval(this.db, id);
      if (row === null) return null;
    }
    if (row.status !== "executing") return null;

    const taskId = `task_intent_${id}`;
    // 3) 任务已经建过（崩溃在 createTask 之后 / 上一轮已建）：直接收口，不重复建。
    if (getTask(this.db, taskId) !== null) {
      markApprovalExecuted(this.db, id, true);
      appendEvent(this.db, {
        type: "intent_task_already_exists",
        task_id: taskId,
        payload: { approval_id: id },
      });
      return "already_exists";
    }

    // 4) 解析卡上的 intent。
    let detail: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.detail_json);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        detail = parsed as Record<string, unknown>;
      }
    } catch {
      detail = {};
    }
    const intent = typeof detail["intent"] === "string" ? detail["intent"].trim() : "";
    if (intent === "") {
      markApprovalExecuted(this.db, id, false);
      appendEvent(this.db, {
        type: "intent_task_rejected",
        payload: { approval_id: id, reason: "no_intent" },
      });
      this.log("warn", `intent 单 ${id} 缺 intent，卡落 failed，不建任务`);
      return "rejected:no_intent";
    }

    // 5) 先定工作区（触发器同款：卡上带的优先，其次 dispatch.default_workspace）。
    const cardWorkspace = typeof detail["workspace"] === "string" ? detail["workspace"].trim() : "";
    const defaultWorkspace = this.config.dispatch.default_workspace;
    const ws =
      cardWorkspace !== ""
        ? cardWorkspace
        : typeof defaultWorkspace === "string" && defaultWorkspace.trim() !== ""
          ? defaultWorkspace.trim()
          : "";
    if (ws === "" || checkRootAllowed(ws) !== null) {
      markApprovalExecuted(this.db, id, false);
      appendEvent(this.db, {
        type: "intent_task_rejected",
        payload: { approval_id: id, reason: "no_workspace" },
      });
      this.log("warn", `intent 单 ${id} 没有可用工作区（${ws === "" ? "空" : ws}），不建任务`);
      return "rejected:no_workspace";
    }

    // 6) 建任务（确定性 id：重复 INSERT 会抛错，按「已存在」收口）。
    try {
      createTask(this.db, {
        id: taskId,
        intent,
        declared: { kind: "suggest", workspace: ws },
        source: "suggest",
      });
      this.wake();
    } catch (err) {
      if (getTask(this.db, taskId) !== null) {
        markApprovalExecuted(this.db, id, true);
        appendEvent(this.db, {
          type: "intent_task_already_exists",
          task_id: taskId,
          payload: { approval_id: id },
        });
        return "already_exists";
      }
      markApprovalExecuted(this.db, id, false);
      appendEvent(this.db, {
        type: "intent_task_rejected",
        payload: { approval_id: id, reason: "create_failed" },
      });
      this.log("warn", `intent 单 ${id} 建任务失败：${errorMessageOf(err)}`);
      return "rejected:create_failed";
    }

    // 7) 收口 + 事件。
    markApprovalExecuted(this.db, id, true);
    appendEvent(this.db, {
      type: "intent_task_created",
      task_id: taskId,
      payload: { approval_id: id },
    });
    this.log("info", `intent 单 ${id} 已建任务 ${taskId}`);
    return "created";
  }

  private sweepExpiredApprovals(): string[] {
    const now = new Date();
    let due: Array<{ id?: string }> = [];
    try {
      due = this.db
        .prepare("SELECT id FROM approvals WHERE status = 'pending' AND pending_until < ?")
        .all(now.toISOString()) as Array<{ id?: string }>;
    } catch {
      // 账本这一刻读不了就别把派发带崩，下一轮再来。
      return [];
    }
    if (due.length === 0) return [];
    expireDueApprovals(this.db, now);
    const closed: string[] = [];
    for (const row of due) {
      const id = String(row.id ?? "");
      if (id === "") continue;
      try {
        const result = resumeAfterDecision(this.db, id);
        closed.push(`${id}→${result.action}`);
        this.log("info", `审批 ${id} 已过期：${result.detail}`);
      } catch (err) {
        this.log("warn", `审批 ${id} 过期后收口失败（下一轮再试）：${(err as Error).message}`);
      }
    }
    return closed;
  }

  /**
   * 超时停在 paused 的任务要有一次「重新排队」的机会，否则一次超时就永久没人管。
   * 有界：每个任务最多补救 `MAX_TIMEOUT_REQUEUES` 次（按 task_requeued 事件计数），
   * 用完就留在 paused 等真人；只认「会话超时」这一个原因，别的 paused 不碰。
   */
  private reviveTimeoutPaused(): string[] {
    const paused = listTasks(this.db, {
      state: "paused",
      newestFirst: false,
      limit: QUEUE_SCAN_LIMIT,
      excludeSources: ["delegate"],
    });
    const revived: string[] = [];
    for (const task of paused) {
      const blocked = parseBlockedOn(task.blocked_on_json);
      // 契约 7：需要人补文件夹的 paused 不是超时，绝不自动 requeue（会被工人反复
      // 判 needs-input，形成死循环）。只有用户补了文件夹、走桥的 /resume 才继续。
      if ((blocked?.reason ?? "").startsWith(NEEDS_WORKSPACE_PREFIX)) continue;
      const reason = `${task.state_reason ?? ""} ${blocked?.reason ?? ""}`;
      if (!reason.includes(TIMEOUT_REASON)) continue;
      // 同样按理由前缀数：只数「超时后重新排队」，别把里程碑推进或派发失败算进来。
      const attempts = requeueAttempts(this.db, task.id, TIMEOUT_REQUEUE_PREFIX);
      if (attempts >= MAX_TIMEOUT_REQUEUES) continue;
      const after = requeueTask(this.db, task.id, {
        reason: `${TIMEOUT_REQUEUE_PREFIX}（第 ${attempts + 1} 次）`,
        expect: ["paused"],
      });
      if (after !== null) {
        revived.push(task.id);
        this.log("info", `任务 ${task.id} 超时后重新排队（run_epoch=${after.run_epoch}）`);
      }
    }
    return revived;
  }

  /**
   * B6：提取失败暂停的任务（state_reason 带 agenda_extraction_retry 标记）在退避到期、
   * 当天来源预算有余时重排，让 coordinator 再跑一次提取；预算预留仍保持惰性，
   * 这里只重排、不预留。
   */
  private reviveAgendaRetryPaused(): string[] {
    if (this.agendaHandler === undefined) return [];
    const paused = listTasks(this.db, {
      state: "paused",
      newestFirst: false,
      limit: QUEUE_SCAN_LIMIT,
      excludeSources: ["delegate"],
    });
    const now = this.now;
    const day = budgetDay(now);
    const revived: string[] = [];
    for (const task of paused) {
      const blocked = parseBlockedOn(task.blocked_on_json);
      const reason = `${task.state_reason ?? ""} ${blocked?.reason ?? ""}`;
      if (!reason.includes(AGENT_EXTRACTION_RETRY_MARKER)) continue;
      let declared: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(task.declared_json || "{}") as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          declared = parsed as Record<string, unknown>;
        }
      } catch { /* 坏 declared 当普通任务 */ }
      if (declared["kind"] !== "agenda") continue;
      const sourceId = declared["source_event_id"];
      if (typeof sourceId !== "string" || sourceId === "") continue;
      if (!isRetryDue(retryStateOf(this.db, sourceId), now)) continue;
      if (reservedOfSource(this.db, sourceId, day) >= this.config.proactive.agenda.maxExtractionsPerSource) continue;
      const after = requeueTask(this.db, task.id, {
        reason: `${AGENT_EXTRACTION_RETRY_MARKER}：退避到期，重排重新提取`,
        expect: ["paused"],
      });
      if (after !== null) {
        revived.push(task.id);
        this.log("info", `任务 ${task.id} 提取重试后重新排队（run_epoch=${after.run_epoch}）`);
      }
    }
    return revived;
  }

  /**
   * A4：无副作用失败把提案降回 draft 后，任务停在 paused（state_reason 带标记）。
   * 这些失败没有产生副作用、提案已回 draft，重排能让 coordinator 下一轮真正重试；
   * 副作用未知的失败不带此标记，继续停在 paused 等人工确认。次数有上限。
   */
  private reviveProposalRetryPaused(): string[] {
    if (this.agendaHandler === undefined) return [];
    const paused = listTasks(this.db, {
      state: "paused",
      newestFirst: false,
      limit: QUEUE_SCAN_LIMIT,
      excludeSources: ["delegate"],
    });
    const revived: string[] = [];
    for (const task of paused) {
      const blocked = parseBlockedOn(task.blocked_on_json);
      const reason = `${task.state_reason ?? ""} ${blocked?.reason ?? ""}`;
      if (!reason.includes(AGENT_PROPOSAL_RETRY_MARKER)) continue;
      let declared: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(task.declared_json || "{}") as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          declared = parsed as Record<string, unknown>;
        }
      } catch { /* 坏 declared 当普通任务 */ }
      if (declared["kind"] !== "agenda") continue;
      const attempts = requeueAttempts(this.db, task.id, PROPOSAL_REQUEUE_PREFIX);
      if (attempts >= MAX_PROPOSAL_REQUEUES) continue;
      const after = requeueTask(this.db, task.id, {
        reason: `${PROPOSAL_REQUEUE_PREFIX}（第 ${attempts + 1} 次）`,
        expect: ["paused"],
      });
      if (after !== null) {
        revived.push(task.id);
        this.log("info", `任务 ${task.id} 无副作用失败后重新排队（run_epoch=${after.run_epoch}）`);
      }
    }
    return revived;
  }

  /** P0.3：领一个候选任务（task 锁 + 工作区互斥锁）；没领到记日志返回 null。 */
  private claimCandidate(candidate: TaskRow, workerId: string, sessionKey: string, lockTtlMs: number): TaskRow | null {
    const wsResource = workspaceLeaseResource(candidate);
    const holder = wsResource === null ? null : workspaceHeldByTask(this.db, wsResource, candidate.id);
    if (holder !== null) {
      this.log("info", `任务 ${candidate.id} 先不派：工作区正在跑任务 ${holder}（${wsResource}）`);
      return null;
    }
    const claim = claimTask(this.db, candidate.id, { workerId, sessionKey, lockTtlMs });
    if (!claim.claimed || claim.task === null) {
      this.log(
        "info",
        `任务 ${candidate.id} 没领到（${claim.reason}${claim.heldBy === null ? "" : `，锁在 ${claim.heldBy.workerId} 手里`}）`,
      );
      return null;
    }
    if (wsResource !== null && !this.acquireWorkspaceLease(claim.task.id, wsResource, workerId, lockTtlMs)) return null;
    return claim.task;
  }

  /** P0.3：抢工作区互斥锁（回收同 task 幽灵行；被占则回队并放 task 锁）。 */
  private acquireWorkspaceLease(taskId: string, wsResource: string, workerId: string, lockTtlMs: number): boolean {
    const prior = getLock(this.db, wsResource);
    if (prior !== null && prior.task_id === taskId) {
      // 同一任务上一轮的幽灵锁（旧 workerId）：本轮已抢到 task 锁，直接清掉再拿。
      releaseLock(this.db, wsResource);
    }
    const wsLock = acquireLock(this.db, wsResource, { taskId, workerId, ttlMs: lockTtlMs });
    if (!wsLock.acquired) {
      // 极小概率竞态：把任务放回队列，下一轮再领。
      requeueTask(this.db, taskId, { reason: "工作区互斥锁被占", bumpEpoch: false, expect: ["running"] });
      this.releaseTaskLocks(taskId, workerId);
      return false;
    }
    this.workspaceLocks.set(taskId, wsResource);
    this.warnIfZcodeRunning(taskId, wsResource);
    return true;
  }

  /** ZCode running 工作区只读标黄：只提示，不拦任务、不抢 ZCode 的锁。 */
  private warnIfZcodeRunning(taskId: string, resource: string): void {
    const ws = resource.slice("workspace:".length);
    if (zcodeRunningWorkspaces().includes(ws)) {
      this.log("warn", `任务 ${taskId} 的工作区 ${ws} 上有 ZCode 任务正在运行（只读标黄，不拦）`);
    }
  }

  /** 放任务锁 + 工作区锁（没有工作区锁就只放任务锁）。 */
  private releaseTaskLocks(taskId: string, workerId: string): void {
    try {
      releaseLock(this.db, `task:${taskId}`, { taskId, workerId });
    } catch (err) {
      this.log("warn", `任务 ${taskId} 放锁失败：${(err as Error).message}`);
    }
    const ws = this.workspaceLocks.get(taskId);
    if (ws !== undefined) {
      this.workspaceLocks.delete(taskId);
      try {
        releaseLock(this.db, ws, { taskId, workerId });
      } catch {
        // 放锁失败下一轮会过期
      }
    }
  }

  private renew(taskId: string, workerId: string): void {
    const ok = renewLock(
      this.db,
      `task:${taskId}`,
      { taskId, workerId },
      this.config.dispatch.lock_ttl_ms,
    );
    if (!ok) {
      // 锁没续上（被别人接管/已过期）：照旧把这一轮走完，但留痕；恢复协议会按 epoch 兜底。
      this.log("warn", `任务 ${taskId} 的锁续租失败（锁可能已被接管）`);
    }
    this.renewWorkspaceLock(taskId, workerId);
  }

  /** 续租工作区锁（没有工作区锁的任务直接跳过）。 */
  private renewWorkspaceLock(taskId: string, workerId: string): void {
    const ws = this.workspaceLocks.get(taskId);
    if (ws === undefined) return;
    if (!renewLock(this.db, ws, { taskId, workerId }, this.config.dispatch.lock_ttl_ms)) {
      this.log("warn", `任务 ${taskId} 的工作区锁续租失败（${ws}）`);
    }
  }

  /** runWorker（外层 try/finally：正常收尾、agenda 提前返回还是中途抛错，都要把 task 锁和工作区锁放掉）。 */
  private async runWorker(task: TaskRow, workerId: string, subagent: SubagentRuntimeLike): Promise<WorkerRunReport> {
    try {
      // 主动值班任务走确定性 coordinator，不进通用工人。没有 handler 或任务不是 agenda 就照旧。
      if (this.agendaHandler !== undefined) {
        let declared: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(task.declared_json || "{}") as unknown;
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            declared = parsed as Record<string, unknown>;
          }
        } catch { /* 坏 declared 当普通任务 */ }
        if (declared["kind"] === "agenda") {
          const context: AgendaHandlerContext = {
            task,
            taskId: task.id,
            workerId,
            runEpoch: Number(task.run_epoch),
            sessionKey: `task:${task.id}`,
          };
          try {
            const handled = await this.agendaHandler(context);
            if (handled !== null) return await this.finalizeAgenda(context, handled);
          } catch (err) {
            return await this.finalizeAgendaError(context, err);
          }
        }
      }
      const cfg = this.config.dispatch;
      const sessionKey = `task:${task.id}`;
      const idempotencyKey = `task:${task.id}:${task.run_epoch}`;
      // 已批未用的批单：提示词里点名，让工人原样重放那一步（见 prompt.ts 的注释）。
      const approvedNow: string[] = [];
      try {
        for (const a of listApprovals(this.db, { task_id: task.id })) {
          if (a.status === "approved" || a.status === "executing") {
            approvedNow.push(`${a.title}（批单 ${a.id}）`);
          }
        }
      } catch {
        // 查不到就不点名，不影响派发
      }
      const prompt = buildWorkerPrompt(task, approvedNow, { mainDelegateOnly: cfg.main_delegate_only === true });

      let runId: string | null = null;
      try {
        const started = await subagent.run({
          sessionKey,
          message: prompt.message,
          extraSystemPrompt: prompt.extraSystemPrompt,
          idempotencyKey,
          deliver: false,
        });
        runId = started.runId;
        this.log("info", `任务 ${task.id} 已派发（runId=${runId}，sessionKey=${sessionKey}）`);
      } catch (err) {
        // 起会话这一步失败，通常不是任务本身的问题，而是派发通道还没就绪
        // （插件加载早于网关装好兜底请求上下文时，subagent.run 会抛「没有请求作用域」）。
        // 把任务烧成 failed 是错的：重排回 queued，下一轮再来；连续失败到上限才判 failed。
        const message = (err as Error).message;
        // 只数「派发通道没就绪」这一类重排：里程碑推进、超时补救也走 requeueTask，
        // 混在一起数会把这条上限提前凑满（src/ledger/records.ts 的 requeueAttempts 注释）。
        const attempts = requeueAttempts(this.db, task.id, DISPATCH_FAILURE_PREFIX);
        if (attempts >= MAX_DISPATCH_ATTEMPTS - 1) {
          return this.finish(
            task.id,
            workerId,
            sessionKey,
            null,
            "failed",
            `派发连续失败 ${attempts + 1} 次：${message}`,
          );
        }
        return this.returnToQueue(task.id, workerId, sessionKey, attempts + 1, message);
      }

      let last: SubagentWaitResultLike = { status: "timeout" };
      const deadline = this.now() + cfg.session_timeout_ms;
      try {
        for (;;) {
          const remaining = deadline - this.now();
          if (remaining <= 0) break;
          this.renew(task.id, workerId);
          last = await subagent.waitForRun({
            runId,
            timeoutMs: Math.max(1, Math.min(this.waitSliceMs, remaining)),
          });
          if (last.status !== "timeout") break;
          const left = deadline - this.now();
          if (left <= 0) break;
          // waitForRun 可能因为「运行被中止」立刻返回 timeout；短睡一拍避免热循环。
          await this.sleep(Math.min(1000, left));
        }
      } catch (err) {
        return this.finish(
          task.id,
          workerId,
          sessionKey,
          runId,
          "failed",
          `等工人会话结果时抛错：${(err as Error).message}`,
        );
      }

      if (last.status === "error") {
        const reason = last.error ?? "未给原因";
        // 人在用电脑（Windows-MCP 的 USER_CONTROL）不是任务的错：转「暂停等人」，
        // 不判失败、不消耗失败次数。用户说继续时走桥的 /tasks/<id>/resume 重排。
        if (reason.startsWith(USER_CONTROL_PREFIX)) {
          return this.finish(
            task.id,
            workerId,
            sessionKey,
            runId,
            "paused",
            reason.slice(USER_CONTROL_PREFIX.length).trim() || "你正在用电脑，任务先停下等你说继续",
          );
        }
        // 工人按契约说 [needs-input]（缺工作区/进度停滞）：同样转 paused。detail 原样带前缀，
        // finish 会走 settle 的 needs-input 分支落 paused + blocked_on。判 failed 会让
        // resume 拒绝（409 not_paused），而这条正是等人补充/过目的状态。
        if (reason.startsWith(NEEDS_INPUT_PREFIX)) {
          return this.finish(task.id, workerId, sessionKey, runId, "paused", reason);
        }
        // 工人进程崩溃/被硬杀（kill -9）：转 paused，检查点已由 zcode-worker 标成 timeout
        // 可续跑（组 3·审查 1），/tasks/<id>/resume 重派接上。判 failed 会把续跑堵死。
        if (reason.startsWith(WORKER_CRASH_PREFIX)) {
          return this.finish(
            task.id,
            workerId,
            sessionKey,
            runId,
            "paused",
            reason.slice(WORKER_CRASH_PREFIX.length).trim() || "工人进程异常退出，停下等恢复协议",
          );
        }
        return this.finish(
          task.id,
          workerId,
          sessionKey,
          runId,
          "failed",
          `工人会话报错：${reason}`,
        );
      }
      if (last.status !== "ok") {
        // 超时收口前先让旧 run 停下：runs 条目在 waitForRun 超时后刻意留着，
        // 不取消的话 epoch+1 的重排会话会和它并行（网关路径没有 cancel，只剩 hand 的 fencing）。
        try {
          subagent.cancel?.({ runId });
        } catch (err) {
          this.log("warn", `取消旧会话 ${runId} 失败，不影响 paused 收口：${(err as Error).message}`);
        }
        // 把检查点标成 timeout，用户走 /tasks/<id>/resume 重排时才有东西可续。
        // 必须是 checkTimeout 之外的路径：默认 2h 的检查点超时远大于会话 600s，
        // 靠 isTimedOut 永远等不到。这里先写、再 cancel：旧工人退出时看到的已是 timeout，
        // 它的收尾就不会把检查点改成 failed 或删掉。
        try {
          const { getLongTaskManager } = await import("../longtask/index.ts");
          getLongTaskManager().checkpoint(task.id, {
            status: "timeout",
            timeoutMs: cfg.session_timeout_ms,
            lastError: `${TIMEOUT_REASON}（>${cfg.session_timeout_ms}ms）`,
          });
        } catch (err) {
          this.log("warn", `任务 ${task.id} 写超时检查点失败：${(err as Error).message}`);
        }
        return this.finish(
          task.id,
          workerId,
          sessionKey,
          runId,
          "paused",
          `${TIMEOUT_REASON}（>${cfg.session_timeout_ms}ms），停下等恢复协议`,
        );
      }

          return this.finish(task.id, workerId, sessionKey, runId, null, "");
    } finally {
      this.releaseTaskLocks(task.id, workerId);
    }
  }

  /**
   * 统一收尾：handler 正常返回时按 taskState 条件落账，用原 worker 放锁、更新 worker 行，
   * stage A 口径只有真正终态（done/failed/cancelled）才跑 afterSettle。
   * 最终状态从数据库回读，不直接相信 handler 的字段。
   */
  private async finalizeAgenda(
    context: AgendaHandlerContext,
    report: AgendaHandlerResult,
  ): Promise<WorkerRunReport> {
    const { taskId, workerId, sessionKey } = context;
    // 锁属主不匹配说明这一轮已被新 worker 接管：旧 worker 什么都不许写，
    // 既不能把新 worker 的任务改成 failed，也不能放别人的锁、更新自己的 worker 行、
    // 跑 afterSettle。只记错误并返回失败报告；状态由接管方负责收口。
    try {
      this.assertAgendaLockOwner(context);
    } catch (err) {
      const reason = `任务 ${taskId} agenda 收尾失败：${errorMessageOf(err)}`;
      this.log("error", reason);
      return {
        taskId,
        workerId,
        sessionKey,
        runId: report.runId,
        outcome: "failed",
        state: null,
        detail: reason,
      };
    }
    const requested = report.taskState;
    if (requested !== undefined) {
      // 状态只接受落账用的非运行态；运行时拒绝 TS 类型挡不住的坏输入。
      if ((requested.state as string) === "running" || (requested.state as string) === "queued") {
        return await this.failAgendaFinalize(context, report, `非法任务状态 ${requested.state}`);
      }
      // report.state 是报告字段，taskState.state 是请求写入的状态，二者必须严格一致。
      // awaiting_approval 也不能绕过：不一致就落账前拒绝，走统一失败收尾。
      if (report.state !== requested.state) {
        return await this.failAgendaFinalize(
          context,
          report,
          `报告状态 ${String(report.state)} 与请求状态 ${requested.state} 不一致`,
        );
      }
    }
    let state: TaskState | null;
    try {
      state = this.applyAgendaTaskState(context, requested);
    } catch (err) {
      // 条件写状态失败（任务已被别人改掉/写库出错）：按失败收尾，绝不把锁当成功放掉。
      return await this.failAgendaFinalize(context, report, `写任务状态失败：${errorMessageOf(err)}`);
    }
    const current = getTask(this.db, taskId);
    const finalState = current?.state ?? state ?? report.state;
    // 顺序是有意的：先条件落任务状态；放锁、更新 worker 行各自隔离，失败只记日志，
    // 不能因为这两步失败重新进入 handler 异常路径、更不能把任务改回 running。
    try {
      this.releaseAgendaLock(context);
    } catch (err) {
      this.log("error", `任务 ${taskId} agenda 放锁失败：${errorMessageOf(err)}`);
    }
    try {
      this.updateAgendaWorker(context, finalState);
    } catch (err) {
      this.log("error", `任务 ${taskId} agenda 更新 worker 行失败：${errorMessageOf(err)}`);
    }
    const outcome = this.agendaOutcomeOf(finalState);
    this.runAfterSettle(taskId, outcome);
    return {
      taskId,
      workerId,
      sessionKey,
      runId: report.runId,
      outcome,
      state: finalState,
      detail: report.detail,
    };
  }

  /**
   * 落状态之前发现 handler 报告非法：统一按 failed 写一次，然后走同样的锁/worker 收尾。
   * 状态更新失败必须显式报错，不能把任务留在 running。
   */
  private async failAgendaFinalize(
    context: AgendaHandlerContext,
    report: AgendaHandlerResult,
    reason: string,
  ): Promise<WorkerRunReport> {
    const { taskId, workerId, sessionKey } = context;
    const message = `任务 ${taskId} agenda handler 报告无效：${reason}`;
    this.log("error", message);
    let state: TaskState | null;
    try {
      const after = setTaskState(this.db, taskId, "failed", { reason: message, blocked_on: null });
      if (after === null || after.state !== "failed") {
        throw new Error(`写 failed 未生效（当前状态 ${after?.state ?? getTask(this.db, taskId)?.state ?? "不存在"}）`);
      }
      state = after.state;
    } catch (err) {
      // 状态写不进去也要显式失败：先记错，再用最后一次条件写尝试把 running 收掉。
      this.log("error", `任务 ${taskId} 失败收尾写状态失败：${errorMessageOf(err)}`);
      let recovered: TaskRow | null = null;
      try {
        recovered = setTaskState(this.db, taskId, "failed", {
          expect: ["running"],
          reason: `失败收尾兜底：${errorMessageOf(err)}`,
          blocked_on: null,
        });
      } catch (inner) {
        this.log("error", `任务 ${taskId} 失败收尾兜底写也失败：${errorMessageOf(inner)}`);
      }
      state = recovered?.state ?? getTask(this.db, taskId)?.state ?? report.state;
    }
    // 和正常收尾同样的隔离顺序：原 worker 放锁、更新原 worker 行，各自 try/catch。
    try {
      this.releaseAgendaLock(context);
    } catch (err) {
      this.log("error", `任务 ${taskId} agenda 失败收尾放锁失败：${errorMessageOf(err)}`);
    }
    try {
      this.updateAgendaWorker(context, state);
    } catch (err) {
      this.log("error", `任务 ${taskId} agenda 失败收尾更新 worker 行失败：${errorMessageOf(err)}`);
    }
    this.runAfterSettle(taskId, state === "failed" ? "failed" : "left");
    return {
      taskId,
      workerId,
      sessionKey,
      runId: report.runId,
      outcome: "failed",
      state,
      detail: message,
    };
  }

  /** handler 抛错也走统一收尾：默认 failed；副作用不确定转 paused + blocked_on=human。 */
  private async finalizeAgendaError(context: AgendaHandlerContext, err: unknown): Promise<WorkerRunReport> {
    const message = errorMessageOf(err);
    this.log("error", `任务 ${context.taskId} agenda handler 抛错：${message}`);
    const uncertain = isAgendaUncertainError(err);
    const reason = uncertain
      ? `飞书写副作用不确定，未确认是否创建日程，转人工：${message}`
      : `agenda handler 抛错：${message}`;
    return await this.finalizeAgenda(context, {
      taskId: context.taskId,
      workerId: context.workerId,
      sessionKey: context.sessionKey,
      runId: null,
      outcome: uncertain ? "paused" : "failed",
      state: uncertain ? "paused" : "failed",
      detail: reason,
      taskState: {
        state: uncertain ? "paused" : "failed",
        reason,
        blockedOn: uncertain ? { type: "human", reason } : undefined,
      },
    });
  }

  private applyAgendaTaskState(
    context: AgendaHandlerContext,
    requested: AgendaTaskState | undefined,
  ): TaskState | null {
    if (requested === undefined) return null;
    if ((requested.state as string) === "running" || (requested.state as string) === "queued") {
      throw new Error(`非法任务状态 ${requested.state}`);
    }
    const before = getTask(this.db, context.taskId);
    if (before === null) throw new Error(`任务 ${context.taskId} 收尾时不存在`);
    if (before.state === "awaiting_approval" && requested.state === "awaiting_approval") {
      // 飞书手已经改过状态：只对齐报告，不重复写事件。
      return before.state;
    }
    if (before.state !== "running") {
      // 手已经改过状态且和 handler 请求不一致：不覆盖，报告以数据库为准。
      this.log(
        "warn",
        `任务 ${context.taskId} 已被改成 ${before.state}，不重复写 ${requested.state}`,
      );
      return before.state;
    }
    const after = setTaskState(this.db, context.taskId, requested.state, {
      expect: ["running"],
      reason: requested.reason,
      ...(requested.blockedOn === undefined ? { blocked_on: null } : { blocked_on: requested.blockedOn }),
    });
    if (after === null) throw new Error(`任务 ${context.taskId} 已不是 running，收尾写 ${requested.state} 失败`);
    return after.state;
  }

  private releaseAgendaLock(context: AgendaHandlerContext): void {
    this.assertAgendaLockOwner(context);
    const resource = `task:${context.taskId}`;
    if (getLock(this.db, resource) !== null && !releaseLock(this.db, resource, { taskId: context.taskId, workerId: context.workerId })) {
      throw new Error(`任务 ${context.taskId} 的原 worker ${context.workerId} 放锁失败`);
    }
  }

  /** 只校验锁属主，不做任何写入；finalizeAgenda 在落状态前先调用它。 */
  private assertAgendaLockOwner(context: AgendaHandlerContext): void {
    const resource = `task:${context.taskId}`;
    const lock = getLock(this.db, resource);
    if (lock !== null && (lock.task_id !== context.taskId || lock.worker_id !== context.workerId)) {
      throw new Error(
        `任务 ${context.taskId} 的锁属主不匹配：期望 ${context.workerId}，实际 ${lock.worker_id}；不释放别人的锁`,
      );
    }
  }

  private updateAgendaWorker(context: AgendaHandlerContext, state: TaskState | null): void {
    upsertWorker(this.db, {
      id: context.workerId,
      task_id: context.taskId,
      role: "worker",
      session_key: context.sessionKey,
      status: state ?? "unknown",
      run_epoch: Number(getTask(this.db, context.taskId)?.run_epoch ?? context.runEpoch),
    });
  }

  private agendaOutcomeOf(finalState: TaskState | null): WorkerRunReport["outcome"] {
    // 阶段 A：only done/failed/cancelled 是真正终态；paused（副作用不确定/超时等人）
    // 和 awaiting_approval（等审批）都不是终态，不触发 afterSettle。
    if (finalState === "done") return "done";
    if (finalState === "failed" || finalState === "cancelled") return "failed";
    return "left";
  }

  /**
   * 2026-12-17 提速：afterSettle（里程碑小结、跑偏裁判）可能要调两次模型（实测 4–11s），
   * 以前在 finish 里 await，把整个派发 tick 拖住。这里放后台跑，不占 tick、不挡下一个任务；
   * 任务状态和锁在调用前已经收好。失败只记日志。
   */
  private runAfterSettle(
    taskId: string,
    outcome: WorkerRunReport["outcome"],
    dbOpen = this.isDbOpen(),
  ): void {
    if (this.afterSettle === null || outcome === "left" || !dbOpen) return;
    const hook = this.afterSettle;
    const job = Promise.resolve()
      .then(() => hook({ taskId, outcome }))
      .then(() => undefined)
      .catch((err: unknown) => {
        this.log("warn", `任务 ${taskId} 结算之后收尾失败：${(err as Error).message}`);
      })
      .finally(() => {
        // afterSettle 可能把任务推进到下一段并放回 queued；醒了马上扫。
        this.wake();
      });
    this.background.add(job);
    void job.finally(() => {
      this.background.delete(job);
    });
  }

  /** 等所有后台收尾跑完（测试用；也让停机时能确认收口）。 */
  async waitForBackground(): Promise<void> {
    while (this.background.size > 0) {
      await Promise.allSettled([...this.background]);
    }
  }

  /**
   * 派发通道没就绪：把任务原样放回 queued（不动 run_epoch），放锁、更新 worker 行。
   * 用 bumpEpoch=false：这一轮根本没起会话，没有旧工人需要 fencing；
   * 每 bump 一次 epoch 都会让 idempotencyKey 换一个，白白绕过网关的幂等去重。
   */
  private returnToQueue(
    taskId: string,
    workerId: string,
    sessionKey: string,
    attempt: number,
    message: string,
  ): WorkerRunReport {
    const back = requeueTask(this.db, taskId, {
      reason: `派发通道没就绪（第 ${attempt} 次）：${message}`,
      bumpEpoch: false,
      expect: ["running"],
    });
    this.releaseTaskLocks(taskId, workerId);
    try {
      upsertWorker(this.db, {
        id: workerId,
        task_id: taskId,
        role: "worker",
        session_key: sessionKey,
        status: back?.state ?? "unknown",
        run_epoch: Number(back?.run_epoch ?? 0),
      });
    } catch {
      // worker 行写不了不影响任务回队
    }
    this.log("warn", `任务 ${taskId} 派发失败，已放回队列（第 ${attempt} 次）：${message}`);
    return {
      taskId,
      workerId,
      sessionKey,
      runId: null,
      outcome: "left",
      state: back?.state ?? null,
      detail: `派发通道没就绪：${message}`,
    };
  }

  /**
   * 收尾：按强制结论或步的统计给任务定状态，放锁，更新 worker 行，再跑「结算之后」的收尾。
   * 任何一步失败都不许把任务留在 running —— 留在 running 就是「永远卡住」。
   *
   * 为什么是 async：里程碑快照、阶段小结要落盘/调模型（src/dispatch/after-settle.ts）。
   * 收尾钩子永远在状态已经定完、锁已经放开之后才跑，所以它慢不拖累任务状态。
   */
  private async finish(
    taskId: string,
    workerId: string,
    sessionKey: string,
    runId: string | null,
    forced: "failed" | "paused" | null,
    detail: string,
  ): Promise<WorkerRunReport> {
    let outcome: "done" | "failed" | "paused" | "left" = "left";
    let state: TaskState | null = null;
    let reason: string | null = detail;

    // 网关关掉/账本被关之后 tick 可能还在等会话：这时什么都写不了，
    // 一句写清就收手，别拿四五个「database is not open」糊日志。恢复协议下次会接住。
    if (!this.isDbOpen()) {
      this.log("warn", `任务 ${taskId} 收尾时账本已关闭：状态留在原值，交给下次启动的恢复协议`);
      return { taskId, workerId, sessionKey, runId, outcome, state, detail: "账本已关闭，未收尾" };
    }
    const dbOpen = true;

    try {
      const report = detail.startsWith(NEEDS_INPUT_PREFIX)
        // 工人需要人补文件夹：借 error 通道上来，但走 settle 的 needs-input 分支
        // 落 paused + blocked_on，不判 failed、也不当超时重排（契约 4/7）。
        ? settleTask(this.db, taskId, { errorReason: detail })
        : forced === "failed"
          ? settleTask(this.db, taskId, { errorReason: detail })
          : forced === "paused"
            ? settleTask(this.db, taskId, { timeoutReason: detail })
            : settleTask(this.db, taskId);
      outcome = report.outcome;
      state = report.state;
      reason = report.reason;
      this.log(
        outcome === "done" ? "info" : "warn",
        `任务 ${taskId} 会话结束：${outcome}（${reason ?? "无原因"}）`,
      );
    } catch (err) {
      // 定状态自己抛错时，至少把 running 收掉：failed 是能让人看见的那一端。
      this.log("error", `任务 ${taskId} 定状态失败：${(err as Error).message}`);
      try {
        const after = setTaskState(this.db, taskId, "failed", {
          reason: `定状态失败：${(err as Error).message}`,
          blocked_on: null,
          expect: ["running"],
        });
        if (after !== null) {
          state = after.state;
          outcome = "failed";
          reason = after.state_reason;
        }
      } catch (inner) {
        this.log("error", `任务 ${taskId} 兜底改 failed 也失败：${(inner as Error).message}`);
      }
    }

    this.releaseTaskLocks(taskId, workerId);

    try {
      upsertWorker(this.db, {
        id: workerId,
        task_id: taskId,
        role: "worker",
        session_key: sessionKey,
        status: state ?? "unknown",
        run_epoch: Number(getTask(this.db, taskId)?.run_epoch ?? 0),
      });
    } catch (err) {
      this.log("warn", `任务 ${taskId} 更新 worker 行失败：${(err as Error).message}`);
    }

    // 结算之后：里程碑快照 → 阶段小结 → 推进里程碑 → 记重排点（src/dispatch/after-settle.ts）。
    // 状态已经定完、锁已经放开才开始跑；2026-12-17 起放后台，不等它跑完再结束 tick。
    this.runAfterSettle(taskId, outcome, dbOpen);
    // 这个任务收尾后可能还有 queued（包括审批重排的新一轮）：立刻叫醒，不等 5s 轮询。
    this.wake();

    return { taskId, workerId, sessionKey, runId, outcome, state, detail: reason ?? "" };
  }

  /** node:sqlite 的 DatabaseSync 有 isOpen；老版本没有就当开着试，写失败自有 catch。 */
  private isDbOpen(): boolean {
    const db = this.db as unknown as { isOpen?: boolean };
    return typeof db.isOpen === "boolean" ? db.isOpen : true;
  }
}
