/**
 * src/proactive/system-events.ts —— 系统事件采集与订阅（TING-6）。
 *
 * 本机只读快照（PowerShell：OpenInputDesktop 判锁屏、Win32_Battery 判电源/电量、
 * Get-NetAdapter 判网络）→ 纯函数边沿检测（带低电迟滞防刷屏）→ 周期 monitor
 * 持久化到 <dotDir>/state/system-events.json（重启不丢）→ HTTP 查询函数。
 *
 * 单测一律注入假快照/假 queryRunner，不真改锁屏/断网，不跑真实系统查询。
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

export interface SystemSnapshot {
  locked: boolean;
  onAc: boolean;
  batteryPercent: number | null;
  networkUp: boolean;
}

export type SystemEventType =
  | "lock"
  | "unlock"
  | "power_ac"
  | "power_battery"
  | "battery_low"
  | "network_online"
  | "network_offline";

export interface SystemEvent {
  type: SystemEventType;
  at: string;
  detail: string;
}

export const SAFE_SYSTEM_SNAPSHOT: SystemSnapshot = {
  locked: false,
  onAc: true,
  batteryPercent: null,
  networkUp: true,
};

export const DEFAULT_SYSTEM_EVENT_INTERVAL_MS = 60_000;
export const DEFAULT_BATTERY_LOW_PCT = 20;
export const MAX_SYSTEM_EVENTS = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 生成只读 PowerShell 快照脚本（固定文本，不拼任何用户输入）。 */
export function buildSystemSnapshotScript(): string {
  return [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$ErrorActionPreference = 'SilentlyContinue'",
    "Add-Type -TypeDefinition @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class DotDesktopProbe {",
    "  [DllImport(\"user32.dll\", SetLastError = true)]",
    "  private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);",
    "  [DllImport(\"user32.dll\", SetLastError = true)]",
    "  private static extern bool CloseDesktop(IntPtr hDesktop);",
    "  public static bool IsLocked() {",
    "    IntPtr h = OpenInputDesktop(0, false, 0x0001);",
    "    if (h == IntPtr.Zero) { return true; }",
    "    CloseDesktop(h);",
    "    return false;",
    "  }",
    "}",
    "'@",
    "$locked = $false",
    "try { $locked = [DotDesktopProbe]::IsLocked() } catch { $locked = $false }",
    "$battery = Get-CimInstance -ClassName Win32_Battery | Select-Object -First 1",
    "$batteryPercent = $null",
    "$onAc = $true",
    "if ($null -ne $battery) {",
    "  $onAc = -not ($battery.BatteryStatus -eq 1)",
    "  if ($null -ne $battery.EstimatedChargeRemaining) {",
    "    $pct = [int][math]::Round([double]$battery.EstimatedChargeRemaining)",
    "    if ($pct -lt 0) { $pct = 0 }",
    "    if ($pct -gt 100) { $pct = 100 }",
    "    $batteryPercent = $pct",
    "  }",
    "}",
    "$networkUp = $true",
    "try {",
    "  $upCount = @(Get-NetAdapter -ErrorAction Stop | Where-Object { $_.Status -eq 'Up' }).Count",
    "  $networkUp = $upCount -gt 0",
    "} catch { $networkUp = $true }",
    "$snapshot = [ordered]@{",
    "  locked = [bool]$locked",
    "  onAc = [bool]$onAc",
    "  batteryPercent = $batteryPercent",
    "  networkUp = [bool]$networkUp",
    "}",
    "$snapshot | ConvertTo-Json -Compress",
  ].join("\n");
}

function toBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return fallback;
  }
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (text === "true" || text === "1" || text === "yes") return true;
    if (text === "false" || text === "0" || text === "no") return false;
  }
  return fallback;
}

function toBatteryPercent(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function snapshotFromRecord(obj: Record<string, unknown>): SystemSnapshot {
  return {
    locked: toBool(obj["locked"], SAFE_SYSTEM_SNAPSHOT.locked),
    onAc: toBool(obj["onAc"], SAFE_SYSTEM_SNAPSHOT.onAc),
    batteryPercent: toBatteryPercent(obj["batteryPercent"]),
    networkUp: toBool(obj["networkUp"], SAFE_SYSTEM_SNAPSHOT.networkUp),
  };
}

/** 解析 PowerShell 输出（允许单对象或包一层数组）；字段缺失/非法/坏 JSON 给安全默认。 */
export function parseSystemSnapshotJson(raw: string): SystemSnapshot {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") return { ...SAFE_SYSTEM_SNAPSHOT };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ...SAFE_SYSTEM_SNAPSHOT };
  }
  const obj = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!isRecord(obj)) return { ...SAFE_SYSTEM_SNAPSHOT };
  return snapshotFromRecord(obj);
}

