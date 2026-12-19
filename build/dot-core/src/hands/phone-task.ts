/**
 * src/hands/phone-task.ts —— 手机任务手：把事交给手机上的言出（Mika）去做。
 *
 * 与只读的 phone 手（hands/phone.ts）共用同一份手机 MCP 连接与令牌
 * （src/phone-mcp.ts）：默认 http://127.0.0.1:8765/mcp，token 读
 * ~/.allbot/dot/phone-mcp-token。手机侧工具名与参数上限照
 * allbot-src/mobile/.../mcp/McpTaskTools.kt 与 RemoteTaskService.kt：
 *   run → mika_run_task（goal ≤4000，conversation 形如 mcp-<uuid>）
 *   status → mika_task_status（task_id）
 *   wait → mika_wait_task（task_id，timeout_s 1..50；这里限 1..8，避免同步等太久卡住语音/飞书请求）
 *   answer → mika_answer（task_id，text ≤2000）
 *   steer → mika_steer_task（task_id，text ≤4000）
 *   cancel → mika_cancel_task（task_id）
 *   list → mika_list_tasks（limit 1..50，默认 10）
 *
 * 闸门口径：list/status/wait 是只读，压到 1 档直接做；run/answer/steer/cancel
 * 抬到 4 档并声明审批策略 "always"——每次都出请示卡，不吃 auto_approve_max_tier
 * 自动同意，也不吃「同类只问一次」。手机上付款/确认/交接本人的步骤永远留在手机上
 * （手机回 waiting_on_phone），alldot 只如实转述，不替用户批准。
 */

import type { GateInput, TierVerdict } from "../gate/types.ts";
import type { McpTransport } from "../mcp/client.ts";
import {
  asRecord,
  createPhoneMcpClient,
  fmtMs,
  intIn,
  textOf,
} from "../phone-mcp.ts";
import type {
  HandActResult,
  HandApprovalCard,
  HandDeps,
  HandOutcome,
  HandPrepareResult,
  HandRequest,
  HandRunOverrides,
  HandSpec,
} from "./hand.ts";
import { runHandShell } from "./hand.ts";

export const PHONE_TASK_TOOL_NAME = "phone_task";

export const PHONE_TASK_ACTIONS = ["list", "status", "wait", "run", "answer", "steer", "cancel"] as const;
export type PhoneTaskAction = (typeof PHONE_TASK_ACTIONS)[number];

/** 只读：看任务、等任务。写手机的动作只有四个。 */
export const PHONE_TASK_READONLY_ACTIONS: readonly PhoneTaskAction[] = Object.freeze([
  "list",
  "status",
  "wait",
]);
export const PHONE_TASK_WRITE_ACTIONS: readonly PhoneTaskAction[] = Object.freeze([
  "run",
  "answer",
  "steer",
  "cancel",
]);

/** alldot 动作 → 言出 MCP 工具名。 */
export const PHONE_TASK_TOOL_MAP: Readonly<Record<PhoneTaskAction, string>> = Object.freeze({
  list: "mika_list_tasks",
  status: "mika_task_status",
  wait: "mika_wait_task",
  run: "mika_run_task",
  answer: "mika_answer",
  steer: "mika_steer_task",
  cancel: "mika_cancel_task",
});

/** 与手机侧 RemoteTaskService 的常量对齐。 */
export const PHONE_TASK_GOAL_MAX = 4_000;
export const PHONE_TASK_ANSWER_MAX = 2_000;
export const PHONE_TASK_STEER_MAX = 4_000;
export const PHONE_TASK_LIST_DEFAULT = 10;
export const PHONE_TASK_LIST_MAX = 50;
/**
 * 手机侧 wait 上限 50 秒；这里只同步等 8 秒：2026-12-19 账本实测 wait 长尾最大 45.4s，
 * 会把语音/飞书请求和派发 tick 卡住。改成短等：没变化就返回当前状态，让工人先回话、稍后再查；
 * 手机上的任务本身不受影响（wait 只读，不会取消任务）。
 */
