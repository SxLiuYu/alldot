/**
 * src/progress/index.ts —— 做事审查（施工单 B6，用户决定 3）。
 *
 * 一句话：工人循环里每 PROGRESS_CHECK_INTERVAL 步看一眼「有没有新产物」，
 * 连续 PROGRESS_STALL_LIMIT 个窗口都没新产物就停下来问人，不烧到步数上限。
 *
 * 与相邻机制的关系（不重复造，见施工单 1.2）：
 * - `REPEAT_LIMIT`（local-worker.ts）抓「同一个动作重复」；这里抓「动作不重复
 *   但结果也不变」——判据是账本里 `steps.result_ref`（= artifacts.hash，内容变了
 *   ref 就变），不是调用参数。
 * - `drift/` 的跑偏裁判用模型，因为跑偏是语义问题；推进与否是数据问题，
 *   能算就不问模型。本文件零模型调用。
 * - 判定不改终态（同 drift 的纪律）；终态由调用方借 `[needs-input]` 通道
 *   走 settle 的 needs-input 分支落 paused，本模块只出判定与人话原因。
 *
 * 边界（施工单 1.5，测试守着）：
 * - 窗口内一步产物都没有（result_ref 全空）→ no_data，不计入 stalled
 *   （否则只读任务会被误停）；这类空转由 REPEAT_LIMIT 与步数上限兜。
 * - 账本读不到 → no_data，不计入。
 * - 窗口内步数 < 1 → no_data。
 * - seenRefs 每次 run 重建（ProgressTracker 是 runLoop 里 new 的），跨 run 不累积。
 */

import { appendEvent, listSteps, type LedgerDb } from "../ledger/index.ts";

/** 每 5 步审一次（施工单 1.4：done 任务平均 14.4 步、上限 40 步，5 步能审 7 次）。 */
export const PROGRESS_CHECK_INTERVAL = 5;

/** 连续 3 次判定「没推进」就停（比 REPEAT_LIMIT=4 的单动作重复覆盖面更宽）。 */
export const PROGRESS_STALL_LIMIT = 3;

export type ProgressVerdict = "advancing" | "stalled" | "no_data";

/** 一次审查窗口里的步骤原料（从 steps 行裁剪出来的最小集）。 */
export interface ProgressWindowStep {
  seq: number;
  tool: string | null;
  resultRef: string | null;
}

export interface ProgressJudgement {
  verdict: ProgressVerdict;
  /** 窗口内此前没出现过、这次新出现的产物 ref（稳定排序：按窗口内首次出现顺序）。 */
  newRefs: string[];
  windowFromSeq: number | null;
  windowToSeq: number | null;
  /** 人话摘要；stalled 时是要拼进停机原因的「窗口摘要」，其余是短说明。 */
  why: string;
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/** 窗口摘要：出现最多的工具名（最多 2 个）+ 重复的 ref 前 12 位，让用户看懂卡在哪。 */
function stalledWhy(window: readonly ProgressWindowStep[]): string {
  const toolCount = new Map<string, number>();
  for (const s of window) {
    const tool = (s.tool ?? "").trim();
    if (tool === "") continue;
    toolCount.set(tool, (toolCount.get(tool) ?? 0) + 1);
  }
  const tools = [...toolCount.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([tool]) => tool)
    .join(" / ");
  const firstRef = window.find((s) => (s.resultRef ?? "").trim() !== "")?.resultRef ?? "";
  const ref12 = clip(firstRef.trim(), 12);
  const parts: string[] = [`最后 ${window.length} 步的产物内容与之前完全一样`];
  if (tools !== "") parts.push(`（一直在 ${tools}${ref12 === "" ? "" : `；重复产物 ${ref12}`}）`);
  else if (ref12 !== "") parts.push(`（重复产物 ${ref12}）`);
  return parts.join("");
}

/**
 * 判一次推进审查。纯函数，永不抛。
 * 判据（施工单 1.3/1.4）：窗口内有没有任何一步的 result_ref 是 seenRefs 里没有的。
 */
export function classifyProgress(
  window: readonly ProgressWindowStep[],
  seenRefs: ReadonlySet<string>,
): ProgressJudgement {
  const from = window.length > 0 ? window[0]!.seq : null;
  const to = window.length > 0 ? window[window.length - 1]!.seq : null;
  if (window.length < 1) {
    return { verdict: "no_data", newRefs: [], windowFromSeq: from, windowToSeq: to, why: "窗口内没有步骤" };
  }
  const refs = window
    .map((s) => (s.resultRef ?? "").trim())
    .filter((ref) => ref !== "");
  if (refs.length === 0) {
    return {
      verdict: "no_data",
      newRefs: [],
      windowFromSeq: from,
      windowToSeq: to,
      why: "窗口内一步产物都没有（result_ref 全空），不算没推进（只读任务靠这里豁免）",
    };
  }
  const newRefs: string[] = [];
  for (const ref of refs) {
    if (!seenRefs.has(ref) && !newRefs.includes(ref)) newRefs.push(ref);
  }
  if (newRefs.length > 0) {
    return {
      verdict: "advancing",
      newRefs,
      windowFromSeq: from,
      windowToSeq: to,
      why: `窗口内有 ${newRefs.length} 个新产物（如 ${clip(newRefs[0]!, 12)}）`,
    };
  }
  return {
    verdict: "stalled",
    newRefs: [],
    windowFromSeq: from,
    windowToSeq: to,
    why: stalledWhy(window),
  };
}

export interface RecordProgressInput {
  taskId: string;
  judgement: ProgressJudgement;
  /** 判完这条窗口之后的连续 stalled 计数。 */
  stallCount: number;
}

/** progress_check 事件落账。照 drift 的 recordDriftVerdict 形状：inTransaction + appendEvent。 */
export function recordProgressCheck(db: LedgerDb, input: RecordProgressInput): number | null {
  try {
    const event = appendEvent(db, {
      task_id: input.taskId,
      type: "progress_check",
      payload: {
        task_id: input.taskId,
        verdict: input.judgement.verdict,
        window_from_seq: input.judgement.windowFromSeq,
        window_to_seq: input.judgement.windowToSeq,
        new_refs: input.judgement.newRefs,
        stall_count: input.stallCount,
        why: input.judgement.why,
      },
    });
    return event.seq;
  } catch {
    return null; // 账本失败不影响工人循环
  }
}

export interface ProgressCheckOutcome {
  verdict: ProgressVerdict;
  /** 连续 stalled 的窗口数（no_data 不清零也不加一）。 */
  stallCount: number;
  /** 达到 PROGRESS_STALL_LIMIT，工人应该停下来问人。 */
  stop: boolean;
  /** stop 时的人话原因（格式见施工单：连续 N 次审查（共 M 步）…停下来问你。）。 */
  reason: string;
  /** 这次审查落的 progress_check 事件号；落账失败是 null。 */
  eventSeq: number | null;
}

/**
 * 一次 run 内的推进审查器。在 runLoop 里 new，按步调用 checkAtStep：
 * 不是审查步就返回 null；是审查步就读账本窗口、判定、落事件。
 */
export class ProgressTracker {
  private readonly seenRefs = new Set<string>();
  private lastSeq = 0;
  private stallCount = 0;
  private stalledSteps = 0;

