/**
 * time-window.test.ts —— 触发器时段约束（Asia/Shanghai）与调度接线。
 *
 * 验收口径：
 * - 工作日/星期集合、起止时间、end 不含、跨午夜（含次日、星期按窗口开始日算）；
 * - 缺省/无效配置：缺省不限（旧触发器行为不变），无效配置按不通过并给原因；
 * - ProactiveMonitor 在窗口外直接跳过：不调 onTrigger、不推进 lastFired、日志只记一次；
 * - 触发器 JSON 带/不带 timeWindow 都能加载，不带的旧触发器照旧触发。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  checkTimeWindow,
  isWithinTimeWindow,
  parseTimeWindow,
  SHANGHAI_OFFSET_MINUTES,
  type NormalizedTimeWindow,
} from "./time-window.ts";
import { ProactiveMonitor } from "./index.ts";

/** 把北京时间写成 Date（UTC = 北京时间 - 8 小时）。 */
function cst(y: number, mo: number, d: number, h: number, mi: number): Date {
  return new Date(Date.UTC(y, mo - 1, d, h, mi) - SHANGHAI_OFFSET_MINUTES * 60_000);
}

function parseOk(raw: unknown): NormalizedTimeWindow {
  const r = parseTimeWindow(raw);
  assert.equal(r.ok, true, `应当解析成功：${JSON.stringify(raw)}`);
  if (!r.ok) throw new Error("unreachable");
  return r.window;
}

const TRADE = {
  days: [1, 2, 3, 4, 5],
  windows: [
    { start: "09:30", end: "11:30" },
    { start: "13:00", end: "15:00" },
  ],
};

test("timeWindow 解析：简写 start/end、多段 windows、days 去重排序", () => {
  assert.deepEqual(parseOk({ start: "08:00", end: "09:30" }), {
    days: null,
    windows: [{ startMin: 480, endMin: 570 }],
  });
  assert.deepEqual(parseOk({ days: [5, 1, 5, 3], start: "09:30", end: "11:30" }), {
    days: [1, 3, 5],
    windows: [{ startMin: 570, endMin: 690 }],
  });
  const trade = parseOk(TRADE);
  assert.deepEqual(trade.days, [1, 2, 3, 4, 5]);
  assert.equal(trade.windows.length, 2);
});

test("timeWindow 解析：无效配置都给出原因", () => {
  const bad: Array<[unknown, RegExp]> = [
    ["09:30-11:30", /对象/],
    [{}, /缺少时间窗口/],
    [{ start: "9:30", end: "11:30" }, /HH:MM/],
    [{ start: "09:60", end: "11:30" }, /HH:MM/],
    [{ start: "24:00", end: "11:30" }, /HH:MM/],
    [{ start: "10:00", end: "10:00" }, /相同/],
    [{ start: "09:30", end: "11:30", windows: [{ start: "13:00", end: "15:00" }] }, /不能同时写/],
    [{ windows: [], start: "09:30", end: "11:30" }, /不能同时写|windows/],
    [{ days: [], start: "09:30", end: "11:30" }, /days/],
    [{ days: [0], start: "09:30", end: "11:30" }, /星期/],
    [{ days: [8], start: "09:30", end: "11:30" }, /星期/],
    [{ windows: [{ start: "09:30" }] }, /HH:MM/],
  ];
  for (const [raw, re] of bad) {
    const r = parseTimeWindow(raw);
    assert.equal(r.ok, false, `应当解析失败：${JSON.stringify(raw)}`);
    if (r.ok) continue;
    assert.match(r.error, re, `错误原因要匹配 ${String(re)}：${r.error}`);
  }
});

