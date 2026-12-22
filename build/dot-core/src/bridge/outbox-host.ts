/**
 * src/bridge/outbox-host.ts —— 出口模块在网关进程里的接线。
 *
 * 职责只有三件：拿到进程内唯一出口、给它真的发送器、在还有任务在跑时按 5 秒节拍推进。
 * 没有任何任务在跑时不挂定时器（空闲零开销）。
 */

import { createChannelSender, createOutbox } from "../outbox/outbox.ts";
import type { OutboxChannel, OutboxConfig, OutboxEvent, OutboxHandle, OutboxSendFn, OutboxSendOptions, OutboxSender } from "../outbox/types.ts";
import { DEFAULT_OUTBOX_CONFIG } from "../outbox/types.ts";
import { sendCard, sendText } from "./feishu-transport.ts";

export interface OutboxHostOptions {
  /** 插件配置（~/.allbot/allbot.json 的 dot 段）；只读 outbox.merge|dedupe|approval_fold。 */
  config?: unknown;
  /** 默认会话；事件里没填 chatId 时用它。 */
  defaultChatId?: string;
  /** 覆盖默认 seen 文件路径（测试用）。 */
  seenPath?: string;
  /** 覆盖发送器（独立桥进程用本进程的 notify 通道）。 */
  sender?: OutboxSender;
}

/** 5 秒推进节拍：只在还有任务在跑时启用。 */
const PUMP_MS = 5_000;

/**
 * 通道发送器注册表只在这里定义：目前只有飞书真发。
 * 其他通道由 createChannelSender 降级到飞书并带来源前缀，不静默丢消息。
 */
/** 带卡片按 interactive 发；不带卡片照旧发文本。 */
async function sendFeishuMessage(chatId: string, text: string, opts?: OutboxSendOptions): Promise<void> {
  if (opts?.card !== undefined) await sendCard(chatId, opts.card);
  else await sendText(chatId, text, opts);
}

const HOST_SENDERS: Partial<Record<OutboxChannel, OutboxSendFn>> = {
  feishu: async (chatId, text, opts) => {
    if (chatId.trim() === "") {
      console.error("[outbox] 没发：没有会话 id（defaultChatId 未配置，事件也没带 chatId）");
      return;
    }
    try {
      await sendFeishuMessage(chatId, text, opts);
    } catch (err) {
      console.error(`[outbox] 飞书发送失败：${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  },
};

// 进程内唯一发送器：构造一次，stateOf 与 configureOutboxHost 共用。
const HOST_SENDER = createChannelSender(HOST_SENDERS);

function readSwitch(config: unknown, key: keyof OutboxConfig): boolean {
  if (config === null || typeof config !== "object") return DEFAULT_OUTBOX_CONFIG[key];
  const outbox = (config as Record<string, unknown>).outbox;
  if (outbox === null || typeof outbox !== "object") return DEFAULT_OUTBOX_CONFIG[key];
  const value = (outbox as Record<string, unknown>)[key];
  return typeof value === "boolean" ? value : DEFAULT_OUTBOX_CONFIG[key];
}

function readConfig(config: unknown): OutboxConfig {
  return {
    merge: readSwitch(config, "merge"),
    dedupe: readSwitch(config, "dedupe"),
    approvalFold: readSwitch(config, "approvalFold"),
  };
}

interface HostState {
  outbox: OutboxHandle;
  inflight: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  defaultChatId: string;
}

const HOST_KEY = Symbol.for("dot-core.outbox.host");

function stateOf(): HostState {
  const holder = globalThis as unknown as Record<symbol, HostState | undefined>;
  const existing = holder[HOST_KEY];
  if (existing !== undefined) return existing;

  const state: HostState = {
    outbox: createOutbox({ sender: HOST_SENDER, config: DEFAULT_OUTBOX_CONFIG }),
    inflight: new Set<string>(),
    timer: null,
    defaultChatId: "",
  };
  holder[HOST_KEY] = state;
  return state;
}

function arm(state: HostState): void {
  if (state.timer !== null || state.inflight.size === 0) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    state.outbox.flush(Date.now());
    arm(state);
  }, PUMP_MS);
  // 网关进程里别因为一个定时器阻止退出
  if (typeof (state.timer as { unref?: () => void }).unref === "function") (state.timer as { unref: () => void }).unref();
}

/** 插件初始化时调用一次：把开关与默认会话接上。重复调用以最后一次为准。 */
export function configureOutboxHost(options: OutboxHostOptions = {}): void {
  const state = stateOf();
  state.defaultChatId = options.defaultChatId ?? state.defaultChatId;
  state.outbox.dispose();
  state.outbox = createOutbox({
    sender: options.sender ?? HOST_SENDER,
    config: readConfig(options.config),
    seenPath: options.seenPath,
  });
}

/** 提交一条事件给出口；progress 开始算任务在跑，result 结束。 */
export function submitToOutbox(event: OutboxEvent): void {
  const state = stateOf();
  const chatId = event.chatId !== "" ? event.chatId : state.defaultChatId;
  const normalized: OutboxEvent = { ...event, chatId };
  state.outbox.submit(normalized);
  if (event.taskId !== undefined) {
    if (event.kind === "result") state.inflight.delete(event.taskId);
    else if (event.kind === "progress") state.inflight.add(event.taskId);
  }
  arm(state);
}

/** 取进程内唯一出口（测试或桥 v2 端点直接提交事件时用）。 */
export function getOutbox(): OutboxHandle {
  return stateOf().outbox;
}

/** 测试用：清空出口与在跑任务，释放定时器。 */
export function disposeOutboxHost(): void {
  const state = stateOf();
  if (state.timer !== null) clearTimeout(state.timer);
  state.timer = null;
  state.inflight.clear();
  state.outbox.dispose();
  delete (globalThis as unknown as Record<symbol, HostState | undefined>)[HOST_KEY];
}
