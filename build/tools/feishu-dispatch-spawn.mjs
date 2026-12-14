// 建任务的异步 spawn 封装：UTF-8 完整解码、输出上限、超时兜底。
// 从 feishu-ws.mjs 抽出来，测试用假 spawn 钉住上限/超时，不起真实子进程、不碰账本。

import { EventEmitter } from "node:events";

export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_KILL_FALLBACK_MS = 2_000;

export function runDispatch({
  execPath = process.execPath,
  args = [],
  cwd,
  spawn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fallbackMs = DEFAULT_KILL_FALLBACK_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
} = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let overflow = false;
    let settled = false;
    let timer = null;
    let fallbackTimer = null;
    let child = null;

    const scheduleFallback = () => {
      if (fallbackTimer) return;
      fallbackTimer = setTimeout(() => finish({ timedOut: true }), fallbackMs);
    };
    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      resolve({ stdout, stderr, overflow, ...extra });
    };
    const append = (which, chunk) => {
      const text = String(chunk);
      const used = Buffer.byteLength(stdout, "utf8") + Buffer.byteLength(stderr, "utf8");
      if (used + Buffer.byteLength(text, "utf8") > maxOutputBytes) {
        overflow = true;
        scheduleFallback(); // 先排兜底，再杀；杀完立刻 close 也不会漏清定时器
        try {
          child.kill();
        } catch { /* 杀不掉就等超时兜底 */ }
        return;
      }
      if (which === "out") stdout += text;
      else stderr += text;
    };

    try {
      child = spawn(execPath, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      finish({ spawnError: String(err) });
      return;
    }
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on?.("data", (d) => append("out", d));
    child.stderr?.on?.("data", (d) => append("err", d));
    child.on?.("error", (err) => finish({ spawnError: String(err) }));
    child.on?.("close", () => finish());

    timer = setTimeout(() => {
      scheduleFallback();
      try {
        child.kill();
      } catch { /* 杀不掉靠兜底 */ }
    }, timeoutMs);
  });
}

/** 测试用的假子进程：带 stdout/stderr 两个流，kill 可以自定义是否结束。 */
export function makeFakeChild({ kill = () => {} } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = (enc) => { child.stdout.encoding = enc; };
  child.stderr.setEncoding = (enc) => { child.stderr.encoding = enc; };
  child.kill = () => kill(child);
  return child;
}