export const PHONE_TASK_WAIT_DEFAULT_S = 8;
export const PHONE_TASK_WAIT_MAX_S = 8;
/** 只有 phone_task wait 调用用这条超时：手机侧最多等 8 秒，客户端留 20 秒余量给公网中继；超时只放弃这次查询，不取消手机任务。 */
export const PHONE_TASK_MCP_TIMEOUT_MS = 20_000;

export const PHONE_TASK_ACTION_HELP =
  "手机任务只认这些动作：list（最近任务，可带 limit 1..50 默认 10）/ " +
  "status（一个任务的状态，要 task_id）/ wait（等它变化，要 task_id，可带 timeout_s 1..8 默认 8，最多等 8 秒；没变化就先回话，稍后再查）/ " +
  "run（把事交给手机上的言出做，要 goal，可选 conversation）/ " +
  "answer（回答任务里的提问，要 task_id、text）/ steer（给运行中的任务补要求，要 task_id、text）/ " +
  "cancel（取消任务，要 task_id）。list/status/wait 直接做；run/answer/steer/cancel 每次都要人点同意。";

export function normalizePhoneTaskAction(action: unknown): PhoneTaskAction | null {
  const a = typeof action === "string" ? action.trim().toLowerCase() : "";
  if (a === "") return null;
  const alias: Record<string, PhoneTaskAction> = {
    list: "list",
    tasks: "list",
    "列表": "list",
    "任务列表": "list",
    status: "status",
    state: "status",
    "状态": "status",
    wait: "wait",
    "等待": "wait",
    run: "run",
    start: "run",
    task: "run",
    "执行": "run",
    "下发": "run",
    answer: "answer",
    reply: "answer",
    "回答": "answer",
    steer: "steer",
    instruct: "steer",
    "补充": "steer",
    cancel: "cancel",
    stop: "cancel",
    "取消": "cancel",
  };
  return alias[a] ?? null;
}

export function isPhoneTaskReadOnly(action: string | undefined): boolean {
  if (action === undefined) return false;
  return (PHONE_TASK_READONLY_ACTIONS as readonly string[]).includes(action);
}

export function isPhoneTaskWrite(action: string | undefined): boolean {
  if (action === undefined) return false;
  return (PHONE_TASK_WRITE_ACTIONS as readonly string[]).includes(action);
}

/** 言出只认 `mcp-<uuid>`（RemoteTaskService.isConversation）。 */
const CONVERSATION_RE = /^mcp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 按码点截断，别把代理对劈开。 */
function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/** 按言出 MCP 的工具契约裁剪参数，默认值与它对上，多余键一律不递。 */
export function filterPhoneTaskParams(
  action: PhoneTaskAction,
  raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const p = raw ?? {};
  const taskId = textOf(p["task_id"]) ?? textOf(p["taskId"]) ?? "";
  const text = textOf(p["text"]) ?? textOf(p["goal"]) ?? "";
  switch (action) {
    case "list":
      return { limit: intIn(p["limit"], PHONE_TASK_LIST_DEFAULT, 1, PHONE_TASK_LIST_MAX) };
    case "status":
    case "cancel":
      return taskId === "" ? {} : { task_id: taskId };
    case "wait":
      return {
        ...(taskId === "" ? {} : { task_id: taskId }),
        timeout_s: intIn(p["timeout_s"], PHONE_TASK_WAIT_DEFAULT_S, 1, PHONE_TASK_WAIT_MAX_S),
      };
    case "run": {
      const out: Record<string, unknown> = { goal: cut(text, PHONE_TASK_GOAL_MAX) };
      const conversation = textOf(p["conversation"]);
      if (conversation !== undefined) out["conversation"] = conversation;
      return out;
    }
    case "answer":
      return { ...(taskId === "" ? {} : { task_id: taskId }), text: cut(text, PHONE_TASK_ANSWER_MAX) };
    case "steer":
      return { ...(taskId === "" ? {} : { task_id: taskId }), text: cut(text, PHONE_TASK_STEER_MAX) };
    default:
      return {};
  }
}

