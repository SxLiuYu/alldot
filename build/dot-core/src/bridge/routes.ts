/**
 * src/bridge/routes.ts —— 18789 网关上的接收侧 `/dot/bridge/v1/*`（B.6）。
 *
 * 桥（8799）转发到这里；这一侧才是大脑：**写账本只走 ledger 的公开函数**。
 * 网关本身已有 gateway token，这里按 A.3「dot-core 的桥路由再要一层桥 token」
 * 校验 x-dot-bridge-token（同一份 ~/.allbot/dot/bridge-token）。
 *
 * 挂载方式（allbot 插件 API，源码 allbot-src/src/plugins/types.ts:1964-1978）：
 *   api.registerHttpRoute({ path: "/dot/bridge/v1", match: "prefix", auth: "gateway", handler })
 * handler 返回 true 表示「这条路径归我」，false 让网关继续找别的路由。
 *
 * 路由：
 *   POST /dot/bridge/v1/tasks
 *   GET|POST /dot/bridge/v1/status[?task_id=]
 *   POST /dot/bridge/v1/approvals/<id>/decide
 *   POST /dot/bridge/v1/tasks/<id>/cancel
 *   POST /dot/bridge/v1/tasks/<id>/replan（人改主意：写一次 user_changed_mind 重排）
 *   POST /dot/bridge/v1/notify（v1 已退役，回 410；v2 走注入的出口）
 *   POST /dot/bridge/v1/reply（只回答：brain_reply 的大脑一侧，不建任务）
 *   POST /dot/bridge/v1/messages（统一消息入口：幂等 → 设置/状态命令 → 直答 → 建任务）
 *   GET  /dot/bridge/v1/self-improve（只读自我优化状态）
 *   GET  /dot/bridge/v1/cost/summary?days=N（只读成本账本汇总，N 默认 7、最大 90）
 *   GET  /dot/bridge/v1/health
 *   GET|POST /dot/bridge/v1/settings（自动同意档位；5/6 档永远要人点）
 *   GET|POST /dot/bridge/v1/profile（个性化：名字/头像/风格/语气/自定义指令；白名单键）
 *   GET|POST /dot/bridge/v1/data-classes（四类敏感数据开关；写回后同进程立即生效）
 *   GET  /dot/bridge/v1/memory（记忆列表，可看）
 *   POST|DELETE /dot/bridge/v1/memory/<id>（删一条记忆）
 *   GET  /dot/bridge/v1/patches（待部署的自我优化补丁）
 *   POST /dot/bridge/v1/deploy（备份→打补丁→全量测试→回滚或写 reload-request）
 *   POST /dot/bridge/v1/feedback（用户好评/差评，写 user_feedback 事件）
 *   POST /dot/bridge/v1/tasks/<id>/resume（暂停任务重新排队）
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  copyFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import {
  HttpError,
  parseRequestUrl,
  readJsonBody,
  sendJson,
} from "./http.ts";
import { diskAdmission, readKeepState } from "./keep.ts";
import { redactDiagnostics } from "./diagnostics.ts";
import { lastConclusion } from "./push.ts";
import { submitToOutbox } from "./outbox-host.ts";
import { OUTBOX_EVENT_KINDS, type OutboxEvent } from "../outbox/types.ts";
import { createUnifiedMessageEntry, type InternalInvoke } from "./messages.ts";
import { planIosAction } from "./ios-action.ts";
import { ackPhoneResults, listPhoneResults } from "./phone-results.ts";
import { resolveDotPaths } from "./paths.ts";
import { clampAutoApproveTier } from "../runtime/live-config.ts";
import { addAdminTrigger } from "../trigger-admin.ts";
import { setDataClasses, type DataClassMode } from "../gate/types.ts";
import {
  DEFAULT_MODEL,
  readAvailableModels,
  readTierMap,
  rollbackTierMap,
  TIER_NAMES,
  validateTierInput,
  writeTierMap,
} from "../dispatch/profile-models.ts";
import {
  extractConfigModelRefs,
  staleModelReferences,
  syncModelReferences,
  type ModelRefs,
  type ProbeModels,
} from "../dispatch/model-sync.ts";
import { MemoryStore } from "../memory/index.ts";
import { applyMemoryQueryFilter, type FilterableMemory } from "../memory/recall-filter.ts";
import { handleMemoryExtraHttp } from "../memory/privacy.ts";
import { handleGoalsHttp } from "../agenda/goals.ts";
import { getSharedConversationStore } from "../conversation/index.ts";
import { writeJsonAtomic } from "../fs/atomic-write.ts";
import { DEFAULT_SENTINEL_POLICY } from "../sentinel/index.ts";
import {
  DEFAULT_PROFILE,
  getPersonalizeStore,
  PersonalizeStore,
  type AgentProfile,
} from "../personalize/index.ts";
import { TokenCache, tokenFromRequest, tokensEqual, type TokenState } from "./token.ts";
import {
  appendEvent,
  cancelTask,
  requeueTask,
  createApproval,
  createTask,
  decideApproval,
  getApproval,
  getTask,
  latestRecoveryReport,
  listApprovals,
  listOpenApprovals,
  listTasks,
  readTaskView,
  renderProgressCard,
  revokeApproval,
  setTaskState,
  type LedgerDb,
  type TaskRow,
  LedgerError,
  OPEN_TASK_STATES,
  type ApprovalRow,
  type DecidedBy,
} from "../ledger/index.ts";
import { resumeAfterDecision } from "../dispatch/resume.ts";
import {
  loadProposalById,
  proposalRowForTask,
  recoverCreateSideEffect,
} from "../agenda/coordinator.ts";
import { pickedCalendarOf } from "../agenda/picker.ts";
import { AgendaStore } from "../agenda/store.ts";
import type { FeishuHandLike } from "../agenda/feishu-calendar.ts";
import { replan } from "../plan/index.ts";
import {
  replyErrorMessage,
  REPLY_DEFAULT_MAX_CHARS,
  REPLY_MAX_CONTEXT_CHARS,
  REPLY_MAX_INTENT_CHARS,
  REPLY_MAX_MAX_CHARS,
  REPLY_MIN_MAX_CHARS,
  type ReplyFn,
} from "../reply/index.ts";
import type { SayRewrite } from "../say/index.ts";
import { deployPendingPatch } from "../selfimprove/deploy.ts";
import { listPendingPatches } from "../selfimprove/apply.ts";
import { readSelfImproveStatus } from "../selfimprove/status.ts";
import type { SelfImproveConfigSlice } from "../selfimprove/types.ts";

export const BRIDGE_ROUTE_BASE = "/dot/bridge/v1";
export const BRIDGE_V2_BASE = "/dot/bridge/v2";

/**
 * v2 端点唯一清单。handler 的路径匹配、注册、测试都从这里取，
 * 别在别处再写 `/dot/bridge/v2/...` 字面量。`:id` 是路径参数占位。
 */
export const BRIDGE_V2_ENDPOINTS = {
  health: `${BRIDGE_V2_BASE}/health`,
  status: `${BRIDGE_V2_BASE}/status`,
  tasks: `${BRIDGE_V2_BASE}/tasks`,
  task: `${BRIDGE_V2_BASE}/tasks/:id`,
  taskCancel: `${BRIDGE_V2_BASE}/tasks/:id/cancel`,
  taskResume: `${BRIDGE_V2_BASE}/tasks/:id/resume`,
  taskReplan: `${BRIDGE_V2_BASE}/tasks/:id/replan`,
  approvalDecide: `${BRIDGE_V2_BASE}/approvals/:id/decide`,
  reply: `${BRIDGE_V2_BASE}/reply`,
  messages: `${BRIDGE_V2_BASE}/messages`,
  iosAction: `${BRIDGE_V2_BASE}/ios/action`,
  phoneResults: `${BRIDGE_V2_BASE}/phone/results`,
  phoneResultsAck: `${BRIDGE_V2_BASE}/phone/results/ack`,
  notify: `${BRIDGE_V2_BASE}/notify`,
  outboxEvents: `${BRIDGE_V2_BASE}/outbox/events`,
  settings: `${BRIDGE_V2_BASE}/settings`,
  profile: `${BRIDGE_V2_BASE}/profile`,
  dataClasses: `${BRIDGE_V2_BASE}/data-classes`,
  permissions: `${BRIDGE_V2_BASE}/permissions`,
  permissionsSentinel: `${BRIDGE_V2_BASE}/permissions/sentinel`,
  triggers: `${BRIDGE_V2_BASE}/triggers`,
  triggerState: `${BRIDGE_V2_BASE}/triggers/:id/state`,
  triggerItem: `${BRIDGE_V2_BASE}/triggers/:id`,
  models: `${BRIDGE_V2_BASE}/models`,
  modelsRollback: `${BRIDGE_V2_BASE}/models/rollback`,
  memory: `${BRIDGE_V2_BASE}/memory`,
  memoryExport: `${BRIDGE_V2_BASE}/memory/export`,
  memoryPrivacy: `${BRIDGE_V2_BASE}/memory/privacy`,
  memoryPreferenceProfile: `${BRIDGE_V2_BASE}/memory/preference-profile`,
  memoryPreferenceProfileDelete: `${BRIDGE_V2_BASE}/memory/preference-profile/delete`,
  memoryItem: `${BRIDGE_V2_BASE}/memory/:id`,
  goals: `${BRIDGE_V2_BASE}/goals`,
  goalsUpdate: `${BRIDGE_V2_BASE}/goals/update`,
  goalsReport: `${BRIDGE_V2_BASE}/goals/report`,
  systemEvents: `${BRIDGE_V2_BASE}/system/events`,
  costSummary: `${BRIDGE_V2_BASE}/cost/summary`,
  selfImprove: `${BRIDGE_V2_BASE}/self-improve`,
  patches: `${BRIDGE_V2_BASE}/patches`,
  deploy: `${BRIDGE_V2_BASE}/deploy`,
  feedback: `${BRIDGE_V2_BASE}/feedback`,
} as const;

type V2RouteKey = keyof typeof BRIDGE_V2_ENDPOINTS;

interface V2PathMatch {
  key: V2RouteKey;
  /** 换成既有 handler 认的 v1 风格 rest 路径，handler 本体只写一份。 */
  rest: string;
  params: Record<string, string>;
  decodeError: boolean;
}

/** 用端点表匹配 v2 全路径，命中后把 `:id` 换成真实参数，复用现有 handler 的 rest 分派。 */
function matchV2Path(path: string): V2PathMatch | null {
  for (const [key, template] of Object.entries(BRIDGE_V2_ENDPOINTS) as Array<[V2RouteKey, string]>) {
    const templateSegments = template.split("/");
    const pathSegments = path.split("/");
    if (templateSegments.length !== pathSegments.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    let decodeError = false;
    for (let i = 0; i < templateSegments.length; i += 1) {
      const expected = templateSegments[i]!;
      const actual = pathSegments[i]!;
      if (expected.startsWith(":")) {
        try {
          params[expected.slice(1)] = decodeURIComponent(actual);
        } catch {
          decodeError = true;
        }
      } else if (expected !== actual) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    const rest = template
      .slice(BRIDGE_V2_BASE.length)
      .replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_all, name: string) => params[name] ?? "");
    return { key, rest, params, decodeError };
  }
  return null;
}

/* OUTBOX_EVENT_KINDS 单源在 ../outbox/types.ts，这里不再维护第二份。 */

/** 成本汇总的硬边界：明细最多 200 行，窗口最多 90 天，intent 摘要最多 80 字，结论最多 260 字。
 *  结论给全部返回行算：events 已有 (task_id, type) 索引，200 行回查实测 48ms（10 万事件），
 *  不再按前 20 行截断——页面按更新时间取最近 6 条，按 token 排序的「前 20」和它对不上，
 *  会导致卡片拿不到真实结论（2026-12-09 第 3 轮复核 blocking）。 */
const COST_SUMMARY_MAX_TASKS = 200;
const COST_SUMMARY_MAX_DAYS = 90;
const COST_SUMMARY_INTENT_CHARS = 80;
const COST_SUMMARY_CONCLUSION_CHARS = 260;

/** 模块级分派 v2 专项路由，避免主处理函数分支继续膨胀。返回 true 表示已处理。 */
interface V2EarlyHandlers {
  outboxEvent: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  iosAction: (req: IncomingMessage, res: ServerResponse, db: LedgerDb) => Promise<void>;
  phoneResults: (res: ServerResponse, routeUrl: URL, db: LedgerDb) => Promise<void>;
  phoneResultsAck: (req: IncomingMessage, res: ServerResponse, db: LedgerDb) => Promise<void>;
}

async function dispatchV2Early(
  v2Key: V2RouteKey | null,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  routeUrl: URL,
  db: LedgerDb,
  handlers: V2EarlyHandlers,
): Promise<boolean> {
  if (v2Key === null) return false;
  const spec: Record<string, { allow: string; run: () => Promise<void> }> = {
    outboxEvents: { allow: "POST", run: () => handlers.outboxEvent(req, res) },
    iosAction: { allow: "POST", run: () => handlers.iosAction(req, res, db) },
    phoneResults: { allow: "GET", run: () => handlers.phoneResults(res, routeUrl, db) },
    phoneResultsAck: { allow: "POST", run: () => handlers.phoneResultsAck(req, res, db) },
  };
  const entry = spec[v2Key];
  if (entry === undefined) return false;
  if (method !== entry.allow) {
    res.writeHead(405, { Allow: entry.allow, "Content-Length": "0" });
    res.end();
    return true;
  }
  await entry.run();
  return true;
}

export interface BridgeRouteDeps {
  /** dot-core 的账本连接；传函数时每次请求现取。 */
  db: LedgerDb | (() => LedgerDb);
  /** 覆盖 token 文件路径（默认 ~/.allbot/dot/bridge-token）。 */
  tokenPath?: string;
  /** 测试/内嵌可直接给 token。 */
  token?: string | null;
  /** false 时跳过桥 token 校验（只给单测用，默认 true）。 */
  requireToken?: boolean;
  /** keep.json 路径；新任务前看盘是否够。 */
  keepPath?: string;
  minFreeMb?: number;
  /** false 时不做盘紧拦截（默认 true）。 */
  admissionCheck?: boolean;
  /** 桥的地址（通知转发的下一跳）：默认 http://127.0.0.1:8799。 */
  bridgeUrl?: string;
  /** 测试可注入：把请示卡交给桥的结果。 */
  notify?: (payload: { approval_id: string }) => Promise<{ status: number; body: unknown }>;
  /**
   * 说人话改写（第 3 步 C）。**不传 = 不改一个字**；只有 config.say.enabled=true 时
   * index.ts 才注入。注入后作用于 /status 的 card 字段。
   */
  say?: SayRewrite;
  /** 阶段 C 桥人工继续：agenda 任务恢复查重用同一只假/真飞书手；不传则一律转人工。 */
  feishu?: FeishuHandLike;
  /**
   * 仓库根与自我优化配置：部署补丁要用（src/selfimprove/deploy.ts）。
   * repoRoot 默认按本文件位置推（build/dot-core/src/bridge → 仓库根），
   * 测试可以直接给临时根。config 不给 = 部署一律按「开关关着」拒。
   */
  repoRoot?: string;
  selfImproveConfig?: SelfImproveConfigSlice;
  /** 重启请求文件路径；默认 <dot>/state/reload-request.json。 */
  reloadRequestPath?: string;
  /** 仅测试用：替换真正的部署实现，用来验证崩溃路径的 HTTP 边界。 */
  deployFn?: typeof deployPendingPatch;
  /** dot 自己的 config.json 路径；/settings 与 /data-classes 读写它。默认 <dot>/config.json。 */
  configPath?: string;
  /** 触发器文件 triggers.json；/triggers 读写它。默认 <dot>/triggers.json。 */
  triggersPath?: string;
  /** Sentinel 权限文件 sentinel.json；/permissions 读写它。默认 <dot>/sentinel.json。 */
  sentinelPath?: string;
  /** allbot.json 路径：/models 只读它拿可选模型清单。默认 ~/.allbot/allbot.json（绝不回写）。 */
  allbotConfigPath?: string;
  /** 三档映射文件路径：/models 读写它。默认 <dot>/models.json。 */
  modelTiersPath?: string;
  /** 记忆文件路径；/memory 读写它。默认 ~/.allbot/dot/memory.jsonl（测试要换临时文件）。 */
  memoryPath?: string;
  /** dot 数据目录（goals / system/events / 记忆归档读写它的 state/ 子目录）；默认由 memoryPath 或 resolveDotPaths 推。 */
  dotDir?: string;
  /** TING-6 系统事件查询 handler（由入口 index.ts 注入，避免 bridge→proactive 依赖环边）；不传时 /system/events 回 503。 */
  systemEventsHttp?: (input: {
    method: string;
    query: URLSearchParams;
    dotDir: string;
  }) => Promise<{ status: number; body: unknown }>;
  /**
   * 个性化 profile.json 路径；/profile 读写它。默认 <dot>/profile.json。
   * **不传时用 reply/say 同一个单例**（改完下一次直答就生效）；测试传临时路径时各用自己的 store。
   */
  profilePath?: string;
  /**
   * 审批有结论之后的通知（自我优化用）：点「同意」一条提案，要接着去生成补丁；
   * 点「同意」一张补丁卡，要接着去打上机。回调是异步的，不阻塞审批响应，抛错也只记日志。
   */
  onApprovalDecided?: (input: {
    approvalId: string;
    decision: "approved" | "rejected";
    approval: ApprovalRow;
  }) => { ok: boolean; reason: string } | null | Promise<{ ok: boolean; reason: string } | null>;
  /**
   * 只回答通道（brain_reply）的大脑一侧。不传 = `POST /reply` 回 503 reply_not_wired。
   * index.ts 注入 createReplyService(...)；桥本身永远不建任务、不记账。
   */
  reply?: ReplyFn;
  /** 2026-12-17 提速：任务创建/重排后立刻叫醒派发器（不等 5s 轮询）。 */
  onWorkQueued?: () => void;
  /** 统一消息入口的幂等状态文件；默认 <dot>/state/messages-state.json。 */
  messagesStatePath?: string;
  /** 共享近期对话文件；默认 <dot>/state/conversation.json（测试传临时路径）。 */
  conversationPath?: string;
  /** Stardive × charlie 手机动作规划（/ios/action）：视觉模型调用注入（测试用；不传走全局 fetch）。 */
  iosActionFetch?: typeof fetch;
  /** 优先视觉模型 id（不传读环境变量 DOT_IOS_ACTION_MODEL，再默认 qwen3.5-plus）。 */
  iosActionModel?: string;
  /** 视觉模型调用超时（毫秒，默认 30000）。 */
  iosActionTimeoutMs?: number;
  now?: () => Date;
}