test("timeWindow 判定：A 股交易时段（工作日 09:30-11:30、13:00-15:00）", () => {
  const w = parseOk(TRADE);
  // 2026-12-21 周一
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 21, 9, 29)), false, "开盘前 1 分钟");
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 21, 9, 30)), true, "开盘含起点");
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 21, 10, 15)), true);
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 21, 11, 29)), true);
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 21, 11, 30)), false, "end 不含");
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 21, 12, 30)), false, "午休");
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 21, 13, 0)), true);
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 21, 14, 59)), true);
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 21, 15, 0)), false);
  // 2026-12-19 周六、12-20 周日
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 19, 10, 0)), false, "周六不进窗口");
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 20, 14, 0)), false, "周日不进窗口");
  // UTC 换算：2026-12-21 01:30Z = 北京 09:30 周一
  assert.equal(isWithinTimeWindow(w, new Date("2026-12-21T01:30:00.000Z")), true);
  // 2026-12-20 16:00Z = 北京 12-21 00:00 周一（仍不在交易窗口）
  assert.equal(isWithinTimeWindow(w, new Date("2026-12-20T16:00:00.000Z")), false);
});

test("timeWindow 判定：每天窗口（盘前外围 08:00-09:30），周日也命中", () => {
  const w = parseOk({ start: "08:00", end: "09:30" });
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 20, 7, 59)), false);
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 20, 8, 0)), true);
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 20, 8, 15)), true, "2026-12-20 周日 08:15");
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 20, 9, 29)), true);
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 20, 9, 30)), false);
});

test("timeWindow 判定：跨午夜窗口按开始日算星期", () => {
  const w = parseOk({ days: [1], start: "22:00", end: "02:00" }); // 周一 22:00 到周二 02:00
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 21, 21, 59)), false);
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 21, 22, 0)), true);
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 21, 23, 59)), true);
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 22, 0, 0)), true, "次日 00:00 属于周一那一段");
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 22, 1, 59)), true);
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 22, 2, 0)), false);
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 22, 22, 0)), false, "周二不在 days");
  assert.equal(isWithinTimeWindow(w, cst(2026, 12, 23, 0, 30)), false, "周三凌晨不是周一开始的窗口");
  // days 为周日时，周一凌晨仍属于周日 22:00 开始的窗口
  const sunday = parseOk({ days: [7], start: "22:00", end: "02:00" });
  assert.equal(isWithinTimeWindow(sunday, cst(2026, 12, 20, 22, 30)), true);
  assert.equal(isWithinTimeWindow(sunday, cst(2026, 12, 21, 1, 0)), true);
  assert.equal(isWithinTimeWindow(sunday, cst(2026, 12, 20, 1, 0)), false, "周日 01:00 属于周六开始的窗口");
});

test("checkTimeWindow：缺省不限、无效配置不放行并给原因", () => {
  const at = cst(2026, 12, 19, 10, 0); // 周六
  assert.deepEqual(checkTimeWindow(undefined, at), { allowed: true });
  assert.deepEqual(checkTimeWindow(null, at), { allowed: true });
  const invalid = checkTimeWindow({ start: "25:00", end: "11:30" }, at);
  assert.equal(invalid.allowed, false);
  if (!invalid.allowed) assert.match(invalid.reason, /配置无效/);
  const outside = checkTimeWindow(TRADE, at);
  assert.equal(outside.allowed, false);
  if (!outside.allowed) {
    assert.match(outside.reason, /不在时段窗口/);
    assert.match(outside.reason, /周6 10:00/);
  }
  assert.deepEqual(checkTimeWindow(TRADE, cst(2026, 12, 21, 10, 0)), { allowed: true });
});

function monitorFixture(now: () => Date) {
  const dir = mkdtempSync(join(tmpdir(), "proactive-timewindow-"));
  const fired: string[] = [];
  const logs: string[] = [];
  const path = join(dir, "triggers.json");
  const make = () =>
    new ProactiveMonitor(
      async (trigger) => { fired.push(trigger.name); },
      path,
      { log: (line) => logs.push(line), now },
    );
  return {
    dir, path, fired, logs, make,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} },
  };
}

