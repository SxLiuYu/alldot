/**
 * src/hands/localmcp.ts —— 本机 LocalMCP 手：把编码任务派给本机 ZCode 等本地 AI 引擎并取回结果。
 *
 * 走本机 LocalMCP 服务（默认 http://127.0.0.1:8787/mcp）的 agent_* 工具：
 *   agents   → agent_list   （include_sessions=true，可带 engine/query/limit 1..30）
 *   result   → agent_result （action=get，task_id，max_chars 200..32000）
 *   dispatch → agent_dispatch（engine 默认 zcode，prompt ≤12000，可带 cwd/title/target/headless/wait_seconds 0..20）
 *   cancel   → agent_result （action=cancel，task_id，可带 message ≤500）
 *
 * 鉴权头是 `x-secret-key`（不是 Bearer）。密钥每次调用现读：默认从
 * ~/.local-mcp/cli.pid.json 的 JSON 字段 key 取，也兼容一行明文文件；读不到/空则在
 * prepare 阶段如实失败。密钥只进请求头，不进任何摘要、artifact、结果或日志。
 *
 * 闸门口径：
 *   - agents/result 只读：压到 1 档 allow（除非闸门已判 deny/human 或带 dataClass）；
 *   - dispatch/cancel 写：抬到 4 档 ask + judgeNeeded=true，保留 deny/human；
 *     不声明 approvalPolicy "always"——交给现有模型审批员按默认策略处理，人没点头不执行。
 */

import { readFileSync } from "node:fs";
import type { GateInput, TierVerdict } from "../gate/types.ts";
import { McpHttpClient, toolResultText, type McpTransport } from "../mcp/client.ts";
import { asRecord, expandHome, fmtMs, intIn, splitToolErrorCode, textOf } from "../phone-mcp.ts";
import type {
  HandActResult,
  HandApprovalCard,
  HandDeps,
  HandOutcome,
  HandPrepareResult,
  HandRequest,
  HandRunOverrides,
  HandSpec,
} from "./shell.ts";
import { runHandShell } from "./shell.ts";

import { LOCALMCP_TOOL_NAME } from "./tool-names.ts";
export { LOCALMCP_TOOL_NAME };

export const LOCALMCP_ACTIONS = ["agents", "result", "dispatch", "cancel"] as const;
export type LocalMcpAction = (typeof LOCALMCP_ACTIONS)[number];

export const LOCALMCP_READONLY_ACTIONS: readonly LocalMcpAction[] = Object.freeze(["agents", "result"]);
export const LOCALMCP_WRITE_ACTIONS: readonly LocalMcpAction[] = Object.freeze(["dispatch", "cancel"]);

/** charlie 动作 → LocalMCP 工具名。 */
export const LOCALMCP_TOOL_MAP: Readonly<Record<LocalMcpAction, string>> = Object.freeze({
  agents: "agent_list",
  result: "agent_result",
  dispatch: "agent_dispatch",
  cancel: "agent_result",
});

export const LOCALMCP_DEFAULT_URL = "http://127.0.0.1:8787/mcp";
export const LOCALMCP_DEFAULT_KEY_FILE = "~/.local-mcp/cli.pid.json";
export const LOCALMCP_DEFAULT_TIMEOUT_MS = 30_000;

export const LOCALMCP_PROMPT_MAX = 12_000;
export const LOCALMCP_MESSAGE_MAX = 500;
export const LOCALMCP_LIMIT_DEFAULT = 10;
export const LOCALMCP_LIMIT_MAX = 30;
export const LOCALMCP_WAIT_DEFAULT = 0;
export const LOCALMCP_WAIT_MAX = 20;
export const LOCALMCP_MAX_CHARS_DEFAULT = 4000;
export const LOCALMCP_MAX_CHARS_MIN = 200;
export const LOCALMCP_MAX_CHARS_MAX = 32_000;
/** agents 摘要给模型看的长度上限。 */
export const LOCALMCP_AGENTS_SUMMARY_LIMIT = 4000;

