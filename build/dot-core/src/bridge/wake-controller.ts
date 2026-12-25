/**
 * src/bridge/wake-controller.ts —— 离线唤醒监听子进程的控制器（ZAI-6）。
 *
 * 职责：
 * - 配置持久化 <dotDir>/state/voice-wake.json（默认关闭，隐私友好）；
 * - 用 build/tools/wake-listener.py 起本机离线监听子进程（stdout JSON 行：ready / transcript / error / heartbeat）；
 * - 把转写文本喂给 wake-session 状态机，事件放有界 ring（最近 100 条）；
 * - 子进程崩了最多自动重启 2 次（1s / 3s 退避），不无限 fork；
 * - 给 /api/voice/wake/* 提供纯路由函数 handleWakeHttp。
 *
 * 子进程只负责听音转文字；唤醒词/打断词判断统一在 TS（wake-session）里做。
 */

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { guardChildStreams } from "../runtime/child-streams.ts";
import { createWakeSession, type WakeEvent } from "./wake-session.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
/** build/dot-core/src/bridge → build/tools/wake-listener.py */
const DEFAULT_HELPER = resolve(HERE, "../../../tools/wake-listener.py");
const DEFAULT_PYTHON = process.env.CHARLIE_VOICE_PYTHON || process.env.ALLDOT_VOICE_PYTHON || "python";
const DEFAULT_RESTART_DELAYS_MS = [1000, 3000];
const MAX_EVENTS = 100;
const MAX_ERROR_CHARS = 500;

export interface WakeStatus {
  enabled: boolean;
  running: boolean;
  state: string;
  bargeInEnabled: boolean;
  lastTranscript: string;
  error: string | null;
  seq: number;
}

interface WakeConfig {
  enabled: boolean;
  bargeInEnabled: boolean;
}

export interface WakeControllerOptions {
  dotDir: string;
  spawnImpl?: typeof import("node:child_process").spawn;
  python?: string;
  helperPath?: string;
  sessionFactory?: typeof createWakeSession;
  /** 构造时若配置 enabled=true 是否立即起子进程；默认 false（上线后由主会话显式调 setConfig）。 */
  autoStart?: boolean;
  /** 自动重启退避（毫秒）；默认 [1000, 3000]，最多重启 length 次。测试注入短值。 */
  restartDelaysMs?: number[];
  /** stop() 等子进程 close 的最长时间；默认 2000ms，超时 kill。 */
  stopTimeoutMs?: number;
  now?: () => number;
}

export interface WakeController {
  getStatus(): WakeStatus;
  setConfig(input: { enabled?: boolean; bargeInEnabled?: boolean }): Promise<WakeStatus>;
  getEvents(sinceSeq?: number): { events: WakeEvent[]; seq: number; running: boolean; state: string };
  notifyTts(state: "start" | "end"): void;
  stop(): Promise<void>;
}

function configPathOf(dotDir: string): string {
  return join(dotDir, "state", "voice-wake.json");
}

function loadConfig(path: string): WakeConfig {
  const def: WakeConfig = { enabled: false, bargeInEnabled: true };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return {
      enabled: typeof raw["enabled"] === "boolean" ? raw["enabled"] : def.enabled,
      bargeInEnabled: typeof raw["bargeInEnabled"] === "boolean" ? raw["bargeInEnabled"] : def.bargeInEnabled,
    };
  } catch {
    return def;
  }
}

function saveConfig(path: string, cfg: WakeConfig): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(cfg), "utf8");
    renameSync(tmp, path);
  } catch {
    /* 写盘失败不炸服务：内存配置仍生效 */
  }
}