/** 必填项与形状检查；返回一句给人看的话，没问题返回 null。 */
export function validatePhoneTaskRequest(
  action: PhoneTaskAction,
  params: Record<string, unknown>,
): string | null {
  const taskId = textOf(params["task_id"]);
  if (action !== "list" && action !== "run" && taskId === undefined) {
    return `phone_task ${action} 要 task_id（先用 list 或 run 拿任务号）。`;
  }
  switch (action) {
    case "run": {
      const goal = textOf(params["goal"]);
      if (goal === undefined) return "phone_task run 要 goal：用一句话说清要手机做什么。";
      const conversation = textOf(params["conversation"]);
      if (conversation !== undefined && !CONVERSATION_RE.test(conversation)) {
        return "conversation 必须是之前任务返回的编号（形如 mcp-<uuid>）。";
      }
      return null;
    }
    case "answer":
    case "steer":
      return textOf(params["text"]) === undefined
        ? `phone_task ${action} 要 text。`
        : null;
    default:
      return null;
  }
}

export class PhoneTaskHandError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PhoneTaskHandError";
    this.code = code;
  }
}

/** 网络/网关层失败：手机端可能已经收到请求，结果未知（不能当作没发生）。 */
function isUncertainOutcome(code: string): boolean {
  return code === "timeout" || code === "transport_error" || code === "bad_response" || /^http_5\d\d$/.test(code);
}

/** 只读动作最多 1 档 allow；写动作抬到 4 档 ask。deny/human 保持原判，不偷偷放行。 */
export function adjustPhoneTaskVerdict(verdict: TierVerdict, action: string | undefined): TierVerdict {
  if (action === undefined) return verdict;
  if (verdict.handling === "deny" || verdict.handling === "human") return verdict;
  if (isPhoneTaskReadOnly(action)) {
    if (verdict.dataClass !== undefined) return verdict;
    return {
      tier: 1,
      rule: "phone_task_readonly",
      reason: "手机任务只读查询（看任务、等任务，不写手机）",
      handling: "allow",
      sideEffect: "safe",
      judgeNeeded: false,
    };
  }
  if (!isPhoneTaskWrite(action)) return verdict;
  return {
    tier: (Math.max(4, verdict.tier) as TierVerdict["tier"]),
    rule: "phone_task_write",
    reason: `把事交给手机执行（${action}）：每次都要人点头`,
    handling: "ask",
    sideEffect: "unknown",
    judgeNeeded: false,
  };
}

export interface PhoneTaskHandOptions {
  /** 覆盖 config.phone.mcp_url。 */
  mcpUrl?: string;
  /** 覆盖 config.phone.token_file（~ 展开为 homedir）。 */
  tokenFile?: string;
  /** 测试注入：给了就不再读 token 文件。 */
  token?: string;
  /** 测试注入：不连真 MCP 服务器。 */
  transport?: McpTransport;
  timeoutMs?: number;
}

export interface PhoneTaskHand {
  run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome>;
  readonly mcpUrl: string;
  readonly tokenFile: string;
}

interface PhoneTaskContext {
  action: PhoneTaskAction;
  params: Record<string, unknown>;
  taskId: string;
}

function firstString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

const STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  starting: "刚开始",
  running: "进行中",
  queued: "排队中",
  paused: "已暂停",
  waiting_for_answer: "在等你回答",
  waiting_on_phone: "要在手机上由本人操作",
  done: "已完成",
  failed: "没做成",
  cancelled: "已取消",
});

export function phoneTaskStatusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

