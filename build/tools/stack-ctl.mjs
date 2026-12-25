#!/usr/bin/env node
/** 统一常驻组件启动/探活/退避/停止。只使用 Node 标准库。 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

function parseArgs(argv) {
  const out = { command: argv[0] ?? "status", config: null, json: false };
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === "--config") out.config = argv[++i];
    else if (argv[i] === "--json") out.json = true;
  }
  if (!out.config) out.config = process.env.CHARLIE_STACK_CONFIG || join(ROOT, "build", "tools", "stack.json");
  out.config = resolve(out.config);
  return out;
}

export function loadConfig(path) {
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const expand = (value) => {
    if (typeof value === "string") {
      return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name, fallback) => process.env[name] ?? fallback ?? "");
    }
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
    return value;
  };
  const raw = expand(parsed);
  const base = dirname(path);
  const runtimeDir = resolve(base, raw.runtimeDir ?? join(tmpdir(), "charlie-stack"));
  const components = Array.isArray(raw.components)
    ? Object.fromEntries(raw.components.map((c) => [c.name, c]))
    : raw.components ?? {};
  return { ...raw, runtimeDir, components };
}

function paths(config) {
  return {
    pid: join(config.runtimeDir, "stack.pid"),
    state: join(config.runtimeDir, "stack.json"),
    logs: join(config.runtimeDir, "logs"),
  };
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readJson(path, fallback = null) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  writeFileSync(path, JSON.stringify(value, null, 2));
  try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// 钩子由 superviseWithShutdown/stop 的 hooks.onKill 注入，生产环境走默认实现。
export function describeKillGroup(pid, signal, platform = process.platform) {
  if (pid === null || pid === undefined) return null;
  if (platform === "win32") return { command: "taskkill", args: ["/PID", String(pid), "/T", "/F"] };
  return { command: "process.kill", args: [-pid, signal], fallbackArgs: [pid, signal], signal };
}

function killGroup(pid, signal) {
  if (pid === null || pid === undefined) return;
  if (!alive(pid)) return;
  const action = describeKillGroup(pid, signal);
  if (action.command === "taskkill") {
    try { spawn(action.command, action.args, { stdio: "ignore", windowsHide: true }); } catch { /* ignore */ }
    return;
  }
  try { process.kill(...action.args); } catch { try { process.kill(...action.fallbackArgs); } catch { /* gone */ } }
}

