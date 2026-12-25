/**
 * src/hands/tmall.ts —— 天猫精灵出口手（charlie -> 精灵）：主动播报 / 建提醒。
 *
 * 走阿里云 AliGenie IAP 1.0 OpenAPI（openapi.aligenie.com，ACS3-HMAC-SHA256 签名）：
 *   notify → PushNotifications  PUT  /v1.0/iap/notifications
 *   remind → CreateReminder    POST /v1.0/iap/reminder/create
 * 需要「消息推送_定制机版」权限 + 应用 accessKey/secret + 用户在技能回调里给的 openId。
 *
 * 凭据从 ~/.allbot/dot/tmall.json 或环境变量读（TMALL_ACCESS_KEY_ID / TMALL_ACCESS_KEY_SECRET /
 * TMALL_SKILL_ID / TMALL_MESSAGE_TEMPLATE_ID / TMALL_OPEN_ID），不写进代码、不进摘要/artifact/日志。
 * 缺凭据/没授权时 prepare 阶段如实失败（文案能被 isToolFailureText 认出），不抛异常。
 *
 * 两个动作都是对外播报（写），按现有审批规则处理；不进直答 replyTools。
 * 未实测：ACS3 签名与请求体字段按官方 SDK 模型 + 第三方示例整理，未真机调通过。
 */

import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { GateInput, TierVerdict } from "../gate/types.ts";
import type {
  HandActResult,
  HandApprovalCard,
  HandDeps,
  HandOutcome,
  HandRequest,
  HandRunOverrides,
  HandSpec,
} from "./shell.ts";
import { runHandShell } from "./shell.ts";
import { PracticeError } from "./practice.ts";

import { TMALL_TOOL_NAME } from "./tool-names.ts";
export { TMALL_TOOL_NAME };
export const TMALL_ACTIONS = ["notify", "remind"] as const;
export type TmallAction = (typeof TMALL_ACTIONS)[number];
export const TMALL_READONLY_ACTIONS: readonly TmallAction[] = Object.freeze([]);

export const TMALL_ACTION_HELP = "notify（主动播报，要 text，可选 openId）/ remind（建提醒，要 text 和 time，可选 openId）";
export const TMALL_DEFAULT_CONFIG_FILE = "~/.allbot/dot/tmall.json";
export const TMALL_API_HOST = "openapi.aligenie.com";
export const TMALL_API_VERSION = "iap_1.0";
export const TMALL_TEXT_MAX = 200;

export interface TmallCreds {
  accessKeyId: string;
  accessKeySecret: string;
  skillId: string;
  templateId: string;
  openId: string;
  placeholderKey: string;
  isDebug: boolean;
}

export interface TmallHttpRequest {
  method: string;
  host: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
}

/** 出站 transport：返回 HTTP 状态码与响应正文。测试注入，不真打阿里云。 */
export type TmallTransport = (req: TmallHttpRequest) => Promise<{ status: number; text: string }>;

export interface TmallHandOptions {
  creds?: TmallCreds | null;
  configFile?: string;
  env?: Record<string, string | undefined>;
  transport?: TmallTransport;
  now?: () => Date;
}

function trim(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function envOf(env: Record<string, string | undefined>, key: string): string {
  return trim(env[key]);
}

/** 读凭据：显式 creds > 配置文件 > 环境变量。缺任何一项返回 null，不抛错。 */
export function readTmallCreds(opts: TmallHandOptions = {}): TmallCreds | null {
  if (opts.creds !== undefined) return opts.creds;
  const env = opts.env ?? process.env;
  let file: Record<string, unknown> = {};
  const path = (opts.configFile ?? TMALL_DEFAULT_CONFIG_FILE).replace(/^~(?=$|[\\/])/, homedir());
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) file = parsed as Record<string, unknown>;
  } catch {
    file = {};
  }
  const pick = (fileKey: string, envKey: string): string => envOf(env, envKey) || trim(file[fileKey]);
  const accessKeyId = pick("accessKeyId", "TMALL_ACCESS_KEY_ID");
  const accessKeySecret = pick("accessKeySecret", "TMALL_ACCESS_KEY_SECRET");
  const skillId = pick("skillId", "TMALL_SKILL_ID");
  const templateId = pick("templateId", "TMALL_MESSAGE_TEMPLATE_ID");
  const openId = pick("openId", "TMALL_OPEN_ID");
  if (accessKeyId === "" || accessKeySecret === "" || skillId === "" || templateId === "") return null;
  const placeholderKey = pick("placeholderKey", "TMALL_PLACEHOLDER_KEY") || "text";
  return {
    accessKeyId,
    accessKeySecret,
    skillId,
    templateId,
    openId,
    placeholderKey,
    isDebug: pick("isDebug", "TMALL_IS_DEBUG") === "true",
  };
}