export type BridgeRouteHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;

interface RouteApi {
  registerHttpRoute(params: {
    path: string;
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<boolean> | boolean | void;
    auth: "gateway" | "plugin";
    match?: "exact" | "prefix";
    replaceExisting?: boolean;
  }): void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 路径参数解码；非法编码返回 null（调用方回 400 bad_key）。 */
function decodePathKey(raw: string | undefined): string | null {
  try {
    return decodeURIComponent(raw ?? "");
  } catch {
    return null;
  }
}

async function taskSummary(
  db: LedgerDb,
  row: TaskRow,
  say?: SayRewrite,
): Promise<{ id: string; intent: string; state: string; stateLabel: string; updatedAt: string; card: string }> {
  let stateLabel: string = row.state;
  let card: string;
  try {
    const view = readTaskView(db, row.id);
    stateLabel = view.stateLabel;
    const rendered = renderProgressCard(view);
    // say 不传就逐字用模板卡；传了但改写失败也逐字用模板卡（改写层自己会退回原文）。
    card = say === undefined ? rendered : await say(rendered).catch(() => rendered);
  } catch (err) {
    card = `【任务 ${row.id}】${row.intent}\n状态：${row.state}（进度卡读不出来：${errorText(err)}）`;
  }
  return { id: row.id, intent: row.intent, state: row.state, stateLabel, updatedAt: row.updated_at, card };
}

function approvalSummary(row: ApprovalRow): Record<string, unknown> {
  return {
    id: row.id,
    task_id: row.task_id,
    step_id: row.step_id,
    kind: row.kind,
    tier: row.tier,
    title: row.title,
    status: row.status,
    pending_until: row.pending_until,
    created_at: row.created_at,
  };
}

/** A.6 的答复词 → 状态机里的 approved/rejected。认不出来返回 null（叫人重问）。 */
export function mapAnswerToDecision(raw: string): "approved" | "rejected" | null {
  const text = raw.trim().toLowerCase();
  if (text === "") return null;
  const approve = [
    "同意",
    "批准",
    "同意执行",
    "可以",
    "好",
    "好的",
    "行",
    "是",
    "1",
    "yes",
    "y",
    "ok",
    "okay",
    "approve",
    "approved",
  ];
  const reject = ["拒绝", "不同意", "不批准", "驳回", "不行", "否", "不要", "2", "no", "n", "reject", "rejected"];
  if (approve.includes(text)) return "approved";
  if (reject.includes(text)) return "rejected";
  return null;
}

function bodyRecord(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t === "" ? undefined : t;
}

/**
 * 统一消息入口在进程内调用同 handler 里已有的路由 handler：
 * 造一只最小 req/res 捕获 sendJson 的 status 与 JSON。不发网络、不重复校验桥 token。
 */
async function invokeInnerHandler(
  run: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  opts: { method?: string; body?: unknown; url?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const payload = opts.body === undefined ? "{}" : JSON.stringify(opts.body);
  const req = Readable.from([Buffer.from(payload, "utf8")]) as unknown as IncomingMessage;
  (req as { method?: string }).method = opts.method ?? "POST";
  (req as { url?: string }).url = opts.url ?? "/";
  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    headersSent: false,
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(chunk?: unknown) {
      if (typeof chunk === "string") chunks.push(Buffer.from(chunk, "utf8"));
      else if (Buffer.isBuffer(chunk)) chunks.push(chunk);
      return this;
    },
  } as unknown as ServerResponse;
  await run(req, res);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  let body: Record<string, unknown> = {};
  if (text !== "") {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // 非 JSON 响应按空对象
    }
  }
  return { status, body };
}

function resolveTokenState(deps: BridgeRouteDeps): TokenState {
  if (deps.token !== undefined) {
    return { token: deps.token, path: deps.tokenPath ?? "(inline)", error: null };
  }
  return new TokenCache(deps.tokenPath ?? resolveDotPaths().tokenPath).get();
}

function checkAuth(req: IncomingMessage, url: URL, deps: BridgeRouteDeps): { ok: true } | { ok: false; reason: "missing" | "bad"; path: string } {
  if (deps.requireToken === false) return { ok: true };
  const tokenState = resolveTokenState(deps);
  if (tokenState.token === null) return { ok: false, reason: "missing", path: tokenState.path };
  const presented = tokenFromRequest(req, url);
  if (!tokensEqual(presented, tokenState.token)) {
    return { ok: false, reason: "bad", path: tokenState.path };
  }
  return { ok: true };
}

function admissionNow(deps: BridgeRouteDeps): { allowed: boolean; reason: string | null } {
  if (deps.admissionCheck === false) return { allowed: true, reason: null };
  const keep = readKeepState(deps.keepPath ?? resolveDotPaths().keepPath);
  return diskAdmission(keep, deps.minFreeMb);
}

const MEMORY_EXTRA_REST = new Set([
  "/memory/export",
  "/memory/privacy",
  "/memory/preference-profile",
  "/memory/preference-profile/delete",
]);

function resolveRouteDotDir(deps: BridgeRouteDeps): string {
  if (deps.dotDir !== undefined) return deps.dotDir;
  if (deps.memoryPath !== undefined) return dirname(deps.memoryPath);
  return resolveDotPaths().dotDir;
}

function isExtendedBridgeRest(rest: string): boolean {
  if (rest === "/goals" || rest.startsWith("/goals/")) return true;
  if (rest === "/system/events") return true;
  return MEMORY_EXTRA_REST.has(rest);
}

/** 模块级扩展路由（JIE-6 目标 / TING-6 系统事件 / DONG-6 记忆导出与隐私）：命中并回包返回 true。 */
async function handleExtendedBridgeRoutes(input: {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  rest: string;
  url: URL;
  dotDir: string;
  systemEventsHttp?: BridgeRouteDeps["systemEventsHttp"];
}): Promise<boolean> {
  const { req, res, method, rest, url, dotDir } = input;
  if (rest === "/goals" || rest.startsWith("/goals/")) {
    const body: unknown = method === "POST" ? await readJsonBody(req) : {};
    const r = await handleGoalsHttp({
      method,
      sub: rest === "/goals" ? "" : rest.slice("/goals".length),
      query: url.searchParams,
      body,
      dotDir,
    });
    sendJson(res, r.status, r.body);
    return true;
  }
  if (rest === "/system/events") {
    if (input.systemEventsHttp === undefined) {
      sendJson(res, 503, { ok: false, error: "system_events_not_wired", message: "系统事件查询 handler 未注入" });
      return true;
    }
    const r = await input.systemEventsHttp({ method, query: url.searchParams, dotDir });
    sendJson(res, r.status, r.body);
    return true;
  }
  if (!MEMORY_EXTRA_REST.has(rest)) return false;
  const body: unknown = method === "POST" ? await readJsonBody(req) : {};
  const r = await handleMemoryExtraHttp({
    method,
    sub: rest.slice("/memory".length),
    query: url.searchParams,
    body,
    dotDir,
  });
  sendJson(res, r.status, r.body);
  return true;
}

/**
 * 扩展路由独立 handler：挂在核心 handler 之前，非扩展路径直接返回 false 交还原 handler，
 * 这样原 createBridgeRouteHandler 主函数体复杂度零增量。鉴权与核心 handler 同一层桥 token。
 */
export function createExtendedBridgeRouteHandler(deps: BridgeRouteDeps): BridgeRouteHandler {
  const dotDir = resolveRouteDotDir(deps);
  return async (req, res) => {
    const url = parseRequestUrl(req);
    const path = url.pathname;
    let rest: string | null = null;
    if (path.startsWith(`${BRIDGE_ROUTE_BASE}/`)) rest = path.slice(BRIDGE_ROUTE_BASE.length);
    else if (path.startsWith(`${BRIDGE_V2_BASE}/`)) rest = path.slice(BRIDGE_V2_BASE.length);
    if (rest === null || !isExtendedBridgeRest(rest)) return false;
    if ((req.method ?? "GET") === "OPTIONS") return false;
    const auth = checkAuth(req, url, deps);
    if (!auth.ok) {
      // 鉴权失败交给核心 handler 出统一的 401/503 响应体
      return false;
    }
    try {
      return await handleExtendedBridgeRoutes({
        req,
        res,
        method: req.method ?? "GET",
        rest,
        url,
        dotDir,
        systemEventsHttp: deps.systemEventsHttp,
      });
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { ok: false, error: err.code, message: err.message });
      } else {
        sendJson(res, 500, { ok: false, error: "internal_error", message: errorText(err) });
      }
      return true;
    }
  };
}

function cleanMemoryParam(sp: URLSearchParams, key: string): string | undefined {
  const v = sp.get(key);
  return v !== null && v.trim() !== "" ? v.trim() : undefined;
}

/** DONG-5：GET /memory 的 person/project/topic/from/to/q(query) 过滤；无参数时原样返回不改顺序。 */
function applyMemoryQueryFromUrl<T extends FilterableMemory>(memories: T[], url?: URL): T[] {
  if (url === undefined) return memories;
  const sp = url.searchParams;
  const filter: Record<string, string> = {};
  for (const key of ["person", "project", "topic", "from", "to"] as const) {
    const v = cleanMemoryParam(sp, key);
    if (v !== undefined) filter[key] = v;
  }
  const query = cleanMemoryParam(sp, "q") ?? cleanMemoryParam(sp, "query");
  if (query !== undefined) filter.query = query;
  if (Object.keys(filter).length === 0) return memories;
  return applyMemoryQueryFilter(memories, filter);
}

