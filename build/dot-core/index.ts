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
  BridgeNotifyClient,
  readBridgeToken,
  registerBridgeRoutes,
  resolveDotPaths,
  type DotPaths,
} from "./src/bridge/index.ts";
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
  createBrowserHand,
  createDesktopHand,
  createPracticeTool,
  createFeishuHand,
  readFeishuCredsFromFile,
  createEmailHand,
  createWechatHand,
  createWecomHand,
  createPhoneHand,
  createPhoneTaskHand,
  createLocalMcpHand,
  createTodoRulesHand,
  TODO_RULES_TOOL_NAME,
  TODO_RULES_TOOL_DESCRIPTION,
  TODO_RULES_TOOL_PARAMETERS,
  runFilesHand,
  runExecHand,
  runBashHand,
  resolveWecomPaths,
  EXEC_TOOL_NAME,
  EXEC_TOOL_DESCRIPTION,
  EXEC_TOOL_PARAMETERS,
  BASH_TOOL_NAME,
  BASH_TOOL_DESCRIPTION,
  BASH_TOOL_PARAMETERS,
  registerIdentityHook,
  registerBuiltinHooks,
  type BuiltinGovernor,
  type HandDeps,
} from "./src/hands/index.ts";
import {
  BROWSER_TOOL_PARAMETERS,
  CLEAN_BROWSER_TOOL_DESCRIPTION,
  CLEAN_BROWSER_TOOL_NAME,
  DESKTOP_TOOL_DESCRIPTION,
  DESKTOP_TOOL_NAME,
  DESKTOP_TOOL_PARAMETERS,
  EMAIL_TOOL_DESCRIPTION,
  EMAIL_TOOL_NAME,
  EMAIL_TOOL_PARAMETERS,
  FILES_TOOL_DESCRIPTION,
  FILES_TOOL_NAME,
  FILES_TOOL_PARAMETERS,
  LOGGED_BROWSER_TOOL_DESCRIPTION,
  LOGGED_BROWSER_TOOL_NAME,
  WECHAT_TOOL_DESCRIPTION,
  WECHAT_TOOL_NAME,
  WECOM_TOOL_DESCRIPTION,
  WECOM_TOOL_NAME,
  WECOM_TOOL_PARAMETERS,
  PHONE_TOOL_DESCRIPTION,
  PHONE_TOOL_NAME,
  PHONE_TOOL_PARAMETERS,
  PHONE_TASK_TOOL_DESCRIPTION,
  PHONE_TASK_TOOL_NAME,
  PHONE_TASK_TOOL_PARAMETERS,
  LOCALMCP_TOOL_DESCRIPTION,
  LOCALMCP_TOOL_NAME,
  LOCALMCP_TOOL_PARAMETERS,
  FEISHU_TOOL_DESCRIPTION,
  FEISHU_TOOL_NAME,
  FEISHU_TOOL_PARAMETERS,
  WECHAT_TOOL_PARAMETERS,
  createHandTool,
  type HandToolSpec,
} from "./src/hands/hand-tool.ts";
import { createRecallPluginTool, RECALL_TOOL_NAME, registerAnchorHook } from "./src/context/index.ts";
import { afterSettle, createZCodeForeman, Dispatcher } from "./src/dispatch/index.ts";
import { createLocalWorkerRuntime, createPoolModelComplete } from "./src/dispatch/local-worker.ts";
import { checkPoolSystemAtStartup } from "./src/dispatch/pool-system-check.ts";
import { createZCodeWorkerRuntime, type ZCodeWorkerRuntime } from "./src/dispatch/zcode-worker.ts";
import { createWorkerRouter } from "./src/dispatch/worker-router.ts";
import { ProactiveMonitor } from "./src/proactive/index.ts";
import { runProactiveHeartbeatCheck } from "./src/proactive/heartbeat.ts";
import { runSuggestTick } from "./src/proactive/suggest.ts";
import { buildWorkDigest, buildWorkMonitorIntent, parseSourceHealth, updateSourceHealth, type PatrolSource } from "./src/proactive/collect.ts";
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
import { createReplyService, mergeReplyToolRunners } from "./src/reply/index.ts";
import { getPersonalizeStore, personaSegments } from "./src/personalize/index.ts";
import { buildMemoryContext, getMemoryStore } from "./src/memory/index.ts";
import { extractFromReply } from "./src/memory/reply-extract.ts";
import { createScheduleToolRunner } from "./src/reply/feishu-schedule.ts";
import { createFeishuImToolRunner, fetchFeishuImRecentMessages } from "./src/reply/feishu-im.ts";
import { createWecomQueryToolRunner } from "./src/reply/wecom-query.ts";
import { createPhoneQueryToolRunner } from "./src/reply/phone-query.ts";
import { createEmailQueryToolRunner, listEmailMessages, type EmailMessageRow } from "./src/reply/email-query.ts";
import { createWechatQueryToolRunner, fetchWechatRecentMessages } from "./src/reply/wechat-query.ts";
import { createPersonalTodoToolRunner, formatTodoRulesSummary, readTodoRulesFile, todoCaveatText, wecomLagDetail } from "./src/reply/todo-source.ts";
import { readRecentMessages, wecomStaleness } from "./src/hands/wecom.ts";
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