/**
 * 纯函数边沿检测：prev=null 只建基线不产事件。
 * 电池低电用边沿迟滞：只有从「高于阈值」跌到「≤阈值」才报一次；
 * 已在低位（19→19、19→18）不重复报；回升（18→21）不报恢复也不误报。
 */
export function diffSystemEvents(
  prev: SystemSnapshot | null,
  next: SystemSnapshot,
  nowMs?: number,
  opts?: { batteryLowPct?: number; nowIso?: string },
): SystemEvent[] {
  if (prev === null) return [];
  const at = opts?.nowIso ?? new Date(nowMs ?? Date.now()).toISOString();
  const threshold = opts?.batteryLowPct ?? DEFAULT_BATTERY_LOW_PCT;
  const events: SystemEvent[] = [];
  pushSystemLockEvents(events, prev.locked, next.locked, at);
  pushSystemPowerEvents(events, prev, next, at);
  pushSystemNetworkEvents(events, prev.networkUp, next.networkUp, at);
  pushSystemBatteryLowEvent(events, prev.batteryPercent, next.batteryPercent, threshold, at);
  return events;
}

export function systemEventsFilePath(dotDir: string): string {
  return join(dotDir, "state", "system-events.json");
}

interface PersistedMonitorState {
  version: 1;
  updatedAt: string | null;
  latest: SystemSnapshot | null;
  events: SystemEvent[];
}

const EVENT_TYPES: readonly SystemEventType[] = [
  "lock",
  "unlock",
  "power_ac",
  "power_battery",
  "battery_low",
  "network_online",
  "network_offline",
];

function normalizeEvent(raw: unknown): SystemEvent | null {
  if (!isRecord(raw)) return null;
  const type = raw["type"];
  if (typeof type !== "string" || !(EVENT_TYPES as readonly string[]).includes(type)) return null;
  const at = typeof raw["at"] === "string" && raw["at"] !== "" ? raw["at"] : new Date(0).toISOString();
  const detail = typeof raw["detail"] === "string" ? raw["detail"] : "";
  return { type: type as SystemEventType, at, detail };
}

function loadMonitorState(path: string): PersistedMonitorState {
  const empty: PersistedMonitorState = { version: 1, updatedAt: null, latest: null, events: [] };
  if (!existsSync(path)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isRecord(parsed)) return empty;
    const events = Array.isArray(parsed["events"])
      ? parsed["events"].map(normalizeEvent).filter((e): e is SystemEvent => e !== null).slice(0, MAX_SYSTEM_EVENTS)
      : [];
    return {
      version: 1,
      updatedAt: typeof parsed["updatedAt"] === "string" ? parsed["updatedAt"] : null,
      latest: isRecord(parsed["latest"]) ? snapshotFromRecord(parsed["latest"]) : null,
      events,
    };
  } catch {
    return empty;
  }
}

function writeStateAtomic(path: string, state: PersistedMonitorState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  renameSync(tmp, path);
}

const execFileAsync = promisify(execFile);

async function defaultQueryRunner(): Promise<string> {
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", buildSystemSnapshotScript()],
    { windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 },
  );
  return String(stdout);
}

export interface SystemEventMonitorOptions {
  dotDir: string;
  /** 测试注入假快照来源；默认跑只读 PowerShell 脚本。 */
  queryRunner?: () => Promise<string>;
  intervalMs?: number;
  batteryLowPct?: number;
  /** 测试可注入时钟（毫秒）。 */
  now?: () => number;
}

export interface SystemEventTickResult {
  ran: boolean;
  events: SystemEvent[];
  error?: string;
}

export interface SystemEventListResult {
  events: SystemEvent[];
  latest: SystemSnapshot | null;
  updatedAt: string | null;
}

export interface SystemEventMonitor {
  tick(force?: boolean): Promise<SystemEventTickResult>;
  list(limit?: number): SystemEventListResult;
}

function clampLimit(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return 50;
  return Math.max(1, Math.min(MAX_SYSTEM_EVENTS, Math.floor(raw)));
}