export function createBridgeRouteHandler(deps: BridgeRouteDeps): BridgeRouteHandler {
  const now = deps.now ?? (() => new Date());
  // build/dot-core/src/bridge/routes.ts → 仓库根
  const repoRoot = deps.repoRoot ?? fileURLToPath(new URL("../../../../", import.meta.url)).replace(/[\/]+$/, "");
  const reloadRequestPath = deps.reloadRequestPath ?? join(resolveDotPaths().dotDir, "state", "reload-request.json");
  const settingsConfigPath = deps.configPath ?? join(resolveDotPaths().dotDir, "config.json");
  const triggersPath = deps.triggersPath ?? join(resolveDotPaths().dotDir, "triggers.json");
  const sentinelPath = deps.sentinelPath ?? join(resolveDotPaths().dotDir, "sentinel.json");
  // 可选模型清单在 allbot.json（只读）；三档映射在 dot 自己的 models.json（可写）。
  const allbotConfigPath = deps.allbotConfigPath ?? resolveDotPaths().configPath;
  const modelTiersPath = deps.modelTiersPath ?? join(resolveDotPaths().dotDir, "models.json");
  const messagesStatePath = deps.messagesStatePath ?? join(resolveDotPaths().dotDir, "state", "messages-state.json");
  // 共享近期对话（工单 03）：按用户聚合（旧飞书历史已迁入，不再读）。
  const conversationPath = deps.conversationPath ?? join(resolveDotPaths().dotDir, "state", "conversation.json");
  const conversation = getSharedConversationStore({
    path: conversationPath,
    log: (line) => console.warn(`[共享近期对话] ${line}`),
  });
  const say = deps.say;
  const dbOf = (): LedgerDb => (typeof deps.db === "function" ? deps.db() : deps.db);
  // 每个 handler 实例一只 store：测试可以传临时路径，不碰真的 memory.jsonl。
  const memoryStore = new MemoryStore(deps.memoryPath);
  // 个性化：不传 profilePath 时与 reply/say 的 provider 共用同一个单例，
  // 所以 POST /profile 改完，下一次直答/说人话立刻读到新值；测试传临时路径时各用各的。
  const personalizeStore =
    deps.profilePath === undefined ? getPersonalizeStore() : new PersonalizeStore(deps.profilePath);

  async function handleStatus(req: IncomingMessage, res: ServerResponse, url: URL, db: LedgerDb): Promise<void> {
    let body: Record<string, unknown> = {};
    if (req.method === "POST") body = bodyRecord(await readJsonBody(req));
    const taskId = optionalString(url.searchParams.get("task_id")) ?? optionalString(body.task_id);
    if (body.probe === true) {
      sendJson(res, 200, { ok: true, now: now().toISOString(), probe: true });
      return;
    }
    const rows = listTasks(db, { state: [...OPEN_TASK_STATES], limit: 20 });
    const tasks = await Promise.all(rows.map((row) => taskSummary(db, row, say)));
    const approvals = listOpenApprovals(db).map(approvalSummary);
    const recovery = latestRecoveryReport(db);
    const payload: Record<string, unknown> = {
      ok: true,
      now: now().toISOString(),
      tasks,
      cards: tasks.map((t) => t.card),
      approvals,
      recovery,
    };
    if (taskId !== undefined) {
      const task = getTask(db, taskId);
      if (task === null) {
        sendJson(res, 404, { ok: false, error: "task_not_found", message: `没有任务 ${taskId}` });
        return;
      }
      const summary = await taskSummary(db, task, say);
      payload.task = summary;
      payload.task_id = summary.id;
      payload.card = summary.card;
    }
    sendJson(res, 200, payload);
  }

  /**
   * GET /cost/summary：只读成本账本。所有 SQL 都是 SELECT，一笔账都不写。
   * - 窗口以 now() 为右端点，往前 days 天；任务按 updated_at 落在窗口内算，
   *   token 按 spend_ledger.created_at 落在窗口内算，两边各自按 UTC 日期归到某一天。
   * - 「任务」只算顶层（parent_id IS NULL，和推送「子任务不推」一个口径）；
   *   token 是真花的钱，delegate 子任务的花费照算。
   * - 明细最多 200 行，按窗口内 token 降序；total_tasks 是截断前的命中数。
   * - intent/conclusion 先过已有的脱敏函数再截（80/260 字）；步数只数 steps 行数，不读结果/正文/凭据。
   * - conclusion 是最后一条 worker_conclusion 正文（与推送同口径），给「最近做完」上结论用；
   *   只给前 20 行算（每行一次 events 查询，页面只画 6 条），20 行以外是空串。
   */
  async function handleCostSummary(res: ServerResponse, url: URL, db: LedgerDb): Promise<void> {
    const rawDays = url.searchParams.get("days");
    let days = 7;
    if (rawDays !== null && rawDays !== "") {
      if (!/^\d+$/.test(rawDays)) {
        sendJson(res, 400, { ok: false, error: "bad_days", message: "days 要是 1~90 的整数" });
        return;
      }
      const parsed = Number(rawDays);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        sendJson(res, 400, { ok: false, error: "bad_days", message: "days 要是 1~90 的整数" });
        return;
      }
      days = Math.min(parsed, COST_SUMMARY_MAX_DAYS);
    }

    const to = now();
    const from = new Date(to.getTime() - days * 86_400_000);
    const fromIso = from.toISOString();
    const toIso = to.toISOString();

    // token 是真花的钱：delegate 子任务的花费照算（task_id IS NULL 的纯问答花费不算任务账）。
    const spendByDay = new Map<string, { tokens: number; tasks: number }>();
    const spendRows = db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day,
                SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)) AS tokens,
                COUNT(DISTINCT task_id) AS tasks
         FROM spend_ledger
         WHERE task_id IS NOT NULL AND created_at >= ? AND created_at <= ?
         GROUP BY day`,
      )
      .all(fromIso, toIso) as Array<{ day: string; tokens: number | null; tasks: number | null }>;
    for (const row of spendRows) {
      spendByDay.set(row.day, { tokens: Number(row.tokens ?? 0), tasks: Number(row.tasks ?? 0) });
    }

    const tasksByDay = new Map<string, number>();
    const taskDayRows = db
      .prepare(
        `SELECT substr(updated_at, 1, 10) AS day, COUNT(*) AS n
         FROM tasks WHERE updated_at >= ? AND updated_at <= ?
           AND (parent_id IS NULL OR parent_id = '')
         GROUP BY day`,
      )
      .all(fromIso, toIso) as Array<{ day: string; n: number | null }>;
    for (const row of taskDayRows) tasksByDay.set(row.day, Number(row.n ?? 0));

    const daily = [...new Set([...spendByDay.keys(), ...tasksByDay.keys()])]
      .sort()
      .map((date) => ({
        date,
        tokens: spendByDay.get(date)?.tokens ?? 0,
        tasks: tasksByDay.get(date) ?? spendByDay.get(date)?.tasks ?? 0,
      }));

    const totalRow = db
      .prepare(
        "SELECT COUNT(*) AS n FROM tasks WHERE updated_at >= ? AND updated_at <= ? AND (parent_id IS NULL OR parent_id = '')",
      )
      .get(fromIso, toIso) as { n?: number } | undefined;
    const totalTasks = Number(totalRow?.n ?? 0);

    const taskRows = db
      .prepare(
        `SELECT t.id, t.intent, t.state, t.created_at AS started_at, t.updated_at,
                COALESCE(s.tokens, 0) AS tokens,
                (SELECT COUNT(*) FROM steps st WHERE st.task_id = t.id) AS steps
         FROM tasks t
         LEFT JOIN (
           SELECT task_id, SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)) AS tokens
           FROM spend_ledger
           WHERE task_id IS NOT NULL AND created_at >= ? AND created_at <= ?
           GROUP BY task_id
         ) s ON s.task_id = t.id
         WHERE t.updated_at >= ? AND t.updated_at <= ?
           AND (t.parent_id IS NULL OR t.parent_id = '')
         ORDER BY tokens DESC, t.updated_at DESC, t.id ASC
         LIMIT ?`,
      )
      .all(fromIso, toIso, fromIso, toIso, COST_SUMMARY_MAX_TASKS) as Array<{
        id: string;
        intent: string;
        state: string;
        started_at: string;
        updated_at: string;
        tokens: number | null;
        steps: number | null;
      }>;

    // 按触发器聚合（只读）：source='proactive' 从 source_ref 取 trigger 名；其他来源归「非主动任务」。
    // 用窗口内全部根任务另查一遍，不受 taskRows 200 行截断影响。
    const breakdownRows = db
      .prepare(
        `SELECT t.source, t.state, t.source_ref, COALESCE(s.tokens, 0) AS tokens
         FROM tasks t
         LEFT JOIN (
           SELECT task_id, SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)) AS tokens
           FROM spend_ledger
           WHERE task_id IS NOT NULL AND created_at >= ? AND created_at <= ?
           GROUP BY task_id
         ) s ON s.task_id = t.id
         WHERE t.updated_at >= ? AND t.updated_at <= ?
           AND (t.parent_id IS NULL OR t.parent_id = '')`,
      )
      .all(fromIso, toIso, fromIso, toIso) as Array<{
        source: string | null;
        state: string | null;
        source_ref: string | null;
        tokens: number | null;
      }>;
    const byTriggerMap = new Map<string, { trigger: string; tokens: number; tokensList: number[]; tasks: number; failed: number }>();
    for (const row of breakdownRows) {
      let trigger = "非主动任务";
      if (row.source === "proactive") {
        trigger = "(未知触发器)";
        try {
          const ref = row.source_ref === null ? null : (JSON.parse(row.source_ref) as { trigger?: unknown });
          if (ref !== null && typeof ref.trigger === "string" && ref.trigger.trim() !== "") trigger = ref.trigger.trim();
        } catch { /* 旧数据坏 JSON 归未知 */ }
      }
      const cur = byTriggerMap.get(trigger) ?? { trigger, tokens: 0, tokensList: [], tasks: 0, failed: 0 };
      const t = Number(row.tokens ?? 0);
      cur.tokens += t;
      cur.tokensList.push(t);
      cur.tasks += 1;
      if (row.state === "failed") cur.failed += 1;
      byTriggerMap.set(trigger, cur);
    }
    const by_trigger = [...byTriggerMap.values()]
      .map(({ tokensList, ...rest }) => {
        const sorted = [...tokensList].sort((a, b) => a - b);
        const mid = sorted.length === 0 ? 0 : sorted[Math.floor((sorted.length - 1) / 2)]!;
        const median = sorted.length === 0 ? 0 : sorted.length % 2 === 1 ? mid : Math.round((sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2);
        return { ...rest, max: sorted.length === 0 ? 0 : sorted[sorted.length - 1]!, median };
      })
      .sort((a, b) => b.tokens - a.tokens || a.trigger.localeCompare(b.trigger));

    sendJson(res, 200, {
      ok: true,
      days,
      from: fromIso,
      to: toIso,
      daily,
      total_tasks: totalTasks,
      by_trigger,
      truncated: totalTasks > taskRows.length,
      tasks: taskRows.map((row) => ({
        id: row.id,
        intent: redactDiagnostics(row.intent).slice(0, COST_SUMMARY_INTENT_CHARS),
        state: row.state,
        tokens: Number(row.tokens ?? 0),
        steps: Number(row.steps ?? 0),
        started_at: row.started_at,
        updated_at: row.updated_at,
        // 结论给每一行算：页面从这 200 行里按更新时间取最近 6 条，只给 token 前 20 行算会让卡片拿不到结论。
        conclusion: redactDiagnostics(lastConclusion(db, row.id)).slice(0, COST_SUMMARY_CONCLUSION_CHARS),
      })),
    });
  }

  async function handleCreateTask(req: IncomingMessage, res: ServerResponse, db: LedgerDb): Promise<void> {
    const body = bodyRecord(await readJsonBody(req));
    const admission = admissionNow(deps);
    if (!admission.allowed) {
      sendJson(res, 409, { ok: false, error: "admission_paused", message: admission.reason });
      return;
    }
    const intent = optionalString(body.intent);
    if (intent === undefined) {
      sendJson(res, 400, { ok: false, error: "bad_intent", message: "intent 必填，且要是非空字符串" });
      return;
    }
    // 中文没按 UTF-8 发过来时，服务端只会看到 U+FFFD（�）。这种任务存进账本谁也读不懂，
    // 也治不好（真机账本里留下过两条），所以当场拒掉、让它重发。
    if (intent.includes("�")) {
      sendJson(res, 400, {
        ok: false,
        error: "bad_encoding",
        message: "intent 里有乱码（U+FFFD）：中文不是按 UTF-8 发的。请用 UTF-8 重发一次，别让乱码进账本",
      });
      return;
    }
    // intent 超长会挤爆账本索引、拖住后续读模型的 JSON 序列化；reply 侧已经有
    // REPLY_MAX_INTENT_CHARS（2000），这里同步一条。
    if (intent.length > REPLY_MAX_INTENT_CHARS) {
      sendJson(res, 400, {
        ok: false,
        error: "bad_intent",
        message: `intent 太长（${intent.length} 字），上限 ${REPLY_MAX_INTENT_CHARS}`,
      });
      return;
    }
    const profileRaw = optionalString(body.profile);
    if (profileRaw !== undefined && !["cheap", "balanced", "strong"].includes(profileRaw)) {
      sendJson(res, 400, { ok: false, error: "bad_profile", message: "profile 只能是 cheap / balanced / strong" });
      return;
    }
    const budgetRaw = body.budget_tokens;
    let budgetTokens: number | null = null;
    if (budgetRaw !== undefined && budgetRaw !== null) {
      if (typeof budgetRaw !== "number" || !Number.isFinite(budgetRaw) || budgetRaw < 0) {
        sendJson(res, 400, { ok: false, error: "bad_budget", message: "budget_tokens 要是非负整数" });
        return;
      }
      budgetTokens = Math.floor(budgetRaw);
    }
    const declared = body.declared ?? {};
    const source = optionalString(body.source) ?? "dsbot";
    // delegate 是后台子任务的内部 source，只由 runDelegate 建；外部建了会被 claimTask
    // 的兜底闸挡住、永远领不到。在这里直接拒绝，避免静默饿死。
    if (source === "delegate") {
      sendJson(res, 400, { ok: false, error: "bad_source" });
      return;
    }
    const row = createTask(db, {
      intent,
      restated: optionalString(body.restated) ?? null,
      declared,
      source,
      source_ref: body.source_ref ?? { via: "dot-bridge" },
      profile: profileRaw ?? "balanced",
      budget_tokens: budgetTokens,
      parent_id: optionalString(body.parent_id) ?? null,
    });
    deps.onWorkQueued?.();
    const summary = await taskSummary(db, row, say);
    sendJson(res, 201, {
      ok: true,
      task: summary,
      task_id: summary.id,
      card: summary.card,
      message: `接下任务 ${summary.id}（${summary.stateLabel}）`,
    });
  }

  async function handleDecide(
    req: IncomingMessage,
    res: ServerResponse,
    db: LedgerDb,
    approvalId: string,
  ): Promise<void> {
    const body = bodyRecord(await readJsonBody(req));
    const existing = getApproval(db, approvalId);
    if (existing === null) {
      sendJson(res, 404, { ok: false, error: "approval_not_found", message: `没有批单 ${approvalId}` });
      return;
    }
    let decision: "approved" | "rejected" | null = null;
    const explicit = optionalString(body.decision);
    if (explicit !== undefined) {
      if (explicit === "approved" || explicit === "approve" || explicit === "同意") decision = "approved";
      else if (explicit === "rejected" || explicit === "reject" || explicit === "拒绝") decision = "rejected";
      else {
        sendJson(res, 400, {
          ok: false,
          error: "bad_decision",
          message: "decision 只能是 approved / rejected",
        });
        return;
      }
    } else {
      const answer = optionalString(body.answer);
      decision = answer === undefined ? null : mapAnswerToDecision(answer);
    }
    if (decision === null) {
      sendJson(res, 400, {
        ok: false,
        error: "answer_unrecognized",
        message: "答复没认出来：用「同意/拒绝」，或 1/2，或显式 decision=approved|rejected",
      });
      return;
    }
    const decidedByRaw = optionalString(body.decided_by);
    const decidedBy: DecidedBy =
      decidedByRaw !== undefined && ["dsbot", "feishu", "cli", "system"].includes(decidedByRaw)
        ? (decidedByRaw as DecidedBy)
        : "dsbot";
    const note = optionalString(body.note) ?? optionalString(body.answer) ?? null;
  try {
    let isAgendaCreate = false;
    let picked: ReturnType<typeof pickedCalendarOf> = null;
    try {
      const rawArgs = existing.step_id === null ? null : db.prepare("SELECT args_ref FROM steps WHERE id = ?").get(existing.step_id) as { args_ref?: string } | undefined;
      const rawDetail = typeof existing.detail_json === "string" ? JSON.parse(existing.detail_json) as unknown : existing.detail_json;
      const stepArgs = rawArgs?.args_ref === undefined ? null : db.prepare("SELECT content FROM artifacts WHERE hash = ?").get(rawArgs.args_ref) as { content?: string } | undefined;
      const decodedArgs = typeof stepArgs?.content === "string" ? JSON.parse(stepArgs.content) as unknown : null;
      const bag = decodedArgs !== null && typeof decodedArgs === "object" ? decodedArgs as Record<string, unknown> : {};
      const detailBag = rawDetail !== null && typeof rawDetail === "object" ? rawDetail as Record<string, unknown> : {};
      isAgendaCreate = bag["tool"] === "feishu" || bag["action"] === "create" || detailBag["action"] === "feishu.create";
      if (isAgendaCreate) picked = pickedCalendarOf(existing);
    } catch { /* 非 agenda 或旧形状审批不限制日历 */ }
    // 「必须写明 calendar_id」只对 agenda 提案成立：用户在提案里挑过日历，不能猜。
    // 工人建日程（工具调用类审批）本来就让手走 primary，approval 行里也没存 params，
    // 原来不分来源一律拦 → 工人建的日程永远批不了（2026-12-09 真机：三张卡点同意都回
    // calendar_unspecified）。这里按任务来源收口：agenda 任务仍然严格要求。
    let agendaTask = false;
    try {
      const taskRow = existing.task_id === null
        ? null
        : db.prepare("SELECT declared_json FROM tasks WHERE id = ?").get(existing.task_id) as { declared_json?: string } | undefined;
      const decl = taskRow?.declared_json === undefined ? null : JSON.parse(taskRow.declared_json) as unknown;
      agendaTask = decl !== null && typeof decl === "object" && (decl as Record<string, unknown>)["kind"] === "agenda";
    } catch { agendaTask = false; }
    if (isAgendaCreate && agendaTask && picked === null) {
      sendJson(res, 409, {
        ok: false,
        error: "calendar_unspecified",
        message: `审批 ${approvalId} 没写明目标 calendar_id，不能猜日历（禁止回退 primary）`,
      });
      return;
    }
    const changed = decideApproval(db, approvalId, { decision, decidedBy, note });
    const after = getApproval(db, approvalId);
    // 审批有结论后必须把任务放回队列：派发出来的工人会话是一次性的，
    // 会话结束后没人会重调那个被拦的动作（审核实测过这条死路）。
    const resume = changed ? resumeAfterDecision(db, approvalId) : null;
    if (changed) deps.onWorkQueued?.();
    // 自我优化的第二段/第三段入口：审批一落定就交给 index.ts 那边决定要不要生成补丁、要不要上机。
    // 返回值放进 decided，桥据此告诉用户「上机成功/失败」，不再只记网关日志。
    let decided: { ok: boolean; reason: string } | null = null;
    if (changed && deps.onApprovalDecided !== undefined) {
      try {
        decided = await deps.onApprovalDecided({ approvalId, decision, approval: after ?? existing }) ?? null;
      } catch (err) {
        // 回调异常也要给明确失败原因，不能只 console.warn。
        decided = { ok: false, reason: errorText(err) };
      }
    }
    sendJson(res, 200, {
      ok: true,
      changed,
      approval: after === null ? approvalSummary(existing) : approvalSummary(after),
      decided,
      ...(resume === null
        ? {}
        : { resume: { action: resume.action, task_id: resume.taskId, detail: resume.detail } }),
      message: changed
        ? decision === "approved"
          ? `已记下：同意（批单 ${approvalId}）${resume === null ? "" : `；${resume.detail}`}`
          : `已记下：拒绝（批单 ${approvalId}）${resume === null ? "" : `；${resume.detail}`}`
        : `批单 ${approvalId} 已经不是待决状态（${after?.status ?? existing.status}），按幂等处理，没有重复记账`,
    });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: "approval_decide_failed", message: errorText(err) });
    return;
  }
}

  async function handleNotify(
    req: IncomingMessage,
    res: ServerResponse,
    db: LedgerDb,
    deps: BridgeRouteDeps,
  ): Promise<void> {
    const body = bodyRecord(await readJsonBody(req));
    const approvalId = optionalString(body.approval_id);
    if (approvalId === undefined) {
      sendJson(res, 400, { ok: false, error: "bad_notify", message: "approval_id 必填" });
      return;
    }
    const approval = getApproval(db, approvalId);
    if (approval === null) {
      sendJson(res, 404, { ok: false, error: "approval_not_found", message: `没有批单 ${approvalId}` });
      return;
    }
    if (approval.status !== "pending") {
      sendJson(res, 409, {
        ok: false,
        error: "approval_not_pending",
        message: `批单 ${approvalId} 已经是 ${approval.status}，不再发请示卡`,
      });
      return;
    }
    if (deps.notify === undefined) {
      // 老的通知转发客户端已下线；没有注入出口时只回退役提示，不再找桥 token。
      sendJson(res, 410, {
        ok: false,
        error: "v1_push_retired",
        message: `主动推送已迁到 ${BRIDGE_V2_ENDPOINTS.notify}（或直接提交 ${BRIDGE_V2_ENDPOINTS.outboxEvents}）`,
      });
      return;
    }
    const out = await deps.notify({ approval_id: approvalId });
    sendJson(res, out.status, out.body);
  }

  /** v2 新增：把一条 OutboxEvent 交给进程内出口；鉴权与 v1 同一层，不另开免鉴权口子。 */
  async function handleOutboxEvent(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = bodyRecord(await readJsonBody(req));
    const fields: string[] = [];
    if (typeof body.chatId !== "string" || body.chatId.trim() === "") fields.push("chatId");
    if (typeof body.text !== "string" || body.text.trim() === "") fields.push("text");
    if (typeof body.kind !== "string" || !(OUTBOX_EVENT_KINDS as readonly string[]).includes(body.kind)) {
      fields.push("kind");
    }
    if (fields.length > 0) {
      sendJson(res, 400, {
        ok: false,
        error: "bad_event",
        message: `字段不合法：${fields.join("、")}`,
        fields,
      });
      return;
    }
    submitToOutbox(body as unknown as OutboxEvent);
    sendJson(res, 202, { accepted: true });
  }

  /**
   * Stardive × charlie 手机屏幕动作规划：POST /dot/bridge/v2/ios/action（非流式 JSON）。
   * 校验入参 → 找 allbot.json 里的视觉模型 → 调 OpenAI 兼容 chat/completions → 回动作行纯文本。
   * 不记 key / 截图 / 完整提示词；账本只记一条脱敏事件，记不进去也不挡响应。
   */
  async function handleIosAction(req: IncomingMessage, res: ServerResponse, db: LedgerDb): Promise<void> {
    const raw = await readJsonBody(req);
    const outcome = await planIosAction({
      body: raw,
      configPath: allbotConfigPath,
      ...(deps.iosActionModel === undefined ? {} : { modelOverride: deps.iosActionModel }),
      ...(deps.iosActionFetch === undefined ? {} : { fetchImpl: deps.iosActionFetch }),
      ...(deps.iosActionTimeoutMs === undefined ? {} : { timeoutMs: deps.iosActionTimeoutMs }),
    });
    if (outcome.event !== undefined) {
      try {
        appendEvent(db, { type: "ios_action_planned", task_id: null, payload: outcome.event });
      } catch (err) {
        console.warn(`[iOS 动作规划] 记事件失败：${errorText(err).slice(0, 120)}`);
      }
    }
    sendJson(res, outcome.status, outcome.body);
  }

  /** GET /dot/bridge/v2/phone/results?endpoint_id=…&limit=… —— 手机拉取未确认的终态任务结果。 */
  async function handlePhoneResults(res: ServerResponse, routeUrl: URL, db: LedgerDb): Promise<void> {
    const endpointId = (routeUrl.searchParams.get("endpoint_id") ?? "").trim();
    if (endpointId === "") {
      sendJson(res, 400, { ok: false, error: "bad_endpoint", message: "endpoint_id 必填" });
      return;
    }
    const rawLimit = routeUrl.searchParams.get("limit");
    const limit = rawLimit === null || rawLimit.trim() === "" ? undefined : Number(rawLimit);
    const events = listPhoneResults(db, endpointId, limit);
    sendJson(res, 200, { ok: true, endpoint_id: endpointId, events });
  }

  /** POST /dot/bridge/v2/phone/results/ack —— { endpoint_id, ids } 幂等确认已播报。 */
  async function handlePhoneResultsAck(
    req: IncomingMessage,
    res: ServerResponse,
    db: LedgerDb,
  ): Promise<void> {
    const body = bodyRecord(await readJsonBody(req));
    const endpointId = typeof body["endpoint_id"] === "string" ? body["endpoint_id"].trim() : "";
    const rawIds = Array.isArray(body["ids"]) ? body["ids"] : body["task_ids"];
    if (endpointId === "" || !Array.isArray(rawIds)) {
      sendJson(res, 400, { ok: false, error: "bad_ack", message: "endpoint_id 和 ids 数组必填" });
      return;
    }
    const ids = rawIds.filter((item): item is string => typeof item === "string");
    sendJson(res, 200, { ok: true, acked: ackPhoneResults(db, endpointId, ids) });
  }

  /**
   * 部署一条 pending 补丁（2026-11-25 用户要求「自我改进并部署替换」）。
   * 必须由人点：这里只提供接口，没有任何自动触发。
   * 真正动手在 src/selfimprove/deploy.ts：备份 → 打补丁 → 真实仓库上跑全量测试 →
   * 不过就回滚，过了就写一张重启请求交给看门狗。
   */
  /**
   * GET  /models → 三档映射 + allbot.json 里声明的可选模型（不含任何 key）
   * POST /models → { cheap?, balanced?, strong? }（也接受 { tiers: {...} }）写回 models.json
   * POST /models/rollback → 恢复到最近一次备份
   *
   * 只改「档位 → 模型 id」的映射，不碰 allbot.json，也不碰任何 key。
   * 值必须是 allbot.json 里声明过的模型 id（防拼错）；写前备份，可回滚；20 秒内生效。
   */
  async function handleModels(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const available = readAvailableModels(allbotConfigPath);
    if (req.method === "GET") {
      // N5（范围成本 r4）：GET 也要按清单校验，否则 invalid_tiers 恒为空数组。
      const cur = readTierMap({
        path: modelTiersPath,
        availableIds: available.models.map((m) => m.id),
      });
      const cheapEqualsBalanced = cur.tiers.cheap === cur.tiers.balanced;
      sendJson(res, 200, {
        ok: true,
        tiers: cur.tiers,
        tiers_source: cur.source,
        available_models: available.models,
        providers: available.providers,
        config_path: modelTiersPath,
        allbot_path: allbotConfigPath,
        // 清单里没有的档位：已回退出厂值，档位名在这里，用户能看到「为什么我的选择没生效」。
        invalid_tiers: cur.invalid,
        cheap_equals_balanced: cheapEqualsBalanced,
        cheap_equals_balanced_note: cheapEqualsBalanced ? "cheap 与 balanced 相同，选这两档没区别。" : null,
        note: "三档映射 cheap/balanced/strong → 模型 id；只列 allbot.json 里声明过的模型；改完 20 秒内生效。",
      });
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "GET, POST", "Content-Length": "0" });
      res.end();
      return;
    }
    const body = bodyRecord(await readJsonBody(req));
    const tiersInput = body["tiers"] ?? body;
    const current = readTierMap({ path: modelTiersPath }).tiers;
    const availableIds = new Set(available.models.map((m) => m.id));
    const check = validateTierInput(tiersInput, availableIds, current);
    if (!check.ok) {
      sendJson(res, 400, { ok: false, error: "bad_tier", message: check.errors.join("；"), errors: check.errors });
      return;
    }
    // 换档/关闭模型时同步别处对旧模型的引用：审批员、余额探针、以及同一份三档。
    // 显式 from/to 优先；否则旧档位被换掉的模型（已不在新三档里）跟随新档位；
    // 其余还引用清单外模型的引用自动回退到可用模型，没有可用回退就显式报错、不落盘。
    const configDoc = readDotConfigDoc();
    const configRefs = extractConfigModelRefs(configDoc);
    const initialApprover = configRefs.approver ?? DEFAULT_MODEL;
    let refs: ModelRefs = {
      tiers: { ...check.tiers },
      approver: initialApprover,
      probe: configRefs.probe,
    };
    const changedRefs: string[] = [];
    const syncErrors: string[] = [];
    const explicitFrom = optionalString(body["from"]) ?? optionalString(body["retire"]);
    const explicitTo = optionalString(body["to"]) ?? optionalString(body["replaceWith"]);
    const mappings: Array<{ from: string; to: string | undefined }> = [];
    if (explicitFrom !== undefined) mappings.push({ from: explicitFrom, to: explicitTo });
    for (const tier of TIER_NAMES) {
      const oldModel = current[tier];
      const newModel = check.tiers[tier];
      if (oldModel === undefined || newModel === undefined || oldModel === newModel) continue;
      if ((Object.values(check.tiers) as string[]).includes(oldModel)) continue;
      if (mappings.some((m) => m.from === oldModel)) continue;
      mappings.push({ from: oldModel, to: newModel });
    }
    const preferredFallback = check.tiers.strong ?? check.tiers.balanced ?? DEFAULT_MODEL;
    const runSync = (from: string, to: string | undefined, validateRemaining: boolean): boolean => {
      const result = syncModelReferences(refs, {
        from,
        ...(to === undefined ? {} : { to }),
        availableIds,
        preferredFallback,
        validateRemaining,
      });
      if (!result.ok) {
        syncErrors.push(...result.errors);
        return false;
      }
      refs = result.refs;
      changedRefs.push(...result.changed);
      return true;
    };
    for (const m of mappings) {
      if (!runSync(m.from, m.to, false)) break;
    }
    if (syncErrors.length === 0) {
      const staleList = staleModelReferences(refs, availableIds);
      for (let i = 0; i < staleList.length; i += 1) {
        const stale = staleList[i]!;
        if (!runSync(stale.model, undefined, i === staleList.length - 1)) break;
      }
    }
    if (syncErrors.length > 0) {
      sendJson(res, 400, {
        ok: false,
        error: "model_references_stale",
        message: `模型引用同步失败：${syncErrors.join("；")}`,
        errors: syncErrors,
      });
      return;
    }
    const nextConfigDoc = applyRefsToConfigDoc(configDoc, refs, initialApprover, configRefs.probe);
    const configChanged = JSON.stringify(nextConfigDoc) !== JSON.stringify(configDoc);
    const written = writeTierMap(refs.tiers, { path: modelTiersPath });
    if (!written.ok) {
      sendJson(res, 500, {
        ok: false,
        error: "write_failed",
        message: `写不进 ${modelTiersPath}：${written.error ?? "未知错误"}`,
      });
      return;
    }
    if (configChanged) {
      const cfgWritten = writeDotConfigDoc(nextConfigDoc);
      if (!cfgWritten.ok) {
        sendJson(res, 500, {
          ok: false,
          error: "config_write_failed",
          message: `写不进 ${settingsConfigPath}：${cfgWritten.error ?? "未知错误"}`,
        });
        return;
      }
    }
    appendEvent(dbOf(), {
      type: "models_changed",
      task_id: null,
      payload: {
        tiers: refs.tiers,
        via: "bridge",
        ...(changedRefs.length === 0 ? {} : { synced_references: changedRefs }),
      },
    });
    sendJson(res, 200, {
      ok: true,
      tiers: refs.tiers,
      backup_path: written.backupPath ?? null,
      config_path: modelTiersPath,
      ...(changedRefs.length === 0 ? {} : { references_changed: changedRefs }),
      ...(configChanged ? { dot_config_path: settingsConfigPath } : {}),
      message:
        changedRefs.length === 0
          ? "三档已保存，20 秒内生效。"
          : `三档已保存，并同步替换了 ${changedRefs.length} 处旧模型引用（${changedRefs.join("、")}），20 秒内生效。`,
    });
  }

  /** 读 dot 自己的 config.json 原文（保留未知字段，写回时只改模型引用）。 */
  function readDotConfigDoc(): Record<string, unknown> {
    try {
      const parsed = JSON.parse(readFileSync(settingsConfigPath, "utf8")) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 文件不在或坏 JSON：当成空文档（不因为模型同步去修别处）
    }
    return {};
  }

  function writeDotConfigDoc(doc: Record<string, unknown>): { ok: boolean; backupPath?: string; error?: string } {
    const result = writeJsonAtomic(settingsConfigPath, doc, {
      indent: 2,
      trailingNewline: true,
      backup: true,
      now: now(),
    });
    if (!result.ok) return { ok: false, error: result.error ?? "config_write_failed" };
    return { ok: true, ...(result.backupPath === undefined ? {} : { backupPath: result.backupPath }) };
  }

  /** 把同步后的审批员/探针引用写回 config.json 文档副本（保留其它字段与形状）。 */
  function applyRefsToConfigDoc(
    doc: Record<string, unknown>,
    refs: ModelRefs,
    oldApprover: string,
    oldProbe: ProbeModels,
  ): Record<string, unknown> {
    const next = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
    const newApprover = refs.approver ?? oldApprover;
    if (newApprover !== oldApprover) {
      const approvals =
        next["approvals"] !== null && typeof next["approvals"] === "object" && !Array.isArray(next["approvals"])
          ? { ...(next["approvals"] as Record<string, unknown>) }
          : {};
      approvals["model_judge_model"] = newApprover;
      next["approvals"] = approvals;
    }
    const newProbe = refs.probe ?? null;
    if (oldProbe !== null && newProbe !== null && JSON.stringify(newProbe) !== JSON.stringify(oldProbe)) {
      const keepalive =
        next["keepalive"] !== null && typeof next["keepalive"] === "object" && !Array.isArray(next["keepalive"])
          ? { ...(next["keepalive"] as Record<string, unknown>) }
          : {};
      const probe =
        keepalive["balance_probe"] !== null &&
        typeof keepalive["balance_probe"] === "object" &&
        !Array.isArray(keepalive["balance_probe"])
          ? { ...(keepalive["balance_probe"] as Record<string, unknown>) }
          : {};
      probe["models"] = newProbe;
      keepalive["balance_probe"] = probe;
      next["keepalive"] = keepalive;
    }
    return next;
  }

  async function handleModelsRollback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
      res.end();
      return;
    }
    const r = rollbackTierMap({ path: modelTiersPath });
    if (!r.ok) {
      sendJson(res, 404, { ok: false, error: "no_backup", message: r.error ?? "没有可回滚的备份" });
      return;
    }
    const tiers = readTierMap({ path: modelTiersPath }).tiers;
    appendEvent(dbOf(), {
      type: "models_rolled_back",
      task_id: null,
      payload: { tiers, from: r.restoredFrom ?? null, via: "bridge" },
    });
    sendJson(res, 200, {
      ok: true,
      tiers,
      restored_from: r.restoredFrom ?? null,
      config_path: modelTiersPath,
    });
  }

  /**
   * GET  /profile → { ok, profile, path, defaults }（个性化：名字/头像/风格/语气/自定义指令）
   * POST /profile → 部分更新，只接受白名单键
   *
   * 未知键一律 400：PersonalizeStore.update 直接展开 patch、不挡未知键，用户能往 profile.json
   * 写任意字段（包括 created_at），所以这一层必须挡。改完不用重启 dot-core：
   * reply/say 每次请求现取同一个 store（桥进程 8799 是另一份，改名字要重启它）。
   */
  const PROFILE_KEYS = ["name", "avatar", "style", "language", "customInstructions", "toneIntensity"] as const;
  const PROFILE_STYLES = ["friendly", "professional", "concise", "humorous", "technical"] as const;
  const PROFILE_LANGUAGES = ["zh-CN", "en-US", "auto"] as const;

  async function handleProfile(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        profile: personalizeStore.get(),
        path: personalizeStore.path,
        defaults: DEFAULT_PROFILE,
      });
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "GET, POST", "Content-Length": "0" });
      res.end();
      return;
    }
    const body = bodyRecord(await readJsonBody(req));
    const errors: string[] = [];
    const patch: Partial<AgentProfile> = {};
    for (const [key, value] of Object.entries(body)) {
      switch (key) {
        case "name": {
          const text = typeof value === "string" ? value.trim() : "";
          if (text === "") errors.push("name 要是非空字符串");
          else if ([...text].length > 20) errors.push("name 最多 20 个字");
          else patch.name = text;
          break;
        }
        case "avatar": {
          const text = typeof value === "string" ? value.trim() : "";
          if (text === "") errors.push("avatar 要是非空字符串");
          else if ([...text].length > 8) errors.push("avatar 最多 8 个字");
          else patch.avatar = text;
          break;
        }
        case "style": {
          if (typeof value === "string" && (PROFILE_STYLES as readonly string[]).includes(value)) {
            patch.style = value as AgentProfile["style"];
          } else {
            errors.push(`style 只能是 ${PROFILE_STYLES.join("/")}`);
          }
          break;
        }
        case "language": {
          if (typeof value === "string" && (PROFILE_LANGUAGES as readonly string[]).includes(value)) {
            patch.language = value as AgentProfile["language"];
          } else {
            errors.push(`language 只能是 ${PROFILE_LANGUAGES.join("/")}`);
          }
          break;
        }
        case "customInstructions": {
          if (typeof value !== "string") errors.push("customInstructions 要是字符串");
          else if ([...value.trim()].length > 500) errors.push("customInstructions 最多 500 字");
          else patch.customInstructions = value.trim();
          break;
        }
        case "toneIntensity": {
          if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 5) {
            errors.push("toneIntensity 要是 1..5 的整数");
          } else {
            patch.toneIntensity = value;
          }
          break;
        }
        default:
          errors.push(`未知字段：${key}（只认 ${PROFILE_KEYS.join("/")}）`);
      }
    }
    if (errors.length > 0) {
      sendJson(res, 400, { ok: false, error: "bad_personalize", message: errors.join("；"), errors });
      return;
    }
    if (Object.keys(patch).length === 0) {
      sendJson(res, 400, {
        ok: false,
        error: "bad_personalize",
        message: `没有要更新的字段（只认 ${PROFILE_KEYS.join("/")}）`,
        errors: ["没有要更新的字段"],
      });
      return;
    }
    const updated = personalizeStore.update(patch);
    appendEvent(dbOf(), {
      type: "profile_changed",
      task_id: null,
      payload: { changed: Object.keys(patch), via: "bridge" },
    });
    sendJson(res, 200, {
      ok: true,
      profile: updated,
      path: personalizeStore.path,
      message: "个性化已保存，下一次对话生效。",
    });
  }

  /**
   * GET /settings  → 当前自动同意档位 + 说明
   * POST /settings → { auto_approve_max_tier: 0..4 } 写回 config.json
   *
   * 只暴露这一项：它是用户随时想开关的。写文件不改内存里那份启动快照，
   * 但 dot-core 每 20 秒会重读这一项（src/runtime/live-config.ts），所以不用重启网关。
   */
  async function handleSettings(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const readCurrent = (): number => {
      try {
        const raw = readFileSync(settingsConfigPath, "utf8");
        const parsed = JSON.parse(raw) as { approvals?: { auto_approve_max_tier?: unknown } };
        return clampAutoApproveTier(parsed?.approvals?.auto_approve_max_tier);
      } catch {
        return 0;
      }
    };

    if (req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        auto_approve_max_tier: readCurrent(),
        config_path: settingsConfigPath,
        note: "0=关；1..4=这个档位及以下不用人点（5 档身份/钱、6 档危险永远要人点）。改完 20 秒内生效。",
      });
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "GET, POST", "Content-Length": "0" });
      res.end();
      return;
    }

    const body = bodyRecord(await readJsonBody(req));
    const raw = body["auto_approve_max_tier"];
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      sendJson(res, 400, { ok: false, error: "bad_value", message: "auto_approve_max_tier 要是 0..4 的数字" });
      return;
    }
    const next = clampAutoApproveTier(raw);
    if (next !== Math.floor(raw)) {
      sendJson(res, 400, {
        ok: false,
        error: "out_of_range",
        message: "只接受 0..4：5 档（身份/钱）和 6 档（危险）永远要人点，写多大都不会自动",
      });
      return;
    }

    let doc: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(readFileSync(settingsConfigPath, "utf8")) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
    } catch {
      doc = {};
    }
    const approvals = typeof doc["approvals"] === "object" && doc["approvals"] !== null
      ? (doc["approvals"] as Record<string, unknown>)
      : {};
    approvals["auto_approve_max_tier"] = next;
    doc["approvals"] = approvals;
    try {
      writeFileSync(settingsConfigPath, `${JSON.stringify(doc, null, 2)}
