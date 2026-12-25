/**
 * src/proactive/system-events.test.ts —— 系统事件采集（TING-6）验收。
 *
 * 全部注入假快照/假 queryRunner，绝不真改锁屏/断网；PowerShell 只做语法解析不执行。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildSystemSnapshotScript,
  createSystemEventMonitor,
  diffSystemEvents,
  handleSystemEventsHttp,
  parseSystemSnapshotJson,
  resetSystemEventMonitorCache,
  systemEventsFilePath,
  type SystemSnapshot,
} from "./system-events.ts";

const BASE: SystemSnapshot = { locked: false, onAc: true, batteryPercent: 80, networkUp: true };

function tmpDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "dot-sys-events-"));
  return {
    dir,
    cleanup: () => {
      resetSystemEventMonitorCache();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("system-events：脚本只读查询且 PowerShell 语法解析 0 错误", { skip: process.platform !== "win32" }, () => {
  const script = buildSystemSnapshotScript();
  assert.match(script, /OpenInputDesktop/);
  assert.match(script, /CloseDesktop/);
  assert.match(script, /Win32_Battery/);
  assert.match(script, /Get-NetAdapter/);
  assert.match(script, /ConvertTo-Json/);
  assert.doesNotMatch(script, /Set-|Stop-|Restart-|Remove-|New-Item|Invoke-/, "脚本只读，不许带写操作");

  const dir = tmpDir();
  try {
    const scriptPath = join(dir.dir, "snapshot.ps1");
    writeFileSync(scriptPath, script, "utf8");
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$tokens=$null; $errors=$null; [void][System.Management.Automation.Language.Parser]::ParseInput([System.IO.File]::ReadAllText($env:DOT_PS_FILE), [ref]$tokens, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 }; Write-Output 'PARSE_OK'",
      ],
      { encoding: "utf8", timeout: 20_000, env: { ...process.env, DOT_PS_FILE: scriptPath } },
    );
    assert.match(out, /PARSE_OK/);
  } finally {
    dir.cleanup();
  }
});

test("system-events：parseSystemSnapshotJson 合法/数组/字符串类型/异常输入", () => {
  const parsed = parseSystemSnapshotJson(
    JSON.stringify({ locked: false, onAc: false, batteryPercent: 37, networkUp: true }),
  );
  assert.deepEqual(parsed, { locked: false, onAc: false, batteryPercent: 37, networkUp: true });

  const wrapped = parseSystemSnapshotJson(
    JSON.stringify([{ locked: "true", onAc: "false", batteryPercent: "15", networkUp: "false" }]),
  );
  assert.deepEqual(wrapped, { locked: true, onAc: false, batteryPercent: 15, networkUp: false });

  const desktop = parseSystemSnapshotJson(JSON.stringify({ locked: false, onAc: true, batteryPercent: null, networkUp: true }));
  assert.equal(desktop.batteryPercent, null);

  const defaults: SystemSnapshot = { locked: false, onAc: true, batteryPercent: null, networkUp: true };
  assert.deepEqual(parseSystemSnapshotJson(""), defaults);
  assert.deepEqual(parseSystemSnapshotJson("{ 坏 JSON"), defaults);
  assert.deepEqual(parseSystemSnapshotJson("[]"), defaults);
  assert.deepEqual(parseSystemSnapshotJson(JSON.stringify({ locked: "maybe" })), defaults);
  assert.equal(parseSystemSnapshotJson(JSON.stringify({ batteryPercent: 999 })).batteryPercent, 100, "电量夹到 100");
  assert.equal(parseSystemSnapshotJson(JSON.stringify({ batteryPercent: -3 })).batteryPercent, 0);
});

test("system-events：边沿触发去重与电池低电迟滞", () => {
  assert.deepEqual(diffSystemEvents(null, { ...BASE, locked: true, networkUp: false }, 1000), [], "首帧只建基线");

  const locked = diffSystemEvents(BASE, { ...BASE, locked: true }, 1000, { nowIso: "2026-12-25T10:00:00.000Z" });
  assert.equal(locked.length, 1);
  assert.equal(locked[0]?.type, "lock");
  assert.equal(locked[0]?.at, "2026-12-25T10:00:00.000Z");
  assert.match(locked[0]?.detail ?? "", /锁屏/);

  assert.deepEqual(diffSystemEvents({ ...BASE, locked: true }, { ...BASE, locked: true }, 1000), [], "持续锁屏不重复报");
  const unlocked = diffSystemEvents({ ...BASE, locked: true }, BASE, 1000);
  assert.deepEqual(unlocked.map((e) => e.type), ["unlock"]);

  const onBattery = diffSystemEvents(BASE, { ...BASE, onAc: false, batteryPercent: 60 }, 1000);
  assert.deepEqual(onBattery.map((e) => e.type), ["power_battery"]);
  assert.match(onBattery[0]?.detail ?? "", /60/);
  const onAc = diffSystemEvents({ ...BASE, onAc: false, batteryPercent: 60 }, BASE, 1000);
  assert.deepEqual(onAc.map((e) => e.type), ["power_ac"]);

  const offline = diffSystemEvents(BASE, { ...BASE, networkUp: false }, 1000);
  assert.deepEqual(offline.map((e) => e.type), ["network_offline"]);
  const online = diffSystemEvents({ ...BASE, networkUp: false }, BASE, 1000);
  assert.deepEqual(online.map((e) => e.type), ["network_online"]);
  assert.deepEqual(diffSystemEvents({ ...BASE, networkUp: false }, { ...BASE, networkUp: false }, 1000), []);

  // 电池低电：25 → 19 触发一次；19 → 19 / 19 → 18 不重复；18 → 21 不误报；21 → 19 再触发
  const drop = diffSystemEvents({ ...BASE, batteryPercent: 25 }, { ...BASE, batteryPercent: 19 }, 1000);
  assert.deepEqual(drop.map((e) => e.type), ["battery_low"]);
  assert.match(drop[0]?.detail ?? "", /19/);
  assert.deepEqual(diffSystemEvents({ ...BASE, batteryPercent: 19 }, { ...BASE, batteryPercent: 19 }, 1000), []);
  assert.deepEqual(diffSystemEvents({ ...BASE, batteryPercent: 19 }, { ...BASE, batteryPercent: 18 }, 1000), []);
  assert.deepEqual(diffSystemEvents({ ...BASE, batteryPercent: 18 }, { ...BASE, batteryPercent: 21 }, 1000), []);
  assert.deepEqual(diffSystemEvents({ ...BASE, batteryPercent: 21 }, { ...BASE, batteryPercent: 19 }, 1000).map((e) => e.type), ["battery_low"]);
  assert.deepEqual(diffSystemEvents({ ...BASE, batteryPercent: null }, { ...BASE, batteryPercent: 10 }, 1000), [], "无电量数据不报低电");
});

test("system-events：monitor 假 queryRunner 落盘、去重、节流、重启恢复与异常不外抛", async () => {
  const dir = tmpDir();
  try {
    const frames: string[] = [
      JSON.stringify(BASE),
      JSON.stringify({ ...BASE, locked: true }),
      JSON.stringify({ ...BASE, locked: true, networkUp: false }),
    ];
    let calls = 0;
    const queryRunner = async (): Promise<string> => {
      const next = frames[Math.min(calls, frames.length - 1)];
      calls += 1;
      return next ?? "";
    };
    const monitor = createSystemEventMonitor({ dotDir: dir.dir, queryRunner, intervalMs: 60_000 });

    const first = await monitor.tick();
    assert.equal(first.ran, true);
    assert.deepEqual(first.events, [], "首帧只建基线");
    assert.equal(monitor.list().latest?.locked, false);

    const throttled = await monitor.tick();
    assert.equal(throttled.ran, false, "不足 intervalMs 且不 force 跳过");
    assert.equal(calls, 1);

    const second = await monitor.tick(true);
    assert.equal(second.ran, true);
    assert.deepEqual(second.events.map((e) => e.type), ["lock"]);

    const third = await monitor.tick(true);
    assert.deepEqual(third.events.map((e) => e.type), ["network_offline"]);

    const path = systemEventsFilePath(dir.dir);
    assert.ok(existsSync(path));
    const saved = JSON.parse(readFileSync(path, "utf8")) as {
      version: number;
      updatedAt: string;
      latest: SystemSnapshot;
      events: Array<{ type: string }>;
    };
    assert.equal(saved.version, 1);
    assert.equal(saved.latest.locked, true);
    assert.equal(saved.latest.networkUp, false);
    assert.deepEqual(saved.events.map((e) => e.type), ["network_offline", "lock"], "新事件在前");
    assert.ok(!Number.isNaN(Date.parse(saved.updatedAt)));

    // 重启（新实例同 dotDir）能读回历史事件与基线
    const restarted = createSystemEventMonitor({
      dotDir: dir.dir,
      queryRunner: async () => JSON.stringify({ ...BASE, locked: true, networkUp: false }),
      intervalMs: 60_000,
    });
    const listed = restarted.list();
    assert.deepEqual(listed.events.map((e) => e.type), ["network_offline", "lock"]);
    assert.equal(listed.latest?.locked, true);
    const same = await restarted.tick(true);
    assert.deepEqual(same.events, [], "重启后同一快照不重复报事件");

    // list 排序与 limit 截断
    assert.equal(restarted.list(1).events.length, 1);
    assert.equal(restarted.list(1).events[0]?.type, "network_offline");
    assert.equal(restarted.list(999).events.length, 2);
    assert.equal(restarted.list(0).events.length, 1, "limit 夹到 1");

    // queryRunner 抛错不外抛，返回 error
    const failing = createSystemEventMonitor({
      dotDir: join(dir.dir, "failing"),
      queryRunner: async () => {
        throw new Error("powershell 挂了");
      },
    });
    const failed = await failing.tick(true);
    assert.equal(failed.ran, true);
    assert.deepEqual(failed.events, []);
    assert.match(failed.error ?? "", /powershell 挂了/);
    assert.deepEqual(failing.list().events, []);

    // HTTP：GET 200，其他方法 405
    const http = await handleSystemEventsHttp({ method: "GET", query: new URLSearchParams({ limit: "1" }), dotDir: dir.dir });
    assert.equal(http.status, 200);
    const body = http.body as { ok: boolean; events: unknown[]; latest: unknown };
    assert.equal(body.ok, true);
    assert.equal(body.events.length, 1);
    const notAllowed = await handleSystemEventsHttp({ method: "POST", query: new URLSearchParams(), dotDir: dir.dir });
    assert.equal(notAllowed.status, 405);
  } finally {
    dir.cleanup();
  }
});
