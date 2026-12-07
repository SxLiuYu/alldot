/**
 * dispatcher.lock 的唯一口径（2026-12-08 第 3 轮复核 B4/B3）。
 *
 * 以前网关（index.ts）、独立派发器（run-dispatcher.mjs 的 serve()）、CLI 判活
 * （residentDispatcherOf）各写各的：网关遇到不同 pid 的锁直接 return、不判活；
 * serve() 无条件覆盖、退出时无条件删。结果残留死锁或 serve 退出后，活着的网关
 * 在磁盘上没有锁，CLI 一律误报「没有常驻派发器」。
 *
 * 这里把「谁有权写、谁有权删、什么算活着」收成一份，三处共用：
 * - 死锁（pid 已不存在）和无锁都允许覆盖；
 * - 别的活派发器的锁不许覆盖；
 * - 删除只认 owner + pid，绝不误删别人的锁。
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

export interface DispatcherLock {
  pid?: number;
  startedAt?: string;
  ledgerPath?: string;
  owner?: string;
}

export type IsAlive = (pid: number) => boolean;

/** 默认判活：与 CLI 既有口径一致。坏 pid / 死进程都算不活。 */
export const defaultIsAlive: IsAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** 锁里记的是不是活进程。 */
export function lockIsAlive(lock: DispatcherLock | null, isAlive: IsAlive = defaultIsAlive): boolean {
  if (lock === null) return false;
  const pid = Number(lock.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return isAlive(pid);
}

/**
 * 写锁前判活：无锁、形状坏、死锁、自己的锁都可写；别的活派发器不覆盖。
 * 死锁留着不覆盖会把「网关活着但 CLI 认不出」的 bug 带回来，这是第 3 轮 B4 的根因。
 */
export function mayWriteLock(
  existing: DispatcherLock | null,
  selfPid: number,
  isAlive: IsAlive = defaultIsAlive,
): boolean {
  if (existing === null) return true;
  const pid = Number(existing.pid);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (pid === selfPid) return true;
  return !isAlive(pid);
}

/** 读锁；不存在或坏 JSON 都当成没有锁。 */
export function readDispatcherLock(lockPath: string): DispatcherLock | null {
  if (!existsSync(lockPath)) return null;
  try {
    const value = JSON.parse(readFileSync(lockPath, "utf8")) as DispatcherLock | null;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** 写锁；调用方先用 mayWriteLock 判过。 */
export function writeDispatcherLock(lockPath: string, lock: DispatcherLock): void {
  writeFileSync(lockPath, JSON.stringify({
    ...lock,
    startedAt: new Date().toISOString(),
  }));
}

/**
 * 认领：读锁 → 判活 → 写锁。返回是否真写了（false 表示有别的活派发器，保持原锁）。
 * 网关 markGatewayDispatcher 与 serve() 都走这里。
 */
export function claimDispatcherLock(
  lockPath: string,
  input: { pid: number; owner: string; ledgerPath?: string },
  isAlive: IsAlive = defaultIsAlive,
): boolean {
  const existing = readDispatcherLock(lockPath);
  if (!mayWriteLock(existing, input.pid, isAlive)) return false;
  writeDispatcherLock(lockPath, {
    pid: input.pid,
    owner: input.owner,
    ...(input.ledgerPath === undefined ? {} : { ledgerPath: input.ledgerPath }),
  });
  return true;
}

/** 只删自己的锁：owner + pid 都要对上。 */
export function clearOwnedDispatcherLock(lockPath: string, owner: string, pid: number): boolean {
  const lock = readDispatcherLock(lockPath);
  if (lock === null || lock.owner !== owner || Number(lock.pid) !== pid) return false;
  rmSync(lockPath, { force: true });
  return true;
}

/** CLI 判活：读锁后按同一套 isAlive 口径返回持有者。 */
export function residentDispatcherOfLock(
  lockPath: string,
  isAlive: IsAlive = defaultIsAlive,
  readLock: (path: string) => DispatcherLock | null = readDispatcherLock,
): { pid: number; startedAt: string | null; lockPath: string } | null {
  let raw: DispatcherLock | null;
  try { raw = readLock(lockPath); } catch { return null; }
  if (!lockIsAlive(raw, isAlive)) return null;
  const pid = Number(raw?.pid);
  return {
    pid,
    startedAt: typeof raw?.startedAt === "string" ? raw.startedAt : null,
    lockPath,
  };
}
