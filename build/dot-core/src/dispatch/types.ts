/**
 * src/dispatch/types.ts —— 派发器对外的小类型面。
 *
 * 这些类型只描述「派发器和调用方之间的契约」。账本行类型、配置类型都从原处取，
 * 这里不复制一份——复制出来的那份迟早会和账本对不上。
 */

import type { TaskRow, TaskState } from "../ledger/index.ts";
import type { DotCoreConfig } from "../config.ts";
import type { FeishuHandLike } from "../agenda/feishu-calendar.ts";

export type DispatchLogger = (level: "info" | "warn" | "error", message: string) => void;

/** agenda handler 请求调度器落账的状态（handler 自己不改任务行）。 */
export interface AgendaTaskState {
  state: Exclude<TaskState, "running" | "queued">;
  reason: string;
  blockedOn?: { type: "human"; reason: string };
}
/** 调度器传给 agenda handler 的上下文；workerId/sessionKey/runEpoch 都来自 claim 本身。 */
export interface AgendaHandlerContext {
  task: TaskRow;
  taskId: string;
  workerId: string;
  runEpoch: number;
  sessionKey: string;
  /** agenda 飞书手；未注入时不确定副作用一律转人工，不自动重发。 */
  feishu?: FeishuHandLike;
  /**
   * 启动/定时恢复查重：扫 executing/failed/uncertain，命中补记、未命中转人工。
   * 与 createAgendaHandler / handleResume 共用同一套阶段 C 恢复逻辑。
   */
  recoverAgendaSideEffects?: () => Promise<{
    recovered: string[];
    needsReview: string[];
    notFound: string[];
    failed: string[];
  }>;
}

/** agenda handler 的返回报告；taskState 是请求调度器写入的状态，不写就只对齐报告。 */
export interface AgendaHandlerResult {
  taskId: string;
  workerId: string;
  sessionKey: string;
  runId: string | null;
  outcome: "done" | "failed" | "paused" | "left";
  state: TaskState | null;
  detail: string;
  taskState?: AgendaTaskState;
}

/** handler 抛错时携带这个标记表示飞书写副作用不确定，调度器必须转人工。 */
export const AGENDA_UNCERTAIN_SYMBOL = Symbol.for("dot-core.agenda.sideEffectUncertain");

export function agendaUncertainError(message: string): Error & { [AGENDA_UNCERTAIN_SYMBOL]?: true } {
  const err = new Error(message) as Error & { [AGENDA_UNCERTAIN_SYMBOL]?: true };
  err[AGENDA_UNCERTAIN_SYMBOL] = true;
  return err;
}

export function isAgendaUncertainError(err: unknown): boolean {
  return err instanceof Error && (err as Error & { [AGENDA_UNCERTAIN_SYMBOL]?: true })[AGENDA_UNCERTAIN_SYMBOL] === true;
}

/** 一次 tick 的结局。测试用它断言语义，日志用它给人看。 */
export type TickStatus = "disabled" | "no_runtime" | "refused" | "idle" | "dispatching";

export interface WorkerRunReport {
  taskId: string;
  workerId: string;
  sessionKey: string;
  runId: string | null;
  /** done/failed/paused = 本次派发给出的结论；left = 任务状态不归派发器改（等审批/已取消等）。 */
  outcome: "done" | "failed" | "paused" | "left";
  /** 会话结束后的任务状态（可能被闸门改成 awaiting_approval）。 */
  state: TaskState | null;
  detail: string;
}

export interface TickReport {
  status: TickStatus;
  detail: string;
  /** 本次 tick 认领到的任务 id（按认领顺序）。 */
  claimed: string[];
  /** 每个认领任务的会话结果。 */
  results: WorkerRunReport[];
}

export interface DispatcherConfigSlice {
  dispatch: DotCoreConfig["dispatch"];
}
