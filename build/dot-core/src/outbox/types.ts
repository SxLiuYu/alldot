/**
 * src/outbox/types.ts —— 出口模块的公共类型。
 * 事件 + 两个端口（sender / store），不碰任何传输实现。
 */

import type { FeishuCard } from "../bridge/feishu-card.ts";

/**
 * 出口通道注册表：通道清单、入口别名与降级前缀只在这里定义一次。
 * 加通道就加一条；发送器注册表在 outbox-host.ts，按这里的键注册。
 */
export const OUTBOX_CHANNELS = {
  feishu: { prefix: "", aliases: ["feishu"] },
  voice: { prefix: "（来自言出）", aliases: ["voice", "xiaozhi", "opensky"] },
  tmall: { prefix: "（来自天猫精灵）", aliases: ["tmall"] },
  screen: { prefix: "（来自展示屏）", aliases: ["screen"] },
} as const;

export type OutboxChannel = keyof typeof OUTBOX_CHANNELS;
export const DEFAULT_OUTBOX_CHANNEL: OutboxChannel = "feishu";

/** 入口上报的来源（xiaozhi / opensky / ...）归一到出口通道；认不出来一律飞书。 */
export function normalizeOutboxChannel(raw: unknown): OutboxChannel {
  if (typeof raw !== "string") return DEFAULT_OUTBOX_CHANNEL;
  const value = raw.trim().toLowerCase();
  for (const channel of Object.keys(OUTBOX_CHANNELS) as OutboxChannel[]) {
    if ((OUTBOX_CHANNELS[channel].aliases as readonly string[]).includes(value)) return channel;
  }
  return DEFAULT_OUTBOX_CHANNEL;
}

/**
 * 出口事件种类（单源）：类型、HTTP 入口校验、调用方都从这一份派生。
 * - orphan_approval 是 push 侧的生产者 kind，进出口前映射成 approval_cleanup；
 * - paused（④-2 起接发送）按 key 去重发一条，不参与 notice 的 15 分钟正文去重。
 */
export const OUTBOX_EVENT_KINDS = [
  "progress",
  "result",
  "approval",
  "approval_cleanup",
  "notice",
  "paused",
] as const;

export type OutboxEventKind = (typeof OUTBOX_EVENT_KINDS)[number];

export interface OutboxEvent {
  kind: OutboxEventKind;
  /** 出口通道；缺省走飞书。 */
  channel?: OutboxChannel;
  /** 目标会话。出口不决定发给谁，调用方填好。 */
  chatId: string;
  /** 正文由主 agent 写好，出口不改写文案。 */
  text: string;
  /** progress / result 用：同一任务固定 20 秒节流、结果抢占进度。 */
  taskId?: string;
  /** 统一去重键（与 push 侧 seen 键同口径，全键：approval:<id> / orphan:<id> / progress:<id>:<桶号> / paused:<id>:<ts>）。
   *  approval / pending approval_cleanup / paused 去重、approval_cleanup 折叠按它分组；
   *  notice 带 key 时按持久 store 去重（调用方带命名空间前缀，如 notice:market:...），无 key 仍走正文 15 分钟内存去重。 */
  key?: string;
  /** result 必填：用户原话前 30 字，结果消息以它开头。 */
  userQuote?: string;
  /** approval_cleanup：待决策卡永不折叠，true 时走 approval 逻辑。 */
  pending?: boolean;
  /** 审批卡的飞书 interactive JSON（结构同 bridge/feishu-card.ts 的 FeishuCard）。
   *  带了就按卡片发一条；不认卡片的通道/降级路径回落 text。 */
  card?: FeishuCard;
}

/** 发送端口选项：分段批次号 + 可选卡片。card 只透传给已注册通道，降级通道回落 text。 */
export interface OutboxSendOptions {
  batchId?: string;
  card?: FeishuCard;
}

/** 单个通道的发送函数。出口不 await，Promise 拒绝由发送器自己记死信。 */
export type OutboxSendFn = (chatId: string, text: string, opts?: OutboxSendOptions) => Promise<void>;

/** 发送端口，浅接口：调用方只传通道，不感知内部注册表。 */
export interface OutboxSender {
  send(channel: OutboxChannel, chatId: string, text: string, opts?: OutboxSendOptions): Promise<void>;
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
  /** approval 已发标记；默认落 ~/.allbot/dot/state/push-seen.jsonl（与 push seen 同文件，追加式 JSONL）。 */
  store?: OutboxStore;
  /** 覆盖默认 seen 文件路径（旧 outbox/seen.json 会在启动时迁移进来）。 */
  seenPath?: string;
  /** 观察日志（如 notice 带 key 命中持久去重时的 dedup_hit）；默认不打印。 */
  log?: (message: string) => void;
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
