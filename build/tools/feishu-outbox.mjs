// 发件箱：回复三次发送失败后的兜底。每分钟重试，成功才让去重账记 done。
//
// 注意：回复正文会落盘在 ~/.allbot/dot/feishu-outbox.json（与去重账同目录），
// 里面含 chat_id / message_id / 回复文本。该目录按原有权限使用，不要把文件外发。
// 超过 24 小时仍未发出去就放弃并记日志，避免永久堆积。
//
// 轮询只做一次尝试；进发件箱前的「立即、3 秒、10 秒」三次在 runner 里做。
// 测试直接调 tick()，发送函数全部注入，不真睡、不连飞书。

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { writeJsonAtomic } from "./feishu-atomic-write.mjs";
import { resolveDedupeFilePath } from "./feishu-dedupe.mjs";

export const OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_INTERVAL_MS = 60_000;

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
    this.ticking = false;
    this.timer = null;
  }

  persist() {
    this.write(this.filePath, { version: 1, entries: this.entries }, this.log);
  }

  /** 返回新条目 id；正文会落盘，见文件头注释。 */
  enqueue({ messageId, chatId, text, createdAt = this.now() }) {
    if (!messageId || !chatId || typeof text !== "string" || text === "") return null;
    const item = {
      id: `${messageId}:${createdAt}:${Math.random().toString(36).slice(2)}`,
      messageId,
      chatId,
      text,
      createdAt,
      attempts: 0,
      lastAttemptAt: null,
    };
    this.entries.push(item);
    if (this.entries.length > this.maxEntries) {
      this.entries.sort((a, b) => a.createdAt - b.createdAt);
      const dropped = this.entries.splice(0, this.entries.length - this.maxEntries);
      for (const e of dropped) this.log?.("飞书发件箱：超条数上限丢弃", `id=${e.messageId}`);
    }
    this.persist();
    return item.id;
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
    if (persist) this.persist();
    return true;
  }

  /** 一轮补发：成功 / 超时放弃时删条目；同 message_id 的条目全清了才让去重账记 done。 */
  async tick({ sendOnce, dedupe }) {
    if (this.ticking) return;
    this.ticking = true;
    try {
      let changed = false;
      for (const item of [...this.entries]) {
        const now = this.now();
        if (now - item.createdAt >= this.ttlMs) {
          this.drop(item.id, false);
          this.log?.("飞书发件箱：超过 24 小时仍没发出去，放弃", `id=${item.messageId}`);
          if (!this.has(item.messageId)) dedupe?.markDone(item.messageId, now);
          changed = true;
          continue;
        }
        let ok = false;
        try {
          ok = await sendOnce({ chat_id: item.chatId, message_id: item.messageId }, item.text);
        } catch (err) {
          this.log?.("飞书发件箱：发送异常", String(err).slice(0, 200));
        }
        if (ok) {
          this.drop(item.id, false);
          if (!this.has(item.messageId)) dedupe?.markDone(item.messageId, now);
          changed = true;
          this.log?.("飞书发件箱：补发成功", `id=${item.messageId}`);
        } else {
          item.attempts += 1;
          item.lastAttemptAt = now;
          changed = true;
        }
      }
      if (changed) this.persist();
    } finally {
      this.ticking = false;
    }
  }

  /** 生产用；测试直接 tick。 */
  start({ sendOnce, dedupe, log = this.log }) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick({ sendOnce, dedupe }).catch((err) => log?.("飞书发件箱：轮询异常", String(err).slice(0, 300)));
    }, this.intervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
