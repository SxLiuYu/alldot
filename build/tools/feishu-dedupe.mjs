// 飞书消息去重与后台执行（为 feishu-ws.mjs 的长连接入口服务）。
//
// 为什么要落盘：飞书在 SDK 回执超时后会重投同一条 im.message.receive_v1，
// 间隔 12 秒 / 5 分钟 / 1 小时 / 6 小时，进程重启也可能再收到。只在内存去重挡不住。
//
// 状态文件很小：{ version: 1, entries: { [message_id]: { status, at } } }。
// 位置跟脚本里其他 dot 路径一致（~/.allbot/dot 下），可用 DOT_FEISHU_DEDUPE_FILE 覆盖，
// 测试直接传 filePath 选项。写入走共用的「临时文件 + 改名」，读坏了当空的处理，不抛错。
//
// 「处理中」占位：收到消息先占位（claim）。处理完只有「确实发出了回复」或「本来不需要回复」
// 才改 done；三次发送都失败就进发件箱、占位保持 processing，由发件箱补发成功后再 done；
// 回复前就抛错则 release 让重投能重试。进程启动时清掉 processing 占位，但发件箱里
// 还有待发回复的 message_id 不清（重启后靠发件箱补发，不重跑处理、不重复建任务）。

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { writeJsonAtomic } from "./feishu-atomic-write.mjs";

/** 已完成条目至少留 7 天（远超要求的 24 小时）。 */
export const DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 5000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_FILE_NAME = "feishu-dedupe.json";

/** 单次发送超时：SDK 的 HTTP 实例没有默认超时，请求挂住时按失败算，进重试或发件箱。 */
export const SEND_TIMEOUT_MS = 10_000;

