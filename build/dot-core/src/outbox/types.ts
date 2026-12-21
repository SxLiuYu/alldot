/**
 * src/outbox/types.ts —— 出口模块的公共类型。
 * 五种事件 + 两个端口（sender / store），不碰任何传输实现。
 */

/** 出口事件种类；paused 归入 notice，orphan_approval 归入 approval_cleanup。 */
export type OutboxEventKind = "progress" | "result" | "approval" | "approval_cleanup" | "notice";

export interface OutboxEvent {
  kind: OutboxEventKind;
  /** 目标会话。出口不决定发给谁，调用方填好。 */
  chatId: string;
  /** 正文由主 agent 写好，出口不改写文案。 */
  text: string;
  /** progress / result 用：同一任务固定 20 秒节流、结果抢占进度。 */
  taskId?: string;
  /** approval id / ask_once_key。approval 去重、approval_cleanup 折叠都按它分组。 */
  key?: string;
  /** result 必填：用户原话前 30 字，结果消息以它开头。 */
  userQuote?: string;
  /** approval_cleanup：待决策卡永不折叠，true 时走 approval 逻辑。 */
  pending?: boolean;
}

/** 发送端口，由调用方注入；出口自己不建任何 HTTP 连接。 */
export interface OutboxSender {
  sendText(chatId: string, text: string, opts?: { batchId?: string }): Promise<void>;
}

/** 三个开关，各自独立；全关等于回到「每条事件立刻发一条」的现状。 */
export interface OutboxConfig {
  merge: boolean;
  dedupe: boolean;
  approvalFold: boolean;
}

/** 已发标记端口。默认实现落 JSON 文件，测试可注入内存版。 */
export interface OutboxStore {
  has(key: string): boolean;
  add(key: string): void;
  keys(): string[];
}

export interface OutboxOptions {
  sender: OutboxSender;
  config: OutboxConfig;
  /** 返回 epoch ms；默认 Date.now。submit 用，flush 直接吃传入的 now。 */
  clock?: () => number;
  /** approval 已发标记；默认落 ~/.allbot/dot/outbox/seen.json。 */
  store?: OutboxStore;
  /** 覆盖默认 seen 文件路径。 */
  seenPath?: string;
}

export interface OutboxHandle {
  submit(event: OutboxEvent): void;
  /** 结算所有到期项：进度窗口、折叠摘要、30 秒静默兜底。无到期项时零开销。 */
  flush(now: number): void;
  /** 清空状态并释放进程内单例。 */
  dispose(): void;
}

export const DEFAULT_OUTBOX_CONFIG: OutboxConfig = {
  merge: true,
  dedupe: true,
  approvalFold: true,
};