export function createWakeController(opts: WakeControllerOptions): WakeController {
  const cfgPath = configPathOf(opts.dotDir);
  const spawnImpl = opts.spawnImpl ?? nodeSpawn;
  const python = opts.python ?? DEFAULT_PYTHON;
  const helperPath = opts.helperPath ?? DEFAULT_HELPER;
  const restartDelays = opts.restartDelaysMs ?? DEFAULT_RESTART_DELAYS_MS;
  const stopTimeoutMs = opts.stopTimeoutMs ?? 2000;
  const now = opts.now ?? (() => Date.now());

  const config: WakeConfig = loadConfig(cfgPath);
  const session = (opts.sessionFactory ?? createWakeSession)({ bargeInEnabled: config.bargeInEnabled });

  const ring: WakeEvent[] = [];
  let lastTranscript = "";
  let error: string | null = null;
  let lastSeq = 0;
  let stderrTail = "";

  let child: ChildProcess | null = null;
  let running = false;
  let stopping = false;
  let stopPromise: Promise<void> | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let restartCount = 0;

  function getStatus(): WakeStatus {
    return {
      enabled: config.enabled,
      running,
      state: session.getState(),
      bargeInEnabled: config.bargeInEnabled,
      lastTranscript,
      error,
      seq: lastSeq,
    };
  }

  function pushEvents(events: WakeEvent[]): void {
    for (const ev of events) {
      ring.push(ev);
      if (ev.seq > lastSeq) lastSeq = ev.seq;
    }
    if (ring.length > MAX_EVENTS) ring.splice(0, ring.length - MAX_EVENTS);
  }

  function handleLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const type = msg["type"];
    if (type === "transcript") {
      const text = typeof msg["text"] === "string" ? msg["text"] : "";
      if (text.trim() === "") return;
      lastTranscript = text;
      pushEvents(session.onTranscript(text, now()));
      return;
    }
    if (type === "error") {
      const detail = typeof msg["error"] === "string" ? msg["error"] : "helper_error";
      error = detail.slice(0, MAX_ERROR_CHARS);
      return;
    }
    if (type === "ready") {
      error = null;
      return;
    }
    // heartbeat 等其它类型忽略
  }

  function clearRestartTimer(): void {
    if (restartTimer !== null) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function scheduleRestart(): void {
    if (stopping || !config.enabled) return;
    if (restartCount >= restartDelays.length) return; // 重试次数用完：放弃，不无限 fork
    const delay = restartDelays[restartCount] ?? restartDelays[restartDelays.length - 1] ?? 1000;
    restartCount += 1;
    clearRestartTimer();
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (!stopping && config.enabled && !running && child === null) startChild();
    }, delay);
    // 别让退避定时器拖着进程不退出（unref 在 fake timer / 无此方法时忽略）
    (restartTimer as { unref?: () => void }).unref?.();
  }

  function startChild(): void {
    if (child !== null || running) return;
    let spawned: ChildProcess;
    try {
      spawned = spawnImpl(python, ["-I", helperPath], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env },
      });
    } catch (err) {
      running = false;
      error = `spawn_failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, MAX_ERROR_CHARS);
      scheduleRestart();
      return;
    }
    child = spawned;
    running = true;
    error = null;
    stderrTail = "";
    let outBuf = "";
    let exitHandled = false;

    const onDead = (detail: string): void => {
      if (exitHandled) return;
      exitHandled = true;
      if (child !== spawned) return;
      child = null;
      running = false;
      if (stopping) return;
      error = detail.slice(0, MAX_ERROR_CHARS);
      scheduleRestart();
    };

    try {
      guardChildStreams(spawned);
    } catch {
      /* 假子进程/特殊实现没有完整流也不影响主流程 */
    }
    spawned.stdout?.on("data", (d: unknown) => {
      if (child !== spawned) return;
      outBuf += String(d);
      for (;;) {
        const nl = outBuf.indexOf("\n");
        if (nl < 0) break;
        const line = outBuf.slice(0, nl);
        outBuf = outBuf.slice(nl + 1);
        handleLine(line);
      }
    });
    // stderr 必须挂 data 监听：否则管道写满阻塞子进程。只留最后 500 字符做诊断，不打印。
    spawned.stderr?.on("data", (d: unknown) => {
      stderrTail = (stderrTail + String(d)).slice(-MAX_ERROR_CHARS);
    });
    spawned.on("error", (err: Error) => {
      onDead(`spawn_failed: ${err.message}`);
    });
    spawned.on("close", (code: number | null) => {
      const tail = stderrTail.trim();
      onDead(`listener_exited:${code}${tail === "" ? "" : ` (${tail})`}`);
    });
  }

  function stopChild(): Promise<void> {
    if (stopPromise !== null) return stopPromise;
    clearRestartTimer();
    const current = child;
    if (current === null) {
      running = false;
      return Promise.resolve();
    }
    stopping = true;
    stopPromise = new Promise<void>((resolveStop) => {
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        if (child === current) {
          child = null;
          running = false;
        }
        stopping = false;
        stopPromise = null;
        resolveStop();
      };
      const killTimer = setTimeout(() => {
        try {
          current.kill();
        } catch {
          /* 已退出 */
        }
        finish();
      }, stopTimeoutMs);
      (killTimer as { unref?: () => void }).unref?.();
      current.once("close", finish);
      if (current.exitCode !== null) {
        finish();
        return;
      }
      try {
        current.stdin?.write(`${JSON.stringify({ cmd: "stop" })}\n`);
        current.stdin?.end();
      } catch {
        /* stdin 已关：等 close/kill 兜底 */
      }
    });
    return stopPromise;
  }

  async function setConfig(input: { enabled?: boolean; bargeInEnabled?: boolean }): Promise<WakeStatus> {
    let changed = applyWakeEnabledPatch(config, input);
    if (input.enabled === true) restartCount = 0;
    if (applyWakeBargeInPatch(config, input)) {
      session.setBargeInEnabled(config.bargeInEnabled);
      changed = true;
    }
    if (changed) saveConfig(cfgPath, config);
    await syncWakeChildState(config, {
      running,
      hasChild: child !== null,
      stopping,
      stopPending: stopPromise !== null,
      startChild,
      stopChild,
    });
    return getStatus();
  }

  function getEvents(sinceSeq = 0): { events: WakeEvent[]; seq: number; running: boolean; state: string } {
    const since = Number.isFinite(sinceSeq) ? sinceSeq : 0;
    return {
      events: ring.filter((e) => e.seq > since),
      seq: lastSeq,
      running,
      state: session.getState(),
    };
  }

  function notifyTts(state: "start" | "end"): void {
    if (state === "start") session.onTtsStart();
    else session.onTtsEnd();
  }

  async function stop(): Promise<void> {
    clearRestartTimer();
    await stopChild();
    clearRestartTimer();
  }

  if (opts.autoStart === true && config.enabled) startChild();

  return { getStatus, setConfig, getEvents, notifyTts, stop };
}

export async function handleWakeHttp(input: {
  method: string;
  sub: string;
  query: URLSearchParams;
  body: unknown;
  controller: WakeController;
}): Promise<{ status: number; body: unknown }> {
  const { method, sub, query, body, controller } = input;
  if (sub === "/status") {
    if (method !== "GET") return wakeMethodNotAllowed();
    return { status: 200, body: controller.getStatus() };
  }
  if (sub === "/config") return await handleWakeConfigHttp(method, body, controller);
  if (sub === "/events") return handleWakeEventsHttp(method, query, controller);
  return { status: 404, body: { ok: false, error: "not_found" } };
}

function wakeMethodNotAllowed(): { status: number; body: unknown } {
  return { status: 405, body: { ok: false, error: "method_not_allowed" } };
}

function applyWakeEnabledPatch(config: WakeConfig, input: { enabled?: boolean }): boolean {
  if (typeof input.enabled !== "boolean" || input.enabled === config.enabled) return false;
  config.enabled = input.enabled;
  return true;
}

function applyWakeBargeInPatch(config: WakeConfig, input: { bargeInEnabled?: boolean }): boolean {
  if (typeof input.bargeInEnabled !== "boolean" || input.bargeInEnabled === config.bargeInEnabled) return false;
  config.bargeInEnabled = input.bargeInEnabled;
  return true;
}

interface WakeChildSyncState {
  running: boolean;
  hasChild: boolean;
  stopping: boolean;
  stopPending: boolean;
  startChild: () => void;
  stopChild: () => Promise<void>;
}

async function syncWakeChildState(config: WakeConfig, s: WakeChildSyncState): Promise<void> {
  if (config.enabled) {
    if (!s.running && !s.hasChild && !s.stopping) s.startChild();
    return;
  }
  if (s.hasChild || s.running || s.stopPending) await s.stopChild();
}

function parseWakeConfigRecord(body: unknown): Record<string, unknown> | null {
  if (body !== null && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  return null;
}

function pickWakeConfigFields(rec: Record<string, unknown>): { cfg: { enabled?: boolean; bargeInEnabled?: boolean }; badField?: string } {
  const cfg: { enabled?: boolean; bargeInEnabled?: boolean } = {};
  for (const key of ["enabled", "bargeInEnabled"] as const) {
    const value = rec[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") return { cfg, badField: key };
    cfg[key] = value;
  }
  return { cfg };
}

async function handleWakeConfigHttp(
  method: string,
  body: unknown,
  controller: WakeController,
): Promise<{ status: number; body: unknown }> {
  if (method !== "POST") return wakeMethodNotAllowed();
  const rec = parseWakeConfigRecord(body);
  if (rec === null) return { status: 400, body: { ok: false, error: "invalid_config" } };
  const picked = pickWakeConfigFields(rec);
  if (picked.badField !== undefined) {
    return { status: 400, body: { ok: false, error: "invalid_config", field: picked.badField } };
  }
  try {
    const status = await controller.setConfig(picked.cfg);
    return { status: 200, body: { ok: true, status } };
  } catch (err) {
    return {
      status: 500,
      body: {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        status: controller.getStatus(),
      },
    };
  }
}

function handleWakeEventsHttp(
  method: string,
  query: URLSearchParams,
  controller: WakeController,
): { status: number; body: unknown } {
  if (method !== "GET") return wakeMethodNotAllowed();
  const rawSince = Number(query.get("since") ?? "0");
  const since = Number.isFinite(rawSince) && rawSince > 0 ? Math.floor(rawSince) : 0;
  return {
    status: 200,
    body: { ...controller.getEvents(since), status: controller.getStatus() },
  };
}