async function probe(url, timeoutMs = 1200) {
  if (!url) return { healthy: true, detail: "no healthUrl" };
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return { healthy: response.ok, detail: `HTTP ${response.status}` };
  } catch (error) {
    return { healthy: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

function componentList(config) {
  return Object.entries(config.components).map(([name, value]) => ({ name, ...value }));
}

export function supervise(configPath) {
  return superviseWithShutdown(configPath);
}

/** 可注入 shutdown 与 kill 观察器的 supervise，供测试直接驱动关停路径。 */
export async function superviseWithShutdown(configPath, hooks = {}) {
  const config = loadConfig(configPath);
  const p = paths(config);
  mkdirSync(p.logs, { recursive: true });
  const startedAt = new Date().toISOString();
  let stopping = false;
  const states = new Map();
  for (const component of componentList(config)) {
    states.set(component.name, {
      name: component.name, pid: null, healthy: false, restarts: 0, failures: 0,
      nextStartAt: 0, startedAt: null, lastError: null, health: "pending",
    });
  }

  const snapshot = () => ({
    schema: 1,
    supervisorPid: process.pid,
    startedAt,
    updatedAt: new Date().toISOString(),
    stopping,
    components: [...states.values()].map((state) => ({ ...state })),
  });
  const persist = () => writeJson(p.state, snapshot());
  persist();

  function stopChild(state, signal = "SIGTERM") {
    if (state.pid === null || state.pid === undefined || !alive(state.pid)) return;
    killGroup(state.pid, signal);
    hooks.onKill?.(describeKillGroup(state.pid, signal), state.pid);
  }

  function startComponent(component, state) {
    const command = component.command;
    if (!command) {
      state.lastError = "missing command";
      state.nextStartAt = Date.now() + 5000;
      return;
    }
    const args = Array.isArray(component.args) ? component.args.map(String) : [];
    const cwd = component.cwd ? resolve(ROOT, component.cwd) : ROOT;
    const logPath = join(p.logs, `${component.name}.log`);
    const fd = openSync(logPath, "a");
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, ...(component.env ?? {}) },
        stdio: ["ignore", fd, fd],
        windowsHide: true,
        shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(command),
      });
    } catch (error) {
      closeSync(fd);
      state.lastError = error instanceof Error ? error.message : String(error);
      state.failures += 1;
      state.nextStartAt = Date.now() + backoff(component, state.failures);
      return;
    }
    closeSync(fd);
    state.pid = child.pid ?? null;
    state.startedAt = Date.now();
    state.healthy = false;
    state.health = "starting";
    state.lastError = null;
    state.restarts += 1;
    child.on("error", (error) => {
      state.lastError = error.message;
    });
    child.on("exit", (code, signal) => {
      state.pid = null;
      state.healthy = false;
      state.health = "down";
      state.lastError = `exit=${code} signal=${signal}`;
      state.failures += 1;
      state.nextStartAt = Date.now() + backoff(component, state.failures);
      persist();
    });
  }

  function backoff(component, failures) {
    const base = Math.max(100, Number(component.backoffMs ?? config.backoffMs ?? 1000));
    const max = Math.max(base, Number(component.maxBackoffMs ?? config.maxBackoffMs ?? 30_000));
    return Math.min(max, base * 2 ** Math.max(0, failures - 1));
  }

  const tick = async () => {
    if (stopping) return;
    for (const component of componentList(config)) {
      const state = states.get(component.name);
      if (!state.pid) {
        if (Date.now() >= state.nextStartAt) startComponent(component, state);
        continue;
      }
      const result = await probe(component.healthUrl, Number(component.probeTimeoutMs ?? 1200));
      state.healthy = result.healthy;
      state.health = result.healthy ? "healthy" : result.detail;
      if (result.healthy) state.failures = 0;
      const timeoutMs = Number(component.startTimeoutMs ?? config.startTimeoutMs ?? 20_000);
      if (!result.healthy && Date.now() - Number(state.startedAt ?? 0) > timeoutMs) {
        state.lastError = `health timeout after ${timeoutMs}ms: ${result.detail}`;
        stopChild(state, "SIGKILL");
      }
    }
    persist();
  };
  const timer = setInterval(tick, Math.max(250, Number(config.intervalMs ?? 1000)));
  tick();

  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    persist();
    for (const state of states.values()) stopChild(state, signal === "SIGINT" ? "SIGINT" : "SIGTERM");
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && [...states.values()].some((s) => alive(s.pid))) await sleep(100);
    for (const state of states.values()) if (alive(state.pid)) stopChild(state, "SIGKILL");
    persist();
    try { rmSync(p.pid, { force: true }); } catch { /* ignore */ }
    if (!hooks.onShutdown) process.exit(0);
  };
  hooks.onShutdown?.(shutdown);
  if (!hooks.onShutdown) {
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    process.once("SIGINT", () => void shutdown("SIGINT"));
  }
}