/** 一个任务此刻的样子：状态、进度、问题、结果、继续用的 conversation。 */
function renderTask(obj: Record<string, unknown>): string[] {
  const status = firstString(obj["status"]) ?? "unknown";
  const parts: string[] = [`状态：${phoneTaskStatusLabel(status)}（${status}）`];
  const step = typeof obj["step"] === "number" ? obj["step"] : null;
  if (step !== null) parts.push(`第 ${step} 步`);
  const progress = textOf(obj["progress"]);
  if (progress !== undefined) parts.push(`进度：${progress}`);
  const question = textOf(obj["question"]);
  if (question !== undefined) parts.push(`它在问：${question}`);
  const options = Array.isArray(obj["options"]) ? obj["options"] : [];
  if (options.length > 0) {
    parts.push(`可选：${options.map((o) => (typeof o === "string" ? o : JSON.stringify(o))).join(" / ")}`);
  }
  const answer = textOf(obj["answer"]);
  if (answer !== undefined) parts.push(`结果：${answer}`);
  const reason = textOf(obj["reason"]);
  if (reason !== undefined && answer === undefined) parts.push(`原因：${reason}`);
  if (obj["verified"] === true) parts.push("已复核通过");
  if (obj["verified"] === false) parts.push("复核没通过");
  const steers = Array.isArray(obj["steers"]) ? obj["steers"] : [];
  if (steers.length > 0) parts.push(`补过 ${steers.length} 条要求`);
  if (status === "waiting_on_phone") {
    parts.push("这一步要在手机上由你本人操作，远程不能批准；请在手机上处理，或让我取消");
  }
  return parts;
}

export function formatPhoneTaskSummary(action: PhoneTaskAction, obj: Record<string, unknown>): string {
  switch (action) {
    case "list": {
      const tasks = Array.isArray(obj["tasks"]) ? obj["tasks"] : [];
      const lines = tasks.map((item) => {
        const t = asRecord(item);
        const id = firstString(t["task_id"]) ?? "未知任务号";
        const status = firstString(t["status"]) ?? "unknown";
        const goal = firstString(t["goal"]) ?? "(没写目标)";
        const at = fmtMs(t["started_at_ms"]);
        return `· ${id}｜${phoneTaskStatusLabel(status)}（${status}）｜${at}｜${goal}`;
      });
      return [`手机最近任务 ${tasks.length} 个：`, ...lines].join("\n");
    }
    case "status":
    case "wait": {
      const taskId = firstString(obj["task_id"]) ?? "未知任务号";
      const status = firstString(obj["status"]) ?? "unknown";
      const terminal = status === "done" || status === "failed" || status === "cancelled";
      const changed = action === "wait" ? (obj["changed"] === true ? "（有变化）" : "（这段时间没变化）") : "";
      const conversation = textOf(obj["conversation"]);
      const followUp =
        action === "wait" && obj["changed"] !== true
          ? terminal
            ? ["任务已经结束，结果见上。"]
            : status === "waiting_for_answer"
              ? ["它在等你回答：用 phone_task answer 回它，回答后结果才会出来。"]
              : status === "waiting_on_phone"
                ? ["处理好后稍后再查。"]
                : ["还在手机执行，结果还没出来；先回话，稍后再用 phone_task status 查（wait 一次最多等 8 秒，不要连着等）。"]
          : [];
      return [
        `手机任务 ${taskId}${changed}`,
        ...renderTask(obj),
        ...followUp,
        ...(conversation === undefined ? [] : [`继续这个对话用：${conversation}`]),
      ].join("\n");
    }
    case "run": {
      const taskId = firstString(obj["task_id"]) ?? "未知任务号";
      const conversation = textOf(obj["conversation"]);
      const status = firstString(obj["status"]) ?? "";
      const terminal = status === "done" || status === "failed" || status === "cancelled";
      return [
        `已交给手机，任务号 ${taskId}`,
        ...renderTask(obj),
        ...(conversation === undefined ? [] : [`继续这个对话用：${conversation}`]),
        ...(terminal ? [] : ["接下来用 phone_task status/wait 跟进；需要回答时用 answer。"]),
      ].join("\n");
    }
    case "answer": {
      const taskId = firstString(obj["task_id"]) ?? "未知任务号";
      return `已把回答交给手机任务 ${taskId}（${obj["accepted"] === true ? "已收到" : "没确认"}）。`;
    }
    case "steer": {
      const taskId = firstString(obj["task_id"]) ?? "未知任务号";
      const messageId = firstString(obj["message_id"]);
      return (
        `已给手机任务 ${taskId} 补要求${messageId === undefined ? "" : `（消息 ${messageId}）`}：已排队，不代表已经执行；` +
        "用 status 看它有没有被处理。"
      );
    }
    case "cancel": {
      const taskId = firstString(obj["task_id"]) ?? "未知任务号";
      const status = textOf(obj["status"]);
      return `已请求取消手机任务 ${taskId}（${obj["cancelled"] === true ? "已接受" : "没接受"}${status === undefined ? "" : `，当前 ${phoneTaskStatusLabel(status)}`}）。`;
    }
    default:
      return `手机返回：${JSON.stringify(obj).slice(0, 4000)}`;
  }
}