/**
 * 真正干活的部分。单独导出是为了能在测试里用一个假 api 跑完整个装载流程，
 * 不必起 allbot 网关。
 */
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

  // ── 4) 通知通道：请示卡交给桥 ───────────────────────────────────────────
  const notify = async (approvalId: string): Promise<{ ok: boolean; detail: string }> => {
    const token = readBridgeToken(paths.tokenPath);
    if (token.token === null) {
      const detail = `桥 token 读不到（${token.error ?? "未知"}）：请示卡 #${approvalId} 没有转发`;
      log("warn", detail);
      return { ok: false, detail };
    }
    const client = new BridgeNotifyClient({ token: token.token });
    const result = await client.notify(approvalId);
    log(result.ok ? "info" : "warn", `请示卡 #${approvalId} 转给桥：${result.detail}`);
    return { ok: result.ok, detail: result.detail };
  };

  // ── 5) 手：身份表 + 练习工具 + 内置工具治理 ──────────────────────────────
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
  const addHand = (name: string, make: () => HandToolSpec): void => {
    let spec: HandToolSpec;
    try {
      spec = make();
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
  addHand(FILES_TOOL_NAME, () => ({
    name: FILES_TOOL_NAME,
    description: FILES_TOOL_DESCRIPTION,
    parameters: FILES_TOOL_PARAMETERS,
    run: (req, overrides) => runFilesHand(handDeps, req, overrides),
  }));
  // 命令手（2026-11-27）：工人的工具表里原来没有它，所以「写完跑测试」只能去点桌面开终端，
  // 16 步全耗在 desktop 上最后卡住。这里挂进来，带白名单与工作区 cwd，判档交给 judge。
  addHand(EXEC_TOOL_NAME, () => ({
    name: EXEC_TOOL_NAME,
    description: EXEC_TOOL_DESCRIPTION,
    parameters: EXEC_TOOL_PARAMETERS,
    run: (req, overrides) => runExecHand(handDeps, req, overrides),
  }));
  // FreeHand 风格的 bash 手（2026-12-15）：完整 shell，能写脚本/造工具/跑任意命令。
  // 仍走同一套七步与闸门（judge 把 bash 当 exec 类判档，危险/凭据/敏感数据照旧拦或出卡）。
  addHand(BASH_TOOL_NAME, () => ({
    name: BASH_TOOL_NAME,
    description: BASH_TOOL_DESCRIPTION,
    parameters: BASH_TOOL_PARAMETERS,
    run: (req, overrides) => runBashHand(handDeps, req, overrides),
  }));
  addHand(DESKTOP_TOOL_NAME, () => {
    // 20 秒（MCP 客户端默认）在复杂屏幕上不够：真机账本里 Snapshot/Screenshot 连续超时把任务打死。
    // 60 秒只影响单次调用，不是整个任务；真卡住时仍然会中止。
    const hand = createDesktopHand(handDeps, { timeoutMs: 60_000 });
    return {
      name: DESKTOP_TOOL_NAME,
      description: DESKTOP_TOOL_DESCRIPTION,
      parameters: DESKTOP_TOOL_PARAMETERS,
      run: (req, overrides) => hand.run(req, overrides),
    };
  });
  for (const [kind, name, description] of [
    ["logged_browser", LOGGED_BROWSER_TOOL_NAME, LOGGED_BROWSER_TOOL_DESCRIPTION],
    ["clean_browser", CLEAN_BROWSER_TOOL_NAME, CLEAN_BROWSER_TOOL_DESCRIPTION],
  ] as const) {
    addHand(name, () => {
      const hand = createBrowserHand(handDeps, kind);
      return {
        name,
        description,
        parameters: BROWSER_TOOL_PARAMETERS,
        run: (req, overrides) => hand.run(req, overrides),
      };
    });
  }

  // 微信：只在配置开着时接（默认开）。服务没起不影响别的工具，调了就是「干不了」。
  if (config.wechat.enabled) {
    addHand(WECHAT_TOOL_NAME, () => {
      const hand = createWechatHand(handDeps);
      return {
        name: WECHAT_TOOL_NAME,
        description: WECHAT_TOOL_DESCRIPTION,
        parameters: WECHAT_TOOL_PARAMETERS,
        run: (req, overrides) => hand.run(req, overrides),
      };
    });
  }

  // 企业微信（只读）：读 D:/项目/IM/wxwork_export 的解密副本。只读查询，判 1 档，
  // 不进审批；库新旧由 status 如实说，不假装实时。
  if (config.wecom.enabled) {
    addHand(WECOM_TOOL_NAME, () => {
      const hand = createWecomHand(handDeps);
      return {
        name: WECOM_TOOL_NAME,
        description: WECOM_TOOL_DESCRIPTION,
        parameters: WECOM_TOOL_PARAMETERS,
        run: (req, overrides) => hand.run(req, overrides),
      };
    });
  }

  // 手机只读手（2026-12-16）：走言出 APK 的 MCP 读状态/屏幕/应用/通知/通话，
  // 五个动作全只读。token 从配置的文件每次现读，没配或没连上就如实说干不了。
  // 手机任务手（2026-12-17）：同一份 MCP 连接，把事交给手机上的言出做。
  // list/status/wait 只读直接做；run/answer/steer/cancel 每次出请示卡（审批策略 always，
  // 不吃自动同意与同类免卡）；手机上付款/确认类步骤留在手机上（waiting_on_phone）。
  if (config.phone.enabled) {
    addHand(PHONE_TOOL_NAME, () => {
      const hand = createPhoneHand(handDeps);
      return {
        name: PHONE_TOOL_NAME,
        description: PHONE_TOOL_DESCRIPTION,
        parameters: PHONE_TOOL_PARAMETERS,
        run: (req, overrides) => hand.run(req, overrides),
      };
    });
    addHand(PHONE_TASK_TOOL_NAME, () => {
      const hand = createPhoneTaskHand(handDeps);
      return {
        name: PHONE_TASK_TOOL_NAME,
        description: PHONE_TASK_TOOL_DESCRIPTION,
        parameters: PHONE_TASK_TOOL_PARAMETERS,
        run: (req, overrides) => hand.run(req, overrides),
      };
    });
  }

  // 本机 LocalMCP（2026-12-18）：把编码任务派给本机 ZCode 等本地 AI 引擎并取回结果。
  // 不依赖配置开关，始终挂上；服务没起或读不到密钥时 prepare 如实失败，不假装派出去。
  addHand(LOCALMCP_TOOL_NAME, () => {
    const hand = createLocalMcpHand(handDeps);
    return {
      name: LOCALMCP_TOOL_NAME,
      description: LOCALMCP_TOOL_DESCRIPTION,
      parameters: LOCALMCP_TOOL_PARAMETERS,
      run: (req, overrides) => hand.run(req, overrides),
    };
  });

  // 飞书日历：凭据直接读 allbot.json（跟桥读网关 token 同一个文件，不另存一份）。
  // 没凭据就不挂这只手 —— 挂了也只会每次都回「没凭据」，白占工人工具表一格。
  const feishuCreds = readFeishuCredsFromFile(paths.configPath);
  let agendaFeishuHand: ReturnType<typeof createFeishuHand> | undefined;
  if (feishuCreds !== null) {
    addHand(FEISHU_TOOL_NAME, () => {
      const hand = createFeishuHand(handDeps, { creds: feishuCreds });
      agendaFeishuHand = hand;
      return {
        name: FEISHU_TOOL_NAME,
        description: FEISHU_TOOL_DESCRIPTION,
        parameters: FEISHU_TOOL_PARAMETERS,
        run: (req, overrides) => hand.run(req, overrides),
      };
    });
  } else {
    log("warn", "飞书手没挂上：allbot.json 里没有 channels.feishu 的 appId/appSecret");
  }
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

  // 邮箱：没配置也挂上，调用时如实回「未配置」（与方案一致，不假装成功）。
  // 凭据只在 helper 子进程里读 ~/.allbot/dot/email.json，不进工人参数与账本。
  addHand(EMAIL_TOOL_NAME, () => {
    const hand = createEmailHand(handDeps);
    return {
      name: EMAIL_TOOL_NAME,
      description: EMAIL_TOOL_DESCRIPTION,
      parameters: EMAIL_TOOL_PARAMETERS,
      run: (req, overrides) => hand.run(req, overrides),
    };
  });

  addHand(TODO_RULES_TOOL_NAME, () => {
    const hand = createTodoRulesHand(handDeps, {
      // 与读取器 createPersonalTodoToolRunner 共用 todoRulesPath。
      rulesPath: todoRulesPath,
    });
    return {
      name: TODO_RULES_TOOL_NAME,
      description: TODO_RULES_TOOL_DESCRIPTION,
      parameters: TODO_RULES_TOOL_PARAMETERS,
      run: (req, overrides) => hand.run(req, overrides),
    };
  });

  const governor = registerBuiltinHooks(api, { db, config, notify, logger: log });
  log("info", "已注册内置工具钩子（工人会话里每个工具都过闸门并记账；process/subagents 等直接拒）");

  // ── 6) 上下文：锚点 ─────────────────────────────────────────────────────
  registerAnchorHook(api, { db, logger: log });
  log("info", "已注册 before_prompt_build 锚点钩子（只管 task:* 工人会话）");

  // ── 7) A.9 恢复协议：加载时校验 + 恢复，gateway_start 再兜一次 ──────────
  //
  // 两条事实（都在源码里，2026-11-25 复核）：
  // 1) 注册通道必须是 `api.on`（类型化钩子），不是 `api.registerHook`：
  //    global runner 的 `hasHooks` 查的是 `registry.typedHooks`
  //    （allbot-src/src/plugins/hooks.ts:1094-1096），而 `api.registerHook` 写的是
  //    `registry.hooks`（plugins/registry.ts:197-260）。写错通道 = 钩子永不执行。
  //    统一走 registerHookCompat（src/plugin-api.ts），没有 `on` 的老构建退回 registerHook。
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
  //   个人待办（D12：邮箱/微信/企微/飞书四来源，无参数，三态口径）。
  // 哪个依赖不满足就不挂哪个，不许全有或全无；没挂的由提示词按实际缺失如实说查不了。
  // 六家都只读：写动作（发消息/发邮件）照旧走工人任务 + 审批，不在这条通道里。
  const poolReply = createPoolModelComplete(config, undefined, undefined, {
    maxTokens: 2000,
    timeoutMs: config.reply.deadline_ms,
  });
  // 个人待办（D12）：四个来源的取数器在这里接线（窗口 7 天、每源条数上限是范围限制不是 token 闸）。
  // 用户口径规则跟 config.json 同级：读不到/格式不对时收集器按没有规则处理，不影响查询。
  const todoSinceDate = (): string => new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
  const todoSinceSec = (): number => Math.floor(Date.now() / 1000) - 7 * 86400;
  const wecomTodoPaths = resolveWecomPaths(handDeps);
  const wecomTodoDbPresent = (): boolean => {
    try {
      return statSync(wecomTodoPaths.dbPath).isFile();
    } catch {
      return false;
    }
  };
  const todoRunner = createPersonalTodoToolRunner({
    db,
    // 生产路径：~/.allbot/dot/todo-rules.json（config.json 同级；测试改 configPath 时也跟着换目录）。
    // 与 todo_rules 手共用同一个变量（上面 todoRulesPath），一边改了另一边不会还在读旧路径。
    rulesPath: todoRulesPath,
    email: () => listEmailMessages({ since: todoSinceDate(), limit: 50 }),
    wechat: () =>
      fetchWechatRecentMessages({
        enabled: config.wechat.enabled,
        mcpUrl: config.wechat.mcp_url,
        since: todoSinceDate(),
        maxChats: 5,
        perChat: 40,
      }),
    wecom: async () => {
      if (config.wecom.enabled === false) {
        return { ok: false as const, status: "not_configured" as const, detail: "企微开关关着" };
      }
      if (!wecomTodoDbPresent()) {
        return { ok: false as const, status: "not_configured" as const, detail: "企微解密库不在" };
      }
      // D12：滞后不是失败，但要说出来——解密快照比源库旧时带一句说明，回答里会注明数据不是最新的。
      const lagDetail = wecomLagDetail(wecomStaleness(wecomTodoPaths).lagSec);
      return {
        ok: true as const,
        items: readRecentMessages(wecomTodoPaths, { since: todoSinceSec(), limit: 40, conversations: 10 }),
        ...(lagDetail === undefined ? {} : { detail: lagDetail }),
      };
    },
    feishu: () =>
      fetchFeishuImRecentMessages({
        creds: feishuCreds,
        since: todoSinceDate(),
        maxChats: 10,
        perChat: 50,
      }),
  });
  const replyToolRunner = mergeReplyToolRunners([
    feishuCreds === null ? undefined : createScheduleToolRunner({ creds: feishuCreds }),
    createFeishuImToolRunner({ creds: feishuCreds }),
    createWecomQueryToolRunner({ paths: resolveWecomPaths(handDeps), enabled: config.wecom.enabled }),
    createEmailQueryToolRunner(),
    createWechatQueryToolRunner({ enabled: config.wechat.enabled, mcpUrl: config.wechat.mcp_url }),
    createPhoneQueryToolRunner({
      enabled: config.phone.enabled,
      mcpUrl: config.phone.mcp_url,
      tokenFile: config.phone.token_file,
    }),
    todoRunner,
  ]);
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
  registerBridgeRoutes(
    api as unknown as Parameters<typeof registerBridgeRoutes>[0],
    {
      db,
      tokenPath: paths.tokenPath,
      keepPath: paths.keepPath,
      onWorkQueued: () => wakeDispatcher?.(),
      // 部署补丁要查开关（deploy.ts 里 fail-closed：不给配置就当关着）
      selfImproveConfig: config,
      // /settings 读写的就是 dot 自己的 config.json（用实际加载的那个路径，不是默认路径）
      configPath: configFile,
      feishu: agendaFeishu,
      /**
       * 自我优化的最后一段：审批一落定就接着往下走，不用人再手动调函数
       * （2026-11-25 复核：applyProposal 全仓没有生产调用点，点「同意」什么也不会发生）。
       *   第一张卡（提案，detail 里只有 proposal_id）→ 生成补丁 + 跑测试，并再出一张「要不要上机」的卡
       *   第二张卡（补丁，detail 里有 patch_id）      → 备份、打补丁、跑测试，不过回滚
       * 拒绝一律什么都不做。
       */
      onApprovalDecided: async ({ decision, approval }) => {
        if (decision !== "approved") return null;
        let detail: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(approval.detail_json ?? "{}");
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            detail = parsed as Record<string, unknown>;
          }
        } catch {
          return null;
        }
        const proposalId = typeof detail["proposal_id"] === "string" ? detail["proposal_id"] : "";
        if (proposalId === "") return null;
        const patchId = typeof detail["patch_id"] === "string" ? detail["patch_id"] : "";
        const pipeline = {
          db,
          root: selfImproveRoot,
          config,
          complete: completeJson,
          reloadRequestPath: join(paths.dotDir, "state", "reload-request.json"),
          logger: log,
        };
        if (patchId !== "") {
          let res: { ok: boolean; reason: string; backupDir?: string | null; reloadRequested?: boolean };
          try {
            res = deployReadyPatch(pipeline, patchId);
          } catch (err) {
            res = { ok: false, reason: (err as Error).message };
          }
          appendEvent(db, {
            type: res.ok ? "self_deploy_done" : "self_deploy_failed",
            payload: { patch_id: patchId, reason: res.reason, backup: res.backupDir ?? null, reload: res.reloadRequested ?? null },
          });
          log(res.ok ? "info" : "warn", `自我优化补丁 ${patchId} 上机${res.ok ? "成功" : "失败"}：${res.reason}`);
          return { ok: res.ok, reason: res.reason };
        }
        const kindRaw = typeof detail["kind"] === "string" ? detail["kind"] : "code";
        const kind: "config" | "prompt" | "code" = kindRaw === "config" || kindRaw === "prompt" ? kindRaw : "code";
        const proposal = {
          id: proposalId,
          kind,
          target: typeof detail["target"] === "string" ? detail["target"] : "",
          why: typeof detail["why"] === "string" ? detail["why"] : "",
          evidence: typeof detail["evidence"] === "string" ? detail["evidence"] : "",
          proposedChange:
            typeof detail["proposedChange"] === "string"
              ? detail["proposedChange"]
              : typeof detail["proposed_change"] === "string"
                ? detail["proposed_change"]
                : "",
          risk: typeof detail["risk"] === "string" ? detail["risk"] : "",
          expectedGain: typeof detail["expectedGain"] === "string" ? detail["expectedGain"] : "",
        };
        if (proposal.target === "" || proposal.proposedChange === "") {
          return { ok: false, reason: "这张卡缺少目标或改动内容，没法生成补丁" };
        }
        // 等生成结果再回（2026-12-15 真机：原来后台悄悄跑、只写日志，用户点了同意
        // 什么反馈都没有；29 张卡 17 张同意，没有一张真正改过东西）。
        // 生成要调模型 + 跑全量测试，桥那侧按慢路径处理（先回执，后台等这里，结果再推）。
        try {
          const r = await generatePatchForProposal(pipeline, proposal);
          log(r.ok ? "info" : "warn", `提案 ${proposalId} 生成补丁${r.ok ? "成功" : "没成"}：${r.reason}`);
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
      },
      ...(say === undefined ? {} : { say }),
      // 只回答通道的大脑一侧（brain_reply → POST /dot/bridge/v1/reply）。
      reply,
    },
  );
  log(
    "info",
    `已挂桥路由（token ${paths.tokenPath}，keep ${paths.keepPath}，说人话改写 ${say === undefined ? "关" : "开"}）`,
  );

  // ── 8b) 模型池 system 透传自检（只打日志，不阻塞启动）───────────────────
  // 2026-12-16：alldot 的 system 消息靠 Agent2API 的提示词规则 `client is other → passthrough`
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
            `模型池 system 透传自检没做成（不影响启动）：${result.problems.join("；")}。alldot 的 system 是否透传未确认；跑 node build/tools/check-pool-system.mjs 看详情`,
          );
        } else {
          log(
            "warn",
            `模型池 system 透传自检未通过：${result.problems.join("；")}。alldot 的 system 可能被 Agent2API 替换；跑 node build/tools/check-pool-system.mjs 看详情`,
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
  let subagent: SubagentRuntimeLike | undefined;
  let runtimeSource = "宿主";
  // 无头 ZCode 工人（灰度开关 config.dispatch.zcode_worker，默认关）：开着才在
  // 本机工人外面包一层派发侧路由（src/dispatch/worker-router.ts），把判定档 ≤
  // zcode_worker_max_tier 的任务派给无头工人。见下面 catch 分支里的装配。
  let zcodeWorker: ZCodeWorkerRuntime | undefined;
  // ZCode 编码工头（默认关，config.dispatch.zcode_foreman）。开启后 delegate 带齐
  // done_when/acceptance_commands/workspace 时先交给 guarded ZCode；探测不到或起不来
  // 就回落本机子工人，既有路径不变。闸门、审批、账本仍在 dot-core 这一侧。
  const zcodeForeman = config.dispatch.zcode_foreman
    ? createZCodeForeman({
        db,
        snapshotsRoot,
        hookScript: fileURLToPath(new URL("../tools/zcode-hook.mjs", import.meta.url)),
        // 验收命令等批准的口径与本机工人一致（node -e / node --test 实测 4 档，
        // 不等会把委派直接判失败并留孤儿审批单）。
        approvalWaitMs: config.approvals.inline_wait_ms,
        // 自动同意上限与本机工人吃同一个实时值（改 config.json 最多 20 秒生效）。
        autoApproveMaxTier: liveAutoApprove,
        logger: log,
      })
    : undefined;
  try {
    subagent = api.runtime?.subagent;
    if (subagent === undefined) throw new Error("api.runtime.subagent 不可用");
  } catch (err) {
    runtimeSource = "本机工人";
    log("warn", `宿主运行时不可用，改用本机工人（不依赖网关 WS 权限）：${(err as Error).message}`);
    try {
      subagent = createLocalWorkerRuntime({
        db,
        config,
        logger: log,
        // identity 必须给：四只手的第一步都是「取身份」（src/hands/hand.ts:resolveIdentity），
        // 身份表在、而这次 toolCallId 没登记过 → 一律 refusal("identity_missing")。
        // 工人不是宿主会话、不触发 before_tool_call 钩子，所以由工人在每次调用前
        // 自己补登记（local-worker.ts runLoop 里的 identityTable.remember）。
        handDeps: { notify, snapshotsRoot, identity, liveSettings: { autoApproveMaxTier: liveAutoApprove, refreshDataClasses: liveAutoApprove.refreshDataClasses } },
        extraHands: handTools,
        // dot_recall 进工人的工具表（读账本，不落步骤）；系统提示词里会给一句用法。
        enableRecall: true,
        // skillbook 也进工人工具表（读技能库里的做法说明，不落步骤）。
        // 索引由 build/tools/skills-index.mjs 生成；没有索引时这条工具会说「先建索引」。
        skillIndexPath: skillIndexPath(paths.dotDir),
        // ZCode 工头（配置开启时才有）。delegate 带契约时先给它，不可用自动回落。
        ...(zcodeForeman === undefined ? {} : { zcode: zcodeForeman }),
        // 每轮用量写 spend_ledger：这是「预算过八成」重排点的分子
        // （config.budget.tokens 是分母，见下面的 afterSettle）。
        onUsage: (input) => {
          try {
            recordSpend(db, {
              task_id: input.taskId,
              model: input.model,
              input_tokens: input.usage.input_tokens,
              output_tokens: input.usage.output_tokens,
            });
          } catch (err) {
            log("warn", `任务 ${input.taskId} 用量记账失败：${(err as Error).message}`);
          }
        },
      });
    } catch (workerErr) {
      subagent = undefined;
      log("error", `本机工人也建不起来，派发器待命：${(workerErr as Error).message}`);
    }
    // 灰度开关（config.dispatch.zcode_worker，默认关）：开着才把判定档 ≤ max_tier 的
    // 任务派给无头 ZCode 工人（src/dispatch/zcode-worker.ts），其余仍走上面的本机工人；
    // 判档与分流在派发侧（src/dispatch/worker-router.ts）。旧代码路径一行不删：
    // 开关关着 = 原来的本机工人直连，行为不变；回退 = zcode_worker 改回 false 一个字段。
    // 档位 5/6（human/deny）永不派无头工人（router 侧再兜一道）。
    if (config.dispatch.zcode_worker && subagent !== undefined) {
      try {
        zcodeWorker = createZCodeWorkerRuntime({
          db,
          snapshotsRoot,
          hookScript: fileURLToPath(new URL("../tools/zcode-hook.mjs", import.meta.url)),
          // 钩子桥等审批的口径与本机工人/工头一致（config.approvals.inline_wait_ms）。
          approvalWaitMs: config.approvals.inline_wait_ms,
          runTimeoutMs: config.dispatch.session_timeout_ms,
          // 自动同意上限与本机工人吃同一个实时值（无头每步弹卡的洞就是没接这个）。
          autoApproveMaxTier: liveAutoApprove,
          // 进程级单例：网关会把这个插件装多份，globalThis 登记表只留一个工人
          //（zcode-worker.ts 的 lockKey 口径）。
          lockKey: "dot-core.zcode-worker",
          logger: log,
        });
        subagent = createWorkerRouter({
          db,
          primary: zcodeWorker,
          fallback: subagent,
          maxTier: () => config.dispatch.zcode_worker_max_tier,
          enabled: () => config.dispatch.zcode_worker,
          logger: log,
        });
        runtimeSource = "本机工人 + 无头工人（灰度）";
        log(
          "info",
          `无头工人灰度已开：判定档 ≤ ${config.dispatch.zcode_worker_max_tier} 的任务派无头工人，其余仍走本机工人`,
        );
      } catch (err) {
        zcodeWorker = undefined;
        log("warn", `无头工人建不起来，仍走本机工人：${(err as Error).message}`);
      }
    }
  }
  // 结算之后的收尾：里程碑快照 → 阶段小结 → 推进里程碑 → 记重排点 → 跑偏裁判
  // （src/dispatch/after-settle.ts）。小结与裁判都走模型池（与工人同一个地址）；
  // 拿不到模型时各自退成 skipped / unclear，不影响结算（也不假装 on_track）。
  // complete 已在上面的桥接线段定义（说人话改写与这里共用同一份）。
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
  let proactiveMonitor: ProactiveMonitor | undefined;
  if (config.proactive.enabled && !proactiveLedgers.has(paths.ledgerPath)) {
    const runEmail = opts.proactiveEmailRunner ?? createEmailRunner();
    const monitor = new ProactiveMonitor(
      async (trigger, events) => {
        const isAgenda = config.proactive.agenda.enabled && trigger.agenda?.enabled === true;
        if (isAgenda) {
          // 阶段 B：来源任务已由 onSourceEvent → ingestAgendaSource 在同事务建好。
          // ingest 成功即成功；onTrigger 不再按 sourceKey 做全局去重守卫，
          // 否则同一来源多次事件会互相吞掉。非 agenda 模板路径保持旧行为。
          log("info", `主动监控触发器 ${trigger.name} 的来源任务已由 ingest 建好，跳过模板建任务`);
          return;
        }
        try {
          // 2026-12-16：周期巡检的前置确定性采集。先按游标取企微/邮箱增量（≤7KB 摘要），
          // 没有新增直接返回：不建任务、不调模型、不推送；有新增把摘要附进 intent，
          // 完整快照另存 state/proactive/，模型只负责据此写总结，不再自己翻原始消息。
          let collectorIntent: string | null = null;
          let collectorMeta: { emails: number; wecom: number; snapshotPath: string | null } | null = null;
          let pendingCursor: { path: string; dir: string; sinceIso: string | null; sourceHealth: unknown } | null = null;
          if (trigger.condition.collector === "work_monitor") {
            const nowD = new Date();
            const everyMinRaw = Number(trigger.condition.everyMinutes);
            const everyMin = Number.isFinite(everyMinRaw) && everyMinRaw >= 10 ? everyMinRaw : 120;
            const stateDir = join(paths.dotDir, "state");
            const cursorPath = join(stateDir, `collector-${trigger.id}.json`);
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
            // 回看最多 7 天，避免坏游标或长期没跑时一次拉爆。
            sinceMs = Math.max(sinceMs, nowD.getTime() - 7 * 86_400_000);

            // 待办口径：与待办读取器共用 todoRulesPath 与解析；坏文件/缺文件按没有规则处理。
            const rules = readTodoRulesFile({ rulesPath: todoRulesPath, ruleWarning: (m) => log("warn", m) });
            const rulesSummary = formatTodoRulesSummary(rules);

            const notes: string[] = [];
            let emailOk = false;
            let emails: EmailMessageRow[] = [];
            let wecomOk = false;
            let wecomItems: ReturnType<typeof readRecentMessages> = [];
            let emailAttempted = false;
            let wecomAttempted = false;
            let emailNotConfigured = false;
            let wecomNotConfigured = false;
            let emailFailureDetail = "";
            let wecomFailureDetail = "";
            if (config.wecom.enabled !== false) {
              if (wecomTodoDbPresent()) {
                wecomAttempted = true;
                try {
                  wecomItems = readRecentMessages(wecomTodoPaths, {
                    since: Math.floor(sinceMs / 1000),
                    limit: 80,
                    conversations: 10,
                  });
                  wecomOk = true;
                  const lag = wecomLagDetail(wecomStaleness(wecomTodoPaths).lagSec);
                  if (lag !== undefined) notes.push(lag);
                } catch (err) {
                  wecomFailureDetail = `企业微信读取失败：${err instanceof Error ? err.message : String(err)}`;
                }
              } else {
                // 企微开着但解密库不在（常见于解密库过期）：算来源失败，不假装没配。
                wecomAttempted = true;
                wecomFailureDetail = "企业微信解密库不在或已过期";
              }
            } else {
              wecomNotConfigured = true;
            }
            const emailRes = await listEmailMessages({
              since: new Date(sinceMs).toISOString().slice(0, 10),
              limit: 50,
            });
            if (emailRes.ok === true) {
              emailOk = true;
              emailAttempted = true;
              emails = emailRes.items;
            } else if (emailRes.status === "not_configured") {
              emailNotConfigured = true;
            } else {
              emailAttempted = true;
              emailFailureDetail = `邮箱没查成：${emailRes.detail ?? emailRes.status}`;
            }
            const allSettled = (emailOk || emailNotConfigured) && (wecomOk || wecomNotConfigured);

            // 来源连续失败阈值：未达阈值不推；连续达到阈值才提醒一次（成功后归零）。
            const roundStatus: Partial<Record<PatrolSource, boolean>> = {};
            if (emailAttempted) roundStatus.email = emailOk;
            if (wecomAttempted) roundStatus.wecom = wecomOk;
            const healthUpdate = updateSourceHealth(parseSourceHealth(prevHealthRaw), roundStatus);
            const health = healthUpdate.health;
            const failureNotices = healthUpdate.reminders.map((source) => {
              const count = health.failures[source] ?? 3;
              const label = source === "email" ? "邮箱" : "企业微信";
              const detail = source === "email" ? emailFailureDetail : wecomFailureDetail;
              return `${label}已连续 ${count} 次没查成${detail === "" ? "" : `（${detail}）`}`;
            });

            let digest: string | undefined;
            let snapshotPath: string | null = null;
            let builtNew = false;
            if (emailOk || wecomOk) {
              const built = buildWorkDigest({
                sinceMs,
                nowMs: nowD.getTime(),
                emails,
                wecom: wecomItems,
                notes,
                rules,
              });
              if (built.hasNew) {
                builtNew = true;
                try {
                  const snapDir = join(stateDir, "proactive");
                  mkdirSync(snapDir, { recursive: true });
                  snapshotPath = join(snapDir, `collect-${trigger.id}-${nowD.getTime()}.json`);
                  writeFileSync(snapshotPath, built.snapshot, "utf8");
                } catch (err) {
                  log("warn", `写采集快照失败（摘要仍会传给任务）：${err instanceof Error ? err.message : String(err)}`);
                }
                digest = built.digest;
                collectorMeta = { emails: built.counts.emails, wecom: built.counts.wecom, snapshotPath };
                log(
                  "info",
                  `主动监控触发器 ${trigger.name} 预采集新增：邮箱 ${built.counts.emails}、企微 ${built.counts.wecom}（过滤 ${built.filtered.emails + built.filtered.wecom} 条），摘要 ${built.digest.length} 字${allSettled ? "" : "（有来源没查成，游标不推进）"}`,
                );
              } else {
                log(
                  "info",
                  `主动监控触发器 ${trigger.name} 预采集没有新增（邮箱 ${built.counts.emails}、企微 ${built.counts.wecom}，过滤 ${built.filtered.emails + built.filtered.wecom} 条）`,
                );
              }
            } else {
              log("warn", `主动监控触发器 ${trigger.name} 预采集两个来源都不可用`);
            }
            if (failureNotices.length > 0) {
              log("warn", `主动监控触发器 ${trigger.name} 来源连续失败提醒：${failureNotices.join("；")}`);
            }

            // 游标只在「所有来源都查成或明确没配」且确实有来源查过时推进；只推进到本轮开始。
            const nextSinceIso =
              allSettled && (emailOk || wecomOk || builtNew) ? nowD.toISOString() : prevSinceIso;
            const saveHealthState = (sinceIso: string | null): void => {
              try {
                mkdirSync(stateDir, { recursive: true });
                writeFileSync(
                  cursorPath,
                  JSON.stringify({
                    ...(sinceIso === null ? {} : { sinceIso }),
                    sourceHealth: health,
                  }),
                  "utf8",
                );
              } catch (err) {
                log("warn", `写采集游标/来源健康状态失败（下轮可能重复摘要）：${err instanceof Error ? err.message : String(err)}`);
              }
            };

            // 无新增且没有达到阈值的来源失败提醒 → 不建任务、不推送；规则/非工作过滤后没新增也走这里。
            if (!builtNew && failureNotices.length === 0) {
              saveHealthState(nextSinceIso);
              return;
            }
            collectorIntent = buildWorkMonitorIntent({
              taskTemplate: trigger.taskTemplate,
              rulesSummary,
              ...(digest === undefined ? {} : { digest, snapshotPath }),
              ...(failureNotices.length === 0 ? {} : { failureNotices }),
            });
            pendingCursor = { path: cursorPath, dir: stateDir, sinceIso: nextSinceIso, sourceHealth: health };
          }
          // 主动任务必须自带工作区：default_workspace 的兜底只对 explore 子任务生效
          // （local-worker.ts 的 agentType === "explore"），普通任务不带就报
          // workspace_missing。触发器自己写了 workspace 就用它的（要读别的目录时），
          // 否则用 dispatch.default_workspace。2026-12-08 真机第一个主动任务就是这样
          // 先报 workspace_missing、补了默认工作区后又全被 outside_root 拒掉。
          const triggerWorkspace = trigger.condition.workspace;
          const workspace =
            typeof triggerWorkspace === "string" && triggerWorkspace.trim() !== ""
              ? triggerWorkspace
              : config.dispatch.default_workspace;
          // 用户 2026-12-16 口径：主动任务不设 token 预算上限（「设置预算任务完不成了，影响体验」）。
          // 触发器和旧配置里的 budgetTokens 不再转成任务预算，避免任务跑到一半被预算停掉。
          const row = createTask(db, {
            intent: collectorIntent ?? trigger.taskTemplate,
            budget_tokens: null,
            declared: {
              proactive: true,
              trigger_id: trigger.id,
              trigger_type: trigger.type,
              ...(typeof workspace === "string" && workspace.trim() !== "" ? { workspace } : {}),
              // 2026-12-16 优化：触发器可声明这个任务只允许用哪几只工具、要不要附加模型调用
              // （只读巡检写 allowedTools:["wecom","email","files"]、auxCalls:false）。
              ...(Array.isArray(trigger.condition.allowedTools) && trigger.condition.allowedTools.length > 0
                ? {
                    allowed_tools: trigger.condition.allowedTools
                      .filter((x): x is string => typeof x === "string" && x.trim() !== "")
                      .map((x) => x.trim()),
                  }
                : {}),
              ...(trigger.condition.auxCalls === false ? { aux_calls: false } : {}),
            },
            source: "proactive",
            source_ref: { via: "proactive", trigger: trigger.name },
          });
          dispatch.wake();
          if (pendingCursor !== null) {
            try {
              mkdirSync(pendingCursor.dir, { recursive: true });
              writeFileSync(
                pendingCursor.path,
                JSON.stringify({
                  ...(pendingCursor.sinceIso === null ? {} : { sinceIso: pendingCursor.sinceIso }),
                  sourceHealth: pendingCursor.sourceHealth,
                }),
                "utf8",
              );
            } catch (err) {
              log("warn", `写采集游标失败（下轮可能重复摘要）：${err instanceof Error ? err.message : String(err)}`);
            }
          }
          if (collectorMeta !== null) {
            try {
              appendEvent(db, {
                type: "proactive_collected",
                task_id: row.id,
                payload: {
                  trigger: trigger.name,
                  emails: collectorMeta.emails,
                  wecom: collectorMeta.wecom,
                  snapshot_path: collectorMeta.snapshotPath,
                },
              });
            } catch { /* 事件写不进不影响任务 */ }
          }
          log("info", `主动监控触发器 ${trigger.name} 建了任务 ${row.id}`);
        } catch (err) {
          // 建任务失败必须抛：监控要在事件落盘且任务建出后才推进 UID/网页基线。
          throw err;
        }
      },
      join(paths.dotDir, "triggers.json"),
      {
        // D10：猜你想要——每轮触发器检查之后再跑一次建议（共享 ticking 互斥、外层 5 秒硬超时）。
        // 只做本地规则：读账本最近完成的任务 + memory 的档案/偏好，不调模型、不发外部请求。
        // 默认关（proactive.suggest_enabled=false）：关着 runSuggestTick 直接返回。
        onSuggestTick: async () => {
          await runSuggestTick({
            db,
            store: getMemoryStore(),
            enabled: config.proactive.suggest_enabled,
            cooldownSec: config.proactive.suggest_cooldown_sec,
            defaultWorkspace: config.dispatch.default_workspace,
            log,
          });
        },
        // 工单 08：心跳自检——触发器超期、网关停摆超过阈值时，走桥 /notify 的 text 直发
        // 主动通知用户一次（去重/节流在 src/proactive/heartbeat.ts，正常时不打扰）。
        onHeartbeatCheck: async () => {
          const triggersPath = join(paths.dotDir, "triggers.json");
          const notifyProactive = opts.proactiveNotifier ?? (async (text: string): Promise<void> => {
            const token = readBridgeToken(paths.tokenPath);
            if (token.token === null) throw new Error(`桥 token 读不到（${token.error ?? "未知"}）`);
            const client = new BridgeNotifyClient({ token: token.token });
            const sent = await client.notifyText(text);
            if (!sent.ok) throw new Error(sent.detail);
          });
          const checked = await runProactiveHeartbeatCheck({
            triggersPath,
            gatewayHeartbeatPath: heartbeatPathIn(paths.dotDir),
            statePath: join(paths.dotDir, "state", "proactive-heartbeat.json"),
            notify: notifyProactive,
            log: (line) => log("info", line),
          });
          if (checked.shouldNotify && checked.sent) {
            log("info", "主动自检：已发出一次提醒");
          } else if (checked.shouldNotify && !checked.sent) {
            log("warn", `主动自检：提醒没发出去（${checked.error ?? "未知"}）`);
          }
        },
        log: (line) => log("info", line),
        webIgnoreSelectors: config.proactive.agenda.diffIgnoreSelectors,
        onSourceEvent: config.proactive.agenda.enabled ? async (event) => {
          // 触发器没开 agenda 就只走旧模板路径，不保存来源事件。
          const trigger = monitor.list().find((t) => t.id === event.triggerId);
          if (trigger?.agenda?.enabled !== true) return;
          // 来源保存 + agenda 任务创建 + dispatched 是同一个事务；失败必须抛，
          // ProactiveMonitor 才不会推进 UID / 网页游标。
          const saved: IngestResult = ingestAgendaSource(db, event);
          log("info", `来源事件 ${saved.sourceId} ${saved.isNew ? "已记录并派发" : "重复跳过"}，任务 ${saved.taskId}`);
        } : undefined,
        fetchEmailBody: async (uid) => {
          // 监控取正文不能标已读：用户还没处理，未读状态必须先留着。
          const out = await runEmail("read", { uid, peek: true });
          if (out.ok !== true || typeof out["body"] !== "string") throw new Error("邮箱原文读取失败");
          return out["body"] as string;
        },
        listUnreadEmails: async (folder) => {
          const out = await runEmail("list", { limit: 20, unreadOnly: true, ...(folder ? { folder } : {}) });
          if (out.ok !== true) {
            const detail = `邮箱探针失败：${String(out.error ?? "unknown")}`;
            log("warn", detail);
            throw new Error(detail);
          }
          if (!Array.isArray(out["messages"])) throw new Error("邮箱探针返回格式错误");
          return (out["messages"] as Array<Record<string, unknown>>).map((m) => ({
            uid: String(m["uid"] ?? ""),
            subject: String(m["subject"] ?? ""),
            from: Array.isArray(m["from"]) ? (m["from"] as unknown[]).join("、") : String(m["from"] ?? ""),
            date: String(m["date"] ?? ""),
          }));
        },
      },
    );
    monitor.start(config.proactive.poll_interval_ms);
    proactiveMonitor = monitor;
    proactiveLedgers.add(paths.ledgerPath);
    log("info", `主动监控已启动（轮询 ${config.proactive.poll_interval_ms} 毫秒，触发器文件 ${join(paths.dotDir, "triggers.json")}）`);
  } else if (!config.proactive.enabled) {
    log("info", "主动监控未启用（config.proactive.enabled=false）：不轮询、不建自动任务");
  } else {
    log("info", "主动监控已在本进程的另一个实例里为同一账本启动，这份跳过（避免重复轮询建重复任务）");
  }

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
  const sweepNow = async (reason: string): Promise<void> => {
    if (sweeping) return; // 上一轮还没走完就别叠上去
    sweeping = true;
    try {
      const live = listTasks(db, { state: ["running", "queued"] }).map((t) => t.id);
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
  const worthSweeping = (): boolean => {
    const free = freeBytesAt(snapshotsRoot);
    if (free !== null && free < TIGHT_FREE_BYTES) return true;
    const configured = gbToBytes(config.keepalive.snapshots_max_gb);
    return lastTotalBytes !== null && lastTotalBytes >= configured * 0.8;
  };
  // 定时器也只在主份上起：两份各扫一遍 18 万个文件的快照目录，白白抢 IO。
  const sweepTimer = isPrimary
    ? setInterval(() => {
        if (worthSweeping()) void sweepNow("定时巡检");
      }, 30 * 60 * 1000)
    : undefined;
  (sweepTimer as { unref?: () => void } | undefined)?.unref?.();
  // 启动后盘紧才立刻走一遍；盘宽裕就等定时那一轮，别在启动窗口里拖慢网关。
  const sweepBoot = isPrimary
    ? setTimeout(() => {
        if (worthSweeping()) void sweepNow("启动巡检");
      }, 15_000)
    : undefined;
  (sweepBoot as { unref?: () => void } | undefined)?.unref?.();
  // 盘紧时不必等那半小时。量余量是 1 个系统调用，很便宜。
  const tightTimer = isPrimary
    ? setInterval(() => {
        const free = freeBytesAt(snapshotsRoot);
        if (free !== null && free < TIGHT_FREE_BYTES) void sweepNow("盘紧");
      }, 5 * 60 * 1000)
    : undefined;
  (tightTimer as { unref?: () => void } | undefined)?.unref?.();
  const retentionTimer = isPrimary
    ? setInterval(() => runRetention("定时"), opts.retentionIntervalMs ?? 24 * 60 * 60 * 1000)
    : undefined;
  (retentionTimer as { unref?: () => void } | undefined)?.unref?.();
  const stopChannel = registerHookCompat(
    api,
    "gateway_stop",
    async () => {
      dispatch.stop();
      clearGatewayDispatcher();
      if (zcodeForeman !== undefined) await zcodeForeman.close();
      if (zcodeWorker !== undefined) await zcodeWorker.close();
    },
    "dot-core.dispatch.stop",
  );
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
      if (zcodeWorker !== undefined) void zcodeWorker.close().catch(() => undefined);
      proactiveMonitor?.stop();
      proactiveLedgers.delete(paths.ledgerPath);
      heartbeat.stop();
      if (retentionTimer !== undefined) clearInterval(retentionTimer);
      if (sweepTimer !== undefined) clearInterval(sweepTimer);
      if (sweepBoot !== undefined) clearTimeout(sweepBoot);
      if (tightTimer !== undefined) clearInterval(tightTimer);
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