// ── 请求构造（纯函数） ────────────────────────────────────────────────────────

export function buildPushNotificationsRequest(
  creds: TmallCreds,
  text: string,
  openId?: string,
  isDebugOverride?: boolean,
): { method: string; path: string; body: Record<string, unknown> } {
  const target = trim(openId) || creds.openId;
  const body = {
    NotificationUnicastRequest: {
      EncodeKey: creds.skillId,
      EncodeType: "SKILL_ID",
      IsDebug: isDebugOverride ?? creds.isDebug,
      MessageTemplateId: creds.templateId,
      PlaceHolder: { [creds.placeholderKey]: text },
      SendTarget: { TargetIdentity: target, TargetType: "USER_OPEN_ID" },
    },
    TenantInfo: {},
  };
  return { method: "PUT", path: "/v1.0/iap/notifications", body };
}

export interface RemindTime {
  hour: number;
  minute: number;
  second: number;
  startMs: number;
  endMs: number;
}

/** 解析提醒时间：HH:MM（今天，已过则明天）或 YYYY-MM-DDTHH:MM / YYYY-MM-DD HH:MM。非法返回 null。 */
export function parseRemindTime(raw: unknown, now: Date = new Date()): RemindTime | null {
  const s = trim(raw);
  if (s === "") return null;
  const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
  const full = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})$/.exec(s);
  let target: Date;
  if (hm !== null) {
    const hour = Number(hm[1]);
    const minute = Number(hm[2]);
    if (hour > 23 || minute > 59) return null;
    target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
    if (target.getTime() <= now.getTime()) target = new Date(target.getTime() + 86_400_000);
  } else if (full !== null) {
    const [y, mo, d, hour, minute] = [Number(full[1]), Number(full[2]), Number(full[3]), Number(full[4]), Number(full[5])];
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || hour > 23 || minute > 59) return null;
    target = new Date(y, mo - 1, d, hour, minute, 0, 0);
  } else {
    return null;
  }
  const startMs = target.getTime();
  return {
    hour: target.getHours(),
    minute: target.getMinutes(),
    second: 0,
    startMs,
    endMs: startMs + 60_000,
  };
}

export function buildCreateReminderRequest(
  creds: TmallCreds,
  text: string,
  time: RemindTime,
  openId?: string,
  isDebugOverride?: boolean,
): { method: string; path: string; body: Record<string, unknown> } {
  const user = trim(openId) || creds.openId;
  const body = {
    DeviceInfo: {
      EncodeKey: creds.skillId,
      EncodeType: "SKILL_ID",
      Id: user,
      IdType: "USER_OPEN_ID",
    },
    Payload: {
      Content: text,
      IsDebug: isDebugOverride ?? creds.isDebug,
      RecurrenceRule: {
        Freq: "ONCE",
        Hour: time.hour,
        Minute: time.minute,
        Second: time.second,
        StartDateTime: time.startMs,
        EndDateTime: time.endMs,
      },
    },
    UserInfo: {
      EncodeKey: creds.skillId,
      EncodeType: "SKILL_ID",
      Id: user,
      IdType: "USER_OPEN_ID",
    },
  };
  return { method: "POST", path: "/v1.0/iap/reminder/create", body };
}

// ── ACS3-HMAC-SHA256 签名（纯函数） ──────────────────────────────────────────

export function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

export function hmacSha256Hex(key: string, data: string): string {
  return createHmac("sha256", key).update(data, "utf8").digest("hex");
}