function render(action: PhoneTaskAction, obj: Record<string, unknown>): HandActResult {
  return { data: obj, summary: formatPhoneTaskSummary(action, obj) };
}

function approvalCardOf(action: PhoneTaskAction, params: Record<string, unknown>): HandApprovalCard {
  const goal = textOf(params["goal"]);
  const text = textOf(params["text"]);
  const taskId = textOf(params["task_id"]) ?? "?";
  const goalText = cut(goal ?? "(没写目标)", 300);
  const textText = cut(text ?? "", 300);
  const what =
    action === "run"
      ? `把这件事交给手机上的言出做：${goalText}`
      : action === "answer"
        ? `替手机任务 ${taskId} 回答：${textText}`
        : action === "steer"
          ? `给手机任务 ${taskId} 补一句要求：${textText}`
          : `取消手机任务 ${taskId}`;
  // 飞书审批卡只显示 title 和 detail.question（detail.detail 不会上卡）：
  // 标题带目标和短句，正文带完整动作参数，用户点同意前就能看清要手机做什么。
  const title =
    action === "run"
      ? `手机任务需要你同意：${cut(goal ?? "(没写目标)", 30)}`
      : action === "answer"
        ? `手机任务需要你同意：回答任务 ${taskId}`
        : action === "steer"
          ? `手机任务需要你同意：补充要求 ${taskId}`
          : `手机任务需要你同意：取消任务 ${taskId}`;
  const question =
    action === "run"
      ? `允许让手机上的言出执行「${goalText}」吗？`
      : action === "answer"
        ? `允许替手机任务 ${taskId} 回答「${textText}」吗？`
        : action === "steer"
          ? `允许给手机任务 ${taskId} 补一句要求「${textText}」吗？`
          : `允许取消手机任务 ${taskId} 吗？`;
  return {
    args: { action, ...params },
    title,
    detail: {
      question,
      options: ["同意", "拒绝"],
      detail: what,
      note: "手机上付款、确认、交接本人的步骤会留在手机上等你操作，远程不会替你批准。",
    },
  };
}

