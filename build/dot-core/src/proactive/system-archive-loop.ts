/**
 * src/proactive/system-archive-loop.ts —— 网关主份的系统事件采集与每日记忆归档循环。
 *
 * 只放 TING-6（系统事件快照/边沿采集）和 DONG-6（每天最多一次的 runAutoArchive 跨项目/老任务归档）。
 * 语音播报不在这里跑，避免网关和 8799 桥两个进程各播一遍（语音播报宿主在 bridge/voice-announce-host.ts）。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DotCoreConfig } from "../config.ts";
import { runAutoArchive } from "../memory/privacy.ts";
import { getSystemEventMonitor } from "./system-events.ts";

export interface SystemArchiveLoopDeps {
  dotDir: string;
  config: Pick<DotCoreConfig, "system_events">;
  log: (level: "info" | "warn" | "error", message: string) => void;
  now?: () => number;
  intervalMs?: number;
  /** 测试可注入假 tick/归档函数；生产缺省走真实模块。 */
  tickMonitor?: (force?: boolean) => Promise<unknown>;
  runArchive?: (dotDir: string) => Promise<{ archivedProjects: number; archivedOldTasks: number }>;
}

export interface SystemArchiveLoop {
  tick(): Promise<void>;
  stop(): void;
}

function localDayKey(nowMs: number): string {
  const d = new Date(nowMs);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function readLastArchiveDay(statePath: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as { lastDay?: unknown };
    return typeof parsed.lastDay === "string" ? parsed.lastDay : null;
  } catch {
    return null;
  }
}

function writeLastArchiveDay(statePath: string, day: string): void {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify({ lastDay: day })}\n`, "utf8");
}

export function createSystemArchiveLoop(deps: SystemArchiveLoopDeps): SystemArchiveLoop {
  const now = deps.now ?? (() => Date.now());
  const archiveStatePath = join(deps.dotDir, "state", "memory-auto-archive.json");
  const defaultMonitor = getSystemEventMonitor({
    dotDir: deps.dotDir,
    intervalMs: deps.config.system_events.interval_ms,
    batteryLowPct: deps.config.system_events.battery_low_pct,
  });
  const tickMonitor = deps.tickMonitor ?? ((force?: boolean) => defaultMonitor.tick(force));
  const runArchive = deps.runArchive ?? ((dotDir: string) => runAutoArchive({ dotDir }));

  async function tickMonitorSafe(): Promise<void> {
    if (deps.config.system_events.enabled === false) return;
    try {
      const res = (await tickMonitor()) as { events?: unknown[] } | undefined;
      const count = Array.isArray(res?.events) ? res.events.length : 0;
      if (count > 0) deps.log("info", `系统事件采集：本轮记录 ${count} 条状态边沿`);
    } catch (err) {
      deps.log("warn", `系统事件采集失败（不影响主流程）：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function tickArchiveSafe(): Promise<void> {
    const day = localDayKey(now());
    if (readLastArchiveDay(archiveStatePath) === day) return;
    try {
      const out = await runArchive(deps.dotDir);
      writeLastArchiveDay(archiveStatePath, day);
      if (out.archivedProjects > 0 || out.archivedOldTasks > 0) {
        deps.log("info", `记忆每日自动归档：跨项目归档 ${out.archivedProjects} 条、老任务归档 ${out.archivedOldTasks} 条`);
      }
    } catch (err) {
      deps.log("warn", `记忆每日自动归档失败（明日再试）：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let inFlight = false;
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      await tickMonitorSafe();
      await tickArchiveSafe();
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, deps.intervalMs ?? Math.max(10_000, deps.config.system_events.interval_ms || 60_000));
  timer.unref();
  return {
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