/** 规范请求串（不含开头的算法行）。canonicalHeaders 含 x-acs-*、host、content-type，按名字排序。 */
export function buildCanonicalRequest(
  method: string,
  path: string,
  query: Record<string, string>,
  headers: Record<string, string>,
  body: string,
): { canonicalRequest: string; signedHeaders: string } {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk.startsWith("x-acs-") || lk === "host" || lk === "content-type") lower[lk] = v.trim();
  }
  const names = Object.keys(lower).sort();
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const queryString = Object.keys(query)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k] ?? "")}`)
    .join("&");
  const canonicalRequest = [method.toUpperCase(), path, queryString, canonicalHeaders, signedHeaders, sha256Hex(body)].join("\n");
  return { canonicalRequest, signedHeaders };
}

/** 生成完整带签名的请求。date 默认当前 UTC，nonce 默认随机，测试可传入固定值复现。 */
export function signTmallRequest(input: {
  method: string;
  path: string;
  body: Record<string, unknown>;
  accessKeyId: string;
  accessKeySecret: string;
  action: string;
  date?: string;
  nonce?: string;
  host?: string;
}): TmallHttpRequest {
  const host = input.host ?? TMALL_API_HOST;
  const body = JSON.stringify(input.body);
  const date = input.date ?? new Date().toUTCString();
  const nonce = input.nonce ?? randomUUID();
  const headers: Record<string, string> = {
    host,
    "content-type": "application/json",
    "x-acs-action": input.action,
    "x-acs-version": TMALL_API_VERSION,
    "x-acs-date": date,
    "x-acs-signature-nonce": nonce,
  };
  const { canonicalRequest, signedHeaders } = buildCanonicalRequest(input.method, input.path, {}, headers, body);
  const stringToSign = `ACS3-HMAC-SHA256\n${sha256Hex(canonicalRequest)}`;
  const signature = hmacSha256Hex(input.accessKeySecret, stringToSign);
  const authorization =
    `ACS3-HMAC-SHA256 Credential=${input.accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`;
  return {
    method: input.method.toUpperCase(),
    host,
    path: input.path,
    query: {},
    headers: { ...headers, authorization },
    body,
  };
}

// ── 出站 transport ───────────────────────────────────────────────────────────

export const defaultTmallTransport: TmallTransport = async (req) => {
  const res = await fetch(`https://${req.host}${req.path}`, {
    method: req.method,
    headers: req.headers,
    body: req.body,
  });
  const text = await res.text();
  return { status: res.status, text };
};

// ── 参数归一 ─────────────────────────────────────────────────────────────────

export function normalizeTmallAction(action: unknown): TmallAction | null {
  const a = trim(action).toLowerCase();
  if (a === "notify" || a === "speak" || a === "push" || a === "播报") return "notify";
  if (a === "remind" || a === "reminder" || a === "提醒") return "remind";
  return null;
}

function paramsOf(req: HandRequest): Record<string, unknown> {
  return req.params !== null && typeof req.params === "object" ? req.params : {};
}

interface TmallContext {
  creds: TmallCreds;
  action: TmallAction;
  text: string;
  openId: string;
  time: RemindTime | null;
  request: TmallHttpRequest;
  transport: TmallTransport;
}

function prepareTmall(
  deps: HandDeps,
  action: TmallAction,
  req: HandRequest,
  opts: TmallHandOptions,
  transport: TmallTransport,
): { ok: true; ctx: TmallContext } | { ok: false; code: "failed"; text: string } {
  const params = paramsOf(req);
  const text = trim(params["text"]);
  if (text === "") return { ok: false, code: "failed", text: "天猫精灵播报失败：缺 text（要念的内容）" };
  if (text.length > TMALL_TEXT_MAX) return { ok: false, code: "failed", text: `天猫精灵播报失败：text 太长（最多 ${TMALL_TEXT_MAX} 字）` };
  const creds = readTmallCreds({ ...opts, now: deps.now ?? opts.now });
  if (creds === null) {
    return { ok: false, code: "failed", text: "天猫精灵凭据取不到：先在 ~/.allbot/dot/tmall.json 填 accessKeyId/accessKeySecret/skillId/templateId" };
  }
  const openId = trim(params["openId"]) || trim(params["deviceOpenId"]) || creds.openId;
  if (openId === "") {
    return { ok: false, code: "failed", text: "天猫精灵授权失败：缺用户 openId（在技能回调里拿一次，或写进 tmall.json）" };
  }
  if (action === "notify") {
    const built = buildPushNotificationsRequest(creds, text, openId);
    const signed = signTmallRequest({
      method: built.method,
      path: built.path,
      body: built.body,
      accessKeyId: creds.accessKeyId,
      accessKeySecret: creds.accessKeySecret,
      action: "PushNotifications",
    });
    return { ok: true, ctx: { creds, action, text, openId, time: null, request: signed, transport } };
  }
  const time = parseRemindTime(params["time"], deps.now?.() ?? opts.now?.() ?? new Date());
  if (time === null) {
    return { ok: false, code: "failed", text: "天猫精灵提醒失败：time 要写成 HH:MM 或 YYYY-MM-DDTHH:MM" };
  }
  const built = buildCreateReminderRequest(creds, text, time, openId);
  const signed = signTmallRequest({
    method: built.method,
    path: built.path,
    body: built.body,
    accessKeyId: creds.accessKeyId,
    accessKeySecret: creds.accessKeySecret,
    action: "CreateReminder",
  });
  return { ok: true, ctx: { creds, action, text, openId, time, request: signed, transport } };
}

