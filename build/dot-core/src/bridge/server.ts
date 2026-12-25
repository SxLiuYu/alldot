/**
 * src/bridge/server.ts —— 8799 上的独立小服务（B.6）。
 *
 * 路由（全部只听 127.0.0.1）：
 *   GET  /health             活着 + token/大脑/账本一句话
 *   GET  /                   只读状态页（恢复报告在最上面、任务、待批、组件红绿）
 *   GET  /artifact/<hash>    账本 artifacts 的明细全文（找不到回「已回收·原因」）
 *   POST /mcp                MCP streamable-http：brain_task/status/answer/cancel
 *   POST /notify             老通道已下线的退役提示（正文仍渲染，不发送）
 *
 * 这一层**从不写账本**：账本只用 openLedger(readOnly) 打开（view.ts）。
 * 大脑掉线时状态页照常出：连不上标「大脑掉线（X 时起）」，
 * 18789 在但路由不在标「大脑插件没加载，手已停用」，token 被拒单独标。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as netConnect } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { WakeController } from "./wake-controller.ts";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  HttpError,
  parseRequestUrl,
  readBody,
  readJsonBody,
  MAX_BODY_BYTES,
  sendChatHtml,
  sendEmpty,
  sendHtml,
  sendJson,
  sendText,
} from "./http.ts";
import {
  accessDescription,
  hostForAccess,
  isAddressAllowed,
  type AccessConfig,
} from "./access.ts";
import { diskAdmission, readKeepState, type AdmissionDecision, type KeepView } from "./keep.ts";
import { buildDoctor, type DoctorConfigError } from "./doctor.ts";
import { buildDiagnostics } from "./diagnostics.ts";
import { answerApproval, listApprovals } from "./approvals.ts";
import {
  classifyForwardApproval,
  mapForwardResponse,
  recordForwardDecision,
  responseFromApprovalRow,
  type DecideForward,
  type ForwardKind,
} from "./approval-forward.ts";
import { buildApprovalCard } from "./feishu-card.ts";
import { resumeAfterDecision } from "../dispatch/resume.ts";
import { signalDispatcherWake } from "../dispatch/wake.ts";
import { createFixEnvironment, runFixAction, type FixEnvironment } from "./fix.ts";
import {
  handleMcpBody,
  isInitializeRequest,
  LATEST_PROTOCOL_VERSION,
  type McpContext,
} from "./mcp.ts";
import { buildApprovalNotice, joinApprovalText, splitApprovalText, type ApprovalNotice } from "./approval-notice.ts";
import { createFeishuAppBotSender, createFeishuWebhookSender, createWechatSender, shortTaskId, startPushLoop, type PushSend } from "./push.ts";
import { configureOutboxHost } from "./outbox-host.ts";
import { createChannelSender } from "../outbox/outbox.ts";
import { approvalLinkQuery, approvalResultHtml, verifyApprovalLink } from "./approval-link.ts";
import {
  buildXiaozhiOtaResponse,
  readOrCreateXiaozhiToken,
  readXiaozhiLanToken,
  resolveXiaozhiLanHeartbeatFile,
  resolveXiaozhiOtaTarget,
  writeXiaozhiLanHeartbeat,
  XIAOZHI_LAN_HEARTBEAT_PATH,
  XIAOZHI_WS_PATH,
} from "./xiaozhi.ts";
import { renderStatusPage } from "./page.ts";
import { resolveDotPaths, type DotPathOptions, type DotPaths } from "./paths.ts";
import {
  GatewayTokenCache,
  TokenCache,
  isSecureTokenRequest,
  tokenCookie,
  tokenFromRequest,
  tokensEqual,
  type TokenState,
} from "./token.ts";
import { admissionFromKeep, callBrainTool, type BridgeToolContext } from "./tools.ts";
import {
  BrainClient,
  BrainHttpError,
  BrainUnavailableError,
  DEFAULT_TIMEOUT_MS,
} from "./upstream.ts";
import { readApproval, readArtifact, readLedgerView } from "./view.ts";
import {
  buildShortcutGatewayBody,
  formatShortcutStatus,
  mapShortcutAskResponse,
  parseShortcutAsk,
  parseShortcutStatusTaskId,
} from "./shortcut-routes.ts";
import { getApproval, openLedger, type DecidedBy } from "../ledger/index.ts";
import { createVoiceUpstream, voiceStatus, type VoiceConfig, type VoiceUpstream } from "./voice.ts";
import { createLocalVoiceUpstream } from "./local-voice.ts";
import { createBridgeVoiceLifecycle, handleWakeVoiceHttp, type BridgeVoiceLifecycle, type VoiceAnnounceHandleLike } from "./bridge-voice-lifecycle.ts";
import { ConfigError, defaultConfig, loadConfig } from "../config.ts";
import type { SayRewrite } from "../say/index.ts";

export const BRIDGE_NAME = "dot-bridge";
export const BRIDGE_VERSION = "0.1.0";
export const DEFAULT_PORT = 8799;
export const DEFAULT_MIN_FREE_MB = 800;
/** 老通道退役后 /notify 的统一回话；审批卡只从桥 v2 出口发。 */
export const NOTIFY_RETIRED_DETAIL = "通知转发已停用：审批卡统一从出口发送，本条未产生任何发送";
const DEFAULT_NOTIFY_ERROR_PATH = join("state", "notify-errors.jsonl");
/**
 * /bridge/* 转发给网关的超时：网关不回包时不能让手机一直挂着。
 * 300s 而不是 60s：长模型推理和长工具调用（跑脚本、抓网页、多轮 agent）
 * 在 60s 内回包是常态，60s 会把正常任务误判成 gateway_timeout。
 * 手机侧还要继续等，所以兜底放宽到 5 分钟；注入项 forwardTimeoutMs 仍可调。
 */
export const DEFAULT_FORWARD_TIMEOUT_MS = 300_000;

/**
 * `/bridge/*` 进来的路径 → 网关上游路径。
 * v1 客户端打 `/bridge/tasks`（不带版本号，保持原行为）；
 * v2 客户端打 `/bridge/v2/tasks` → `/dot/bridge/v2/tasks`。
 */
export function bridgeUpstreamPath(targetPath: string): string {
  const isV2 = targetPath === "/v2" || targetPath.startsWith("/v2/") || targetPath.startsWith("/v2?");
  if (!isV2) return `/dot/bridge/v1${targetPath}`;
  const rest = targetPath.slice("/v2".length);
  return `/dot/bridge/v2${rest === "" ? "/" : rest}`;
}

export type BrainMode = "online" | "offline" | "route_missing" | "token_rejected" | "unknown";

export interface BridgeRuntimeState {
  startedAt: Date;
  /** null = 还没探过。 */
  brainOnline: boolean | null;
  brainMode: BrainMode;
  lastOkAt: Date | null;
  downSince: Date | null;
  lastError: string | null;
  /** 最近一次配置校验失败（loadConfig 抛的 ConfigError）；没有就是 null。 */
  configError: DoctorConfigError | null;
  /** 审批转发开关与原因（写进 /health 与启动日志）。 */
  approvalForward: { enabled: boolean; reason: string; ledgerMismatch: boolean };
}

export interface BridgeServiceOptions {
  port?: number;
  host?: string;
  /** 路径覆盖（测试用临时目录）。 */
  pathOptions?: DotPathOptions;
  /** 直接给桥 token（测试/内嵌用）；不给就读 token 文件。 */
  token?: string | null;
  /** 直接给网关 token；不给就读 allbot.json 的 gateway.auth.token。 */
  gatewayToken?: string | null;
  upstreamBaseUrl?: string;
  upstreamTimeoutMs?: number;
  /** /bridge/* 转发超时（毫秒）；默认 300s。 */
  forwardTimeoutMs?: number;
  probeTimeoutMs?: number;
  minFreeMb?: number;
  version?: string;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  logger?: (line: string) => void;
  /** 通知失败记录路径；默认 <dotDir>/state/notify-errors.jsonl，null 关掉。 */
  notifyErrorLogPath?: string | null;
  /**
   * 说人话改写（第 3 步 C）。**不传 = 请示卡逐字不动**；只有 config.say.enabled=true 时
   * dot-bridge 入口才注入。注入后只改「给人看的部分」，给总管的指令原样保留。
   */
  say?: SayRewrite;
  /** 手机接入配置；不给就按 config.json 的 mobile_access 段，再缺省 loopback。 */
  access?: AccessConfig;
  /** 语音配置；不给就按 config.json 的 voice 段，再缺省（关）。 */
  voice?: VoiceConfig;
  /** 测试可注入假语音上游。 */
  voiceUpstream?: VoiceUpstream;
  /** 唤醒 controller 注入（测试/内嵌）；不给时 /api/voice/wake/* 首次请求才懒创建。 */
  wakeController?: WakeController;
  /** 定时/结果语音播报句柄（ZHU-6）：生产由 build/dot-bridge/index.mjs 注入，不传则不启播报。 */
  voiceAnnounce?: VoiceAnnounceHandleLike;
  /** 审批有效期；默认走 dot 配置的 approvals.ttl_hours（只在 pending_until 缺失时兜底）。 */
  approvalsTtlMs?: number;
  /**
   * 可选的审批 decide 转发。不传就不转发，现有 /api/approvals/answer 行为不变。
   * 生产入口 build/dot-bridge/index.mjs 显式传入真实现。
   */
  decideForward?: DecideForward;
  /**
   * 测试可注入假应用机器人发送器；不传仍从 allbot.json 读凭据。
   * 只用于 /api/approvals/resend 这类必须发卡片的路径，webhook 不能替代。
   */
  approvalCardSender?: PushSend;
  /**
   * 一键修的执行环境覆盖（测试注入假进程/假探针）。
   * 不给就按 paths 与仓库根构造真环境。
   */
  fixEnv?: Partial<FixEnvironment>;
}

export interface BridgeService {
  server: Server;
  state: BridgeRuntimeState;
  paths: DotPaths;
  /** start() 之前是 null。 */
  url: string | null;
  start(): Promise<{ port: number; url: string }>;
  stop(): Promise<void>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function bodyRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t === "" ? undefined : t;
}

/** 局域网代理心跳的 token：优先专用头，其次 Authorization: Bearer。不接受 query，避免进 URL 日志。 */
function xiaozhiLanHeartbeatTokenFromRequest(req: IncomingMessage): string {
  const direct = req.headers["x-xiaozhi-lan-token"];
  const value = Array.isArray(direct) ? direct[0] : direct;
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice("bearer ".length).trim();
  }
  return "";
}

