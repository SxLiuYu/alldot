/**
 * local-worker-loop.ts —— 本机工人的模型步进循环（批次 3 / C5：从 local-worker.ts 搬出）。
 *
 * 这里藏着整台「模型步进 + 工具调用 + 收工判据 + 后台子任务治理」状态机：
 * 入口只有 `runWorkerLoop(ctx)`，出口只有 `RunResult`。所有按 run 建的表都在
 * `createWorkerLoopState` 里新建，绝不提到实例上（见 local-worker.ts 的 2026-11-26 注释）。
 *
 * 本文件不反向依赖 local-worker.ts 的运行期值（仅 import type）：依赖环由
 * local-worker.ts → local-worker-loop.ts 单向持有。
 */

import { createHash } from "node:crypto";
import { appendEvent, getArtifact, getTask, listOpenApprovals, listSteps, revokeApproval, setTaskState, type LedgerDb, type TaskRow } from "../ledger/index.ts";
import {
  buildCompactPrompt,
  buildCompactSummaryMessage,
  buildDefaultMicrocompactThreshold,
  estimateMessageTokens,
  formatCompactSummary,
  getAutoCompactThreshold,
  hasCompactSummaryBlock,
  maybeMicrocompactMessages,
  shouldAutoCompact,
  type AutoCompactDecision,
} from "../context/autocompact.ts";
import { scanUntrusted, wrapUntrusted } from "../security/untrusted.ts";
import { checkStall, formatAgentNotification, formatStallNotification } from "./background-agent.ts";
import { StartQueue, DEFAULT_MAX_WAITING } from "./background-queue.ts";
import { NEEDS_INPUT_PREFIX, REPEAT_LIMIT } from "./settle.ts";
import { ProgressTracker } from "../progress/index.ts";
import { workspaceFromDeclared } from "../context/index.ts";
import { declaredAllowedTools } from "../task-declared.ts";
import { judgeTier } from "../gate/judge.ts";
import type { GateInput, TierVerdict } from "../gate/types.ts";
import type { HandOutcome } from "../hands/hand.ts";
import type { HandToolSpec } from "../hands/hand-tool.ts";
import type { DotCoreConfig } from "../config.ts";
import type { ResolveTierResult } from "./profile-models.ts";
import type { LocalWorkerDeps } from "./local-worker.ts";
import {
  BASH_TOOL_NAME,
  CLEAN_BROWSER_TOOL_NAME,
  DESKTOP_TOOL_NAME,
  EMAIL_TOOL_NAME,
  EXEC_TOOL_NAME,
  FEISHU_TOOL_NAME,
  FILES_TOOL_NAME,
  LOCALMCP_TOOL_NAME,
  LOGGED_BROWSER_TOOL_NAME,
  PHONE_TASK_TOOL_NAME,
  PHONE_TOOL_NAME,
  PRACTICE_TOOL_NAME,
  WECHAT_TOOL_NAME,
  WECOM_TOOL_NAME,
} from "../hands/tool-names.ts";
import type { ToolDeclarationLike } from "../context/tool-search.ts";
import { formatToolSearchResults, searchToolDeclarations, TOOL_SEARCH_TOOL_NAME } from "../context/tool-search.ts";
import { RECALL_TOOL_NAME } from "../context/index.ts";
import { SKILLBOOK_TOOL_NAME } from "../skills/index.ts";

/** 与 scheduler.USER_CONTROL_PREFIX 同值；这里不反向 import scheduler 避免循环依赖。 */
export const USER_CONTROL_ERR_PREFIX = "[user_control]";

/**
 * 零动手收工的打回上限：全程没执行过任何动手操作就宣布完成时，打回这么多次后放行。
 * 纯问答/纯分析任务靠它兜底，不会无限转；dispatch.pushback_no_action=false 可整体关掉。
 */
export const NO_ACTION_PUSHBACK_LIMIT = 2;
/** 模型调用失败（瞬时错误）时的总尝试次数（最多重试 2 次）。 */
export const MODEL_CALL_ATTEMPTS = 3;

/**
 * 「补一句信息或改个配置就能继续」的硬失败码（施工单 C1，用户决定 1）。
 * 命中时给会话报错打 [needs-input] 前缀，settle 落 paused + blocked_on 等人补，
 * 不判 failed；其余硬失败码（denied / human_required / captcha_handoff /
 * identity_missing / control_unavailable / stale_run）要人亲自操作或已被拒，
 * 保持原来的 failed 通道。user_control 有自己的 [user_control] 前缀通道，不在这里。
 */
const NEEDS_INPUT_CODES = new Set([
  "workspace_missing",
  "scope_missing",
  "auth_failed",
  "practice_root_missing",
]);

/** 四个码拼进 detail 的中文短名（settle 那边看不到码，文案里必须带码名）。 */
const NEEDS_INPUT_CODE_LABELS: Record<string, string> = {
  workspace_missing: "缺工作区",
  scope_missing: "缺权限范围",
  auth_failed: "缺认证",
  practice_root_missing: "缺练习目录",
};

/** 「换只手也没用」的硬失败码。 */
const HARD_FAIL_CODES = new Set([
  "scope_missing",
  "denied",
  "human_required",
  "captcha_handoff",
  "identity_missing",
  "practice_root_missing",
  "workspace_missing",
  "auth_failed",
  "user_control",
  "control_unavailable",
  "stale_run",
]);

/** 「同一个错误码连击」不适用的码：外部状态没就绪，不算模型做法错。 */
const STREAK_EXEMPT = new Set([
  "awaiting_approval",
  "approval_pending",
  "approval_expired",
  "user_control",
  "control_unavailable",
]);

/** 工具名别名 → 我们的手（见 local-worker.ts 里的说明，行为逐字不变）。 */
export const TOOL_ALIASES: Record<string, string> = {
  command: EXEC_TOOL_NAME,
  run_command: EXEC_TOOL_NAME,
  exec_command: EXEC_TOOL_NAME,
  execute: EXEC_TOOL_NAME,
  shell: EXEC_TOOL_NAME,
  cmd: EXEC_TOOL_NAME,
  terminal: EXEC_TOOL_NAME,
};

/** 渠道手的只读动作。 */
export const CHANNEL_READONLY_ACTIONS: Record<string, ReadonlySet<string>> = {
  [WECOM_TOOL_NAME]: new Set(["status", "chats", "read", "history", "search"]),
  [EMAIL_TOOL_NAME]: new Set(["accounts", "list", "read"]),
  [WECHAT_TOOL_NAME]: new Set(["list", "chats", "read", "history"]),
  [FEISHU_TOOL_NAME]: new Set(["calendars", "events", "chats", "messages"]),
};

/** 渠道读动作的「同一个读」匹配键：工具 + 动作 + 关键参数。 */
export function channelReadKey(tool: string, action: string, inner: Record<string, unknown>): string {
  const stable = Object.keys(inner)
    .filter((k) => k !== "action" && k !== "limit")
    .sort()
    .map((k) => {
      const v = inner[k];
      return `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`;
    })
    .join("&");
  return `${tool}|${action}|${stable}`;
}

/** 工具声明里的名字；认不出返回 null。 */
function toolDeclName(decl: unknown): string | null {
  if (decl === null || typeof decl !== "object") return null;
  const fn = (decl as { function?: unknown }).function;
  if (fn === null || typeof fn !== "object") return null;
  const name = (fn as { name?: unknown }).name;
  return typeof name === "string" ? name : null;
}

/** 意图里显式写了产物扩展名（.md/.py/…）＝要交付文件的结构证据之一。 */
const FILE_EXT_RE = /\.(md|txt|mjs|cjs|js|ts|tsx|jsx|py|json|csv|html|htm|yaml|yml|bat|ps1)\b/i;

/** 显式禁止写文件的否定式（闭集虚词）。 */
const NO_WRITE_RE =
  /不(?:需要|要|用|得|需|必|许|该|能)?(?:写|产出|生成|创建)[^。\n]{0,6}(?:文件|文档|报告)|别(?:再|又|还)?(?:写|产出|生成|创建)[^。\n]{0,6}(?:文件|文档|报告)|无需(?:写|产出|生成|创建)[^。\n]{0,6}(?:文件|文档|报告)|勿(?:写|产出|生成|创建)[^。\n]{0,6}(?:文件|文档|报告)|无需写入/;

/** 纯回复型：只要答复当产物，不要文件。 */
const REPLY_ONLY_RE = /直接回复|仅回复/;

/**
 * 意图是否明说要产出文件（给「全读不写收工」守门用）。
 */
export function intentExpectsDeliverable(intent: string): boolean {
  const analysisOnly = /只读|只分析|仅分析|只看|只用文字|不用写|不要写|不要改|没有文件产出/.test(intent);
  if (analysisOnly && !/(写|生成|创建|保存|产出)[^。\n]{0,20}(文件|文档|报告)/.test(intent)) return false;
  if (NO_WRITE_RE.test(intent)) return false;
  if (FILE_EXT_RE.test(intent)) return true;
  if (REPLY_ONLY_RE.test(intent)) return false;
  return /(写|建|生成|保存|导出|创建|新建|输出|整理|归档|补充|更新|修复)[^。\n]{0,30}(文件|文档|报告|清单|说明|指南|表格|页面|脚本|手册|笔记)/.test(
    intent,
  );
}

/**
 * explore 只读代理的判档包装：tier ≥ 2 一律 deny。
 */
export function makeExploreJudge(
  base?: (input: GateInput) => TierVerdict,
): (input: GateInput) => TierVerdict {
  return (input: GateInput): TierVerdict => {
    const verdict = (base ?? judgeTier)(input);
    if (verdict.tier < 2) return verdict;
    return {
      ...verdict,
      handling: "deny",
      reason: `explore 只读：${verdict.reason}。写动作在本代理里不可用，不要重试，直接给出只读结论`,
    };
  };
}

/**
 * 从工具调用参数里抽出 Sentinel 分类用的动作名。
 */
