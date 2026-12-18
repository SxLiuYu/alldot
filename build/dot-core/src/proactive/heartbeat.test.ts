/**
 * heartbeat.test.ts —— 工单 08：主动心跳自检。
 *
 * 验收口径：
 * - 触发器超期没触发、网关心跳超阈值（或心跳文件缺失）→ 产出一次主动通知；
 * - 同一异常反复检查不重复打扰（去重/节流），恢复正常后不留旧状态；
 * - 一切正常时不打扰；
 * - 通知失败不落已通知状态，下一轮可重试；
 * - 挂进 ProactiveMonitor 每轮检查，检查失败不影响触发器。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  DEFAULT_HEARTBEAT_THRESHOLDS,
  evaluateProactiveHealth,
  runProactiveHeartbeatCheck,
  type HeartbeatState,
} from "./heartbeat.ts";
import { ProactiveMonitor } from "./index.ts";

const NOW = new Date("2026-12-18T12:00:00.000Z");

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "proactive-heartbeat-"));
  return { dir, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

function writeTriggers(dir: string, list: unknown[]): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "triggers.json");
  writeFileSync(path, JSON.stringify(list, null, 2), "utf8");
  return path;
}

function writeHeartbeat(dir: string, at: Date | null): string {
  const path = join(dir, "state", "dot-core.heartbeat");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ pid: 1, at: at === null ? "bad" : at.toISOString() }), "utf8");
  return path;
}

test("心跳自检：触发器超期未触发 → 产出一次主动通知，重复检查不再打扰", async () => {
  const t = tempDir();
  try {
    const triggersPath = writeTriggers(t.dir, [
      {
        id: "trg_market",
        name: "交易时段行情监控",
        type: "schedule",
        enabled: true,
        condition: { everyMinutes: 30 },
        taskTemplate: "行情",
        cooldownSec: 600,
        created_at: "2026-12-01T00:00:00.000Z",
        lastFired: new Date(NOW.getTime() - 3 * 3600_000).toISOString(),
      },
    ]);
    const gatewayHeartbeatPath = writeHeartbeat(t.dir, NOW);
    const statePath = join(t.dir, "state", "proactive-heartbeat.json");
    const sent: string[] = [];
    const deps = {
      triggersPath,
      gatewayHeartbeatPath,
      statePath,
      notify: async (text: string) => { sent.push(text); },
      now: () => NOW,
      thresholds: { triggerGraceMinutes: 30 },
    };

    const first = await runProactiveHeartbeatCheck(deps);
    assert.equal(first.shouldNotify, true);
    assert.equal(first.sent, true);
    assert.equal(first.issues.length, 1);
    assert.equal(first.issues[0]?.kind, "trigger_overdue");
    assert.match(first.text, /交易时段行情监控/);
    assert.match(first.text, /没触发/);
    assert.equal(sent.length, 1);
    assert.equal(existsSync(statePath), true, "通知后落状态防重复");

    const second = await runProactiveHeartbeatCheck(deps);
    assert.equal(second.shouldNotify, false, "同一异常重复检查不重复打扰");
    assert.equal(second.sent, false);
    assert.equal(second.issues.length, 1, "异常仍在，只是不重复通知");
    assert.equal(sent.length, 1);
  } finally {
    t.cleanup();
  }
});

test("心跳自检：网关停摆超过阈值 → 通知一次；恢复后清零；再次停摆是新事件", async () => {
  const t = tempDir();
  try {
    const triggersPath = writeTriggers(t.dir, []);
    const statePath = join(t.dir, "state", "proactive-heartbeat.json");
    const staleAt = new Date(NOW.getTime() - 30 * 60_000);
    const sent: string[] = [];
    let now = NOW;
    const deps = {
      triggersPath,
      gatewayHeartbeatPath: writeHeartbeat(t.dir, staleAt),
      statePath,
      notify: async (text: string) => { sent.push(text); },
      now: () => now,
      thresholds: { gatewayStaleSeconds: 900, notifyCooldownSec: 0 },
    };

    const first = await runProactiveHeartbeatCheck(deps);
    assert.equal(first.shouldNotify, true);
    assert.equal(first.issues.some((i) => i.kind === "gateway_stalled"), true);
    assert.match(first.text, /网关/);
    assert.equal(sent.length, 1);

    const second = await runProactiveHeartbeatCheck(deps);
    assert.equal(second.shouldNotify, false, "同一停摆只通知一次");

    // 恢复心跳：不打扰，旧状态清零
    now = new Date(NOW.getTime() + 10 * 60_000);
    writeHeartbeat(t.dir, now);
    const healthy = await runProactiveHeartbeatCheck(deps);
    assert.equal(healthy.shouldNotify, false, "恢复正常不打扰");
    assert.equal(healthy.issues.length, 0);
    assert.deepEqual(healthy.state.notified, {}, "恢复后已通知状态要清掉");

    // 再次停摆：新一次异常，再通知一次
    now = new Date(healthy.state.lastNotifiedAt !== undefined ? Date.parse(healthy.state.lastNotifiedAt) + 7200_000 : NOW.getTime() + 7200_000);
    writeHeartbeat(t.dir, new Date(now.getTime() - 3600_000));
    const again = await runProactiveHeartbeatCheck(deps);
    assert.equal(again.shouldNotify, true);
    assert.equal(sent.length, 2);
  } finally {
    t.cleanup();
  }
});

test("心跳自检：正常（触发器按时触发 + 网关心跳新鲜）时不打扰", async () => {
  const t = tempDir();
  try {
    const triggersPath = writeTriggers(t.dir, [
      {
        name: "AI 领域巡检",
        type: "schedule",
        enabled: true,
        condition: { everyMinutes: 1440 },
        taskTemplate: "巡检",
        cooldownSec: 3600,
        created_at: "2026-12-01T00:00:00.000Z",
        lastFired: new Date(NOW.getTime() - 2 * 3600_000).toISOString(),
      },
    ]);
    const heartbeatPath = writeHeartbeat(t.dir, new Date(NOW.getTime() - 60_000));
    const statePath = join(t.dir, "state", "proactive-heartbeat.json");
    const sent: string[] = [];
    const result = await runProactiveHeartbeatCheck({
      triggersPath,
      gatewayHeartbeatPath: heartbeatPath,
      statePath,
      notify: async (text: string) => { sent.push(text); },
      now: () => NOW,
    });
    assert.equal(result.ok, true);
    assert.equal(result.shouldNotify, false);
    assert.equal(result.text, "");
    assert.equal(sent.length, 0);
    assert.equal(existsSync(statePath), false, "正常时不写状态文件");
  } finally {
    t.cleanup();
  }
});

test("心跳自检：禁用/刚创建/无计划的触发器不算超时；创建很久从未触发算超时", () => {
  const triggers = [
    { name: "已暂停", type: "schedule", enabled: false, condition: { everyMinutes: 30 }, lastFired: "2026-12-01T00:00:00.000Z" },
    { name: "刚建", type: "schedule", enabled: true, condition: { everyMinutes: 30 }, created_at: new Date(NOW.getTime() - 10 * 60_000).toISOString() },
    { name: "没计划", type: "file_change", enabled: true, condition: {}, lastFired: "2026-12-01T00:00:00.000Z" },
    { name: "从没跑过", type: "schedule", enabled: true, condition: { everyMinutes: 30 }, created_at: new Date(NOW.getTime() - 5 * 3600_000).toISOString() },
  ];
  const result = evaluateProactiveHealth({
    now: NOW,
    triggers,
    gatewayLastAliveAt: NOW,
    thresholds: { triggerGraceMinutes: 30, gatewayStaleSeconds: 900 },
  });
  assert.deepEqual(result.issues.map((i) => i.key), ["trigger_overdue:从没跑过"]);
});

test("心跳自检：网关心跳缺失按停摆处理；不传网关时间则跳过网关检查", () => {
  const missing = evaluateProactiveHealth({
    now: NOW,
    triggers: [],
    gatewayLastAliveAt: null,
    thresholds: { gatewayStaleSeconds: 900 },
  });
  assert.equal(missing.issues.some((i) => i.kind === "gateway_stalled"), true);
  const skipped = evaluateProactiveHealth({
    now: NOW,
    triggers: [],
    gatewayLastAliveAt: undefined,
    thresholds: { gatewayStaleSeconds: 900 },
  });
  assert.equal(skipped.issues.length, 0);
  assert.equal(skipped.shouldNotify, false);
});

test("心跳自检：通知失败不落状态，下一轮会重试", async () => {
  const t = tempDir();
  try {
    const triggersPath = writeTriggers(t.dir, [
      {
        name: "盘前外围行情",
        type: "schedule",
        enabled: true,
        condition: { everyMinutes: 60 },
        lastFired: new Date(NOW.getTime() - 10 * 3600_000).toISOString(),
        created_at: "2026-12-01T00:00:00.000Z",
      },
    ]);
    const statePath = join(t.dir, "state", "proactive-heartbeat.json");
    let fail = true;
    const sent: string[] = [];
    const deps = {
      triggersPath,
      gatewayHeartbeatPath: writeHeartbeat(t.dir, NOW),
      statePath,
      notify: async (text: string) => {
        if (fail) throw new Error("桥连不上");
        sent.push(text);
      },
      now: () => NOW,
    };
    const first = await runProactiveHeartbeatCheck(deps);
    assert.equal(first.shouldNotify, true);
    assert.equal(first.sent, false);
    assert.match(first.error ?? "", /桥连不上/);
    assert.equal(existsSync(statePath), false, "通知没发出去不能记成已通知");

    fail = false;
    const second = await runProactiveHeartbeatCheck(deps);
    assert.equal(second.shouldNotify, true, "上一轮没发出去，这一轮继续尝试");
    assert.equal(second.sent, true);
    assert.equal(sent.length, 1);
  } finally {
    t.cleanup();
  }
});

test("心跳自检：不同异常在冷却窗口内合并节流，过窗口后补发", () => {
  const baseState: HeartbeatState = { notified: {} };
  const at0 = evaluateProactiveHealth({
    now: NOW,
    triggers: [{ name: "A", type: "schedule", enabled: true, condition: { everyMinutes: 30 }, lastFired: new Date(NOW.getTime() - 5 * 3600_000).toISOString() }],
    gatewayLastAliveAt: NOW,
    state: baseState,
    thresholds: { triggerGraceMinutes: 30, notifyCooldownSec: 3600 },
  });
  assert.equal(at0.shouldNotify, true);
  const later = new Date(NOW.getTime() + 10 * 60_000);
  const at1 = evaluateProactiveHealth({
    now: later,
    triggers: [
      { name: "A", type: "schedule", enabled: true, condition: { everyMinutes: 30 }, lastFired: new Date(NOW.getTime() - 5 * 3600_000).toISOString() },
      { name: "B", type: "schedule", enabled: true, condition: { everyMinutes: 30 }, lastFired: new Date(NOW.getTime() - 5 * 3600_000).toISOString() },
    ],
    gatewayLastAliveAt: later,
    state: at0.state,
    thresholds: { triggerGraceMinutes: 30, notifyCooldownSec: 3600 },
  });
  assert.equal(at1.shouldNotify, false, "冷却窗口内不重复打扰");
  assert.equal(at1.throttled, true);
  assert.equal(at1.state.notified["trigger_overdue:B"], undefined, "被节流的 B 不记成已通知");
  const afterCooldown = new Date(later.getTime() + 3700_000);
  const at2 = evaluateProactiveHealth({
    now: afterCooldown,
    triggers: [
      { name: "A", type: "schedule", enabled: true, condition: { everyMinutes: 30 }, lastFired: new Date(NOW.getTime() - 5 * 3600_000).toISOString() },
      { name: "B", type: "schedule", enabled: true, condition: { everyMinutes: 30 }, lastFired: new Date(NOW.getTime() - 5 * 3600_000).toISOString() },
    ],
    gatewayLastAliveAt: afterCooldown,
    state: at1.state,
    thresholds: { triggerGraceMinutes: 30, notifyCooldownSec: 3600 },
  });
  assert.equal(at2.shouldNotify, true, "过了冷却窗口要补发");
  assert.match(at2.text, /B/);
});

test("心跳自检：默认阈值可用（触发器宽限/网关阈值/冷却都为正数）", () => {
  assert.ok(DEFAULT_HEARTBEAT_THRESHOLDS.triggerGraceMinutes > 0);
  assert.ok(DEFAULT_HEARTBEAT_THRESHOLDS.gatewayStaleSeconds > 0);
  assert.ok(DEFAULT_HEARTBEAT_THRESHOLDS.notifyCooldownSec > 0);
});

test("心跳自检：挂进 ProactiveMonitor 每轮调用，失败不影响触发器", async () => {
  const t = tempDir();
  const dir = join(t.dir, "monitor");
  try {
    writeTriggers(dir, [
      {
        id: "trg_watch",
        name: "文件监控",
        type: "file_change",
        enabled: true,
        condition: { path: join(dir, "watch.txt") },
        taskTemplate: "文件变了",
        cooldownSec: 0,
        created_at: NOW.toISOString(),
      },
    ]);
    const watchFile = join(dir, "watch.txt");
    writeFileSync(watchFile, "x", "utf8");
    const fired: string[] = [];
    let checks = 0;
    const monitor = new ProactiveMonitor(
      async (trigger) => { fired.push(trigger.name); },
      join(dir, "triggers.json"),
      {
        onHeartbeatCheck: async () => {
          checks += 1;
          throw new Error("自检临时失败");
        },
      },
    );
    try {
      await monitor.tick();
      assert.equal(checks, 1, "每轮巡检要跑一次心跳自检");
      assert.equal(fired.length, 1, "自检失败不能影响触发器");
    } finally {
      monitor.stop();
    }
  } finally {
    t.cleanup();
  }
});
