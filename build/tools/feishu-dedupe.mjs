// 飞书消息去重与后台执行（为 feishu-ws.mjs 的长连接入口服务）。
//
// 为什么要落盘：飞书在 SDK 回执超时后会重投同一条 im.message.receive_v1，
// 间隔 12 秒 / 5 分钟 / 1 小时 / 6 小时，进程重启也可能再收到。只在内存去重挡不住。
//
// 状态文件很小：{ version: 1, entries: { [message_id]: { status, at } } }。
// 位置跟脚本里其他 dot 路径一致（~/.allbot/dot 下），可用 DOT_FEISHU_DEDUPE_FILE 覆盖，
// 测试直接传 filePath 选项。写入一律「临时文件 + 改名」，读坏了当空的处理，不抛错。
//
// 「处理中」占位：收到消息先占位（claim），处理完改 done，发出回复前抛错则释放（release），
// 让重投能重试；进程启动时清掉所有 processing 条目（重启后不存在还在跑的处理）。

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** 已完成条目至少留 7 天（远超要求的 24 小时）。 */
export const DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 5000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_FILE_NAME = "feishu-dedupe.json";

/** 存储路径：跟脚本取 dot 路径的方式一致，并允许环境变量覆盖（方便测试）。 */
export function resolveDedupeFilePath(env = process.env, home = homedir()) {
  const override = typeof env.DOT_FEISHU_DEDUPE_FILE === "string" ? env.DOT_FEISHU_DEDUPE_FILE.trim() : "";
  if (override !== "") return override;
  return join(home, ".allbot", "dot", DEFAULT_FILE_NAME);
}

/** message_id 极长时收成哈希，避免状态文件被单条 key 撑爆。 */
function normalizeKey(messageId) {
  const id = typeof messageId === "string" ? messageId.trim() : "";
  if (id === "") return "";
  if (id.length <= 512) return id;
  return `sha256:${createHash("sha256").update(id).digest("hex")}`;
}

/** 读文件；不存在/损坏/形状不对都当空，不抛。兼容老形状 { id: timestamp }。 */
function readState(filePath, log) {
  try {
    const raw = readFileSync(filePath, "utf8");
    if (raw.trim() === "") return {};
    const value = JSON.parse(raw);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
    const source = value.entries && typeof value.entries === "object" && !Array.isArray(value.entries)
      ? value.entries
      : value;
    const out = {};
    for (const [key, val] of Object.entries(source)) {
      if (typeof val === "number" && Number.isFinite(val) && val > 0) {
        out[key] = { status: "done", at: val };
      } else if (
        val !== null && typeof val === "object" && typeof val.at === "number" &&
        Number.isFinite(val.at) && val.at > 0 && (val.status === "done" || val.status === "processing")
      ) {
        out[key] = { status: val.status, at: val.at };
      }
    }
    return out;
  } catch (err) {
    if (err?.code === "ENOENT") return {}; // 文件还没建过，正常
    log?.(`飞书去重：状态文件读不了，当空的用（${String(err).slice(0, 120)}）`);
    return {};
  }
}

export class FeishuDedupeStore {
  constructor(options = {}) {
    this.filePath = options.filePath || resolveDedupeFilePath(options.env, options.home);
    const ttl = Number(options.ttlMs);
    this.ttlMs = Number.isFinite(ttl) && ttl > 0 ? ttl : DEDUPE_TTL_MS;
    const maxEntries = Number(options.maxEntries);
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : DEFAULT_MAX_ENTRIES;
    const maxBytes = Number(options.maxBytes);
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_MAX_BYTES;
    this.log = typeof options.log === "function" ? options.log : null;
    this.entries = readState(this.filePath, this.log);
    // 重启后没有还在跑的处理：清掉 processing 占位，已完成的保留到 TTL 到期。
    let changed = false;
    for (const [key, entry] of Object.entries(this.entries)) {
      if (entry.status === "processing") {
        delete this.entries[key];
        changed = true;
      }
    }
    if (changed || this.prune()) this.write();
  }

