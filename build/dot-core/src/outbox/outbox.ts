/**
 * src/outbox/outbox.ts —— 进程内出口深模块。
 *
 * 职责：把五种事件按开关合并/去重/折叠，决定「发不发、什么时候发、发几条」，
 * 通过注入的 sender 发出。没有 setInterval、没有网络、没有堆；只维护少量 Map
 * 和「下次到期时间」，由调用方驱动 flush(now)。
 *
 * 单例挂在 globalThis 的 Symbol.for("dot-core.outbox") 上：同进程两份 jiti
 * 副本拿到同一个出口（与 dispatch/scheduler.ts、zcode-worker.ts 同款）。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import {
  DEFAULT_OUTBOX_CHANNEL,
  OUTBOX_CHANNELS,
  normalizeOutboxChannel,
  type OutboxChannel,
  type OutboxConfig,
  type OutboxEvent,
  type OutboxHandle,
  type OutboxOptions,
  type OutboxSendFn,
  type OutboxSendOptions,
  type OutboxSender,
  type OutboxStore,
} from "./types.ts";
import type { FeishuCard } from "../bridge/feishu-card.ts";

/** 固定 20 秒节流窗口，锚在任务首条进度上，不因窗口内新进度重置。 */
const PROGRESS_WINDOW_MS = 20_000;
/** 任务在跑且超过 30 秒没有任何事件时发「还在办」。 */
const SILENT_AFTER_MS = 30_000;
/** notice 去重窗口 15 分钟。 */
const DEDUPE_WINDOW_MS = 15 * 60_000;
/** 正文超 8000 字按 8000 切；飞书单条文本能吃更长，切太碎反而难读。同事件分段共用一个 batchId。 */
const SEGMENT_SIZE = 8000;

const OUTBOX_KEY = Symbol.for("dot-core.outbox");

/** 默认开关，避免每次 createOutbox 都重新构造对象。 */
const DEFAULT_CFG: OutboxConfig = { merge: true, dedupe: true, approvalFold: true };

/** 降级通道只带批次号，卡片不传给收件通道（回落正文）。 */
function textOnlyOptions(opts?: OutboxSendOptions): { batchId?: string } | undefined {
  return opts?.batchId === undefined ? undefined : { batchId: opts.batchId };
}

/** 分段正文的第二段起带「（续 i/n）」，同事件共用一个 batchId。 */
function labeledChunk(chunk: string, batchId: string | undefined, segment: number, count: number): string {
  return batchId !== undefined && segment > 1 ? `（续 ${segment}/${count}）${chunk}` : chunk;
}

/**
 * 把「通道 → 发送函数」的注册表收进一个浅发送器：事件只带 channel，出口/调用方都不查表。
 * 没注册发送器的通道不丢消息，降级到飞书并在正文前加该通道的来源前缀。
 */
export function createChannelSender(senders: Partial<Record<OutboxChannel, OutboxSendFn>>): OutboxSender {
  return {
    send(channel, chatId, text, opts) {
      const channelFn = senders[channel];
      if (channelFn !== undefined) return channelFn(chatId, text, opts);
      const fallback = senders[DEFAULT_OUTBOX_CHANNEL];
      if (fallback === undefined) return Promise.resolve();
      const prefix = OUTBOX_CHANNELS[channel]?.prefix ?? "";
      return fallback(chatId, `${prefix}${text}`, textOnlyOptions(opts));
    },
  };
}

interface OutboxSlot {
  instance: OutboxHandle | null;
}

function outboxSlot(): OutboxSlot {
  const slot = globalThis as unknown as Record<symbol, OutboxSlot | undefined>;
  const existing = slot[OUTBOX_KEY];
  if (existing !== undefined) return existing;
  const created: OutboxSlot = { instance: null };
  slot[OUTBOX_KEY] = created;
  return created;
}

// —— 与 reply/todo-source.ts 的 normalizeCore 同口径（不 import，避免动那个文件）——
const QUOTE_PREFIX_RE = /^[“"「『][^：:\n]{1,12}[：:]\s*/;
const MENTION_RE = /@[^\s@]{1,20}/g;

function normalizeCore(text: string): string {
  return text
    .replace(QUOTE_PREFIX_RE, "")
    .replace(MENTION_RE, "")
    .replace(/[\s\p{P}\p{S}]/gu, "")
    .toLowerCase()
    .slice(0, 80);
}

function dedupeHash(text: string): string {
  return createHash("sha256").update(normalizeCore(text), "utf8").digest("hex").slice(0, 32);
}

/** 默认 seen 端口：JSON 数组落盘，读写失败静默吞掉（记不下最多重推一次）。 */
class JsonFileStore implements OutboxStore {
  private readonly seen: Set<string>;
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
    this.seen = new Set<string>(readKeys(path));
  }

  has(key: string): boolean {
    return this.seen.has(key);
  }

  add(key: string): void {
    if (this.seen.has(key)) return;
    this.seen.add(key);
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(this.path, JSON.stringify([...this.seen]), "utf8");
    } catch {
      /* 落盘失败不影响本次进程内的去重 */
    }
  }

  keys(): string[] {
    return [...this.seen];
  }
}

