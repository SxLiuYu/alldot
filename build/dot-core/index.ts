/**
 * index.ts —— dot-core 插件的入口（方案 B.4：jiti 直载 TypeScript，不打包）。
 *
 * 这一层只做接线，不做业务：
 *   1. 跑 A.7 两条启动断言（只读 api.config，失败就抛，让 allbot 判定加载失败）
 *   2. 读配置：`<dotDir>/config.json` 打底，`plugins.entries.dot-core.config`（api.pluginConfig）
 *      覆盖其上——这样两个位置写都算数，不会「写进 allbot.json 却被静默忽略」。
 *      例外：notify / voice / mobile_access 只有 dot-bridge 读，源是
 *      `~/.allbot/dot/config.json`，写进插件配置不会生效（加载时打 warn）。
 *   3. 打开账本并迁移；写心跳（keeper 的 fail-closed 判据，见 src/hands/heartbeat.ts）
 *   4. 接上：练习手 + 身份钩子、内置工具治理钩子、锚点钩子、gateway_start 恢复、桥路由
 *   5. gateway_start 起派发器（取活循环），gateway_stop 停（src/dispatch/）
 *
 * 顺序有讲究：断言在开账本之前（断言不过不留下建了一半的 dot.db）；心跳在账本就绪之后
 * （账本没好就不该让 keeper 以为一切正常）。
 *
 * 本文件不写 allbot.json、不碰 ~/.dsh、不起服务；装载与配置改动写在
 * build/dot-core/安装说明.md 里，由安装的人执行。
 */

import { dirname, join } from "node:path";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  migrate,
  openLedger,
  recordSpend,
  recover,
  appendEvent,
  listTasks,
  createTask,
  SCHEMA_VERSION,
  verifyLedger,
  type LedgerDb,
} from "./src/ledger/index.ts";
import {
  TIGHT_FREE_BYTES,
  freeBytesAt,
  gbToBytes,
  sweepSnapshotsAsync,
} from "./src/maintenance/index.ts";
import {
  registerBridgeRoutes,
  resolveDotPaths,
  type DotPaths,
} from "./src/bridge/index.ts";
import { configureOutboxHost, submitToOutbox } from "./src/bridge/outbox-host.ts";
import {
  assertStartup,
  configPathIn,
  loadConfig,
  parseConfig,
  type DotCoreConfig,
  type StartupCheck,
} from "./src/config.ts";
import { DOT_CORE_CONFIG_SCHEMA } from "./src/config-schema.ts";
import {
  MODEL_JUDGE_TIMEOUT_MS,
  modelJudgeMemoKey,
  runModelJudge,
  type ApprovalJudge,
  type ModelJudgeVerdict,
} from "./src/gate/model-judge.ts";
import {
  Heartbeat,
  heartbeatPathIn,
  IdentityTable,
  PRACTICE_TOOL_NAME,
  createPracticeTool,
  createFeishuHand,
  readFeishuCredsFromFile,
  resolveWecomPaths,
  registerIdentityHook,
  registerBuiltinHooks,
  type BuiltinGovernor,
  type HandDeps,
} from "./src/hands/index.ts";
import { handRegistrations, toHandToolSpec, type HandRegistration, type HandRuntimeEnv } from "./src/hands/registry.ts";
import {
  FEISHU_TOOL_NAME,
  createHandTool,
  type HandToolSpec,
} from "./src/hands/hand-tool.ts";
import { createRecallPluginTool, RECALL_TOOL_NAME, registerAnchorHook } from "./src/context/index.ts";
import { afterSettle, createZCodeForeman, Dispatcher } from "./src/dispatch/index.ts";
import { createLocalWorkerRuntime, createPoolModelComplete } from "./src/dispatch/local-worker.ts";
import { checkPoolSystemAtStartup } from "./src/dispatch/pool-system-check.ts";
import { createZCodeWorkerRuntime, type ZCodeWorkerRuntime } from "./src/dispatch/zcode-worker.ts";
import { createWorkerRouter } from "./src/dispatch/worker-router.ts";
import { ProactiveMonitor, type CalendarEventSeen, type FailedTaskSeen, type SourceEventInput, type Trigger } from "./src/proactive/index.ts";
import { runProactiveHeartbeatCheck } from "./src/proactive/heartbeat.ts";
import { runSuggestTick } from "./src/proactive/suggest.ts";
import { runPendingDigest } from "./src/proactive/pending-digest.ts";
import { runWeeklyDigest } from "./src/proactive/weekly-digest.ts";
import { createSystemArchiveLoop } from "./src/proactive/system-archive-loop.ts";
import { handleSystemEventsHttp } from "./src/proactive/system-events.ts";
import { buildWorkDigest, buildWorkMonitorIntent, parseSourceHealth, updateSourceHealth, type PatrolSource } from "./src/proactive/collect.ts";
import { wireInspectionConfirmAfterSettle } from "./src/proactive/inspection-confirm.ts";
import { lastConclusion } from "./src/bridge/push.ts";
import {
  ingestAgendaSource,
  type IngestResult,
} from "./src/agenda/ingest.ts";
import { recoverAgenda, recoverAgendaSideEffects } from "./src/agenda/recovery.ts";
import { createAgendaHandler } from "./src/agenda/coordinator.ts";
import { cleanupExpiredAgendaArtifacts } from "./src/agenda/retention.ts";
import type { PlannerConfig } from "./src/agenda/planner.ts";
import type { FeishuHandLike } from "./src/agenda/feishu-calendar.ts";
import { createEmailRunner } from "./src/hands/index.ts";
import { runDriftCheck } from "./src/drift/index.ts";
import { createSayRewriter } from "./src/say/index.ts";
import { createReplyService } from "./src/reply/index.ts";
import { createFeishuUpcomingLister } from "./src/reply/feishu-schedule.ts";
import { getPersonalizeStore, personaSegments } from "./src/personalize/index.ts";
import { buildMemoryContext, getMemoryStore } from "./src/memory/index.ts";
import { extractFromReply } from "./src/memory/reply-extract.ts";
import { listEmailMessages, type EmailMessageRow } from "./src/reply/email-query.ts";
import { formatTodoRulesSummary, readTodoRulesFile, todoCaveatText, wecomLagDetail } from "./src/reply/todo-source.ts";
import { readRecentMessages, wecomStaleness } from "./src/hands/wecom.ts";
import { createReplyHandsToolRunner } from "./src/hands/catalog.ts";
import { collectMetrics } from "./src/selfeval/index.ts";
import { skillIndexPath } from "./src/skills/index.ts";
import { createLiveAutoApproveMaxTier } from "./src/runtime/live-config.ts";
import { claimDispatcherLock, clearOwnedDispatcherLock } from "./src/runtime/dispatcher-lock.ts";
import { proposeImprovementsWithReason, proposalsToday } from "./src/selfimprove/index.ts";
import { runHealthCheck } from "./src/selfimprove/health.ts";
import { deployReadyPatch, generatePatchForProposal } from "./src/selfimprove/pipeline.ts";
import {
  registerHookCompat,
  type PluginApiLike,
  type PluginDefinitionLike,
  type SubagentRuntimeLike,
} from "./src/plugin-api.ts";

/** 与 package.json 的 version 一致（有测试比对）。 */
export const PLUGIN_VERSION = "0.3.0";
export const PLUGIN_ID = "dot-core";

export interface DotCoreOptions {
  /** 覆盖 home（默认 os.homedir()）。 */
  home?: string;
  /** 覆盖 `~/.allbot/dot`。 */
  dotDir?: string;
  ledgerPath?: string;
  tokenPath?: string;
  keepPath?: string;
  /** 覆盖 dot 配置文件路径（默认 <dotDir>/config.json）。 */
  configPath?: string;
  /** snapshots 根（默认 <dotDir>/snapshots）。 */
  snapshotsRoot?: string;
  /** 心跳间隔毫秒；默认 60000，0 = 只写一次不设定时器（测试用）。 */
  heartbeatIntervalMs?: number;
  /** 常驻清理间隔毫秒；默认 24 小时，测试可缩短。 */
  retentionIntervalMs?: number;
  /** 测试用：覆盖常驻清理每次调用的时钟（同日去重仍按真实日期）。 */
  retentionNow?: () => number;
  /** 直接给配置对象（测试用；给了就不读文件，也不叠 pluginConfig）。 */
  config?: DotCoreConfig;
  /** 测试用：替掉邮箱探针，不启动 Python、不连接邮箱。 */
  proactiveEmailRunner?: ReturnType<typeof createEmailRunner>;
  /** 测试用：替掉工作巡检采集器的邮箱读取（默认直读本机 email.json 调 listEmailMessages）。 */
  collectorEmailReader?: (sinceMs: number) => Promise<EmailReadResult>;
  /** 测试用：覆盖主动心跳自检的通知发送（默认走桥 /notify 的 text 直发）。 */
  proactiveNotifier?: (text: string) => Promise<void>;
}

export interface DotCoreHandle {
  db: LedgerDb;
  config: DotCoreConfig;
  paths: DotPaths;
  checks: StartupCheck[];
  identity: IdentityTable;
  heartbeat: Heartbeat;
  governor: BuiltinGovernor;
  /** 取活循环。测试可以直接调 tickOnce()，不必起网关。 */
  dispatch: Dispatcher;
  /** 停心跳、停派发、关账本。网关关闭时调用；测试也必须调，否则 Windows 删不掉临时目录。 */
  stop: () => void;
}

function unrefTimer(timer: unknown): void {
  (timer as { unref?(): void } | undefined)?.unref?.();
}

function ignoreCloseError(): undefined {
  return undefined;
}

