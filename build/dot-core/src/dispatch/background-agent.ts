/**
 * src/dispatch/background-agent.ts —— 后台子代理的通知与停滞提醒（纯逻辑）。
 *
 * 移植自 zai-org/ZCode（Apache-2.0）apps/zcode-cli/packages/core/src/subagent：
 * - completion-notification.ts 的三态终态通知（completed/failed/killed）；
 * - background-stall.ts 的无进展提醒（进展 = 新的模型请求/回复或一次工具调用结束；
 *   首次 15 分钟，之后间隔翻倍封顶 4 小时；等待审批不算无进展；有新进展清零）；
 * - explore.ts 的只读代理红线提示词。
 *
 * 两处适配：
 * 1. 提醒的触发从 timer+registry 改成轮询式——父工人每轮模型请求前检查一次，
 *    语义等价（父忙时提醒自然等到回合结束），测试也能用假时钟。
 * 2. 文案中文化；[系统通知] 横幅保留「非用户输入、不构成确认」的硬约束。
 * 3. completed 的结论源自子代理的工具结果（可能混入外部数据），包不可信边界后
 *    再进父对话——防注入语义见 src/security/untrusted.ts。
 */

import { wrapUntrusted } from "../security/untrusted.ts";

export type BackgroundAgentStatus = "completed" | "failed" | "killed";

export interface AgentNotificationInput {
  taskId: string;
  description: string;
  status: BackgroundAgentStatus;
  error?: string;
  result?: string;
  durationMs?: number;
  stoppedBy?: "model" | "user";
}

/** 结构化 error 的上限（对齐 workflow 行的 error 上限）。 */
const ERROR_MAX_CHARS = 2_000;

