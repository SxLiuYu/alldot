/**
 * src/hands/browser.ts —— 两只浏览器手（Playwright MCP）。
 *
 * logged_browser：连已登录的那台 Playwright MCP（--user-data-dir 指向用户 profile），
 *   Playwright 自己是单例，所以这只手额外拿 hand:logged_browser 锁。
 * clean_browser：连干净的那台（--isolated / 独立 profile），**不许复用**已登录那台的
 *   地址或 profile；拿 hand:clean_browser 锁。
 *
 * 判档（与 judge.ts 第 7 条对齐）：
 * - navigate / fill / select / snapshot / 普通 click 等可逆动作 → 第 3 档放行记账；
 * - 提交类（args.submit=true，或 click 的目标文字像 submit/提交/发送）→ reversible=false
 *   → 第 4 档每次问；
 * - evaluate / handle_dialog 分层（2026-12-10 用户拍板三条规则）：
 *   evaluate 脚本没命中写黑名单（isReadOnlyScript）→ 按可逆放行（规则 1：只读不弹卡）；
 *   命中或判不出 → 第 4 档出卡，auto_approve_max_tier 压不住（规则 A：fail-closed），
 *   同任务同类批过一次后免卡（规则 3）；
 *   handle_dialog 不分层，永远第 4 档每次问（弹窗逐次确认新内容，规则 C）。
 *
 * 验证码交接：snapshot/screenshot 的返回正文里命中 config.browser.captcha.keywords
 * （默认 验证码 / captcha / 滑块 / 人机验证）就立刻停手，返回 code="captcha_handoff"，
 * 把任务挂到「等人」并把当前地址写进说明；不许自己猜着点。
 */

import type { GateInput } from "../gate/types.ts";
import { createApproval } from "../gate/index.ts";
import {
  computeSubjectKey,
  getApproval,
  markApprovalExecuted,
  markApprovalExecuting,
  parseBlockedOn,
  setTaskState,
  type TaskRow,
} from "../ledger/index.ts";
import { Socket } from "node:net";
import { McpHttpClient, toolResultText, type McpTransport } from "../mcp/client.ts";
import {
  runHandShell,
  type HandActResult,
  type HandDeps,
  type HandOutcome,
  type HandRequest,
  type HandRunOverrides,
  type HandSpec,
} from "./shell.ts";

export const BROWSER_ACTIONS = [
  "navigate",
  "back",
  "click",
  "type",
  "fill_form",
  "press_key",
  "select_option",
  "tabs",
  "snapshot",
  "screenshot",
  "wait_for",
  "handle_dialog",
  "evaluate",
] as const;
export type BrowserAction = (typeof BROWSER_ACTIONS)[number];

export type BrowserKind = "logged_browser" | "clean_browser";

/** 动作 → Playwright MCP 的工具名。 */
export const BROWSER_TOOL_MAP: Readonly<Record<BrowserAction, string>> = Object.freeze({
  navigate: "browser_navigate",
  back: "browser_navigate_back",
  click: "browser_click",
  type: "browser_type",
  fill_form: "browser_fill_form",
  press_key: "browser_press_key",
  select_option: "browser_select_option",
  tabs: "browser_tabs",
  snapshot: "browser_snapshot",
  screenshot: "browser_take_screenshot",
  wait_for: "browser_wait_for",
  handle_dialog: "browser_handle_dialog",
  evaluate: "browser_evaluate",
});

/** 每个动作允许进手内的参数键（新名 target 与老名 ref/selector 都收；发给 MCP 前由 toMcpArgs 归一）。 */
const BROWSER_ARG_KEYS: Readonly<Record<BrowserAction, readonly string[]>> = Object.freeze({
  navigate: ["url"],
  back: [],
  click: ["element", "target", "ref", "selector", "button", "doubleClick", "modifiers"],
  type: ["element", "target", "ref", "selector", "text", "submit", "slowly"],
  fill_form: ["fields", "form", "values"],
  press_key: ["key"],
  select_option: ["element", "target", "ref", "selector", "values", "value"],
  tabs: ["action", "index", "url", "isolatedContext"],
  snapshot: ["target", "selector", "filename", "depth", "boxes"],
  screenshot: ["element", "target", "ref", "type", "filename", "fullPage", "scale"],
  wait_for: ["text", "time", "textGone", "timeout", "element", "ref", "state"],
  handle_dialog: ["accept", "promptText", "prompt_text"],
  evaluate: ["element", "target", "function", "expression", "script", "filename"],
});