function envOptions(): DotCoreOptions {
  const env = process.env;
  const opts: DotCoreOptions = {};
  if (env["DOT_CORE_HOME"]) opts.home = env["DOT_CORE_HOME"];
  if (env["DOT_CORE_DOT_DIR"]) opts.dotDir = env["DOT_CORE_DOT_DIR"];
  if (env["DOT_CORE_LEDGER"]) opts.ledgerPath = env["DOT_CORE_LEDGER"];
  if (env["DOT_CORE_BRIDGE_TOKEN"]) opts.tokenPath = env["DOT_CORE_BRIDGE_TOKEN"];
  if (env["DOT_CORE_KEEP_FILE"]) opts.keepPath = env["DOT_CORE_KEEP_FILE"];
  if (env["DOT_CORE_CONFIG_FILE"]) opts.configPath = env["DOT_CORE_CONFIG_FILE"];
  if (env["DOT_CORE_SNAPSHOTS_DIR"]) opts.snapshotsRoot = env["DOT_CORE_SNAPSHOTS_DIR"];
  return opts;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 同一个进程里可能装两份 dot-core：网关先 `[gateway]` 加载一次、再 `[plugins]` 加载一次
 * （两个 jiti 模块副本，模块级变量互不可见）。派发器有账本锁（`lockKey`）挡着，
 * 但恢复协议、30 分钟快照巡检、心跳是各跑各的：2026-11-27 17:01 的启动日志里
 * 「恢复协议」出现两次，快照全树扫描（18 万个文件）也跟着跑两遍。
 *
 * 用 globalThis 上一个 symbol 记「这份账本的常驻工作已经有人接了」：
 * 第一份拿到所有权，后面那份只挂手 / 钩子 / 路由，恢复和定时器交给第一份。
 * stop() 时释放，所以测试里「起一份、停掉、再起一份（同一个账本）」仍然是正常的主份。
 */
const PRIMARY_CLAIM = Symbol.for("dot-core.primary");
interface PrimaryClaim {
  ledgerPath: string;
  at: string;
}
function claimPrimary(ledgerPath: string): boolean {
  const store = globalThis as unknown as Record<symbol, unknown>;
  const held = store[PRIMARY_CLAIM] as PrimaryClaim | undefined;
  if (held !== undefined && held.ledgerPath === ledgerPath) return false;
  store[PRIMARY_CLAIM] = { ledgerPath, at: new Date().toISOString() } satisfies PrimaryClaim;
  return true;
}
function releasePrimary(ledgerPath: string): void {
  const store = globalThis as unknown as Record<symbol, unknown>;
  const held = store[PRIMARY_CLAIM] as PrimaryClaim | undefined;
  if (held !== undefined && held.ledgerPath === ledgerPath) delete store[PRIMARY_CLAIM];
}

type LogLineFn = (level: "info" | "warn" | "error", message: string) => void;

// ── I4：桥路由装配 + 自我优化审批流转（batch 3）────────────────────────────────

interface BridgeRoutesInput {
  api: PluginApiLike;
  db: LedgerDb;
  config: DotCoreConfig;
  configFile: string;
  paths: DotPaths;
  selfImproveRoot: string;
  completeJson: (p: string) => Promise<string>;
  say: ReturnType<typeof createSayRewriter> | undefined;
  reply: ReturnType<typeof createReplyService>;
  agendaFeishu: FeishuHandLike | undefined;
  log: LogLineFn;
  onWorkQueued: () => void;
}

interface SelfImproveFlowInput {
  db: LedgerDb;
  config: DotCoreConfig;
  completeJson: (p: string) => Promise<string>;
  selfImproveRoot: string;
  paths: DotPaths;
  log: LogLineFn;
}

interface ApprovalDecidedInput {
  decision: string;
  approval: { detail_json?: string | null };
}

function parseApprovalDetail(detailJson: string | null | undefined): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(detailJson ?? "{}");
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function stringFieldOf(from: Record<string, unknown>, key: string): string {
  const value = from[key];
  return typeof value === "string" ? value : "";
}

function buildProposalCard(detail: Record<string, unknown>, proposalId: string): {
  id: string;
  kind: "config" | "prompt" | "code";
  target: string;
  why: string;
  evidence: string;
  proposedChange: string;
  risk: string;
  expectedGain: string;
} {
  const kindRaw = typeof detail["kind"] === "string" ? detail["kind"] : "code";
  const kind: "config" | "prompt" | "code" = kindRaw === "config" || kindRaw === "prompt" ? kindRaw : "code";
  const camel = stringFieldOf(detail, "proposedChange");
  return {
    id: proposalId,
    kind,
    target: stringFieldOf(detail, "target"),
    why: stringFieldOf(detail, "why"),
    evidence: stringFieldOf(detail, "evidence"),
    proposedChange: camel !== "" ? camel : stringFieldOf(detail, "proposed_change"),
    risk: stringFieldOf(detail, "risk"),
    expectedGain: stringFieldOf(detail, "expectedGain"),
  };
}

function deployPatchApproval(flow: SelfImproveFlowInput, pipeline: Parameters<typeof deployReadyPatch>[0], patchId: string): { ok: boolean; reason: string } {
  let res: { ok: boolean; reason: string; backupDir?: string | null; reloadRequested?: boolean };
  try {
    res = deployReadyPatch(pipeline, patchId);
  } catch (err) {
    res = { ok: false, reason: (err as Error).message };
  }
  appendEvent(flow.db, {
    type: res.ok ? "self_deploy_done" : "self_deploy_failed",
    payload: { patch_id: patchId, reason: res.reason, backup: res.backupDir ?? null, reload: res.reloadRequested ?? null },
  });
  flow.log(res.ok ? "info" : "warn", `自我优化补丁 ${patchId} 上机${res.ok ? "成功" : "失败"}：${res.reason}`);
  return { ok: res.ok, reason: res.reason };
}

async function generateProposalPatch(flow: SelfImproveFlowInput, pipeline: Parameters<typeof generatePatchForProposal>[0], detail: Record<string, unknown>, proposalId: string): Promise<{ ok: boolean; reason: string }> {
  const proposal = buildProposalCard(detail, proposalId);
  if (proposal.target === "" || proposal.proposedChange === "") {
    return { ok: false, reason: "这张卡缺少目标或改动内容，没法生成补丁" };
  }
  try {
    const r = await generatePatchForProposal(pipeline, proposal);
    flow.log(r.ok ? "info" : "warn", `提案 ${proposalId} 生成补丁${r.ok ? "成功" : "没成"}：${r.reason}`);
    if (!r.ok) return { ok: false, reason: `补丁没生成：${r.reason}` };
    return {
      ok: true,
      reason: r.approvalId === null
        ? "补丁已生成，但上机确认卡没发出来"
        : "补丁已生成并通过测试，又发了一张上机确认卡给你",
    };
  } catch (err) {
    return { ok: false, reason: `生成补丁出错：${(err as Error).message}` };
  }
}

async function handleApprovalDecided(flow: SelfImproveFlowInput, approvalArgs: ApprovalDecidedInput): Promise<{ ok: boolean; reason: string } | null> {
  if (approvalArgs.decision !== "approved") return null;
  const detail = parseApprovalDetail(approvalArgs.approval.detail_json);
  if (detail === null) return null;
  const proposalId = typeof detail["proposal_id"] === "string" ? detail["proposal_id"] : "";
  if (proposalId === "") return null;
  const patchId = typeof detail["patch_id"] === "string" ? detail["patch_id"] : "";
  const pipeline = {
    db: flow.db,
    root: flow.selfImproveRoot,
    config: flow.config,
    complete: flow.completeJson,
    reloadRequestPath: join(flow.paths.dotDir, "state", "reload-request.json"),
    logger: flow.log,
  };
  if (patchId !== "") return deployPatchApproval(flow, pipeline, patchId);
  return await generateProposalPatch(flow, pipeline, detail, proposalId);
}

function installBridgeRoutes(input: BridgeRoutesInput): void {
  const { api, db, config, configFile, paths, selfImproveRoot, completeJson, say, reply, agendaFeishu, log } = input;
  const flow: SelfImproveFlowInput = { db, config, completeJson, selfImproveRoot, paths, log };
  registerBridgeRoutes(
    api as unknown as Parameters<typeof registerBridgeRoutes>[0],
    {
      db,
      tokenPath: paths.tokenPath,
      keepPath: paths.keepPath,
      onWorkQueued: input.onWorkQueued,
      selfImproveConfig: config,
      configPath: configFile,
      systemEventsHttp: handleSystemEventsHttp,
      feishu: agendaFeishu,
      onApprovalDecided: async (approvalArgs) => await handleApprovalDecided(flow, approvalArgs),
      ...(say === undefined ? {} : { say }),
      reply,
    },
  );
  log(
    "info",
    `已挂桥路由（token ${paths.tokenPath}，keep ${paths.keepPath}，说人话改写 ${say === undefined ? "关" : "开"}）`,
  );
}

// ── I5：子任务运行时装配（宿主 / 本机工人回退 + 无头工人灰度）────────────────────

interface SubagentRuntimeInput {
  api: PluginApiLike;
  db: LedgerDb;
  config: DotCoreConfig;
  paths: DotPaths;
  handDeps: HandDeps;
  handTools: HandToolSpec[];
  identity: IdentityTable;
  liveAutoApprove: ReturnType<typeof createLiveAutoApproveMaxTier>;
  snapshotsRoot: string;
  log: LogLineFn;
}

interface SubagentRuntimeResult {
  subagent: SubagentRuntimeLike | undefined;
  runtimeSource: string;
  zcodeForeman: ReturnType<typeof createZCodeForeman> | undefined;
  zcodeWorker: ZCodeWorkerRuntime | undefined;
}

function createLocalWorkerFallback(input: SubagentRuntimeInput, zcodeForeman: ReturnType<typeof createZCodeForeman> | undefined): SubagentRuntimeLike | undefined {
  try {
    return createLocalWorkerRuntime({
      db: input.db,
      config: input.config,
      logger: input.log,
      handDeps: {
        notify: input.handDeps.notify,
        snapshotsRoot: input.snapshotsRoot,
        identity: input.identity,
        liveSettings: { autoApproveMaxTier: input.liveAutoApprove, refreshDataClasses: input.liveAutoApprove.refreshDataClasses },
      },
      extraHands: input.handTools,
      enableRecall: true,
      skillIndexPath: skillIndexPath(input.paths.dotDir),
      ...(zcodeForeman === undefined ? {} : { zcode: zcodeForeman }),
      onUsage: (usageInput) => {
        try {
          recordSpend(input.db, {
            task_id: usageInput.taskId,
            model: usageInput.model,
            input_tokens: usageInput.usage.input_tokens,
            output_tokens: usageInput.usage.output_tokens,
          });
        } catch (err) {
          input.log("warn", `任务 ${usageInput.taskId} 用量记账失败：${(err as Error).message}`);
        }
      },
    });
  } catch (workerErr) {
    input.log("error", `本机工人也建不起来，派发器待命：${(workerErr as Error).message}`);
    return undefined;
  }
}

function wrapZcodeRouter(input: SubagentRuntimeInput, fallbackSubagent: SubagentRuntimeLike): { subagent: SubagentRuntimeLike; zcodeWorker: ZCodeWorkerRuntime | undefined } {
  let zcodeWorker: ZCodeWorkerRuntime;
  try {
    zcodeWorker = createZCodeWorkerRuntime({
      db: input.db,
      snapshotsRoot: input.snapshotsRoot,
      hookScript: fileURLToPath(new URL("../tools/zcode-hook.mjs", import.meta.url)),
      approvalWaitMs: input.config.approvals.inline_wait_ms,
      runTimeoutMs: input.config.dispatch.session_timeout_ms,
      autoApproveMaxTier: input.liveAutoApprove,
      lockKey: "dot-core.zcode-worker",
      logger: input.log,
    });
    const routed = createWorkerRouter({
      db: input.db,
      primary: zcodeWorker,
      fallback: fallbackSubagent,
      maxTier: () => input.config.dispatch.zcode_worker_max_tier,
      enabled: () => input.config.dispatch.zcode_worker,
      logger: input.log,
    });
    input.log(
      "info",
      `无头工人灰度已开：判定档 ≤ ${input.config.dispatch.zcode_worker_max_tier} 的任务派无头工人，其余仍走本机工人`,
    );
    return { subagent: routed, zcodeWorker };
  } catch (err) {
    input.log("warn", `无头工人建不起来，仍走本机工人：${(err as Error).message}`);
    return { subagent: fallbackSubagent, zcodeWorker: undefined };
  }
}

function createSubagentRuntime(input: SubagentRuntimeInput): SubagentRuntimeResult {
  const zcodeForeman = input.config.dispatch.zcode_foreman
    ? createZCodeForeman({
        db: input.db,
        snapshotsRoot: input.snapshotsRoot,
        hookScript: fileURLToPath(new URL("../tools/zcode-hook.mjs", import.meta.url)),
        approvalWaitMs: input.config.approvals.inline_wait_ms,
        autoApproveMaxTier: input.liveAutoApprove,
        logger: input.log,
      })
    : undefined;
  let subagent: SubagentRuntimeLike | undefined;
  let runtimeSource = "宿主";
  let zcodeWorker: ZCodeWorkerRuntime | undefined;
  try {
    subagent = input.api.runtime?.subagent;
    if (subagent === undefined) throw new Error("api.runtime.subagent 不可用");
  } catch (err) {
    runtimeSource = "本机工人";
    input.log("warn", `宿主运行时不可用，改用本机工人（不依赖网关 WS 权限）：${(err as Error).message}`);
    subagent = createLocalWorkerFallback(input, zcodeForeman);
    if (input.config.dispatch.zcode_worker && subagent !== undefined) {
      const wrapped = wrapZcodeRouter(input, subagent);
      subagent = wrapped.subagent;
      zcodeWorker = wrapped.zcodeWorker;
      if (zcodeWorker !== undefined) runtimeSource = "本机工人 + 无头工人（灰度）";
    }
  }
  return { subagent, runtimeSource, zcodeForeman, zcodeWorker };
}

// ── I8：主动监控 collector 与装配（batch 3）────────────────────────────────────

interface WorkMonitorCursor {
  path: string;
  dir: string;
  sinceIso: string | null;
  sourceHealth: unknown;
}

interface WorkMonitorMeta {
  emails: number;
  wecom: number;
  snapshotPath: string | null;
}

interface WorkMonitorResult {
  skip: boolean;
  intent?: string;
  meta?: WorkMonitorMeta;
  cursor?: WorkMonitorCursor;
}

interface WecomReadResult {
  ok: boolean;
  attempted: boolean;
  notConfigured: boolean;
  items: ReturnType<typeof readRecentMessages>;
  failureDetail: string;
  lagNote: string | undefined;
}

interface EmailReadResult {
  ok: boolean;
  attempted: boolean;
  notConfigured: boolean;
  emails: EmailMessageRow[];
  failureDetail: string;
}

interface WorkMonitorCollectorInput {
  paths: DotPaths;
  config: DotCoreConfig;
  todoRulesPath: string;
  log: LogLineFn;
  wecomTodoPaths: ReturnType<typeof resolveWecomPaths>;
  wecomTodoDbPresent: () => boolean;
  /** 注入的邮箱读取（测试用）；缺省走 readEmailItems。 */
  emailReader?: (sinceMs: number) => Promise<EmailReadResult>;
}

function readCollectorCursor(cursorPath: string, nowD: Date, everyMin: number): { sinceMs: number; prevSinceIso: string | null; prevHealthRaw: unknown } {
  let sinceMs = nowD.getTime() - everyMin * 60_000;
  let prevSinceIso: string | null = null;
  let prevHealthRaw: unknown = undefined;
  try {
    const raw = JSON.parse(readFileSync(cursorPath, "utf8")) as { sinceIso?: unknown; sourceHealth?: unknown };
    const t = typeof raw.sinceIso === "string" ? Date.parse(raw.sinceIso) : NaN;
    if (Number.isFinite(t) && t > 0) {
      sinceMs = t;
      prevSinceIso = raw.sinceIso as string;
    }
    prevHealthRaw = raw.sourceHealth;
  } catch { /* 没有游标就按一个周期回看 */ }
  sinceMs = Math.max(sinceMs, nowD.getTime() - 7 * 86_400_000);
  return { sinceMs, prevSinceIso, prevHealthRaw };
}

function readWecomItems(input: WorkMonitorCollectorInput, sinceMs: number): WecomReadResult {
  const result: WecomReadResult = {
    ok: false,
    attempted: false,
    notConfigured: false,
    items: [],
    failureDetail: "",
    lagNote: undefined,
  };
  if (input.config.wecom.enabled === false) {
    result.notConfigured = true;
    return result;
  }
  if (!input.wecomTodoDbPresent()) {
    result.attempted = true;
    result.failureDetail = "企业微信解密库不在或已过期";
    return result;
  }
  result.attempted = true;
  try {
    result.items = readRecentMessages(input.wecomTodoPaths, {
      since: Math.floor(sinceMs / 1000),
      limit: 80,
      conversations: 10,
    });
    result.ok = true;
    result.lagNote = wecomLagDetail(wecomStaleness(input.wecomTodoPaths).lagSec);
  } catch (err) {
    result.failureDetail = `企业微信读取失败：${err instanceof Error ? err.message : String(err)}`;
  }
  return result;
}

async function readEmailItems(sinceMs: number): Promise<EmailReadResult> {
  const emailRes = await listEmailMessages({
    since: new Date(sinceMs).toISOString().slice(0, 10),
    limit: 50,
  });
  if (emailRes.ok === true) {
    return { ok: true, attempted: true, notConfigured: false, emails: emailRes.items, failureDetail: "" };
  }
  if (emailRes.status === "not_configured") {
    return { ok: false, attempted: false, notConfigured: true, emails: [], failureDetail: "" };
  }
  return {
    ok: false,
    attempted: true,
    notConfigured: false,
    emails: [],
    failureDetail: `邮箱没查成：${emailRes.detail ?? emailRes.status}`,
  };
}

function buildFailureNotices(
  healthUpdate: ReturnType<typeof updateSourceHealth>,
  emailFailureDetail: string,
  wecomFailureDetail: string,
): string[] {
  const notices: string[] = [];
  for (const source of healthUpdate.reminders) {
    const count = healthUpdate.health.failures[source] ?? 3;
    const label = source === "email" ? "邮箱" : "企业微信";
    const detail = source === "email" ? emailFailureDetail : wecomFailureDetail;
    notices.push(`${label}已连续 ${count} 次没查成${detail === "" ? "" : `（${detail}）`}`);
  }
  return notices;
}

function buildCollectorDigest(input: {
  trigger: Trigger;
  paths: DotPaths;
  log: LogLineFn;
  sinceMs: number;
  nowD: Date;
  emails: EmailMessageRow[];
  wecomItems: ReturnType<typeof readRecentMessages>;
  notes: string[];
  rules: ReturnType<typeof readTodoRulesFile>;
  allSettled: boolean;
  emailOk: boolean;
  wecomOk: boolean;
}): { builtNew: boolean; digest?: string; meta?: WorkMonitorMeta; snapshotPath: string | null } {
  let snapshotPath: string | null = null;
  if (!input.emailOk && !input.wecomOk) {
    input.log("warn", `主动监控触发器 ${input.trigger.name} 预采集两个来源都不可用`);
    return { builtNew: false, snapshotPath };
  }
  const built = buildWorkDigest({
    sinceMs: input.sinceMs,
    nowMs: input.nowD.getTime(),
    emails: input.emails,
    wecom: input.wecomItems,
    notes: input.notes,
    rules: input.rules,
  });
  if (!built.hasNew) {
    input.log(
      "info",
      `主动监控触发器 ${input.trigger.name} 预采集没有新增（邮箱 ${built.counts.emails}、企微 ${built.counts.wecom}，过滤 ${built.filtered.emails + built.filtered.wecom} 条）`,
    );
    return { builtNew: false, snapshotPath };
  }
  try {
    const snapDir = join(input.paths.dotDir, "state", "proactive");
    mkdirSync(snapDir, { recursive: true });
    snapshotPath = join(snapDir, `collect-${input.trigger.id}-${input.nowD.getTime()}.json`);
    writeFileSync(snapshotPath, built.snapshot, "utf8");
  } catch (err) {
    input.log("warn", `写采集快照失败（摘要仍会传给任务）：${err instanceof Error ? err.message : String(err)}`);
  }
  const meta: WorkMonitorMeta = { emails: built.counts.emails, wecom: built.counts.wecom, snapshotPath };
  input.log(
    "info",
    `主动监控触发器 ${input.trigger.name} 预采集新增：邮箱 ${built.counts.emails}、企微 ${built.counts.wecom}（过滤 ${built.filtered.emails + built.filtered.wecom} 条），摘要 ${built.digest.length} 字${input.allSettled ? "" : "（有来源没查成，游标不推进）"}`,
  );
  return { builtNew: true, digest: built.digest, meta, snapshotPath };
}

function saveCollectorCursor(path: string, dir: string, sinceIso: string | null, sourceHealth: unknown, log: LogLineFn, failureMessage: string): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        ...(sinceIso === null ? {} : { sinceIso }),
        sourceHealth,
      }),
      "utf8",
    );
  } catch (err) {
    log("warn", `${failureMessage}：${err instanceof Error ? err.message : String(err)}`);
  }
}

