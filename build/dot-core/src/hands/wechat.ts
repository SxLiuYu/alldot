/**
 * src/hands/wechat.ts —— 微信手：把 wechat-mcp 的工具映射成一只手的动作（含历史库只读）。
 *
 * 为什么是「一只新手」而不是让工人直接调 MCP：工人的工具表只有手（七步壳：身份 →
 * 任务 → 闸门 → 审批 → 执行 → 快照 → 记账）。发消息属于不可逆的人级动作，必须过闸门
 * 出请示卡；直接放开 MCP 等于绕过整套治理。
 *
 * 服务端：D:/项目/wechat-mcp/wechat_mcp_http.py（streamable-HTTP，默认 8933）。
 * 那边的 stdio 入口还留给别的客户端，这里只走 HTTP。
 *
 * send 优先走本地零侵入驱动（C:\Users\user\.allbot\dot\tools\wechat-driver.exe：
 * 后台截图 + 点击 + OCR 标题核对，不切桌面不抢焦点）；exe 不在才退回 MCP 的 wx_send。
 *
 * 两个要说清的限制（都是 wechat-mcp 自己的性质，不是我们没做）：
 * 1. 它靠 UIA + 切桌面操作真实微信窗口。微信没开、窗口被最小化到别的桌面时，
 *    读得到但可能点不到；失败会如实回「干不了」，不会假装发出去。
 * 2. 发送不是「幂等」的。所以 send/commit 一律 unknown 副作用 → 第 5 档，必须人点。
 */

import type { GateInput, TierVerdict } from "../gate/types.ts";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { McpHttpClient, toolResultText, type McpTransport } from "../mcp/client.ts";
import type { HandDeps, HandOutcome, HandPrepareResult, HandRequest, HandRunOverrides, HandSpec } from "./shell.ts";
import { runHandShell } from "./shell.ts";
import { dataAge, withDataAge } from "./data-age.ts";

import { WECHAT_TOOL_NAME } from "./tool-names.ts";
export { WECHAT_TOOL_NAME };

export const WECHAT_ACTIONS = [
  "status",
  "list",
  "chats",
  "messages",
  "read",
  "history",
  "open",
  "send",
  "commit",
  "screenshot",
] as const;

export type WechatAction = (typeof WECHAT_ACTIONS)[number];

/** 只读动作：不碰微信状态、不写入。 */
export const WECHAT_READONLY_ACTIONS: readonly WechatAction[] = Object.freeze([
  "status",
  "list",
  "chats",
  "messages",
  "read",
  "history",
  "screenshot",
]);

/** 动作 → wechat-mcp 的工具名。 */
export const WECHAT_TOOL_MAP: Readonly<Record<WechatAction, string>> = Object.freeze({
  status: "wx_status",
  list: "wx_sessions",
  chats: "wx_chats",
  messages: "wx_messages",
  read: "wx_read_conversation",
  history: "wx_history",
  open: "wx_open",
  send: "wx_send",
  commit: "wx_commit",
  screenshot: "wx_shot",
});

export const WECHAT_ACTION_HELP =
  "微信只认这些动作：list（当前可见会话列表）/ chats（历史库里的全部会话，第一步就用它）/ " +
  "messages（当前会话正文）/ read（按名字读某个会话）/" +
  " history（按名字读历史记录，先跑 chats 拿名字；可选 since/until/limit/voice，" +
  "voice=本次最多把几条语音转成文字，不传默认 3，0=只要「[语音]」占位）/ " +
  "open（按名字打开会话）/ send（发文字，要 to（会话名，必须在白名单里）和 text；可选 dry_run=true 只预检不真发）/ " +
  "commit（把输入框里现成的草稿发出去）/ screenshot（截微信窗口）/ " +
  "status（微信在哪、窗口多大，排错才用；实测 150 秒，别当第一步）";

/**
 * 微信这只手的 MCP 超时。
 *
 * 默认值 20 秒不够：实测 wx_status 要 **150 秒**（它会把每个桌面都翻一遍找微信窗口），
 * wx_shot 也要切桌面。列表 / 读正文 / 发消息都在 100 毫秒级，所以按最慢的那个给。
 * 派发器的单会话上限是 600 秒（config.dispatch.session_timeout_ms），这里留足余量。
 */
export const WECHAT_TIMEOUT_MS = 180_000;

/**
 * 发送驱动 CLI：零侵入后台截图 + 点击 + OCR 标题核对，不需要切桌面。
 * 默认位置与企微驱动同目录；exe 存在时 send 优先走它，不存在才退回上面的 MCP。
 * 白名单在驱动侧（exe 同目录 wechat-allow.json），标题核对也是驱动侧 fail-closed。
 */
