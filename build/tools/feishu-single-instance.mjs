// 单实例保护：dot 目录下放一个小锁文件，防止手工起第二个 feishu-ws 重复答同一条消息。
// 已有实例活着（心跳新鲜且 pid 仍在）→ 记日志后拒绝启动；进程死了或心跳过期 → 接管。
// 正常退出会删锁；崩溃留下旧锁由心跳过期兜底。
//
// 测试用假 pidAlive / now / 临时路径，绝不碰真实进程或 ~/.allbot。

import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { writeJsonAtomic } from "./feishu-atomic-write.mjs";
import { resolveDedupeFilePath } from "./feishu-dedupe.mjs";

export const LOCK_STALE_MS = 5 * 60 * 1000;
const HEARTBEAT_MS = 60_000;

export function resolveLockFilePath(env = process.env, dedupeFilePath = null) {
  const override = typeof env.DOT_FEISHU_WS_LOCK === "string" ? env.DOT_FEISHU_WS_LOCK.trim() : "";
  if (override !== "") return override;
  return join(dirname(dedupeFilePath || resolveDedupeFilePath(env)), "feishu-ws.lock");
}

function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLock(filePath, log) {
  try {
    const value = JSON.parse(readFileSync(filePath, "utf8"));
    if (value && Number.isInteger(value.pid) && value.pid > 0) return value;
  } catch (err) {
    if (err?.code !== "ENOENT") log?.(`飞书单实例：读锁失败，当没有（${String(err).slice(0, 120)}）`);
  }
  return null;
}

/** 返回 { ok, reason, heartbeat }。ok=false 时调用方应记日志并退出，不挂长连接。 */
export function acquireInstanceLock({
  filePath,
  pid = process.pid,
  now = Date.now,
  pidAlive = defaultPidAlive,
  staleMs = LOCK_STALE_MS,
  log = () => {},
} = {}) {
  const current = readLock(filePath, log);
  const at = typeof now === "function" ? now() : now;
  if (current && current.pid !== pid) {
    const fresh = Number.isFinite(current.heartbeatAt) && at - current.heartbeatAt < staleMs;
    if (fresh && pidAlive(current.pid)) return { ok: false, reason: `已有实例 pid=${current.pid}` };
    log("飞书单实例：旧锁失效，接管", `pid=${current.pid}`);
  }
  const data = { pid, startedAt: current?.pid === pid && Number.isFinite(current.startedAt) ? current.startedAt : at, heartbeatAt: at };
  writeJsonAtomic(filePath, data, log);
  const after = readLock(filePath, log);
  if (!after || after.pid !== pid) {
    log("飞书单实例：锁文件写不进去，拒绝启动", filePath);
    return { ok: false, reason: "锁文件写失败" };
  }
  return {
    ok: true,
    heartbeat: () => {
      const cur = readLock(filePath, log);
      if (!cur || cur.pid !== pid) {
        log("飞书单实例：锁被别人接管，本实例停止心跳", `pid=${pid}`);
        return false;
      }
      writeJsonAtomic(filePath, { pid, startedAt: cur.startedAt, heartbeatAt: typeof now === "function" ? now() : now }, log);
      return true;
    },
  };
}

export function releaseInstanceLock(filePath, pid = process.pid, log = () => {}) {
  try {
    const cur = readLock(filePath, log);
    if (cur && cur.pid === pid) rmSync(filePath, { force: true });
  } catch (err) {
    log?.(`飞书单实例：删锁失败（${String(err).slice(0, 120)}）`);
  }
}