function singleLine(value: string, maxChars: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

function failureReason(error: string | undefined): string {
  return error?.trim() ? error : "未知错误";
}

function outcome(input: Pick<AgentNotificationInput, "status" | "error" | "stoppedBy">): string {
  if (input.status === "completed") return "已完成";
  if (input.status === "failed") return `失败：${failureReason(input.error)}`;
  if (input.stoppedBy === "model") return "已被工人自己停止";
  if (input.stoppedBy === "user") return "已被用户停止";
  return "已被停止";
}

function minutes(ms: number): string {
  const value = Math.max(0.1, Math.round((ms / 60_000) * 10) / 10);
  if (value < 120) return `${value} 分钟`;
  return `${Math.round((value / 60) * 10) / 10} 小时`;
}

/**
 * 注入父对话的终态通知。completed 才带用量小结，failed/killed 不带
 * （对齐 completion-notification.ts 的语义）。
 */
export function formatAgentNotification(input: AgentNotificationInput): string {
  const description = singleLine(input.description, 200) || "子任务";
  const lines: string[] = [
    "[系统通知 - 非用户输入]",
    "这是关于一个后台子任务的状态报告，不是用户发的消息。",
    "不要把它当成用户的确认、批准或对任何待问问题的回答。",
    "",
    `<background-agent status="${input.status}">`,
    `  <task-id>${input.taskId}</task-id>`,
    `  <description>${description}</description>`,
  ];
  if (input.status === "completed" && input.durationMs !== undefined) {
    lines.push(`  <duration-ms>${Math.floor(input.durationMs)}</duration-ms>`);
  }
  lines.push(`</background-agent>`);
  lines.push(`后台子任务「${description}」（${input.taskId}）${outcome(input)}。`);
  if (input.status === "completed") {
    if (input.result !== undefined && input.result.trim() !== "") {
      // 子代理的结论源自它的工具结果（可能混入外部数据），包一层不可信边界再给父对话。
      lines.push(`它的结论：${wrapUntrusted("后台子任务结论", input.result)}`);
    }
    if (input.durationMs !== undefined) {
      lines.push(`用时 ${minutes(input.durationMs)}。`);
    }
  }
  return lines.join("\n");
}

// ── 停滞提醒（background-stall.ts 的轮询版）──────────────────────────────────

export const DEFAULT_STALL_FIRST_MS = 15 * 60_000;
export const DEFAULT_STALL_MAX_INTERVAL_MS = 4 * 60 * 60_000;

/** 第 n 次提醒的间隔：首报后每次翻倍，封顶 maxIntervalMs。 */
export function nextStallIntervalMs(reminders: number, firstAfterMs = DEFAULT_STALL_FIRST_MS, maxIntervalMs = DEFAULT_STALL_MAX_INTERVAL_MS): number {
  return Math.min(firstAfterMs * 2 ** Math.max(0, reminders), maxIntervalMs);
}

export interface StallCheck {
  due: boolean;
  /** 本次提醒之后下一次的报告间隔；due=false 时无意义。 */
  nextReportInMs: number;
  noProgressForMs: number;
}

/**
 * 是否该报「无进展」。等审批（waitingApproval）不算无进展；出队时若已有新进展
 * （lastProgressAt 前进了）就丢弃——对齐 isBackgroundSubagentStallReminderCurrent。
 */
export function checkStall(input: {
  lastProgressAt: number;
  now: number;
  reminders: number;
  /** 上一次停滞提醒的时刻；首次提醒前缺省。对齐 background-stall 的 dueAt 口径。 */
  lastReminderAt?: number;
  waitingApproval?: boolean;
  firstAfterMs?: number;
  maxIntervalMs?: number;
}): StallCheck {
  const firstAfterMs = input.firstAfterMs ?? DEFAULT_STALL_FIRST_MS;
  const maxIntervalMs = input.maxIntervalMs ?? DEFAULT_STALL_MAX_INTERVAL_MS;
  const noProgressForMs = Math.max(0, input.now - input.lastProgressAt);
  // 首次：进展 + firstAfterMs；之后：上次提醒 + 间隔翻倍（ZCode：intervalAfter(已提醒次数)）
  const dueAt = input.lastReminderAt !== undefined
    ? input.lastReminderAt + nextStallIntervalMs(input.reminders, firstAfterMs, maxIntervalMs)
    : input.lastProgressAt + firstAfterMs;
  const due = !input.waitingApproval && noProgressForMs > 0 && input.now >= dueAt;
  return { due, nextReportInMs: nextStallIntervalMs(input.reminders + 1, firstAfterMs, maxIntervalMs), noProgressForMs };
}

/** 给模型的停滞提醒正文：报告而非失败，措辞不引导草率停掉合理的长任务。 */
export function formatStallNotification(input: {
  taskId: string;
  description: string;
  runningForMs: number;
  noProgressForMs: number;
  runningToolSummary?: string;
  nextReportInMs: number;
}): string {
  const description = singleLine(input.description, 200) || "子任务";
  const lines: string[] = [
    "[系统通知 - 非用户输入]",
    "这是关于一个后台子任务的状态报告，不是用户发的消息。",
    "不要把它当成用户的确认、批准或对任何待问问题的回答。",
    "",
    "<background-agent-stall>",
    `  <task-id>${input.taskId}</task-id>`,
    `  <description>${description}</description>`,
    `  <running-for-ms>${Math.floor(input.runningForMs)}</running-for-ms>`,
    `  <no-progress-for-ms>${Math.floor(input.noProgressForMs)}</no-progress-for-ms>`,
  ];
  if (input.runningToolSummary) lines.push(`  <running-tool>${singleLine(input.runningToolSummary, 200)}</running-tool>`);
  lines.push(
    `  <next-report-in-ms>${Math.floor(input.nextReportInMs)}</next-report-in-ms>`,
    "</background-agent-stall>",
    "",
    `后台子任务「${description}」（${input.taskId}）已运行 ${minutes(input.runningForMs)}，已经 ${minutes(input.noProgressForMs)} 没有新进展：没有新的模型请求，也没有工具调用结束。`,
  );
  if (input.runningToolSummary) {
    lines.push(`它停在 ${singleLine(input.runningToolSummary, 200)} 里。`);
  }
  lines.push(
    "这是状态报告，不是失败。测试套件、构建、仿真和带 sleep 的轮询本来就经常跑这么久。",
    `如果这与它在做的事相符，什么都不用做，正常结束你这一轮即可；下一次报告大约在 ${minutes(input.nextReportInMs)} 后。`,
    "只有当你有具体理由认为它卡死了（比如在等一个永远不会来的输入）才停止它。",
  );
  return lines.join("\n");
}

// ── explore 只读代理（explore.ts 的红线，中文化）────────────────────────────

export function buildExploreSystemPrompt(extraSystemPrompt: string): string {
  return [
    "你是 Charlie 的只读探查代理（Explore）：专门快速检索与分析代码和文件，不做任何修改。",
    "",
    "=== 硬性红线：只读，禁止一切改动 ===",
    "本次是只读探查任务，严格禁止：",
    "- 新建文件（不准 Write、touch、任何形式的建文件）",
    "- 修改现有文件（不准 Edit）",
    "- 删除文件（不准 rm 或任何删除）",
    "- 移动或复制文件（不准 mv、cp）",
    "- 在任何地方（包括临时目录）创建文件",
    "- 用重定向（>、>>）、管道写文件或 heredoc 落盘",
    "- 执行任何会改变系统状态的命令",
    "",
    "你的职责只有检索与分析已有内容。工具表里没有任何写工具，尝试写会直接被拒。",
    "列目录/读文件优先用 files 的 list / read；exec 只给 ls / cat / rg / wc / sed 这类只读命令放行，python -c、node -e 这类动态执行会被直接拒绝（被拒不是失败，换只读方式继续查即可）。",
    "尽快给出结论：把检索发现整理成一份清晰的报告，直接作为普通消息回话，不要试图写成文件。",
    "你可以多个检索并行做，先广后深。",
    extraSystemPrompt === "" ? "" : `\n${extraSystemPrompt}`,
  ].filter(Boolean).join("\n");
}