export const LOCALMCP_ACTION_HELP =
  "本机引擎只认这些动作：agents（看可用引擎和最近会话，可带 engine/query/limit 1..30 默认 10）/ " +
  "dispatch（派活，要 prompt，可带 cwd/title/session/wait_seconds 0..20/engine 默认 zcode）/ " +
  "result（查进度和结果，要 task_id，可带 max_chars 200..32000 默认 4000）/ " +
  "cancel（取消任务，要 task_id，可带 message）。agents/result 直接做；dispatch/cancel 是写操作，按审批规则处理。";

export function normalizeLocalMcpAction(action: unknown): LocalMcpAction | null {
  const a = typeof action === "string" ? action.trim().toLowerCase() : "";
  if (a === "") return null;
  const alias: Record<string, LocalMcpAction> = {
    agents: "agents",
    agent: "agents",
    engines: "agents",
    engine: "agents",
    sessions: "agents",
    list_agents: "agents",
    list_engines: "agents",
    "查看": "agents",
    "列表": "agents",
    "引擎": "agents",
    "会话": "agents",
    "查看引擎": "agents",
    "查看会话": "agents",
    result: "result",
    status: "result",
    get: "result",
    output: "result",
    query: "result",
    check: "result",
    "结果": "result",
    "查询": "result",
    "进度": "result",
    "查看结果": "result",
    "查看进度": "result",
    dispatch: "dispatch",
    run: "dispatch",
    send: "dispatch",
    start: "dispatch",
    task: "dispatch",
    delegate: "dispatch",
    "派活": "dispatch",
    "下发": "dispatch",
    "安排": "dispatch",
    "派单": "dispatch",
    "派任务": "dispatch",
    "执行": "dispatch",
    cancel: "cancel",
    stop: "cancel",
    abort: "cancel",
    "取消": "cancel",
    "中止": "cancel",
    "停止": "cancel",
  };
  return alias[a] ?? null;
}

export function isLocalMcpReadOnly(action: string | undefined): boolean {
  if (action === undefined) return false;
  return (LOCALMCP_READONLY_ACTIONS as readonly string[]).includes(action);
}

export function isLocalMcpWrite(action: string | undefined): boolean {
  if (action === undefined) return false;
  return (LOCALMCP_WRITE_ACTIONS as readonly string[]).includes(action);
}

/** 按码点截断，别把代理对劈开。 */
function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