/** 造一只手机任务手。token 每次调用现读；变化时重建 MCP client。 */
export function createPhoneTaskHand(deps: HandDeps, opts: PhoneTaskHandOptions = {}): PhoneTaskHand {
  const baseClient = {
    mcpUrl: opts.mcpUrl ?? deps.config.phone.mcp_url,
    tokenFile: opts.tokenFile ?? deps.config.phone.token_file,
    token: opts.token,
    transport: opts.transport,
  };
  const phoneMcp = createPhoneMcpClient({
    ...baseClient,
    timeoutMs: opts.timeoutMs,
    clientName: "dot-core-phone-task",
  });
  // 只给 wait 用 60 秒超时；list/status/run 等仍走默认 30 秒，卡死时不会多等 30 秒。
  const waitMcp = createPhoneMcpClient({
    ...baseClient,
    timeoutMs: opts.timeoutMs ?? PHONE_TASK_MCP_TIMEOUT_MS,
    clientName: "dot-core-phone-task-wait",
  });
  const { mcpUrl, tokenFile } = phoneMcp;

  const spec: HandSpec<PhoneTaskContext> = {
    toolName: PHONE_TASK_TOOL_NAME,
    gateTool: PHONE_TASK_TOOL_NAME,
    normalize: (req) => normalizePhoneTaskAction(req.action),
    badActionText: PHONE_TASK_ACTION_HELP,

    prepare(d, task, action, req): HandPrepareResult<PhoneTaskContext> {
      if (d.config.phone.enabled === false) {
        return { ok: false, code: "disabled", text: "手机任务手已关闭（config.phone.enabled=false）。" };
      }
      const typed = action as PhoneTaskAction;
      const params = filterPhoneTaskParams(typed, asRecord(req.params));
      const bad = validatePhoneTaskRequest(typed, params);
      if (bad !== null) return { ok: false, code: "bad_action", text: bad };
      if (phoneMcp.readToken() === null) {
        return {
          ok: false,
          code: "failed",
          text:
            `手机任务手读不到令牌：请把言出 USB 连接信息里的 token 写到 ${tokenFile}` +
            "（一行明文，保存后重试）；不要把 token 发给我或贴进聊天、日志。",
        };
      }
      return { ok: true, ctx: { action: typed, params, taskId: task.id } };
    },

    gateInput(action, _req, ctx): GateInput {
      const typed = action as PhoneTaskAction;
      return {
        tool: PHONE_TASK_TOOL_NAME,
        action: typed,
        args: { action: typed, side_effect: isPhoneTaskReadOnly(typed) ? "safe" : "unknown", ...ctx.params },
      };
    },

    adjustVerdict(verdict, action) {
      return adjustPhoneTaskVerdict(verdict, action);
    },

    approvalPolicy(action) {
      return isPhoneTaskWrite(action) ? { mode: "always" } : { mode: "auto" };
    },

    approvalCard(action, _req, ctx) {
      return approvalCardOf(action as PhoneTaskAction, ctx.params);
    },

    subjectParams(action, _req, ctx) {
      return { action, ...ctx.params };
    },

    snapshotTarget() {
      return null;
    },

    lockResource() {
      return null;
    },

    async act(action, _req, ctx): Promise<HandActResult> {
      const typed = action as PhoneTaskAction;
      const client = typed === "wait" ? waitMcp : phoneMcp;
      const out = await client.call(PHONE_TASK_TOOL_MAP[typed], ctx.params);
      if (!out.ok) {
        const detail = phoneMcp.redact(out.detail);
        // 超时/断网时不知道手机有没有收到：写动作不能自动重发（会重复下发），
        // 先把「可能已经发出」说清楚，让模型先查 list/status 再决定。
        if (isUncertainOutcome(out.code)) {
          if (isPhoneTaskWrite(typed)) {
            throw new PhoneTaskHandError(
              out.code,
              `${detail}；这次是写动作，手机可能已经收到并还在执行，不要直接重发：先用 phone_task list 或 status 确认有没有收到，没收到再重试。`,
            );
          }
          if (typed === "wait") {
            throw new PhoneTaskHandError(
              out.code,
              `${detail}；只是这次等结果超时，手机上的任务不会因此取消，稍后用 phone_task status 查。`,
            );
          }
        }
        throw new PhoneTaskHandError(out.code, detail);
      }
      return render(typed, out.data);
    },

    errorCode(err) {
      return err instanceof PhoneTaskHandError ? err.code : "unexpected";
    },

    resultArtifact(action, _req, ctx, extra) {
      return { ok: true, tool: PHONE_TASK_TOOL_NAME, action, params: ctx.params, data: extra.data };
    },
  };

  return {
    mcpUrl,
    tokenFile,
    run: (req: HandRequest, overrides?: HandRunOverrides) => runHandShell(deps, req, spec, overrides),
  };
}
