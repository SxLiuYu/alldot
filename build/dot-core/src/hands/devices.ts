/**
 * src/hands/devices.ts —— 客厅设备手（charlie -> 电视 / 天猫精灵音箱）。
 *
 * 网关侧只通过 HTTP 调 PC2（192.168.1.11）：
 *   - 电视服务 18901（tv_service.py）：/api/play?name= / /api/play?url=
 *   - 设备扩展 18902（build/tools/charlie-devices/tv_ext.py）：
 *       POST /api/render {text}  → PIL 渲染 PNG 写入 media 再 /api/play?name=
 *       POST /api/say {text, target:"tv"|"genie"} → 本机 18803 TTS 生成 mp3，
 *            tv 走电视播放，genie 在 PC2 本机播放（默认输出是方糖R）
 *       GET  /api/device_status
 *
 * 动作（都是对外写动作，不进直答 replyTools）：
 *   tv_show   params.text（中文文本，PC2 渲染 PNG 后显示）或 params.name / params.imagePath
 *             （PC2 媒体目录里的文件名）或 params.url（电视直接拉的直链）
 *   tv_say    params.text → PC2 TTS → 电视播报
 *   genie_say params.text → PC2 TTS → PC2 本机播放（方糖R 音箱）
 *
 * PC2 缺端点/不可达/能力缺失时如实失败（文案匹配 isToolFailureText），不假装成功。
 * 地址从 ~/.allbot/dot/devices.json 或环境变量 DEVICES_TV_BASE / DEVICES_EXT_BASE 读，
 * 缺省 http://192.168.1.11:18901 和 http://192.168.1.11:18902。
 * 未实测：PC2 当前 SSH 隧道不通，只做了假 transport 单测。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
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

import { DEVICES_TOOL_NAME } from "./tool-names.ts";
export { DEVICES_TOOL_NAME };
export const DEVICES_ACTIONS = ["tv_show", "tv_say", "genie_say"] as const;
export type DevicesAction = (typeof DEVICES_ACTIONS)[number];
/** 三个动作都是对外写动作；没有只读动作，不进 replyTools。 */
export const DEVICES_READONLY_ACTIONS: readonly DevicesAction[] = Object.freeze([]);

export const DEVICES_ACTION_HELP =
  "tv_show（电视显示：要 text 或 name/imagePath 或 url）/ tv_say（电视播报，要 text）/ genie_say（天猫精灵音箱播报，要 text）";
export const DEVICES_DEFAULT_CONFIG_FILE = "~/.allbot/dot/devices.json";
export const DEVICES_DEFAULT_TV_BASE = "http://192.168.1.11:18901";
export const DEVICES_DEFAULT_EXT_BASE = "http://192.168.1.11:18902";
export const DEVICES_SAY_TEXT_MAX = 300;
export const DEVICES_SHOW_TEXT_MAX = 200;
export const DEVICES_HTTP_TIMEOUT_MS = 20_000;

export interface DevicesConfig {
  /** 电视服务基地址（18901）。 */
  tvBase: string;
  /** 设备扩展基地址（18902，tv_ext.py）。 */
  extBase: string;
}

export interface DevicesHttpRequest {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

/** 出站 transport：返回 HTTP 状态码与响应正文。测试注入，不真打 PC2。 */
export type DevicesTransport = (req: DevicesHttpRequest) => Promise<{ status: number; text: string }>;

export interface DevicesHandOptions {
  config?: DevicesConfig | null;
  configFile?: string;
  env?: Record<string, string | undefined>;
  transport?: DevicesTransport;
}

function trim(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function stripSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

/** 读 PC2 地址：显式 config > 环境变量 > 配置文件 > 缺省。 */
export function readDevicesConfig(opts: DevicesHandOptions = {}): DevicesConfig {
  if (opts.config !== undefined && opts.config !== null) {
    return { tvBase: stripSlash(opts.config.tvBase), extBase: stripSlash(opts.config.extBase) };
  }
  const env = opts.env ?? process.env;
  let file: Record<string, unknown> = {};
  const path = (opts.configFile ?? DEVICES_DEFAULT_CONFIG_FILE).replace(/^~(?=$|[\\/])/, homedir());
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) file = parsed as Record<string, unknown>;
  } catch {
    file = {};
  }
  const pick = (fileKey: string, envKey: string, fallback: string): string =>
    stripSlash(trim(env[envKey]) || trim(file[fileKey]) || fallback);
  return {
    tvBase: pick("tvBase", "DEVICES_TV_BASE", DEVICES_DEFAULT_TV_BASE),
    extBase: pick("extBase", "DEVICES_EXT_BASE", DEVICES_DEFAULT_EXT_BASE),
  };
}