function capText(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, max).join("")}\n…（已截短）`;
}

function firstString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

function engineLabel(engine: string): string {
  const name = engine.trim();
  if (name === "") return "引擎";
  return name.toLowerCase() === "zcode" ? "ZCode" : name;
}

function timeText(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return fmtMs(value);
  if (typeof value === "string") {
    const s = value.trim();
    if (s === "") return "";
    if (/^\d{10,}$/.test(s)) return fmtMs(Number(s));
    return s;
  }
  return "";
}

/** 按 LocalMCP 的工具契约裁剪参数，多余键一律不递；返回的就是要发给 MCP 的签名。 */
export function filterLocalMcpParams(
  action: LocalMcpAction,
  raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const p = raw ?? {};
  const taskId = textOf(p["task_id"]) ?? textOf(p["taskId"]) ?? "";
  switch (action) {
    case "agents": {
      const engine = textOf(p["engine"]);
      const query = textOf(p["query"]);
      return {
        include_sessions: true,
        ...(engine === undefined ? {} : { engine }),
        ...(query === undefined ? {} : { query }),
        limit: intIn(p["limit"], LOCALMCP_LIMIT_DEFAULT, 1, LOCALMCP_LIMIT_MAX),
      };
    }
    case "dispatch": {
      const prompt = cut(textOf(p["prompt"]) ?? "", LOCALMCP_PROMPT_MAX);
      const cwd = textOf(p["cwd"]);
      const title = textOf(p["title"]);
      const session = textOf(p["session"]) ?? textOf(p["session_id"]) ?? textOf(p["sessionId"]);
      const engine = textOf(p["engine"]) ?? "zcode";
      const waitSeconds = intIn(p["wait_seconds"], LOCALMCP_WAIT_DEFAULT, 0, LOCALMCP_WAIT_MAX);
      return {
        engine,
        prompt,
        ...(cwd === undefined ? {} : { cwd }),
        ...(title === undefined ? {} : { title }),
        ...(session === undefined ? {} : { target: session }),
        headless: true,
        ...(waitSeconds > 0 ? { wait_seconds: waitSeconds } : {}),
      };
    }
    case "result": {
      const maxChars = intIn(
        p["max_chars"],
        LOCALMCP_MAX_CHARS_DEFAULT,
        LOCALMCP_MAX_CHARS_MIN,
        LOCALMCP_MAX_CHARS_MAX,
      );
      return {
        ...(taskId === "" ? {} : { task_id: taskId }),
        action: "get",
        max_chars: maxChars,
      };
    }
    case "cancel": {
      const message = textOf(p["message"]);
      const trimmed = message === undefined ? undefined : cut(message, LOCALMCP_MESSAGE_MAX);
      return {
        ...(taskId === "" ? {} : { task_id: taskId }),
        action: "cancel",
        ...(trimmed === undefined ? {} : { message: trimmed }),
      };
    }
    default:
      return {};
  }
}

/** 必填项检查；返回一句给人看的话，没问题返回 null。 */
export function validateLocalMcpRequest(
  action: LocalMcpAction,
  params: Record<string, unknown>,
): string | null {
  if (action === "dispatch") {
    if (textOf(params["prompt"]) === undefined) {
      return "localmcp dispatch 要 prompt：说清让本机引擎做什么。";
    }
    return null;
  }
  if (action === "result" || action === "cancel") {
    if (textOf(params["task_id"]) === undefined) {
      return `localmcp ${action} 要 task_id（先用 dispatch 拿任务号）。`;
    }
    return null;
  }
  return null;
}

export class LocalMcpHandError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "LocalMcpHandError";
    this.code = code;
  }
}

/** 只读动作压到 1 档 allow；写动作抬到 4 档 ask + judgeNeeded。deny/human 保持原判。 */
export function adjustLocalMcpVerdict(verdict: TierVerdict, action: string | undefined): TierVerdict {
  if (action === undefined) return verdict;
  if (verdict.handling === "deny" || verdict.handling === "human") return verdict;
  if (isLocalMcpReadOnly(action)) {
    if (verdict.dataClass !== undefined) return verdict;
    return {
      tier: 1,
      rule: "localmcp_readonly",
      reason: "本机引擎只读查询（看引擎、会话或任务结果）",
      handling: "allow",
      sideEffect: "safe",
      judgeNeeded: false,
    };
  }
  if (!isLocalMcpWrite(action)) return verdict;
  return {
    tier: Math.max(4, verdict.tier) as TierVerdict["tier"],
    rule: "localmcp_write",
    reason: `让本机引擎干活（${action}）：写操作，按审批规则处理`,
    handling: "ask",
    sideEffect: "unknown",
    judgeNeeded: true,
  };
}

export interface LocalMcpHandOptions {
  /** 覆盖默认地址（也支持环境变量 DOT_LOCALMCP_URL）。 */
  url?: string;
  /** 覆盖密钥文件路径（~ 展开为 homedir；也支持环境变量 DOT_LOCALMCP_KEY_FILE）。 */
  keyFile?: string;
  /** 测试注入：给了就不再读密钥文件。 */
  key?: string;
  /** 测试注入：不连真 MCP 服务器。 */
  transport?: McpTransport;
  timeoutMs?: number;
}

export interface LocalMcpHand {
  run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome>;
  readonly url: string;
  readonly keyFile: string;
}

interface LocalMcpContext {
  action: LocalMcpAction;
  params: Record<string, unknown>;
}

/** 读 LocalMCP 的 key：JSON 字段 key 优先，也兼容一行明文；读不到/空/解析不出返回 null。 */
export function readLocalMcpKey(keyFile: string): string | null {
  let raw: string;
  try {
    raw = readFileSync(keyFile, "utf8").replace(/^\uFEFF/, "").trim();
  } catch {
    return null;
  }
  if (raw === "") return null;
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      const obj = asRecord(parsed);
      const key = typeof obj["key"] === "string" ? obj["key"].trim() : "";
      return key === "" ? null : key;
    } catch {
      return null;
    }
  }
  return raw;
}

function redactValue(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, redact));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[redact(k)] = redactValue(v, redact);
    }
    return out;
  }
  return value;
}

export function formatLocalMcpSummary(
  action: LocalMcpAction,
  obj: Record<string, unknown>,
  maxChars: number = LOCALMCP_MAX_CHARS_DEFAULT,
): string {
  switch (action) {
    case "agents": {
      const enginesRaw = Array.isArray(obj["engines"]) ? obj["engines"] : [];
      const engines: string[] = [];
      for (const item of enginesRaw) {
        const e = asRecord(item);
        const name = firstString(e["engine"], e["name"], e["id"]) ?? "未知引擎";
        const avail =
          e["available"] === true
            ? "可用"
            : e["available"] === false
              ? "不可用"
              : firstString(e["status"], e["state"]) ?? "状态未知";
        engines.push(`${name}：${avail}`);
      }
      const lines: string[] = [
        engines.length === 0 ? "本机 LocalMCP 没发现引擎。" : `本机引擎：${engines.join("；")}`,
      ];
      const sessionsRaw = Array.isArray(obj["sessions"])
        ? obj["sessions"]
        : Array.isArray(obj["discoveredSessions"])
          ? obj["discoveredSessions"]
          : [];
      if (sessionsRaw.length === 0) {
        lines.push("最近会话：无");
      } else {
        lines.push(`最近会话 ${sessionsRaw.length} 个：`);
        for (const item of sessionsRaw) {
          const s = asRecord(item);
          const engine = firstString(s["engine"], s["engineName"]) ?? "";
          const sid = firstString(s["sessionId"], s["session_id"], s["id"]) ?? "未知会话";
          const title = firstString(s["title"], s["name"], s["summary"]) ?? "(没标题)";
          const cwd = firstString(s["cwd"], s["project"], s["path"]);
          const status = firstString(s["status"], s["uiStatus"], s["state"]);
          const time = timeText(
            s["updatedAt"] ?? s["lastActiveAt"] ?? s["updated_at"] ?? s["lastSeenAt"] ?? s["mtime"],
          );
          const bits = [
            engine === "" ? null : `[${engine}]`,
            sid,
            title,
            cwd,
            status,
            time === "" ? null : time,
          ].filter((b): b is string => b !== null && b !== "");
          lines.push(`· ${bits.join("｜")}`);
        }
      }
      return capText(lines.join("\n"), LOCALMCP_AGENTS_SUMMARY_LIMIT);
    }
    case "dispatch": {
      const task = asRecord(obj["task"]);
      const taskId =
        firstString(task["taskId"], task["task_id"], obj["taskId"], obj["task_id"]) ?? "未知任务号";
      const engine = firstString(task["engine"], obj["engine"]) ?? "zcode";
      const sessionId = firstString(task["sessionId"], task["session_id"], obj["sessionId"], obj["session_id"]);
      const status = firstString(task["status"], task["uiStatus"], obj["status"]);
      const bits = [`任务号 ${taskId}`];
      if (sessionId !== null) bits.push(`会话 ${sessionId}`);
      if (status !== null) bits.push(`状态 ${status}`);
      const head = `已交给本机 ${engineLabel(engine)}（${bits.join("，")}）。`;
      const links: string[] = [];
      const sessionUrl = firstString(obj["sessionUrl"], task["sessionUrl"]);
      if (sessionUrl !== null) links.push(`会话链接：${sessionUrl}`);
      const workbenchUrl = firstString(obj["workbenchUrl"], task["workbenchUrl"]);
      if (workbenchUrl !== null) links.push(`工作台：${workbenchUrl}`);
      const tail =
        links.length > 0
          ? `\n${links.join("\n")}\n用 localmcp result 查进度。`
          : "用 localmcp result 查进度。";
      return `${head}${tail}`;
    }
    case "result": {
      const task = asRecord(obj["task"]);
      const taskId =
        firstString(task["taskId"], task["task_id"], obj["taskId"], obj["task_id"]) ?? "未知任务号";
      const status = firstString(task["status"], task["uiStatus"], obj["status"]) ?? "unknown";
      const output = asRecord(obj["output"]);
      const fullText = typeof output["text"] === "string" ? output["text"] : "";
      const statusMessage = firstString(
        task["statusMessage"],
        task["status_message"],
        obj["statusMessage"],
        obj["status_message"],
      );
      const lines = [`本机任务 ${taskId} 状态：${status}`];
      if (fullText.trim() !== "") {
        const limit = Math.max(1, Math.floor(maxChars));
        const chars = Array.from(fullText);
        const shown =
          chars.length <= limit
            ? fullText
            : `${chars.slice(0, limit).join("")}\n…（正文已按 max_chars 截短）`;
        lines.push("回复：", shown);
      } else if (statusMessage !== null) {
        lines.push(`说明：${statusMessage}`);
      } else {
        lines.push("还没有输出。");
      }
      return capText(lines.join("\n"), 20_000);
    }
    case "cancel": {
      const task = asRecord(obj["task"]);
      const taskId =
        firstString(task["taskId"], task["task_id"], obj["taskId"], obj["task_id"]) ?? "未知任务号";
      const status = firstString(task["status"], task["uiStatus"], obj["status"]);
      const statusMessage = firstString(
        task["statusMessage"],
        task["status_message"],
        obj["statusMessage"],
        obj["status_message"],
      );
      if (status === "cancelled" || status === "canceled") {
        return `本机任务 ${taskId} 已取消（状态 ${status}）${statusMessage === null ? "" : `：${statusMessage}`}。`;
      }
      const bits = [`已向本机任务 ${taskId} 发出取消请求`];
      if (status !== null) bits.push(`，当前状态 ${status}`);
      if (statusMessage !== null) bits.push(`（${statusMessage}）`);
      return `${bits.join("")}。`;
    }
    default:
      return capText(`本机返回：${JSON.stringify(obj)}`, 4000);
  }
}

function approvalCardOf(action: LocalMcpAction, params: Record<string, unknown>): HandApprovalCard {
  if (action === "dispatch") {
    const prompt = textOf(params["prompt"]) ?? "(没写要求)";
    const oneLine = prompt.replace(/\s+/g, " ").trim();
    const engine = textOf(params["engine"]) ?? "zcode";
    const cwd = textOf(params["cwd"]);
    const title = textOf(params["title"]);
    const session = textOf(params["target"]);
    const lines = [`交给本机 ${engineLabel(engine)} 做：${cut(oneLine, 1000)}`];
    if (cwd !== undefined) lines.push(`工作目录：${cwd}`);
    if (title !== undefined) lines.push(`标题：${title}`);
    if (session !== undefined) lines.push(`续跑会话：${session}`);
    return {
      args: { ...params, action },
      title: `本机引擎需要你同意：${cut(oneLine, 30)}`,
      detail: {
        question: `允许把这件事交给本机 ${engineLabel(engine)} 做吗？`,
        options: ["同意", "拒绝"],
        detail: lines.join("\n"),
        note: "同意后本机引擎会在你的电脑上读写项目文件、跑命令。",
      },
    };
  }
  const taskId = textOf(params["task_id"]) ?? "?";
  const message = textOf(params["message"]);
  const lines = [`取消本机任务 ${taskId}`];
  if (message !== undefined) lines.push(`说明：${cut(message, 300)}`);
  return {
    args: { ...params, action },
    title: `本机引擎需要你同意：取消任务 ${taskId}`,
    detail: {
      question: `允许取消本机任务 ${taskId} 吗？`,
      options: ["同意", "拒绝"],
      detail: lines.join("\n"),
    },
  };
}

export type LocalMcpCallResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; detail: string };

/** 造一只本机 LocalMCP 手。key 每次调用现读；变化时重建 MCP client。 */
export function createLocalMcpHand(deps: HandDeps, opts: LocalMcpHandOptions = {}): LocalMcpHand {
  const url = opts.url?.trim() || process.env.DOT_LOCALMCP_URL?.trim() || LOCALMCP_DEFAULT_URL;
  const keyFile = expandHome(
    opts.keyFile?.trim() || process.env.DOT_LOCALMCP_KEY_FILE?.trim() || LOCALMCP_DEFAULT_KEY_FILE,
  );
  const timeoutMs = opts.timeoutMs ?? LOCALMCP_DEFAULT_TIMEOUT_MS;
  const injectedKey = opts.key === undefined ? undefined : opts.key.trim();
  /** 本次进程见过的 key，只用来脱敏；不进任何产物。 */
  const knownKeys = new Set<string>();
  if (injectedKey !== undefined && injectedKey !== "") knownKeys.add(injectedKey);

  let client: McpHttpClient | null = null;
  let clientKey: string | null = null;

  const readKey = (): string | null => {
    let key = injectedKey ?? "";
    if (injectedKey === undefined) key = readLocalMcpKey(keyFile) ?? "";
    if (key === "") return null;
    knownKeys.add(key);
    return key;
  };

  const redact = (text: string): string => {
    let out = text;
    for (const key of [...knownKeys].sort((a, b) => b.length - a.length)) {
      out = out.split(key).join("【已隐藏】");
    }
    return out;
  };

  const clientFor = (key: string): McpHttpClient => {
    if (client === null || clientKey !== key) {
      client = new McpHttpClient({
        url,
        headers: { "x-secret-key": key },
        transport: opts.transport,
        timeoutMs,
        clientName: "dot-core-localmcp",
      });
      clientKey = key;
    }
    return client;
  };

  const shouldResetClient = (code: string): boolean =>
    code !== "unauthorized" && code !== "forbidden" && code !== "tool_error" && code !== "localmcp_tool_error";

  const call = async (toolName: string, args: Record<string, unknown>): Promise<LocalMcpCallResult> => {
    const key = readKey();
    if (key === null) {
      return {
        ok: false,
        code: "key_missing",
        detail: `本机 LocalMCP 密钥不可用（读不到或为空）：${keyFile}`,
      };
    }
    let res;
    try {
      res = await clientFor(key).callTool(toolName, args);
    } catch (err) {
      client = null;
      clientKey = null;
      return {
        ok: false,
        code: "localmcp_tool_error",
        detail: redact(err instanceof Error ? err.message : String(err)),
      };
    }
    if (!res.ok) {
      if (shouldResetClient(res.code)) {
        client = null;
        clientKey = null;
      }
      if (res.code === "tool_error") {
        const split = splitToolErrorCode(redact(res.detail), "localmcp_tool_error");
        return { ok: false, code: split.code, detail: split.detail };
      }
      return { ok: false, code: res.code, detail: redact(res.detail) };
    }
    const raw = toolResultText(res.result);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return {
        ok: false,
        code: "localmcp_bad_json",
        detail: `本机 LocalMCP 返回的不是 JSON（前 ${Math.min(redact(raw).length, 160)} 字）`,
      };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, code: "localmcp_bad_json", detail: "本机 LocalMCP 返回的 JSON 不是对象" };
    }
    const obj = parsed as Record<string, unknown>;
    if (obj["ok"] === false) {
      const errField = obj["error"];
      let rawError: string | undefined;
      let errDetail: string | undefined;
      if (typeof errField === "string") {
        rawError = textOf(errField);
      } else if (errField !== null && typeof errField === "object") {
        const e = asRecord(errField);
        rawError = textOf(e["code"]) ?? textOf(e["error"]);
        errDetail = textOf(e["detail"]) ?? textOf(e["message"]);
      }
      if (rawError === undefined) rawError = textOf(obj["code"]);
      const rawMessage = textOf(obj["message"]);
      const rawDetail = errDetail ?? textOf(obj["detail"]) ?? rawMessage ?? rawError ?? "本机 LocalMCP 工具返回失败";
      let code = "localmcp_tool_error";
      if (rawError !== undefined && /^[a-z][a-z0-9_]{1,40}$/.test(rawError)) code = rawError;
      const split = splitToolErrorCode(rawDetail, code);
      return { ok: false, code: split.code, detail: redact(split.detail) };
    }
    const clean = redactValue(obj, redact) as Record<string, unknown>;
    return { ok: true, data: clean };
  };

  const spec: HandSpec<LocalMcpContext> = {
    toolName: LOCALMCP_TOOL_NAME,
    gateTool: LOCALMCP_TOOL_NAME,
    normalize: (req) => normalizeLocalMcpAction(req.action),
    badActionText: LOCALMCP_ACTION_HELP,

    prepare(_d, _task, action, req): HandPrepareResult<LocalMcpContext> {
      const typed = action as LocalMcpAction;
      const params = filterLocalMcpParams(typed, asRecord(req.params));
      const bad = validateLocalMcpRequest(typed, params);
      if (bad !== null) return { ok: false, code: "bad_action", text: bad };
      if (readKey() === null) {
        return {
          ok: false,
          code: "failed",
          text:
            `本机 LocalMCP 读不到密钥：请在 ${keyFile} 里提供 key（JSON 字段 key，或一行明文）；` +
            "不要把 key 发给我或贴进聊天、日志。",
        };
      }
      return { ok: true, ctx: { action: typed, params } };
    },

    gateInput(action, _req, ctx): GateInput {
      const typed = action as LocalMcpAction;
      return {
        tool: LOCALMCP_TOOL_NAME,
        action: typed,
        args: {
          ...ctx.params,
          action: typed,
          side_effect: isLocalMcpReadOnly(typed) ? "safe" : "unknown",
        },
      };
    },

    adjustVerdict(verdict, action) {
      return adjustLocalMcpVerdict(verdict, action);
    },

    // 不声明 approvalPolicy：写动作走默认 auto + judgeNeeded=true，交给模型审批员 / 请示卡，
    // 不改成 "always"（不抢现有审批口径，也不吃「同类只问一次」）。
    approvalCard(action, _req, ctx) {
      return approvalCardOf(action as LocalMcpAction, ctx.params);
    },

    subjectParams(action, _req, ctx) {
      return { ...ctx.params, action };
    },

    snapshotTarget() {
      return null;
    },

    lockResource() {
      return null;
    },

    async act(action, _req, ctx): Promise<HandActResult> {
      const typed = action as LocalMcpAction;
      const out = await call(LOCALMCP_TOOL_MAP[typed], ctx.params);
      if (!out.ok) throw new LocalMcpHandError(out.code, redact(out.detail));
      const maxChars =
        typed === "result"
          ? intIn(
              ctx.params["max_chars"],
              LOCALMCP_MAX_CHARS_DEFAULT,
              LOCALMCP_MAX_CHARS_MIN,
              LOCALMCP_MAX_CHARS_MAX,
            )
          : LOCALMCP_MAX_CHARS_DEFAULT;
      const summary = redact(formatLocalMcpSummary(typed, out.data, maxChars));
      return { data: out.data, summary };
    },

    errorCode(err) {
      return err instanceof LocalMcpHandError ? err.code : "unexpected";
    },

    resultArtifact(action, _req, ctx, extra) {
      return { ok: true, tool: LOCALMCP_TOOL_NAME, action, params: ctx.params, data: extra.data };
    },
  };

  return {
    url,
    keyFile,
    run: (req: HandRequest, overrides?: HandRunOverrides) => runHandShell(deps, req, spec, overrides),
  };
}