export const WECHAT_DRIVER_DEFAULT = "C:\\Users\\user\\.allbot\\dot\\tools\\wechat-driver.exe";

export interface WechatDriverOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type WechatDriverRunner = (exe: string, args: string[]) => WechatDriverOutput;

function defaultDriverRunner(exe: string, args: string[]): WechatDriverOutput {
  const r = spawnSync(exe, args, { encoding: "utf8", timeout: 120_000 });
  return {
    exitCode: typeof r.status === "number" ? r.status : -1,
    stdout: typeof r.stdout === "string" ? r.stdout : "",
    stderr: typeof r.stderr === "string" ? r.stderr : String(r.error ?? ""),
  };
}

/** 解析驱动 CLI 的 JSON 行输出；ok=false 时抛出带错误码的 WechatMcpError。 */
export function parseWechatDriverOutcome(raw: WechatDriverOutput): Record<string, unknown> {
  const line = raw.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .at(-1);
  if (line === undefined) {
    throw new WechatMcpError(
      "driver_no_output",
      `微信发送驱动没有输出（exit ${raw.exitCode}）：${raw.stderr.slice(0, 300)}`,
    );
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new WechatMcpError("driver_bad_json", `微信发送驱动输出不是 JSON：${line.slice(0, 200)}`);
  }
  if (parsed["ok"] !== true) {
    const err = String(parsed["error"] ?? "driver_failed");
    throw new WechatMcpError(err.split(":")[0] ?? "driver_failed", `微信发送驱动拒绝：${err}`);
  }
  return parsed;
}


export function normalizeWechatAction(action: unknown): WechatAction | null {
  const a = typeof action === "string" ? action.trim().toLowerCase() : "";
  if (a === "") return null;
  const alias: Record<string, WechatAction> = {
    status: "status",
    info: "status",
    list: "list",
    sessions: "list",
    session_list: "list",
    chats: "chats",
    chat_list: "chats",
    conversations: "chats",
    "会话列表": "chats",
    messages: "messages",
    msg: "messages",
    read: "read",
    read_conversation: "read",
    conversation: "read",
    history: "history",
    history_messages: "history",
    "历史": "history",
    "聊天记录": "history",
    open: "open",
    switch: "open",
    send: "send",
    message: "send",
    commit: "commit",
    flush: "commit",
    screenshot: "screenshot",
    shot: "screenshot",
  };
  return alias[a] ?? null;
}

export function isWechatReadOnly(action: string): boolean {
  return (WECHAT_READONLY_ACTIONS as readonly string[]).includes(action);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function intOf(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * wx_chats / wx_history 的 MCP 正文是 JSON；从结构化字段里取最新一条消息的时间。
 * chats 用 last_ts、history 用 ts（都是秒级）。拿不到就返回 null，调用方如实标 stale。
 * list/messages/read 走微信界面实时 UIA，没有这种时间字段，不在这里假装算一个。
 */
export function wechatCacheAsOf(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const seconds: number[] = [];
  const collect = (list: unknown, key: string): void => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item === null || typeof item !== "object") continue;
      const v = (item as Record<string, unknown>)[key];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) seconds.push(Math.floor(v));
    }
  };
  collect(obj["chats"], "last_ts");
  collect(obj["messages"], "ts");
  if (seconds.length === 0) return null;
  const ms = Math.max(...seconds) * 1000;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/** 动作参数白名单裁剪：只把 wechat-mcp 认识的键递过去。 */
export function filterWechatParams(
  action: WechatAction,
  raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const p = raw ?? {};
  switch (action) {
    case "chats":
      return {};
    case "list":
    case "messages":
      return { limit: intOf(p["limit"], 15) };
    case "read": {
      const out: Record<string, unknown> = { limit: intOf(p["limit"], 12) };
      const name = textOf(p["name"]) ?? textOf(p["to"]) ?? textOf(p["conversation"]);
      if (name !== undefined) out["name"] = name;
      return out;
    }
    case "history": {
      const out: Record<string, unknown> = { limit: Math.min(1000, intOf(p["limit"], 200)) };
      const name = textOf(p["name"]) ?? textOf(p["to"]) ?? textOf(p["conversation"]);
      if (name !== undefined) out["name"] = name;
      const since = textOf(p["since"]);
      if (since !== undefined) out["since"] = since;
      const until = textOf(p["until"]);
      if (until !== undefined) out["until"] = until;
      // voice：本次最多转几条语音（0 = 只要「[语音]」占位，别传 = 服务端默认 3）。
      const voice = Number(p["voice"]);
      if (Number.isFinite(voice)) out["voice"] = Math.max(0, Math.min(10, Math.floor(voice)));
      return out;
    }
    case "open": {
      const name = textOf(p["name"]) ?? textOf(p["to"]) ?? textOf(p["conversation"]);
      return name === undefined ? {} : { name };
    }
    case "send": {
      const out: Record<string, unknown> = {};
      const text = textOf(p["text"]) ?? textOf(p["message"]);
      if (text !== undefined) out["text"] = text;
      const to = textOf(p["to"]) ?? textOf(p["name"]);
      if (to !== undefined) out["to"] = to;
      if (p["dry_run"] === true) out["dry_run"] = true;
      return out;
    }
    default:
      return {};
  }
}