function readKeys(path: string): string[] {
  try {
    if (!existsSync(path)) return [];
    const raw = readFileSync(path, "utf8").trim();
    if (raw === "") return [];
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((k): k is string => typeof k === "string" && k !== "");
    // 兼容 push.ts 的 JSONL {key, at} 口径
    return raw
      .split(/\r?\n/)
      .map((line) => {
        try {
          const row = JSON.parse(line) as { key?: unknown };
          return typeof row.key === "string" ? row.key : "";
        } catch {
          return "";
        }
      })
      .filter((k) => k !== "");
  } catch {
    return [];
  }
}

/** 任务的进度窗口：firstAt 是锚，idx 是已结算到的窗口序号。 */
interface ProgressWindow {
  chatId: string;
  channel: OutboxChannel;
  firstAt: number;
  idx: number;
  text: string;
  hasText: boolean;
}

/** 待折叠的失效审批卡：同 key 一组，flush 到点合成一条。 */
interface CleanupGroup {
  chatId: string;
  channel: OutboxChannel;
  firstText: string;
  count: number;
  dueAt: number;
}

function buildOutbox(opts: OutboxOptions): OutboxHandle {
  const sender = opts.sender;
  const config: OutboxConfig = { ...DEFAULT_CFG, ...opts.config };
  const clock = opts.clock ?? (() => Date.now());
  const store = opts.store ?? new JsonFileStore(opts.seenPath ?? join(homedir(), ".allbot", "dot", "outbox", "seen.json"));

  const progress = new Map<string, ProgressWindow>();
  const running = new Set<string>();
  const cleanups = new Map<string, CleanupGroup>();
  const noticeSeen = new Map<string, number>();

  let latestProgressText = "";
  let latestProgressChatId = "";
  let latestProgressChannel: OutboxChannel = DEFAULT_OUTBOX_CHANNEL;
  let lastActivityAt = clock();
  let batchCounter = 0;
  let disposed = false;

  /**
   * 同步发出一条消息。sendText 是 Promise，但这里不 await：调用必须在 submit/flush
   * 的同步栈里发生，测试才能立刻断言；拒绝交给 catch 吞掉，不让出口挂掉。
   * 带卡片时不拆段：卡片 JSON 由生产者侧构造好，出口只透传；text 一起给端口，
   * 不认卡片的通道（webhook/微信/未注册通道）回落它。
   */
  function send(chatId: string, text: string, channel: OutboxChannel = DEFAULT_OUTBOX_CHANNEL, card?: FeishuCard): void {
    if (card !== undefined) {
      const p = sender.send(channel, chatId, text, { card });
      void Promise.resolve(p).catch(() => {
        /* 发送失败由 sender 自己记死信，出口不重试 */
      });
      return;
    }
    const chars = Array.from(text);
    const count = Math.ceil(chars.length / SEGMENT_SIZE);
    const batchId = count > 1 ? `outbox-${++batchCounter}` : undefined;
    let segment = 0;
    for (let i = 0; i < chars.length; i += SEGMENT_SIZE) {
      segment += 1;
      const chunk = chars.slice(i, i + SEGMENT_SIZE).join("");
      const body = labeledChunk(chunk, batchId, segment, count);
      const p = batchId ? sender.send(channel, chatId, body, { batchId }) : sender.send(channel, chatId, body);
      void Promise.resolve(p).catch(() => {
        /* 发送失败由 sender 自己记死信，出口不重试 */
      });
    }
  }

  /** 结算一个任务的当前窗口：有正文才发，空窗口直接跳过（不重复念旧内容）。 */
  function settleWindow(w: ProgressWindow, at: number): void {
    if (!w.hasText) return;
    w.hasText = false;
    send(w.chatId, w.text, w.channel);
    lastActivityAt = at;
  }

  /** 把窗口推进到 now 所在序号，途中每个有正文的窗口各发一条。 */
  function advanceWindow(w: ProgressWindow, now: number): void {
    if (now < w.firstAt) return;
    const target = Math.floor((now - w.firstAt) / PROGRESS_WINDOW_MS);
    while (w.idx < target) {
      settleWindow(w, now);
      w.idx += 1;
    }
  }

  /** notice 15 分钟正文去重：被去重返回 true，否则登记并返回 false。 */
  function noticeSuppressed(event: OutboxEvent, at: number): boolean {
    if (!config.dedupe) return false;
    const h = dedupeHash(event.text);
    const prev = noticeSeen.get(h);
    if (prev !== undefined && at - prev < DEDUPE_WINDOW_MS) return true;
    noticeSeen.set(h, at);
    return false;
  }

  /** approval / pending cleanup / paused 共用：同 key 只发一次，已发标记落 store。 */
  function sendApproval(e: OutboxEvent, at: number): void {
    if (e.key) {
      if (store.has(e.key)) return;
      store.add(e.key);
    }
    send(e.chatId, e.text, normalizeOutboxChannel(e.channel), e.card);
    lastActivityAt = at;
  }

  function submit(event: OutboxEvent): void {
    if (disposed) return;
    const at = clock();
    const channel = normalizeOutboxChannel(event.channel);
    lastActivityAt = at;

    switch (event.kind) {
      case "progress": {
        if (event.taskId) {
          running.add(event.taskId);
          latestProgressText = event.text;
          latestProgressChatId = event.chatId;
          latestProgressChannel = channel;
        }
        if (!config.merge || !event.taskId) {
          send(event.chatId, event.text, channel);
          break;
        }
        const w = progress.get(event.taskId);
        if (!w) {
          progress.set(event.taskId, {
            chatId: event.chatId,
            channel,
            firstAt: at,
            idx: 0,
            text: event.text,
            hasText: true,
          });
          break;
        }
        const idx = at >= w.firstAt ? Math.floor((at - w.firstAt) / PROGRESS_WINDOW_MS) : 0;
        if (idx > w.idx) {
          // 边界到了但没人 flush：先补结算旧窗口，再开新窗口。
          while (w.idx < idx) {
            settleWindow(w, at);
            w.idx += 1;
          }
        }
        w.text = event.text;
        w.channel = channel;
        w.hasText = true;
        break;
      }

      case "result": {
        if (event.taskId) {
          running.delete(event.taskId);
          progress.delete(event.taskId);
        }
        const body = event.userQuote ? `${event.userQuote}\n${event.text}` : event.text;
        send(event.chatId, body, channel);
        break;
      }

      case "approval":
      // paused 按 key（含暂停时刻更新戳）去重直发，不进 notice 的正文哈希去重，
      // 否则不同时刻的同文案暂停会被 15 分钟窗口吞掉。
      case "paused": {
        sendApproval(event, at);
        break;
      }

      case "approval_cleanup": {
        if (!config.approvalFold) {
          send(event.chatId, event.text, channel);
          break;
        }
        // 待决策卡永不折叠：走 approval 的单卡通知路径。
        if (event.pending === true) {
          sendApproval(event, at);
          break;
        }
        const key = event.key ?? "";
        const group = cleanups.get(key);
        if (group) {
          group.count += 1;
          group.channel = channel;
        } else {
          cleanups.set(key, { chatId: event.chatId, channel, firstText: event.text, count: 1, dueAt: at });
        }
        break;
      }

      case "notice": {
        if (noticeSuppressed(event, at)) break;
        send(event.chatId, event.text, channel);
        break;
      }
    }
  }

  function flush(now: number): void {
    if (disposed) return;

    // 到期项一：进度窗口（固定 20 秒，锚在首条进度）。
    for (const w of progress.values()) advanceWindow(w, now);

    // 到期项二：失效审批卡摘要（同 key 合成一条）。
    for (const [key, group] of cleanups) {
      if (now < group.dueAt) continue;
      cleanups.delete(key);
      const tail = group.count > 1 ? `\n另有 ${group.count - 1} 张已失效` : "";
      send(group.chatId, group.firstText + tail, group.channel);
      lastActivityAt = now;
    }

    // 到期项三：静默兜底。主 agent 已出 result 的任务不在 running 里，自然不重复。
    if (config.merge && running.size > 0 && now - lastActivityAt >= SILENT_AFTER_MS) {
      const line = latestProgressText.split(/\r?\n/, 1)[0] ?? "";
      send(latestProgressChatId, `还在办：${line}`, latestProgressChannel);
      lastActivityAt = now;
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    progress.clear();
    running.clear();
    cleanups.clear();
    noticeSeen.clear();
    const slot = outboxSlot();
    if (slot.instance === handle) slot.instance = null;
  }

  const handle: OutboxHandle = { submit, flush, dispose };
  return handle;
}

/** 进程内单例：重复创建返回同一个；dispose() 后下一次才新建。 */
export function createOutbox(opts: OutboxOptions): OutboxHandle {
  const slot = outboxSlot();
  if (slot.instance !== null) return slot.instance;
  const instance = buildOutbox(opts);
  slot.instance = instance;
  return instance;
}

/** 默认 seen 路径，给调用方/测试参考。 */
export function defaultOutboxSeenPath(): string {
  return join(homedir(), ".allbot", "dot", "outbox", "seen.json");
}