test("proactive 窗口外直接跳过：不建任务、不推进 lastFired、跳过日志只记一次", async () => {
  const f = monitorFixture(() => cst(2026, 12, 19, 10, 0)); // 周六 10:00，交易窗口外
  try {
    const lastFired = "2026-12-19T01:00:00.000Z";
    writeFileSync(f.path, JSON.stringify([{
      id: "trg_trade", name: "交易时段行情监控", type: "schedule", enabled: true,
      condition: { everyMinutes: 30, timeWindow: TRADE },
      taskTemplate: "行情", cooldownSec: 0,
      created_at: "2026-12-18T00:00:00.000Z", lastFired,
    }]), "utf8");
    const monitor = f.make();
    await monitor.tick();
    await monitor.tick();
    assert.deepEqual(f.fired, [], "窗口外不触发");
    assert.equal(f.logs.filter((l) => l.includes("跳过")).length, 1, "跳过原因每段只记一次，不刷屏");
    assert.match(f.logs[0], /交易时段行情监控/);
    assert.match(f.logs[0], /不在时段窗口/);
    const saved = JSON.parse(readFileSync(f.path, "utf8")) as Array<{ lastFired?: string }>;
    assert.equal(saved[0].lastFired, lastFired, "跳过不推进 lastFired");
    monitor.stop();
  } finally { f.cleanup(); }
});

test("proactive 窗口内照常触发，离开窗口后只限制不发任务", async () => {
  let clock = cst(2026, 12, 21, 9, 30); // 周一 09:30
  const f = monitorFixture(() => clock);
  try {
    const lastFired = "2026-12-21T01:00:00.000Z"; // 北京 09:00
    writeFileSync(f.path, JSON.stringify([{
      id: "trg_trade", name: "交易时段行情监控", type: "schedule", enabled: true,
      condition: { everyMinutes: 30, timeWindow: TRADE },
      taskTemplate: "行情", cooldownSec: 0,
      created_at: "2026-12-18T00:00:00.000Z", lastFired,
    }]), "utf8");
    const monitor = f.make();
    await monitor.tick();
    assert.deepEqual(f.fired, ["交易时段行情监控"], "窗口内且到间隔就触发");
    assert.equal(f.logs.filter((l) => l.includes("跳过")).length, 0);

    clock = cst(2026, 12, 21, 15, 0); // 收盘后
    await monitor.tick();
    assert.deepEqual(f.fired, ["交易时段行情监控"], "收盘后不再触发");
    assert.equal(f.logs.filter((l) => l.includes("跳过")).length, 1);
    monitor.stop();
  } finally { f.cleanup(); }
});

test("proactive 不带 timeWindow 的旧触发器保持原行为；无效配置不放行", async () => {
  const f = monitorFixture(() => cst(2026, 12, 19, 10, 0)); // 周六
  try {
    const lastFired = "2026-12-19T01:00:00.000Z";
    writeFileSync(f.path, JSON.stringify([
      {
        id: "trg_legacy", name: "旧触发器", type: "schedule", enabled: true,
        condition: { everyMinutes: 30 }, taskTemplate: "旧任务", cooldownSec: 0,
        created_at: "2026-12-18T00:00:00.000Z", lastFired,
      },
      {
        id: "trg_badwin", name: "坏窗口", type: "schedule", enabled: true,
        condition: { everyMinutes: 30, timeWindow: { start: "09:30", end: "09:30" } },
        taskTemplate: "坏窗口任务", cooldownSec: 0,
        created_at: "2026-12-18T00:00:00.000Z", lastFired,
      },
    ]), "utf8");
    const monitor = f.make();
    await monitor.tick();
    assert.deepEqual(f.fired, ["旧触发器"], "旧触发器不受影响；无效窗口不放行");
    assert.ok(f.logs.some((l) => l.includes("配置无效") && l.includes("坏窗口")));
    monitor.stop();
  } finally { f.cleanup(); }
});