/** 只读动作的取数要东西：send 没 text、read 没名字，都该在动手前就拒。 */
export function validateWechatRequest(
  action: WechatAction,
  params: Record<string, unknown>,
): { code: string; text: string } | null {
  if (action === "send" && typeof params["text"] !== "string") {
    return { code: "missing_text", text: "send 要 text（发什么内容）" };
  }
  if (action === "send") {
    const text = String(params["text"] ?? "");
    if (text.includes("\n") || text.includes("\r")) {
      return { code: "multiline_text", text: "send 暂时只支持单行文字（驱动按回车发送）" };
    }
    if (typeof params["to"] !== "string") {
      return { code: "missing_to", text: "send 要 to（会话名，例如「文件传输助手」，必须在白名单里）" };
    }
  }
  if (action === "read" && typeof params["name"] !== "string") {
    return { code: "missing_name", text: "read 要 name（会话名，例如「文件传输助手」）" };
  }
  if (action === "history" && typeof params["name"] !== "string") {
    return { code: "missing_name", text: "history 要 name（会话名，先跑 chats 拿名字）" };
  }
  if (action === "open" && typeof params["name"] !== "string") {
    return { code: "missing_name", text: "open 要 name（会话名）" };
  }
  return null;
}

/** 微信 MCP 这边的错误（壳会把它记成这一步的 error 码）。 */
class WechatMcpError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WechatMcpError";
    this.code = code;
  }
}

interface WechatContext {
  client: McpHttpClient;
  action: WechatAction;
  params: Record<string, unknown>;
  taskId: string;
}

export interface WechatHandOptions {
  mcpUrl?: string;
  transport?: McpTransport;
  timeoutMs?: number;
  client?: McpHttpClient;
  /** 发送驱动 CLI 路径（默认 ~/.allbot/dot/tools/wechat-driver.exe）。 */
  driverPath?: string;
  /** 测试注入：替代真实 spawn 的驱动执行器（注入即视为驱动可用）。 */
  driverRunner?: WechatDriverRunner;
}

export interface WechatHand {
  run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome>;
  readonly mcpUrl: string;
  readonly client: McpHttpClient;
}