// ── 请求构造（纯函数） ────────────────────────────────────────────────────────

export function buildPlayByNameRequest(cfg: DevicesConfig, name: string): DevicesHttpRequest {
  return {
    method: "GET",
    url: `${cfg.tvBase}/api/play?name=${encodeURIComponent(name)}`,
    headers: {},
    body: null,
  };
}

export function buildPlayByUrlRequest(cfg: DevicesConfig, url: string): DevicesHttpRequest {
  return {
    method: "GET",
    url: `${cfg.tvBase}/api/play?url=${encodeURIComponent(url)}`,
    headers: {},
    body: null,
  };
}

export function buildRenderRequest(cfg: DevicesConfig, text: string): DevicesHttpRequest {
  return {
    method: "POST",
    url: `${cfg.extBase}/api/render`,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  };
}

export function buildSayRequest(cfg: DevicesConfig, text: string, target: "tv" | "genie"): DevicesHttpRequest {
  return {
    method: "POST",
    url: `${cfg.extBase}/api/say`,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, target }),
  };
}

export function isHttpUrl(u: string): boolean {
  try {
    const p = new URL(u);
    return p.protocol === "http:" || p.protocol === "https:";
  } catch {
    return false;
  }
}

// ── 出站 transport ───────────────────────────────────────────────────────────

export const defaultDevicesTransport: DevicesTransport = async (req) => {
  const res = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    ...(req.body === null ? {} : { body: req.body }),
    signal: AbortSignal.timeout(DEVICES_HTTP_TIMEOUT_MS),
  });
  const text = await res.text();
  return { status: res.status, text };
};

// ── 参数归一 ─────────────────────────────────────────────────────────────────

export function normalizeDevicesAction(action: unknown): DevicesAction | null {
  const a = trim(action).toLowerCase();
  if (a === "tv_show" || a === "show" || a === "display" || a === "电视显示") return "tv_show";
  if (a === "tv_say" || a === "tv_speak" || a === "电视播报") return "tv_say";
  if (a === "genie_say" || a === "speak" || a === "say" || a === "音箱播报" || a === "天猫精灵播报") return "genie_say";
  return null;
}

function paramsOf(req: HandRequest): Record<string, unknown> {
  return req.params !== null && typeof req.params === "object" ? req.params : {};
}

interface DevicesContext {
  action: DevicesAction;
  text: string;
  /** tv_show 用媒体名或直链时记录（审批卡/主题键/摘要）。 */
  name: string;
  url: string;
  request: DevicesHttpRequest;
  transport: DevicesTransport;
  config: DevicesConfig;
}