interface CollectorSchedule {
  nowD: Date;
  everyMin: number;
  stateDir: string;
  cursorPath: string;
}

function collectorSchedule(trigger: Trigger, dotDir: string): CollectorSchedule {
  const nowD = new Date();
  const everyMinRaw = Number(trigger.condition.everyMinutes);
  const everyMin = Number.isFinite(everyMinRaw) && everyMinRaw >= 10 ? everyMinRaw : 120;
  const stateDir = join(dotDir, "state");
  const cursorPath = join(stateDir, `collector-${trigger.id}.json`);
  return { nowD, everyMin, stateDir, cursorPath };
}

interface CollectorRoundResult {
  email: EmailReadResult;
  wecom: WecomReadResult;
  notes: string[];
  allSettled: boolean;
  healthUpdate: ReturnType<typeof updateSourceHealth>;
  failureNotices: string[];
}

async function readCollectorEmail(input: WorkMonitorCollectorInput, sinceMs: number): Promise<EmailReadResult> {
  return input.emailReader !== undefined ? await input.emailReader(sinceMs) : await readEmailItems(sinceMs);
}

async function readCollectorSources(input: WorkMonitorCollectorInput, cursor: { sinceMs: number; prevHealthRaw: unknown }): Promise<CollectorRoundResult> {
  const notes: string[] = [];
  const wecom = readWecomItems(input, cursor.sinceMs);
  if (wecom.lagNote !== undefined) notes.push(wecom.lagNote);
  const email = await readCollectorEmail(input, cursor.sinceMs);
  const allSettled = (email.ok || email.notConfigured) && (wecom.ok || wecom.notConfigured);
  const roundStatus: Partial<Record<PatrolSource, boolean>> = {};
  if (email.attempted) roundStatus.email = email.ok;
  if (wecom.attempted) roundStatus.wecom = wecom.ok;
  const healthUpdate = updateSourceHealth(parseSourceHealth(cursor.prevHealthRaw), roundStatus);
  const failureNotices = buildFailureNotices(healthUpdate, email.failureDetail, wecom.failureDetail);
  return { email, wecom, notes, allSettled, healthUpdate, failureNotices };
}

function nextCollectorSince(allSettled: boolean, emailOk: boolean, wecomOk: boolean, builtNew: boolean, nowIso: string, prevSinceIso: string | null): string | null {
  return allSettled && (emailOk || wecomOk || builtNew) ? nowIso : prevSinceIso;
}

function buildCollectorIntent(trigger: Trigger, rulesSummary: string, built: { digest?: string; snapshotPath: string | null }, failureNotices: string[]): ReturnType<typeof buildWorkMonitorIntent> {
  return buildWorkMonitorIntent({
    taskTemplate: trigger.taskTemplate,
    rulesSummary,
    ...(built.digest === undefined ? {} : { digest: built.digest, snapshotPath: built.snapshotPath }),
    ...(failureNotices.length === 0 ? {} : { failureNotices }),
  });
}

function createWorkMonitorCollector(input: WorkMonitorCollectorInput): { collect(trigger: Trigger): Promise<WorkMonitorResult> } {
  async function collect(trigger: Trigger): Promise<WorkMonitorResult> {
    if (trigger.condition.collector !== "work_monitor") return { skip: false };
    return await runWorkMonitorCollect(trigger);
  }

  async function runWorkMonitorCollect(trigger: Trigger): Promise<WorkMonitorResult> {
    const { nowD, everyMin, stateDir, cursorPath } = collectorSchedule(trigger, input.paths.dotDir);
    const cursor = readCollectorCursor(cursorPath, nowD, everyMin);
    const rules = readTodoRulesFile({ rulesPath: input.todoRulesPath, ruleWarning: (m) => input.log("warn", m) });
    const rulesSummary = formatTodoRulesSummary(rules);
    const round = await readCollectorSources(input, cursor);
    const built = buildCollectorDigest({
      trigger,
      paths: input.paths,
      log: input.log,
      sinceMs: cursor.sinceMs,
      nowD,
      emails: round.email.emails,
      wecomItems: round.wecom.items,
      notes: round.notes,
      rules,
      allSettled: round.allSettled,
      emailOk: round.email.ok,
      wecomOk: round.wecom.ok,
    });
    if (round.failureNotices.length > 0) {
      input.log("warn", `主动监控触发器 ${trigger.name} 来源连续失败提醒：${round.failureNotices.join("；")}`);
    }
    const nextSinceIso = nextCollectorSince(round.allSettled, round.email.ok, round.wecom.ok, built.builtNew, nowD.toISOString(), cursor.prevSinceIso);
    const health = round.healthUpdate.health;
    if (!built.builtNew && round.failureNotices.length === 0) {
      saveCollectorCursor(cursorPath, stateDir, nextSinceIso, health, input.log, "写采集游标/来源健康状态失败（下轮可能重复摘要）");
      return { skip: true };
    }
    const intent = buildCollectorIntent(trigger, rulesSummary, built, round.failureNotices);
    return {
      skip: false,
      intent,
      ...(built.meta === undefined ? {} : { meta: built.meta }),
      cursor: { path: cursorPath, dir: stateDir, sinceIso: nextSinceIso, sourceHealth: health },
    };
  }
  return { collect };
}

function triggerAllowedTools(trigger: Trigger): string[] | undefined {
  const rawList = trigger.condition.allowedTools;
  if (!Array.isArray(rawList) || rawList.length === 0) return undefined;
  const out: string[] = [];
  for (const x of rawList) {
    if (typeof x === "string" && x.trim() !== "") out.push(x.trim());
  }
  return out;
}