export function createBridgeService(opts: BridgeServiceOptions = {}): BridgeService {
  const paths = resolveDotPaths(opts.pathOptions ?? {});
  /** 推送轮询的停止函数；没开推送时是 null。 */
  let stopPush: (() => void) | null = null;
  /** 应用机器人发送器（审批卡重发只认它；webhook 发不了卡片）。 */
  let appBotSender: ReturnType<typeof createFeishuAppBotSender> | null = null;
  /** 当前推送通道（审批后台结果复用；没开推送时是 null）。 */
  let pushSender: ReturnType<typeof createFeishuAppBotSender> | null = null;
  /** 推送循环登记「本次运行已发」的入口；没开推送时是 null。 */
  let markApprovalSent: ((key: string) => void) | null = null;
  /** 局域网心跳鉴权失败日志的限频时间戳（毫秒）。 */
  let lastLanHeartbeatRejectLogMs = 0;
  const configFilePath = join(paths.dotDir, "config.json");
  // 手机接入与语音从 dot 配置读，显式参数优先（测试/内嵌用）。
  // 配置写错（ConfigError）不能静默吞掉：记进服务状态，/health 与 /api/doctor 都要看得见。
  let configFailure: unknown = null;
  const dotCfg = (() => {
    try {
      return loadConfig(configFilePath, { missingOk: true });
    } catch (err) {
      configFailure = err;
      return defaultConfig();
    }
  })();
  const configError: DoctorConfigError | null = (() => {
    if (!(configFailure instanceof ConfigError)) return null;
    const fullPath = configFailure.path;
    const field = fullPath.startsWith(configFilePath)
      ? fullPath.slice(configFilePath.length).replace(/^\./, "") || "(根)"
      : fullPath;
    const prefix = `${fullPath}: `;
    const message = configFailure.message.startsWith(prefix)
      ? configFailure.message.slice(prefix.length)
      : configFailure.message;
    return { path: field, message };
  })();
  const access: AccessConfig = opts.access ?? {
    mode: dotCfg.mobile_access.mode,
    host: hostForAccess(dotCfg.mobile_access.mode),
    allowed_cidrs: dotCfg.mobile_access.allowed_cidrs,
  };
  const voice: VoiceConfig = opts.voice ?? dotCfg.voice;
  const host = opts.host ?? hostForAccess(access.mode);
  const version = opts.version ?? BRIDGE_VERSION;
  const now = opts.now ?? (() => new Date());
  const logger = opts.logger ?? (() => {});
  const minFreeMb = opts.minFreeMb ?? DEFAULT_MIN_FREE_MB;
  const say = opts.say;
  const tokenCache = opts.token === undefined ? new TokenCache(paths.tokenPath) : null;
  const fixedToken: TokenState | null =
    opts.token === undefined
      ? null
      : {
          token: opts.token === null || opts.token === "" ? null : opts.token,
          path: paths.tokenPath,
          error: opts.token === null || opts.token === "" ? "显式给了空 token" : null,
        };
  const gatewayCache =
    opts.gatewayToken === undefined ? new GatewayTokenCache(paths.configPath) : null;
  const fixedGatewayToken: string | null | undefined = opts.gatewayToken;
  const state: BridgeRuntimeState = {
    startedAt: now(),
    brainOnline: null,
    brainMode: "unknown",
    lastOkAt: null,
    downSince: null,
    lastError: null,
    configError,
    approvalForward: { enabled: false, reason: "未初始化", ledgerMismatch: false },
  };

  const approvalsTtlMs = opts.approvalsTtlMs ?? dotCfg.approvals.ttl_hours * 3600 * 1000;
  /** 网关可能用 DOT_CORE_LEDGER 覆盖账本；桥不认这个覆盖，分叉时禁转发。 */
  const approvalForward: BridgeRuntimeState["approvalForward"] = (() => {
    if (opts.decideForward === undefined) return { enabled: false, reason: "没注入 decideForward", ledgerMismatch: false };
    const override = process.env["DOT_CORE_LEDGER"];
    if (override !== undefined && override.trim() !== "" && resolve(override) !== resolve(paths.ledgerPath)) {
      return { enabled: false, reason: "账本不一致", ledgerMismatch: true };
    }
    return { enabled: true, reason: "就绪", ledgerMismatch: false };
  })();
  if (!approvalForward.enabled) {
    logger(`[dot-bridge] 审批转发：关（${approvalForward.reason}）；普通审批仍走本地`);
  }
  state.approvalForward = approvalForward;
  const forwardDisabledMessage = (): string =>
    approvalForward.ledgerMismatch
      ? "审批转发已禁用（账本不一致）"
      : `审批转发已禁用（${approvalForward.reason}）`;
  const fixEnv: FixEnvironment = createFixEnvironment({
    dotDir: paths.dotDir,
    ledgerPath: paths.ledgerPath,
    ...(opts.fixEnv ?? {}),
  });

  let listeningPort = opts.port ?? DEFAULT_PORT;
  let actualPort = listeningPort;

  /**
   * 语音引擎优先级：显式注入 > 配了 key 的在线上游 > 本机免费引擎（edge-tts + whisper）。
   * 2026-12-01：不再依赖连不上的 example.com；只要 voice.enabled 就至少能走本地免费引擎。
   */
  const upstreamVoice: VoiceUpstream | null =
    opts.voiceUpstream ??
    (voice.enabled && voiceStatus(voice).key_present
      ? createVoiceUpstream(voice, process.env, opts.fetchImpl)
      : voice.enabled
        ? createLocalVoiceUpstream(voice.voice, voice.rate)
        : null);

  /** 语音唤醒与语音播报生命周期（ZAI-6 / ZHU-6）：细节与分支都在 bridge-voice-lifecycle.ts 内。 */
  const voiceLife: BridgeVoiceLifecycle = createBridgeVoiceLifecycle({
    dotDir: paths.dotDir,
    voiceAnnounce: opts.voiceAnnounce,
    wakeController: opts.wakeController,
    logger,
  });

  function currentToken(): TokenState {
    return fixedToken ?? (tokenCache as TokenCache).get();
  }

  /** 把 /bridge/* 原样转给网关的 dot-core 路由（本机 127.0.0.1:18789）。 */
  /**
   * 8799 转发到网关时补的路径前缀。
   * v1 客户端打 `/bridge/tasks`（不带版本号）；v2 客户端打 `/bridge/v2/tasks`。
   * 这里必须跟着版本走，否则手机/LAN 经 8799 访问 v2 会 404（v2 是主动消息的唯一来源）。
   */
  async function forwardToGateway(req: IncomingMessage, res: ServerResponse, targetPath: string): Promise<void> {
    const gateway = (process.env.DOT_GATEWAY_URL ?? "http://127.0.0.1:18789").replace(/\/$/, "");
    const gatewayToken = currentGatewayToken();
    if (gatewayToken === null || gatewayToken === "") {
      sendJson(res, 503, {
        ok: false,
        error: "gateway_token_missing",
        message: "读不到网关 token（~/.allbot/allbot.json 的 gateway.auth.token），没法把请求转给大脑",
      });
      return;
    }
    let body: Buffer;
    try {
      // 走 readBody 而不是裸 for await：和其余路由同一个 1MB 上限，超了直接 413。
      body = await readBody(req);
    } catch (err) {
      if (err instanceof HttpError && err.status === 413) {
        sendJson(res, 413, {
          ok: false,
          error: "body_too_large",
          message: `请求体超过 ${MAX_BODY_BYTES} 字节`,
        });
        return;
      }
      throw err;
    }
    try {
      const fetchImpl = opts.fetchImpl ?? fetch;
      const upstream = await fetchImpl(`${gateway}${bridgeUpstreamPath(targetPath)}`, {
        method: req.method ?? "GET",
        signal: AbortSignal.timeout(opts.forwardTimeoutMs ?? DEFAULT_FORWARD_TIMEOUT_MS),
        headers: {
          "content-type": typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "application/json",
          authorization: `Bearer ${gatewayToken}`,
          // dot-core 的桥路由还要它（手机手里就是这同一个 token）。
          // 这里不能引 tokenState：那是各 handler 的参数，不是这一层能看见的，直接读文件。
          "x-dot-bridge-token": (() => {
            try {
              return readFileSync(paths.tokenPath, "utf8").trim();
            } catch {
              return "";
            }
          })(),
        },
        ...(body.length > 0 ? { body } : {}),
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(text);
    } catch (err) {
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        sendJson(res, 504, {
          ok: false,
          error: "gateway_timeout",
          message: `大脑（网关 18789）转发超时（${opts.forwardTimeoutMs ?? DEFAULT_FORWARD_TIMEOUT_MS}ms）`,
        });
        return;
      }
      sendJson(res, 503, {
        ok: false,
        error: "gateway_unreachable",
        message: `大脑（网关 18789）没起或不通：${(err as Error).message}`,
      });
    }
  }

  /** 快捷指令只调现有网关统一消息入口；不另建任务状态。 */
  async function gatewayJson(
    targetPath: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown }> {
    const gatewayToken = currentGatewayToken();
    if (gatewayToken === null || gatewayToken === "") {
      return { status: 503, body: { ok: false, error: "gateway_token_missing", message: "读不到网关 token" } };
    }
    let bridgeTokenForGateway = "";
    try {
      bridgeTokenForGateway = readFileSync(paths.tokenPath, "utf8").trim();
    } catch {
      /* 转发头带空值，网关自己会拒 */
    }
    const gateway = (process.env.DOT_GATEWAY_URL ?? "http://127.0.0.1:18789").replace(/\/$/, "");
    try {
      const upstream = await (opts.fetchImpl ?? fetch)(
        `${gateway}${bridgeUpstreamPath(targetPath)}`,
        {
          method: "POST",
          signal: AbortSignal.timeout(opts.forwardTimeoutMs ?? DEFAULT_FORWARD_TIMEOUT_MS),
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${gatewayToken}`,
            "x-dot-bridge-token": bridgeTokenForGateway,
          },
          body: JSON.stringify(body),
        },
      );
      const text = await upstream.text();
      let parsed: unknown = {};
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = { ok: false, error: "bad_gateway_json", message: "大脑返回不是合法 JSON" };
      }
      return { status: upstream.status, body: parsed };
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      return timedOut
        ? { status: 504, body: { ok: false, error: "gateway_timeout", message: "大脑（网关 18789）转发超时" } }
        : { status: 503, body: { ok: false, error: "gateway_unreachable", message: `大脑（网关 18789）没起或不通：${(err as Error).message}` } };
    }
  }

  function currentGatewayToken(): string | null {
    if (fixedGatewayToken !== undefined) return fixedGatewayToken;
    return (gatewayCache as GatewayTokenCache).get().token;
  }

  function clientFor(token: string): BrainClient {
    return new BrainClient({
      baseUrl: opts.upstreamBaseUrl,
      token,
      gatewayToken: currentGatewayToken(),
      timeoutMs: opts.upstreamTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      fetchImpl: opts.fetchImpl,
    });
  }

  async function probeBrain(token: string | null): Promise<void> {
    if (token === null) {
      state.brainOnline = false;
      state.brainMode = "offline";
      state.lastError = "桥 token 未配置，连大脑的请求发不出去";
      if (state.downSince === null) state.downSince = now();
      return;
    }
    try {
      await clientFor(token).probe(opts.probeTimeoutMs ?? 1500);
      state.brainOnline = true;
      state.brainMode = "online";
      state.lastOkAt = now();
      state.downSince = null;
      state.lastError = null;
    } catch (err) {
      state.brainOnline = false;
      if (err instanceof BrainHttpError) {
        if (err.status === 404) {
          state.brainMode = "route_missing";
          state.lastError = `dot-core 的 /dot/bridge/v1 路由不存在（18789 有应答）：${err.detail}`;
        } else if (err.status === 401 || err.status === 403) {
          state.brainMode = "token_rejected";
          state.lastError = `HTTP ${err.status}：${err.detail}`;
        } else {
          state.brainMode = "offline";
          state.lastError = `HTTP ${err.status}：${err.detail}`;
        }
      } else {
        state.brainMode = "offline";
        state.lastError = err instanceof BrainUnavailableError ? err.message : errorMessage(err);
      }
      if (state.downSince === null) state.downSince = now();
    }
  }

  function toolContext(token: string): BridgeToolContext {
    const readKeep = (): KeepView => readKeepState(paths.keepPath);
    return {
      client: clientFor(token),
      tokenConfigured: true,
      admission: admissionFromKeep(readKeep, minFreeMb),
      now,
      downSince: () => state.downSince,
    };
  }

  function rejectLockedDown(res: ServerResponse, tokenState: TokenState): void {
    sendJson(res, 503, {
      ok: false,
      error: "bridge_token_missing",
      message: `桥 token 没配置：${tokenState.path}。桥拒绝干活（除 /health 外全部 503）。`,
      path: tokenState.path,
      token: { configured: false, path: tokenState.path, error: tokenState.error },
    });
  }

  /**
   * GET /health。没带有效 token 时只回粗状态：token/账本/配置的绝对路径、错误与
   * admission 明细都要鉴权后才给（lan/tunnel/relay 下未鉴权可读会泄漏部署信息）。
   * token 没配时仍回 503：keeper 只认「HTTP 成功」，200 + ok:false 会被它当绿（B.7）。
   */
  function handleHealth(
    res: ServerResponse,
    tokenState: TokenState,
    admission: AdmissionDecision,
    authenticated: boolean,
  ): void {
    const tokenConfigured = tokenState.token !== null;
    const coarse = {
      ok: tokenConfigured,
      name: BRIDGE_NAME,
      version,
      time: now().toISOString(),
      uptime_s: Math.max(0, Math.round((now().getTime() - state.startedAt.getTime()) / 1000)),
    };
    if (!authenticated) {
      sendJson(res, tokenConfigured ? 200 : 503, coarse);
      return;
    }
    sendJson(res, tokenConfigured ? 200 : 503, {
      ...coarse,
      token: { configured: tokenConfigured, path: tokenState.path, error: tokenState.error },
      brain: {
        online: state.brainOnline,
        mode: state.brainMode,
        last_ok_at: state.lastOkAt?.toISOString() ?? null,
        down_since: state.downSince?.toISOString() ?? null,
        error: state.lastError,
      },
      gateway: {
        configured: currentGatewayToken() !== null,
        path: paths.configPath,
      },
      ledger: { path: paths.ledgerPath },
      admission,
      access: { mode: access.mode, description: accessDescription(access) },
      voice: voiceStatus(voice),
      // 配置写错时这里能看见；正常是 null（新增字段，不影响既有断言）。
      config_error: state.configError,
      // 审批转发开关：漏注入或账本分叉时这里能看到。
      approval_forward: {
        enabled: approvalForward.enabled,
        reason: approvalForward.reason,
        ledger_mismatch: approvalForward.ledgerMismatch,
      },
    });
  }

  async function handleStatusPage(
    res: ServerResponse,
    tokenState: TokenState,
    setCookie: boolean,
    secureCookie: boolean,
  ): Promise<void> {
    await probeBrain(tokenState.token);
    const generatedNow = now();
    const ledger = readLedgerView(paths.ledgerPath, { now: generatedNow });
    const keep = readKeepState(paths.keepPath);
    const html = renderStatusPage({
      now: generatedNow,
      ledger,
      keep,
      brain: {
        online: state.brainOnline === true,
        mode: state.brainOnline === true ? "online" : state.brainMode,
        downSince: state.downSince,
        lastOkAt: state.lastOkAt,
        error: state.lastError,
      },
      tokenConfigured: tokenState.token !== null,
      tokenPath: tokenState.path,
      port: actualPort,
      version,
    });
    if (setCookie && tokenState.token !== null) {
      res.setHeader("Set-Cookie", tokenCookie(tokenState.token, secureCookie));
    }
    sendHtml(res, 200, html);
  }

  const PWA_SHELL_PATHS = new Set([
    "/chat", "/manifest.webmanifest", "/sw.js", "/icon-192.png", "/icon-512.png",
  ]);

  /** 免鉴权 PWA 外壳命中时返回 true；只发静态 HTML/资源，不带业务数据。 */
  function handlePwaShell(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    tokenState: TokenState,
    secureCookie: boolean,
  ): boolean {
    const path = url.pathname;
    if (!PWA_SHELL_PATHS.has(path)) return false;
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      sendEmpty(res, 405, { Allow: "GET, HEAD" });
      return true;
    }
    if (path !== "/chat") {
      handlePwaAsset(res, path.slice(1));
      return true;
    }
    const chatPath = fileURLToPath(new URL("./chat.html", import.meta.url));
    try {
      const html = readFileSync(chatPath, "utf8");
      // 只有 ?token= 带来的候选确实等于桥 token 才种 Cookie；
      // 否则随便一个 ?token=wrong 就能拿到有效 Cookie（原实现的安全漏洞）。
      const queryToken = url.searchParams.get("token");
      if (queryToken !== null && tokenState.token !== null && tokensEqual(queryToken, tokenState.token)) {
        res.setHeader("Set-Cookie", tokenCookie(tokenState.token, secureCookie));
      }
      sendChatHtml(res, 200, html);
    } catch {
      sendChatHtml(res, 404, "<h1>chat.html not found</h1>");
    }
    return true;
  }

  /** PWA 静态资源：manifest / service worker / 图标。只含外壳，不含业务数据或 token，免鉴权。 */
  function handlePwaAsset(res: ServerResponse, name: string): void {
    const contentTypes: Record<string, string> = {
      "manifest.webmanifest": "application/manifest+json; charset=utf-8",
      "sw.js": "application/javascript; charset=utf-8",
      "icon-192.png": "image/png",
      "icon-512.png": "image/png",
    };
    const ct = contentTypes[name];
    if (ct === undefined) {
      sendJson(res, 404, { ok: false, error: "not_found", message: `没有这个资源：${name}` });
      return;
    }
    try {
      const assetPath = fileURLToPath(new URL(`./${name}`, import.meta.url));
      const bytes = readFileSync(assetPath);
      res.writeHead(200, {
        "Content-Type": ct,
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": name === "sw.js" ? "no-cache" : "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(bytes);
    } catch {
      sendJson(res, 404, { ok: false, error: "asset_missing", message: `资源文件缺失：${name}` });
    }
  }

  function handleArtifact(res: ServerResponse, hash: string): void {
    const hit = readArtifact(paths.ledgerPath, hash);
    if (!hit.found) {
      if (hit.kind === "invalid_hash") {
        sendText(res, 400, hit.reason);
        return;
      }
      if (hit.kind === "ledger_unavailable") {
        sendText(res, 503, hit.reason);
        return;
      }
      const reason = hit.reason.startsWith("已回收") ? hit.reason : `已回收·原因：${hit.reason}`;
      sendText(res, 404, reason);
      return;
    }
    sendText(res, 200, hit.content, {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Artifact-Created-At": hit.createdAt,
    });
  }

  /**
   * GET /api/token —— 聊天页初始化时取桥 token。
   * 前端（chat.html）从一开始就在调这个路由，但服务端一直没实现，导致 token 只能靠
   * localStorage 手填。这里在鉴权通过之后把 token 回给前端，前端才能调 /mcp。
   * token 本来就由 Cookie / ?token= 带进来，回给它不算泄露。
   */
  function handleApiToken(res: ServerResponse, tokenState: TokenState): void {
    sendJson(res, 200, {
      ok: true,
      token: tokenState.token,
      access: access.mode,
      voice: voiceStatus(voice).enabled,
    });
  }

  /** 只留最近 5 份旧 token 备份，别让备份目录越长越乱。 */
  function pruneTokenBackups(): void {
    try {
      const dir = dirname(paths.tokenPath);
      const prefix = `${basename(paths.tokenPath)}.bak-`;
      const olds = readdirSync(dir)
        .filter((name) => name.startsWith(prefix))
        .sort();
      for (const name of olds.slice(0, Math.max(0, olds.length - 5))) {
        unlinkSync(join(dir, name));
      }
    } catch {
      // 清理失败不影响轮换本身。
    }
  }

  /**
   * POST /api/token/rotate —— 换一把桥 token。
   *
   * 旧 token 立刻失效（TokenCache 按 mtime 重读，forwardToGateway 每请求读文件），
   * 等价于把其它设备踢下线：它们下次请求会 401，要重新输入新钥匙。
   * 本设备靠响应体 + Set-Cookie 自动换成新的，不会把自己锁在外面。
   * 旧值备份成 bridge-token.bak-<时间>，留最近 5 份，写坏了能手工还原。
   */
  function handleTokenRotate(res: ServerResponse, secureCookie: boolean): void {
    if (fixedToken !== null) {
      sendJson(res, 400, {
        ok: false,
        error: "fixed_token",
        message: "这个桥用的是注入的固定 token（测试/内嵌），不能轮换",
      });
      return;
    }
    const next = randomBytes(32).toString("hex");
    const stamp = now().toISOString().replace(/[:.]/g, "-");
    const backup = `${paths.tokenPath}.bak-${stamp}`;
    try {
      copyFileSync(paths.tokenPath, backup);
    } catch {
      // 原文件不存在也允许：轮换等价于首次写入。
    }
    const tmp = `${paths.tokenPath}.tmp-${process.pid}`;
    try {
      mkdirSync(dirname(paths.tokenPath), { recursive: true });
      writeFileSync(tmp, `${next}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, paths.tokenPath);
      pruneTokenBackups();
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // 临时文件可能都没建出来。
      }
      sendJson(res, 500, {
        ok: false,
        error: "rotate_failed",
        message: `写新 token 失败：${errorMessage(err)}`,
      });
      return;
    }
    res.setHeader("Set-Cookie", tokenCookie(next, secureCookie));
    sendJson(res, 200, {
      ok: true,
      token: next,
      rotated_at: now().toISOString(),
      backup,
      note: "旧钥匙已失效：其它设备下次请求会 401，要重新输入这把新钥匙；这台设备已经自动换好。",
    });
    logger("[dot-bridge] 桥 token 已轮换：旧 token 立即失效，其它设备被踢");
  }

  /** GET /api/voice/status —— 前端据此决定用上游还是浏览器 Web Speech。 */
  function handleVoiceStatus(res: ServerResponse): void {
    const st = voiceStatus(voice);
    // 注入了上游（测试/内嵌）时按上游接管报，和真 key 的口径一致。
    if (opts.voiceUpstream !== undefined && voice.enabled) {
      st.asr = "upstream";
      st.tts = "upstream";
      st.reason = null;
    } else if (voice.enabled && upstreamVoice !== null) {
      // 没配 key 但本地免费引擎可用（edge-tts + whisper），告诉前端走后端接口。
      st.asr = "local";
      st.tts = "local";
      st.reason = null;
    }
    sendJson(res, 200, {
      ok: true,
      ...st,
      limits: { max_asr_seconds: voice.max_asr_seconds, max_tts_chars: voice.max_tts_chars },
    });
  }

  /** POST /api/voice/transcript —— 浏览器录音（webm/mp4）转文字。 */
  async function handleVoiceTranscript(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const st = voiceStatus(voice);
    if (upstreamVoice === null) {
      sendJson(res, 503, {
        ok: false,
        error: "voice_unavailable",
        reason: st.reason ?? "语音上游不可用，请用浏览器语音输入",
      });
      return;
    }
    let audio: Uint8Array;
    try {
      audio = await readBody(req, 8 * 1024 * 1024);
    } catch (err) {
      const code = err instanceof HttpError ? err.code : "read_failed";
      sendJson(res, 400, { ok: false, error: code, message: `读音频失败：${errorMessage(err)}` });
      return;
    }
    if (audio.byteLength === 0) {
      sendJson(res, 400, { ok: false, error: "empty_audio", message: "音频文件是空的" });
      return;
    }
    const filename = optionalString(
      (req.headers["x-voice-filename"] as string | undefined) ?? undefined,
    ) ?? "voice.webm";
    const contentType = optionalString(
      (req.headers["content-type"] as string | undefined) ?? undefined,
    ) ?? "audio/webm";
    try {
      const text = await upstreamVoice.transcript(audio, filename, contentType);
      sendJson(res, 200, { ok: true, text });
    } catch (err) {
      sendJson(res, 502, {
        ok: false,
        error: "asr_upstream_failed",
        message: `语音识别失败：${errorMessage(err)}`,
      });
    }
  }

  /** POST /api/voice/speech —— 文字转语音，返回 MP3 字节，前端用 <audio> 播。 */
  async function handleVoiceSpeech(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const st = voiceStatus(voice);
    if (upstreamVoice === null) {
      sendJson(res, 503, {
        ok: false,
        error: "voice_unavailable",
        reason: st.reason ?? "语音上游不可用，请用浏览器朗读",
      });
      return;
    }
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof HttpError ? err.code : "bad_json",
        message: `请求体不是合法 JSON：${errorMessage(err)}`,
      });
      return;
    }
    const text = optionalString(bodyRecord(body)["text"]);
    if (text === undefined) {
      sendJson(res, 400, { ok: false, error: "empty_text", message: "缺少 text 字段" });
      return;
    }
    if (text.length > voice.max_tts_chars) {
      sendJson(res, 413, {
        ok: false,
        error: "text_too_long",
        message: `文本 ${text.length} 字，超过上游单次上限 ${voice.max_tts_chars} 字`,
      });
      return;
    }
    voiceLife.notifyTts("start");
    try {
      const result = await upstreamVoice.speak(text);
      res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Content-Length": String(result.bytes.byteLength),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        ...(result.engine === null ? {} : { "X-Voice-Engine": result.engine }),
      });
      res.end(Buffer.from(result.bytes));
    } catch (err) {
      sendJson(res, 502, {
        ok: false,
        error: "tts_upstream_failed",
        message: `语音合成失败：${errorMessage(err)}`,
      });
    } finally {
      voiceLife.notifyTts("end");
    }
  }

  /** /api/voice/* 家族（含唤醒 wake/*）统一小表驱动分发：handleRequest 只留一个 if，复杂度不增反降。 */
  const simpleVoiceRoutes: Record<string, { allow: string; run: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }> = {
    "/api/voice/status": { allow: "GET", run: (_req, res) => handleVoiceStatus(res) },
    "/api/voice/transcript": { allow: "POST", run: handleVoiceTranscript },
    "/api/voice/speech": { allow: "POST", run: handleVoiceSpeech },
  };
  async function tryHandleVoiceFamily(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    method: string,
    url: URL,
  ): Promise<boolean> {
    if (await handleWakeVoiceHttp(req, res, path, method, url.searchParams, voiceLife)) return true;
    const entry = simpleVoiceRoutes[path];
    if (entry === undefined) return false;
    if (method !== entry.allow) {
      sendEmpty(res, 405, { Allow: entry.allow });
      return true;
    }
    await entry.run(req, res);
    return true;
  }

  /** 用户反馈：POST /feedback {"text": "...", "type": "bug|idea|other"} → 记进 feedback.jsonl。 */
  async function handleFeedback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { ok: false, error: "bad_json", message: "请求体不是合法 JSON" });
      return;
    }
    const obj = (body !== null && typeof body === "object" && !Array.isArray(body)) ? body as Record<string, unknown> : {};
    const text = typeof obj["text"] === "string" ? obj["text"].trim() : "";
    const type = typeof obj["type"] === "string" ? obj["type"].trim() : "other";
    if (text === "") {
      sendJson(res, 400, { ok: false, error: "empty_text", message: "反馈内容不能为空" });
      return;
    }
    try {
      const feedbackPath = join(paths.ledgerPath, "..", "..", "feedback.jsonl");
      appendFileSync(feedbackPath, JSON.stringify({ ts: new Date().toISOString(), type, text: text.slice(0, 2000) }) + "\n", "utf8");
      sendJson(res, 200, { ok: true, message: "收到反馈，已记录。谢谢！" });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: "io_error", message: `记反馈失败：${(err as Error).message}` });
    }
  }

  async function handleNotify(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = bodyRecord(await readJsonBody(req));
    const approvalId = optionalString(body.approval_id);
    const directText = optionalString(body.text);

    let notice: ApprovalNotice;
    if (approvalId !== undefined) {
      const row = readApproval(paths.ledgerPath, approvalId);
      if (row === null) {
        sendJson(res, 404, {
          ok: false,
          error: "approval_not_found",
          message: `账本里没有批单 ${approvalId}`,
        });
        return;
      }
      if (row.status !== "pending") {
        sendJson(res, 409, {
          ok: false,
          error: "approval_not_pending",
          message: `批单 ${approvalId} 已经是 ${row.status}，不再发请示卡`,
        });
        return;
      }
      notice = buildApprovalNotice(row);
      if (say !== undefined) {
        // 只改给人看的三行；「请用 ask_user … brain_answer(…)」那条指令逐字保留。
        const parts = splitApprovalText(notice.text);
        const rewritten = await say(parts.display).catch(() => parts.display);
        notice = { ...notice, text: joinApprovalText(rewritten, parts.instruction) };
      }
    } else if (directText !== undefined) {
      notice = {
        approvalId: "(notice)",
        taskId: optionalString(body.task_id) ?? null,
        title: optionalString(body.title) ?? "通知",
        question: directText,
        options: [],
        text: directText,
      };
    } else {
      sendJson(res, 400, {
        ok: false,
        error: "bad_notify",
        message: "要么给 approval_id（从账本渲染请示卡），要么给 text（直接一条通知）",
      });
      return;
    }

    // 老的通知转发通道已下线：只把正文渲染出来给老调用方核对，不产生任何发送。
    sendJson(res, 200, {
      ok: true,
      sent: false,
      retired: true,
      approval_id: approvalId ?? null,
      mode: approvalId === undefined ? "text" : "approval",
      detail: NOTIFY_RETIRED_DETAIL,
      text: notice.text,
    });
  }

  /** 体检结果（P1）：keep.json + 运行期配置错误，翻成网页要的形状。 */
  function currentDoctor(): ReturnType<typeof buildDoctor> {
    const keep = readKeepState(paths.keepPath);
    const raw = keep.raw;
    const overall =
      raw !== null && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>).overall
        : undefined;
    return buildDoctor(keep, state.configError, overall);
  }

  function handleDoctor(res: ServerResponse): void {
    sendJson(res, 200, currentDoctor());
  }

  /** POST /api/fix —— 一键修。执行完必须回读，detail 是回读结果（见 fix.ts）。 */
  async function handleFix(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: "unknown_action", message: `请求体不是合法 JSON：${errorMessage(err)}` });
      return;
    }
    const action = optionalString(bodyRecord(body)["action"]);
    if (action === undefined) {
      sendJson(res, 400, { ok: false, error: "unknown_action", message: "缺 action 字段" });
      return;
    }
    const result = await runFixAction(action, fixEnv);
    if (result.ok) {
      sendJson(res, 200, { ok: true, detail: result.detail });
      return;
    }
    sendJson(res, result.error === "unknown_action" ? 400 : 502, {
      ok: false,
      error: result.error,
      message: result.message,
    });
  }

  /** GET /api/diagnostics —— 已脱敏的纯文本，能直接贴聊天。 */
  function handleDiagnostics(res: ServerResponse, tokenState: TokenState): void {
    const notifyPath =
      opts.notifyErrorLogPath === undefined
        ? join(paths.dotDir, DEFAULT_NOTIFY_ERROR_PATH)
        : opts.notifyErrorLogPath;
    const text = buildDiagnostics({
      version,
      now: now(),
      doctor: currentDoctor(),
      ledgerPath: paths.ledgerPath,
      bridgeError: state.lastError,
      notifyErrorPath: notifyPath ?? "",
      secrets: [tokenState.token, currentGatewayToken()].filter(
        (value): value is string => typeof value === "string" && value !== "",
      ),
    });
    sendJson(res, 200, { ok: true, text });
  }

  function handleApprovals(res: ServerResponse): void {
    const result = listApprovals(paths.ledgerPath, now(), approvalsTtlMs);
    if (!result.ok) {
      sendJson(res, 503, { ok: false, error: "ledger_unavailable", message: result.error });
      return;
    }
    sendJson(res, 200, { ok: true, items: result.items });
  }

  function parseDecidedBy(value: unknown): DecidedBy {
    const text = optionalString(value);
    return text !== undefined && ["dsbot", "feishu", "cli", "system"].includes(text)
      ? (text as DecidedBy)
      : "dsbot";
  }

  type ApprovalRowLocal = NonNullable<ReturnType<typeof getApproval>>;
  type ForwardClassification = { ok: true; kind: ForwardKind } | { ok: false };

  /** 严格读账本：打不开就抛，交给调用方回 503，不能把「忙」说成「没有这张卡」。 */
  function readApprovalById(id: string): ReturnType<typeof getApproval> {
    // busy 等待和 answerApproval 一样是 3 秒：分类多读两次，不能比原来更容易失败。
    const db = openLedger(paths.ledgerPath, { readOnly: true, createDir: false, busyTimeoutMs: 3000 });
    try {
      return getApproval(db, id);
    } finally {
      try { db.close(); } catch { /* 关不上不影响 */ }
    }
  }

  function classifyForward(approval: ApprovalRowLocal): ForwardClassification {
    let db: ReturnType<typeof openLedger> | null = null;
    try {
      db = openLedger(paths.ledgerPath, { readOnly: true, createDir: false, busyTimeoutMs: 3000 });
      return { ok: true, kind: classifyForwardApproval(db, approval) };
    } catch (err) {
      logger(`[dot-bridge] 审批 ${approval.id} 分类失败（不落账，回 503）：${errorMessage(err)}`);
      return { ok: false };
    } finally {
      try { db?.close(); } catch { /* 关不上不影响 */ }
    }
  }

  function recordDecisionIfNeeded(
    result: { record?: { answer: "agree" | "reject"; decidedBy: DecidedBy } },
    approval: NonNullable<ReturnType<typeof readApprovalById>>,
  ): void {
    if (result.record === undefined) return;
    try {
      const db = openLedger(paths.ledgerPath, { readOnly: false, busyTimeoutMs: 3000 });
      try {
        recordForwardDecision(db, approval, result.record.answer, result.record.decidedBy);
      } finally {
        try { db.close(); } catch { /* 关不上就算了 */ }
      }
    } catch (err) {
      logger(`[dot-bridge] 审批 ${approval.id} 的 decisions 追溯行没写成：${errorMessage(err)}`);
    }
  }

  function patchIdOf(approval: NonNullable<ReturnType<typeof readApprovalById>>): string {
    try {
      const parsed: unknown = JSON.parse(approval.detail_json ?? "{}");
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const value = (parsed as Record<string, unknown>)["patch_id"];
        if (typeof value === "string" && value.trim() !== "") return value.trim();
      }
    } catch { /* detail 坏了就没有 patch_id */ }
    return "";
  }

  function deployOf(patchId: string): { type: "self_deploy_done" | "self_deploy_failed"; reason: string } | null {
    let db: ReturnType<typeof openLedger> | null = null;
    try {
      db = openLedger(paths.ledgerPath, { readOnly: true, createDir: false, busyTimeoutMs: 2000 });
      const rows = db
        .prepare("SELECT type, payload_json FROM events WHERE type IN ('self_deploy_done','self_deploy_failed') ORDER BY seq DESC LIMIT 20")
        .all() as Array<{ type?: string; payload_json?: string }>;
      for (const row of rows) {
        if (row.type !== "self_deploy_done" && row.type !== "self_deploy_failed") continue;
        try {
          const parsed: unknown = JSON.parse(row.payload_json ?? "{}");
          const rec = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : {};
          if (rec["patch_id"] !== patchId) continue;
          return {
            type: row.type,
            reason: typeof rec["reason"] === "string" && rec["reason"].trim() !== "" ? rec["reason"] : "账本没写原因",
          };
        } catch { /* 单条坏 JSON 跳过 */ }
      }
    } catch { /* 账本读不到就按没有事件处理 */ }
    finally {
      try { db?.close(); } catch { /* 关不上不影响 */ }
    }
    return null;
  }

  function deployText(
    patchId: string,
    missing = "已批准，没拿到上机结果，去账本核对",
  ): string {
    const event = patchId === "" ? null : deployOf(patchId);
    if (event === null) return missing;
    return event.type === "self_deploy_failed"
      ? `补丁上机失败：${event.reason}`
      : `补丁上机成功：${event.reason}`;
  }

  async function runForward(
    approval: NonNullable<ReturnType<typeof readApprovalById>>,
    kind: ForwardKind,
    answer: "agree" | "reject",
    decidedBy: DecidedBy,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const decision = answer === "agree" ? "approved" : "rejected";
    try {
      const response = await (opts.decideForward as DecideForward)({ id: approval.id, decision, decidedBy });
      const result = mapForwardResponse({ response, approval, decision, decidedBy });
      recordDecisionIfNeeded(result, approval);
      return { status: result.status, body: result.body };
    } catch (err) {
      // 传输异常先读账本：已落账就按账本回，不许说「没生效」。
      const row = readApprovalById(approval.id);
      if (row !== null && row.status !== "pending") {
        const result = responseFromApprovalRow(row, `网关没回成（${errorMessage(err)}），账本已有结论`, decidedBy);
        recordDecisionIfNeeded(result, approval);
        return result;
      }
      const title = approval.title;
      if (kind === "agenda_create") {
        return { status: 503, body: { ok: false, error: "gateway_unreachable", message: `网关没起：${errorMessage(err)}`, title } };
      }
      return {
        status: 503,
        body: {
          ok: false,
          error: "gateway_unreachable",
          message: "网关没起，这个批准没有生效，等网关起来再点一次",
          title,
        },
      };
    }
  }

  function sendResult(res: ServerResponse, result: { status: number; body: Record<string, unknown> }): void {
    sendJson(res, result.status, result.body);
  }

  async function answerLocally(
    id: string,
    answer: "agree" | "reject",
    decidedBy: DecidedBy,
    res: ServerResponse,
    fallback = false,
  ): Promise<void> {
    const result = answerApproval(paths.ledgerPath, id, answer, now(), approvalsTtlMs, decidedBy);
    if (result.ok) {
      try {
        const db = openLedger(paths.ledgerPath, { readOnly: false, busyTimeoutMs: 3000 });
        try {
          const resume = resumeAfterDecision(db, id);
          if (resume.action !== "left") logger(`[dot-bridge] 审批 ${id} 收口：${resume.detail}`);
        } finally {
          try { db.close(); } catch { /* 关不上就算了 */ }
        }
      } catch (err) {
        logger(`[dot-bridge] 审批 ${id} 收口失败（派发器下一轮补偿）：${errorMessage(err)}`);
      }
      // 审批决定是 dot-bridge 进程写的账本：用 wake 文件叫醒网关里的派发器，不等 5s 轮询。
      signalDispatcherWake(paths.ledgerPath);
      sendJson(res, 200, {
        ok: true,
        decision: result.decision,
        title: result.title ?? "",
        ...(fallback ? { fallback: true } : {}),
      });
      return;
    }
    sendJson(res, result.status, { ok: false, error: result.error, message: result.message, title: result.title ?? "" });
  }

  async function pushForwardOutcome(
    approval: NonNullable<ReturnType<typeof readApprovalById>>,
    result: { status: number; body: Record<string, unknown> },
    patchId: string,
  ): Promise<void> {
    if (pushSender === null) return;
    const body = result.body;
    const message = typeof body["message"] === "string" ? body["message"] : "";
    const error = typeof body["error"] === "string" ? body["error"] : "";
    let text: string;
    // 第一张卡（提案 → 补丁）的结果：生成成功 ≠ 已上机，后面还有一张上机确认卡。
    if (error === "patch_failed") text = `这条建议没能变成补丁：${message}`;
    else if (body["patch_ready"] === true) text = `你同意的那条建议已经写成补丁并通过测试，还没上机。稍后会再发一张上机确认卡，点了才会真正生效。`;
    else if (error === "deploy_failed") text = `补丁上机失败：${message}`;
    else if (body["deployed"] === true) text = deployText(patchId);
    else if (error === "already_decided") text = `这张单已经处理过了：${message}`;
    else if (error === "gateway_unreachable" || error === "gateway_error") {
      const row = readApprovalById(approval.id);
      text = row === null || row.status === "pending"
        ? "网关没起，这个批准没生效，请再点一次"
        : deployText(patchId);
    } else if (body["ok"] === true && body["decision"] === "agree") {
      text = deployText(patchId);
    } else {
      text = `审批结果未知：${message || `HTTP ${result.status}`}`;
    }
    try {
      await pushSender(text);
    } catch (err) {
      logger(`[dot-bridge] 审批 ${approval.id} 的结果推送失败：${errorMessage(err)}`);
    }
  }

  async function handleApprovalAnswer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: "bad_answer", message: `请求体不是合法 JSON：${errorMessage(err)}` });
      return;
    }
    const rec = bodyRecord(body);
    const id = optionalString(rec["id"]);
    const answerRaw = optionalString(rec["answer"]);
    if (id === undefined || (answerRaw !== "agree" && answerRaw !== "reject")) {
      sendJson(res, 400, {
        ok: false,
        error: "bad_answer",
        message: "要 { id, answer }，answer 只能是 agree 或 reject",
      });
      return;
    }
    const answer = answerRaw;
    const decidedBy = parseDecidedBy(rec["by"] ?? rec["decided_by"]);
    let approval: ApprovalRowLocal | null;
    try {
      approval = readApprovalById(id);
    } catch (err) {
      sendJson(res, 503, { ok: false, error: "ledger_unavailable", message: `账本读不了：${errorMessage(err)}` });
      return;
    }
    if (approval === null) {
      sendJson(res, 404, { ok: false, error: "not_found", message: `账本里没有批单 ${id}` });
      return;
    }

    // 没注入 decideForward 时完全走老路径；注入时分类失败一律 503，不落本地账。
    let kind: ForwardKind = null;
    if (opts.decideForward !== undefined) {
      const classified = classifyForward(approval);
      if (!classified.ok) {
        sendJson(res, 503, { ok: false, error: "classification_failed", message: "账本读不了，批单没能分类，先没有动账" });
        return;
      }
      kind = classified.kind;
    }
    if (kind !== null) {
      if (!approvalForward.enabled) {
        sendJson(res, 503, {
          ok: false,
          error: "approval_forward_disabled",
          message: `${forwardDisabledMessage()}，这个批准没有生效`,
          title: approval.title,
        });
        return;
      }
      if (approval.status !== "pending") {
        const stored = responseFromApprovalRow(approval, undefined, decidedBy);
        recordDecisionIfNeeded(stored, approval);
        sendResult(res, stored);
        return;
      }
      const patchId = patchIdOf(approval);
      // 慢路径（先回执、后台等网关、结果再推）：上机卡，以及第一张提案卡。
      // 提案卡点了同意后网关要调模型 + 跑全量测试才出补丁，等不起；原来它走快路径，
      // 网关立即回 null、后台悄悄生成，用户点了同意什么反馈都没有（2026-12-15 真机）。
      const isSlowSelfCard = kind === "self_patch" || kind === "self_proposal";
      if (isSlowSelfCard && answer === "agree" && pushSender !== null) {
        sendJson(res, 200, { ok: true, decision: "agree", pending: true, title: approval.title });
        void (async () => {
          const result = await runForward(approval, kind, answer, decidedBy);
          await pushForwardOutcome(approval, result, patchId);
        })().catch((err) => logger(`[dot-bridge] 审批 ${id} 后台转发异常：${errorMessage(err)}`));
        return;
      }
      const result = await runForward(approval, kind, answer, decidedBy);
      // 5xx：自我优化卡不回落；agenda 卡库里仍 pending 才回落本地。
      if (result.status >= 500 && kind === "agenda_create") {
        let row: ApprovalRowLocal | null = null;
        try { row = readApprovalById(id); } catch { /* 读不到就不冒然本地落账 */ }
        if (row !== null && row.status === "pending") {
          await answerLocally(id, answer, decidedBy, res, true);
          return;
        }
      }
      sendResult(res, result);
      return;
    }

    await answerLocally(id, answer, decidedBy, res);
  }

  async function answerLinkLocally(
    res: ServerResponse,
    approvalId: string,
    decision: "agree" | "reject",
  ): Promise<void> {
    const result = answerApproval(paths.ledgerPath, approvalId, decision, now(), approvalsTtlMs, "feishu");
    if (result.ok) {
      try {
        const db = openLedger(paths.ledgerPath, { readOnly: false, busyTimeoutMs: 3000 });
        try {
          const resume = resumeAfterDecision(db, approvalId);
          if (resume.action !== "left") logger(`[dot-bridge] 审批 ${approvalId}（点链接）收口：${resume.detail}`);
        } finally {
          try { db.close(); } catch { /* 进程退出会释放 */ }
        }
      } catch (err) {
        logger(`[dot-bridge] 审批 ${approvalId}（点链接）收口失败（派发器下一轮补偿）：${errorMessage(err)}`);
      }
      signalDispatcherWake(paths.ledgerPath);
      sendHtml(res, 200, approvalResultHtml({
        ok: true,
        title: decision === "agree" ? "已同意" : "已拒绝",
        detail: decision === "agree"
          ? "Charlie 接着往下做了，做完会再推给你一条结果。"
          : "这一步不会执行。任务会停下或按别的做法继续。",
      }));
      return;
    }
    const already = result.error === "already_decided";
    sendHtml(
      res,
      already ? 200 : result.status,
      approvalResultHtml({
        ok: already,
        title: already ? "已经处理过了" : "没能记下",
        detail: already ? "这张单之前已经批过或拒过，不会重复记账。" : result.message,
      }),
    );
  }

  /**
   * 一键批准链接：GET /a/<批单号>?d=agree|reject&e=<过期秒>&s=<HMAC>。
   * 签名过了才落结论，落完跳一个一句人话的结果页。重复点是幂等的。
   */
  async function handleApprovalLink(
    res: ServerResponse,
    approvalId: string,
    url: URL,
    tokenState: TokenState,
  ): Promise<void> {
    const verdict = verifyApprovalLink({
      approvalId,
      decision: url.searchParams.get("d"),
      exp: url.searchParams.get("e"),
      sig: url.searchParams.get("s"),
      secret: tokenState.token,
      now: now(),
    });
    if (!verdict.ok) {
      const why =
        verdict.reason === "expired"
          ? "这个链接已经过期了。回一句「有什么要批的」重发一张新卡。"
          : "这个链接已经失效（桥 token 换过）。回一句「有什么要批的」重发一张新卡。";
      sendHtml(res, verdict.reason === "expired" ? 410 : 403, approvalResultHtml({ ok: false, title: "链接不能用了", detail: why }));
      return;
    }
    let linkedApproval: ApprovalRowLocal | null;
    try {
      linkedApproval = readApprovalById(approvalId);
    } catch (err) {
      sendHtml(res, 503, approvalResultHtml({ ok: false, title: "没记上", detail: `账本读不了：${errorMessage(err)}` }));
      return;
    }
    let linkKind: ForwardKind = null;
    if (linkedApproval !== null && opts.decideForward !== undefined) {
      const classified = classifyForward(linkedApproval);
      if (!classified.ok) {
        sendHtml(res, 503, approvalResultHtml({ ok: false, title: "没记上", detail: "账本读不了，批单没能分类，先没有动账" }));
        return;
      }
      linkKind = classified.kind;
    }
    if (linkKind !== null && linkedApproval !== null) {
      if (!approvalForward.enabled) {
        sendHtml(res, 503, approvalResultHtml({ ok: false, title: "审批转发已禁用", detail: `${forwardDisabledMessage()}，这个批准没有生效` }));
        return;
      }
      if (linkedApproval.status !== "pending") {
        const stored = responseFromApprovalRow(linkedApproval, undefined, "feishu");
        recordDecisionIfNeeded(stored, linkedApproval);
        // 只有账本里真有一条同意/拒绝/过期的结论才写「已同意/已拒绝/已过期」；
        // 已撤销、已执行这类没有结论可认的，一律写「已经处理过了」，不许显示成已同意。
        const settled = stored.body["ok"] === true;
        const decision = stored.body["decision"];
        sendHtml(res, 200, approvalResultHtml({
          ok: settled,
          title: !settled
            ? "已经处理过了"
            : decision === "reject"
              ? "已拒绝"
              : decision === "expired"
                ? "已过期"
                : "已同意",
          detail: settled ? "账本里已经有结论，不会重复记账。" : String(stored.body["message"] ?? "账本里已经有结论，不会重复记账。"),
        }));
        return;
      }
      const decision = verdict.decision === "agree" ? "agree" : "reject";
      const patchId = patchIdOf(linkedApproval);
      if (linkKind === "self_patch" && decision === "agree" && patchId !== "" && pushSender !== null) {
        sendHtml(res, 200, approvalResultHtml({ ok: true, title: "已提交，网关正在处理", detail: "有结果会再告诉你。" }));
        void (async () => {
          const result = await runForward(linkedApproval, linkKind, decision, "feishu");
          await pushForwardOutcome(linkedApproval, result, patchId);
        })().catch((err) => logger(`[dot-bridge] 审批 ${approvalId}（链接）后台转发异常：${errorMessage(err)}`));
        return;
      }
      const result = await runForward(linkedApproval, linkKind, decision, "feishu");
      if (result.status >= 500 && linkKind === "agenda_create") {
        let row: ApprovalRowLocal | null = null;
        try { row = readApprovalById(approvalId); } catch { /* 读不到就不冒然本地落账 */ }
        if (row !== null && row.status === "pending") {
          await answerLinkLocally(res, approvalId, decision);
          return;
        }
      }
      const body = result.body;
      if (body["ok"] === true) {
        sendHtml(res, 200, approvalResultHtml({
          ok: true,
          title: body["deployed"] === true ? "已同意，补丁已上机" : decision === "agree" ? "已同意" : "已拒绝",
          detail: body["deployed"] === true ? "补丁已上机，结果会推给你。" : "账本已经记下了，结果会推给你。",
        }));
        return;
      }
      sendHtml(res, result.status, approvalResultHtml({
        ok: false,
        title: body["error"] === "deploy_failed" ? "上机失败" : "没能记下",
        detail: String(body["message"] ?? "网关没回成"),
      }));
      return;
    }
    await answerLinkLocally(res, approvalId, verdict.decision);
  }

  /** POST /api/approvals/resend：把未过期、任务未终态的请示卡重发到配置私聊。 */
  async function handleApprovalResend(res: ServerResponse): Promise<void> {
    if (appBotSender === null) {
      sendJson(res, 503, { ok: false, error: "push_not_ready", message: "推送没开，发不出来" });
      return;
    }
    const result = listApprovals(paths.ledgerPath, now(), approvalsTtlMs);
    if (!result.ok) {
      sendJson(res, 503, { ok: false, error: "ledger_unavailable", message: result.error });
      return;
    }
    let db: ReturnType<typeof openLedger> | null = null;
    const candidates: ReturnType<typeof listApprovals>["items"] = [];
    try {
      db = openLedger(paths.ledgerPath, { readOnly: true, createDir: false, busyTimeoutMs: 2000 });
      for (const item of result.items) {
        if (item.expired) continue;
        if (item.taskId !== null && item.taskId !== "") {
          const task = db.prepare("SELECT state FROM tasks WHERE id = ?").get(item.taskId) as { state?: string } | undefined;
          if (task !== undefined && ["done", "failed", "cancelled"].includes(String(task.state))) continue;
        }
        candidates.push(item);
        if (candidates.length >= 10) break;
      }
    } catch (err) {
      sendJson(res, 503, { ok: false, error: "ledger_unavailable", message: errorMessage(err) });
      return;
    } finally {
      try { db?.close(); } catch { /* 关不上不影响 */ }
    }
    if (candidates.length === 0) {
      sendJson(res, 200, { ok: true, sent: 0 });
      return;
    }
    let sent = 0;
    for (const item of candidates) {
      const cardWhat = item.taskId === null || item.taskId === ""
        ? item.title
        : `${item.title} #${shortTaskId(item.taskId)}`;
      const card = buildApprovalCard({
        approvalId: item.id,
        tier: item.tier,
        summary: item.summary,
        what: cardWhat,
        ...(item.proposal === null ? {} : { proposal: item.proposal }),
      });
      const r = await appBotSender(`想请你点头：${item.title}`, card);
      if (r.ok) {
        sent += 1;
        markApprovalSent?.(`approval:${item.id}`);
      }
    }
    if (sent === 0) {
      sendJson(res, 503, { ok: false, error: "send_failed", message: "推送没开，发不出来" });
      return;
    }
    sendJson(res, 200, { ok: true, sent });
  }

  async function handleShortcutAsk(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw: unknown;
    try {
      raw = await readJsonBody(req, 16_384);
    } catch (err) {
      if (err instanceof HttpError && err.code === "bad_json") {
        const msg = "请求体不是合法 JSON";
        sendJson(res, 400, { ok: false, error: "bad_json", message: msg, text: msg, spoken: msg, task_id: null });
        return;
      }
      throw err;
    }
    const parsed = parseShortcutAsk(raw);
    if (!parsed.ok) {
      sendJson(res, 400, parsed.response);
      return;
    }
    const gateway = await gatewayJson("/v2/messages", buildShortcutGatewayBody(parsed.value));
    const mapped = mapShortcutAskResponse(gateway.status, gateway.body);
    sendJson(res, mapped.status, mapped.body);
  }

  async function handleShortcutStatus(
    req: IncomingMessage,
    res: ServerResponse,
    tokenState: TokenState,
  ): Promise<void> {
    if (tokenState.token === null) {
      rejectLockedDown(res, tokenState);
      return;
    }
    const rawTaskId = parseShortcutStatusTaskId(parseRequestUrl(req).searchParams.get("task_id"));
    if (rawTaskId === "__too_long__") {
      const msg = "task_id 过长";
      sendJson(res, 400, { ok: false, error: "bad_task_id", message: msg, text: msg, spoken: msg, task_id: null });
      return;
    }
    const result = await callBrainTool(
      "brain_status",
      rawTaskId === null ? {} : { task_id: rawTaskId },
      toolContext(tokenState.token),
    );
    const raw = result.content[0]?.type === "text" ? result.content[0].text : "";
    const spoken = formatShortcutStatus(raw, rawTaskId ?? undefined);
    if (result.isError === true) {
      sendJson(res, 502, { ok: false, error: "brain_status_failed", message: spoken, text: spoken, spoken, task_id: null });
      return;
    }
    sendText(res, 200, spoken);
  }

  /** 快捷指令路由在鉴权门之后注册；鉴权完全复用上面的 token 校验。 */
  async function handleShortcutRoute(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    method: string,
    tokenState: TokenState,
  ): Promise<boolean> {
    if (path === "/api/shortcut/ask") {
      if (method !== "POST") {
        sendEmpty(res, 405, { Allow: "POST" });
        return true;
      }
      await handleShortcutAsk(req, res);
      return true;
    }
    if (path === "/api/shortcut/status") {
      if (method !== "GET") {
        sendEmpty(res, 405, { Allow: "GET" });
        return true;
      }
      await handleShortcutStatus(req, res, tokenState);
      return true;
    }
    return false;
  }

  async function handleMcp(
    req: IncomingMessage,
    res: ServerResponse,
    tokenState: TokenState,
  ): Promise<void> {
    const method = req.method ?? "GET";
    if (method !== "POST") {
      sendEmpty(res, method === "DELETE" ? 204 : 405, { Allow: "POST, DELETE" });
      return;
    }
    if (tokenState.token === null) {
      rejectLockedDown(res, tokenState);
      return;
    }
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof HttpError && err.code === "body_too_large") {
        sendJson(res, 413, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: `请求体过大：${err.message}` },
        });
        return;
      }
      if (err instanceof HttpError && err.code === "bad_json") {
        sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      throw err;
    }

    const ctx: McpContext = { tools: toolContext(tokenState.token), version };
    const payload = await handleMcpBody(body, ctx);
    if (payload.body === null) {
      sendEmpty(res, 202);
      return;
    }
    const headers: Record<string, string> = { "MCP-Protocol-Version": LATEST_PROTOCOL_VERSION };
    if (isInitializeRequest(body)) headers["Mcp-Session-Id"] = randomUUID();
    sendJson(res, payload.status, payload.body, headers);
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { ok: false, error: err.code, message: err.message });
        return;
      }
      logger(`[dot-bridge] 未处理错误：${errorMessage(err)}`);
      sendJson(res, 500, { ok: false, error: "internal_error", message: errorMessage(err) });
    });
  });

  // ESP32 语音肢体（xiaozhi 协议）的 WebSocket：透传给本机 Python sidecar（18801）。
  // OTA 由下面的 /xz 路由直接回；只有 Opus 编解码/VAD/调语音接口在 Python 里做。
  const xiaozhiLimbPort = Number(process.env.DOT_XIAOZHI_LIMB_PORT || 18801);
  server.on("upgrade", (req, socket, head) => {
    try {
      const url = parseRequestUrl(req);
      const p = url.pathname;
      const isXz = p === XIAOZHI_WS_PATH || p === `${XIAOZHI_WS_PATH}/` || p === `/dot${XIAOZHI_WS_PATH}` || p === `/dot${XIAOZHI_WS_PATH}/`;
      if (!isXz || !isAddressAllowed(req.socket.remoteAddress ?? undefined, access)) {
        socket.destroy();
        return;
      }
      const upstream = netConnect(xiaozhiLimbPort, "127.0.0.1", () => {
        const outPath = p.startsWith("/dot") ? `${p.slice(4) || "/"}${url.search}` : `${url.pathname}${url.search}`;
        let raw = `${req.method ?? "GET"} ${outPath} HTTP/1.1\r\n`;
        for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
          raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
        }
        raw += "\r\n";
        upstream.write(raw);
        if (head.length > 0) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      upstream.on("error", (err) => {
        logger(`[dot-bridge] ESP32 语音肢体未就绪（127.0.0.1:${xiaozhiLimbPort}）：${errorMessage(err)}`);
        socket.destroy();
      });
      socket.on("error", () => upstream.destroy());
    } catch {
      socket.destroy();
    }
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAddressAllowed(req.socket.remoteAddress ?? undefined, access)) {
      sendJson(res, 403, {
        ok: false,
        error: "access_denied",
        message: `来源 ${req.socket.remoteAddress ?? "未知"} 不在允许的接入范围内（${accessDescription(access)}）`,
      });
      return;
    }
    const url = parseRequestUrl(req);
    const path = url.pathname;
    const method = req.method ?? "GET";
    const tokenState = currentToken();
    const presented = tokenFromRequest(req, url);
    const healthAuthenticated = tokenState.token !== null && tokensEqual(presented, tokenState.token);

    if (path === "/health") {
      // 健康检查保持免鉴权可用（relay/手机探活），但明细只在 token 有效时给。
      const keep = readKeepState(paths.keepPath);
      handleHealth(res, tokenState, diskAdmission(keep, minFreeMb), healthAuthenticated);
      return;
    }
    if (path === "/favicon.ico") {
      sendEmpty(res, 204);
      return;
    }

    // 一键批准链接（2026-12-09）：免 token，靠 HMAC 签名授权「这一张单的这一个决定」。
    // 必须放在 token 校验之前——手机上点链接时带不了桥 token。签名用桥 token 算，
    // 桥 token 轮换后旧链接自动失效。
    const linkMatch = /^\/a\/([^/]+)$/.exec(path);
    if (linkMatch !== null) {
      if (method !== "GET") {
        sendEmpty(res, 405, { Allow: "GET" });
        return;
      }
      let id: string;
      try {
        id = decodeURIComponent(linkMatch[1] ?? "");
      } catch {
        sendHtml(res, 400, approvalResultHtml({ ok: false, title: "链接打不开", detail: "批单号解码失败。" }));
        return;
      }
      await handleApprovalLink(res, id, url, tokenState);
      return;
    }

    // PC2 局域网代理心跳：经公网 relay 打过来（Caddy 剥掉 /dot 后是 /xiaozhi/lan-heartbeat），
    // 用 LAN token 鉴权、不依赖桥 token。成功只写运行态时间戳文件（不落 token）。
    if (path === XIAOZHI_LAN_HEARTBEAT_PATH || path === `/dot${XIAOZHI_LAN_HEARTBEAT_PATH}`) {
      if (method !== "POST") {
        sendEmpty(res, 405, { Allow: "POST" });
        return;
      }
      req.resume();
      const expected = readXiaozhiLanToken(dotCfg.xiaozhi.lan_token_file);
      const candidate = xiaozhiLanHeartbeatTokenFromRequest(req);
      if (expected === null || !tokensEqual(candidate, expected)) {
        const nowMs = now().getTime();
        if (nowMs - lastLanHeartbeatRejectLogMs >= 60_000) {
          lastLanHeartbeatRejectLogMs = nowMs;
          logger("[dot-bridge] 局域网心跳被拒：LAN token 缺失或不对");
        }
        sendJson(
          res,
          401,
          { ok: false, error: "unauthorized", message: "缺 LAN token 或 token 不对" },
          { "WWW-Authenticate": 'Bearer realm="xiaozhi-lan"' },
        );
        return;
      }
      try {
        const heartbeatFile = resolveXiaozhiLanHeartbeatFile(
          dotCfg.xiaozhi.lan_heartbeat_file,
          paths.dotDir,
        );
        const heartbeat = writeXiaozhiLanHeartbeat(heartbeatFile, now());
        sendJson(res, 200, { ok: true, updated_at: heartbeat.updatedAt });
      } catch (err) {
        logger(`[dot-bridge] 局域网心跳写盘失败：${errorMessage(err)}`);
        sendJson(res, 500, { ok: false, error: "xiaozhi_heartbeat_failed", message: "心跳写盘失败" });
      }
      return;
    }

    // ESP32（xiaozhi 固件）OTA：设备开机来取 WebSocket 地址，固件不带桥 token，免鉴权。
    // 公网入口是 https://relay.sxliuyu.bond/dot/xz（Caddy 剥掉 /dot 后到这里是 /xz）。
    if (path === "/xz" || path === "/xiaozhi/ota") {
      if (method !== "GET" && method !== "POST") {
        sendEmpty(res, 405, { Allow: "GET, POST" });
        return;
      }
      if (method === "POST") req.resume(); // 设备会上报自身信息，读掉避免连接挂住
      const host = typeof req.headers.host === "string" ? req.headers.host : "";
      const deviceHeader = req.headers["device-id"];
      const requestDeviceId = Array.isArray(deviceHeader) ? deviceHeader[0] : deviceHeader;
      try {
        const target = resolveXiaozhiOtaTarget({
          publicLinkBase: dotCfg.notify.approval_link_base,
          publicToken: readOrCreateXiaozhiToken(paths.dotDir),
          lanBaseUrl: dotCfg.xiaozhi.lan_base_url,
          lanTokenFile: dotCfg.xiaozhi.lan_token_file,
          deviceId: dotCfg.xiaozhi.device_id,
          requestDeviceId,
          lanHeartbeatFile: resolveXiaozhiLanHeartbeatFile(
            dotCfg.xiaozhi.lan_heartbeat_file,
            paths.dotDir,
          ),
          lanHeartbeatMaxAgeSec: dotCfg.xiaozhi.lan_heartbeat_max_age_sec,
          nowMs: now().getTime(),
        });
        const body = buildXiaozhiOtaResponse({
          linkBase: target.linkBase,
          host,
          token: target.token,
          now: now(),
        });
        if (target.lan) {
          // 只记基地址，token 不进日志。
          logger(`[dot-bridge] ESP32 OTA 下发局域网入口：${dotCfg.xiaozhi.lan_base_url}`);
        } else if (
          target.fallbackReason === "heartbeat_missing" ||
          target.fallbackReason === "heartbeat_stale"
        ) {
          logger(
            `[dot-bridge] ESP32 OTA 回落公网：局域网心跳${target.fallbackReason === "heartbeat_missing" ? "缺失/格式坏" : "已过期"}`,
          );
        }
        sendJson(res, 200, body);
      } catch (err) {
        logger(`[dot-bridge] ESP32 OTA 生成失败：${errorMessage(err)}`);
        sendJson(res, 500, { ok: false, error: "xiaozhi_ota_failed", message: "OTA 配置生成失败" });
      }
      return;
    }

    // PWA 外壳（/chat 与静态资源）：只含静态 HTML/CSS/JS，不返回任何业务数据或 token。
    // iOS 主屏 Web App 与 Safari 的存储分区隔离，装上主屏后 start_url 不带 token；
    // 免鉴权返回壳，前端再展示登录页并把 token 存进自己的 localStorage（T1）。
    // /api/*、/mcp、/bridge/*、/artifact/*、/ 一律仍在下面的鉴权门之后。
    const secureCookie = isSecureTokenRequest(req);
    if (handlePwaShell(req, res, url, tokenState, secureCookie)) return;

    if (tokenState.token === null) {
      rejectLockedDown(res, tokenState);
      return;
    }

    if (!tokensEqual(presented, tokenState.token)) {
      sendJson(
        res,
        401,
        {
          ok: false,
          error: "unauthorized",
          message: "缺桥 token 或 token 不对（x-dot-bridge-token / Authorization: Bearer / ?token=）",
        },
        { "WWW-Authenticate": 'Bearer realm="dot-bridge"' },
      );
      return;
    }

    if (path === "/api/doctor") {
      if (method !== "GET") {
        sendEmpty(res, 405, { Allow: "GET" });
        return;
      }
      handleDoctor(res);
      return;
    }

    if (path === "/api/fix") {
      if (method !== "POST") {
        sendEmpty(res, 405, { Allow: "POST" });
        return;
      }
      await handleFix(req, res);
      return;
    }

    if (path === "/api/diagnostics") {
      if (method !== "GET") {
        sendEmpty(res, 405, { Allow: "GET" });
        return;
      }
      handleDiagnostics(res, tokenState);
      return;
    }

    if (path === "/api/approvals") {
      if (method !== "GET") {
        sendEmpty(res, 405, { Allow: "GET" });
        return;
      }
      handleApprovals(res);
      return;
    }

    if (path === "/api/approvals/answer") {
      if (method !== "POST") {
        sendEmpty(res, 405, { Allow: "POST" });
        return;
      }
      await handleApprovalAnswer(req, res);
      return;
    }

    if (path === "/api/approvals/resend") {
      if (method !== "POST") {
        sendEmpty(res, 405, { Allow: "POST" });
        return;
      }
      await handleApprovalResend(res);
      return;
    }

    if (path === "/api/token/rotate") {
      if (method !== "POST") {
        sendEmpty(res, 405, { Allow: "POST" });
        return;
      }
      handleTokenRotate(res, secureCookie);
      return;
    }

    if (path === "/api/token") {
      if (method !== "GET") {
        sendEmpty(res, 405, { Allow: "GET" });
        return;
      }
      handleApiToken(res, tokenState);
      return;
    }

    if (path === "/api/shortcut/ask" || path === "/api/shortcut/status") {
      if (await handleShortcutRoute(req, res, path, method, tokenState)) return;
    }

    // PWA 外壳资源已在鉴权门之前处理（见上方）。

    if (await tryHandleVoiceFamily(req, res, path, method, url)) return;

    if (path === "/mcp") {
      await handleMcp(req, res, tokenState);
      return;
    }

    if (path === "/notify") {
      if (method !== "POST") {
        sendEmpty(res, 405, { Allow: "POST" });
        return;
      }
      await handleNotify(req, res);
      return;
    }

    if (path === "/feedback") {
      if (method !== "POST") {
        sendEmpty(res, 405, { Allow: "POST" });
        return;
      }
      await handleFeedback(req, res);
      return;
    }

    if (path === "/") {
      if (method !== "GET" && method !== "HEAD") {
        sendEmpty(res, 405, { Allow: "GET" });
        return;
      }
      const cameFromQuery = url.searchParams.get("token") !== null && healthAuthenticated;
      await handleStatusPage(res, tokenState, cameFromQuery, secureCookie);
      return;
    }

    // /bridge/* → 网关的 /dot/bridge/v1/*（2026-11-27 加）。
    // 为什么在这儿转一手：relay 只把这一台桥暴露到公网，而「建任务 / 查状态 / 批审批」
    // 这些路由挂在网关的 dot-core 插件上。手机原生客户端要是直接连网关，得同时配
    // 网关 token 和桥 token、还要改隧道；在这儿转一手，手机只需要桥 token。
    if (path === "/bridge" || path.startsWith("/bridge/")) {
      await forwardToGateway(req, res, `${path.slice("/bridge".length) || "/"}${url.search}`);
      return;
    }

    if (path.startsWith("/artifact/")) {
      if (method !== "GET") {
        sendEmpty(res, 405, { Allow: "GET" });
        return;
      }
      let hash: string;
      try {
        hash = decodeURIComponent(path.slice("/artifact/".length));
      } catch {
        sendText(res, 400, "哈希解码失败");
        return;
      }
      handleArtifact(res, hash);
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found", message: `没有这个路由：${method} ${path}` });
  }

  return {
    server,
    state,
    paths,
    get url() {
      return listeningPort === 0 ? null : `http://${host}:${actualPort}`;
    },
    start(): Promise<{ port: number; url: string }> {
      return new Promise((resolve, reject) => {
        const onError = (err: Error): void => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = (): void => {
          server.off("error", onError);
          const addr = server.address();
          if (addr !== null && typeof addr === "object") actualPort = addr.port;
          listeningPort = actualPort;
          const url = `http://${host}:${actualPort}`;
          logger(`[dot-bridge] listening on ${url}`);
          logger(`[dot-bridge] 审批转发：${approvalForward.enabled ? "开" : `关（${approvalForward.reason}）`}`);
          voiceLife.startAnnounce();
          // 推送到手机：只推「要你批」和「任务结果」。通道优先级（2026-12-09 用户定）：
          // 应用机器人（charlie，消息有头像有名字）> 飞书 webhook（兜底）> 微信（已弃用）。
          const nc = dotCfg.notify;
          const webhookSender =
            nc.feishu_webhook !== "" ? createFeishuWebhookSender(nc.feishu_webhook) : null;
          appBotSender = opts.approvalCardSender ?? null;
          if (appBotSender === null && nc.feishu_app_chat_id !== "") {
            try {
              const allbot = JSON.parse(readFileSync(paths.configPath, "utf8")) as {
                channels?: { feishu?: { appId?: unknown; appSecret?: unknown; domain?: unknown } };
              };
              const f = allbot.channels?.feishu ?? {};
              const appId = typeof f.appId === "string" ? f.appId.trim() : "";
              const appSecret = typeof f.appSecret === "string" ? f.appSecret.trim() : "";
              if (appId !== "" && appSecret !== "") {
                appBotSender = createFeishuAppBotSender({
                  appId,
                  appSecret,
                  chatId: nc.feishu_app_chat_id,
                  ...(f.domain === "lark" ? { domain: "lark" as const } : {}),
                });
              }
            } catch {
              // 读不到凭据就退回 webhook，别把推送整个关掉。
              appBotSender = null;
            }
          }
          pushSender =
            appBotSender !== null
              ? async (text, card) => {
                  // 审批卡片只走应用机器人；回落 webhook 时退回文本（webhook 兜底链路不变）。
                  const r = await appBotSender!(text, card);
                  if (r.ok) return r;
                  // 卡片发送失败会静默变纯文本链接；把原因留进日志便于定位（2026-12-19）。
                  logger(`[dot-bridge] 应用机器人发送失败，回落 webhook：${r.detail}`);
                  if (webhookSender !== null) return webhookSender(text);
                  return r;
                }
              : webhookSender !== null
                ? webhookSender
                : nc.wechat_python !== "" && nc.wechat_script !== ""
                  ? createWechatSender(nc.wechat_python, nc.wechat_script, nc.wechat_marker)
                  : null;
          if (nc.enabled && pushSender !== null) {
            // 8799 是独立进程，网关那处的 configureOutboxHost 管不到这里；
            // 推送循环的 progress/result/审批事件都走 submitToOutbox（push.ts），
            // 必须先给出口宿主接上本进程选好的 notify 通道，否则默认 chatId 为空、失败还被吞。
            const notifySender = pushSender;
            configureOutboxHost({
              config: dotCfg,
              defaultChatId: nc.feishu_app_chat_id,
              sender: createChannelSender({
                feishu: async (_chatId, text, opts) => {
                  const r = await notifySender(text, opts?.card);
                  if (!r.ok) throw new Error(r.detail);
                },
              }),
            });
          const linkBase = nc.approval_link_base.trim();
          const loop = startPushLoop({
            ledgerPath: paths.ledgerPath,
            sender: pushSender,
            seenPath: join(paths.dotDir, "state", "push-seen.jsonl"),
            pollSec: nc.poll_sec,
            log: (line) => logger(`[dot-bridge] ${line}`),
            onResultSubmitted: (info) => voiceLife.announceResult(info),
              // D5d（D14 配置通道）：父任务已终态时补推子任务结论 + 每父条数上限。
              // D4：批过没执行的卡只读检测 + 告知（approvals.orphan_sweep_enabled，默认 false）。
              pickOptions: {
                childResultWhenParentDone: dotCfg.notify.child_result_when_parent_done,
                childResultMaxPerParent: dotCfg.notify.child_result_max_per_parent,
                orphanSweepEnabled: dotCfg.approvals.orphan_sweep_enabled,
                // 2026-12-18：失效审批卡统一由大脑回收，这里只推合并后的单条提示。
                approvalLifecycleEnabled: true,
              },
              ...(linkBase === "" ? {} : { link: { base: linkBase, secret: currentToken().token } }),
            });
            stopPush = loop;
            markApprovalSent = loop.markApprovalSent;
            logger(
              `[dot-bridge] 推送已开：${appBotSender !== null ? "应用机器人（charlie）" : nc.feishu_webhook !== "" ? "飞书 webhook" : "微信（不切桌面）"}，只推审批与任务结果` +
                (appBotSender !== null && webhookSender !== null ? "（应用机器人失败自动回落 webhook）" : "") +
                (linkBase === "" ? "（没配 notify.approval_link_base，审批不给一键链接）" : "（审批带一键批准链接）"),
            );
          } else if (nc.enabled) {
            logger("[dot-bridge] notify.enabled 开着但三条通道都没配，推送不生效");
          }
          resolve({ port: actualPort, url });
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(opts.port ?? DEFAULT_PORT, host);
      });
    },
    stop(): Promise<void> {
      try {
        stopPush?.();
      } catch {
        /* 停推送失败不该挡住关服务 */
      }
      stopPush = null;
      markApprovalSent = null;
      pushSender = null;
      return voiceLife.stopAll().then(() => new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => {
          if (err && (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(err);
          else resolve();
        });
      }));
    },
  };
}