export function sentinelActionForCall(name: string, args: string): string | undefined {
  void name;
  let parsed: unknown;
  try {
    parsed = JSON.parse(args === "" ? "{}" : args);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  for (const key of ["action", "op", "method"] as const) {
    const value = obj[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

/** 工具结果进模型上下文的上限（字符）。完整内容照旧写在 artifacts 里，靠 dot_recall 取。 */
export const TOOL_RESULT_MODEL_MAX_CHARS = 6_000;

/** 把工具结果裁到进模型的上限。 */
export function clipToolResultForModel(text: string, maxChars = TOOL_RESULT_MODEL_MAX_CHARS): string {
  if (maxChars <= 0 || text.length <= maxChars) return text;
  let cut = maxChars;
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return (
    `${text.slice(0, cut)}\n\n…（结果太长，只显示前面 ${cut} 字；完整内容已存进任务产物，` +
    "需要细节时用 dot_recall 按步骤/明细编号取，不要重复同一个调用。）"
  );
}

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: string;
}

export interface WorkerMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
}

export interface ModelUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface ModelTurn {
  text: string;
  toolCalls: ToolCallRequest[];
  usage?: ModelUsage;
}

export type ModelComplete = (input: {
  messages: WorkerMessage[];
  tools: unknown[];
  timeoutMs?: number;
  maxTokens?: number;
  sessionId?: string;
}) => Promise<ModelTurn>;

export type ModelPoolErrorKind = "config" | "unreachable" | "http" | "timeout" | "invalid";

export class ModelPoolError extends Error {
  readonly kind: ModelPoolErrorKind;
  readonly status: number | null;

  constructor(kind: ModelPoolErrorKind, message: string, status: number | null = null) {
    super(message);
    this.name = "ModelPoolError";
    this.kind = kind;
    this.status = status;
  }
}

/** 哪些模型池错误值得再用同一档重试：超时、断网、429/502/503/504。4xx（除 429）不重试。 */
export function isRetryableModelError(err: unknown): boolean {
  if (!(err instanceof ModelPoolError)) return false;
  if (err.kind === "timeout" || err.kind === "unreachable") return true;
  return err.kind === "http" && err.status !== null && [429, 502, 503, 504].includes(err.status);
}

/** 父工人持有的后台登记（队列只对 explore 后台生效；general 后台不排队）。 */
export interface BackgroundChildRun {
  taskId: string;
  description: string;
  agent: "general" | "explore";
  startedAt: number;
  lastProgressAt: number;
  progressSeen: number;
  reminders: number;
  lastReminderAt?: number;
  aborted: boolean;
  stoppedBy?: "model";
  outcome?: { status: "ok" | "error"; error?: string; text?: string };
  inbox: { drain(): string[]; push(message: string): void };
  promise: Promise<{ status: "ok" | "error"; error?: string; text?: string }>;
}

export interface BackgroundState {
  runs: Map<string, BackgroundChildRun>;
  queue: StartQueue;
}

/** runLoop 的子工人参数：父任务派出来的子工人工具表/步数/上下文都与父不同。 */
export interface RunLoopSub {
  isSub: boolean;
  maxSteps?: number;
  /** 父任务显式给了 max_steps 时不再自动延展预算。 */
  budgetExplicit?: boolean;
  onProgress?: () => void;
  inbox?: { drain(): string[] };
  isAborted?: () => boolean;
  readOnlyJudge?: boolean;
}

export interface RunResult {
  status: "ok" | "error";
  error?: string;
  text?: string;
}

/** R1：单次 run 的计数器与判据承载（状态按 run 建、绝不提到实例）。 */
export interface RunBookkeeping {
  markExecuted(dedupeKey: string): boolean;
  wasExecuted(dedupeKey: string): boolean;
  markMidRunNudge(): boolean;
  nudgeState(): boolean;
  markBudgetNudge(): boolean;
  resetBudgetNudge(): void;
  pushback(kind: "noAction" | "noWrite"): { count: number; lastChance: boolean };
  pushbackCount(kind: "noAction" | "noWrite"): number;
}

function createRunBookkeeping(): RunBookkeeping {
  const executedThisRun = new Set<string>();
  let midRunNudgeDone = false;
  let budgetNudgeDone = false;
  let noActionPushbacks = 0;
  let noWritePushbacks = 0;
  return {
    markExecuted(dedupeKey) {
      if (executedThisRun.has(dedupeKey)) return true;
      executedThisRun.add(dedupeKey);
      return false;
    },
    wasExecuted(dedupeKey) {
      return executedThisRun.has(dedupeKey);
    },
    markMidRunNudge() {
      if (midRunNudgeDone) return false;
      midRunNudgeDone = true;
      return true;
    },
    nudgeState() {
      return midRunNudgeDone;
    },
    markBudgetNudge() {
      if (budgetNudgeDone) return false;
      budgetNudgeDone = true;
      return true;
    },
    resetBudgetNudge() {
      budgetNudgeDone = false;
    },
    pushback(kind) {
      if (kind === "noAction") {
        const count = noActionPushbacks + 1;
        noActionPushbacks = count;
        return { count, lastChance: count >= NO_ACTION_PUSHBACK_LIMIT };
      }
      const count = noWritePushbacks + 1;
      noWritePushbacks = count;
      return { count, lastChance: count >= NO_ACTION_PUSHBACK_LIMIT };
    },
    pushbackCount(kind) {
      return kind === "noAction" ? noActionPushbacks : noWritePushbacks;
    },
  };
}

/** 安全收口：brief/error 里可能有绝对路径的用户名、token、密码。 */
function scrubDelegateText(text: string): string {
  return text
    .replace(/([A-Za-z]:\\Users\\)[^\\\s"'，。；：]+/gi, "$1<用户>")
    .replace(/([\/]Users\/)[^\/\s"'，。；：]+/gi, "$1<用户>/")
    .replace(/([\/]home\/)[^\/\s"'，。；：]+/gi, "$1<用户>/")
    .replace(/\bBearer\s+\S+/gi, "Bearer <已脱敏>")
    .replace(/\b(token|api[_-]?key|password|secret|passwd)\s*[=:]\s*\S+/gi, "$1=<已脱敏>")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "<已脱敏>");
}

export async function rememberDelegateFailure(
  brief: string,
  errorText: string,
  log: (level: "info" | "warn" | "error", message: string) => void,
): Promise<void> {
  try {
    const { getMemoryStore } = await import("../memory/index.ts");
    const cleanBrief = scrubDelegateText(brief.replace(/\s+/g, " ").trim());
    const cleanError = scrubDelegateText(errorText.replace(/\s+/g, " ").trim().slice(0, 200));
    const content = `派子任务失败：${cleanBrief.slice(0, 120)}；原因：${cleanError}`;
    const keywords: string[] = [];
    const push = (word: string): void => {
      const w = word.toLowerCase();
      if (w.length >= 2 && w.length <= 24 && !keywords.includes(w)) keywords.push(w);
    };
    for (const seg of cleanBrief.split(/[\s,.;:!?，。；：！？、/\\|]+/)) {
      if (/^[\p{Script=Han}]+$/u.test(seg)) {
        for (let i = 0; i < seg.length; i += 4) push(seg.slice(i, i + 6));
      } else {
        push(seg);
      }
    }
    getMemoryStore().add("task", content, {
      scope: keywords.slice(0, 5),
      confidence: 0.5,
      source: "delegate",
    });
  } catch {
    log("warn", "子任务失败记忆没写成");
  }
}

/** 后台子任务终态收口：把已失败的后台任务也沉一条记忆（和同步子任务同口径）。 */
async function rememberBackgroundFailures(
  runs: Map<string, BackgroundChildRun>,
  remembered: WeakSet<BackgroundChildRun>,
  log: (level: "info" | "warn" | "error", message: string) => void,
): Promise<void> {
  for (const run of runs.values()) {
    if (run.outcome === undefined || run.outcome.status === "ok" || run.aborted || remembered.has(run)) continue;
    remembered.add(run);
    await rememberDelegateFailure(run.description, run.outcome.error ?? "没有结论", log);
  }
}

/** 子任务没人守着时碰上要用户审批的动作：按失败收口，不能假装「等人批」。 */
export const SUBTASK_APPROVAL_FAILURE =
  "子任务需要用户审批，但子任务无人值守、不能等审批；请示卡已撤回，请换一个不需要审批的做法";

/** 撤回子任务请示卡时写进决定的统一原因。 */
export const SUBTASK_APPROVAL_REVOKE_REASON = "子任务无人值守，不能等用户审批，卡已撤回";

function revokeChildOpenApprovals(
  db: LedgerDb,
  childId: string,
  log: (level: "info" | "warn" | "error", message: string) => void,
): number {
  try {
    const openApprovals = listOpenApprovals(db, childId);
    for (const apv of openApprovals) {
      if (revokeApproval(db, apv.id, SUBTASK_APPROVAL_REVOKE_REASON)) {
        log("info", `子任务 ${childId} 的请示卡 ${apv.id} 已撤回（子任务无人值守，不能等审批）`);
      }
    }
    return openApprovals.length;
  } catch (err) {
    log("warn", `清理后台子任务 ${childId} 的请示卡失败：${(err as Error).message}`);
    return 0;
  }
}

function settleChildStatus(
  status: "completed" | "failed" | "killed",
  openApprovalCount: number,
  errorText: string | undefined,
): { status: "completed" | "failed" | "killed"; errorText: string | undefined } {
  if (status !== "completed" || openApprovalCount === 0) return { status, errorText };
  return { status: "failed", errorText: SUBTASK_APPROVAL_FAILURE };
}

/**
 * 后台子任务终态收口：撤掉它要出来的请示卡，再把账本任务落到 done/failed。
 */
export function closeBackgroundChild(
  db: LedgerDb,
  childId: string,
  status: "completed" | "failed" | "killed",
  errorText: string | undefined,
  log: (level: "info" | "warn" | "error", message: string) => void,
  conclusion?: string,
): void {
  const openApprovalCount = revokeChildOpenApprovals(db, childId, log);
  const settled = settleChildStatus(status, openApprovalCount, errorText);
  try {
    setTaskState(db, childId, settled.status === "completed" ? "done" : "failed", {
      reason:
        settled.status === "completed"
          ? `后台子任务做完${conclusion !== undefined && conclusion.trim() !== "" ? `：${conclusion.trim().slice(0, 1200)}` : ""}`
          : settled.status === "killed"
            ? "后台子任务被停止"
            : `后台子任务失败：${settled.errorText ?? "没有结论"}`,
      blocked_on: null,
      expect: ["queued", "running", "awaiting_approval", "paused"],
    });
  } catch (err) {
    log("warn", `后台子任务 ${childId} 收尾失败：${(err as Error).message}`);
  }
}

/** 等一个定时器（不 unref：调用方要等它落定）。 */
function sleep(ms: number): Promise<void> {
  return new Promise<void>(function onTimeout(resolve) {
    setTimeout(resolve, ms);
  });
}

function ignoreRejection(): undefined {
  return undefined;
}

function childRunStatus(run: BackgroundChildRun): "completed" | "failed" | "killed" {
  return run.outcome?.status === "ok" ? "completed" : run.aborted ? "killed" : "failed";
}

/** R7：后台子任务生命周期（等待/终态通知/停滞提醒/收工收尾/早退清理），一个深模块。 */
interface BackgroundSupervisorInput {
  db: LedgerDb;
  taskId: string;
  log: (level: "info" | "warn" | "error", message: string) => void;
  waitMs: number;
  maxParallel: number;
  failureRemembered: WeakSet<BackgroundChildRun>;
}

interface BackgroundSupervisor {
  state: BackgroundState;
  beforeModelRequest(messages: WorkerMessage[], onlyBackgroundResearch: boolean): Promise<void>;
  drainAtFinish(): Promise<{ tail: string }>;
  abandonPendingOnExit(): void;
}

function createBackgroundSupervisor(input: BackgroundSupervisorInput): BackgroundSupervisor {
  const { db, taskId, log, waitMs, maxParallel, failureRemembered } = input;
  let state!: BackgroundState;

  function onError(err: unknown): void {
    log("warn", `后台调研启动失败：${(err as Error).message}`);
  }
  state = {
    runs: new Map<string, BackgroundChildRun>(),
    queue: new StartQueue(maxParallel, DEFAULT_MAX_WAITING, { onError }),
  };

  function appendCompletedEvent(childId: string, run: BackgroundChildRun, nowMs: number, status: string): void {
    try {
      appendEvent(db, {
        task_id: taskId,
        type: "local_subagent_completed",
        payload: {
          child_task_id: childId,
          status,
          duration_ms: nowMs - run.startedAt,
          error: run.outcome?.error ?? null,
        },
      });
    } catch { /* 账本失败不影响对话继续 */ }
  }

  function reportStalledChildren(messages: WorkerMessage[], nowMs: number): void {
    for (const [childId, run] of [...state.runs]) {
      if (run.lastProgressAt > run.progressSeen) {
        run.reminders = 0;
        run.progressSeen = run.lastProgressAt;
      }
      let waitingApproval = false;
      try {
        waitingApproval = getTask(db, childId)?.state === "awaiting_approval";
      } catch { /* 查不到按不在等处理 */ }
      const stall = checkStall({
        lastProgressAt: run.lastProgressAt,
        now: nowMs,
        reminders: run.reminders,
        lastReminderAt: run.lastReminderAt,
        waitingApproval,
      });
      if (!stall.due) continue;
      run.reminders += 1;
      run.lastReminderAt = nowMs;
      messages.push({
        role: "user",
        content: formatStallNotification({
          taskId: childId,
          description: run.description,
          runningForMs: nowMs - run.startedAt,
          noProgressForMs: stall.noProgressForMs,
          nextReportInMs: stall.nextReportInMs,
        }),
      });
      log("info", `后台子任务 ${childId} 已 ${Math.round(stall.noProgressForMs / 60000)} 分钟无进展，提醒已注入父对话`);
    }
  }

  async function beforeModelRequest(messages: WorkerMessage[], onlyBackgroundResearch: boolean): Promise<void> {
    const pending: Array<Promise<unknown>> = [];
    for (const run of state.runs.values()) {
      if (run.outcome === undefined) pending.push(run.promise.then(undefined, ignoreRejection));
    }
    if (pending.length > 0) {
      const waitMsActual = onlyBackgroundResearch ? waitMs : 200;
      await Promise.race([Promise.allSettled(pending), sleep(waitMsActual)]);
    }
    await rememberBackgroundFailures(state.runs, failureRemembered, log);
    const nowMs = Date.now();
    for (const [childId, run] of [...state.runs]) {
      if (run.outcome === undefined) continue;
      const status = childRunStatus(run);
      closeBackgroundChild(db, childId, status, run.outcome.error, log, run.outcome.text);
      messages.push({
        role: "user",
        content: formatAgentNotification({
          taskId: childId,
          description: run.description,
          status,
          error: run.outcome.error,
          result: run.outcome.text,
          durationMs: nowMs - run.startedAt,
          stoppedBy: run.aborted ? "model" : undefined,
        }),
      });
      appendCompletedEvent(childId, run, nowMs, status);
      log("info", `后台子任务 ${childId} 结束（${status}），通知已注入父对话`);
      state.runs.delete(childId);
      state.queue.done(childId);
    }
    if (onlyBackgroundResearch && state.runs.size > 0) {
      const still = [...state.runs.keys()];
      messages.push({
        role: "user",
        content:
          `（后台进度）还有 ${still.length} 个调研在跑：${still.join("、")}。` +
          "它们已经派出、尚未完成；不要为同一件事重复派子任务，终态通知会自动回到你的对话。",
      });
      log("info", `工人（${taskId}）等后台调研落定超时，仍有 ${still.length} 个在跑，已提醒不要重复派`);
    }
    reportStalledChildren(messages, nowMs);
  }

  function settleFinishedForTail(): string {
    let tail = "";
    for (const [childId, run] of [...state.runs]) {
      if (run.outcome === undefined) continue;
      const status = childRunStatus(run);
      closeBackgroundChild(db, childId, status, run.outcome.error, log, run.outcome.text);
      tail += `${formatAgentNotification({
        taskId: childId,
        description: run.description,
        status,
        error: run.outcome.error,
        result: run.outcome.text,
        durationMs: Date.now() - run.startedAt,
        stoppedBy: run.aborted ? "model" : undefined,
      })}\n`;
      try {
        appendEvent(db, {
          task_id: taskId,
          type: "local_subagent_completed",
          payload: {
            child_task_id: childId,
            status,
            duration_ms: Date.now() - run.startedAt,
            error: run.outcome.error ?? null,
          },
        });
      } catch { /* 账本失败不影响收尾 */ }
      state.runs.delete(childId);
      state.queue.done(childId);
    }
    return tail;
  }

  function abandonRemaining(): string {
    let tail = "";
    for (const [childId, run] of [...state.runs]) {
      tail += `后台子任务 ${childId}（${run.description.slice(0, 80)}）仍在跑，本次先收工；它的结论稍后会写进它自己的任务账本。\n`;
      log("warn", `父任务 ${taskId} 收工，后台子任务 ${childId} 未等完`);
      try {
        appendEvent(db, {
          task_id: taskId,
          type: "local_subagent_abandoned",
          payload: { child_task_id: childId, description: run.description.slice(0, 200) },
        });
      } catch { /* 账本失败不影响收工 */ }
      state.runs.delete(childId);
    }
    return tail;
  }

  function discardPending(): string {
    let tail = "";
    for (const pendingId of state.queue.pendingKeys()) {
      tail += `后台子任务 ${pendingId} 排队未开始，本次收工丢弃。\n`;
      log("warn", `父任务 ${taskId} 收工，后台子任务 ${pendingId} 仍在排队未开始`);
      try {
        setTaskState(db, pendingId, "cancelled", {
          reason: "父任务收工，排队未开始即丢弃",
          blocked_on: null,
          expect: ["queued", "running", "awaiting_approval", "paused"],
        });
      } catch (err) {
        log("warn", `排队丢弃的子任务 ${pendingId} 收口失败：${(err as Error).message}`);
      }
    }
    return tail;
  }

  async function drainAtFinish(): Promise<{ tail: string }> {
    let tail = "";
    if (state.runs.size === 0 && state.queue.waiting() === 0) return { tail };
    state.queue.releaseAll();
    const deadline = Date.now() + 15 * 60_000;
    while ((state.runs.size > 0 || state.queue.waiting() > 0) && Date.now() < deadline) {
      await rememberBackgroundFailures(state.runs, failureRemembered, log);
      tail += settleFinishedForTail();
      if (state.runs.size === 0 && state.queue.waiting() === 0) break;
      await sleep(300);
    }
    tail += abandonRemaining();
    tail += discardPending();
    state.queue.clearPending();
    return { tail: tail.trim() };
  }

  function abandonPendingOnExit(): void {
    for (const pendingId of state.queue.pendingKeys()) {
      try {
        setTaskState(db, pendingId, "cancelled", {
          reason: "父任务提前退出，排队未开始即丢弃",
          blocked_on: null,
          expect: ["queued"],
        });
      } catch (err) {
        log("warn", `早退丢弃排队子任务 ${pendingId} 收口失败：${(err as Error).message}`);
      }
    }
    state.queue.clearPending();
  }

  return { state, beforeModelRequest, drainAtFinish, abandonPendingOnExit };
}

/**
 * R9a：工具执行前的一票否决（方案 B 强制 delegate + 任务白名单）。
 */
function preExecutionRefusal(
  call: ToolCallRequest,
  input: {
    isSub: boolean;
    mainDelegateOnly: boolean;
    names: string[];
    allowedTools: string[] | null;
  },
): { code: "bad_action"; rule: "main_delegate_only" | "task_tool_whitelist"; text: string } | null {
  if (!input.isSub && input.mainDelegateOnly && !input.names.includes(call.name)) {
    return {
      code: "bad_action",
      rule: "main_delegate_only",
      text: `主工人不能亲自执行：${call.name} 不在你的工具表里（可用的只有 ${input.names.join(" / ")}）。请改用 delegate 把这块活派给子工人。`,
    };
  }
  if (input.allowedTools !== null && !input.allowedTools.includes(call.name)) {
    return {
      code: "bad_action",
      rule: "task_tool_whitelist",
      text: `本任务不允许使用 ${call.name}；只允许用：${input.allowedTools.join(" / ")}。请改用允许的工具。`,
    };
  }
  return null;
}

/** 跨 run 已读账条目的摘要。 */
interface PriorReadSummary {
  label: string;
  resultRef: string;
  count: number;
}

/** R2：跨 run 已读账。从账本把本任务历史成功的读取捞出来。 */
function loadPriorReads(db: LedgerDb, taskId: string, isSub: boolean): Map<string, PriorReadSummary> {
  const priorReads = new Map<string, PriorReadSummary>();
  /** 从单条成功步骤解析「已读」判据；不匹配读类就返回 null。 */
  function priorReadFromStep(s: { status: string; result_ref: string | null; args_ref: string | null; tool: string | null }, ledgerDb: LedgerDb):
    { label: string; matchKey: string; resultRef: string } | null {
    if (s.status !== "succeeded" || s.result_ref === null) return null;
    const argsText = s.args_ref === null ? null : (() => {
      try {
        const art = getArtifact(ledgerDb, s.args_ref);
        return art.found ? art.content : null;
      } catch { return null; }
    })();
    const outerTool = typeof s.tool === "string" ? s.tool : "";
    if (argsText === null) return null;
    /** 从 args artifact 文本解析「动作/标签/匹配键」；不匹配读类就返回空 matchKey。 */
    function parseStepReadArgs(text: string, tool: string): { action: string; label: string; matchKey: string } {
      /** 文件读类动作的标签与匹配键（写动作不短路；键＝动作|路径）。 */
      function fileReadLabel(inner: Record<string, unknown>, action: string): { label: string; matchKey: string } {
        const label =
          (typeof inner["path"] === "string" && inner["path"]) ||
          (typeof inner["pattern"] === "string" && inner["pattern"]) ||
          (typeof inner["query"] === "string" && inner["query"]) ||
          "(没写路径)";
        if (["read", "list", "glob", "grep"].includes(action)) {
          return { label, matchKey: `${action}|${label}` };
        }
        return { label, matchKey: "" };
      }
      let action = "";
      let label = "";
      let matchKey = "";
      try {
        const outer = JSON.parse(text) as Record<string, unknown>;
        const inner =
          outer["args"] !== null && typeof outer["args"] === "object" && !Array.isArray(outer["args"])
            ? (outer["args"] as Record<string, unknown>)
            : outer;
        action = typeof inner["action"] === "string" ? inner["action"].trim().toLowerCase() : "";
        const channelActions = CHANNEL_READONLY_ACTIONS[tool];
        if (channelActions !== undefined && channelActions.has(action) && tool !== "") {
          matchKey = channelReadKey(tool, action, inner);
          const brief = Object.keys(inner)
            .filter((k) => k !== "action" && k !== "limit")
            .sort()
            .map((k) => `${k}=${String(inner[k]).slice(0, 40)}`)
            .join(", ");
          label = `${tool} ${action}${brief === "" ? "" : `（${brief}）`}`;
        } else {
          const fl = fileReadLabel(inner, action);
          label = fl.label;
          matchKey = fl.matchKey;
        }
      } catch { /* 解析不了当作不匹配 */ }
      return { action, label, matchKey };
    }
    const parsed = parseStepReadArgs(argsText, outerTool);
    if (parsed.matchKey === "") return null;
    return { label: parsed.label, matchKey: parsed.matchKey, resultRef: s.result_ref };
  }
  if (!isSub) {
    try {
      for (const s of listSteps(db, taskId)) {
        const info = priorReadFromStep(s, db);
        if (info === null) continue;
        const cur = priorReads.get(info.matchKey);
        if (cur === undefined) priorReads.set(info.matchKey, { label: info.label, resultRef: info.resultRef, count: 1 });
        else cur.count += 1;
      }
    } catch { /* 账本读不到不影响干活 */ }
  }
  return priorReads;
}

function compareReadCount(a: PriorReadSummary, b: PriorReadSummary): number {
  return b.count - a.count;
}

/** 已读清单进提示词的文案（最多 12 条）。 */
function priorReadsNotice(priorReads: Map<string, PriorReadSummary>): string {
  if (priorReads.size === 0) return "";
  const sorted = [...priorReads.values()].sort(compareReadCount);
  const items: string[] = [];
  for (const r of sorted.slice(0, 12)) {
    items.push(`  · ${r.label}${r.count > 1 ? `（读过 ${r.count} 次）` : ""}`);
  }
  return (
    "这个任务之前几轮已经读过下面这些文件（内容都在账本里，需要时用 dot_recall 按明细哈希取回）：\n" +
    items.join("\n") +
    "\n**不要再读它们**——直接基于已知内容开始写交付物。只有清单里完全没有的文件才读，且最多再读 3 个。" +
    "读完 3 个文件必须动笔，边写边补；写作过程中不许再回头重读。"
  );
}

function pickParentSurface(
  surfaces: {
    parentDecls: unknown[];
    parentNames: string[];
    directDecls?: unknown[];
    directNames?: string[];
  },
  isSub: boolean,
  mainDelegateOnly: boolean,
): { decls: unknown[]; names: string[] } {
  const direct = !isSub && !mainDelegateOnly;
  if (direct) {
    return {
      decls: surfaces.directDecls ?? surfaces.parentDecls,
      names: surfaces.directNames ?? surfaces.parentNames,
    };
  }
  return { decls: surfaces.parentDecls, names: surfaces.parentNames };
}

/** R3：本 run 的工具面、权限与判档策略。 */
function buildRunPolicy(input: {
  task: TaskRow;
  sub: RunLoopSub;
  config: DotCoreConfig;
  mainDelegateOnly: boolean;
  maxSteps: number;
  handDeps: LocalWorkerDeps["handDeps"];
  surfaces: {
    parentDecls: unknown[];
    parentNames: string[];
    directDecls?: unknown[];
    directNames?: string[];
    toolDecls: unknown[];
    toolNames: string[];
    readOnlyDecls: unknown[];
    readOnlyNames: string[];
  };
}): {
  explore: boolean;
  delegateOnly: boolean;
  decls: unknown[];
  names: string[];
  allowedTools: string[] | null;
  budget: number;
  runHandDeps: LocalWorkerDeps["handDeps"];
  runHandOverrides: { judge: (input: GateInput) => TierVerdict; denyCode: "read_only" } | undefined;
} {
  const explore = input.sub.readOnlyJudge === true;
  const delegateOnly = input.mainDelegateOnly && !input.sub.isSub;
  const parentSurface = pickParentSurface(input.surfaces, input.sub.isSub, input.mainDelegateOnly);
  const baseDecls = input.sub.isSub
    ? (explore ? input.surfaces.readOnlyDecls : input.surfaces.toolDecls)
    : parentSurface.decls;
  const baseNames = input.sub.isSub
    ? (explore ? input.surfaces.readOnlyNames : input.surfaces.toolNames)
    : parentSurface.names;
  const allowedTools = delegateOnly ? null : declaredAllowedTools(input.task);
  const decls =
    allowedTools === null
      ? baseDecls
      : baseDecls.filter((d) => {
          const n = toolDeclName(d);
          return n !== null && allowedTools.includes(n);
        });
  const names = allowedTools === null ? baseNames : baseNames.filter((n) => allowedTools.includes(n));
  const budget = input.sub.maxSteps ?? input.maxSteps;
  const runHandDeps = explore
    ? {
        ...(input.handDeps ?? {}),
        judge: makeExploreJudge(input.handDeps?.judge),
      }
    : input.handDeps;
  const runHandOverrides = explore
    ? { judge: makeExploreJudge(input.handDeps?.judge), denyCode: "read_only" as const }
    : undefined;
  return { explore, delegateOnly, decls, names, allowedTools, budget, runHandDeps, runHandOverrides };
}

/** R6：上下文压缩治理（micro → auto，失败熔断，就地替换 messages 引用）。 */
interface ContextGovernorInput {
  db: LedgerDb;
  task: TaskRow;
  config: DotCoreConfig;
  log: (level: "info" | "warn" | "error", message: string) => void;
  complete: ModelComplete;
  activeModel: string;
  messages: WorkerMessage[];
  toolNameByCallId: Map<string, string>;
  systemText: string;
  noteUsage: (taskId: string, turn: ModelTurn, model: string) => void;
  taskGate: (taskId: string) => { status: "error"; error: string } | null;
}

/** 把历史就地换成模型写的结构化摘要。 */
async function compactHistoryOnce(input: ContextGovernorInput, decision: AutoCompactDecision, step: number): Promise<boolean> {
  const gate = input.taskGate(input.task.id);
  if (gate !== null) {
    input.log("warn", `工人（${input.task.id}）第 ${step} 步压缩请求被闸住：${gate.error}`);
    return false;
  }
  const compactMessages: WorkerMessage[] = [
    { role: "system", content: input.systemText },
    ...input.messages.slice(1).map((message) => ({ ...message })),
    { role: "user", content: buildCompactPrompt() },
  ];
  let summaryText: string;
  try {
    const turn = await input.complete({ messages: compactMessages, tools: [] });
    input.noteUsage(input.task.id, turn, input.activeModel);
    summaryText = turn.text;
  } catch (err) {
    input.log("warn", `工人（${input.task.id}）压缩请求失败：${(err as Error).message}`);
    return false;
  }
  if (!hasCompactSummaryBlock(summaryText)) return false;
  const summary = formatCompactSummary(summaryText);
  if (summary === "") return false;
  const summaryMessage = buildCompactSummaryMessage(summary, { suppressFollowup: true });
  const postTokens = estimateMessageTokens([
    { role: "system", content: input.systemText },
    { role: "user", content: summaryMessage },
  ]);
  input.messages.length = 0;
  input.messages.push({ role: "system", content: input.systemText }, { role: "user", content: summaryMessage });
  try {
    appendEvent(input.db, {
      task_id: input.task.id,
      type: "context_compacted",
      payload: {
        trigger: "auto",
        reason: decision.reason,
        pre_tokens_estimate: decision.tokenCount,
        post_tokens_estimate: postTokens,
        threshold: decision.threshold,
        context_window: decision.contextWindow,
        step,
      },
    });
  } catch { /* 账本失败不影响对话继续 */ }
  input.log("info", `工人（${input.task.id}）第 ${step} 步 auto compact：约 ${decision.tokenCount} → ${postTokens} tokens，历史已换成摘要继续`);
  return true;
}

function createContextGovernor(input: ContextGovernorInput): { beforeRequest(step: number): Promise<void> } {
  const autoConfig = {
    enabled: input.config.context.autocompact_enabled,
    contextWindow: input.config.context.context_window,
  };
  let consecutiveCompactFailures = 0;

  /** microcompact：清旧工具结果（便宜）。 */
  function applyMicrocompact(step: number): void {
    if (!input.config.context.microcompact_enabled) return;
    const autoThreshold = getAutoCompactThreshold(autoConfig);
    const configured = input.config.context.microcompact_threshold_tokens;
    const microThreshold = configured > 0 ? configured : buildDefaultMicrocompactThreshold(autoThreshold);
    const micro = maybeMicrocompactMessages({
      messages: input.messages,
      config: { thresholdTokens: microThreshold },
      resolveToolResultName: (message) => input.toolNameByCallId.get(message.tool_call_id ?? ""),
    });
    if (micro.decision.reason !== "applied") return;
    for (let i = 0; i < input.messages.length; i += 1) input.messages[i] = micro.messages[i]!;
    try {
      appendEvent(input.db, {
        task_id: input.task.id,
        type: "context_microcompacted",
        payload: {
          step,
          cleared: micro.decision.clearedMessageCount ?? 0,
          saved_tokens: micro.decision.tokensSaved ?? 0,
        },
      });
    } catch { /* 账本失败不影响对话继续 */ }
    input.log("info", `工人（${input.task.id}）第 ${step} 步 microcompact：清 ${micro.decision.clearedMessageCount} 条旧工具结果，省约 ${micro.decision.tokensSaved} tokens`);
  }

  /** auto compact：把历史换成摘要（贵）；失败连续熔断。 */
  async function applyAutoCompact(step: number): Promise<void> {
    const compactDecision = shouldAutoCompact({
      messages: input.messages,
      config: autoConfig,
      consecutiveFailures: consecutiveCompactFailures,
    });
    if (!compactDecision.shouldCompact) return;
    if (await compactHistoryOnce(input, compactDecision, step)) {
      consecutiveCompactFailures = 0;
    } else {
      consecutiveCompactFailures += 1;
      input.log("warn", `工人（${input.task.id}）第 ${step} 步 auto compact 没拿到摘要（连续 ${consecutiveCompactFailures} 次），本轮继续用原历史`);
    }
  }

  async function beforeRequest(step: number): Promise<void> {
    applyMicrocompact(step);
    await applyAutoCompact(step);
  }

  return { beforeRequest };
}

/** R4：模型调用与重试（只重试瞬时错误）。 */
async function requestTurnWithRetry(input: {
  complete: ModelComplete;
  messages: WorkerMessage[];
  tools: unknown[];
  taskId: string;
  step: number;
  log: (level: "info" | "warn" | "error", message: string) => void;
}): Promise<{ ok: true; turn: ModelTurn } | { ok: false; error: string }> {
  let turn: ModelTurn | null = null;
  let callError: Error | null = null;
  for (let attempt = 1; attempt <= MODEL_CALL_ATTEMPTS; attempt += 1) {
    try {
      turn = await input.complete({ messages: input.messages, tools: input.tools });
      callError = null;
      break;
    } catch (err) {
      callError = err as Error;
      const kind = err instanceof ModelPoolError ? err.kind : "unreachable";
      const retryable = isRetryableModelError(err);
      if (!retryable || attempt >= MODEL_CALL_ATTEMPTS) break;
      input.log(
        "warn",
        `工人（${input.taskId}）第 ${input.step} 步模型调用失败（${kind}），第 ${attempt}/${MODEL_CALL_ATTEMPTS} 次重试：${callError.message}`,
      );
      await sleep(2000 * attempt);
    }
  }
  if (turn === null) return { ok: false, error: `模型调用失败：${callError?.message ?? "未知错误"}` };
  return { ok: true, turn };
}

/** R5：每步前置守卫与注入。 */
function prepareStep(input: {
  task: TaskRow;
  step: number;
  budget: number;
  sub: RunLoopSub;
  progressTracker: ProgressTracker | null;
  writeActionCalls: number;
  book: RunBookkeeping;
  log: (level: "info" | "warn" | "error", message: string) => void;
}):
  | { stop: { status: "error"; error: string } }
  | { inject: string[]; logLines: Array<{ level: "info" | "warn" | "error"; text: string }> } {
  const { task, step, budget, sub, progressTracker, writeActionCalls, book } = input;
  if (progressTracker) {
    const stall = progressTracker.checkAtStep(step);
    if (stall !== null && stall.stop) {
      input.log("warn", `工人（${task.id}）第 ${step} 步推进审查叫停：${stall.reason}`);
      return { stop: { status: "error", error: `${NEEDS_INPUT_PREFIX} ${stall.reason}`.slice(0, 500) } };
    }
  }
  const inject: string[] = [];
  const logLines: Array<{ level: "info" | "warn" | "error"; text: string }> = [];
  if (sub.inbox !== undefined) {
    for (const steer of sub.inbox.drain()) {
      inject.push(`[父任务捎话] ${steer}`);
      logLines.push({ level: "info", text: `子任务（${task.id}）收到父任务捎话：${steer.slice(0, 80)}` });
    }
  }
  if (sub.isAborted?.() === true) {
    if (sub.isSub === true) {
      input.log("warn", `子任务（${task.id}）被父任务停止，循环退出`);
      return { stop: { status: "error", error: "子任务被父任务停止" } };
    }
    input.log("warn", `工人（${task.id}）已被调度器取消，循环退出`);
    return { stop: { status: "error", error: `工人（${task.id}）已被调度器取消` } };
  }
  sub.onProgress?.();
  appendNudge(maybeMidRunNudge(task, step, budget, sub, writeActionCalls, book), inject, logLines);
  appendNudge(maybeBudgetNudge(task, step, budget, book), inject, logLines);
  return { inject, logLines };
}

type MidRunNudge = { inject: string; logLine: { level: "info" | "warn" | "error"; text: string } };

function appendNudge(nudge: MidRunNudge | null, inject: string[], logLines: Array<{ level: "info" | "warn" | "error"; text: string }>): void {
  if (nudge === null) return;
  inject.push(nudge.inject);
  logLines.push(nudge.logLine);
}

function maybeMidRunNudge(task: TaskRow, step: number, budget: number, sub: RunLoopSub, writeActionCalls: number, book: RunBookkeeping): MidRunNudge | null {
  if (book.nudgeState() || sub.isSub === true || writeActionCalls !== 0 || step < Math.ceil(budget * 0.6)) return null;
  book.markMidRunNudge();
  if (intentExpectsDeliverable(task.intent)) {
    return {
      inject:
        `（进度提醒）已经用了 ${step}/${budget} 步，你到现在还没有写入任何交付物。` +
        "别再扩大搜索范围了：**现在就用 files 的 write 把已经确认的内容写到声明的文件路径**，" +
        "哪怕只写当前能确认的部分，之后再用 edit 补。先把东西落盘，再决定是否继续查。",
      logLine: { level: "warn", text: `工人（${task.id}）第 ${step}/${budget} 步仍是零写入，提醒尽快动笔` },
    };
  }
  return {
    inject:
      `（进度提醒）已经用了 ${step}/${budget} 步，读了这么多材料应该够回答了。` +
      "别再扩大搜索范围：**现在就用一句话给出你的结论**——这个任务只要文字回答，" +
      "没让你写文件。哪怕结论不完整也说清已知的部分，直接收工。",
    logLine: { level: "warn", text: `工人（${task.id}）第 ${step}/${budget} 步仍在只读分析，提醒够用就收工` },
  };
}

/** 步数收口提醒：到步数上限的 80% 时提醒一次（父子任务都发），任何任务类型都催着收口。 */
function budgetNudgeClosing(task: TaskRow): string {
  // 交付型任务（与 noWriteFinishPushback 同口径）：说「一句话回答收工」会被打回，必须提醒先写文件。
  const needsFile =
    intentExpectsDeliverable(task.intent) &&
    (workspaceFromDeclared(task) !== null || FILE_EXT_RE.test(task.intent));
  if (!needsFile) {
    return "有结论就用一句话回答并收工；要交付文件就把现有内容写入，做不完就写清已完成和未完成的部分。";
  }
  return (
    "**先交付文件**：现在就用 files 的 write 把已有内容写全到声明路径（传 overwrite=true），写完再收工；" +
    "写不完就把已完成和未完成的部分写清楚。"
  );
}

function maybeBudgetNudge(task: TaskRow, step: number, budget: number, book: RunBookkeeping): MidRunNudge | null {
  if (step < Math.ceil(budget * 0.8) || step >= budget) return null;
  if (!book.markBudgetNudge()) return null;
  const left = budget - step;
  return {
    inject:
      `（步数提醒）已经第 ${step}/${budget} 步，离上限只剩 ${left} 步。` +
      `请立刻收口：不要再开新的检索或新动作；${budgetNudgeClosing(task)}`,
    logLine: { level: "warn", text: `工人（${task.id}）第 ${step}/${budget} 步接近上限（剩 ${left} 步），提醒马上收口` },
  };
}

/** 零动手收工打回判据（只管交付型任务，delegateOnly 下文案不同）。 */
function noActionFinishPushback(input: {
  task: TaskRow;
  config: DotCoreConfig;
  delegateOnly: boolean;
  actions: { real: number; write: number; delegated: boolean };
  noAction: number;
}): { count: number; lastChance: boolean; eventType: string; message: string } | null {
  if (
    !input.config.dispatch.pushback_no_action ||
    input.actions.real !== 0 ||
    input.noAction >= NO_ACTION_PUSHBACK_LIMIT ||
    !intentExpectsDeliverable(input.task.intent)
  ) return null;
  const count = input.noAction + 1;
  const lastChance = count >= NO_ACTION_PUSHBACK_LIMIT;
  return {
    count,
    lastChance,
    eventType: "worker_pushback_no_action",
    message: input.delegateOnly
      ? lastChance
        ? "（收工检查）你两次宣布完成，但本次任务至今没有派过任何子任务。最后一次机会：要么现在用 delegate 把活派给子工人（brief 写清 workspace、做什么、怎么验收），要么明确承认这确实是无需动手的任务（纯问答/纯分析），直接给结论收工，我会放行。"
        : "（收工检查）你宣布完成，但本次任务至今没有执行过任何动手操作。你不能亲自执行，请现在用 delegate 把任务派给子工人（brief 写清 workspace、做什么、怎么验收），等子任务结论回来再收工。如果这个任务确实无需任何动手（纯问答/纯分析），就再次给出结论收工，我会放行。"
      : lastChance
        ? "（收工检查）你两次宣布完成，但本次任务至今没有执行过任何动手操作。最后一次机会：要么现在真正动手把任务需要的步骤做完（写文件用 files 或 practice 的 write，跑命令用 exec，操作程序用 desktop），做完再收工；要么明确承认这确实是无需动手的任务（纯问答/纯分析），直接给结论收工，我会放行。"
        : "（收工检查）你宣布完成，但本次任务至今没有执行过任何动手操作——查资料、想思路不算动手，只把内容说在回话里也不算交付。请现在真正去做：写文件用 files 或 practice 的 write，跑命令用 exec，操作程序用 desktop，做完任务需要的步骤再收工。如果这个任务确实无需任何动手（纯问答/纯分析），就再次给出结论收工，我会放行。",
  };
}

/** 全读不写收工打回判据：动了手但一次都没写，且任务有交付物可落。 */
function noWriteFinishPushback(input: {
  task: TaskRow;
  config: DotCoreConfig;
  actions: { real: number; write: number; delegated: boolean };
  noWrite: number;
}): { count: number; lastChance: boolean; eventType: string; message: string } | null {
  if (
    !input.config.dispatch.pushback_no_action ||
    input.actions.real <= 0 ||
    input.actions.write !== 0 ||
    input.actions.delegated ||
    input.noWrite >= NO_ACTION_PUSHBACK_LIMIT ||
    !intentExpectsDeliverable(input.task.intent) ||
    (workspaceFromDeclared(input.task) === null && !FILE_EXT_RE.test(input.task.intent))
  ) return null;
  const count = input.noWrite + 1;
  return {
    count,
    lastChance: count >= NO_ACTION_PUSHBACK_LIMIT,
    eventType: "worker_pushback_no_write",
    message:
      `（交付检查）你宣布完成，但到现在为止没有产生任何一次真实写入——${input.actions.real} 步动手全是读。` +
      `任务要的交付物是写出来的文件：${input.task.intent.slice(0, 80)}。` +
      "**不要再读任何文件了**，你已有的信息够写。现在就用 files 的 write 把整篇内容一次写全到声明的路径" +
      "（传 overwrite=true 覆盖之前的骨架），每一节都要是真实内容，不许出现「待补」「占位」。写完再收工。",
  };
}

/** R8：收工打回判据（两套打回条件，只返回决策）。 */
function evaluateFinishGate(input: {
  task: TaskRow;
  text: string;
  config: DotCoreConfig;
  delegateOnly: boolean;
  actions: { real: number; write: number; delegated: boolean };
  pushbackCounts: { noAction: number; noWrite: number };
}):
  | { kind: "allow" }
  | {
      kind: "pushback";
      which: "noAction" | "noWrite";
      count: number;
      lastChance: boolean;
      eventType: string;
      message: string;
    } {
  const noAction = noActionFinishPushback({
    task: input.task,
    config: input.config,
    delegateOnly: input.delegateOnly,
    actions: input.actions,
    noAction: input.pushbackCounts.noAction,
  });
  if (noAction !== null) return { kind: "pushback", which: "noAction", ...noAction };
  const noWrite = noWriteFinishPushback({
    task: input.task,
    config: input.config,
    actions: input.actions,
    noWrite: input.pushbackCounts.noWrite,
  });
  if (noWrite !== null) return { kind: "pushback", which: "noWrite", ...noWrite };
  return { kind: "allow" };
}

/** R9c：重复守卫（原地打转）。同一调用第二次起不再真执行，到 REPEAT_LIMIT 判定打转。 */
function checkRepeatGuard(call: ToolCallRequest, input: {
  seenCalls: Map<string, number>;
  lastResults: Map<string, string>;
  task: TaskRow;
  step: number;
  log: (level: "info" | "warn" | "error", message: string) => void;
}):
  | { kind: "wrap-up"; repeat: number; detail: string; digest: string }
  | { kind: "short-circuit"; repeat: number; text: string; digest: string }
  | { kind: "run"; repeat: number; digest: string } {
  const digest = `${call.name}|${call.arguments.replace(/\b(\d{10,13})\b/g, (m) =>
    String(Math.floor(Number(m) / 3600) * 3600),
  )}`;
  const repeat = (input.seenCalls.get(digest) ?? 0) + 1;
  input.seenCalls.set(digest, repeat);
  if (repeat >= REPEAT_LIMIT) {
    const detail = `[严格打转·重复动作] 同一个动作已经重复 ${repeat} 次（${call.name} ${call.arguments.slice(0, 120)}），结果没变`;
    input.log("warn", `工人（${input.task.id}）打转，问一次收尾：${detail}`);
    return { kind: "wrap-up", repeat, detail, digest };
  }
  if (repeat >= 2) {
    const before = input.lastResults.get(digest) ?? "（上一步没有正文）";
    if (!before.includes("上步结果不可恢复")) {
      input.log("warn", `工人（${input.task.id}）第 ${input.step} 步 ${call.name} 重复，没再执行`);
      return {
        kind: "short-circuit",
        repeat,
        digest,
        text:
          `（这一步没有重复执行：同样的调用已经做过 ${repeat - 1} 次，结果没变）\n${before}\n` +
          `如果目标已经达到，就不要再调工具，直接用一句话说结果；否则换个做法。`,
      };
    }
    input.log("warn", `工人（${input.task.id}）第 ${input.step} 步 ${call.name} 上步结果不可恢复，重复调用放行重做`);
    return { kind: "run", repeat, digest };
  }
  return { kind: "run", repeat, digest };
}

/** 身份登记表的最小面（只登记、一次性取用）。 */
interface IdentityRecorder {
  remember(toolCallId: string, input: { sessionKey: string; taskId: string; runEpoch: number }): void;
}

/** R9d：Sentinel 权限检查 + 身份登记，合在一个 seam。 */
async function authorizeCall(call: ToolCallRequest, input: {
  task: TaskRow;
  step: number;
  log: (level: "info" | "warn" | "error", message: string) => void;
  identity?: IdentityRecorder;
}): Promise<{ outcome: HandOutcome } | null> {
  const { task, step, log } = input;
  let sentinelRefusal: string | null = null;
  try {
    const { getSentinel } = await import("../sentinel/index.ts");
    const sentinel = getSentinel();
    const verdict = sentinel.check(call.name, sentinelActionForCall(call.name, call.arguments));
    if (!verdict.allowed) {
      sentinelRefusal = verdict.reason ?? "权限策略不允许";
    }
  } catch { /* Sentinel 不可用时放行 */ }
  const identityTable = input.identity;
  if (identityTable !== undefined && sentinelRefusal === null) {
    try {
      identityTable.remember(call.id, {
        sessionKey: `task:${task.id}`,
        taskId: task.id,
        runEpoch: Number(task.run_epoch),
      });
    } catch (err) {
      log("warn", `工人（${task.id}）第 ${step} 步身份登记失败：${(err as Error).message}`);
    }
  }
  if (sentinelRefusal !== null) {
    log("warn", `工人（${task.id}）第 ${step} 步被 Sentinel 拒绝：${call.name}（${sentinelRefusal}）`);
    return {
      outcome: {
        ok: false,
        code: "bad_action",
        text: `Sentinel 权限拒绝：${sentinelRefusal}。请联系用户调整权限策略。`,
        taskId: task.id,
        stepId: null,
        approvalId: null,
        tier: 1,
        rule: "sentinel",
        sideEffect: "safe",
        errorCode: "sentinel_denied",
        resultRef: null,
        snapshotRef: null,
      },
    };
  }
  return null;
}

function priorReadBody(db: LedgerDb, resultRef: string): string | null {
  try {
    const art = getArtifact(db, resultRef);
    return art.found && art.content !== null ? art.content : null;
  } catch {
    return null;
  }
}

/** 跨轮已读短路：把上次读到的正文原样喂回去。 */
function reusePriorRead(call: ToolCallRequest, input: {
  db: LedgerDb;
  task: TaskRow;
  step: number;
  log: (level: "info" | "warn" | "error", message: string) => void;
  book: RunBookkeeping;
  prior: PriorReadSummary;
  dedupeKey: string;
  who: string;
  messages: WorkerMessage[];
  lastResults: Map<string, string>;
}): boolean {
  const priorBody = priorReadBody(input.db, input.prior.resultRef);
  if (priorBody === null) {
    input.log("warn", `工人（${input.task.id}）第 ${input.step} 步 ${input.who}：上步结果不可恢复，需重做，这次真执行`);
    return false;
  }
  input.book.markExecuted(input.dedupeKey);
  const wrappedPrior = wrapUntrusted(call.name, priorBody);
  const injectionHit = scanUntrusted(call.name, priorBody);
  if (injectionHit !== null) {
    try {
      appendEvent(input.db, {
        task_id: input.task.id,
        type: "injection_suspected",
        payload: { step: input.step, tool: call.name, pattern: injectionHit, preview: priorBody.slice(0, 200), cross_run: true },
      });
    } catch { /* 账本失败不影响对话 */ }
    input.log("warn", `工人（${input.task.id}）第 ${input.step} 步 ${input.who} 跨轮已读内容命中注入话术（${injectionHit}），已按数据边界处理`);
  }
  const notice =
    `（${input.prior.label} 在这个任务的之前轮次已经读过 ${input.prior.count} 次——里程碑推进后任务重排，` +
    `你又从头读了一遍。这次不再重复执行，直接给你上次读到的内容）\n\n${wrappedPrior}\n\n` +
    "这些内容你已经掌握了。**现在动笔写交付物**，不要再读它，也不要再读别的文件来「再确认一遍」。";
  input.lastResults.set(`${call.name}|${call.arguments}`, notice);
  input.messages.push({ role: "tool", tool_call_id: call.id, content: notice });
  input.log("info", `工人（${input.task.id}）第 ${input.step} 步 ${input.who}：跨轮已读（历史 ${input.prior.count} 次），跳过不再执行`);
  return true;
}

/** C5：步进循环的外部协作者（全部由 local-worker.ts 的运行时闭包装配进来）。 */
export interface WorkerLoopSurface {
  toolDecls: unknown[];
  toolNames: string[];
  parentDecls: unknown[];
  parentNames: string[];
  /** 豁免 main_delegate_only 的轻任务直做工具面（等同 main_delegate_only=false 的父面）。 */
  directDecls?: unknown[];
  directNames?: string[];
  readOnlyDecls: unknown[];
  readOnlyNames: string[];
}

/** 本次 run 里派出去且失败了的子任务（同步 + 后台），父收口时单列。 */
export interface FailedChildRecord {
  id: string;
  brief: string;
  reason: string;
}

export interface WorkerLoopExecutors {
  argsOf(call: ToolCallRequest): Record<string, unknown>;
  executePractice(taskId: string, call: ToolCallRequest, handDeps: LocalWorkerDeps["handDeps"]): Promise<HandOutcome>;
  executeHand(hand: HandToolSpec, taskId: string, call: ToolCallRequest, overrides?: { judge: (input: GateInput) => TierVerdict; denyCode: "read_only" }): Promise<HandOutcome>;
  executeRecall(taskId: string, call: ToolCallRequest): HandOutcome;
  executeSkillbookCall(taskId: string, call: ToolCallRequest): HandOutcome;
  recordCallStep(task: TaskRow, call: ToolCallRequest, outcome: HandOutcome, step: number): string | null;
  noteUsage(taskId: string, turn: ModelTurn, model: string): void;
  taskGate(taskId: string): { status: "error"; error: string } | null;
  wrapUp(task: TaskRow, messages: WorkerMessage[], detail: string, complete: ModelComplete, activeModel: string): Promise<RunResult>;
  runSubagentSend(task: TaskRow, call: ToolCallRequest, step: number, background: BackgroundState | null): Promise<string>;
  runSubagentStop(task: TaskRow, call: ToolCallRequest, step: number, background: BackgroundState | null): Promise<string>;
  runDelegate(task: TaskRow, call: ToolCallRequest, step: number, background: BackgroundState | null, failedChildren: FailedChildRecord[]): Promise<string>;
}

export interface WorkerLoopContext {
  db: LedgerDb;
  config: DotCoreConfig;
  log: (level: "info" | "warn" | "error", message: string) => void;
  task: TaskRow;
  extraSystemPrompt: string;
  sub: RunLoopSub;
  handDeps: LocalWorkerDeps["handDeps"];
  complete: ModelComplete;
  activeModel: string;
  detailed: ResolveTierResult;
  fallbackModel: string;
  surface: WorkerLoopSurface;
  handByName: Map<string, HandToolSpec>;
  toolSearchDecls: ToolDeclarationLike[];
  maxSteps: number;
  backgroundStartLimit: number;
  backgroundNotifyWaitMs: number;
  mainDelegateOnly: boolean;
  enableRecall: boolean;
  enableSkills: boolean;
  backgroundFailureRemembered: WeakSet<BackgroundChildRun>;
  names: { delegate: string; subagentSend: string; subagentStop: string };
  toolAliases: Record<string, string>;
  channelReadonlyActions: Record<string, ReadonlySet<string>>;
  channelReadKey(tool: string, action: string, inner: Record<string, unknown>): string;
  identity?: IdentityRecorder;
  systemPrompt: (db: LedgerDb, task: TaskRow, toolNames: string[], opts: { mainDelegateOnly?: boolean }) => string;
  executors: WorkerLoopExecutors;
}

interface WorkerLoopState {
  complete: ModelComplete;
  activeModel: string;
  priorReads: Map<string, PriorReadSummary>;
  book: RunBookkeeping;
  delegateOnly: boolean;
  decls: unknown[];
  names: string[];
  allowedTools: string[] | null;
  budget: number;
  runHandDeps: LocalWorkerDeps["handDeps"];
  runHandOverrides: { judge: (input: GateInput) => TierVerdict; denyCode: "read_only" } | undefined;
  messages: WorkerMessage[];
  supervisor: BackgroundSupervisor | null;
  background: BackgroundState | null;
  governor: { beforeRequest(step: number): Promise<void> };
  toolNameByCallId: Map<string, string>;
  seenCalls: Map<string, number>;
  lastResults: Map<string, string>;
  lastResultDigest: string | null;
  sameResultStreak: number;
  errStreakCode: string | null;
  errStreakCount: number;
  realActionCalls: number;
  writeActionCalls: number;
  /** 最近一次真正执行成功（outcome.ok）的步号；判断子任务预算能不能延展。 */
  lastExecutedStep: number;
  /** 子任务预算已延展次数（只延一次）。 */
  budgetExtensions: number;
  delegated: boolean;
  onlyBackgroundResearch: boolean;
  /** 本次 run 里已失败的子任务（同步 + 后台），收口时附一行清单。 */
  failedChildren: FailedChildRecord[];
}

type StepFlow = { kind: "continue" } | { kind: "return"; result: RunResult };

function noteInvalidProfileModels(ctx: WorkerLoopContext): void {
  const fallbackNoted = new Set<string>();
  for (const tier of ctx.detailed.invalid) {
    if (fallbackNoted.has(tier)) continue;
    fallbackNoted.add(tier);
    try {
      appendEvent(ctx.db, {
        type: "profile_model_fallback",
        task_id: ctx.task.id,
        payload: {
          tier,
          value: ctx.detailed.invalidValues[tier] ?? null,
          fallback: ctx.fallbackModel,
        },
      });
    } catch (err) {
      ctx.log("warn", `记 profile_model_fallback 失败（${tier}）：${(err as Error).message}`);
    }
  }
}

function createWorkerLoopState(ctx: WorkerLoopContext): WorkerLoopState {
  noteInvalidProfileModels(ctx);
  const priorReads = loadPriorReads(ctx.db, ctx.task.id, ctx.sub.isSub);
  const book = createRunBookkeeping();
  const policy = buildRunPolicy({
    task: ctx.task,
    sub: ctx.sub,
    config: ctx.config,
    mainDelegateOnly: ctx.mainDelegateOnly,
    maxSteps: ctx.maxSteps,
    handDeps: ctx.handDeps,
    surfaces: ctx.surface,
  });
  const notice = priorReadsNotice(priorReads);
  const systemText = `${ctx.systemPrompt(ctx.db, ctx.task, policy.names, { mainDelegateOnly: policy.delegateOnly })}${ctx.extraSystemPrompt === "" ? "" : `\n\n${ctx.extraSystemPrompt}`}${notice === "" ? "" : `\n\n${notice}`}`;
  const messages: WorkerMessage[] = [
    { role: "system", content: systemText },
    { role: "user", content: ctx.task.intent },
  ];
  let supervisor: BackgroundSupervisor | null = null;
  if (!ctx.sub.isSub) {
    supervisor = createBackgroundSupervisor({
      db: ctx.db,
      taskId: ctx.task.id,
      log: ctx.log,
      waitMs: ctx.backgroundNotifyWaitMs,
      maxParallel: ctx.backgroundStartLimit,
      failureRemembered: ctx.backgroundFailureRemembered,
    });
  }
  const toolNameByCallId = new Map<string, string>();
  const governor = createContextGovernor({
    db: ctx.db,
    task: ctx.task,
    config: ctx.config,
    log: ctx.log,
    complete: ctx.complete,
    activeModel: ctx.activeModel,
    messages,
    toolNameByCallId,
    systemText,
    noteUsage: ctx.executors.noteUsage,
    taskGate: ctx.executors.taskGate,
  });
  return {
    complete: ctx.complete,
    activeModel: ctx.activeModel,
    priorReads,
    book,
    delegateOnly: policy.delegateOnly,
    decls: policy.decls,
    names: policy.names,
    allowedTools: policy.allowedTools,
    budget: policy.budget,
    runHandDeps: policy.runHandDeps,
    runHandOverrides: policy.runHandOverrides,
    messages,
    supervisor,
    background: supervisor === null ? null : supervisor.state,
    governor,
    toolNameByCallId,
    seenCalls: new Map<string, number>(),
    lastResults: new Map<string, string>(),
    lastResultDigest: null,
    sameResultStreak: 0,
    errStreakCode: null,
    errStreakCount: 0,
    realActionCalls: 0,
    writeActionCalls: 0,
    lastExecutedStep: 0,
    budgetExtensions: 0,
    delegated: false,
    onlyBackgroundResearch: false,
    failedChildren: [],
  };
}

export async function runWorkerLoop(ctx: WorkerLoopContext): Promise<RunResult> {
  const state = createWorkerLoopState(ctx);
  try {
    const progressTracker = new ProgressTracker(ctx.db, ctx.task.id);
    for (let step = 1; step <= state.budget; step += 1) {
      const flow = await runStep(ctx, state, step, progressTracker);
      if (flow.kind === "return") return flow.result;
      maybeExtendSubBudget(ctx, state, step);
    }
    return await budgetExhaustedResult(ctx, state);
  } finally {
    if (state.supervisor !== null) state.supervisor.abandonPendingOnExit();
  }
}

const SUB_BUDGET_EXTEND_STEPS = 10;
const SUB_BUDGET_EXTEND_MAX = 25;
const FORCED_WRAPUP_PROMPT =
  "（收口）步数上限已到，不能再调用任何工具。请用中文简短说明：已经完成了什么、还差什么没做、下一步建议。不超过 200 字。";

/** 子任务预算延展：到原上限时，最近 3 步里还有成功执行的动作才延一次（15→25），防一直卡在 15 步。 */
function maybeExtendSubBudget(ctx: WorkerLoopContext, state: WorkerLoopState, step: number): void {
  if (step !== state.budget) return;
  if (ctx.sub.isSub !== true || ctx.sub.budgetExplicit === true) return;
  if (state.budgetExtensions > 0 || state.budget >= SUB_BUDGET_EXTEND_MAX) return;
  if (state.lastExecutedStep < step - 2) return;
  const before = state.budget;
  state.budget = Math.min(before + SUB_BUDGET_EXTEND_STEPS, SUB_BUDGET_EXTEND_MAX);
  state.budgetExtensions += 1;
  state.book.resetBudgetNudge();
  ctx.log("warn", `子任务（${ctx.task.id}）第 ${step} 步到原上限 ${before}，最近仍在推进，预算延到 ${state.budget} 步`);
  try {
    appendEvent(ctx.db, {
      task_id: ctx.task.id,
      type: "worker_budget_extended",
      payload: { step, from: before, to: state.budget, last_executed_step: state.lastExecutedStep },
    });
  } catch { /* 账本失败不影响主流程 */ }
}

/** 预算耗尽时给子任务一次「禁工具收口」：把已完成/未完成写成摘要，附在失败原因里带回给父任务。 */
async function forcedWrapUpSummary(ctx: WorkerLoopContext, state: WorkerLoopState): Promise<string> {
  if (ctx.sub.isSub !== true) return "";
  const messages: WorkerMessage[] = [...state.messages, { role: "user", content: FORCED_WRAPUP_PROMPT }];
  try {
    const turnResult = await requestTurnWithRetry({
      complete: state.complete,
      messages,
      tools: [],
      taskId: ctx.task.id,
      step: state.budget + 1,
      log: ctx.log,
    });
    if (!turnResult.ok) return "";
    ctx.executors.noteUsage(ctx.task.id, turnResult.turn, state.activeModel);
    return turnResult.turn.text.trim().replace(/\s+/g, " ").slice(0, 300);
  } catch {
    return "";
  }
}

async function budgetExhaustedResult(ctx: WorkerLoopContext, state: WorkerLoopState): Promise<RunResult> {
  const summary = await forcedWrapUpSummary(ctx, state);
  const base = `到 ${state.budget} 步还没收工`;
  return { status: "error", error: summary === "" ? base : `${base}；收口摘要：${summary}` };
}

async function runStep(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, progressTracker: ProgressTracker): Promise<StepFlow> {
  const stop = await stepPrelude(ctx, state, step, progressTracker);
  if (stop !== null) return { kind: "return", result: stop };
  const turnResult = await requestTurnWithRetry({
    complete: state.complete,
    messages: state.messages,
    tools: state.decls,
    taskId: ctx.task.id,
    step,
    log: ctx.log,
  });
  if (!turnResult.ok) return { kind: "return", result: { status: "error", error: turnResult.error } };
  const turn = turnResult.turn;
  ctx.executors.noteUsage(ctx.task.id, turn, state.activeModel);
  const afterUsageGate = ctx.executors.taskGate(ctx.task.id);
  if (afterUsageGate !== null) return { kind: "return", result: afterUsageGate };
  ctx.sub.onProgress?.();
  state.onlyBackgroundResearch = isOnlyBackgroundResearch(turn, ctx.executors.argsOf, ctx.names.delegate);
  recordAssistantTurn(ctx, state, step, turn);
  if (turn.toolCalls.length === 0) return await handleNoToolCalls(ctx, state, step, turn);
  return await runToolCalls(ctx, state, step, turn);
}

async function stepPrelude(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, progressTracker: ProgressTracker): Promise<RunResult | null> {
  const gate = ctx.executors.taskGate(ctx.task.id);
  if (gate !== null) return gate;
  const prep = prepareStep({
    task: ctx.task,
    step,
    budget: state.budget,
    sub: ctx.sub,
    progressTracker,
    writeActionCalls: state.writeActionCalls,
    book: state.book,
    log: ctx.log,
  });
  if ("stop" in prep) return prep.stop;
  for (const line of prep.logLines) ctx.log(line.level, line.text);
  for (const m of prep.inject) state.messages.push({ role: "user", content: m });
  if (state.supervisor !== null && state.background !== null && state.background.runs.size > 0) {
    await state.supervisor.beforeModelRequest(state.messages, state.onlyBackgroundResearch);
    state.onlyBackgroundResearch = false;
  }
  await state.governor.beforeRequest(step);
  await saveCheckpoint(ctx, step, state.budget);
  return null;
}

async function saveCheckpoint(ctx: WorkerLoopContext, step: number, budget: number): Promise<void> {
  try {
    const { getLongTaskManager } = await import("../longtask/index.ts");
    const completedSteps: number[] = [];
    for (let i = 1; i < step; i += 1) completedSteps.push(i);
    getLongTaskManager().checkpoint(ctx.task.id, {
      stage: `执行第 ${step}/${budget} 步`,
      completedSteps,
      spentTokens: 0,
    });
  } catch { /* 检查点模块不可用不影响 */ }
}

function isOnlyBackgroundResearch(
  turn: ModelTurn,
  argsOf: (call: ToolCallRequest) => Record<string, unknown>,
  delegateName: string,
): boolean {
  if (turn.toolCalls.length === 0) return false;
  for (const call of turn.toolCalls) {
    if (call.name !== delegateName) return false;
    const a = argsOf(call);
    if (a["background"] !== true || a["agent"] !== "explore") return false;
  }
  return true;
}

function recordAssistantTurn(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, turn: ModelTurn): void {
  if (turn.toolCalls.length > 0) {
    const parts: string[] = [];
    for (const call of turn.toolCalls) parts.push(`${call.name}(${call.arguments.slice(0, 80)})`);
    ctx.log(
      "info",
      `工人（${ctx.task.id}）第 ${step} 步要了 ${turn.toolCalls.length} 个工具：` + parts.join(" | "),
    );
    const toolCalls: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> = [];
    for (const call of turn.toolCalls) {
      toolCalls.push({ id: call.id, type: "function" as const, function: { name: call.name, arguments: call.arguments } });
    }
    state.messages.push({ role: "assistant", content: turn.text, tool_calls: toolCalls });
    for (const call of turn.toolCalls) state.toolNameByCallId.set(call.id, call.name);
    return;
  }
  if (turn.text !== "") state.messages.push({ role: "assistant", content: turn.text });
}

async function handleNoToolCalls(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, turn: ModelTurn): Promise<StepFlow> {
  const gate = evaluateFinishGate({
    task: ctx.task,
    text: turn.text,
    config: ctx.config,
    delegateOnly: state.delegateOnly,
    actions: { real: state.realActionCalls, write: state.writeActionCalls, delegated: state.delegated },
    pushbackCounts: { noAction: state.book.pushbackCount("noAction"), noWrite: state.book.pushbackCount("noWrite") },
  });
  if (gate.kind === "pushback") {
    applyFinishPushback(ctx, state, step, turn, gate);
    return { kind: "continue" };
  }
  let tail = "";
  if (state.background !== null && state.supervisor !== null && (state.background.runs.size > 0 || state.background.queue.waiting() > 0)) {
    const drained = await state.supervisor.drainAtFinish();
    tail = drained.tail;
  }
  ctx.log("info", `工人（${ctx.task.id}）第 ${step} 步没有要工具，收工：${turn.text.slice(0, 120)}`);
  return { kind: "return", result: { status: "ok", text: finishText(turn.text, tail, state.failedChildren) } };
}

function finishText(turnText: string, tail: string, failedChildren: readonly FailedChildRecord[]): string {
  const failed = formatFailedChildSummary(failedChildren);
  return [turnText, tail, failed].filter((part) => part !== "").join("\n\n");
}

/** 失败子任务清单：数量 + 最多 3 条（id、brief 片段、失败原因摘要），一两行。 */
export function formatFailedChildSummary(records: readonly FailedChildRecord[]): string {
  const seen = new Map<string, FailedChildRecord>();
  for (const r of records) {
    if (r.id !== "" && !seen.has(r.id)) seen.set(r.id, r);
  }
  const all = [...seen.values()];
  if (all.length === 0) return "";
  const parts = all.slice(0, 3).map((r) => {
    const brief = r.brief.replace(/\s+/g, " ").trim().slice(0, 40);
    const reason = r.reason.replace(/\s+/g, " ").trim().slice(0, 80);
    return `${r.id}${brief === "" ? "" : `（${brief}）`}：${reason === "" ? "失败" : reason}`;
  });
  const more = all.length > 3 ? `；另有 ${all.length - 3} 个` : "";
  return `（本次有 ${all.length} 个子任务失败：${parts.join("；")}${more}。可换参数或工作区重派，别重复同样派法。）`;
}

function applyFinishPushback(
  ctx: WorkerLoopContext,
  state: WorkerLoopState,
  step: number,
  turn: ModelTurn,
  gate: { which: "noAction" | "noWrite"; count: number; lastChance: boolean; eventType: string; message: string },
): void {
  if (gate.which === "noAction") {
    state.book.pushback("noAction");
    ctx.log(
      "warn",
      `工人（${ctx.task.id}）第 ${step} 步没动手就宣布完成，打回重做（第 ${gate.count}/${NO_ACTION_PUSHBACK_LIMIT} 次）：${turn.text.slice(0, 120)}`,
    );
  } else {
    state.book.pushback("noWrite");
    ctx.log(
      "warn",
      `工人（${ctx.task.id}）第 ${step} 步只读未写就宣布完成（${state.realActionCalls} 步动手全是读），打回补交付（第 ${gate.count}/${NO_ACTION_PUSHBACK_LIMIT} 次）`,
    );
  }
  try {
    appendEvent(ctx.db, {
      task_id: ctx.task.id,
      type: gate.eventType,
      payload: {
        step,
        pushback: gate.count,
        limit: NO_ACTION_PUSHBACK_LIMIT,
        ...(gate.which === "noWrite" ? { real_actions: state.realActionCalls } : {}),
        preview: turn.text.slice(0, 200),
      },
    });
  } catch { /* 账本失败不影响对话 */ }
  state.messages.push({ role: "user", content: gate.message });
}

async function runToolCalls(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, turn: ModelTurn): Promise<StepFlow> {
  for (const call of turn.toolCalls) {
    const result = await executeSingleCall(ctx, state, step, call);
    if (result !== null) return { kind: "return", result };
  }
  return { kind: "continue" };
}

async function executeSingleCall(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, call: ToolCallRequest): Promise<RunResult | null> {
  const toolGate = ctx.executors.taskGate(ctx.task.id);
  if (toolGate !== null) return toolGate;
  normalizeAlias(ctx, state, step, call);
  const refusal = preExecutionRefusal(call, {
    isSub: ctx.sub.isSub,
    mainDelegateOnly: ctx.mainDelegateOnly,
    names: state.names,
    allowedTools: state.allowedTools,
  });
  if (refusal !== null) {
    handleRefusal(ctx, state, step, call, refusal);
    return null;
  }
  const hand = ctx.handByName.get(call.name);
  const isRecall = ctx.enableRecall && call.name === RECALL_TOOL_NAME;
  const isSkillbook = ctx.enableSkills && call.name === SKILLBOOK_TOOL_NAME;
  const managed = await handleManagementCall(ctx, state, step, call);
  if (managed) return null;
  if (call.name !== PRACTICE_TOOL_NAME && !isRecall && !isSkillbook && hand === undefined) {
    handleUnknownTool(ctx, state, step, call);
    return null;
  }
  if (await tryCrossRunReadReuse(ctx, state, step, call, hand)) return null;
  const guard = checkRepeatGuard(call, {
    seenCalls: state.seenCalls,
    lastResults: state.lastResults,
    task: ctx.task,
    step,
    log: ctx.log,
  });
  if (guard.kind === "wrap-up") {
    return await ctx.executors.wrapUp(ctx.task, state.messages, guard.detail, state.complete, state.activeModel);
  }
  if (guard.kind === "short-circuit") {
    state.messages.push({ role: "tool", tool_call_id: call.id, content: guard.text });
    return null;
  }
  return await runAuthorizedCall(ctx, state, step, call, hand, isRecall, isSkillbook, guard.digest);
}

function normalizeAlias(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, call: ToolCallRequest): void {
  const aliasTarget = ctx.toolAliases[call.name];
  if (aliasTarget === undefined || ctx.handByName.get(aliasTarget) === undefined) return;
  ctx.log("info", `工人（${ctx.task.id}）第 ${step} 步把工具名 ${call.name} 认成 ${aliasTarget}`);
  call.name = aliasTarget;
  void state;
}

function handleRefusal(
  ctx: WorkerLoopContext,
  state: WorkerLoopState,
  step: number,
  call: ToolCallRequest,
  refusal: { code: "bad_action"; rule: "main_delegate_only" | "task_tool_whitelist"; text: string },
): void {
  if (refusal.rule === "main_delegate_only") {
    ctx.log("warn", `工人（${ctx.task.id}）第 ${step} 步在强制 delegate 模式下调了工具表外的工具 ${call.name}`);
  } else {
    ctx.log("warn", `工人（${ctx.task.id}）第 ${step} 步要了任务不允许的工具 ${call.name}（允许：${(state.allowedTools ?? []).join(",")}）`);
  }
  ctx.executors.recordCallStep(
    ctx.task,
    call,
    {
      ok: false,
      code: refusal.code,
      text: refusal.text,
      taskId: ctx.task.id,
      stepId: null,
      approvalId: null,
      tier: 1,
      rule: refusal.rule,
      sideEffect: "safe",
      resultRef: null,
      snapshotRef: null,
    },
    step,
  );
  state.lastResults.set(`${call.name}|${call.arguments}`, refusal.text);
  state.messages.push({ role: "tool", tool_call_id: call.id, content: refusal.text });
}

function pushToolText(state: WorkerLoopState, call: ToolCallRequest, text: string): void {
  state.lastResults.set(`${call.name}|${call.arguments}`, text);
  state.messages.push({ role: "tool", tool_call_id: call.id, content: text });
}

async function handleToolSearchCall(ctx: WorkerLoopContext, state: WorkerLoopState, call: ToolCallRequest): Promise<void> {
  const searchArgs = ctx.executors.argsOf(call);
  const query = typeof searchArgs["query"] === "string" ? searchArgs["query"] : "";
  const limitRaw = Number(searchArgs["limit"]);
  const results = searchToolDeclarations(ctx.toolSearchDecls, query, Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 8);
  pushToolText(state, call, formatToolSearchResults(results));
}

async function handleDelegateCall(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, call: ToolCallRequest): Promise<void> {
  state.realActionCalls += 1;
  state.delegated = true;
  const text = await ctx.executors.runDelegate(ctx.task, call, step, state.background, state.failedChildren);
  const wrappedText = wrapUntrusted(ctx.names.delegate, text);
  const injectionHit = scanUntrusted(ctx.names.delegate, text);
  if (injectionHit !== null) {
    try {
      appendEvent(ctx.db, {
        task_id: ctx.task.id,
        type: "injection_suspected",
        payload: { step, tool: ctx.names.delegate, pattern: injectionHit, preview: text.slice(0, 200) },
      });
    } catch { /* 账本失败不影响对话 */ }
    ctx.log("warn", `工人（${ctx.task.id}）第 ${step} 步 delegate 结论命中注入话术（${injectionHit}），已按数据边界处理`);
  }
  pushToolText(state, call, wrappedText);
}

/** R9b：工具调用管理分支（父工人的后台子任务管理 / tool_search / delegate）。返回 true=已处理。 */
async function handleManagementCall(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, call: ToolCallRequest): Promise<boolean> {
  if (ctx.sub.isSub) return false;
  if (call.name === ctx.names.subagentSend) {
    pushToolText(state, call, await ctx.executors.runSubagentSend(ctx.task, call, step, state.background));
    return true;
  }
  if (call.name === ctx.names.subagentStop) {
    pushToolText(state, call, await ctx.executors.runSubagentStop(ctx.task, call, step, state.background));
    return true;
  }
  if (call.name === TOOL_SEARCH_TOOL_NAME) {
    await handleToolSearchCall(ctx, state, call);
    return true;
  }
  if (call.name === ctx.names.delegate) {
    await handleDelegateCall(ctx, state, step, call);
    return true;
  }
  return false;
}

function handleUnknownTool(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, call: ToolCallRequest): void {
  ctx.log("warn", `工人（${ctx.task.id}）第 ${step} 步要了不存在的工具 ${call.name}：${call.arguments.slice(0, 120)}`);
  ctx.executors.recordCallStep(ctx.task, call, {
    ok: false,
    code: "bad_action",
    text: `没有这个工具：${call.name}`,
    taskId: ctx.task.id,
    stepId: null,
    approvalId: null,
    tier: 1,
    rule: "read_only",
    sideEffect: "safe",
    resultRef: null,
    snapshotRef: null,
  }, step);
  state.messages.push({
    role: "tool",
    tool_call_id: call.id,
    content:
      `没有这个工具：${call.name}。可用的只有 ${state.names.join(" / ")}。` +
      "别猜别的名字：打网页用 clean_browser 或 logged_browser，点桌面程序用 desktop，写文件用 files，" +
      "发/读微信用 wechat，查做法用 skillbook，练习夹用 practice。",
  });
}

async function tryCrossRunReadReuse(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, call: ToolCallRequest, hand: HandToolSpec | undefined): Promise<boolean> {
  if (hand === undefined || state.priorReads.size === 0) return false;
  if (call.name === FILES_TOOL_NAME) return tryFilesReadReuse(ctx, state, step, call);
  return tryChannelReadReuse(ctx, state, step, call);
}

async function tryFilesReadReuse(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, call: ToolCallRequest): Promise<boolean> {
  const readArgs = ctx.executors.argsOf(call);
  const readAction = typeof readArgs["action"] === "string" ? readArgs["action"] : "";
  const readPath = typeof readArgs["path"] === "string" ? readArgs["path"] : "";
  const dedupeKey = `files|${call.arguments}`;
  if ((readAction !== "read" && readAction !== "list") || readPath === "" || state.book.wasExecuted(dedupeKey)) return false;
  const prior = state.priorReads.get(`${readAction}|${readPath}`);
  if (prior === undefined) return false;
  return reusePriorRead(call, {
    db: ctx.db,
    task: ctx.task,
    step,
    log: ctx.log,
    book: state.book,
    prior,
    dedupeKey,
    who: `files ${readAction} ${prior.label}`,
    messages: state.messages,
    lastResults: state.lastResults,
  });
}

async function tryChannelReadReuse(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, call: ToolCallRequest): Promise<boolean> {
  const channelActions = ctx.channelReadonlyActions[call.name];
  if (channelActions === undefined) return false;
  const cArgs = ctx.executors.argsOf(call);
  const cAction = typeof cArgs["action"] === "string" ? cArgs["action"].trim().toLowerCase() : "";
  const dedupeKey = `${call.name}|${call.arguments}`;
  if (!channelActions.has(cAction) || state.book.wasExecuted(dedupeKey)) return false;
  const prior = state.priorReads.get(ctx.channelReadKey(call.name, cAction, cArgs));
  if (prior === undefined) return false;
  return reusePriorRead(call, {
    db: ctx.db,
    task: ctx.task,
    step,
    log: ctx.log,
    book: state.book,
    prior,
    dedupeKey,
    who: prior.label,
    messages: state.messages,
    lastResults: state.lastResults,
  });
}

async function authorizeAndExecute(
  ctx: WorkerLoopContext,
  state: WorkerLoopState,
  step: number,
  call: ToolCallRequest,
  hand: HandToolSpec | undefined,
  isRecall: boolean,
  isSkillbook: boolean,
): Promise<HandOutcome> {
  const auth = await authorizeCall(call, { task: ctx.task, step, log: ctx.log, identity: ctx.identity });
  if (auth !== null) return auth.outcome;
  if (call.name === PRACTICE_TOOL_NAME || hand !== undefined) state.realActionCalls += 1;
  if (call.name === PRACTICE_TOOL_NAME) return await ctx.executors.executePractice(ctx.task.id, call, state.runHandDeps);
  if (isRecall) return ctx.executors.executeRecall(ctx.task.id, call);
  if (isSkillbook) return ctx.executors.executeSkillbookCall(ctx.task.id, call);
  return await ctx.executors.executeHand(hand as HandToolSpec, ctx.task.id, call, state.runHandOverrides);
}

function updateErrorStreak(state: WorkerLoopState, outcome: HandOutcome): { code: string | null; count: number; note: string } {
  const rawStreak = outcome.ok ? null : (outcome.errorCode ?? outcome.code);
  const streakCode = rawStreak !== null && STREAK_EXEMPT.has(rawStreak) ? null : rawStreak;
  if (streakCode === null) {
    state.errStreakCode = null;
    state.errStreakCount = 0;
  } else if (streakCode === state.errStreakCode) {
    state.errStreakCount += 1;
  } else {
    state.errStreakCode = streakCode;
    state.errStreakCount = 1;
  }
  const note =
    streakCode !== null && state.errStreakCount >= 3
      ? `\n\n（同一个错误「${streakCode}」已经连续 ${state.errStreakCount} 次。这不是运气问题：` +
        "同样的做法再试一次还是这个结果。换一种不触发它的做法；如果换不了，" +
        "就直接用一句话说清为什么做不到，就此收工，别再换参数重试。）"
      : "";
  return { code: streakCode, count: state.errStreakCount, note };
}

/** R9e：结果正文包装（不可信边界 / 裁剪 / 连击提醒）。 */
function formatOutcomeForModel(
  call: ToolCallRequest,
  outcome: HandOutcome,
  input: { streakNote: string; isRecall: boolean; isSkillbook: boolean; repeatDigest: string },
): { wrappedBody: string; clipped: boolean } {
  void input.repeatDigest;
  const body = (outcome.ok ? outcome.text : `失败（${outcome.code}）：${outcome.text}`) + input.streakNote;
  const bodyForModel = input.isRecall ? body : clipToolResultForModel(body);
  const wrappedBody = input.isSkillbook ? bodyForModel : wrapUntrusted(call.name, bodyForModel);
  return { wrappedBody, clipped: bodyForModel !== body };
}

async function checkRepeatedResult(
  ctx: WorkerLoopContext,
  state: WorkerLoopState,
  step: number,
  call: ToolCallRequest,
  wrappedBody: string,
): Promise<RunResult | null> {
  void step;
  if (wrappedBody.length < 500) return null;
  const resultDigest = createHash("sha256").update(wrappedBody).digest("hex");
  if (resultDigest === state.lastResultDigest) state.sameResultStreak += 1;
  else {
    state.lastResultDigest = resultDigest;
    state.sameResultStreak = 1;
  }
  if (state.sameResultStreak < 2) return null;
  const detail = `[无新信息·结果重复] 连续 ${state.sameResultStreak} 次工具返回相同结果（${call.name}）`;
  ctx.log("warn", `工人（${ctx.task.id}）结果没有新信息，收口：${detail}`);
  return await ctx.executors.wrapUp(ctx.task, state.messages, detail, state.complete, state.activeModel);
}

function scanOutcomeInjection(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, call: ToolCallRequest, outcome: HandOutcome): void {
  void state;
  const injectionHit = scanUntrusted(call.name, outcome.text);
  if (injectionHit === null) return;
  try {
    appendEvent(ctx.db, {
      task_id: ctx.task.id,
      type: "injection_suspected",
      payload: { step, tool: call.name, pattern: injectionHit, preview: outcome.text.slice(0, 200) },
    });
  } catch { /* 账本失败不影响对话 */ }
  ctx.log("warn", `工人（${ctx.task.id}）第 ${step} 步 ${call.name} 的结果命中注入话术（${injectionHit}），已按数据边界处理`);
}

function recordStaleRunEvent(ctx: WorkerLoopContext, state: WorkerLoopState, step: number, call: ToolCallRequest, outcome: HandOutcome): void {
  void state;
  try {
    appendEvent(ctx.db, {
      task_id: ctx.task.id,
      type: "local_run_stale",
      payload: { run_epoch: ctx.task.run_epoch, step, tool: call.name, error: outcome.text.slice(0, 500) },
    });
  } catch { /* 账本失败不影响收尾 */ }
}

function classifyHardFailure(outcome: HandOutcome, hardCode: string): RunResult {
  if (hardCode === "user_control") {
    return { status: "error", error: `${USER_CONTROL_ERR_PREFIX} ${outcome.text}`.slice(0, 500) };
  }
  if (NEEDS_INPUT_CODES.has(hardCode)) {
    const label = NEEDS_INPUT_CODE_LABELS[hardCode] ?? hardCode;
    return { status: "error", error: `${NEEDS_INPUT_PREFIX} ${label}（${hardCode}）：${outcome.text}`.slice(0, 500) };
  }
  return { status: "error", error: `这一步做不了（${hardCode}）：${outcome.text}`.slice(0, 500) };
}

/** R9e：结果分类与收工控制（awaiting_approval / 硬失败 / 同错连击停手）。 */
function classifyOutcomeControl(
  ctx: WorkerLoopContext,
  state: WorkerLoopState,
  step: number,
  call: ToolCallRequest,
  outcome: HandOutcome,
  streak: { code: string | null; count: number },
): RunResult | null {
  if (!outcome.ok && outcome.code === "awaiting_approval") {
    ctx.log("info", `工人（${ctx.task.id}）第 ${step} 步出请示卡（${outcome.approvalId ?? "待批"}），不再多调一次模型`);
    return { status: "ok", text: outcome.text };
  }
  if (!outcome.ok) {
    const hardCode = outcome.errorCode;
    if (hardCode !== undefined && HARD_FAIL_CODES.has(hardCode)) {
      ctx.log("warn", `工人（${ctx.task.id}）遇到硬失败 ${hardCode}，不再试别的工具，直接收尾`);
      if (hardCode === "stale_run") recordStaleRunEvent(ctx, state, step, call, outcome);
      return classifyHardFailure(outcome, hardCode);
    }
  }
  if (streak.code !== null && streak.count >= 5) {
    ctx.log("warn", `工人（${ctx.task.id}）同一个错误连续 ${streak.count} 次（${streak.code}），停手问人`);
    return {
      status: "error",
      error: `${NEEDS_INPUT_PREFIX} 同一个错误连续 ${streak.count} 次（${streak.code}）：${outcome.text}`.slice(0, 500),
    };
  }
  return null;
}

/** 记一步的结果：成功执行 → 记最后有进展的步；有副作用的动作 → 计写入次数。 */
function noteCallOutcome(state: WorkerLoopState, step: number, outcome: HandOutcome): void {
  if (!outcome.ok) return;
  state.lastExecutedStep = step;
  if (outcome.sideEffect !== "safe") state.writeActionCalls += 1;
}

async function runAuthorizedCall(
  ctx: WorkerLoopContext,
  state: WorkerLoopState,
  step: number,
  call: ToolCallRequest,
  hand: HandToolSpec | undefined,
  isRecall: boolean,
  isSkillbook: boolean,
  digest: string,
): Promise<RunResult | null> {
  const outcome = await authorizeAndExecute(ctx, state, step, call, hand, isRecall, isSkillbook);
  noteCallOutcome(state, step, outcome);
  const stepId =
    outcome.stepId !== null || isRecall || isSkillbook
      ? outcome.stepId
      : ctx.executors.recordCallStep(ctx.task, call, outcome, step);
  const streak = updateErrorStreak(state, outcome);
  const formatted = formatOutcomeForModel(call, outcome, {
    streakNote: streak.note,
    isRecall,
    isSkillbook,
    repeatDigest: digest,
  });
  const repeated = await checkRepeatedResult(ctx, state, step, call, formatted.wrappedBody);
  if (repeated !== null) return repeated;
  if (!isSkillbook) scanOutcomeInjection(ctx, state, step, call, outcome);
  state.lastResults.set(digest, formatted.wrappedBody);
  state.messages.push({ role: "tool", tool_call_id: call.id, content: formatted.wrappedBody });
  const errorSuffix = outcome.errorCode === undefined ? "" : `/${outcome.errorCode}`;
  const stepSuffix = stepId === null ? "" : `，步骤 ${stepId}`;
  ctx.log(
    outcome.ok ? "info" : "warn",
    `工人（${ctx.task.id}）第 ${step} 步 ${call.name}：${outcome.code}${errorSuffix}${stepSuffix}`,
  );
  return classifyOutcomeControl(ctx, state, step, call, outcome, streak);
}
