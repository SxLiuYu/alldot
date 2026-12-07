/**
 * dispatcher-lock.test.ts —— 派发器锁的唯一口径（2026-12-08 第 3 轮复核 B4/B3）。
 *
 * 钉住三条真实链路，避免三方各管各的把问题造回来：
 * 1. 网关遇残留死锁（serve 被强杀留下的死 pid）照常覆盖（B4）；
 * 2. 别的活派发器锁不覆盖；
 * 3. 删除只认 owner+pid，不误删网关/serve 的锁（N6）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  claimDispatcherLock,
  clearOwnedDispatcherLock,
  lockIsAlive,
  mayWriteLock,
  readDispatcherLock,
  residentDispatcherOfLock,
} from "./dispatcher-lock.ts";

function tempLock() {
  const dir = mkdtempSync(join(tmpdir(), "dispatcher-lock-unit-"));
  return { dir, path: join(dir, "dispatcher.lock"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 可控判活：只有白名单 pid 算活着。 */
function aliveSet(...pids: number[]) {
  const set = new Set(pids);
  return (pid: number) => set.has(pid);
}

test("mayWriteLock：死锁允许覆盖，活锁不覆盖，自己的锁可覆盖", () => {
  assert.equal(mayWriteLock(null, 100, aliveSet()), true, "无锁可写");
  assert.equal(mayWriteLock({ pid: 999 }, 100, aliveSet()), true, "死锁可覆盖（B4 根因）");
  assert.equal(mayWriteLock({ pid: 200 }, 100, aliveSet(200)), false, "别的活派发器不覆盖");
  assert.equal(mayWriteLock({ pid: 100 }, 100, aliveSet(100)), true, "自己的锁可重写");
  // 坏形状（pid 不是数字）视为无锁：mayWriteLock 内部用 Number(existing.pid) 归一，
  // 类型上 pid 是 number，所以这里用 as never 绕过，断言的是运行期行为。
  assert.equal(mayWriteLock({ pid: "bad" } as never, 100, aliveSet()), true, "坏形状视为无锁");
});

test("claimDispatcherLock：残留死锁不挡网关认领，写后 CLI 能认出（B4）", () => {
  const t = tempLock();
  try {
    // serve() 被强杀，盘上留死 pid 锁。
    writeFileSync(t.path, JSON.stringify({ pid: 99999, startedAt: "dead", owner: "serve" }));
    const claimed = claimDispatcherLock(t.path, { pid: 4242, owner: "gateway", ledgerPath: "/tmp/ledger.db" }, aliveSet());
    assert.equal(claimed, true, "死锁应允许网关覆盖");
    const lock = readDispatcherLock(t.path);
    assert.equal(lock?.pid, 4242);
    assert.equal(lock?.owner, "gateway");
    const resident = residentDispatcherOfLock(t.path, aliveSet(4242));
    assert.equal(resident?.pid, 4242, "CLI 应认出网关锁，不再误报没有常驻派发器");
  } finally { t.cleanup(); }
});

test("claimDispatcherLock：别的活派发器锁不覆盖", () => {
  const t = tempLock();
  try {
    writeFileSync(t.path, JSON.stringify({ pid: 200, owner: "serve" }));
    const claimed = claimDispatcherLock(t.path, { pid: 100, owner: "gateway" }, aliveSet(200));
    assert.equal(claimed, false);
    assert.equal(readDispatcherLock(t.path)?.owner, "serve", "原锁保持不动");
  } finally { t.cleanup(); }
});

test("clearOwnedDispatcherLock：只删自己的锁，不误删网关的锁（N6）", () => {
  const t = tempLock();
  try {
    // 网关在跑写的是网关锁；serve() 退出时只删 owner=serve 的锁。
    writeFileSync(t.path, JSON.stringify({ pid: 100, owner: "gateway" }));
    assert.equal(clearOwnedDispatcherLock(t.path, "serve", 100), false);
    assert.equal(readDispatcherLock(t.path)?.owner, "gateway", "serve 不能删网关的锁");

    // 自己的锁可以删。
    assert.equal(clearOwnedDispatcherLock(t.path, "gateway", 100), true);
    assert.equal(readDispatcherLock(t.path), null);
  } finally { t.cleanup(); }
});

test("serve 覆盖网关锁后退出：网关锁被换走，死锁判活返回 null（B3 场景的可测半边）", () => {
  const t = tempLock();
  try {
    // serve() 启动时若网关锁的 pid 已死，按同一口径可以覆盖。
    writeFileSync(t.path, JSON.stringify({ pid: 99999, owner: "gateway" }));
    assert.equal(claimDispatcherLock(t.path, { pid: 200, owner: "serve" }, aliveSet()), true);
    assert.equal(readDispatcherLock(t.path)?.owner, "serve");
    // serve() Ctrl+C 只删自己的锁，盘上无锁 → CLI 判活返回 null（有真实网关进程时应由
    // 网关重新认领；这里只钉住「serve 删锁不误删别人的锁」和「无锁=无派发器」）。
    assert.equal(clearOwnedDispatcherLock(t.path, "serve", 200), true);
    assert.equal(residentDispatcherOfLock(t.path, aliveSet(200)), null, "无锁 → CLI 报无派发器");
  } finally { t.cleanup(); }
});

test("lockIsAlive：坏形状 / 死 pid 都不算活", () => {
  assert.equal(lockIsAlive(null, aliveSet(1)), false);
  assert.equal(lockIsAlive({ pid: 1 }, aliveSet(1)), true);
  assert.equal(lockIsAlive({ pid: 2 }, aliveSet(1)), false);
  assert.equal(lockIsAlive({ pid: "bad" as never }, aliveSet("bad" as never)), false);
});