function prepareDevices(
  action: DevicesAction,
  req: HandRequest,
  opts: DevicesHandOptions,
  transport: DevicesTransport,
): { ok: true; ctx: DevicesContext } | { ok: false; code: "failed"; text: string } {
  const params = paramsOf(req);
  const config = readDevicesConfig(opts);
  const text = trim(params["text"]);
  if (action === "tv_show") {
    if (text !== "") {
      if (text.length > DEVICES_SHOW_TEXT_MAX) {
        return { ok: false, code: "failed", text: `客厅设备失败：text 太长（电视显示最多 ${DEVICES_SHOW_TEXT_MAX} 字）` };
      }
      return {
        ok: true,
        ctx: { action, text, name: "", url: "", request: buildRenderRequest(config, text), transport, config },
      };
    }
    const name = trim(params["name"]) || trim(params["imagePath"]) || trim(params["file"]);
    if (name !== "") {
      return {
        ok: true,
        ctx: { action, text: "", name, url: "", request: buildPlayByNameRequest(config, name), transport, config },
      };
    }
    const url = trim(params["url"]);
    if (url !== "") {
      if (!isHttpUrl(url)) {
        return { ok: false, code: "failed", text: "客厅设备失败：url 只能是 http/https 直链" };
      }
      return {
        ok: true,
        ctx: { action, text: "", name: "", url, request: buildPlayByUrlRequest(config, url), transport, config },
      };
    }
    return {
      ok: false,
      code: "failed",
      text: "客厅设备失败：tv_show 要 text（中文文本）或 name/imagePath（PC2 媒体目录里的文件名）或 url（http/https 直链）",
    };
  }
  if (text === "") {
    return { ok: false, code: "failed", text: `客厅设备失败：${action} 缺 text（要念的内容）` };
  }
  if (text.length > DEVICES_SAY_TEXT_MAX) {
    return { ok: false, code: "failed", text: `客厅设备失败：text 太长（最多 ${DEVICES_SAY_TEXT_MAX} 字）` };
  }
  const target = action === "tv_say" ? "tv" : "genie";
  return {
    ok: true,
    ctx: {
      action,
      text,
      name: "",
      url: "",
      request: buildSayRequest(config, text, target),
      transport,
      config,
    },
  };
}