function createProactiveTask(input: {
  db: LedgerDb;
  config: DotCoreConfig;
  trigger: Trigger;
  collected: WorkMonitorResult;
}): ReturnType<typeof createTask> {
  const triggerWorkspace = input.trigger.condition.workspace;
  const workspace =
    typeof triggerWorkspace === "string" && triggerWorkspace.trim() !== ""
      ? triggerWorkspace
      : input.config.dispatch.default_workspace;
  const allowedTools = triggerAllowedTools(input.trigger);
  return createTask(input.db, {
    intent: input.collected.intent ?? input.trigger.taskTemplate,
    budget_tokens: null,
    declared: {
      proactive: true,
      trigger_id: input.trigger.id,
      trigger_type: input.trigger.type,
      ...(typeof workspace === "string" && workspace.trim() !== "" ? { workspace } : {}),
      ...(allowedTools === undefined ? {} : { allowed_tools: allowedTools }),
      ...(input.trigger.condition.auxCalls === false ? { aux_calls: false } : {}),
    },
    source: "proactive",
    source_ref: { via: "proactive", trigger: input.trigger.name },
  });
}

function unreadEmailRows(messages: Array<Record<string, unknown>>): Array<{ uid: string; subject: string; from: string; date: string }> {
  const rows: Array<{ uid: string; subject: string; from: string; date: string }> = [];
  for (const m of messages) rows.push(toUnreadEmailRow(m));
  return rows;
}

function toUnreadEmailRow(m: Record<string, unknown>): { uid: string; subject: string; from: string; date: string } {
  return {
    uid: String(m["uid"] ?? ""),
    subject: String(m["subject"] ?? ""),
    from: Array.isArray(m["from"]) ? (m["from"] as unknown[]).join("、") : String(m["from"] ?? ""),
    date: String(m["date"] ?? ""),
  };
}

type DigestLog = (level: "info" | "warn" | "error", msg: string) => void;

/** 需要你清单 + 每周复盘的定时推送器：每轮巡检调一次，到点由 runPendingDigest / runWeeklyDigest 自己判定。 */
function createDigestTicker(input: {
  db: LedgerDb;
  dotDir: string;
  chatId: string;
  listUnreadEmails?: () => Promise<readonly { subject: string; from: string }[]>;
  log: DigestLog;
}): () => Promise<void> {
  const chatId = input.chatId.trim();
  const notices = chatId === "" ? {} : { sendNotice: (text: string) => submitToOutbox({ kind: "notice", chatId, text }) };
  const pendingStatePath = join(input.dotDir, "state", "pending-digest.json");
  const weeklyStatePath = join(input.dotDir, "state", "weekly-digest.json");
  const writeLog = (line: string): void => input.log("info", line);
  return async () => {
    const pending = await runPendingDigest({
      db: input.db,
      statePath: pendingStatePath,
      ...(input.listUnreadEmails === undefined ? {} : { listUnreadEmails: input.listUnreadEmails }),
      ...notices,
      log: writeLog,
    });
    if (pending.status === "sent") writeLog(`需要你清单推送完成（任务 ${pending.taskId}）`);
    const weekly = runWeeklyDigest({ db: input.db, statePath: weeklyStatePath, ...notices, log: writeLog });
    if (weekly.status === "sent") writeLog(`每周复盘推送完成（任务 ${weekly.taskId}）`);
  };
}

/** 只在主份启动系统事件/每日记忆归档循环（独立函数承载三元分支，registerDotCore 复杂度不增）。 */
function createPrimarySystemArchiveLoop(
  isPrimary: boolean,
  paths: DotPaths,
  config: DotCoreConfig,
  log: LogLineFn,
): ReturnType<typeof createSystemArchiveLoop> | undefined {
  if (!isPrimary) return undefined;
  return createSystemArchiveLoop({ dotDir: paths.dotDir, config, log });
}

interface ProactiveMonitorInstallInput {
  db: LedgerDb;
  config: DotCoreConfig;
  paths: DotPaths;
  opts: DotCoreOptions;
  log: LogLineFn;
  wakeDispatcher: () => void;
  collector: ReturnType<typeof createWorkMonitorCollector>;
  proactiveLedgers: Set<string>;
}

function installProactiveMonitor(input: ProactiveMonitorInstallInput): { monitor: ProactiveMonitor | undefined } {
  const { db, config, paths, opts, log, collector, proactiveLedgers } = input;
  if (!config.proactive.enabled) {
    log("info", "主动监控未启用（config.proactive.enabled=false）：不轮询、不建自动任务");
    return { monitor: undefined };
  }
  if (proactiveLedgers.has(paths.ledgerPath)) {
    log("info", "主动监控已在本进程的另一个实例里为同一账本启动，这份跳过（避免重复轮询建重复任务）");
    return { monitor: undefined };
  }
  const runEmail = opts.proactiveEmailRunner ?? createEmailRunner();
  let monitor: ProactiveMonitor;

  async function onTrigger(trigger: Trigger): Promise<void> {
    const isAgenda = config.proactive.agenda.enabled && trigger.agenda?.enabled === true;
    if (isAgenda) {
      log("info", `主动监控触发器 ${trigger.name} 的来源任务已由 ingest 建好，跳过模板建任务`);
      return;
    }
    const collected = await collector.collect(trigger);
    if (collected.skip) return;
    const row = createProactiveTask({ db, config, trigger, collected });
    input.wakeDispatcher();
    if (collected.cursor !== undefined) {
      saveCollectorCursor(
        collected.cursor.path,
        collected.cursor.dir,
        collected.cursor.sinceIso,
        collected.cursor.sourceHealth,
        log,
        "写采集游标失败（下轮可能重复摘要）",
      );
    }
    if (collected.meta !== undefined) {
      try {
        appendEvent(db, {
          type: "proactive_collected",
          task_id: row.id,
          payload: {
            trigger: trigger.name,
            emails: collected.meta.emails,
            wecom: collected.meta.wecom,
            snapshot_path: collected.meta.snapshotPath,
          },
        });
      } catch { /* 事件写不进不影响任务 */ }
    }
    log("info", `主动监控触发器 ${trigger.name} 建了任务 ${row.id}`);
  }

  async function onSuggestTick(): Promise<void> {
    await runSuggestTick({
      db,
      store: getMemoryStore(),
      enabled: config.proactive.suggest_enabled,
      cooldownSec: config.proactive.suggest_cooldown_sec,
      defaultWorkspace: config.dispatch.default_workspace,
      log,
    });
  }

  async function onHeartbeatCheck(): Promise<void> {
    async function defaultProactiveNotifier(_text: string): Promise<void> {
      log("warn", "主动自检该提醒了，但老的通知通道已下线，未发送");
    }
    const triggersPath = join(paths.dotDir, "triggers.json");
    const proactiveNotifier = opts.proactiveNotifier ?? defaultProactiveNotifier;
    const checked = await runProactiveHeartbeatCheck({
      triggersPath,
      gatewayHeartbeatPath: heartbeatPathIn(paths.dotDir),
      statePath: join(paths.dotDir, "state", "proactive-heartbeat.json"),
      notify: proactiveNotifier,
      log: (line) => log("info", line),
    });
    if (checked.shouldNotify && checked.sent) {
      log("info", "主动自检：已发出一次提醒");
    } else if (checked.shouldNotify && !checked.sent) {
      log("warn", `主动自检：提醒没发出去（${checked.error ?? "未知"}）`);
    }
  }

  async function onSourceEvent(event: SourceEventInput): Promise<void> {
    let trigger: Trigger | undefined;
    for (const t of monitor.list()) {
      if (t.id === event.triggerId) {
        trigger = t;
        break;
      }
    }
    if (trigger?.agenda?.enabled !== true) return;
    const saved: IngestResult = ingestAgendaSource(db, event);
    log("info", `来源事件 ${saved.sourceId} ${saved.isNew ? "已记录并派发" : "重复跳过"}，任务 ${saved.taskId}`);
  }

  async function fetchEmailBody(uid: string): Promise<string> {
    const out = await runEmail("read", { uid, peek: true });
    if (out.ok !== true || typeof out["body"] !== "string") throw new Error("邮箱原文读取失败");
    return out["body"] as string;
  }

  async function listUnreadEmails(folder?: string): Promise<Array<{ uid: string; subject: string; from: string; date: string }>> {
    const out = await runEmail("list", { limit: 20, unreadOnly: true, ...(folder ? { folder } : {}) });
    if (out.ok !== true) {
      const detail = `邮箱探针失败：${String(out.error ?? "unknown")}`;
      log("warn", detail);
      throw new Error(detail);
    }
    if (!Array.isArray(out["messages"])) throw new Error("邮箱探针返回格式错误");
    return unreadEmailRows(out["messages"] as Array<Record<string, unknown>>);
  }

  async function listFailedTasks(): Promise<FailedTaskSeen[]> {
    const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const rows = db
      .prepare(
        "SELECT id, intent, state_reason, updated_at FROM tasks WHERE parent_id IS NULL AND state = 'failed' AND updated_at >= ? ORDER BY updated_at ASC LIMIT 30",
      )
      .all(since) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      taskId: String(r["id"] ?? ""),
      intent: String(r["intent"] ?? ""),
      reason: String(r["state_reason"] ?? ""),
      updatedAt: String(r["updated_at"] ?? ""),
    }));
  }

  let upcomingLister: ReturnType<typeof createFeishuUpcomingLister> | null = null;
  async function listUpcomingEvents(withinMinutes: number): Promise<CalendarEventSeen[]> {
    if (upcomingLister === null) {
      const creds = readFeishuCredsFromFile(paths.configPath);
      if (creds === null) throw new Error("没配飞书凭据");
      upcomingLister = createFeishuUpcomingLister({ creds, log: (line) => log("warn", line) });
    }
    const rows = await upcomingLister.list(withinMinutes);
    return rows.map((r) => ({
      eventId: r.eventId,
      summary: r.summary,
      startIso: r.startIso,
      ...(r.endIso === null ? {} : { endIso: r.endIso }),
      allDay: r.allDay,
      location: r.location,
    }));
  }

  const onPendingDigestTick = createDigestTicker({
    db,
    dotDir: paths.dotDir,
    chatId: config.notify.feishu_app_chat_id,
    listUnreadEmails,
    log,
  });

  monitor = new ProactiveMonitor(
    onTrigger,
    join(paths.dotDir, "triggers.json"),
    {
      onSuggestTick,
      onHeartbeatCheck,
      onPendingDigestTick,
      log: (line) => log("info", line),
      webIgnoreSelectors: config.proactive.agenda.diffIgnoreSelectors,
      onSourceEvent: config.proactive.agenda.enabled ? onSourceEvent : undefined,
      fetchEmailBody,
      listUnreadEmails,
      listUpcomingEvents,
      listFailedTasks,
    },
  );
  monitor.start(config.proactive.poll_interval_ms);
  proactiveLedgers.add(paths.ledgerPath);
  log("info", `主动监控已启动（轮询 ${config.proactive.poll_interval_ms} 毫秒，触发器文件 ${join(paths.dotDir, "triggers.json")}）`);
  return { monitor };
}

/**
 * 真正干活的部分。单独导出是为了能在测试里用一个假 api 跑完整个装载流程，
 * 不必起 allbot 网关。
 */
/** 从手注册表挂工人手：条件不满足/缺 createTool 的就跳过（可选告警）。 */
function registerHandsFromRegistry(args: {
  registry: readonly HandRegistration[];
  handDeps: HandDeps;
  env: HandRuntimeEnv;
  log: (level: "info" | "warn" | "error", msg: string) => void;
  addHand: (reg: HandRegistration) => void;
}): void {
  for (const reg of args.registry) {
    if (reg.createTool === undefined) continue;
    if (!(reg.available?.(args.env) ?? true)) {
      if (reg.warnWhenUnavailable !== undefined) args.log("warn", reg.warnWhenUnavailable);
      continue;
    }
    args.addHand(reg);
  }
}