/** Playwright MCP 0.0.86 各工具真正认识的参数键（schema additionalProperties:false）。 */
const MCP_ARG_KEYS: Readonly<Record<BrowserAction, readonly string[]>> = Object.freeze({
  navigate: ["url"],
  back: [],
  click: ["element", "target", "doubleClick", "button", "modifiers"],
  type: ["element", "target", "text", "submit", "slowly"],
  fill_form: ["fields"],
  press_key: ["key"],
  select_option: ["element", "target", "values"],
  tabs: ["action", "index", "url", "isolatedContext"],
  snapshot: ["target", "filename", "depth", "boxes"],
  screenshot: ["element", "target", "type", "filename", "fullPage", "scale"],
  wait_for: ["time", "text", "textGone"],
  handle_dialog: ["accept", "promptText"],
  evaluate: ["element", "target", "function", "filename"],
});

/**
 * 要人工出卡的动作：脚本执行与弹窗确认不许静默放行。
 * 2026-12-10 起 evaluate 分层（needsManualAsk / isReadOnlyScript）：判得出只读的脚本
 * 出去；命中写黑名单或判不出的留在人工侧。handle_dialog 不分层，永远人工。
 */
const ALWAYS_ASK: readonly BrowserAction[] = Object.freeze(["evaluate", "handle_dialog"]);

export const BROWSER_ACTION_HELP =
  "动作不支持：只认 navigate / back / click / type / fill_form / press_key / select_option / tabs / snapshot / screenshot / wait_for / handle_dialog / evaluate（英文动作名）";

const ACTION_ALIASES: Readonly<Record<string, BrowserAction>> = Object.freeze({
  navigate: "navigate",
  goto: "navigate",
  open: "navigate",
  back: "back",
  go_back: "back",
  click: "click",
  type: "type",
  fill: "fill_form",
  fill_form: "fill_form",
  fillform: "fill_form",
  press_key: "press_key",
  press: "press_key",
  key: "press_key",
  select_option: "select_option",
  select: "select_option",
  tabs: "tabs",
  snapshot: "snapshot",
  screenshot: "screenshot",
  wait_for: "wait_for",
  waitfor: "wait_for",
  handle_dialog: "handle_dialog",
  dialog: "handle_dialog",
  evaluate: "evaluate",
  eval: "evaluate",
});

