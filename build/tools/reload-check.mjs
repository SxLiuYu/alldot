#!/usr/bin/env node
/**
 * reload-check.mjs —— 只读体检：改了 dot-core 之后，当前网关是不是还在跑旧代码。
 *
 * 为什么需要（2026-12-01 真机）：dot-core 由 18789 网关用 jiti 直接加载 TS 源码，
 * 进程启动后代码固定在内存。改完源码单测/CI 全绿，真机任务却还按旧规则判，
 * 白白浪费几次模型调用才发现要重启网关。这个工具不碰任何进程，只比对时间：
 *   核心运行时文件最大 mtime 晚于网关进程启动时间 → 提示需要重启。
 *
 * 用法：node build/tools/reload-check.mjs [--json]
 * 退出码：0=不用重启，1=需要重启，2=查不到网关/源码。
 */
import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// 扫整个 src，不再手工维护目录白名单：2026-12-01 踩过——改了 src/proactive/index.ts，
// 但这里只列了 gate/hands/dispatch/plan/bridge，reload-check 误报「不用重启」，
// 真机继续跑旧代码。运行时目录会新增（memory/drift/sentinel/selfimprove…），
// 白名单一定会漏。只排除测试、声明文件和测试夹具目录。
const EXCLUDED_DIRS = new Set(["__fixtures__", "fixtures", "test", "tests"]);
const CORE_FILES = ["index.ts", "src/config.ts"];

/** 递归收集核心运行时 .ts 文件。排除测试夹具，避免改测试误报。 */
export function collectCoreFiles(root = join(ROOT, "dot-core")) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (!EXCLUDED_DIRS.has(e.name)) walk(full);
      } else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && !e.name.endsWith(".d.ts")) out.push(full);
    }
  };
  walk(join(root, "src"));
  for (const f of CORE_FILES) out.push(join(root, f));
  return [...new Set(out)].filter((p) => { try { statSync(p); return true; } catch { return false; } });
}

/** 核心文件里最新的修改时间（毫秒）。 */
export function latestCoreMtime(files) {
  let latest = 0;
  for (const f of files) {
    const m = statSync(f).mtimeMs;
    if (m > latest) latest = m;
  }
  return latest;
}

/** 从 Windows netstat 输出里找 18789 的监听 PID。找不到返回 null。 */
export function gatewayPidFromNetstat(netstatOutput) {
  for (const line of netstatOutput.split(/\r?\n/)) {
    if (!/LISTENING/i.test(line)) continue;
    const m = /^\s*TCP\s+\S+:18789\s+\S+\s+LISTENING\s+(\d+)/i.exec(line);
    if (m) return Number(m[1]);
  }
  return null;
}

/** Windows：读进程创建时间（毫秒）。失败返回 null。 */
export function processStartTimeMs(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const ps = `Get-Process -Id ${pid} -ErrorAction Stop | Select-Object -ExpandProperty StartTime | ForEach-Object { $_.ToUniversalTime().Ticks }`;
    const out = execFileSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", timeout: 5000 });
    const ticks = Number(out.trim());
    if (!Number.isFinite(ticks)) return null;
    // .NET ticks: 100ns since 0001-01-01; Unix epoch offset = 621355968000000000
    return Math.floor((ticks - 621355968000000000) / 10000);
  } catch {
    return null;
  }
}

export function needsReload(coreMtimeMs, processStartMs) {
  if (!Number.isFinite(coreMtimeMs) || !Number.isFinite(processStartMs)) return null;
  return coreMtimeMs > processStartMs;
}

function main() {
  const asJson = process.argv.includes("--json");
  let netstat = "";
  try {
    netstat = execFileSync("netstat", ["-ano"], { encoding: "utf8", timeout: 10000 });
  } catch {
    console.error("netstat 不可用，查不到网关进程");
    process.exitCode = 2;
    return;
  }
  const pid = gatewayPidFromNetstat(netstat);
  if (pid === null) {
    if (asJson) console.log(JSON.stringify({ ok: false, reason: "no_gateway" }));
    else console.error("没找到监听 18789 的网关进程");
    process.exitCode = 2;
    return;
  }
  const files = collectCoreFiles();
  const coreMtime = latestCoreMtime(files);
  const started = processStartTimeMs(pid);
  const reload = needsReload(coreMtime, started);
  const result = {
    ok: true,
    gatewayPid: pid,
    gatewayStartedAt: started === null ? null : new Date(started).toISOString(),
    coreLatestMtime: new Date(coreMtime).toISOString(),
    coreFiles: files.length,
    needsReload: reload,
  };
  if (asJson) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`网关 PID ${pid}，启动于 ${result.gatewayStartedAt ?? "未知"}`);
    console.log(`dot-core 核心 ${files.length} 个文件，最新改动 ${result.coreLatestMtime}`);
    if (reload === true) {
      console.log("需要重启网关：核心代码在网关启动后被改过，真机还在跑旧代码。");
      console.log(`  powershell -NoProfile -Command "Stop-Process -Id ${pid} -Force"`);
      console.log("  然后按 ~/.allbot/gateway.cmd 重启，等 /api/status 通了再派活");
    } else if (reload === false) console.log("不用重启：网关加载的是最新代码。");
    else console.log("查不清进程启动时间，请手动确认网关是否为最新代码。");
  }
  process.exitCode = reload === true ? 1 : 0;
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href;
if (invokedDirectly) main();
