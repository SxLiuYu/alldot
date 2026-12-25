import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSystemArchiveLoop } from "./system-archive-loop.ts";

test("createSystemArchiveLoop：归档同日幂等、stop 后不再跑、enabled=false 不采系统事件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-sal-"));
  const logs: string[] = [];
  let monitorCalls = 0;
  let archiveCalls = 0;
  const baseMs = Date.parse("2026-12-25T10:00:00Z");
  const loop = createSystemArchiveLoop({
    dotDir: dir,
    config: { system_events: { enabled: true, interval_ms: 60_000, battery_low_pct: 20 } },
    log: (_level, msg) => logs.push(msg),
    now: () => baseMs,
    intervalMs: 3_600_000,
    tickMonitor: async () => {
      monitorCalls += 1;
      return { events: [] };
    },
    runArchive: async () => {
      archiveCalls += 1;
      return { archivedProjects: 2, archivedOldTasks: 1 };
    },
  });
  try {
    await loop.tick();
    await loop.tick();
    assert.equal(monitorCalls, 2, "系统事件每轮按 monitor 自身限频判定");
    assert.equal(archiveCalls, 1, "同日第二次 tick 不重复归档");
    const state = JSON.parse(readFileSync(join(dir, "state", "memory-auto-archive.json"), "utf8")) as { lastDay: string };
    assert.equal(state.lastDay, "2026-12-25");
    assert.ok(logs.some((l) => l.includes("跨项目归档 2 条")));
  } finally {
    loop.stop();
  }
  await loop.tick();
  assert.equal(monitorCalls, 2, "stop 后 tick 为 no-op");

  let disabledMonitorCalls = 0;
  const loop2 = createSystemArchiveLoop({
    dotDir: join(dir, "second"),
    config: { system_events: { enabled: false, interval_ms: 60_000, battery_low_pct: 20 } },
    log: () => {},
    now: () => baseMs,
    tickMonitor: async () => {
      disabledMonitorCalls += 1;
    },
    runArchive: async () => ({ archivedProjects: 0, archivedOldTasks: 0 }),
  });
  try {
    await loop2.tick();
    assert.equal(disabledMonitorCalls, 0, "system_events.enabled=false 时不采集");
  } finally {
    loop2.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