export function normalizeBrowserAction(action: unknown): BrowserAction | null {
  if (typeof action !== "string") return null;
  const key = action.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return ACTION_ALIASES[key] ?? null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

export function filterBrowserParams(action: BrowserAction, raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const params = asRecord(raw);
  const out: Record<string, unknown> = {};
  for (const key of BROWSER_ARG_KEYS[action]) {
    if (params[key] !== undefined) out[key] = params[key];
  }
  return out;
}

/**
 * 把手内参数翻成 Playwright MCP 认识的形状（2026-12-15 真机：browser_type/browser_click 要求
 * target，旧表只放行 ref/selector，真实调用全报 "expected string, received undefined at target"）。
 * 老名兼容：ref/selector/element → target；expression/script → function；
 * value → values([v])；prompt_text → promptText；screenshot 没给 scale 用默认 css。
 */
export function toMcpArgs(action: BrowserAction, params: Record<string, unknown> | undefined): Record<string, unknown> {
  const src: Record<string, unknown> = { ...asRecord(params) };
  const needsTarget =
    action === "click" ||
    action === "type" ||
    action === "select_option" ||
    action === "snapshot" ||
    action === "screenshot" ||
    action === "evaluate";
  if (needsTarget && src["target"] === undefined) {
    const alias = firstString(src["ref"], src["selector"], src["element"]);
    if (alias !== undefined) src["target"] = alias;
  }
  if (action === "evaluate" && src["function"] === undefined) {
    const alias = firstString(src["expression"], src["script"]);
    if (alias !== undefined) src["function"] = alias;
  }
  if (action === "select_option" && src["values"] === undefined && src["value"] !== undefined) {
    src["values"] = Array.isArray(src["value"]) ? src["value"] : [src["value"]];
  }
  if (action === "handle_dialog" && src["promptText"] === undefined && src["prompt_text"] !== undefined) {
    src["promptText"] = src["prompt_text"];
  }
  if (action === "screenshot" && src["scale"] === undefined) src["scale"] = "css";
  const out: Record<string, unknown> = {};
  for (const key of MCP_ARG_KEYS[action]) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  return out;
}

/**
 * evaluate 脚本的写黑名单（fail-closed：命中任意一条就不算只读，宁可弹卡不可放行写操作）。
 * 清单按用户拍板 2026-12-10 的口径：fetch/XHR 带写方法、localStorage/sessionStorage 写、
 * innerHTML/outerHTML/insertAdjacentHTML 赋值、document.write、form.submit、.click()、
 * location 跳转、eval、new Function、setTimeout/setInterval 字符串形式，外加同类紧邻面
 * （cookie/剪贴板/弹窗/历史跳转）。每条带分类名，命中时说得清为什么不算只读。
 * 第 1 条刻意不带 i 旗标（大小写敏感）：`function(`（函数声明）不能被 `Function(`（构造器）误伤。
 */
const SCRIPT_WRITE_BLACKLIST: readonly (readonly [string, RegExp])[] = [
  [
    "脚本执行（eval / Function 构造器 / 动态 import / 字符串定时器）",
    /\beval\s*\(|\bFunction\s*\(|\bimport\s*\(|(?:setTimeout|setInterval)\s*\(\s*["'`]/,
  ],
  [
    "网络写（fetch/XHR 带写方法或请求体、sendBeacon、WebSocket）",
    /\.open\s*\(\s*["'](?:post|put|patch|delete)\b|\bmethod\s*:\s*["']?(?:post|put|patch|delete)\b|\baxios\s*\.\s*(?:post|put|patch|delete)\b|(?:\$|jQuery)\s*\.\s*(?:post|ajax)\s*\(|\bfetch\s*\([^;]{0,400}\bbody\s*:|\bsendBeacon\s*\(|\bWebSocket\s*\(|(?:XMLHttpRequest|XDomainRequest)[\s\S]{0,400}\.\s*send\s*\(/i,
  ],
  [
    "存储/凭据（localStorage / sessionStorage 写；cookie 是凭据，读写都不免卡）",
    /\b(?:localStorage|sessionStorage)\s*(?:\.\s*(?:setItem|removeItem|clear)\s*\(|(?:\[[^\]]*\]|\.\w+)\s*=(?![=>]))|\bdocument\s*\.\s*cookie\b/i,
  ],
  [
    "跳转/弹窗/系统面（location / history / window.open / alert / 剪贴板）",
    /\blocation\s*\.\s*(?:assign|replace|reload)\s*\(|\blocation(?:\.[A-Za-z]+)?\s*=(?![=>])|\bhistory\s*\.\s*(?:pushState|replaceState|back|forward|go)\b|\bwindow\s*\.\s*open\s*\(|\b(?:alert|confirm|prompt)\s*\(|\bclipboard\s*\.\s*(?:write|writeText|readText)\s*\(/i,
  ],
  [
    "DOM/表单写（innerHTML 等赋值 / insertAdjacentHTML / document.write / 提交 / 点按 / 属性赋值）",
    /\.(?:innerHTML|outerHTML)\s*=(?![=>])|\binsertAdjacent(?:HTML|Text)\s*\(|\bdocument\s*\.\s*(?:write|writeln)\s*\(|\.\s*(?:submit|requestSubmit|click|appendChild|insertBefore|removeChild|replaceChild|setAttribute|removeAttribute|toggleAttribute|remove)\s*\(|\bdispatchEvent\s*\(|\.(?:textContent|innerText|value|src|href|className|id|title|disabled|checked|selected)\s*=(?![=>])/i,
  ],
];

/** evaluate 的脚本正文：function / expression / script 三个参数名都认。 */
export function evaluateScriptOf(params: Record<string, unknown>): string {
  return firstString(params["function"], params["expression"], params["script"]) ?? "";
}

/** 命中的写特征分类名；没命中返回 null。 */
export function scriptWriteHit(script: string): string | null {
  for (const [name, pattern] of SCRIPT_WRITE_BLACKLIST) {
    if (pattern.test(script)) return name;
  }
  return null;
}

/**
 * evaluate 脚本是不是「判得出的只读」。fail-closed：空/拿不到脚本（判不出）
 * 或命中写黑名单 → false（保持人工）。
 */
export function isReadOnlyScript(script: string): boolean {
  return script.trim() !== "" && scriptWriteHit(script) === null;
}

/**
 * 这次要不要人工出卡（ALWAYS_ASK 的分层口径，2026-12-10 用户拍板）：
 * handle_dialog 不分层，永远人工——弹窗逐次确认新内容（规则 C）；
 * evaluate 分层——判得出只读的脚本放行（规则 1），命中写黑名单或判不出保持人工（规则 A）。
 */
function needsManualAsk(action: BrowserAction, params: Record<string, unknown>): boolean {
  if (!ALWAYS_ASK.includes(action)) return false;
  if (action === "handle_dialog") return true;
  return !isReadOnlyScript(evaluateScriptOf(params));
}

/**
 * 这次是不是提交类（不可逆）。三处证据：显式 submit=true、reversible=false，
 * 或 click 的目标文字像 submit/提交/发送；evaluate/handle_dialog 按 needsManualAsk 分层。
 */
export function looksLikeSubmit(action: BrowserAction, params: Record<string, unknown>): boolean {
  if (params["submit"] === true) return true;
  if (params["reversible"] === false) return true;
  if (needsManualAsk(action, params)) return true;
  if (action === "click") {
    const label = [params["element"], params["ref"], params["selector"]]
      .filter((x): x is string => typeof x === "string")
      .join(" ");
    if (/submit|提交|发送|确认下单|send/i.test(label)) return true;
  }
  return false;
}

/** 返回第一个命中的验证码关键词；没有就 null。 */
export function hitCaptchaKeyword(text: string, keywords: readonly string[]): string | null {
  if (text === "") return null;
  const lower = text.toLowerCase();
  for (const keyword of keywords) {
    const word = keyword.trim().toLowerCase();
    if (word !== "" && lower.includes(word)) return keyword;
  }
  return null;
}

function extractUrl(text: string): string | null {
  const match = /https?:\/\/[^\s"'<>）)]+/i.exec(text);
  return match === null ? null : match[0];
}

/** navigate 前 TCP 探测的超时（毫秒）。不通就当场拒，不开浏览器挂满 20 秒 MCP 超时。 */
export const NAVIGATE_PROBE_TIMEOUT_MS = 3_000;

/** 目标 host:port 的 TCP 探测：握手成功就算可达。DNS 失败/拒绝/超时都算不可达。 */
export function tcpReachable(
  host: string,
  port: number,
  timeoutMs: number = NAVIGATE_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    try {
      socket.connect(port, host);
    } catch {
      done(false);
    }
  });
}

export type TcpProbe = (host: string, port: number, timeoutMs: number) => Promise<boolean>;

/**
 * navigate 前的可达性检查：http(s) 地址先探目标 host 的 TCP 口（默认 https 443、
 * http 80、显式端口优先），不通就直接拒并说清，不开浏览器。
 * 2026-12-09 真机：公司邮箱网页版不带端口（:443）在本机不通，模型开浏览器
 * 挂满 20 秒 MCP 超时，这唯一被判 fatal 的一步把整条任务判死。
 */
export async function navigateReachabilityRefusal(
  rawUrl: string,
  opts: { probe?: TcpProbe; timeoutMs?: number } = {},
): Promise<{ code: "bad_action"; text: string } | null> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null; // URL 都解析不了就交给 MCP 报错，这里不拦
  }
  const host = parsed.hostname;
  if (host === "") return null;
  const port =
    parsed.port !== "" ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : parsed.protocol === "http:" ? 80 : 0;
  if (!Number.isInteger(port) || port <= 0) return null;
  const timeoutMs = opts.timeoutMs ?? NAVIGATE_PROBE_TIMEOUT_MS;
  const probe = opts.probe ?? tcpReachable;
  if (await probe(host, port, timeoutMs)) return null;

  const webmailHint =
    host === "mail.company.example.com" && port !== 32035
      ? "公司邮箱网页版要带端口：https://mail.company.example.com:32035（不带端口的 443 在本机不通）。读邮件请走 email 手（IMAP），网页版只作兜底。"
      : "要拿邮件数据走 email 手（IMAP），不要用浏览器开网页版。";
  return {
    code: "bad_action",
    text:
      `这个地址从本机连不上（TCP ${host}:${port} ${timeoutMs} 毫秒内没连通），不开浏览器——` +
      `开了会挂满 20 秒才超时。确认网址和网络再试。${webmailHint}`,
  };
}

class BrowserMcpError extends Error {
  readonly code = "mcp_error";
  constructor(message: string) {
    super(message);
    this.name = "BrowserMcpError";
  }
}

interface BrowserContext {
  client: McpHttpClient;
  /** 说明里用的当前地址（navigate 时记下，正文里能抠到就更新）。 */
  currentUrl: string | null;
  /** 主题键要按任务区分「验证码交接后重问」的轮次。 */
  taskId: string | null;
}

/** 验证码最多自动交还几次；第 3 次改成问「还要不要继续」。 */
export const MAX_CAPTCHA_HANDOFFS = 2;

export interface BrowserHandOptions {
  client?: McpHttpClient;
  transport?: McpTransport;
  /** 覆盖配置里的地址。 */
  mcpUrl?: string;
  /** clean 手的 profile；null=--isolated。logged 手忽略这个字段。 */
  profile?: string | null;
  timeoutMs?: number;
  /** 测试用：替掉 navigate 前的 TCP 探测（默认真连）。 */
  tcpProbe?: TcpProbe;
}

export interface BrowserHand {
  run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome>;
  readonly kind: BrowserKind;
  readonly mcpUrl: string;
  readonly profile: string | null;
  readonly client: McpHttpClient;
}

/**
 * 造一只浏览器手。kind 决定默认地址与锁；clean 手在构造时就拒绝复用已登录地址。
 */
export function createBrowserHand(
  deps: HandDeps,
  kind: BrowserKind,
  opts: BrowserHandOptions = {},
): BrowserHand {
  const defaultUrl =
    kind === "logged_browser" ? deps.config.browser.logged_mcp_url : deps.config.browser.clean_mcp_url;
  const url = opts.mcpUrl ?? defaultUrl;
  const profile = kind === "clean_browser" ? (opts.profile ?? deps.config.browser.clean_profile) : null;

  if (kind === "clean_browser" && url === deps.config.browser.logged_mcp_url) {
    throw new Error(
      `clean_browser 不许复用已登录浏览器的地址（${url}）：它必须连独立 profile / --isolated 的那台`,
    );
  }

  const client =
    opts.client ??
    new McpHttpClient({ url, transport: opts.transport, timeoutMs: opts.timeoutMs });
  const keywords = deps.config.browser.captcha.keywords;
  const log = deps.logger ?? (() => {});
  const state: { currentUrl: string | null } = { currentUrl: null };
  /** 每个任务已经交还过几次验证码（进程内计数；重启后从 0 起，够挡住同一轮反复撞）。 */
  const captchaCounts = new Map<string, number>();
/** 交接轮次：进了 subject_key，保证交接后同一条提交会重新出单，不复用旧卡。 */
  const handoffEpochs = new Map<string, number>();

  /**
   * 验证码确认单（kind=question）批了之后，任务不能永远停在 awaiting_approval：
   * 下一次调用先把它结算掉——批准/已执行→回 running，拒绝→挂 paused 并交还人手。
   */
  function settleCaptchaQuestion(task: TaskRow): "none" | "continue" | "stop" {
    if (task.state !== "awaiting_approval" || task.blocked_on_json === null) return "none";
    const blocked = parseBlockedOn(task.blocked_on_json);
    const ids = blocked?.approval_ids ?? [];
    if (ids.length === 0) return "none";

    let approved = false;
    for (const id of ids) {
      const row = getApproval(deps.db, id);
      if (row === null || row.kind !== "question") return "none";
      if (row.status === "pending" || row.status === "executing") return "none";
      if (row.status === "rejected" || row.status === "expired" || row.status === "revoked" || row.status === "failed") {
        const reason = "验证码确认单里选了「停下」：手不再自动继续";
        setTaskState(deps.db, task.id, "paused", {
          reason,
          blocked_on: { type: "human", reason },
        });
        return "stop";
      }
      if (row.status === "approved") {
        if (markApprovalExecuting(deps.db, row.id)) markApprovalExecuted(deps.db, row.id, true);
        approved = true;
      } else if (row.status === "executed") {
        approved = true;
      } else {
        return "none";
      }
    }
    if (approved) {
      setTaskState(deps.db, task.id, "running", {
        reason: "验证码确认单已处理，继续",
        blocked_on: null,
      });
      return "continue";
    }
    return "none";
  }

  const spec: HandSpec<BrowserContext> = {
    toolName: kind,
    // clean_browser 在闸门里按 "browser" 判（judge 第 7 条只认 logged_browser / browser）；
    // 账本仍记 clean_browser，两只手的步骤不会混。
    gateTool: kind === "clean_browser" ? "browser" : "logged_browser",
    normalize: (req) => normalizeBrowserAction(req.action),
    badActionText: BROWSER_ACTION_HELP,

    prepare(deps, task, _action, _req) {
      const settled = settleCaptchaQuestion(task);
      if (settled === "stop") {
        return {
          ok: false,
          code: "human_required",
          text: "验证码确认单里你选了「停下」：手不再自动继续。要接着做请重新派任务。",
        };
      }
      return { ok: true, ctx: { client, currentUrl: state.currentUrl, taskId: task.id } };
    },

    gateInput(action, req, ctx) {
      const params = asRecord(req.params);
      const target = firstString(params["url"], params["selector"], params["ref"], params["element"], ctx.currentUrl ?? undefined);
      const reversible = !looksLikeSubmit(action as BrowserAction, params);
      return {
        tool: kind === "clean_browser" ? "browser" : "logged_browser",
        action,
        args: { ...params, reversible },
        target,
        reversible,
      };
    },

    /**
     * 审批策略（用户拍板 2026-12-10 三条规则）：
     * 只读 evaluate 与可逆动作走 "auto"（tier 档位，≤4 自动批）；写类/判不出的 evaluate
     * 走 "ask_once"（人批第一回，同任务同类后续免卡）；handle_dialog 走 "always"（每次出卡）。
     * 同类键带验证码交接轮次：交接后同类重新出卡（「提交前若人工接过手再问一次」）。
     */
    approvalPolicy(action, req, ctx) {
      const epoch = ctx.taskId === null ? 0 : (handoffEpochs.get(ctx.taskId) ?? 0);
      const onceKey = `${action}#${epoch}`;
      if (needsManualAsk(action as BrowserAction, asRecord(req.params))) {
        return action === "handle_dialog" ? { mode: "always", onceKey } : { mode: "ask_once", onceKey };
      }
      return { mode: "auto", onceKey };
    },

    /**
     * 2026-11-27：navigate 之前先看协议。此前模型想读本地文件会调 browser_navigate 打开
     * `file://...` / 盘符路径，MCP 报错又被算成写类失败（致命），一个用错的手把整个任务判死
     * （waihu 任务 task_2197… 实测两次，34 步跑完仍 failed）。
     * 这里直接拒，并且不记账——和 bad_action 同口径，模型能换个手重试。
     *
     * 2026-12-09：http(s) 再加 TCP 可达性探测。公司邮箱网页版不带端口（:443）本机不通，
     * 开浏览器挂满 20 秒 MCP 超时，唯一被判 fatal 的一步把整条任务判死（task_c8b90563）。
     * 不通当场拒、说清正确地址，同样不记账。
     */
    async validate(action, req) {
      if (action !== "navigate") return null;
      const raw = asRecord(req.params)["url"];
      if (typeof raw !== "string" || raw.trim() === "") return null;
      const url = raw.trim();
      if (!/^https?:\/\//i.test(url)) {
        return {
          code: "bad_action",
          text:
            `浏览器的 navigate 只开 http(s) 网址，打不开「${url.slice(0, 80)}」。` +
            "本地文件用 files 手的 read（工作区相对路径）或 glob/grep 找，不要用浏览器打开 file:// 或盘符路径。",
        };
      }
      return navigateReachabilityRefusal(url, opts.tcpProbe === undefined ? {} : { probe: opts.tcpProbe });
    },

    subjectParams(action, req, ctx) {
      // 验证码交接之后，同一条提交要重新出一张卡（「提交前若人工接过手再问一次」）：
      // 把交接轮次放进主题键，旧卡不会自动复用到新的一轮。
      const epoch = ctx.taskId === null ? 0 : (handoffEpochs.get(ctx.taskId) ?? 0);
      return {
        action,
        params: filterBrowserParams(action as BrowserAction, req.params),
        ...(epoch > 0 ? { handoff_epoch: epoch } : {}),
      };
    },

    snapshotTarget() {
      // 页面状态没法「复制回去」：浏览器快照本轮不实现（账本的 kind="browser" 先留着）。
      return null;
    },

    async act(action, req, ctx): Promise<HandActResult> {
      const browserAction = action as BrowserAction;
      const mcpName = BROWSER_TOOL_MAP[browserAction];
      const params = filterBrowserParams(browserAction, req.params);
      const res = await ctx.client.callTool(mcpName, toMcpArgs(browserAction, params));
      if (!res.ok) throw new BrowserMcpError(`${mcpName} 调用失败：${res.detail}`);

      const body = toolResultText(res.result).trim();
      if (browserAction === "navigate" && typeof params["url"] === "string") {
        state.currentUrl = params["url"];
      }
      const foundUrl = extractUrl(body);
      if (foundUrl !== null) state.currentUrl = foundUrl;

      const head = `浏览器动作 ${action}（${mcpName}）完成`;
      return {
        data: { action, tool: mcpName, params, result: res.result },
        summary: body === "" ? head : `${head}：${body.slice(0, 2000)}`,
      };
    },

    errorCode(err) {
      return err instanceof BrowserMcpError ? err.code : "unexpected";
    },

    async afterAct(deps, task, action, req, _ctx, result) {
      // 每个动作的返回正文都扫（navigate/fill 的正文也可能带验证码字样），
      // 不只看 snapshot/screenshot。
      const body = toolResultText((result.data as Record<string, unknown> | null)?.["result"]).trim();
      const hit = hitCaptchaKeyword(body, keywords);
      if (hit === null) return null;

      const url = state.currentUrl ?? firstString(asRecord(req.params)["url"]) ?? "（未知地址）";
      const seen = (captchaCounts.get(task.id) ?? 0) + 1;
      captchaCounts.set(task.id, seen);
      handoffEpochs.set(task.id, (handoffEpochs.get(task.id) ?? 0) + 1);
      const reason = `页面出现验证码/人机验证（命中「${hit}」）`;

      if (seen <= MAX_CAPTCHA_HANDOFFS) {
        try {
          setTaskState(deps.db, task.id, "paused", {
            reason,
            blocked_on: { type: "human", reason },
          });
        } catch (err) {
          log("warn", `标记任务暂停失败：${(err as Error).message}`);
        }
        return {
          code: "captcha_handoff",
          text:
            `${reason}，手停下交还人手（第 ${seen}/${MAX_CAPTCHA_HANDOFFS} 次）。当前地址：${url}。` +
            `这一步只做了 ${action}，没有点任何东西；任务已挂到「等人」，请本人处理验证码后再继续。`,
        };
      }

      // 第 3 次起不再默默挂起：先问「还要不要继续」，别再让模型自己猜着点。
      const subjectKey = computeSubjectKey(task.id, kind, { captcha_continue: true });
      const created = createApproval(deps.db, {
        taskId: task.id,
        tool: kind,
        args: { action, reason: "captcha_third", url },
        tier: 4,
        kind: "question",
        title: `验证码已交还 ${MAX_CAPTCHA_HANDOFFS} 次：还要继续吗？`,
        detail: {
          question:
            `「${hit}」已经出现第 ${seen} 次（当前地址 ${url}）。` +
            "继续会自动再试一轮，停下手会挂起等你。",
          options: ["继续", "停下"],
          detail: `任务：${task.intent}\n工具：${kind}/${action}\n地址：${url}`,
        },
        ttlMs: deps.config.approvals.ttl_hours * 3600 * 1000,
        subjectKey,
      });
      const row = created.approval;
      const question = `验证码第 ${seen} 次：等确认是否继续（#${row.id}）`;
      try {
        setTaskState(deps.db, task.id, "awaiting_approval", {
          reason: question,
          blocked_on: { type: "human", reason: question, approval_ids: [row.id] },
        });
      } catch (err) {
        log("warn", `标记任务等待失败：${(err as Error).message}`);
      }
      if (!created.reused && deps.notify !== undefined) {
        try {
          const sent = await deps.notify(row.id);
          log(sent.ok ? "info" : "warn", `验证码确认单 #${row.id} 转发：${sent.detail}`);
        } catch (err) {
          log("warn", `验证码确认单 #${row.id} 转发失败：${(err as Error).message}`);
        }
      }
      return {
        code: "awaiting_approval",
        text:
          `验证码已经交还 ${MAX_CAPTCHA_HANDOFFS} 次，这次先不自动继续：已出确认单 #${row.id}（${row.status}）。` +
          `当前地址：${url}。确认「继续」后再调用同一动作。`,
        approvalId: row.id,
      };
    },

    approvalCard(action, req, _ctx, task, verdict) {
      const params = filterBrowserParams(action as BrowserAction, req.params);
      const raw = (req.params ?? {}) as Record<string, unknown>;
      const why = typeof raw["why"] === "string" ? raw["why"].trim() : "";
      // 事由第一行说人话（工人调用里带的 why；没带就退回任务意图），
      // 操作原文放后面截 200 字做核对（2026-12-09 用户：卡片事由贴参数原文看不懂）。
      const human = why !== "" ? why : `任务：${String(task.intent ?? "").replace(/\s+/g, " ").trim()}`;
      const opShow = `${action} ${JSON.stringify(params)}`;
      const op200 = opShow.length > 200 ? `${opShow.slice(0, 200)}…` : opShow;
      return {
        args: { action, params },
        title: `浏览器操作：${human.slice(0, 60)}`,
        detail: {
          question: `${human}\n操作：${op200}`,
          options: ["同意", "拒绝"],
          detail:
            `${task.intent}\n工具：${kind}/${action}（Playwright MCP ${BROWSER_TOOL_MAP[action as BrowserAction]}）` +
            `\n地址：${url}\n参数：${JSON.stringify(params).slice(0, 800)}\n允许这一步吗：${verdict.reason}`,
        },
      };
    },

    stepArgs(action, req, _ctx, extra) {
      return {
        tool: kind,
        action,
        params: filterBrowserParams(action as BrowserAction, req.params),
        mcp_url: url,
        task_id: extra.taskId,
        approval_id: extra.approvalId,
        snapshot: extra.verdict.handling === "snapshot" ? "planned" : "not_required",
      };
    },

    resultArtifact(action, req, _ctx, extra) {
      return {
        ok: true,
        tool: kind,
        action,
        params: filterBrowserParams(action as BrowserAction, req.params),
        data: extra.data,
        snapshot: extra.snapshotRef !== null ? "created" : "not_required",
        approval_id: extra.approvalId,
      };
    },

    lockResource() {
      return kind === "logged_browser" ? "hand:logged_browser" : "hand:clean_browser";
    },
  };

  return {
    kind,
    mcpUrl: url,
    profile,
    client,
    run: (req: HandRequest, overrides?: HandRunOverrides) => runHandShell(deps, req, spec, overrides),
  };
}