`, "utf8");
    } catch (err) {
      sendJson(res, 500, { ok: false, error: "write_failed", message: `写不进 ${settingsConfigPath}：${(err as Error).message}` });
      return;
    }
    appendEvent(dbOf(), {
      type: "settings_changed",
      task_id: null,
      payload: { key: "approvals.auto_approve_max_tier", value: next, via: "bridge" },
    });
    sendJson(res, 200, {
      ok: true,
      auto_approve_max_tier: next,
      config_path: settingsConfigPath,
      message: next === 0 ? "自动同意已关：所有审批都要人点" : `已开：${next} 档及以下不用人点（20 秒内生效）`,
    });
  }

  /**
   * GET|POST /data-classes：四类敏感数据开关。读 config.json 的 data_classes 段；
   * 写前校验四个键名与 ask/off/allow 取值，写回成功后**同进程立即 setDataClasses**，
   * 否则网关里的 judgeTier 会继续按旧值判档，把 allow 收紧回 off 也会被旧值放行。
   */
  const DATA_CLASS_KEYS = ["credential", "browser_session", "chat_db", "trading_account"] as const;
  const DATA_CLASS_MODES = ["ask", "off", "allow"] as const;

  function readDataClassesFile(): Record<string, DataClassMode> {
    const out: Record<string, DataClassMode> = {};
    for (const key of DATA_CLASS_KEYS) out[key] = "ask";
    try {
      const parsed = JSON.parse(readFileSync(settingsConfigPath, "utf8")) as {
        data_classes?: Record<string, unknown>;
      };
      const raw = parsed?.data_classes;
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        for (const key of DATA_CLASS_KEYS) {
          const value = (raw as Record<string, unknown>)[key];
          if (value === "ask" || value === "off" || value === "allow") out[key] = value;
        }
      }
    } catch {
      // 文件不在/坏了：按代码默认全 ask，不放宽
    }
    return out;
  }

  async function handleDataClasses(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        data_classes: readDataClassesFile(),
        config_path: settingsConfigPath,
        note: "四类敏感数据：ask=每次问我（默认），off=直接拒，allow=不用问。网关进程改完立即生效；独立派发器进程最多 20 秒。",
      });
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "GET, POST", "Content-Length": "0" });
      res.end();
      return;
    }

    const body = bodyRecord(await readJsonBody(req));
    const raw = body["data_classes"];
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      sendJson(res, 400, { ok: false, error: "bad_data_classes", message: "data_classes 要是对象，含 credential / browser_session / chat_db / trading_account 四个键" });
      return;
    }
    const input = raw as Record<string, unknown>;
    for (const key of Object.keys(input)) {
      if (!DATA_CLASS_KEYS.includes(key as (typeof DATA_CLASS_KEYS)[number])) {
        sendJson(res, 400, { ok: false, error: "bad_data_classes", message: `未知的 data_classes 键：${key}` });
        return;
      }
    }
    const next = readDataClassesFile();
    for (const key of DATA_CLASS_KEYS) {
      const value = input[key];
      if (value === undefined) continue;
      if (value !== "ask" && value !== "off" && value !== "allow") {
        sendJson(res, 400, { ok: false, error: "bad_data_classes", message: `${key} 只能是 ask / off / allow` });
        return;
      }
      next[key] = value;
    }

    let doc: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(readFileSync(settingsConfigPath, "utf8")) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
    } catch {
      doc = {};
    }
    doc["data_classes"] = next;
    try {
      writeFileSync(settingsConfigPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    } catch (err) {
      sendJson(res, 500, { ok: false, error: "write_failed", message: `写不进 ${settingsConfigPath}：${(err as Error).message}` });
      return;
    }
    // 同进程立即生效：网关里的 judgeTier 读的是模块级单例，光写文件不够。
    setDataClasses(next);
    sendJson(res, 200, {
      ok: true,
      data_classes: next,
      config_path: settingsConfigPath,
      message: "已保存，20 秒内对新任务生效",
    });
  }

  /** GET /permissions：权限设置总览（自动同意档 + 四类敏感数据 + Sentinel 工具权限）。 */
  function readSentinelPolicyFile(): Record<string, { read: boolean; write: boolean; exec: boolean }> {
    const out: Record<string, { read: boolean; write: boolean; exec: boolean }> = {};
    for (const [key, perm] of Object.entries(DEFAULT_SENTINEL_POLICY)) out[key] = { ...perm };
    try {
      const parsed = JSON.parse(readFileSync(sentinelPath, "utf8")) as Record<string, unknown>;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          const v = bodyRecord(value);
          if (typeof v.read === "boolean" || typeof v.write === "boolean" || typeof v.exec === "boolean") {
            const base = out[key] ?? { read: false, write: false, exec: false };
            out[key] = {
              read: typeof v.read === "boolean" ? v.read : base.read,
              write: typeof v.write === "boolean" ? v.write : base.write,
              exec: typeof v.exec === "boolean" ? v.exec : base.exec,
            };
          }
        }
      }
    } catch {
      // 文件不在或坏了：用默认策略，不放宽
    }
    return out;
  }

  function readAutoApproveTierFile(): number {
    try {
      const raw = readFileSync(settingsConfigPath, "utf8");
      const parsed = JSON.parse(raw) as { approvals?: { auto_approve_max_tier?: unknown } };
      return clampAutoApproveTier(parsed?.approvals?.auto_approve_max_tier);
    } catch {
      return 0;
    }
  }

  function readTtlHoursFile(): number {
    try {
      const parsed = JSON.parse(readFileSync(settingsConfigPath, "utf8")) as { approvals?: { ttl_hours?: unknown } };
      const v = Number(parsed?.approvals?.ttl_hours);
      return Number.isFinite(v) && v >= 1 ? v : 24;
    } catch {
      return 24;
    }
  }

  async function handlePermissions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET", "Content-Length": "0" });
      res.end();
      return;
    }
    sendJson(res, 200, {
      ok: true,
      auto_approve_max_tier: readAutoApproveTierFile(),
      ttl_hours: readTtlHoursFile(),
      approvals: { ttl_hours: readTtlHoursFile(), auto_approve_max_tier: readAutoApproveTierFile() },
      data_classes: readDataClassesFile(),
      sentinel: readSentinelPolicyFile(),
      config_path: settingsConfigPath,
      sentinel_path: sentinelPath,
      note: "自动同意 0=关、1..4=该档及以下不用人点（5/6 档永远要人点）；data_classes 是四类敏感数据（ask 每次问/off 拒/allow 放）；sentinel 是各工具读/写/执行权限。",
    });
  }

  async function handleSentinelSet(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
      res.end();
      return;
    }
    const body = bodyRecord(await readJsonBody(req));
    const rawService = (optionalString(body.service) ?? "").toLowerCase().trim().replace(/[-_\s]+/g, "_");
    if (rawService === "") {
      sendJson(res, 400, { ok: false, error: "bad_service", message: "要给 service（例如 wechat / browser / files）" });
      return;
    }
    const policy = readSentinelPolicyFile();
    if (!(rawService in policy)) {
      sendJson(res, 400, {
        ok: false,
        error: "unknown_service",
        message: `未知服务 ${rawService}；只认这些：${Object.keys(policy).join("、")}`,
      });
      return;
    }
    const patch: { read?: boolean; write?: boolean; exec?: boolean } = {};
    for (const key of ["read", "write", "exec"] as const) {
      if (typeof body[key] === "boolean") patch[key] = body[key];
    }
    if (Object.keys(patch).length === 0) {
      sendJson(res, 400, { ok: false, error: "bad_permission", message: "至少给 read / write / exec 里的一个布尔值" });
      return;
    }
    policy[rawService] = { ...policy[rawService], ...patch };
    try {
      writeFileSync(sentinelPath, `${JSON.stringify(policy, null, 2)}\n`, "utf8");
    } catch (err) {
      sendJson(res, 500, { ok: false, error: "write_failed", message: `写不进 ${sentinelPath}：${(err as Error).message}` });
      return;
    }
    appendEvent(dbOf(), {
      type: "sentinel_permission_changed",
      task_id: null,
      payload: { service: rawService, permission: policy[rawService], via: "bridge" },
    });
    sendJson(res, 200, {
      ok: true,
      service: rawService,
      permission: policy[rawService],
      message: `已更新 ${rawService} 权限（读=${policy[rawService].read ? "开" : "关"}，写=${policy[rawService].write ? "开" : "关"}，执行=${policy[rawService].exec ? "开" : "关"}）`,
    });
  }

  /** 触发器列表：只回展示所需字段，不把邮件游标/网页快照/任务模板大字段搬出去。 */
  function publicTrigger(t: Record<string, unknown>, index: number): Record<string, unknown> {
    const cond = bodyRecord(t["condition"]);
    return {
      index: index + 1,
      id: typeof t["id"] === "string" ? t["id"] : null,
      name: typeof t["name"] === "string" ? t["name"] : `触发器 ${index + 1}`,
      type: typeof t["type"] === "string" ? t["type"] : "unknown",
      enabled: t["enabled"] === true,
      every_minutes: typeof cond["everyMinutes"] === "number" ? cond["everyMinutes"] : null,
      workspace: typeof cond["workspace"] === "string" ? cond["workspace"] : null,
      budget_tokens: typeof cond["budgetTokens"] === "number" ? cond["budgetTokens"] : null,
      last_fired: typeof t["lastFired"] === "string" ? t["lastFired"] : null,
      cooldown_sec: typeof t["cooldownSec"] === "number" ? t["cooldownSec"] : null,
      allowed_tools: Array.isArray(cond["allowedTools"]) ? cond["allowedTools"] : null,
      aux_calls: typeof cond["auxCalls"] === "boolean" ? cond["auxCalls"] : null,
      collector: typeof cond["collector"] === "string" ? cond["collector"] : null,
    };
  }

  async function tryAdminTriggerPost(
    _req: IncomingMessage,
    res: ServerResponse,
    body: Record<string, unknown>,
  ): Promise<boolean> {
    if (typeof body["type"] !== "string") return false;
    const keyRaw = optionalString(body.key) ?? optionalString(body.id) ?? optionalString(body.target);
    if (keyRaw !== undefined && keyRaw.trim() !== "") {
      sendJson(res, 400, {
        ok: false,
        error: "unsupported_update",
        message: "带 type 的 POST 只支持新建触发器；要改条件请先 DELETE 再 POST",
      });
      return true;
    }
    const added = addAdminTrigger(triggersPath, body);
    if (!added.ok) {
      const status = added.error === "write_failed" ? 500 : 400;
      sendJson(res, status, { ok: false, error: added.error, message: added.message });
      return true;
    }
    const list = readTriggersFile();
    const createdId = String(added.data.trigger?.id ?? "");
    const idx = list.findIndex((row) => String(row["id"] ?? "") === createdId);
    const pub = idx >= 0 ? publicTrigger(list[idx]!, idx) : publicTrigger({ name: added.data.trigger?.name }, 0);
    appendEvent(dbOf(), {
      type: "trigger_created",
      task_id: null,
      payload: { trigger_id: pub.id, name: pub.name, type: pub.type, via: "bridge" },
    });
    sendJson(res, 201, {
      ok: true,
      trigger: pub,
      created: true,
      backup_path: added.data.backup,
      message: added.data.message,
    });
    return true;
  }

  type PostTriggerTarget =
    | { ok: true; idx: number }
    | { ok: false; status: number; body: Record<string, unknown> };

  function resolvePostTriggerTarget(
    list: Array<Record<string, unknown>>,
    body: Record<string, unknown>,
  ): PostTriggerTarget {
    const keyRaw = optionalString(body.key) ?? optionalString(body.id) ?? optionalString(body.target);
    if (keyRaw === undefined || keyRaw.trim() === "") return { ok: true, idx: -1 };
    const matches = matchTriggerIndices(list, keyRaw.trim());
    if (matches.length === 0) {
      return {
        ok: false,
        status: 404,
        body: {
          ok: false,
          error: "trigger_not_found",
          message: `没找到触发器「${keyRaw}」`,
          triggers: list.map((t, i) => publicTrigger(t, i)),
        },
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          error: "trigger_ambiguous",
          message: `「${keyRaw}」对上了多个触发器，请说序号或全名`,
          triggers: matches.map((i) => publicTrigger(list[i]!, i)),
        },
      };
    }
    return { ok: true, idx: matches[0]! };
  }

  function readTriggersFile(): Array<Record<string, unknown>> {
    try {
      const parsed = JSON.parse(readFileSync(triggersPath, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x));
    } catch {
      return [];
    }
  }

  /** 按序号/名字/id/前缀找触发器；返回匹配到的下标。 */
  function matchTriggerIndices(list: Array<Record<string, unknown>>, raw: string): number[] {
    const publicList = list.map((t, i) => publicTrigger(t, i));
    const numeric = /^#?(\d+)$/.exec(raw);
    if (numeric !== null) {
      const idx = Number(numeric[1]) - 1;
      return idx >= 0 && idx < list.length ? [idx] : [];
    }
    const lower = raw.toLowerCase();
    return publicList
      .map((t, i) => ({ t, i }))
      .filter(({ t }) => {
        const id = typeof t.id === "string" ? t.id.toLowerCase() : "";
        const name = typeof t.name === "string" ? t.name.toLowerCase() : "";
        return id === lower || name === lower || id.startsWith(lower);
      })
      .map(({ i }) => i);
  }

  /** 写触发器文件前留一份 .bak 备份（固定名，只保留最近一次），再覆盖写入。 */
  function writeTriggersFile(list: Array<Record<string, unknown>>): { ok: true; backup: string | null } | { ok: false; error: string } {
    let backup: string | null = null;
    try {
      if (existsSync(triggersPath)) {
        backup = `${triggersPath}.bak`;
        copyFileSync(triggersPath, backup);
      }
      writeFileSync(triggersPath, JSON.stringify(list, null, 2), "utf8");
      return { ok: true, backup };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  function clampEveryMinutes(raw: unknown): number | null | undefined {
    if (raw === undefined) return undefined;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
    return Math.max(10, Math.floor(raw));
  }

  function allowedToolsOf(raw: unknown): { ok: true; value?: string[] } | { ok: false } {
    if (raw === undefined) return { ok: true };
    if (!Array.isArray(raw)) return { ok: false };
    const out: string[] = [];
    for (const x of raw) {
      if (typeof x !== "string" || x.trim() === "") return { ok: false };
      out.push(x.trim());
    }
    return { ok: true, value: out };
  }

  /** 触发器子路径（/triggers/:key/state 与 /triggers/:key）：命中就处理并回 true。 */
  async function handleTriggerSubRoute(
    req: IncomingMessage,
    res: ServerResponse,
    rest: string,
  ): Promise<boolean> {
    const stateMatch = /^\/triggers\/([^/]+)\/state$/.exec(rest);
    if (stateMatch !== null) {
      const key = decodePathKey(stateMatch[1]);
      if (key === null) {
        sendJson(res, 400, { ok: false, error: "bad_key", message: "触发器名字解码失败" });
        return true;
      }
      await handleTriggerState(req, res, key);
      return true;
    }
    const itemMatch = /^\/triggers\/([^/]+)$/.exec(rest);
    if (itemMatch === null) return false;
    const key = decodePathKey(itemMatch[1]);
    if (key === null) {
      sendJson(res, 400, { ok: false, error: "bad_key", message: "触发器名字解码失败" });
      return true;
    }
    await handleTriggerDelete(req, res, key);
    return true;
  }

  async function handleTriggers(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "GET") {
      const list = readTriggersFile();
      const triggers = list.map((t, i) => publicTrigger(t, i));
      sendJson(res, 200, {
        ok: true,
        triggers,
        count: triggers.length,
        enabled_count: triggers.filter((t) => t.enabled === true).length,
        path: triggersPath,
        note: "查 GET /triggers；新建 POST /triggers；改 POST /triggers {key, ...}；暂停/恢复 POST /triggers/<序号或名字>/state；删 DELETE /triggers/<序号或名字>。监控每轮重读 triggers.json，改完不用重启。",
      });
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "GET, POST", "Content-Length": "0" });
      res.end();
      return;
    }
    const body = bodyRecord(await readJsonBody(req));
    if (await tryAdminTriggerPost(req, res, body)) return;
    const list = readTriggersFile();
    const target = resolvePostTriggerTarget(list, body);
    if (!target.ok) {
      sendJson(res, target.status, target.body);
      return;
    }
    const idx = target.idx;
    const every = clampEveryMinutes(body.every_minutes ?? body.everyMinutes);
    if (every === null) {
      sendJson(res, 400, { ok: false, error: "bad_every_minutes", message: "every_minutes 要是分钟数（至少 10）" });
      return;
    }
    const taskTemplateRaw = optionalString(body.task_template) ?? optionalString(body.taskTemplate);
    const nameRaw = optionalString(body.name);
    const cooldownRaw = body.cooldown_sec ?? body.cooldownSec;
    let cooldownSec: number | undefined;
    if (cooldownRaw !== undefined) {
      if (typeof cooldownRaw !== "number" || !Number.isFinite(cooldownRaw) || cooldownRaw < 0) {
        sendJson(res, 400, { ok: false, error: "bad_cooldown", message: "cooldown_sec 要是非负数字" });
        return;
      }
      cooldownSec = Math.floor(cooldownRaw);
    }
    const allowedParsed = allowedToolsOf(body.allowed_tools ?? body.allowedTools);
    if (!allowedParsed.ok) {
      sendJson(res, 400, { ok: false, error: "bad_allowed_tools", message: "allowed_tools 要是非空字符串数组" });
      return;
    }
    const allowedTools = allowedParsed.value;
    const workspaceRaw = body.workspace;
    let workspace: string | undefined;
    if (workspaceRaw !== undefined) {
      if (typeof workspaceRaw !== "string") {
        sendJson(res, 400, { ok: false, error: "bad_workspace", message: "workspace 要是字符串" });
        return;
      }
      workspace = workspaceRaw.trim();
    }
    const auxRaw = body.aux_calls ?? body.auxCalls;
    if (auxRaw !== undefined && typeof auxRaw !== "boolean") {
      sendJson(res, 400, { ok: false, error: "bad_aux_calls", message: "aux_calls 要是 true 或 false" });
      return;
    }
    const collectorRaw = body.collector;
    let collector: string | undefined;
    if (collectorRaw !== undefined) {
      if (typeof collectorRaw !== "string" || collectorRaw.trim().length > 40) {
        sendJson(res, 400, { ok: false, error: "bad_collector", message: "collector 要是 ≤40 字的字符串（例如 work_monitor）" });
        return;
      }
      collector = collectorRaw.trim();
    }
    let created: Record<string, unknown>;
    if (idx === -1) {
      if (nameRaw === undefined || nameRaw.trim() === "") {
        sendJson(res, 400, { ok: false, error: "bad_name", message: "新建触发器要给 name" });
        return;
      }
      if (taskTemplateRaw === undefined || taskTemplateRaw.trim() === "") {
        sendJson(res, 400, { ok: false, error: "bad_task_template", message: "新建触发器要给 task_template" });
        return;
      }
      const cond: Record<string, unknown> = { everyMinutes: every ?? 60 };
      if (workspace !== undefined && workspace !== "") cond.workspace = workspace;
      if (allowedTools !== undefined) cond.allowedTools = allowedTools;
      if (auxRaw !== undefined) cond.auxCalls = auxRaw;
      if (collector !== undefined && collector !== "") cond.collector = collector;
      created = {
        id: `trg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: nameRaw.trim(),
        type: "schedule",
        enabled: body.enabled === false ? false : true,
        condition: cond,
        taskTemplate: taskTemplateRaw.trim(),
        cooldownSec: cooldownSec ?? 3600,
        created_at: new Date().toISOString(),
      };
      list.push(created);
    } else {
      const existing = list[idx]!;
      const cond = bodyRecord(existing.condition);
      if (nameRaw !== undefined) {
        if (nameRaw.trim() === "") {
          sendJson(res, 400, { ok: false, error: "bad_name", message: "name 不能为空" });
          return;
        }
        existing.name = nameRaw.trim();
      }
      if (taskTemplateRaw !== undefined) {
        if (taskTemplateRaw.trim() === "") {
          sendJson(res, 400, { ok: false, error: "bad_task_template", message: "task_template 不能为空" });
          return;
        }
        existing.taskTemplate = taskTemplateRaw.trim();
      }
      if (every !== undefined) cond.everyMinutes = every;
      if (workspace !== undefined) {
        if (workspace === "") delete cond.workspace;
        else cond.workspace = workspace;
      }
      if (allowedTools !== undefined) cond.allowedTools = allowedTools;
      if (auxRaw !== undefined) cond.auxCalls = auxRaw;
      if (collector !== undefined) {
        if (collector === "") delete cond.collector;
        else cond.collector = collector;
      }
      existing.condition = cond;
      if (cooldownSec !== undefined) existing.cooldownSec = cooldownSec;
      if (typeof body.enabled === "boolean") existing.enabled = body.enabled;
      created = existing;
    }
    const written = writeTriggersFile(list);
    if (!written.ok) {
      sendJson(res, 500, { ok: false, error: "write_failed", message: `写不进 ${triggersPath}：${written.error}` });
      return;
    }
    const pub = publicTrigger(created, list.indexOf(created));
    appendEvent(dbOf(), {
      type: idx === -1 ? "trigger_created" : "trigger_changed",
      task_id: null,
      payload: { trigger_id: pub.id, name: pub.name, every_minutes: pub.every_minutes, via: "bridge" },
    });
    sendJson(res, idx === -1 ? 201 : 200, {
      ok: true,
      trigger: pub,
      created: idx === -1,
      backup_path: written.backup,
      message: idx === -1 ? `已新建触发器「${String(pub.name)}」` : `已更新触发器「${String(pub.name)}」`,
    });
  }

  async function handleTriggerDelete(req: IncomingMessage, res: ServerResponse, key: string): Promise<void> {
    if (req.method !== "DELETE") {
      res.writeHead(405, { Allow: "DELETE", "Content-Length": "0" });
      res.end();
      return;
    }
    const raw = key.trim();
    const list = readTriggersFile();
    const matches = matchTriggerIndices(list, raw);
    if (matches.length === 0) {
      sendJson(res, 404, { ok: false, error: "trigger_not_found", message: `没找到触发器「${raw}」`, triggers: list.map((t, i) => publicTrigger(t, i)) });
      return;
    }
    if (matches.length > 1) {
      sendJson(res, 409, { ok: false, error: "trigger_ambiguous", message: `「${raw}」对上了多个触发器，请说序号或全名`, triggers: matches.map((i) => publicTrigger(list[i]!, i)) });
      return;
    }
    const removed = list.splice(matches[0]!, 1)[0]!;
    const written = writeTriggersFile(list);
    if (!written.ok) {
      sendJson(res, 500, { ok: false, error: "write_failed", message: `写不进 ${triggersPath}：${written.error}` });
      return;
    }
    const pub = publicTrigger(removed, matches[0]!);
    appendEvent(dbOf(), {
      type: "trigger_deleted",
      task_id: null,
      payload: { trigger_id: pub.id, name: pub.name, via: "bridge" },
    });
    sendJson(res, 200, { ok: true, deleted: pub, backup_path: written.backup, message: `已删除触发器「${String(pub.name)}」` });
  }

  async function handleTriggerState(req: IncomingMessage, res: ServerResponse, key: string): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
      res.end();
      return;
    }
    const body = bodyRecord(await readJsonBody(req));
    if (typeof body["enabled"] !== "boolean") {
      sendJson(res, 400, { ok: false, error: "bad_enabled", message: "要给 enabled: true 或 false" });
      return;
    }
    const raw = key.trim();
    const list = readTriggersFile();
    const publicList = list.map((t, i) => publicTrigger(t, i));
    let matches: number[] = [];
    const numeric = /^#?(\d+)$/.exec(raw);
    if (numeric !== null) {
      const idx = Number(numeric[1]) - 1;
      if (idx >= 0 && idx < list.length) matches = [idx];
    } else {
      const lower = raw.toLowerCase();
      matches = publicList
        .map((t, i) => ({ t, i }))
        .filter(({ t }) => {
          const id = typeof t.id === "string" ? t.id.toLowerCase() : "";
          const name = typeof t.name === "string" ? t.name.toLowerCase() : "";
          return id === lower || name === lower || id.startsWith(lower);
        })
        .map(({ i }) => i);
    }
    if (matches.length === 0) {
      sendJson(res, 404, {
        ok: false,
        error: "trigger_not_found",
        message: `没找到触发器「${raw}」`,
        triggers: publicList,
      });
      return;
    }
    if (matches.length > 1) {
      sendJson(res, 409, {
        ok: false,
        error: "trigger_ambiguous",
        message: `「${raw}」对上了多个触发器，请说序号或全名`,
        triggers: matches.map((i) => publicList[i]),
      });
      return;
    }
    const idx = matches[0]!;
    const trigger = list[idx]!;
    const next = body["enabled"] as boolean;
    const before = trigger["enabled"] === true;
    trigger["enabled"] = next;
    const written = writeTriggersFile(list);
    if (!written.ok) {
      sendJson(res, 500, { ok: false, error: "write_failed", message: `写不进 ${triggersPath}：${written.error}` });
      return;
    }
    const pub = publicTrigger(trigger, idx);
    appendEvent(dbOf(), {
      type: "trigger_state_changed",
      task_id: null,
      payload: { trigger_id: pub.id, name: pub.name, enabled: next, via: "bridge" },
    });
    sendJson(res, 200, {
      ok: true,
      trigger: pub,
      changed: before !== next,
      message: `${String(pub.name)} 已${next ? "恢复" : "暂停"}`,
    });
  }

  /** GET /memory：界面「可看可删」的读侧；读的是 memory.jsonl，不在账本里。
   *  每次都从磁盘重读：工人用 getMemoryStore() 另一只实例写，handler 的快照会过期。
   *  D9：附带 composition 只读计数（profile/user/task/context/superseded），让记忆构成可见。 */
  function handleMemoryGet(res: ServerResponse, url?: URL): void {
    memoryStore.reload();
    const all = memoryStore.all();
    const countKind = (kind: string): number => all.filter((e) => e.kind === kind).length;
    const composition = {
      profile: countKind("profile"),
      user: countKind("user"),
      task: countKind("task"),
      context: countKind("context"),
      superseded: all.filter((e) => e.status === "superseded").length,
    };
    // 可选过滤：GET /memory?kinds=profile,user&limit=50（飞书「你记得我什么」只拉人物档案和偏好，
    // 不把几百条任务流水全搬到会话里）。不带参数时保持原样全量返回。
    const kinds = (url?.searchParams.get("kinds") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "");
    let memories = all;
    if (kinds.length > 0) memories = memories.filter((e) => kinds.includes(e.kind));
    // DONG-5：过滤放在 limit 截断之前；无过滤参数时函数原样返回 memories（顺序不变）。
    memories = applyMemoryQueryFromUrl(memories, url);
    const limitRaw = url?.searchParams.get("limit");
    if (limitRaw !== null && limitRaw !== undefined && /^\d+$/.test(limitRaw)) {
      const limit = Math.max(1, Math.min(200, Number(limitRaw)));
      memories = memories.slice(0, limit);
    }
    sendJson(res, 200, { ok: true, memories, composition });
  }

  /** POST /memory：添一条用户档案/偏好（2026-12-15 飞书「记住…」入口）。
   *  只收 profile / user 两类，内容 2~500 字；同 kind 同内容已在就不重复写。 */
  async function handleMemoryAdd(req: IncomingMessage, res: ServerResponse, db: LedgerDb): Promise<void> {
    const body = bodyRecord(await readJsonBody(req));
    const kind = optionalString(body.kind) ?? "profile";
    if (kind !== "profile" && kind !== "user") {
      sendJson(res, 400, { ok: false, error: "bad_kind", message: "kind 只能是 profile 或 user" });
      return;
    }
    const content = (optionalString(body.content) ?? "").trim();
    const len = [...content].length;
    if (len < 2 || len > 500) {
      sendJson(res, 400, { ok: false, error: "bad_content", message: "content 要 2~500 个字" });
      return;
    }
    memoryStore.reload();
    const existing = memoryStore
      .all()
      .find((e) => e.kind === kind && e.content === content && (e.status ?? "active") === "active");
    if (existing !== undefined) {
      sendJson(res, 200, { ok: true, id: existing.id, duplicate: true, message: "这条已经记过了。" });
      return;
    }
    const added = memoryStore.add(kind, content, {
      source: optionalString(body.source) ?? "bridge",
      confidence: 0.8,
    });
    appendEvent(db, {
      type: "memory_added",
      task_id: null,
      payload: { id: added.id, kind, via: "bridge" },
    });
    sendJson(res, 200, { ok: true, id: added.id, memory: added, message: "记住了。" });
  }

  /** POST|DELETE /memory/:id：删一条。remove 是 B2 锁定的接口，删不到回 404。
   *  删除前先重读磁盘：否则用启动快照整文件覆写会把工人后来写的记忆整份丢掉。 */
  function handleMemoryDelete(req: IncomingMessage, res: ServerResponse, id: string): void {
    if (req.method !== "POST" && req.method !== "DELETE") {
      res.writeHead(405, { Allow: "POST, DELETE", "Content-Length": "0" });
      res.end();
      return;
    }
    memoryStore.reload();
    if (!memoryStore.remove(id)) {
      sendJson(res, 404, { ok: false, error: "memory_not_found", message: `没有记忆 ${id}` });
      return;
    }
    sendJson(res, 200, { ok: true, id });
  }

  async function handleDeploy(
    req: IncomingMessage,
    res: ServerResponse,
    db: LedgerDb,
    deployDeps: {
      repoRoot: string;
      config?: SelfImproveConfigSlice;
      reloadRequestPath: string;
      /** 仅测试用：替换真正的部署实现，验证崩溃路径。 */
      deployFn?: typeof deployPendingPatch;
    },
  ): Promise<void> {
    const body = bodyRecord(await readJsonBody(req));
    const patchId = optionalString(body.patch_id) ?? "";
    if (patchId === "") {
      sendJson(res, 400, { ok: false, error: "bad_patch_id", message: "要给 patch_id（pending 里的文件名，不带 .patch）" });
      return;
    }
    const deployFn = deployDeps.deployFn ?? deployPendingPatch;
    let result;
    try {
      result = deployFn({
        db,
        root: deployDeps.repoRoot,
        patchId,
        ...(deployDeps.config === undefined ? {} : { config: deployDeps.config }),
        reloadRequestPath: deployDeps.reloadRequestPath,
      });
    } catch (err) {
      // 兜底：部署实现自己已经有外层保护，这里再挡一层，保证崩溃时也是结构化响应。
      sendJson(res, 500, { ok: false, error: "deploy_crashed", patch_id: patchId, message: errorText(err) });
      return;
    }
    // rule==="internal" 表示部署内部崩了（不是补丁本身的问题），回 500 而不是 409。
    const status = result.ok ? 200 : result.rule === "internal" ? 500 : 409;
    const payload = result.rule === "internal" ? { ...result, error: "deploy_crashed" } : { ...result };
    sendJson(res, status, payload);
  }

  /**
   * 用户反馈（2026-11-25 用户要求「自我优化要能根据用户反馈改进」）。
   * 只落一条 `user_feedback` 事件，不改任务状态：反馈是**证据**，不是判决。
   * 自我优化提案时会把最近这些反馈连同失败步骤一起喂给模型。
   */
  async function handleFeedback(
    req: IncomingMessage,
    res: ServerResponse,
    db: LedgerDb,
  ): Promise<void> {
    const body = bodyRecord(await readJsonBody(req));
    const taskId = optionalString(body.task_id) ?? "";
    const raw = (optionalString(body.verdict) ?? "").toLowerCase();
    const note = (optionalString(body.note) ?? "").slice(0, 2000);
    const verdict = raw === "good" || raw === "对" || raw === "好" ? "good" : raw === "bad" || raw === "不对" || raw === "坏" ? "bad" : "";
    if (verdict === "") {
      sendJson(res, 400, {
        ok: false,
        error: "bad_verdict",
        message: "verdict 只能是 good 或 bad",
      });
      return;
    }
    if (taskId === "" || getTask(db, taskId) === null) {
      sendJson(res, 404, { ok: false, error: "task_not_found", message: `没有任务 ${taskId || "(空)"}` });
      return;
    }
    const event = appendEvent(db, {
      type: "user_feedback",
      task_id: taskId,
      payload: { task_id: taskId, verdict, note },
    });
    sendJson(res, 200, {
      ok: true,
      event_seq: event.seq,
      task_id: taskId,
      message: verdict === "good" ? "记下了：这条做对了" : "记下了：这条不对，会进自我优化的证据",
    });
  }

  /**
   * 「接着做」的入口。只接暂停中的任务：人在用电脑、或者会话超时停下的那种。
   * 重排一次（run_epoch+1），派发器会重新领走它；已经做过的步骤不重做。
   */
  /**
   * 阶段 C 人工继续：agenda 执行中/结果未知时先查飞书双标记。
   * 查到已建：补记成功后允许继续；未查到：409 让人明确决定是否重新创建，
   * 绝不静默 requeue；用户明确 retry_create 才生成新版本提案和新审批。
   */
  async function handleResume(
    req: IncomingMessage,
    res: ServerResponse,
    db: LedgerDb,
    taskId: string,
  ): Promise<void> {
    let why = "user_resume";
    let retryCreate = false;
    if (req.method === "POST") {
      const body = bodyRecord(await readJsonBody(req));
      why = optionalString(body.reason) ?? why;
      retryCreate = body.retry_create === true
        || ["recreate", "retry_create", "重新创建", "明确重新创建"].includes(optionalString(body.choice) ?? "");
    }
    const existing = getTask(db, taskId);
    if (existing === null) {
      sendJson(res, 404, { ok: false, error: "task_not_found", message: `没有任务 ${taskId}` });
      return;
    }
    if (existing.state !== "paused") {
      sendJson(res, 409, {
        ok: false,
        error: "not_paused",
        message: `任务 ${taskId} 是 ${existing.state}，只有暂停中的任务能说「继续」`,
      });
      return;
    }

    let declared: Record<string, unknown> = {};
    try {
      declared = JSON.parse(existing.declared_json || "{}") as Record<string, unknown>;
    } catch {
      declared = {};
    }
    if (declared["kind"] === "agenda") {
      const row = proposalRowForTask(db, taskId);
      // 明确 retry_create：agenda 暂停任务一律允许重试建版（execution_state=none/uncertain
      // 都可能还没真正建），只有 scheduled/dismissed 等不适用状态才拒绝。
      const retryable = row !== null
        && row.status !== "scheduled"
        && row.status !== "dismissed";
      const uncertain = row !== null
        && (row.executionState === "executing" || row.executionState === "uncertain");
      if (uncertain && !retryCreate) {
        const proposal = row?.id === undefined ? null : loadProposalById(db, row.id);
        if (proposal === null || deps.feishu === undefined) {
          sendJson(res, 409, {
            ok: false,
            error: "feishu_check_unavailable",
            message: "飞书查重手不可用或提案正文已回收，不能确认是否已建；请人工核对后再决定",
          });
          return;
        }
        let checked;
        try {
          checked = await recoverCreateSideEffect(proposal, {
            db,
            feishu: deps.feishu,
            taskId,
            toolCallId: `agenda-resume:${taskId}:${row!.id}`,
          });
        } catch (err) {
          sendJson(res, 409, {
            ok: false,
            error: "feishu_check_failed",
            message: `恢复查重失败，不能继续：${errorText(err)}`,
          });
          return;
        }
        if (checked.status === "hit" || checked.status === "already_done") {
          const requeuedAfterHit = requeueTask(db, taskId, {
            reason: `飞书查重命中 ${checked.eventId}，补记后继续${why}`,
            expect: ["paused"],
          });
          if (requeuedAfterHit === null) {
            sendJson(res, 409, { ok: false, error: "resume_raced", message: `任务 ${taskId} 状态已变，没重排成` });
            return;
          }
          deps.onWorkQueued?.();
          sendJson(res, 200, {
            ok: true,
            task: await taskSummary(db, requeuedAfterHit, say),
            task_id: requeuedAfterHit.id,
            recovered_event_id: checked.eventId,
            message: `已确认日程 ${checked.eventId} 存在，补记后继续`,
          });
          return;
        }
        // 未命中/查重失败：不静默 requeue，让人明确承担重新创建的风险。
        sendJson(res, 409, {
          ok: false,
          error: "feishu_event_unconfirmed",
          message: "恢复查重未确认飞书没有已建日程，不能自动继续。请人工核对；确需重发，再用 retry_create=true（旧记录保留，生成新版本提案和新审批）",
        });
        return;
      }
      if (retryCreate && row !== null) {
        if (!retryable) {
          sendJson(res, 409, {
            ok: false,
            error: "retry_not_applicable",
            message: `提案 ${row.id} 是 ${row.status}，不能重试建版`,
          });
          return;
        }
        const oldProposal = loadProposalById(db, row.id);
        if (oldProposal === null) {
          sendJson(res, 409, {
            ok: false,
            error: "old_proposal_unavailable",
            message: "旧提案正文已回收，不能凭空重建",
          });
          return;
        }
        const store = new AgendaStore(db);
        const version = row.version + 1;
        const newId = `${row.id}:retry:v${version}`;
        const { createDescription } = await import("../agenda/dedupe.ts");
        const retry = {
          ...oldProposal,
          id: newId,
          description: createDescription(oldProposal.description, oldProposal.sourceEventId, newId),
        };
        const { putArtifact } = await import("../ledger/index.ts");
        const artifactHash = putArtifact(db, JSON.stringify(retry)).hash;
        const newRow = store.putProposal({
          id: newId,
          sourceId: row.sourceId,
          matterKey: `${row.matterKey}:retry:v${version}`,
          status: "draft",
          artifactHash,
          taskId,
          calendarId: retry.calendarId,
          executionState: "none",
          lastError: "",
          startMinute: String(retry.start ?? "").slice(0, 16),
        });
        db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({
          kind: "agenda",
          source_event_id: oldProposal.sourceEventId,
          proposal_id: newRow.id,
          previous_proposal_id: row.id,
          retry_version: version,
        }), taskId);
        const calendarId = typeof retry.calendarId === "string" && retry.calendarId !== ""
          ? retry.calendarId
          : row.calendarId ?? "";
        const approval = createApproval(db, {
          task_id: taskId,
          tier: 4,
          title: "明确重新创建飞书日程（新版本）",
          subject_key: `agenda:retry:${taskId}:${newRow.id}`,
          detail: {
            action: "feishu.create",
            tool: "feishu",
            reason: `用户明确选择重新创建；旧提案 ${row.id} 及失败审批保留，新提案 ${newRow.id} 必须重新批准`,
            previous_proposal_id: row.id,
            new_proposal_id: newRow.id,
            params: { calendar_id: calendarId },
          },
          // 审批决定路由只认 approval.args.params.calendar_id；缺值必须 409，不能猜 primary。
          args: { action: "create", params: { calendar_id: calendarId } },
        });
        store.setProposalExecution(newRow.id, newRow.status, { approvalId: approval.approval.id });
        appendEvent(db, {
          task_id: taskId,
          type: "agenda_retry_create_requested",
          payload: {
            proposal_id: newRow.id,
            previous_proposal_id: row.id,
            approval_id: approval.approval.id,
            new_version: version,
            reason: why,
          },
        });
        const recreated = requeueTask(db, taskId, {
          reason: `用户明确选择重新创建：${why}（新提案 ${newRow.id} 待审批）`,
          expect: ["paused"],
        });
        if (recreated === null) {
          sendJson(res, 409, { ok: false, error: "resume_raced", message: `任务 ${taskId} 状态已变，没重排成` });
          return;
        }
        deps.onWorkQueued?.();
        sendJson(res, 200, {
          ok: true,
          task: await taskSummary(db, recreated, say),
          task_id: recreated.id,
          retry_create: true,
          previous_proposal_id: row.id,
          new_proposal_id: newRow.id,
          approval_id: approval.approval.id,
          new_version: version,
          message: "旧记录已保留，已生成新版本提案和新的飞书 create 审批；批准前不会创建日程",
        });
        return;
      }
    }

    const row = requeueTask(db, taskId, { reason: `用户说继续：${why}`, expect: ["paused"] });
    if (row === null) {
      sendJson(res, 409, { ok: false, error: "resume_raced", message: `任务 ${taskId} 刚刚被别人改过，没重排成` });
      return;
    }
    deps.onWorkQueued?.();
    sendJson(res, 200, {
      ok: true,
      task: await taskSummary(db, row, say),
      task_id: row.id,
      message: `已重新排队：${row.id}（run_epoch=${row.run_epoch}）`,
    });
  }

  async function handleCancel(
    req: IncomingMessage,
    res: ServerResponse,
    db: LedgerDb,
    taskId: string,
  ): Promise<void> {
    let reason = "cancelled_by_user";
    if (req.method === "POST") {
      const body = bodyRecord(await readJsonBody(req));
      reason = optionalString(body.reason) ?? reason;
      // 中文没按 UTF-8 发过来时只会看到 U+FFFD；取消原因要原样进账本，乱码照建任务那条拒。
      if (reason.includes("\uFFFD")) {
        sendJson(res, 400, {
          ok: false,
          error: "bad_encoding",
          message: "取消原因里有乱码（U+FFFD）：请用 UTF-8 重发一次",
        });
        return;
      }
    }
    const existing = getTask(db, taskId);
    if (existing === null) {
      sendJson(res, 404, { ok: false, error: "task_not_found", message: `没有任务 ${taskId}` });
      return;
    }
    const row = cancelTask(db, taskId, reason);
    if (row === null) {
      sendJson(res, 409, {
        ok: false,
        error: "not_cancellable",
        state: existing.state,
        message: `任务 ${taskId} 已经是 ${existing.state}，不再改状态`,
      });
      return;
    }
    // 父任务取消时子任务不能继续烧 token；逐层递归到孙任务，未决审批也撤掉。
    const visited = new Set<string>([taskId]);
    const queue = [taskId];
    let cancelledChildren = 0;
    while (queue.length > 0) {
      const parent = queue.shift() as string;
      for (const child of listTasks(db, { parent_id: parent, limit: 1000 })) {
        const childId = String(child.id);
        // 先入队再判状态：已经终态的子任务不用取消，但它的后代仍要遍历到。
        if (!visited.has(childId)) {
          visited.add(childId);
          queue.push(childId);
        }
        if (!["queued", "running", "awaiting_approval", "paused"].includes(String(child.state))) continue;
        if (cancelTask(db, childId, reason) === null) continue;
        cancelledChildren += 1;
      }
    }
    for (const id of visited) {
      for (const approval of listApprovals(db, { task_id: id, status: "pending", limit: 200 })) {
        revokeApproval(db, approval.id, "任务已取消");
      }
    }
    sendJson(res, 200, {
      ok: true,
      task: await taskSummary(db, row, say),
      task_id: row.id,
      child_count: cancelledChildren,
      message: `已取消任务 ${row.id}${cancelledChildren > 0 ? `；子任务 ${cancelledChildren} 个已一并停` : ""}。当前这一步跑完就停`,
    });
  }

  /**
   * 「你改了主意」的入口（方案 5.3 四类重排里唯一由人发起的那一类）。
   * 给新里程碑清单就替换掉还没做完的；只给 why 就只记一次重排点。
   */
  async function handleReplan(
    req: IncomingMessage,
    res: ServerResponse,
    db: LedgerDb,
    taskId: string,
  ): Promise<void> {
    const body = bodyRecord(await readJsonBody(req));
    const why = optionalString(body.why);
    if (why === undefined) {
      sendJson(res, 400, { ok: false, error: "bad_why", message: "why 必填：一句话说清为什么改主意" });
      return;
    }
    const existing = getTask(db, taskId);
    if (existing === null) {
      sendJson(res, 404, { ok: false, error: "task_not_found", message: `没有任务 ${taskId}` });
      return;
    }

    let milestones: Array<{ title: string; done_when: string }> | undefined;
    if (body.milestones !== undefined) {
      if (!Array.isArray(body.milestones) || body.milestones.length === 0) {
        sendJson(res, 400, {
          ok: false,
          error: "bad_milestones",
          message: "milestones 要给非空数组（每项 {title, done_when}）；不想换里程碑就别传这个字段",
        });
        return;
      }
      milestones = [];
      for (const raw of body.milestones) {
        const item = bodyRecord(raw);
        const title = optionalString(item.title);
        const doneWhen = optionalString(item.done_when);
        if (title === undefined || doneWhen === undefined) {
          sendJson(res, 400, {
            ok: false,
            error: "bad_milestones",
            message: "每条里程碑都要有非空的 title 与 done_when",
          });
          return;
        }
        milestones.push({ title, done_when: doneWhen });
      }
    }

    const result = replan(db, {
      taskId,
      reason: "user_changed_mind",
      why,
      ...(milestones === undefined ? {} : { milestones }),
    });
    sendJson(res, 200, {
      ok: true,
      task_id: taskId,
      plan_version: result.plan.version,
      milestones: result.milestones.map((m) => ({ id: m.id, seq: m.seq, title: m.title })),
      skipped: result.skipped.map((m) => ({ id: m.id, seq: m.seq, title: m.title })),
      message:
        milestones === undefined
          ? `已记下重排点「你改了主意」（计划 v${result.plan.version}），里程碑没换`
          : `已按「你改了主意」换掉还没做完的里程碑（计划 v${result.plan.version}，作废 ${result.skipped.length} 条，新建 ${result.milestones.length} 条）`,
    });
  }

  /**
   * 只回答通道：POST /dot/bridge/v1/reply。
   * 只转发到 deps.reply（由 index.ts 注入 createReplyService），自己不建任务、不写账本。
   * 参数校验在这里做，文案统一取 replyErrorMessage()（C 表）。
   */
  async function handleReply(req: IncomingMessage, res: ServerResponse, deps: BridgeRouteDeps): Promise<void> {
    const body = bodyRecord(await readJsonBody(req));

    const intentRaw = body.intent;
    const intent = typeof intentRaw === "string" ? intentRaw.trim() : "";
    if (typeof intentRaw !== "string" || intent === "" || intent.length > REPLY_MAX_INTENT_CHARS) {
      sendJson(res, 400, { ok: false, error: "bad_intent", message: replyErrorMessage("bad_intent"), status: 400 });
      return;
    }

    let context: string | undefined;
    if (body.context !== undefined && body.context !== null) {
      if (typeof body.context !== "string" || body.context.length > REPLY_MAX_CONTEXT_CHARS) {
        sendJson(res, 400, { ok: false, error: "bad_context", message: replyErrorMessage("bad_context"), status: 400 });
        return;
      }
      context = body.context.trim() === "" ? undefined : body.context;
    }

    let maxChars = REPLY_DEFAULT_MAX_CHARS;
    if (body.max_chars !== undefined && body.max_chars !== null) {
      const raw = body.max_chars;
      if (
        typeof raw !== "number" ||
        !Number.isInteger(raw) ||
        raw < REPLY_MIN_MAX_CHARS ||
        raw > REPLY_MAX_MAX_CHARS
      ) {
        sendJson(res, 400, { ok: false, error: "bad_max_chars", message: replyErrorMessage("bad_max_chars"), status: 400 });
        return;
      }
      maxChars = raw;
    }

    let via = "dot-bridge";
    if (body.via !== undefined && body.via !== null) {
      if (typeof body.via !== "string" || !/^[a-z0-9_-]{1,32}$/.test(body.via)) {
        sendJson(res, 400, { ok: false, error: "bad_via", message: replyErrorMessage("bad_via"), status: 400 });
        return;
      }
      via = body.via;
    }

    // 来源消息编号（可选，2026-12-16 评估）：只做出处，不合法就忽略，不影响直答。
    let messageId: string | undefined;
    if (typeof body.message_id === "string") {
      const trimmed = body.message_id.trim();
      if (trimmed !== "" && trimmed.length <= 128 && /^[A-Za-z0-9_:.-]+$/.test(trimmed)) messageId = trimmed;
    }

    if (deps.reply === undefined) {
      sendJson(res, 503, {
        ok: false,
        error: "reply_not_wired",
        message: replyErrorMessage("reply_not_wired"),
        status: 503,
      });
      return;
    }

    const outcome = await deps.reply({
      intent,
      ...(context === undefined ? {} : { context }),
      maxChars,
      via,
      ...(messageId === undefined ? {} : { messageId }),
    });
    if (outcome.ok) {
      sendJson(res, 200, {
        ok: true,
        reply: outcome.reply,
        model: outcome.model,
        usage: outcome.usage,
        spend_id: outcome.spend_id,
        event_seq: outcome.event_seq,
        elapsed_ms: outcome.elapsed_ms,
        truncated: outcome.truncated,
      });
      return;
    }
    sendJson(res, outcome.status, {
      ok: false,
      error: outcome.error,
      message: outcome.message,
      status: outcome.status,
      // D12：失败点名原样带出（哪些工具没查成 / 试过哪些 / 待办各来源状态），
      // 飞书通道靠它把「哪些来源没查成」说给用户；没有就按字段不出现（老客户端不受影响）。
      ...(outcome.failed_sources === undefined ? {} : { failed_sources: outcome.failed_sources }),
      ...(outcome.attempted_sources === undefined ? {} : { attempted_sources: outcome.attempted_sources }),
      ...(outcome.todo_sources === undefined ? {} : { todo_sources: outcome.todo_sources }),
    });
  }

  /**
   * 统一消息入口（POST /messages）在进程内复用已有路由 handler（触发器/权限/设置/
   * 数据开关/人设/记忆/成本/建任务/取消），不绕网络、不重校验桥 token。
   */
  const invokeInternal: InternalInvoke = async ({ method, path, body }) => {
    const url = new URL(path, "http://127.0.0.1");
    const inner = url.pathname;
    if (inner === "/tasks" && method === "POST") {
      return invokeInnerHandler((req, res) => handleCreateTask(req, res, dbOf()), { method, body });
    }
    if (inner === "/triggers") {
      return invokeInnerHandler((req, res) => handleTriggers(req, res), { method, body });
    }
    const triggerState = /^\/triggers\/([^/]+)\/state$/.exec(inner);
    if (triggerState !== null) {
      const key = decodeURIComponent(triggerState[1] ?? "");
      return invokeInnerHandler((req, res) => handleTriggerState(req, res, key), { method, body });
    }
    const triggerItem = /^\/triggers\/([^/]+)$/.exec(inner);
    if (triggerItem !== null) {
      const key = decodeURIComponent(triggerItem[1] ?? "");
      return invokeInnerHandler((req, res) => handleTriggerDelete(req, res, key), { method, body });
    }
    if (inner === "/permissions") {
      return invokeInnerHandler((req, res) => handlePermissions(req, res), { method, body });
    }
    if (inner === "/permissions/sentinel") {
      return invokeInnerHandler((req, res) => handleSentinelSet(req, res), { method, body });
    }
    if (inner === "/settings") {
      return invokeInnerHandler((req, res) => handleSettings(req, res), { method, body });
    }
    if (inner === "/data-classes") {
      return invokeInnerHandler((req, res) => handleDataClasses(req, res), { method, body });
    }
    if (inner === "/profile") {
      return invokeInnerHandler((req, res) => handleProfile(req, res), { method, body });
    }
    if (inner === "/memory") {
      if (method === "GET") {
        const q = new URLSearchParams();
        const kinds = url.searchParams.get("kinds");
        const limit = url.searchParams.get("limit");
        if (kinds !== null && kinds !== "") q.set("kinds", kinds);
        if (limit !== null && limit !== "") q.set("limit", limit);
        const memoryUrl = new URL(`http://127.0.0.1/memory?${q.toString()}`);
        return invokeInnerHandler((_req, res) => {
          handleMemoryGet(res, memoryUrl);
        }, { method: "GET" });
      }
      return invokeInnerHandler((req, res) => handleMemoryAdd(req, res, dbOf()), { method, body });
    }
    const memoryItem = /^\/memory\/([^/]+)$/.exec(inner);
    if (memoryItem !== null) {
      const id = decodeURIComponent(memoryItem[1] ?? "");
      return invokeInnerHandler((req, res) => {
        handleMemoryDelete(req, res, id);
      }, { method: method === "DELETE" ? "DELETE" : "POST", body });
    }
    if (inner === "/cost/summary") {
      return invokeInnerHandler((_req, res) => handleCostSummary(res, url, dbOf()), { method: "GET" });
    }
    const cancelMatch = /^\/tasks\/([^/]+)\/cancel$/.exec(inner);
    if (cancelMatch !== null) {
      const id = decodeURIComponent(cancelMatch[1] ?? "");
      return invokeInnerHandler((req, res) => handleCancel(req, res, dbOf(), id), { method: "POST", body });
    }
    return {
      status: 404,
      body: { ok: false, error: "internal_route_unknown", message: `没有内部路由：${method} ${inner}` },
    };
  };

  const messagesEntry = createUnifiedMessageEntry({
    db: dbOf,
    ...(deps.reply === undefined ? {} : { reply: deps.reply }),
    conversation,
    invoke: invokeInternal,
    statePath: messagesStatePath,
    persona: () => {
      const p = personalizeStore.get();
      return { name: p.name, avatar: p.avatar };
    },
    ...(deps.now === undefined ? {} : { now: deps.now }),
    log: (line) => console.warn(`[统一消息入口] ${line}`),
  });

  return async (req, res) => {
    const url = parseRequestUrl(req);
    const path = url.pathname;
    const isV1 = path === BRIDGE_ROUTE_BASE || path.startsWith(`${BRIDGE_ROUTE_BASE}/`);
    const isV2 = path === BRIDGE_V2_BASE || path.startsWith(`${BRIDGE_V2_BASE}/`);
    if (!isV1 && !isV2) return false;

    const auth = checkAuth(req, url, deps);
    if (!auth.ok) {
      if (auth.reason === "missing") {
        sendJson(res, 503, {
          ok: false,
          error: "bridge_token_missing",
          message: `桥 token 没配置：${auth.path}；dot-core 的桥路由拒绝被调用`,
        });
      } else {
        sendJson(
          res,
          401,
          { ok: false, error: "unauthorized", message: "桥 token 不对（x-dot-bridge-token / Authorization: Bearer / ?token=）" },
          { "WWW-Authenticate": 'Bearer realm="dot-core-bridge"' },
        );
      }
      return true;
    }

    const method = req.method ?? "GET";
    let rest = path.slice((isV2 ? BRIDGE_V2_BASE : BRIDGE_ROUTE_BASE).length) || "/";
    let routeUrl = url;
    let v2Key: V2RouteKey | null = null;

    if (isV2) {
      const matched = matchV2Path(path);
      if (matched === null) {
        sendJson(res, 404, { ok: false, error: "unknown_route", message: `没有这个桥路由：${method} ${path}` });
        return true;
      }
      if (matched.decodeError) {
        sendJson(res, 400, { ok: false, error: "bad_id", message: "路径参数解码失败" });
        return true;
      }
      v2Key = matched.key;
      rest = matched.rest;
      // GET /tasks/:id 是 /status?task_id= 的资源化写法，仍走同一个 status handler。
      if (v2Key === "task") {
        if (method !== "GET") {
          res.writeHead(405, { Allow: "GET", "Content-Length": "0" });
          res.end();
          return true;
        }
        routeUrl = new URL(url.toString());
        routeUrl.searchParams.set("task_id", matched.params.id ?? "");
      }
    }

    if (method === "OPTIONS") {
      res.writeHead(204, {
        Allow: "GET, POST, OPTIONS",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, x-dot-bridge-token",
        "Access-Control-Allow-Origin": "http://127.0.0.1",
      });
      res.end();
      return true;
    }

    try {
      const db = dbOf();
      const early = await dispatchV2Early(v2Key, method, req, res, routeUrl, db, {
        outboxEvent: handleOutboxEvent,
        iosAction: handleIosAction,
        phoneResults: handlePhoneResults,
        phoneResultsAck: handlePhoneResultsAck,
      });
      if (early) return true;
      if (v2Key === "task") {
        await handleStatus(req, res, routeUrl, db);
        return true;
      }
      if (rest === "/health" || rest === "/") {
        const open = listTasks(db, { state: [...OPEN_TASK_STATES], limit: 100 }).length;
        sendJson(res, 200, {
          ok: true,
          name: "dot-core-bridge-routes",
          now: now().toISOString(),
          open_tasks: open,
          open_approvals: listOpenApprovals(db).length,
        });
        return true;
      }
      if (rest === "/status") {
        await handleStatus(req, res, routeUrl, db);
        return true;
      }
      if (rest === "/tasks") {
        if (method !== "POST") {
          res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
          res.end();
          return true;
        }
        await handleCreateTask(req, res, db);
        return true;
      }
      if (rest === "/reply") {
        if (method !== "POST") {
          res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
          res.end();
          return true;
        }
        await handleReply(req, res, deps);
        return true;
      }
      // 大脑统一消息入口：入口（飞书/言出等）只说一次，拿回一条可发送的 text。
      if (rest === "/messages") {
        if (method !== "POST") {
          res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
          res.end();
          return true;
        }
        const body = bodyRecord(await readJsonBody(req));
        const out = await messagesEntry.handle(body);
        sendJson(res, out.status, out.body);
        return true;
      }
      if (rest === "/settings") {
        await handleSettings(req, res);
        return true;
      }
      // 个性化：可看可改（名字/头像/风格/语气/自定义指令），改完下一次对话生效。
      if (rest === "/profile") {
        await handleProfile(req, res);
        return true;
      }
      if (rest === "/data-classes") {
        await handleDataClasses(req, res);
        return true;
      }
      if (rest === "/permissions") {
        await handlePermissions(req, res);
        return true;
      }
      if (rest === "/permissions/sentinel") {
        await handleSentinelSet(req, res);
        return true;
      }
      if (rest === "/triggers") {
        await handleTriggers(req, res);
        return true;
      }
      if (await handleTriggerSubRoute(req, res, rest)) return true;
      if (rest === "/models") {
        await handleModels(req, res);
        return true;
      }
      if (rest === "/models/rollback") {
        await handleModelsRollback(req, res);
        return true;
      }
      // 记忆列表：读全部（可看），删一条（可删）；不在账本里，读写 memory.jsonl。
      if (rest === "/memory") {
        if (method === "POST") {
          await handleMemoryAdd(req, res, db);
          return true;
        }
        if (method !== "GET") {
          res.writeHead(405, { Allow: "GET, POST", "Content-Length": "0" });
          res.end();
          return true;
        }
        handleMemoryGet(res, routeUrl);
        return true;
      }
      const memoryItem = /^\/memory\/([^/]+)$/.exec(rest);
      if (memoryItem !== null) {
        let id: string;
        try {
          id = decodeURIComponent(memoryItem[1] ?? "");
        } catch {
          sendJson(res, 400, { ok: false, error: "bad_id", message: "记忆 id 解码失败" });
          return true;
        }
        handleMemoryDelete(req, res, id);
        return true;
      }
      // 成本账本：只读汇总，不写账、不读邮件正文/凭据；走的是上面同一层桥 token 鉴权。
      if (rest === "/cost/summary") {
        if (method !== "GET") {
          res.writeHead(405, { Allow: "GET", "Content-Length": "0" });
          res.end();
          return true;
        }
        await handleCostSummary(res, routeUrl, db);
        return true;
      }
      // 只读：自我优化状态（开关/上限/今日处置/最近提案）。之前被 cancel 的任务
      // 就是补这个接口；状态函数早就有，这里只把它接出来，不写任何东西。
      if (rest === "/self-improve") {
        if (method !== "GET") {
          res.writeHead(405, { Allow: "GET", "Content-Length": "0" });
          res.end();
          return true;
        }
        sendJson(res, 200, { ok: true, status: readSelfImproveStatus(db) });
        return true;
      }
      if (rest === "/patches") {
        sendJson(res, 200, {
          ok: true,
          patches: listPendingPatches(repoRoot),
          repo_root: repoRoot,
          reload_request_path: reloadRequestPath,
        });
        return true;
      }
      if (rest === "/deploy") {
        if (method !== "POST") {
          res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
          res.end();
          return true;
        }
        await handleDeploy(req, res, db, {
          repoRoot,
          reloadRequestPath,
          ...(deps.selfImproveConfig === undefined ? {} : { config: deps.selfImproveConfig }),
          ...(deps.deployFn === undefined ? {} : { deployFn: deps.deployFn }),
        });
        return true;
      }
      if (rest === "/feedback") {
        if (method !== "POST") {
          res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
          res.end();
          return true;
        }
        await handleFeedback(req, res, db);
        return true;
      }
      if (rest === "/notify") {
        if (isV1) {
          // v1 冻结：主动推送一律不再发，只留明确指引；v2 才有同一入口。
          sendJson(res, 410, {
            ok: false,
            error: "v1_push_retired",
            message: `主动推送已迁到 ${BRIDGE_V2_ENDPOINTS.notify}（或直接提交 ${BRIDGE_V2_ENDPOINTS.outboxEvents}）`,
          });
          return true;
        }
        if (method !== "POST") {
          res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
          res.end();
          return true;
        }
        await handleNotify(req, res, db, deps);
        return true;
      }
      const decide = /^\/approvals\/([^/]+)\/decide$/.exec(rest);
      if (decide !== null) {
        if (method !== "POST") {
          res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
          res.end();
          return true;
        }
        let id: string;
        try {
          id = decodeURIComponent(decide[1] ?? "");
        } catch {
          sendJson(res, 400, { ok: false, error: "bad_id", message: "批单号解码失败" });
          return true;
        }
        await handleDecide(req, res, db, id);
        return true;
      }
      const cancel = /^\/tasks\/([^/]+)\/cancel$/.exec(rest);
      if (cancel !== null) {        if (method !== "POST") {
          res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
          res.end();
          return true;
        }
        let id: string;
        try {
          id = decodeURIComponent(cancel[1] ?? "");
        } catch {
          sendJson(res, 400, { ok: false, error: "bad_id", message: "任务号解码失败" });
          return true;
        }
        await handleCancel(req, res, db, id);
        return true;
      }
      const resumeMatch = /^\/tasks\/([^/]+)\/resume$/.exec(rest);
      if (resumeMatch !== null) {
        if (method !== "POST") {
          res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
          res.end();
          return true;
        }
        let id: string;
        try {
          id = decodeURIComponent(resumeMatch[1] ?? "");
        } catch {
          sendJson(res, 400, { ok: false, error: "bad_id", message: "任务号解码失败" });
          return true;
        }
        await handleResume(req, res, db, id);
        return true;
      }
      const replanMatch = /^\/tasks\/([^/]+)\/replan$/.exec(rest);
      if (replanMatch !== null) {
        if (method !== "POST") {
          res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
          res.end();
          return true;
        }
        let id: string;
        try {
          id = decodeURIComponent(replanMatch[1] ?? "");
        } catch {
          sendJson(res, 400, { ok: false, error: "bad_id", message: "任务号解码失败" });
          return true;
        }
        await handleReplan(req, res, db, id);
        return true;
      }
      sendJson(res, 404, { ok: false, error: "unknown_route", message: `没有这个桥路由：${method} ${rest}` });
      return true;
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { ok: false, error: err.code, message: err.message });
        return true;
      }
      if (err instanceof LedgerError) {
        const status = err.code === "task_not_found" ? 404 : err.code === "stale_writer" ? 409 : 400;
        sendJson(res, status, { ok: false, error: err.code, message: err.message });
        return true;
      }
      sendJson(res, 500, { ok: false, error: "internal_error", message: errorText(err) });
      return true;
    }
  };
}

/**
 * 挂到 allbot 插件 API 上。前缀匹配，鉴权交给网关（gateway token），
 * 处理函数里再校桥 token（A.3 的第二层）。
 */
export function registerBridgeRoutes(
  api: RouteApi,
  deps: BridgeRouteDeps,
  opts: { basePath?: string } = {},
): void {
  const coreHandler = createBridgeRouteHandler(deps);
  const extendedHandler = createExtendedBridgeRouteHandler(deps);
  const handler: BridgeRouteHandler = async (req, res) => {
    if (await extendedHandler(req, res)) return true;
    return coreHandler(req, res);
  };
  // v1 与 v2 共用同一个 handler 和同一层 gateway 鉴权，v2 不另开免鉴权口子。
  for (const routePath of new Set([opts.basePath ?? BRIDGE_ROUTE_BASE, BRIDGE_V2_BASE])) {
    api.registerHttpRoute({
      path: routePath,
      match: "prefix",
      auth: "gateway",
      handler,
    });
  }
}