export function createWechatHand(deps: HandDeps, opts: WechatHandOptions = {}): WechatHand {
  const url = opts.client !== undefined ? "（注入的客户端）" : (opts.mcpUrl ?? deps.config.wechat.mcp_url);
  const client =
    opts.client ??
    new McpHttpClient({
      url: opts.mcpUrl ?? deps.config.wechat.mcp_url,
      transport: opts.transport,
      timeoutMs: opts.timeoutMs ?? WECHAT_TIMEOUT_MS,
    });

  const driverPath = opts.driverPath ?? WECHAT_DRIVER_DEFAULT;
  const driverRunner = opts.driverRunner ?? defaultDriverRunner;
  // 驱动可用 = 测试注入了 runner，或真机上 exe 存在
  const driverUsable = opts.driverRunner !== undefined || existsSync(driverPath);

  const spec: HandSpec<WechatContext> = {
    toolName: WECHAT_TOOL_NAME,
    gateTool: WECHAT_TOOL_NAME,
    normalize: (req) => normalizeWechatAction(req.action),
    badActionText: WECHAT_ACTION_HELP,
    prepare(_deps, task, action, req): HandPrepareResult<WechatContext> {
      const typed = action as WechatAction;
      const params = filterWechatParams(typed, asRecord(req.params));
      const bad = validateWechatRequest(typed, params);
      if (bad !== null) return { ok: false, code: "bad_action", text: bad.text };
      return { ok: true, ctx: { client, action: typed, params, taskId: task.id } };
    },

    gateInput(action, _req, ctx): GateInput {
      // side_effect 显式给：只读 safe、open replayable、send/commit unknown（要人点）。
      const typed = action as WechatAction;
      const sideEffect = isWechatReadOnly(typed) ? "safe" : typed === "open" ? "replayable" : "unknown";
      return {
        tool: WECHAT_TOOL_NAME,
        action: typed,
        args: { action: typed, side_effect: sideEffect, ...ctx.params },
      };
    },

    adjustVerdict(verdict: TierVerdict, action): TierVerdict {
      // 只读动作最多 1 档；判高了就压回来（闸门对不认识的工具会保守抬高）。
      if (isWechatReadOnly(action) && verdict.tier > 1) {
        return {
          tier: 1,
          rule: "wechat_readonly",
          reason: `微信只读动作（${action}）`,
          handling: "allow",
          sideEffect: "safe",
          judgeNeeded: false,
        };
      }
      return verdict;
    },

    subjectParams(_action, _req, ctx) {
      return ctx.params;
    },

    snapshotTarget() {
      // 微信的东西不在文件系统里，没有可拍的目标；审计靠步骤参数 + 结果正文。
      return null;
    },

    async act(_action, _req, ctx) {
      if (ctx.action === "send" && driverUsable) {
        // 发送走零侵入驱动：白名单 + 标题 OCR 核对都在驱动里做，
        // 后台截图/点击，不切桌面也不抢焦点。失败码原样抛给壳。
        const to = String(ctx.params["to"] ?? "");
        const text = String(ctx.params["text"] ?? "");
        const dry = ctx.params["dry_run"] === true;
        const args = ["send", "--to", to, "--text", text];
        if (dry) args.push("--dry-run");
        const out = parseWechatDriverOutcome(driverRunner(driverPath, args));
        const sent = out["sent"] === true;
        const title =
          typeof out["verified_title"] === "string" ? out["verified_title"].trim() : "";
        return {
          summary: dry
            ? `预检通过：会发到「${to}」（标题核对：${title === "" ? "无" : title}），尚未发送`
            : `已发送到「${to}」（微信驱动后台发送，标题核对：${title === "" ? "无" : title}）`,
          data: {
            action: ctx.action,
            tool: "wechat-driver",
            to,
            dry_run: dry,
            sent,
            verified_title: title,
          },
        };
      }
      const tool = WECHAT_TOOL_MAP[ctx.action];
      const res = await client.callTool(tool, ctx.params);
      if (!res.ok) {
        // 抛出去让壳把这一步标 failed 并记错误码；不要把失败吞成「成功但没正文」。
        throw new WechatMcpError("mcp_failed", `微信 MCP 调不动 ${tool}：${res.detail}`);
      }
      const text = toolResultText(res.result);
      const base = {
        summary: text === "" ? `${ctx.action} 完成（微信没回正文）` : text,
        data: { action: ctx.action, tool, params: ctx.params, text: text.slice(0, 4000) },
      };
      // 只有走 wxdb 解密缓存的 chats/history 能拿到数据时间；界面实时读的不标 stale。
      if (ctx.action === "chats" || ctx.action === "history") {
        return withDataAge(base, dataAge({ asOf: wechatCacheAsOf(text) }));
      }
      return base;
    },

    approvalCard(action, _req, ctx, task, verdict) {
      return {
        args: { action, params: ctx.params },
        title: `微信操作需要批准：${action}`,
        detail: {
          question: `允许这一步吗：${verdict.reason}`,
          options: ["同意", "拒绝"],
          detail:
            `${task.intent}\n工具：wechat/${action}（${WECHAT_TOOL_MAP[ctx.action]}）` +
            `\n参数：${JSON.stringify(ctx.params).slice(0, 800)}`,
        },
      };
    },

    stepArgs(action, _req, ctx, extra) {
      return {
        tool: WECHAT_TOOL_NAME,
        action,
        params: ctx.params,
        task_id: extra.taskId,
        approval_id: extra.approvalId,
      };
    },

    errorCode(err) {
      return err instanceof WechatMcpError ? err.code : "unexpected";
    },

    resultArtifact(action, _req, ctx, extra) {
      return { ok: true, tool: WECHAT_TOOL_NAME, action, params: ctx.params, data: extra.data };
    },

    lockResource() {
      // 微信是单实例的界面：同一时刻只能有一个任务在动它。
      return "hand:wechat";
    },
  };

  return {
    mcpUrl: url,
    client,
    run: (req: HandRequest, overrides?: HandRunOverrides) => runHandShell(deps, req, spec, overrides),
  };
}