export function registerDotCore(api: PluginApiLike, opts: DotCoreOptions = {}): DotCoreHandle {
  const log = (level: "info" | "warn" | "error", message: string): void => {
    const logger = api.logger;
    if (logger === undefined) return;
    const fn = logger[level];
    if (typeof fn === "function") fn(`[dot-core] ${message}`);
  };

  // ── 0) A.7 两条启动断言：先断言，后开账本 ─────────────────────────────────
  const checks = assertStartup(api.config as Parameters<typeof assertStartup>[0]);
  for (const check of checks) log("info", `启动断言通过：${check.id}（${check.detail}）`);

  // ── 1) 配置：文件打底，pluginConfig 覆盖 ────────────────────────────────
  // 注意：resolveDotPaths 的 configPath 指的是 ~/.allbot/allbot.json（桥只读它拿 token），
  // dot 自己的配置是另一个文件，别塞进那个字段。
  const paths = resolveDotPaths({
    home: opts.home,
    dotDir: opts.dotDir,
    ledgerPath: opts.ledgerPath,
    tokenPath: opts.tokenPath,
    keepPath: opts.keepPath,
  });
  const configFile = opts.configPath ?? configPathIn(paths.dotDir);
  // 手和读取器共用同一个路径表达式，避免一边改了另一边还在读旧文件。
  const todoRulesPath = join(dirname(configFile), "todo-rules.json");
  let config = opts.config ?? loadConfig(configFile, { missingOk: true });
  const pluginConfig = api.pluginConfig;
  if (opts.config === undefined && isPlainObject(pluginConfig) && Object.keys(pluginConfig).length > 0) {
    const bridgeOnly = ["notify", "voice", "mobile_access"].filter((k) => k in pluginConfig);
    if (bridgeOnly.length > 0) {
      log(
        "warn",
        `插件配置里的 ${bridgeOnly.join(" / ")} 不会被 dot-bridge 读到；请写到 ~/.allbot/dot/config.json`,
      );
    }
    try {
      config = parseConfig(pluginConfig, "plugins.entries.dot-core.config", config);
      log("info", "配置：已叠加 plugins.entries.dot-core.config");
    } catch (err) {
      throw new Error(`plugins.entries.dot-core.config 不合法：${(err as Error).message}`);
    }
  }
  log(
    "info",
    `配置：${opts.config === undefined ? configFile : "(注入对象)"}；练习根 ${config.practice.root ?? "(未配)"}`,
  );

  // 出口在插件启动时接上：开关读 dot 配置，默认会话读 notify.feishu_app_chat_id（读不到就是空串）。
  // 不打印配置、不硬编码真实 id；其余场景一律 submitToOutbox 提交事件。
  configureOutboxHost({ config, defaultChatId: config.notify.feishu_app_chat_id });

  // ── 2) 账本：打开 + 迁移 ────────────────────────────────────────────────
  let db: LedgerDb;
  try {
    db = openLedger(paths.ledgerPath);
    const migrated = migrate(db);
    log("info", `账本 ${paths.ledgerPath} 就绪（schema ${SCHEMA_VERSION}，应用迁移 ${migrated.applied.length} 条）`);
  } catch (err) {
    // 账本打不开＝没有唯一写入口＝不许跑（A.5）。静默降级会让手裸奔。
    throw new Error(`dot-core 账本打不开（${paths.ledgerPath}）：${(err as Error).message}`);
  }

  // ── 2.6) 阶段 E：agenda 保留清理；失败只记日志，不影响主流程 ────────────
  // 同日去重在 retention.ts 内按 last_cleanup_day 保证。生产由下面的常驻定时器
  // 至少每 24 小时再调一次，进程活着时不会只在启动时清理一次。
  const retentionSettings = {
    rawBodyRetentionDays: config.proactive.agenda.rawBodyRetentionDays,
    extractionRetentionDays: config.proactive.agenda.extractionRetentionDays,
    keepRawBodyAfterSettle: config.proactive.agenda.keepRawBodyAfterSettle,
  };
  const retentionNow = opts.retentionNow ?? (() => Date.now());
  const runRetention = (reason: string): void => {
    try {
      const report = cleanupExpiredAgendaArtifacts(db, retentionSettings, retentionNow);
      if (report.deleted.length > 0 || report.errors.length > 0) {
        log(
          "info",
          `agenda 保留清理（${reason}）：删除 ${report.deleted.length} 个 artifact，保护 ${report.skippedProtected.length} 个来源，错误 ${report.errors.length} 条`,
        );
      }
      for (const error of report.errors) log("warn", `agenda 保留清理错误（${reason}）：${error}`);
    } catch (err) {
      log("warn", `agenda 保留清理失败（${reason}，不影响主流程）：${(err as Error).message}`);
    }
  };
  runRetention("启动");

  // ── 2.5) 同进程两份 dot-core：常驻工作只给第一份 ─────────────────────────
  const isPrimary = claimPrimary(paths.ledgerPath);
  if (!isPrimary) {
    log(
      "info",
      "同一进程里已经有一份 dot-core 在这个账本上跑常驻工作（恢复协议、快照巡检、心跳）：这份只挂手和路由",
    );
  }

  // ── 3) 心跳（keeper 的 fail-closed 判据）────────────────────────────────
  const heartbeat = new Heartbeat({
    path: heartbeatPathIn(paths.dotDir),
    intervalMs: opts.heartbeatIntervalMs ?? undefined,
    meta: { version: PLUGIN_VERSION, plugin: PLUGIN_ID },
  });
  if (isPrimary) {
    heartbeat.start();
    log("info", `心跳：${heartbeat.path}（间隔 ${heartbeat.intervalMs}ms）`);
  }

  // ── 4) 通知入口：老通道已下线，请示卡统一从出口发 ─────────────────────────
  // 保留这个回调签名给动作层（请示卡建好后调一次），但不碰任何下游通道。
  const notify = async (approvalId: string): Promise<{ ok: boolean; detail: string }> => {
    const detail = "通知转发已停用：审批卡统一从出口发送，本条未产生任何发送";
    log("info", `请示卡 #${approvalId}：${detail}`);
    return { ok: true, detail };
  };

  // ── 5) 手：身份表 + 练习工具 + 内置工具治理 ──────────────────────────────
  function installCoreHands(): {
    identity: IdentityTable;
    snapshotsRoot: string;
    liveAutoApprove: ReturnType<typeof createLiveAutoApproveMaxTier>;
    handDeps: HandDeps;
    handTools: HandToolSpec[];
    feishuCreds: ReturnType<typeof readFeishuCredsFromFile>;
    agendaFeishu: FeishuHandLike | undefined;
    governor: BuiltinGovernor;
  } {
    const identity = new IdentityTable();
    const snapshotsRoot = opts.snapshotsRoot ?? join(paths.dotDir, "snapshots");

    // 注册方式（2026-11-25 按评审复核 allbot 源码，别按直觉猜）：
    //
    // 1) `optional: true` **不是**「注册失败不影响加载」，而是「没进显式白名单就不给模型」：
    //    C:/allbot-public/src/plugins/tools.ts:146-154 会对 optional 工具做
    //    isOptionalToolAllowed 过滤，:38-55 在 allowlist 为空时直接返回 false；allowlist
    //    只来自显式 tools.allow（src/agents/pi-tools.ts:561-571、src/gateway/tool-resolution.ts:82-92），
    //    而 tools.profile=full 在 src/agents/tool-catalog.ts:345 是空策略。
    //    所以给宿主 agent 用的两件（practice / dot_recall）用 optional: false，
    //    只给本机工人用的四件（files / desktop / logged_browser / clean_browser）保持
    //    optional: true —— 工人的工具表由 src/dispatch/local-worker.ts 自己拼，不经过这层过滤。
    //
    // 2) `api.registerTool` 本身不抛错（allbot-src/src/plugins/registry.ts:171-196），
    //    真正会炸的是**构造工具**那一步（MCP 客户端起不来、配置读不到）。所以 try/catch
    //    包住 make()：哪一件造不出来只少这一件，插件照样加载（插件掉线＝大脑、账本、闸门全没）。
    const safeRegister = (
      name: string,
      make: () => Parameters<PluginApiLike["registerTool"]>[0],
      opts: { optional?: boolean },
      detail: string,
    ): void => {
      let tool: Parameters<PluginApiLike["registerTool"]>[0];
      try {
        tool = make();
      } catch (err) {
        log("warn", `${name} 造不出来（这件工具不可用，插件照常加载）：${(err as Error).message}`);
        return;
      }
      try {
        api.registerTool(tool, opts);
        log("info", `已注册工具 ${name}（${detail}）`);
      } catch (err) {
        log("warn", `${name} 注册失败（不影响别的工具）：${(err as Error).message}`);
      }
    };

    safeRegister(
      PRACTICE_TOOL_NAME,
      () => createPracticeTool({ db, config, identity, notify, snapshotsRoot, logger: log }),
      { optional: false },
      "练习文件夹三件事，走闸门 + 写前记账 + 快照",
    );
    registerIdentityHook(api, identity);
    // dot_recall：A.10 第三类上下文（按编号取回）。只读账本，宿主侧过闸门落 1 档
    // （src/hands/builtin.ts 的 gateInputFor → recallGateInput）；本机工人的工具表另有一份。
    safeRegister(
      RECALL_TOOL_NAME,
      () => createRecallPluginTool(db, identity),
      { optional: false },
      "按编号取回步骤明细 / 快照说明（只读，1 档）",
    );

    // 另外四只手（文件 / 电脑 / 浏览器）注册成 optional 插件工具（只给本机工人用），
    // 同时进工人的工具表；哪一只建不起来只少那一只。
    // 自动同意档位要能改完马上生效（改 config.json 后最多 20 秒），不用为它重启网关。
    const liveAutoApprove = createLiveAutoApproveMaxTier(configFile, config.approvals.auto_approve_max_tier);
    // 模型审批员（用户口径 2026-12-16）：一般的执行、写操作由模型判断是否同意，只有不可逆、
    // 影响大的操作才请用户批准。开关关着（默认）时 handDeps 不带 judgeApproval，行为与原来完全一致。
    // 同一任务里同样的调用只问模型一次；键含完整参数和脚本内容（避免长命令截断串判、改了脚本还复用旧判定）；
    // 模型没给出结论的不缓存；回答不合格时重问一次（retries: 1），仍没结论照旧请用户批准（2026-12-16 方案 P2）。
    const poolJudge = createPoolModelComplete(config, config.approvals.model_judge_model, undefined, {
      // 审批回答是一个短 JSON（实测约 60 token）；上限给 300，模型啰嗦时早点截住（2026-12-16 性能）。
      maxTokens: 300,
      timeoutMs: MODEL_JUDGE_TIMEOUT_MS,
    });
    const judgeMemo = new Map<string, ModelJudgeVerdict>();
    const judgeApproval: ApprovalJudge | undefined = config.approvals.model_judge_enabled
      ? async (req) => {
          // 缓存键：任务/工具/动作/完整参数/脚本/内容摘录都进键（2026-12-16 评估：materials 也进键）。
          const key = modelJudgeMemoKey(req);
          const cached = judgeMemo.get(key);
          if (cached !== undefined) return cached;
          const verdict = await runModelJudge(
            req,
            async (prompt, timeoutMs) => {
              const turn = await poolJudge({
                messages: [{ role: "user", content: prompt }],
                tools: [],
                // 重试与原调用共用 25 秒总预算：每次用剩下的时间（2026-12-16 评估修）。
                timeoutMs: timeoutMs ?? MODEL_JUDGE_TIMEOUT_MS,
              });
              // 模型审批的花费记到这个任务名下：账本里查得到每一次判断用了多少。
              if (turn.usage !== undefined) {
                try {
                  recordSpend(db, {
                    task_id: req.taskId,
                    model: "approval-judge",
                    input_tokens: turn.usage.input_tokens,
                    output_tokens: turn.usage.output_tokens,
                  });
                } catch {
                  // 记不上不影响审批结论
                }
              }
              return turn.text;
            },
            { retries: 1, budgetMs: MODEL_JUDGE_TIMEOUT_MS },
          );
          if (verdict !== null) {
            if (judgeMemo.size >= 2000) judgeMemo.clear();
            judgeMemo.set(key, verdict);
          }
          return verdict;
        }
      : undefined;
    log(
      "info",
      judgeApproval === undefined
        ? "模型审批：关（规则判不清的动作按原口径处理）"
        : "模型审批：开（一般的执行/写操作由模型判断；不可逆、影响大或模型没结论的才请用户批准）",
    );
    const handDeps: HandDeps = {
      db,
      config,
      identity,
      notify,
      snapshotsRoot,
      logger: log,
      liveSettings: { autoApproveMaxTier: liveAutoApprove, refreshDataClasses: liveAutoApprove.refreshDataClasses },
      ...(judgeApproval === undefined ? {} : { judgeApproval }),
    };
    const handTools: HandToolSpec[] = [];
    const feishuCreds = readFeishuCredsFromFile(paths.configPath);
    const capturedHands = new Map<string, unknown>();
    const triggersPath = join(paths.dotDir, "triggers.json");
    const handEnv: HandRuntimeEnv = { config, feishuCreds, todoRulesPath, triggersPath, captured: capturedHands };
    const addHand = (reg: HandRegistration): void => {
      const name = reg.name;
      let spec: HandToolSpec;
      try {
        spec = toHandToolSpec(reg, handDeps, handEnv);
      } catch (err) {
        log("warn", `${name} 建不起来（这只手不可用，不影响别的工具）：${(err as Error).message}`);
        return;
      }
      try {
        api.registerTool(createHandTool(spec), { optional: true });
        log("info", `已接上 ${name}（工人工具表 + optional 插件工具；走闸门 + 记账 + 单例锁）`);
      } catch (err) {
        log("warn", `${name} 插件工具没能注册（工人的工具表里仍有它）：${(err as Error).message}`);
      }
      handTools.push(spec);
    };
    registerHandsFromRegistry({ registry: handRegistrations(), handDeps, env: handEnv, log, addHand });
    const agendaFeishuHand = capturedHands.get(FEISHU_TOOL_NAME) as ReturnType<typeof createFeishuHand> | undefined;
    // 阶段 C：对外暴露的飞书查重/建日程手（桥恢复与 agenda handler 共用）。
    // agendaFeishuHand 由 addHand 惰性创建，这里封一层 FeishuHandLike；没凭据时是 undefined，
    // 桥会如实回 feishu_check_unavailable，派发器不注入 agendaHandler。
    const agendaFeishu: FeishuHandLike | undefined = agendaFeishuHand === undefined ? undefined : {
      run: async (req) => {
        const raw = req as Record<string, unknown>;
        const out = await agendaFeishuHand!.run({
          taskId: req.taskId,
          action: req.action,
          params: req.params,
          toolCallId: typeof raw["toolCallId"] === "string" ? raw["toolCallId"] : "",
          forceManualApproval: raw["forceManualApproval"] === true,
          ...(req.approval_detail === undefined ? {} : { approval_detail: req.approval_detail }),
        });
        return { ok: out.ok, code: out.code ?? out.errorCode, text: out.text, data: out.data, approvalId: out.approvalId };
      },
    };

    const governor = registerBuiltinHooks(api, { db, config, notify, logger: log });
    log("info", "已注册内置工具钩子（工人会话里每个工具都过闸门并记账；process/subagents 等直接拒）");

    // ── 6) 上下文：锚点 ─────────────────────────────────────────────────────
    registerAnchorHook(api, { db, logger: log });
    log("info", "已注册 before_prompt_build 锚点钩子（只管 task:* 工人会话）");
    return { identity, snapshotsRoot, liveAutoApprove, handDeps, handTools, feishuCreds, agendaFeishu, governor };
  }
  const { identity, snapshotsRoot, liveAutoApprove, handDeps, handTools, feishuCreds, agendaFeishu, governor } = installCoreHands();

  /** A.9 恢复协议：加载时校验 + 恢复，gateway_start 再兜一次；非主份跳过。 */
  function installRecoveryProtocol(input: {
    api: PluginApiLike;
    db: LedgerDb;
    config: DotCoreConfig;
    isPrimary: boolean;
    log: (level: "info" | "warn" | "error", msg: string) => void;
  }): { recoverChannel: string } {
    const { api, db, config, isPrimary, log } = input;
    // 两条事实（都在源码里，2026-11-25 复核）：
    // 1) 注册通道必须是 `api.on`（类型化钩子），不是 `api.registerHook`：
    //    global runner 的 `hasHooks` 查的是 `registry.typedHooks`
    //    （allbot-src/src/plugins/hooks.ts:1094-1096），而 `api.registerHook` 写的是
    //    `registry.hooks`（plugins/registry.ts:197-260）。写错通道 = 钩子永不执行。
    //    统一走 registerHookCompat（src/plugin-api.ts）。
    // 2) 时机：这套安装里 dot-core 是**延迟加载**的（server.impl.ts:3074
    //    reloadDeferredGatewayPlugins，隔离演练网关日志：dot-core 08:08:56 才注册，
    //    而 gateway_start 在 08:08:49 已触发），所以只在钩子里做恢复 = 一次都不做。
    //    改法：加载时先跑一遍恢复，钩子留着兜住「插件先加载、钩子后触发」的构建；
    //    recover() 自身幂等（src/ledger/recover.ts 注释），跑两次不会重复建单。
    const runRecovery = (firstTime: boolean): void => {
      const integrity = verifyLedger(db);
      if (!integrity.ok) {
        const detail = `账本完整性校验失败（chain=${integrity.chain.ok}，steps=${integrity.steps.ok}）：拒绝继续，先修账本`;
        log("error", detail);
        throw new Error(detail);
      }
      // 僵尸工人行：进程重启后 workers 里还挂着 status='running' 的，都是上一次进程留下的。
      // 不清就一直"有个工人还在跑"，恢复协议每轮都要照顾它们，日志里也说不清哪个还活着
      // （2026-11-27 实测积了 7 条 11-25 的）。
      // 2026-11-27 再收口径：加载时这个进程一步活都还没派，所以**所有** running 行都是死的，
      // 原来按「半小时没心跳」筛，会把 20 分钟前那次崩溃留下的行留下。钩子里那次（firstTime=false）
      // 可能已经有本进程的工人在跑，仍按半小时心跳筛，别误杀。
      // 只改 workers 行、写一条事件留痕，不碰任务状态。
      const staleCutoff = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      const reaped = firstTime
        ? db.prepare("UPDATE workers SET status = 'lost' WHERE status = 'running'").run()
        : db
            .prepare(
              "UPDATE workers SET status = 'lost' WHERE status = 'running' AND (last_event_at IS NULL OR last_event_at < ?)",
            )
            .run(staleCutoff);
      const reapedCount = Number(reaped.changes ?? 0);
      if (reapedCount > 0) {
        appendEvent(db, { type: "workers_reaped", payload: { count: reapedCount, cutoff: staleCutoff } });
        log("info", `清了 ${reapedCount} 条僵尸工人行（status=running 但超过 30 分钟没心跳）`);
      }
      const report = recover(db, { approvalTtlHours: config.approvals.ttl_hours });
      if (config.proactive.agenda.enabled) {
        const recovered = recoverAgenda(db);
        if (recovered.createdTasks.length > 0 || recovered.needsReview.length > 0) {
          log(
            "warn",
            `主动值班启动恢复：补建任务 ${recovered.createdTasks.length}，转人工提案 ${recovered.needsReview.length}`,
          );
        }
      }
      log(
        "info",
        `恢复协议：${report.headline}（epoch+${report.runEpochBumped.length}，孤儿 ${report.orphans.length}，` +
          `回队 ${report.tasksRequeued.length}，转等人 ${report.tasksAwaitingHuman.length}）`,
      );
    };
    if (isPrimary) runRecovery(true);
    const recoverChannel = isPrimary
      ? registerHookCompat(api, "gateway_start", () => runRecovery(false), "dot-core.gateway.recover")
      : "跳过（同进程已有主份）";
    log(
      "info",
      isPrimary
        ? `恢复协议已在加载时执行；gateway_start 钩子（${recoverChannel}）再兜一次`
        : "恢复协议：同进程已有主份在跑，这份跳过",
    );
    return { recoverChannel };
  }
  const { recoverChannel } = installRecoveryProtocol({ api, db, config, isPrimary, log });

  // ── 8) 桥：18789 上的 /dot/bridge/v1 ────────────────────────────────────
  // 说人话改写（第 3 步 C）：开关默认关；关着就**不注入** say，桥的卡片逐字不动。
  // 改写失败在 say 层退回原文，不影响 /status。complete 与结算小结/跑偏裁判共用。
  const poolComplete = createPoolModelComplete(config);
  const complete = async (prompt: string): Promise<string> =>
    (await poolComplete({ messages: [{ role: "user", content: prompt }], tools: [] })).text;
  // 要「一整段 JSON」的调用（自我优化提案）单独一份，预算给到 2500：
  // 1200 会被思考吃掉，正文回空串（2026-11-25 真机连续两次 self_proposal_skipped：
  // 「模型回了空文本，不提案」）。
  const poolJson = createPoolModelComplete(config, undefined, undefined, { maxTokens: 2500 });
  const completeJson = async (prompt: string): Promise<string> =>
    (await poolJson({ messages: [{ role: "user", content: prompt }], tools: [] })).text;
  // 只回答通道（brain_reply）：起步只调一次模型、预算 2000；总墙钟预算与首调超时来自配置
  // （config.reply.deadline_ms / first_call_timeout_ms，D1），每次模型调用按次传超时，
  // 池客户端的构造期基线不再决定直答能跑多久。
  // 只读查询工具按「谁的依赖齐谁挂」聚合（tools 拼接、run 按名字分发）：
  //   飞书日历 / 飞书群消息（allbot.json 的 channels.feishu）、企微（解密库可用）、
  //   邮箱（~/.allbot/dot/email.json 存在）、微信（config.wechat.enabled 且配了 mcp_url）、
  //   个人待办（D12：邮箱/微信/企微/飞书四来源，无参数，三态口径）、
  //   电脑（本机 + PC2 只读探针；只读状态/蓝牙/局域网/进程/白名单目录）、
  //   ESP32 小智语音肢体（只读状态文件）。
  // 哪个依赖不满足就不挂哪个，不许全有或全无；没挂的由提示词按实际缺失如实说查不了。
  // 看数据的工具都只读：写动作（发消息/发邮件/开关蓝牙/执行命令）照旧走工人任务 + 审批，不在这条通道里。
  const replyModel = config.reply.model === "" ? undefined : config.reply.model;
  const poolReply = createPoolModelComplete(config, replyModel, undefined, {
    maxTokens: 2000,
    timeoutMs: config.reply.deadline_ms,
  });
  // 直答只读手（工单 04）：从 hands/catalog.ts 的同一份手目录装配，与工人同源。
  // 飞书日历/群消息、企微、邮箱、微信、手机、个人待办、账本、电脑、ESP32 都按各自的依赖自动挂或不挂；
  // 写手（files/exec/desktop/浏览器/写动作）不进直答工具表，写操作仍走工人任务 + 审批。
  const wecomTodoPaths = resolveWecomPaths(handDeps);
  const wecomTodoDbPresent = (): boolean => {
    try {
      return statSync(wecomTodoPaths.dbPath).isFile();
    } catch {
      return false;
    }
  };
  const replyToolRunner = createReplyHandsToolRunner({
    db,
    config,
    handDeps,
    todoRulesPath,
    feishuCreds,
    dotDir: paths.dotDir,
  });
  // 个性化：直答与说人话都用同一个单例（/profile 改的就是它），每次请求/每次改写现取。
  const personaProvider = () => personaSegments(getPersonalizeStore().get());
  // 记忆注入（D9）：每请求现取、节流读盘（reloadIfStale）；只注入 profile/user 两段，省 token。
  const memoryProvider = (intent: string): string => {
    try {
      const store = getMemoryStore();
      store.reloadIfStale();
      return buildMemoryContext(store, intent, { sections: ["profile", "user"] });
    } catch (err) {
      log("warn", `直答记忆注入失败（不影响回答）：${(err as Error).message}`);
      return "";
    }
  };
  // 记忆提炼（D9）：显式注入；开关关着就不注入（回到今天的行为，不多花一次模型调用）。
  const replyExtract = config.reply.memory_extract_enabled
    ? async (input: { userText: string; replyText: string; via: string; messageId?: string }): Promise<void> => {
        await extractFromReply({
          store: getMemoryStore(),
          db,
          complete: async (prompt) => {
            const turn = await poolReply({
              messages: [{ role: "user", content: prompt }],
              tools: [],
              timeoutMs: config.reply.first_call_timeout_ms,
            });
            return turn.usage === undefined ? { text: turn.text } : { text: turn.text, usage: turn.usage };
          },
          via: input.via,
          ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
          userText: input.userText,
          replyText: input.replyText,
          cooldownSec: config.reply.memory_extract_cooldown_sec,
          log,
        });
      }
    : undefined;
  const reply = createReplyService({
    db,
    complete: poolReply,
    ...(replyModel === undefined ? {} : { model: replyModel }),
    deadlineMs: config.reply.deadline_ms,
    firstCallTimeoutMs: config.reply.first_call_timeout_ms,
    logger: log,
    personaProvider,
    memoryProvider,
    todoCaveat: todoCaveatText,
    ...(replyExtract === undefined ? {} : { extract: replyExtract }),
    ...(replyToolRunner === undefined ? {} : { toolRunner: replyToolRunner }),
  });
  const say = config.say.enabled
    ? createSayRewriter({ enabled: true, complete, personaProvider })
    : undefined;
  // 自我优化要落地的目录：仓库根（本文件在 build/dot-core/ 下，往上一级就是仓库根）
  const selfImproveRoot = fileURLToPath(new URL("../../", import.meta.url)).replace(/[\/]+$/, "");
  // 2026-12-17 提速：桥路由建任务/批审批后立刻叫醒派发器。Dispatcher 在下面才创建，
  // 这里先留一个可变引用，调用发生时它已经赋值。
  let wakeDispatcher: (() => void) | null = null;
  installBridgeRoutes({
    api,
    db,
    config,
    configFile,
    paths,
    selfImproveRoot,
    completeJson,
    say,
    reply,
    agendaFeishu,
    log,
    onWorkQueued: () => wakeDispatcher?.(),
  });

  // ── 8b) 模型池 system 透传自检（只打日志，不阻塞启动）───────────────────
  // 2026-12-16：charlie 的 system 消息靠 Agent2API 的提示词规则 `client is other → passthrough`
  // 透传；规则被删 / Agent2API 升级重置 / 全局兜底改成非 custom / 降级期都会悄悄把 system 换掉。
  // 只在主份做（同一个进程会装多份 dot-core）；没有 local 配置（隔离测试环境）时静默跳过。
  if (isPrimary) {
    void checkPoolSystemAtStartup({ timeoutMs: 2_000 })
      .then((result) => {
        if (result === null) return;
        if (result.ok) {
          log(
            "info",
            `模型池 system 透传自检通过（规则 ${result.ruleId ?? "?"}；兜底 ${result.fallbackMode ?? "?"}；降级 ${result.degradeActive ? "开" : "关"}）`,
          );
        } else if (!result.reachable) {
          log(
            "warn",
            `模型池 system 透传自检没做成（不影响启动）：${result.problems.join("；")}。Charlie 的 system 是否透传未确认；跑 node build/tools/check-pool-system.mjs 看详情`,
          );
        } else {
          log(
            "warn",
            `模型池 system 透传自检未通过：${result.problems.join("；")}。Charlie 的 system 可能被 Agent2API 替换；跑 node build/tools/check-pool-system.mjs 看详情`,
          );
        }
      })
      .catch((err: unknown) => log("warn", `模型池 system 透传自检出错（不影响启动）：${(err as Error).message}`));
  }

  // ── 9) 派发：加载时起取活循环，gateway_start / gateway_stop 兜底 ────────
  // 理由同上（延迟加载 → 钩子已经过去了）。start() 幂等，两条路径都跑只会多一行日志。
  // 万一加载真的发生在网关装好兜底请求上下文之前，第一轮 tick 里 subagent.run 会抛，
  // 派发器把任务原样放回 queued 重试（src/dispatch/scheduler.ts 的 returnToQueue），
  // 不会把任务烧成 failed。
  //
  // `api.runtime` 是**惰性 getter**：这套安装的构建里解析不到插件运行时模块
  // （allbot-src/src/plugins/loader.ts:1152「Unable to resolve plugin runtime module」），
  // 直接读会让 register 抛错、整个插件（工具/钩子/桥路由）一起掉线。
  //
  // 拿不到宿主运行时就用**本机工人**（src/dispatch/local-worker.ts）：派发器自己带模型循环，
  // 工具走我们自己的手。2026-11-25 实测：连网关 WS 那条退路也不行——共享令牌连上来是
  // 没有权限的（allbot 自己的测试：「shared token => connected with cleared scopes」，
  // 调 agent 回 missing scope: operator.write），所以只能自己带工人。
  const { subagent, runtimeSource, zcodeForeman, zcodeWorker } = createSubagentRuntime({
    api,
    db,
    config,
    paths,
    handDeps,
    handTools,
    identity,
    liveAutoApprove,
    snapshotsRoot,
    log,
  });

  // 结算之后的收尾：里程碑快照 → 阶段小结 → 推进里程碑 → 记重排点 → 跑偏裁判
  // （src/dispatch/after-settle.ts）。小结与裁判都走模型池（与工人同一个地址）；
  // 拿不到模型时各自退成 skipped / unclear，不影响结算（也不假装 on_track）。
  // complete 已在上面的桥接线段定义（说人话改写与这里共用同一份）。
  /** 结算后自我优化提案 + 每日健康回看（两路独立计时，都不改源码）。 */
  function installSelfImproveAfterSettle(input: {
    db: LedgerDb;
    config: DotCoreConfig;
    completeJson: (p: string) => Promise<string>;
    selfImproveRoot: string;
    log: (level: "info" | "warn" | "error", msg: string) => void;
  }): { proposeAfterSettle(taskId: string): Promise<void>; healthAfterSettle(): void } {
    const { db, config, completeJson, selfImproveRoot, log } = input;
    // ── 自我优化：结算之后看一次账本，提改动建议（只写账本 + 请示卡，绝不改源码）──
    // 2026-11-25 用户要求「这个默认开」：能力默认开，开关仍在 config.self_improve.enabled，
    // 但**出闸是硬的**：apply.ts 的黑名单（闸门/拒绝名单/账本/看门狗/selfimprove 自己）
    // 一律拒绝，改配置也只能走请示卡等人点。提案上限 max_proposals_per_day（默认 2）。
    let lastProposeAt = 0;
    const proposeAfterSettle = async (taskId: string): Promise<void> => {
      if (config.self_improve.enabled !== true) return;
      // 到当天上限就不再调模型：不然每个任务结算都白花一次调用。
      try {
        if (proposalsToday(db) >= config.self_improve.max_proposals_per_day) return;
      } catch {
        return;
      }
      // 两次提案至少隔 10 分钟：连着结算三单就提三次会很吵。
      if (Date.now() - lastProposeAt < 10 * 60 * 1000) return;
      lastProposeAt = Date.now();
      try {
        // 证据三路（2026-11-25 用户要求「根据历史会话的问题和用户反馈改进」）：
        //   1) 失败/中断的步骤（工具的原文报错）；
        //   2) 没做成的任务（意图 + 账本给的终态原因）——很多失败根本没落步骤，只看步骤会漏光；
        //   3) 用户反馈（对话里点「不对」写进来的 user_feedback）——用户说的比账本更准。
        const samples: string[] = [];
        for (const row of db
          .prepare(
            "select tool, status, substr(coalesce(error,''),1,160) e from steps where status in ('failed','interrupted') order by rowid desc limit 8",
          )
          .all() as Array<{ tool: string; status: string; e: string }>) {
          samples.push(`步骤 ${row.tool} ${row.status}${row.e === "" ? "" : `：${row.e}`}`);
        }
        for (const row of db
          .prepare(
            "select substr(intent,1,80) i, substr(coalesce(state_reason,''),1,160) r from tasks where state = 'failed' order by created_at desc limit 6",
          )
          .all() as Array<{ i: string; r: string }>) {
          samples.push(`任务「${row.i}」没做成：${row.r || "账本没写原因"}`);
        }
        for (const row of db
          .prepare("select payload_json p from events where type = 'user_feedback' order by seq desc limit 8")
          .all() as Array<{ p: string }>) {
          try {
            const payload = JSON.parse(row.p) as { verdict?: string; note?: string; task_id?: string };
            const verdict = payload.verdict === "good" ? "说这条做对了" : "说这条不对";
            samples.push(`用户${verdict}${payload.note ? `：${String(payload.note).slice(0, 200)}` : "（没写原因）"}`);
          } catch {
            // 坏 JSON 当没这条
          }
        }
        const outcome = await proposeImprovementsWithReason({
          db,
          metrics: collectMetrics(db),
          samples,
          complete: completeJson,
          config,
          // 出卡前验目标：改不了的提案不出卡（不让用户白点一次同意）。
          root: selfImproveRoot,
        });
        if (outcome.proposals.length > 0) {
          log("info", `自我优化：任务 ${taskId} 结算后提了 ${outcome.proposals.length} 条改动建议（等你在审批里点）`);
        } else {
          log("warn", `自我优化：这一轮没提（${outcome.reason}）`);
        }
      } catch (err) {
        log("warn", `自我优化提案失败：${(err as Error).message}`);
      }
    };

    // ── 自我优化：部署后健康回看（每天最多一次，只出卡不回滚）────────────────
    // 与提案共用结算后的时机，但完全独立：不动 lastProposeAt 的语义。
    let lastHealthAt = 0;
    const healthAfterSettle = (): void => {
      if (config.self_improve.enabled !== true) return;
      if (Date.now() - lastHealthAt < 24 * 60 * 60 * 1000) return;
      lastHealthAt = Date.now();
      try {
        const out = runHealthCheck(db, { logger: log });
        if (out.due) log("info", `自我优化健康回看：${out.detail}`);
      } catch (err) {
        log("warn", `自我优化健康回看失败：${(err as Error).message}`);
      }
    };
    return { proposeAfterSettle, healthAfterSettle };
  }
  const { proposeAfterSettle, healthAfterSettle } = installSelfImproveAfterSettle({
    db,
    config,
    completeJson,
    selfImproveRoot,
    log,
  });

  const agendaRecovery = agendaFeishu === undefined || !config.proactive.agenda.enabled
    ? undefined
    : () => recoverAgendaSideEffects(db, {
        feishu: agendaFeishu,
        markExecutingUncertain: true,
      });

  const dispatch = new Dispatcher({
    db,
    config,
    // 进程级独占：网关会把这个插件加载两次（2026-11-26 日志 06:04:38 [gateway] 与
    // 06:06:27 [plugins] 各起一个派发器，max_concurrent=3 实际跑成 6）。两次装载是两个
    // jiti 模块副本，靠 Dispatcher 自己的 started 挡不住；锁名取账本路径，同一进程里
    // 第二份实例 start() 会直接放弃起循环（src/dispatch/scheduler.ts 的 ownerRegistry）。
    lockKey: paths.ledgerPath,
    runtime: subagent === undefined ? undefined : { subagent },
    logger: log,
    agendaHandler: config.proactive.agenda.enabled && agendaFeishu !== undefined
      ? createAgendaHandler({
          deps: {
            db,
            complete: poolComplete,
            config: {
              calendarId: config.proactive.agenda.calendarId,
              timezone: config.proactive.agenda.timezone,
              defaultDurationMinutes: config.proactive.agenda.defaultDurationMinutes,
              workingHours: config.proactive.agenda.workingHours,
              ignoreCategories: config.proactive.agenda.ignoreCategories,
              minorOverlapPolicy: config.proactive.agenda.minorOverlapPolicy,
              minorOverlapMinutes: config.proactive.agenda.minorOverlapMinutes,
              maxExtractionsPerSource: config.proactive.agenda.maxExtractionsPerSource,
              maxDailyExtractions: config.proactive.agenda.maxDailyExtractions,
              retryBaseDelayMs: config.proactive.agenda.retryBaseDelayMs,
              extractionTimeoutMs: config.proactive.agenda.extractionTimeoutMs,
              rawBodyRetentionDays: config.proactive.agenda.rawBodyRetentionDays,
              extractionRetentionDays: config.proactive.agenda.extractionRetentionDays,
              keepRawBodyAfterSettle: config.proactive.agenda.keepRawBodyAfterSettle,
              autoCreate: false,
            },
          },
          feishu: agendaFeishu,
          identity: identity,
        })
      : undefined,
    recoverAgendaSideEffects: agendaRecovery,
    afterSettle: async (input) => {
      const report = await afterSettle(
        {
          db,
          snapshotsRoot,
          budgetTokens: config.budget.tokens,
          complete,
          // 跑偏裁判：off_track 由裁判自己写 state_reason + drift_verdict 事件，
          // 任务终态一律不改（done 不会因此变 failed）。
          judgeDrift: (drift) => runDriftCheck({ db, complete, logger: log }, drift),
          logger: log,
        },
        input,
      );
      // 巡检结论里的「要动 / 要确认」事项 → 审批确认卡（工单 10）。
      // 只在 done 且结论带标记时建卡；内部 try/catch，只记日志，不影响结算。
      wireInspectionConfirmAfterSettle({ db, logger: log, lastConclusion }, input);
      await proposeAfterSettle(input.taskId);
      healthAfterSettle();
      return report;
    },
  });
  wakeDispatcher = () => dispatch.wake();
  dispatch.start();
  registerHookCompat(api, "gateway_start", () => dispatch.start(), "dot-core.dispatch.start");

  // 网关派发器也写 dispatcher.lock（2026-12-08 复核 B1）：CLI `dispatch` 的
  // residentDispatcherOf 只认这把锁；以前只有 serve() 写，网关正常在跑时磁盘无锁，
  // `dispatch` 一律报错退出 2。现在网关进程开着派发器时写同一把锁，CLI 能认出它。
  // 读写/判活口径统一走 runtime/dispatcher-lock.ts（复核 B4/B3）：死锁视为无锁照常
  // 覆盖；删除只认 owner+pid，不误删 serve() 或别的进程。
  const gatewayLockPath = join(dirname(paths.ledgerPath), "dispatcher.lock");
  const markGatewayDispatcher = () => {
    if (!config.dispatch.enabled || subagent === undefined) return;
    try {
      claimDispatcherLock(gatewayLockPath, {
        pid: process.pid,
        owner: "gateway",
        ledgerPath: paths.ledgerPath,
      });
    } catch { /* 写锁失败不影响网关本身；CLI 会按没锁处理 */ }
  };
  const clearGatewayDispatcher = () => {
    try { clearOwnedDispatcherLock(gatewayLockPath, "gateway", process.pid); }
    catch { /* 锁不在或坏形状，无需删 */ }
  };
  markGatewayDispatcher();
  registerHookCompat(api, "gateway_start", () => markGatewayDispatcher(), "dot-core.dispatch.lock");

  // ── 主动监控：默认关；开了才轮询触发器（含 email）───────────────────────
  // 2026-12-01 之前 ProactiveMonitor 是死代码（没有任何生产构造/start 调用），
  // 只加触发器类型不会产生任务。这里补上真正的接线：onTrigger 把插值后的
  // taskTemplate 交给 createTask（与桥接任务同一条账本入口），source=proactive。
  // email 探针复用邮箱手的 helper 路子：list --unread-only，不连真邮箱除非用户开了总开关
  // 且配置了 email.json；探针没配好时返回 false，不假装成功。
  // 真机 2026-12-08 看到 dot-core 插件在同一个网关进程里被注册了 10 份，每份都会
  // new 一个 ProactiveMonitor。派发器有 dispatcher.lock 兜底，主动监控没有——
  // 不管的话，配了触发器之后一个事件会被建出 7～10 个重复任务。这里按账本路径
  // 做进程级去重：同一账本只起一个轮询循环。用账本路径当键（不用布尔标记）是
  // 为了测试里每个用例用自己的临时账本，互不影响。
  const proactiveRegistry = globalThis as unknown as { __dotProactiveByLedger?: Set<string> };
  const proactiveLedgers = (proactiveRegistry.__dotProactiveByLedger ??= new Set<string>());
  const collector = createWorkMonitorCollector({
    paths,
    config,
    todoRulesPath,
    log,
    wecomTodoPaths,
    wecomTodoDbPresent,
    emailReader: opts.collectorEmailReader,
  });
  const { monitor: proactiveMonitor } = installProactiveMonitor({
    db,
    config,
    paths,
    opts,
    log,
    wakeDispatcher: wakeDispatcher as () => void,
    collector,
    proactiveLedgers,
  });

  /** 快照回收 + agenda 保留定时器：只在主份起，全部 unref，stop() 清全部 timer。 */
  function installMaintenance(input: {
    db: LedgerDb;
    config: DotCoreConfig;
    paths: DotPaths;
    snapshotsRoot: string;
    isPrimary: boolean;
    opts: DotCoreOptions;
    runRetention: (reason: string) => void;
    log: (level: "info" | "warn" | "error", msg: string) => void;
  }): { stop(): void } {
    const { db, config, snapshotsRoot, isPrimary, opts, runRetention, log } = input;
    // ── 快照回收：配置里 keepalive.snapshots_max_gb 早就写了，但一直没人执行 ──
    // 2026-11-25 真机上快照目录长到 12 GB，C 盘只剩 10 MB，之后所有写动作全 ENOSPC。
    // 口径：只删旧任务的快照目录，正在跑/排队的留着；账本里的历史行不动。
    // 2026-11-27 补：上限不再只看配置。盘剩不到 1.5 GB 时按「腾到 2.5 GB」倒推预算——
    // 那天 C 盘只剩 0.5 GB、keeper 把接新任务停了，快照 1.8 GB 却没到 5 GB 上限，一个都没删。
    // 用异步版：快照目录 18 万个文件，同步遍历会把事件循环按住 15～29 秒，
    // 网关上的手机轮询（/bridge/status）跟着超时。
    let sweeping = false;
    // 上一次走完全树之后记下来的占用。用它判断「要不要再走一遍」——
    // 18 万个文件，哪怕异步走完也要一两分钟，libuv 的 4 个线程全占着，
    // 网关期间的其它请求（手机轮询）就排队。所以：盘不紧、占用也没接近上限时，干脆不走。
    let lastTotalBytes: number | null = null;
    function liveTaskIds(): string[] {
      const ids: string[] = [];
      for (const t of listTasks(db, { state: ["running", "queued"] })) ids.push(t.id);
      return ids;
    }
    async function sweepNow(reason: string): Promise<void> {
      if (sweeping) return; // 上一轮还没走完就别叠上去
      sweeping = true;
      try {
        const live = liveTaskIds();
        const configured = gbToBytes(config.keepalive.snapshots_max_gb);
        const out = await sweepSnapshotsAsync({
          root: snapshotsRoot,
          configuredBytes: configured,
          keepTaskIds: live,
        });
        lastTotalBytes = out.keptBytes;
        if (out.limitBytes < configured) {
          log(
            "warn",
            `盘紧（${reason}）：快照预算从 ${Math.round(configured / 1024 / 1024)} MB 压到 ` +
              `${Math.round(out.limitBytes / 1024 / 1024)} MB（占用 ${Math.round(out.keptBytes / 1024 / 1024)} MB）`,
          );
        }
        if (out.removed.length > 0) {
          const freedMb = Math.round(out.freedBytes / 1024 / 1024);
          appendEvent(db, {
            type: "snapshots_reclaimed",
            payload: {
              removed: out.removed.length,
              freed_mb: freedMb,
              kept_mb: Math.round(out.keptBytes / 1024 / 1024),
              limit_mb: Math.round(out.limitBytes / 1024 / 1024),
            },
          });
          log("info", `快照回收（${reason}）：删了 ${out.removed.length} 个任务目录，腾出 ${freedMb} MB`);
        }
      } catch (err) {
        log("warn", `快照回收失败（不影响主流程）：${(err as Error).message}`);
      } finally {
        sweeping = false;
      }
    };
    /** 盘紧，或者上次量到的占用已经到上限八成：才值得再走一遍全树。 */
    function worthSweeping(): boolean {
      const free = freeBytesAt(snapshotsRoot);
      if (free !== null && free < TIGHT_FREE_BYTES) return true;
      const configured = gbToBytes(config.keepalive.snapshots_max_gb);
      return lastTotalBytes !== null && lastTotalBytes >= configured * 0.8;
    }
    function sweepOnTimer(): void {
      if (worthSweeping()) void sweepNow("定时巡检");
    }
    function sweepOnBoot(): void {
      if (worthSweeping()) void sweepNow("启动巡检");
    }
    function sweepOnTightTimer(): void {
      const free = freeBytesAt(snapshotsRoot);
      if (free !== null && free < TIGHT_FREE_BYTES) void sweepNow("盘紧");
    }
    function retentionOnTimer(): void {
      runRetention("定时");
    }
    function retentionIntervalMs(): number {
      return opts.retentionIntervalMs ?? 24 * 60 * 60 * 1000;
    }
    // 定时器也只在主份上起：两份各扫一遍 18 万个文件的快照目录，白白抢 IO。
    const sweepTimer = isPrimary ? setInterval(sweepOnTimer, 30 * 60 * 1000) : undefined;
    unrefTimer(sweepTimer);
    // 启动后盘紧才立刻走一遍；盘宽裕就等定时那一轮，别在启动窗口里拖慢网关。
    const sweepBoot = isPrimary ? setTimeout(sweepOnBoot, 15_000) : undefined;
    unrefTimer(sweepBoot);
    // 盘紧时不必等那半小时。量余量是 1 个系统调用，很便宜。
    const tightTimer = isPrimary ? setInterval(sweepOnTightTimer, 5 * 60 * 1000) : undefined;
    unrefTimer(tightTimer);
    const retentionTimer = isPrimary ? setInterval(retentionOnTimer, retentionIntervalMs()) : undefined;
    unrefTimer(retentionTimer);
    function maintenanceStop(): void {
      if (retentionTimer !== undefined) clearInterval(retentionTimer);
      if (sweepTimer !== undefined) clearInterval(sweepTimer);
      if (sweepBoot !== undefined) clearTimeout(sweepBoot);
      if (tightTimer !== undefined) clearInterval(tightTimer);
    }
    return { stop: maintenanceStop };
  }
  const maintenance = installMaintenance({
    db,
    config,
    paths,
    snapshotsRoot,
    isPrimary,
    opts,
    runRetention,
    log,
  });
  // TING-6 系统事件采集 + DONG-6 每日记忆自动归档：只在主份起（60s 周期、unref、stop 清理）。
  const systemArchiveLoop = createPrimarySystemArchiveLoop(isPrimary, paths, config, log);
  async function stopGatewayDispatch(): Promise<void> {
    dispatch.stop();
    clearGatewayDispatcher();
    if (zcodeForeman !== undefined) await zcodeForeman.close();
    if (zcodeWorker !== undefined) await zcodeWorker.close();
  }
  const stopChannel = registerHookCompat(api, "gateway_stop", stopGatewayDispatch, "dot-core.dispatch.stop");
  log(
    "info",
    `派发器已就位（dispatch.enabled=${config.dispatch.enabled}，间隔 ${config.dispatch.interval_ms}ms，` +
      `单会话 ${config.dispatch.session_timeout_ms}ms，执行通道 ${runtimeSource}` +
      `${subagent === undefined ? "（不可用，只排队不派发）" : ""}，停止钩子 ${stopChannel}）`,
  );

  return {
    db,
    config,
    paths,
    checks,
    identity,
    heartbeat,
    governor,
    dispatch,
    stop: () => {
      dispatch.stop();
      clearGatewayDispatcher();
      if (zcodeWorker !== undefined) void zcodeWorker.close().then(undefined, ignoreCloseError);
      proactiveMonitor?.stop();
      proactiveLedgers.delete(paths.ledgerPath);
      heartbeat.stop();
      maintenance.stop();
      systemArchiveLoop?.stop();
      try {
        db.close();
      } catch {
        // 已经关了就算了
      }
      // 让出主份：同进程里再起一份（测试会这么用）仍然能跑常驻工作。
      if (isPrimary) releasePrimary(paths.ledgerPath);
    },
  };
}

/** 插件清单里的模块定义。allbot 走 jiti 直载本文件，默认导出即可。 */
const plugin: PluginDefinitionLike = {
  id: PLUGIN_ID,
  name: "dot-core",
  version: PLUGIN_VERSION,
  description: "dot 合并方案的大脑：账本唯一写入口、闸门、手、上下文锚点、桥路由",
  configSchema: DOT_CORE_CONFIG_SCHEMA as unknown as Record<string, unknown>,
  register(api: PluginApiLike): void {
    registerDotCore(api, envOptions());
  },
};

export default plugin;
