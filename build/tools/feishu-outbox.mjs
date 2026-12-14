// 发件箱：直答/状态秒回的回复三次发送失败后的兜底。补发成功才让去重账记 done。
//
// 注意：回复正文会落盘在 ~/.allbot/dot/feishu-outbox.json（与去重账同目录），
// 里面含 chat_id / message_id / 回复文本。该目录按原有权限使用，不要把文件外发。
// 超过 24 小时仍未发出去就放弃并记日志，避免永久堆积。
// 建任务的回执不进这里：任务已建成就只记错误日志后 done，不补发、不重跑。
//
// 双写顺序：补发成功先把去重账标记 done 并落盘，再删发件箱条目并落盘。
// 每一步之前都先查 done；两步之间挂掉，重启后靠「发之前先查 done」不会重发。
// 测试直接调 tick()，发送函数、写入函数、时钟全部注入，不真睡、不连飞书。

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { writeJsonAtomic } from "./feishu-atomic-write.mjs";
import { callSendWithTimeout, resolveDedupeFilePath } from "./feishu-dedupe.mjs";

export const OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;
/** 反复失败时补发间隔：1、2、4、8、15、30、60 分钟封顶。 */
export const BACKOFF_MS = [60_000, 120_000, 240_000, 480_000, 900_000, 1_800_000, 3_600_000];
const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_INTERVAL_MS = 60_000;

export function backoffMs(attempts) {
  const i = Math.max(0, Math.min(BACKOFF_MS.length - 1, Math.floor(attempts) - 1));
  return BACKOFF_MS[i];
}

export function resolveOutboxFilePath(env = process.env, dedupeFilePath = null) {
  const override = typeof env.DOT_FEISHU_OUTBOX_FILE === "string" ? env.DOT_FEISHU_OUTBOX_FILE.trim() : "";
  if (override !== "") return override;
  return join(dirname(dedupeFilePath || resolveDedupeFilePath(env)), "feishu-outbox.json");
}

function readEntries(filePath, log) {
  try {
    const raw = readFileSync(filePath, "utf8");
    const value = JSON.parse(raw);
    if (!value || !Array.isArray(value.entries)) return [];
    return value.entries
      .filter((e) => e && typeof e.messageId === "string" && typeof e.chatId === "string" &&
        typeof e.text === "string" && Number.isFinite(e.createdAt))
      .map((e) => ({
        id: typeof e.id === "string" ? e.id : `${e.messageId}:${e.createdAt}`,
        messageId: e.messageId,
        chatId: e.chatId,
        text: e.text,
        createdAt: e.createdAt,
        attempts: Number.isFinite(e.attempts) ? e.attempts : 0,
        nextAttemptAt: Number.isFinite(e.nextAttemptAt) ? e.nextAttemptAt : null,
        sent: e.sent === true,
        lastAttemptAt: Number.isFinite(e.lastAttemptAt) ? e.lastAttemptAt : null,
      }));
  } catch (err) {
    if (err?.code !== "ENOENT") log?.(`飞书发件箱：读文件失败，当空的用（${String(err).slice(0, 120)}）`);
    return [];
  }
}

export class FeishuOutbox {
  constructor(options = {}) {
    this.filePath = options.filePath || resolveOutboxFilePath(options.env, options.dedupeFilePath);
    this.log = typeof options.log === "function" ? options.log : null;
    this.now = typeof options.now === "function" ? options.now : Date.now;
    this.ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : OUTBOX_TTL_MS;
    this.maxEntries = Number.isFinite(options.maxEntries) && options.maxEntries > 0
      ? Math.floor(options.maxEntries) : DEFAULT_MAX_ENTRIES;
    this.intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0
      ? Math.floor(options.intervalMs) : DEFAULT_INTERVAL_MS;
    this.write = typeof options.write === "function" ? options.write : writeJsonAtomic;
    this.entries = readEntries(this.filePath, this.log);
    // 加载时先裁剪：过期的丢掉，超过条数上限的留最新。
    const now = this.now();
    const fresh = this.entries.filter((e) => now - e.createdAt < this.ttlMs);
    let changed = fresh.length !== this.entries.length;
    this.entries = fresh;
    if (this.entries.length > this.maxEntries) {
      this.entries.sort((a, b) => a.createdAt - b.createdAt);
      this.entries = this.entries.slice(this.entries.length - this.maxEntries);
      changed = true;
    }
    if (changed) this.persist();
    this.ticking = false;
    this.timer = null;
  }

