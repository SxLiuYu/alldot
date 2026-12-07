/**
 * src/dispatch/background-queue.ts —— 后台只读调研的启动队列。
 *
 * 父工人一次可能派很多 `agent:"explore", background:true` 的调研，默认最多 3 个并行、
 * 再排 8 个，其余直接回「排队已满」。队列只管「何时调用 start()」，不碰模型与账本：
 * start() 由调用方注入（在 local-worker.ts 里就是建 run + 起 runLoop）。
 *
 * 两个容易踩的点：
 * - start() 里若同步抛错，不能把队列卡死：记录到可选 onError，继续启动后面的；
 * - releaseAll() 之后 limit 视为无限（父任务收工时要让排队中的调研都跑起来）。
 */

/** 默认并行上限（与 local-worker 的文案共用，免得两边写死两个数漂移）。 */
export const DEFAULT_START_LIMIT = 3;
/** 默认等待位上限。3 个在跑 + 8 个排队 = 11 个接纳，第 12 个起 full。 */
export const DEFAULT_MAX_WAITING = 8;

export interface QueueSubmit {
  status: "started" | "queued" | "full";
  /** queued 时从 1 起；started/full 为 0。 */
  position: number;
}

export interface StartQueueOptions {
  /** start() 同步抛错时的记录口；错误不抛给调用方，但也不能静默丢掉。 */
  onError?: (error: unknown) => void;
}

interface WaitingStart {
  start: () => void;
  /** 可选标识（local-worker 传子任务号），用于 subagent_stop 取消排队中的任务。 */
  key?: string;
}

export class StartQueue {
  private readonly waitList: WaitingStart[] = [];
  private running = 0;
  private limit: number;
  private readonly maxWaiting: number;
  private readonly onError?: (error: unknown) => void;
  /** 带 key 的 done 只生效一次（终态落地与父轮询删除都会调，避免重复补槽）。 */
  private readonly doneKeys = new Set<string>();

  constructor(
    limit: number = DEFAULT_START_LIMIT,
    maxWaiting: number = DEFAULT_MAX_WAITING,
    options: StartQueueOptions = {},
  ) {
    this.limit = limit;
    this.maxWaiting = maxWaiting;
    this.onError = options.onError;
  }

  /**
   * 有槽就同步 start 并返回 started；否则排进 FIFO，返回 queued(position 从 1 起)；
   * 等待位也满了就返回 full(position 0)，start 不会被调用。
   */
  submit(start: () => void, key?: string): QueueSubmit {
    if (this.running < this.limit) {
      this.running += 1;
      if (!this.invoke(start)) {
        // start 没真起来就不能白占一个槽，继续把后面的顶上来。
        this.running -= 1;
        this.pump();
      }
      return { status: "started", position: 0 };
    }
    if (this.waitList.length >= this.maxWaiting) return { status: "full", position: 0 };
    this.waitList.push({ start, key });
    return { status: "queued", position: this.waitList.length };
  }

  /** 一个在跑的任务结束：空出槽，并连续启动队首（直到满或队列空）。 */
  done(key?: string): void {
    if (key !== undefined) {
      if (this.doneKeys.has(key)) return;
      this.doneKeys.add(key);
    }
    if (this.running > 0) this.running -= 1;
    this.pump();
  }

  /** 还在等位的个数。 */
  waiting(): number {
    return this.waitList.length;
  }

  /** 已经 start 且还没 done 的个数。 */
  active(): number {
    return this.running;
  }

  /** 只读：还有没有接纳新调研的槽（在跑未满或等待位未满）。submit 语义不变。 */
  canAccept(): boolean {
    return this.running < this.limit || this.waitList.length < this.maxWaiting;
  }

  /** 父任务收工：放开上限，把等待中的全部按 FIFO 启动；此后 submit 一律立即启动。 */
  releaseAll(): void {
    this.limit = Number.POSITIVE_INFINITY;
    this.pump(true);
  }

  /** 取消一个还没启动的等待项（key 由 submit 传入）。返回 true 表示确实从队列里摘掉了。 */
  cancel(key: string): boolean {
    const index = this.waitList.findIndex((item) => item.key === key);
    if (index < 0) return false;
    this.waitList.splice(index, 1);
    return true;
  }

  /** 收工兜底：还没启动的等待项 key（正常 releaseAll 后为空）。 */
  pendingKeys(): string[] {
    return this.waitList.map((item) => item.key).filter((key): key is string => key !== undefined);
  }

  /** 清掉还没启动的等待项（只在收工丢弃时调用，避免重复报告）。 */
  clearPending(): void {
    this.waitList.length = 0;
  }

  private pump(forceAll = false): void {
    while (this.waitList.length > 0 && (forceAll || this.running < this.limit)) {
      const next = this.waitList.shift()!;
      this.running += 1;
      if (!this.invoke(next.start)) {
        this.running -= 1;
        // 这个 start 抛了，继续下一个，不让队列卡在它后面。
      }
    }
  }

  /** 返回是否真的启动成功；错误交给 onError，不抛回调用方。 */
  private invoke(start: () => void): boolean {
    try {
      start();
      return true;
    } catch (err) {
      this.onError?.(err);
      return false;
    }
  }
}