  /** 清过期条目、超量条目，并保证序列化后不超过大小上限。返回是否改动。 */
  prune(now = Date.now()) {
    let changed = false;
    for (const [key, entry] of Object.entries(this.entries)) {
      if (!entry || !Number.isFinite(entry.at) || now - entry.at >= this.ttlMs) {
        delete this.entries[key];
        changed = true;
      }
    }
    let keys = Object.keys(this.entries).sort((a, b) => this.entries[a].at - this.entries[b].at);
    if (keys.length > this.maxEntries) {
      for (const key of keys.slice(0, keys.length - this.maxEntries)) {
        delete this.entries[key];
        changed = true;
      }
    }
    const tooBig = () => Buffer.byteLength(JSON.stringify({ version: 1, entries: this.entries }), "utf8") > this.maxBytes;
    keys = Object.keys(this.entries).sort((a, b) => this.entries[a].at - this.entries[b].at);
    while (keys.length > 0 && tooBig()) {
      delete this.entries[keys.shift()];
      changed = true;
    }
    return changed;
  }

  /** 临时文件 + 改名，保证原子；写失败只记日志，进程内仍按内存状态去重。 */
  write(now = Date.now()) {
    this.prune(now);
    const body = JSON.stringify({ version: 1, entries: this.entries });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeFileSync(tmp, body, "utf8");
      renameSync(tmp, this.filePath);
    } catch (err) {
      this.log?.(`飞书去重：写状态失败，本次进程内仍按内存去重（${String(err).slice(0, 120)}）`);
      try {
        rmSync(tmp, { force: true });
      } catch { /* 临时文件清不掉不影响 */ }
    }
  }

  /** 处理前占位。true=拿到，false=已完成或别处正在处理，调用方应跳过。 */
  claim(messageId, now = Date.now()) {
    const key = normalizeKey(messageId);
    if (key === "") return false;
    const existing = this.entries[key];
    if (existing && now - existing.at < this.ttlMs) return false;
    this.entries[key] = { status: "processing", at: now };
    this.write(now);
    return true;
  }

  /** 处理完成：无论成功失败，只要已经给过回复就改 done，别再让重投答第二遍。 */
  markDone(messageId, now = Date.now()) {
    const key = normalizeKey(messageId);
    if (key === "") return;
    if (!this.entries[key]) return;
    this.entries[key] = { status: "done", at: now };
    this.write(now);
  }

  /** 发出任何回复前就抛错：释放占位，让重投重试。 */
  release(messageId) {
    const key = normalizeKey(messageId);
    if (key === "" || !this.entries[key]) return;
    delete this.entries[key];
    this.write();
  }
}

/**
 * 事件入口的执行器：handler 同步返回，耗时处理丢到后台。
 * 后台异常一律接住并记日志；pending 期间的 ref'd 定时器保证进程不先退出。
 * replyState 是 WeakMap（key=message 对象）：replyText 成功时置 replied=true，
 * 执行器据此判断异常时该 release 还是 markDone。
 */
export function createFeishuMessageRunner({ dedupe, processMessage, log = () => {}, replyState = null, keepProcessAlive = true } = {}) {
  const pending = new Set();
  let keepAliveTimer = null;

  function pump() {
    if (pending.size === 0) {
      keepAliveTimer = null;
      return;
    }
    keepAliveTimer = setTimeout(pump, 1000);
  }

  function track(task) {
    pending.add(task);
    if (keepProcessAlive && keepAliveTimer === null) pump();
    const done = () => pending.delete(task);
    task.then(done, done);
  }

  function handle(data) {
    const msg = data?.message ?? {};
    const rawId = typeof msg.message_id === "string" ? msg.message_id.trim() : "";
    // 没有 message_id 就没法去重，照旧处理（不占位、不释放）。
    if (rawId !== "" && !dedupe.claim(rawId)) {
      log("重复消息跳过", `id=${rawId}`);
      return undefined;
    }
    const state = { replied: false };
    if (replyState && typeof replyState.set === "function") replyState.set(msg, state);
    let settle;
    const task = new Promise((resolve) => { settle = resolve; });
    track(task);
    // 下一个 macrotask 才真正开始处理：handler 先返回给 SDK 回执，连同步的耗时代码也不挡。
    const run = async () => {
      try {
        await processMessage(msg);
        if (rawId !== "") dedupe.markDone(rawId);
      } catch (err) {
        log("消息后台处理异常", String(err?.stack ?? err).slice(0, 500));
        if (rawId !== "") {
          if (state.replied) dedupe.markDone(rawId);
          else dedupe.release(rawId);
        }
      } finally {
        if (replyState && typeof replyState.delete === "function") replyState.delete(msg);
        settle();
      }
    };
    setImmediate(() => { run().catch((err) => log("消息后台调度异常", String(err).slice(0, 500))); });
    // 故意不返回 Promise：SDK 拿到同步返回就能立刻回执。
    return undefined;
  }

  return { handle, pending };
}