  persist() {
    return this.write(this.filePath, { version: 1, entries: this.entries }, this.log) !== false;
  }

  /** 返回是否真的落盘；写不进去时调用方（runner）要释放占位，不假装入箱。 */
  enqueue({ messageId, chatId, text, createdAt = this.now() }) {
    if (!messageId || !chatId || typeof text !== "string" || text === "") return false;
    const item = {
      id: `${messageId}:${createdAt}:${Math.random().toString(36).slice(2)}`,
      messageId,
      chatId,
      text,
      createdAt,
      attempts: 0,
      nextAttemptAt: createdAt + backoffMs(0), // 第一次补发间隔 1 分钟
      sent: false,
      lastAttemptAt: null,
    };
    this.entries.push(item);
    if (this.entries.length > this.maxEntries) {
      this.entries.sort((a, b) => a.createdAt - b.createdAt);
      const dropped = this.entries.splice(0, this.entries.length - this.maxEntries);
      for (const e of dropped) this.log?.("飞书发件箱：超条数上限丢弃", `id=${e.messageId}`);
    }
    return this.persist();
  }

  messageIds() {
    return [...new Set(this.entries.map((e) => e.messageId))];
  }

  has(messageId) {
    return this.entries.some((e) => e.messageId === messageId);
  }

  drop(id, persist = true) {
    const i = this.entries.findIndex((e) => e.id === id);
    if (i < 0) return false;
    this.entries.splice(i, 1);
    return persist ? this.persist() : true;
  }

  /** 一轮补发。发之前先查 done；成功后先写 done、再删条目，两次落盘分开做。 */
  async tick({ sendOnce, dedupe, sendTimeoutMs }) {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const item of [...this.entries]) {
        const now = this.now();
        if (now - item.createdAt >= this.ttlMs) {
          this.drop(item.id, false);
          this.log?.("飞书发件箱：超过 24 小时仍没发出去，放弃", `id=${item.messageId}`);
          if (!this.has(item.messageId)) dedupe?.markDone?.(item.messageId, now);
          this.persist();
          continue;
        }
        const due = Number.isFinite(item.nextAttemptAt) ? item.nextAttemptAt : item.createdAt + backoffMs(item.attempts);
        if (due > now) continue;

        // 已经 done 的条目直接删，绝不再发一次。
        if (dedupe?.statusOf?.(item.messageId) === "done") {
          this.drop(item.id, false);
          this.log?.("飞书发件箱：去重账已 done，删条目不重发", `id=${item.messageId}`);
          this.persist();
          continue;
        }

        // 上轮已发出去、只是 dedupe done 没写进去：只重试写 done，不重发正文。
        if (item.sent === true) {
          const marked = dedupe ? dedupe.markDone(item.messageId, now) !== false : true;
          if (marked) {
            this.drop(item.id, false);
            this.persist();
          } else {
            this.log?.("飞书发件箱：补发成功但去重账写入失败，只重试写 done", `id=${item.messageId}`);
          }
          continue;
        }

        let ok = false;
        try {
          ok = await callSendWithTimeout(
            sendOnce,
            { chat_id: item.chatId, message_id: item.messageId },
            item.text,
            sendTimeoutMs,
          );
        } catch (err) {
          this.log?.("飞书发件箱：发送异常", String(err).slice(0, 200));
        }
        if (ok) {
          const marked = dedupe ? dedupe.markDone(item.messageId, now) !== false : true;
          if (!marked) {
            // 正文已经发出去了，绝不再发第二遍：留在箱里标 sent，下一轮只补写 done。
            item.sent = true;
            item.lastAttemptAt = now;
            this.log?.("飞书发件箱：补发成功但去重账写入失败，保留 sent 标记", `id=${item.messageId}`);
            this.persist();
            continue;
          }
          // 顺序：done 已落盘，才删发件箱条目并落盘。
          this.drop(item.id, false);
          this.log?.("飞书发件箱：补发成功", `id=${item.messageId}`);
          this.persist();
        } else {
          item.attempts += 1;
          item.lastAttemptAt = now;
          item.nextAttemptAt = now + backoffMs(item.attempts);
          this.persist();
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  /** 生产用；测试直接 tick。定时器不阻止进程退出（长连接自己保活）。 */
  start({ sendOnce, dedupe, log = this.log }) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick({ sendOnce, dedupe }).catch((err) => log?.("飞书发件箱：轮询异常", String(err).slice(0, 300)));
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