async function start(configPath, asJson) {
  const config = loadConfig(configPath);
  const p = paths(config);
  mkdirSync(p.logs, { recursive: true });
  const oldPid = Number(readFileSyncSafe(p.pid, ""));
  if (alive(oldPid)) {
    const current = readJson(p.state);
    const result = { ok: true, alreadyRunning: true, supervisorPid: oldPid, ...current };
    if (asJson) console.log(JSON.stringify(result));
    else console.log(`already running supervisor=${oldPid}`);
    return 0;
  }
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "supervise", "--config", configPath], {
    cwd: ROOT,
    detached: true,
    stdio: "ignore",
    env: process.env,
    windowsHide: true,
  });
  child.unref();
  writeFileSync(p.pid, String(child.pid));
  let state = null;
  for (let i = 0; i < 100; i += 1) {
    await sleep(100);
    state = readJson(p.state);
    if (state?.supervisorPid === child.pid) break;
    if (!alive(child.pid)) break;
  }
  const ok = state?.supervisorPid === child.pid;
  const result = { ok, alreadyRunning: false, supervisorPid: child.pid, ...state };
  if (asJson) console.log(JSON.stringify(result));
  else console.log(`started supervisor=${child.pid} state=${ok ? "running" : "failed"}`);
  return ok ? 0 : 1;
}

function readFileSyncSafe(path, fallback) {
  try { return readFileSync(path, "utf8"); } catch { return fallback; }
}

async function status(config, asJson) {
  const p = paths(config);
  const pid = Number(readFileSyncSafe(p.pid, ""));
  const supervisorAlive = alive(pid);
  const saved = readJson(p.state, { components: [] });
  const components = [];
  for (const component of componentList(config)) {
    const old = saved.components?.find((c) => c.name === component.name) ?? {};
    const result = await probe(component.healthUrl, 1000);
    components.push({
      name: component.name,
      pid: old.pid ?? null,
      alive: alive(old.pid),
      healthy: result.healthy,
      health: result.detail,
      restarts: old.restarts ?? 0,
      nextStartAt: old.nextStartAt ?? 0,
      lastError: old.lastError ?? null,
    });
  }
  const ok = supervisorAlive && components.every((c) => c.healthy);
  const result = { ok, supervisorPid: pid || null, supervisorAlive, components, runtimeDir: config.runtimeDir };
  if (asJson) console.log(JSON.stringify(result));
  else {
    console.log(`supervisor=${supervisorAlive ? `running(${pid})` : "stopped"}`);
    for (const c of components) console.log(`${c.healthy ? "OK" : "DOWN"} ${c.name} pid=${c.pid ?? "-"} ${c.health} restarts=${c.restarts}`);
  }
  return ok ? 0 : 1;
}

export async function stop(config, asJson, hooks = {}) {
  const p = paths(config);
  const pid = Number(readFileSyncSafe(p.pid, ""));
  const before = readJson(p.state, { components: [] });
  const kill = (target, signal) => {
    if (!alive(target)) return;
    killGroup(target, signal);
    hooks.onKill?.(describeKillGroup(target, signal), target);
  };
  if (alive(pid)) kill(pid, "SIGTERM");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && alive(pid)) await sleep(100);
  if (alive(pid)) kill(pid, "SIGKILL");
  for (const component of before.components ?? []) kill(component.pid, "SIGKILL");
  try { rmSync(p.pid, { force: true }); } catch { /* ignore */ }
  const result = { ok: !alive(pid), supervisorPid: pid || null, stopped: true };
  if (asJson) console.log(JSON.stringify(result));
  else console.log(`stopped supervisor=${pid || "-"}`);
  return result.ok ? 0 : 1;
}

// 作为 CLI 直接运行时才解析 argv；被测试 import 时保持纯模块。
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === "supervise") {
    await supervise(options.config);
  } else {
    const config = loadConfig(options.config);
    let code = 0;
    if (options.command === "start") code = await start(options.config, options.json);
    else if (options.command === "stop") code = await stop(config, options.json);
    else if (options.command === "restart") {
      await stop(config, true);
      code = await start(options.config, options.json);
    } else if (options.command === "status") code = await status(config, options.json);
    else {
      console.error("用法：stack-ctl.mjs start|stop|restart|status|supervise --config <json> [--json]");
      code = 2;
    }
    process.exitCode = code;
  }
}