export async function callSendWithTimeout(sendOnce, msg, text, timeoutMs = SEND_TIMEOUT_MS) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => sendOnce(msg, text)), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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
    this.writeAtomic = typeof options.writeAtomic === "function" ? options.writeAtomic : writeJsonAtomic;
    this.entries = readState(this.filePath, this.log);
    const preserve = options.preserveProcessing instanceof Set
      ? options.preserveProcessing
      : new Set(Array.isArray(options.preserveProcessing) ? options.preserveProcessing : []);
    // 重启后没有还在跑的处理：清掉 processing 占位，已完成的保留到 TTL 到期。
    // 例外：发件箱里还有这条的待发回复，留着占位，由发件箱补发后再 done。
    let changed = false;
    for (const [key, entry] of Object.entries(this.entries)) {
      if (entry.status === "processing" && !preserve.has(key)) {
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

  /** 临时文件 + 改名（Windows 被占用时重试，仍失败退回直接写）；写失败只记日志，进程内仍按内存去重。 */
  write(now = Date.now()) {
    this.prune(now);
    return this.writeAtomic(this.filePath, { version: 1, entries: this.entries }, this.log);
  }

  /** 发件箱补发前查状态：done 就直接删条目，别再发；null 表示没这条或已过期。 */
  statusOf(messageId, now = Date.now()) {
    const key = normalizeKey(messageId);
    const entry = key === "" ? null : this.entries[key];
    if (!entry || !Number.isFinite(entry.at) || now - entry.at >= this.ttlMs) return null;
    return entry.status;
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
    if (key === "") return false;
    // 条目被 prune 掉也要补一条 done，避免补发成功后重投还能再处理。
    this.entries[key] = { status: "done", at: now };
    return this.write(now);
  }

  /** 发出任何回复前就抛错：释放占位，让重投重试。 */
  release(messageId) {
    const key = normalizeKey(messageId);
    if (key === "" || !this.entries[key]) return false;
    delete this.entries[key];
    return this.write();
  }
}

/**
 * 事件入口的执行器：handler 同步返回，耗时处理丢到后台。
 *
 * 每条消息给处理函数一个 state.send（「立即、3 秒、10 秒」三次，单次 10 秒超时）：
 * - 发出去了 → state.replied=true → done；
 * - 三次全失败 → 直答/状态问答进发件箱、占位保持 processing，补发成功后再 done（不重跑）；
 *   建任务那条（state.noOutbox）只记错误日志后 done，不补发、不重跑；
 * - 处理抛错且一条回复都没发 → release；
 * - 正常处理完但根本不需要回复 → done。
 * 后台异常一律接住并记日志；pending 期间有定时器，但 unref 不阻止进程退出。
 */
export function createFeishuMessageRunner({
  dedupe,
  processMessage,
  log = () => {},
  sendOnce = async () => true,
  sendTimeoutMs = SEND_TIMEOUT_MS,
  retryDelays = [0, 3000, 10_000],
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  outbox = null,
  keepProcessAlive = true,
} = {}) {
  const pending = new Set();
  let keepAliveTimer = null;

  function pump() {
    if (pending.size === 0) {
      keepAliveTimer = null;
      return;
    }
    keepAliveTimer = setTimeout(pump, 1000);
    keepAliveTimer.unref?.(); // 长连接没建起来时别让定时器把进程吊成假活
  }

  function track(task) {
    pending.add(task);
    if (keepProcessAlive && keepAliveTimer === null) pump();
    const done = () => pending.delete(task);
    task.then(done, done);
  }

  function makeSender(msg, state) {
    state.send = async (text) => {
      const body = String(text ?? "");
      for (let i = 0; i < retryDelays.length; i += 1) {
        const delay = retryDelays[i];
        if (delay > 0) await sleep(delay);
        let ok = false;
        try {
          ok = await callSendWithTimeout(sendOnce, msg, body, sendTimeoutMs);
        } catch (err) {
          log("回复发送异常", `第 ${i + 1} 次：${String(err).slice(0, 200)}`);
        }
        if (ok) {
          state.replied = true;
          return true;
        }
      }
      state.failedTexts.push(body);
      return false;
    };
    return state.send;
  }

  /** 收尾时按发送结果决定占位去向；发件箱写不进去就 release，不假装已入箱。 */
  function finish(rawId, msg, state, threw) {
    if (rawId === "") return;
    if (state.failedTexts.length > 0) {
      if (state.noOutbox) {
        // 任务已经建成，答复是任务完成后的推送；丢回执不影响结果。
        log("建任务回执三次发送失败，记 done 不补发", `id=${rawId}`);
        dedupe.markDone(rawId);
        return;
      }
      if (!outbox) {
        log("回复三次发送失败且没有发件箱，释放占位", `id=${rawId}`);
        dedupe.release(rawId);
        return;
      }
      let queued = false;
      for (const text of state.failedTexts) {
        if (outbox.enqueue({ messageId: rawId, chatId: msg.chat_id, text })) queued = true;
      }
      if (queued) {
        log("回复三次发送失败，进发件箱待补发", `id=${rawId} 条数=${state.failedTexts.length}`);
      } else {
        log("发件箱写不进去，释放占位", `id=${rawId}`);
        dedupe.release(rawId);
      }
      // 占位保持 processing：不重跑处理，等发件箱补发成功再 done。
      return;
    }
    if (!threw || state.replied) {
      dedupe.markDone(rawId); // 发出过回复，或这条本来不需要回复
      return;
    }
    dedupe.release(rawId); // 一条都没发出就抛错，让重投重试
    log("处理抛错且没发过回复，释放占位", `id=${rawId}`);
  }

  function handle(data) {
    const msg = data?.message ?? {};
    const rawId = typeof msg.message_id === "string" ? msg.message_id.trim() : "";
    // 没有 message_id 就没法去重，照旧处理（不占位、不释放）。
    if (rawId !== "" && !dedupe.claim(rawId)) {
      log("重复消息跳过", `id=${rawId}`);
      return undefined;
    }
    const state = { replied: false, failedTexts: [], send: null, noOutbox: false };
    const send = makeSender(msg, state);
    let settle;
    const task = new Promise((resolve) => { settle = resolve; });
    track(task);
    // 下一个 macrotask 才真正开始处理：handler 先返回给 SDK 回执，连同步的耗时代码也不挡。
    const run = async () => {
      let threw = false;
      try {
        await processMessage(msg, send, state);
      } catch (err) {
        threw = true;
        log("消息后台处理异常", String(err?.stack ?? err).slice(0, 500));
      }
      try {
        finish(rawId, msg, state, threw);
      } catch (err) {
        log("消息状态收尾异常", String(err?.stack ?? err).slice(0, 500));
      } finally {
        settle();
      }
    };
    setImmediate(() => { run().catch((err) => log("消息后台调度异常", String(err).slice(0, 500))); });
    // 故意不返回 Promise：SDK 拿到同步返回就能立刻回执。
    return undefined;
  }

  return { handle, pending };
}