export function createSystemEventMonitor(input: SystemEventMonitorOptions): SystemEventMonitor {
  const dotDir = resolve(input.dotDir);
  const filePath = systemEventsFilePath(dotDir);
  const intervalMs = input.intervalMs ?? DEFAULT_SYSTEM_EVENT_INTERVAL_MS;
  const batteryLowPct = input.batteryLowPct ?? DEFAULT_BATTERY_LOW_PCT;
  const queryRunner = input.queryRunner ?? defaultQueryRunner;
  const now = input.now ?? (() => Date.now());

  const loaded = loadMonitorState(filePath);
  let latest: SystemSnapshot | null = loaded.latest;
  let updatedAt: string | null = loaded.updatedAt;
  let events: SystemEvent[] = loaded.events;
  let lastSampleMs: number | null = loaded.updatedAt === null ? null : Date.parse(loaded.updatedAt);
  if (lastSampleMs !== null && !Number.isFinite(lastSampleMs)) lastSampleMs = null;
  let chain: Promise<void> = Promise.resolve();

  function persist(): void {
    writeStateAtomic(filePath, { version: 1, updatedAt, latest, events });
  }

  async function runTick(force: boolean): Promise<SystemEventTickResult> {
    const nowMs = now();
    if (!force && lastSampleMs !== null && nowMs - lastSampleMs < intervalMs) {
      return { ran: false, events: [] };
    }
    lastSampleMs = nowMs;
    try {
      const raw = await queryRunner();
      const snapshot = parseSystemSnapshotJson(raw);
      const at = new Date(nowMs).toISOString();
      const fresh = diffSystemEvents(latest, snapshot, nowMs, { batteryLowPct, nowIso: at });
      latest = snapshot;
      updatedAt = at;
      if (fresh.length > 0) {
        events = [...fresh.slice().reverse(), ...events].slice(0, MAX_SYSTEM_EVENTS);
      }
      persist();
      return { ran: true, events: fresh };
    } catch (err) {
      return { ran: true, events: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  return {
    tick(force = false) {
      const run = chain.then(() => runTick(force));
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    list(limit = 50) {
      const n = clampLimit(limit);
      return { events: events.slice(0, n), latest, updatedAt };
    },
  };
}

const monitors = new Map<string, SystemEventMonitor>();

/** 按规范化 dotDir 缓存的单例 monitor（HTTP 查询与后台采集共用）。 */
export function getSystemEventMonitor(input: SystemEventMonitorOptions): SystemEventMonitor {
  const key = resolve(input.dotDir);
  const existing = monitors.get(key);
  if (existing !== undefined) return existing;
  const created = createSystemEventMonitor(input);
  monitors.set(key, created);
  return created;
}

export function resetSystemEventMonitorCache(): void {
  monitors.clear();
}

export async function handleSystemEventsHttp(input: {
  method: string;
  query: URLSearchParams;
  dotDir: string;
}): Promise<{ status: number; body: unknown }> {
  const method = (input.method ?? "").toUpperCase();
  if (method !== "GET") {
    return { status: 405, body: { ok: false, error: "method_not_allowed" } };
  }
  const rawLimit = input.query.get("limit");
  const parsed = rawLimit === null || rawLimit.trim() === "" ? undefined : Number(rawLimit);
  const monitor = getSystemEventMonitor({ dotDir: input.dotDir });
  const listed = monitor.list(parsed === undefined || !Number.isFinite(parsed) ? undefined : parsed);
  return { status: 200, body: { ok: true, ...listed } };
}

function pushSystemLockEvents(events: SystemEvent[], prevLocked: boolean, nextLocked: boolean, at: string): void {
  if (!prevLocked && nextLocked) events.push({ type: "lock", at, detail: "电脑已锁屏" });
  if (prevLocked && !nextLocked) events.push({ type: "unlock", at, detail: "电脑已解锁" });
}

function pushSystemPowerEvents(events: SystemEvent[], prev: SystemSnapshot, next: SystemSnapshot, at: string): void {
  if (prev.onAc && !next.onAc) {
    events.push({
      type: "power_battery",
      at,
      detail: `已切到电池供电${next.batteryPercent !== null ? `（电量 ${next.batteryPercent}%）` : ""}`,
    });
  }
  if (!prev.onAc && next.onAc) events.push({ type: "power_ac", at, detail: "已接通电源" });
}

function pushSystemNetworkEvents(events: SystemEvent[], prevUp: boolean, nextUp: boolean, at: string): void {
  if (prevUp && !nextUp) events.push({ type: "network_offline", at, detail: "网络已断开" });
  if (!prevUp && nextUp) events.push({ type: "network_online", at, detail: "网络已恢复在线" });
}

function pushSystemBatteryLowEvent(
  events: SystemEvent[],
  prevPct: number | null,
  nextPct: number | null,
  threshold: number,
  at: string,
): void {
  if (prevPct === null || nextPct === null) return;
  if (!(prevPct > threshold && nextPct <= threshold)) return;
  events.push({
    type: "battery_low",
    at,
    detail: `电量低：${nextPct}%（阈值 ${threshold}%）`,
  });
}