function originOf(url: string): string {
  try {
    const p = new URL(url);
    return p.origin;
  } catch {
    return url;
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function successSummary(action: DevicesAction, ctx: DevicesContext): string {
  if (action === "tv_show") {
    if (ctx.text !== "") return `已让客厅电视显示：${ctx.text}`;
    if (ctx.name !== "") return `已让客厅电视播放：${ctx.name}`;
    return `已让客厅电视播放链接：${ctx.url}`;
  }
  if (action === "tv_say") return `已让客厅电视播报：${ctx.text}`;
  return `已让天猫精灵（客厅音箱）播报：${ctx.text}`;
}

const spec: HandSpec<DevicesContext> = {
  toolName: DEVICES_TOOL_NAME,
  gateTool: DEVICES_TOOL_NAME,
  normalize: (req) => normalizeDevicesAction(req.action),
  badActionText: "devices 只支持 tv_show（电视显示）/ tv_say（电视播报）/ genie_say（天猫精灵音箱播报）",
  prepare(deps, _task, action, req) {
    const opts = (deps as HandDeps & { devices?: DevicesHandOptions }).devices ?? {};
    return prepareDevices(action as DevicesAction, req, opts, opts.transport ?? defaultDevicesTransport);
  },
  gateInput(action, _req, ctx): GateInput {
    return {
      tool: DEVICES_TOOL_NAME,
      action,
      args: {
        action,
        ...(ctx.text === "" ? {} : { text: ctx.text.slice(0, 60) }),
        ...(ctx.name === "" ? {} : { name: ctx.name }),
        ...(ctx.url === "" ? {} : { url: ctx.url }),
      },
    };
  },
  adjustVerdict(verdict, _action, _req, _ctx): TierVerdict {
    if (verdict.tier <= 4 && (verdict.handling === "allow" || verdict.handling === "snapshot")) {
      return {
        tier: 4,
        rule: "devices_livingroom_output",
        reason: "让客厅电视/音箱出声或显示，按现有审批规则处理",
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
    return {
      action,
      ...(ctx.text === "" ? {} : { text: ctx.text }),
      ...(ctx.name === "" ? {} : { name: ctx.name }),
      ...(ctx.url === "" ? {} : { url: ctx.url }),
    };
  },
  snapshotTarget() {
    return null;
  },
  async act(action, _req, ctx): Promise<HandActResult> {
    let res: { status: number; text: string };
    try {
      res = await ctx.transport(ctx.request);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new PracticeError(
        "devices_unreachable",
        `客厅设备失败：连不上 PC2（${originOf(ctx.request.url)}）：${msg.slice(0, 120)}`,
      );
    }
    let parsed: Record<string, unknown> | null = null;
    try {
      const raw = JSON.parse(res.text) as unknown;
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    const pc2Error = parsed !== null && typeof parsed["error"] === "string" ? (parsed["error"] as string) : "";
    if (res.status === 404 || res.status === 501) {
      throw new PracticeError(
        "devices_endpoint_missing",
        `客厅设备失败：PC2 缺少端点 ${pathOf(ctx.request.url)}（确认 tv_ext.py 已部署并运行）` +
          (pc2Error === "" ? "" : `：${pc2Error.slice(0, 100)}`),
      );
    }
    if (res.status === 503) {
      throw new PracticeError(
        "devices_capability_missing",
        `客厅设备失败：PC2 暂时做不了这一步${pc2Error === "" ? "" : `（${pc2Error.slice(0, 120)}）`}`,
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new PracticeError(
        "devices_http_error",
        `客厅设备失败：PC2 返回 HTTP ${res.status}${pc2Error === "" ? "" : `（${pc2Error.slice(0, 100)}）`}`,
      );
    }
    if (parsed !== null && parsed["ok"] === false) {
      throw new PracticeError(
        "devices_pc2_error",
        `客厅设备失败：${pc2Error === "" ? "PC2 返回失败" : pc2Error.slice(0, 160)}`,
      );
    }
    return {
      data: {
        status: res.status,
        ...(ctx.text === "" ? {} : { text: ctx.text }),
        ...(ctx.name === "" ? {} : { name: ctx.name }),
        ...(ctx.url === "" ? {} : { url: ctx.url }),
      } as unknown as Record<string, unknown>,
      summary: successSummary(action as DevicesAction, ctx),
    };
  },
  errorCode(err) {
    return err instanceof PracticeError ? err.code : "devices_failed";
  },
  approvalCard(action, _req, ctx): HandApprovalCard {
    const what =
      action === "tv_show"
        ? ctx.text !== ""
          ? `让客厅电视显示：${ctx.text}`
          : ctx.name !== ""
            ? `让客厅电视播放：${ctx.name}`
            : `让客厅电视播放链接：${ctx.url}`
        : action === "tv_say"
          ? `让客厅电视播报：${ctx.text}`
          : `让天猫精灵（客厅音箱）播报：${ctx.text}`;
    const title =
      action === "tv_show"
        ? ctx.text !== ""
          ? "让客厅电视显示文字"
          : "让客厅电视播放"
        : action === "tv_say"
          ? "让客厅电视播报"
          : "让客厅音箱播报";
    return {
      args: { action, ...(ctx.text === "" ? {} : { text: ctx.text }), ...(ctx.name === "" ? {} : { name: ctx.name }), ...(ctx.url === "" ? {} : { url: ctx.url }) },
      title,
      detail: {
        question: what,
        options: ["同意", "拒绝"],
        detail: `动作：${action}\n${what}`,
        args: { action, ...(ctx.text === "" ? {} : { text: ctx.text }) },
      },
    };
  },
  stepArgs(action, _req, ctx, extra) {
    return { action, task_id: extra.taskId, approval_id: extra.approvalId, target: originOf(ctx.request.url) };
  },
  resultArtifact(action, _req, ctx, extra) {
    const data = extra.data !== null && typeof extra.data === "object" ? (extra.data as Record<string, unknown>) : {};
    return {
      ok: true,
      tool: DEVICES_TOOL_NAME,
      action,
      data: {
        status: data["status"],
        ...(ctx.text === "" ? {} : { text: ctx.text }),
        ...(ctx.name === "" ? {} : { name: ctx.name }),
        ...(ctx.url === "" ? {} : { url: ctx.url }),
      },
    };
  },
  artifactIncludesSummary: false,
};

export function createDevicesHand(
  deps: HandDeps,
  opts: DevicesHandOptions = {},
): { run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome> } {
  const localDeps = { ...deps, devices: opts } as HandDeps & { devices: DevicesHandOptions };
  return {
    run: (req, overrides) => runHandShell(localDeps, req, spec, overrides),
  };
}