  private readonly db: LedgerDb;
  private readonly taskId: string;

  constructor(db: LedgerDb, taskId: string) {
    this.db = db;
    this.taskId = taskId;
  }

  /** 是否到审查步（step % PROGRESS_CHECK_INTERVAL === 0）。测试与循环头共用。 */
  isCheckStep(step: number): boolean {
    return step % PROGRESS_CHECK_INTERVAL === 0;
  }

  /**
   * 在第 step 步审查。永不抛：账本读不到按 no_data 处理、事件落账失败吞掉。
   * 返回 null 表示这一步不是审查步（循环里直接跳过）。
   */
  checkAtStep(step: number): ProgressCheckOutcome | null {
    if (!this.isCheckStep(step)) return null;

    let window: ProgressWindowStep[] = [];
    let readable = false;
    try {
      const rows = listSteps(this.db, this.taskId);
      window = rows
        .filter((s) => s.seq > this.lastSeq)
        .map((s) => ({ seq: s.seq, tool: s.tool, resultRef: s.result_ref }));
      readable = true;
    } catch {
      // 账本读不到：按 no_data 处理，不计入 stalled，也不推进 lastSeq
    }

    const judgement = classifyProgress(window, this.seenRefs);
    if (readable) {
      for (const s of window) {
        const ref = (s.resultRef ?? "").trim();
        if (ref !== "") this.seenRefs.add(ref);
      }
      if (window.length > 0) {
        this.lastSeq = Math.max(this.lastSeq, window[window.length - 1]!.seq);
      }
    }

    if (judgement.verdict === "advancing") {
      this.stallCount = 0;
      this.stalledSteps = 0;
    } else if (judgement.verdict === "stalled") {
      this.stallCount += 1;
      this.stalledSteps += window.length;
    }

    const stop =
      judgement.verdict === "stalled" && this.stallCount >= PROGRESS_STALL_LIMIT;
    const reason = stop
      ? `连续 ${this.stallCount} 次审查（共 ${this.stalledSteps} 步）没有新产物：${judgement.why}。这一段没在推进，停下来问你。`
      : "";
    const eventSeq = recordProgressCheck(this.db, {
      taskId: this.taskId,
      judgement,
      stallCount: this.stallCount,
    });
    return { verdict: judgement.verdict, stallCount: this.stallCount, stop, reason, eventSeq };
  }
}