const spec: HandSpec<TmallContext> = {
  toolName: TMALL_TOOL_NAME,
  gateTool: TMALL_TOOL_NAME,
  normalize: (req) => normalizeTmallAction(req.action),
  badActionText: "tmall 只支持 notify（主动播报）/ remind（建提醒）",
  prepare(deps, _task, action, req) {
    const opts = (deps as HandDeps & { tmall?: TmallHandOptions }).tmall ?? {};
    return prepareTmall(deps, action as TmallAction, req, opts, opts.transport ?? defaultTmallTransport);
  },
  gateInput(action, _req, ctx): GateInput {
    return { tool: TMALL_TOOL_NAME, action, args: { action, text: ctx.text.slice(0, 60) } };
  },
  adjustVerdict(verdict, _action, _req, ctx): TierVerdict {
    if (verdict.tier <= 4 && (verdict.handling === "allow" || verdict.handling === "snapshot")) {
      return {
        tier: 4,
        rule: "tmall_outbound_notify",
        reason: "让天猫精灵对外播报/建提醒，按现有审批规则处理",
        handling: "ask",
        sideEffect: "unknown",
        judgeNeeded: false,
      };
    }
    return verdict;
  },
  approvalPolicy() {
    return { mode: "auto" };
  },
  subjectParams(action, _req, ctx) {
    return { action, text: ctx.text, openId: ctx.openId, ...(ctx.time === null ? {} : { time: ctx.time.startMs }) };
  },
  snapshotTarget() {
    return null;
  },
  async act(_action, _req, ctx): Promise<HandActResult> {
    const res = await ctx.transport(ctx.request);
    const label = ctx.action === "notify" ? "播报" : "提醒";
    if (res.status < 200 || res.status >= 300) {
      throw new PracticeError("tmall_http_error", `天猫精灵${label}失败：接口返回 HTTP ${res.status}`);
    }
    let businessError = false;
    try {
      const parsed = JSON.parse(res.text) as Record<string, unknown>;
      const code = parsed["Code"];
      if (typeof code === "string" && code !== "OK" && code !== "200") businessError = true;
      const success = parsed["Success"];
      if (success === false) businessError = true;
    } catch {
      // 非 JSON 按状态码判断
    }
    if (businessError) {
      throw new PracticeError("tmall_business_error", `天猫精灵${label}失败：接口返回业务错误`);
    }
    return {
      data: { status: res.status } as unknown as Record<string, unknown>,
      summary: `已让天猫精灵${label}：${ctx.text}`,
    };
  },
  errorCode(err) {
    return err instanceof PracticeError ? err.code : "tmall_failed";
  },
  approvalCard(action, _req, ctx): HandApprovalCard {
    const when = ctx.time === null ? "" : `（${new Date(ctx.time.startMs).toLocaleString("zh-CN")}）`;
    return {
      args: { action, text: ctx.text },
      title: action === "notify" ? "让天猫精灵播报" : "让天猫精灵建提醒",
      detail: {
        question: action === "notify" ? `让天猫精灵播报：${ctx.text}` : `让天猫精灵提醒${when}：${ctx.text}`,
        options: ["同意", "拒绝"],
        detail: `动作：${action}${when}\n内容：${ctx.text}`,
        args: { action, text: ctx.text },
      },
    };
  },
  stepArgs(action, _req, ctx, extra) {
    return { action, task_id: extra.taskId, approval_id: extra.approvalId, openId_present: ctx.openId !== "" };
  },
  resultArtifact(action, _req, ctx, extra) {
    const data = extra.data !== null && typeof extra.data === "object" ? (extra.data as Record<string, unknown>) : {};
    return { ok: true, tool: TMALL_TOOL_NAME, action, data: { status: data["status"], text: ctx.text } };
  },
  artifactIncludesSummary: false,
};

export function createTmallHand(
  deps: HandDeps,
  opts: TmallHandOptions = {},
): { run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome> } {
  const localDeps = { ...deps, tmall: opts } as HandDeps & { tmall: TmallHandOptions };
  return {
    run: (req, overrides) => runHandShell(localDeps, req, spec, overrides),
  };
}
