#!/usr/bin/env node
/**
 * setup.mjs —— 一键初始化（2026-11-29 加：回应「安装体验要手动配三份文件」）。
 *
 *   node build/tools/setup.mjs                 全量装（幂等，重复跑结果一样）
 *   node build/tools/setup.mjs --check         只检查不写，绿=可以起服务
 *   node build/tools/setup.mjs --api-key <key> 传给 apply-allbot-config（3065 网关 Key）
 *   node build/tools/setup.mjs --practice-root <路径>   练习文件夹（默认 ~/Documents/练习）
 *
 * 代替手工的四步：
 *   1) 备份 allbot.json（时间戳后缀；apply-allbot-config 自己不备份）；
 *   2) node apply-allbot-config.mjs：allbot.json 大脑形态 + 建 dot/config.json + 练习夹；
 *   3) 写 ~/.allbot/dot/keeper-start.json：六服务的启动命令。之前只能手抄——
 *      这一步是全新增的：先探测本机常见安装位（windows-mcp / wechat-mcp），
 *      探到就填真命令，探不到留空并在最后列「还要手动填哪些」；
 *   4) check-env 六组件红绿 + 提示下一步（keeper 计划任务要管理员，交给 keeper-install.ps1）。
 *
 * 环境变量：CHARLIE_HOME / CHARLIE_REPO_ROOT / CHARLIE_PRACTICE_ROOT（测试与异机安装用），
 * 透传给子进程 apply-allbot-config.mjs 用。
 * 退出码：0 全绿（或 --check 全过）/ 1 有红项。
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = (process.env.CHARLIE_REPO_ROOT ?? dirname(dirname(dirname(fileURLToPath(import.meta.url))))).replace(/\\/g, "/");
const HOME = (process.env.CHARLIE_HOME ?? homedir()).replace(/\\/g, "/").replace(/\/$/, "");
const DOT_DIR = `${HOME}/.allbot/dot`;
const ALLBOT_JSON = `${HOME}/.allbot/allbot.json`;
const KEEPER_START = join(DOT_DIR, "keeper-start.json");
const DOT_CONFIG = join(DOT_DIR, "config.json");

export function parseArgs(argv) {
  const o = { check: false, apiKey: "", practiceRoot: process.env.CHARLIE_PRACTICE_ROOT ?? `${HOME}/Documents/练习` };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--check") o.check = true;
    else if (a === "--api-key") { o.apiKey = String(argv[i + 1] ?? ""); i += 1; }
    else if (a === "--practice-root") { o.practiceRoot = String(argv[i + 1] ?? ""); i += 1; }
    else if (a === "--help") {
      console.log("用法: node build/tools/setup.mjs [--check] [--api-key <3065 网关 Key>] [--practice-root <路径>]");
      process.exit(0);
    } else {
      console.error(`未知参数：${a}`);
      process.exit(2);
    }
  }
  return o;
}

/** 在候选路径里挑第一个真实存在的；都没有就回 null。exists 参数给测试注入。 */
export function pickFirstExisting(paths, exists = existsSync) {
  for (const p of paths) if (exists(p)) return p;
  return null;
}

/**
 * keeper-start.json 的内容。windowsMcpCmd / wechatCmd 传 null（没探到）就留空串，
 * 配 _missing 数组让 setup 最后能列出「还要手动填哪些」。
 */
export function buildKeeperStart({ windowsMcpCmd = null, wechatCmd = null, dotDir = DOT_DIR } = {}) {
  const missing = [];
  if (windowsMcpCmd === null) missing.push("windows_mcp_cmd（Windows-MCP 的 python -m windows_mcp serve 命令）");
  if (wechatCmd === null) missing.push("wechat_cmd（wechat-mcp 的 HTTP 入口启动命令，不用微信可留空）");
  return {
    _说明:
      "dot-keeper / dot-up 拉起六服务的启动命令（setup.mjs 生成）。留空的项要手动填；" +
      "放这里而不是 config.json：dot-core 的配置校验拒绝未知字段。",
    _missing: missing,
    gateway_cmd: "", // 留空 = 用默认 ~/.allbot/gateway.cmd（dot-up.ps1 的 gatewayCmdDefault）
    windows_mcp_cmd: windowsMcpCmd ?? "",
    playwright_mcp_cmd: `npx --yes @playwright/mcp@0.0.86 --port 8931 --headless --user-data-dir "${dotDir}/browser/logged"`,
    clean_browser_cmd: "npx --yes @playwright/mcp@0.0.86 --port 8932 --headless --isolated",
    wechat_cmd: wechatCmd ?? "",
  };
}

/** 探测本机机器特定的服务路径（windows-mcp / wechat-mcp 常见安装位）。 */
export function detectMachineServices(exists = existsSync, home = HOME) {
  const winPy = pickFirstExisting(
    [
      "D:/项目/windows-mcp/.venv/Scripts/python.exe",
      `${home}/Documents/windows-mcp/.venv/Scripts/python.exe`,
      "D:/windows-mcp/.venv/Scripts/python.exe",
    ],
    exists,
  );
  const wechatPy = pickFirstExisting(
    [
      "D:/项目/wechat-mcp/wechat_mcp_http.py",
      `${home}/Documents/wechat-mcp/wechat_mcp_http.py`,
      "D:/wechat-mcp/wechat_mcp_http.py",
    ],
    exists,
  );
  return {
    windowsMcpCmd: winPy === null ? null : `"${winPy}" -m windows_mcp serve --transport streamable-http --host 127.0.0.1 --port 8000`,
    wechatCmd: wechatPy === null ? null : `cd /d "${dirname(wechatPy).replace(/\\/g, "/")}" && ".venv/Scripts/python.exe" -I wechat_mcp_http.py`,
  };
}

const GREEN = (s) => `\u001b[32m${s}\u001b[0m`;
const RED = (s) => `\u001b[31m${s}\u001b[0m`;
const YELLOW = (s) => `\u001b[33m${s}\u001b[0m`;
const results = [];

function report(step, ok, detail, warn = false) {
  results.push({ step, ok, detail });
  const mark = ok ? GREEN("[✓]") : warn ? YELLOW("[!]") : RED("[✗]");
  console.log(`${mark} ${step}：${detail}`);
}

function preflight() {
  const major = Number(process.versions.node.split(".")[0]);
  if (!(major >= 24)) {
    report("Node 版本", false, `${process.versions.node}，要 24+（账本用 node:sqlite，22 的实验版 API 不同）`);
    return false;
  }
  report("Node 版本", true, process.versions.node);
  const coreOk = existsSync(join(REPO_ROOT, "build", "dot-core", "allbot.plugin.json"));
  report("仓库布局", coreOk, coreOk ? REPO_ROOT : `build/dot-core 不在 ${REPO_ROOT}（仓库残缺？）`);
  return coreOk;
}

function stepDotConfig(practiceRoot) {
  mkdirSync(DOT_DIR, { recursive: true });
  if (existsSync(DOT_CONFIG)) {
    try {
      const cfg = JSON.parse(readFileSync(DOT_CONFIG, "utf8"));
      const root = cfg?.practice?.root;
      if (typeof root === "string" && root.trim() !== "") {
        report("dot 配置", true, `${DOT_CONFIG}（practice.root=${root}）`);
        return true;
      }
      report("dot 配置", false, `${DOT_CONFIG} 里 practice.root 没填，最小那只手会拒绝所有动作（--practice-root 重跑可补）`);
      return false;
    } catch (err) {
      report("dot 配置", false, `${DOT_CONFIG} 不是合法 JSON：${err.message}`);
      return false;
    }
  }
  if (!existsSync(ALLBOT_JSON)) {
    report("dot 配置", false, `${DOT_CONFIG} 没有且 allbot.json 也不在——先装好 allbot 再跑本脚本`);
    return false;
  }
  const example = JSON.parse(readFileSync(join(REPO_ROOT, "build", "dot-core", "config.example.json"), "utf8"));
  example.practice = example.practice ?? {};
  example.practice.root = practiceRoot.replace(/\\/g, "/");
  writeFileSync(DOT_CONFIG, JSON.stringify(example, null, 2) + "\n", "utf8");
  mkdirSync(practiceRoot, { recursive: true });
  report("dot 配置", true, `写了 ${DOT_CONFIG}（practice.root=${example.practice.root}），练习夹已建`);
  return true;
}

function stepAllbotConfig(args) {
  if (!existsSync(ALLBOT_JSON)) {
    report("allbot.json", false, `${ALLBOT_JSON} 不存在——先装 allbot 本体再跑本脚本`);
    return false;
  }
  if (args.check) {
    const out = spawnSync(process.execPath, [join(REPO_ROOT, "build", "tools", "apply-allbot-config.mjs"), "--check"], {
      encoding: "utf8",
      timeout: 30_000,
    });
    const ok = out.status === 0;
    report("allbot.json", ok, ok ? "--check 通过（已是大脑形态）" : `--check 失败：${(out.stderr || out.stdout || "").trim().slice(0, 300)}`);
    return ok;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const bak = `${ALLBOT_JSON}.bak-${stamp}`;
  copyFileSync(ALLBOT_JSON, bak);
  console.log(`  备份：${bak}`);
  const childArgs = [join(REPO_ROOT, "build", "tools", "apply-allbot-config.mjs")];
  if (args.apiKey !== "") childArgs.push("--api-key", args.apiKey);
  const out = spawnSync(process.execPath, childArgs, { encoding: "utf8", timeout: 60_000 });
  const ok = out.status === 0;
  const tail = (out.stdout || "").trim().split("\n").slice(-2).join(" | ");
  report("allbot.json", ok, ok ? `已应用（幂等）${tail}` : `失败：${(out.stderr || out.stdout || "").trim().slice(0, 300)}`);
  return ok;
}

function stepKeeperStart() {
  if (existsSync(KEEPER_START)) {
    try {
      const cfg = JSON.parse(readFileSync(KEEPER_START, "utf8"));
      report("keeper-start.json", true, `已存在，没动：${KEEPER_START}`);
      return { ok: true, missing: Array.isArray(cfg._missing) ? cfg._missing : [] };
    } catch (err) {
      report("keeper-start.json", false, `${KEEPER_START} 不是合法 JSON：${err.message}`);
      return { ok: false, missing: [] };
    }
  }
  const detected = detectMachineServices();
  const cfg = buildKeeperStart({ windowsMcpCmd: detected.windowsMcpCmd, wechatCmd: detected.wechatCmd });
  writeFileSync(KEEPER_START, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  const filled = [
    detected.windowsMcpCmd !== null ? "windows_mcp" : null,
    detected.wechatCmd !== null ? "wechat" : null,
  ].filter(Boolean);
  report(
    "keeper-start.json",
    true,
    `写了 ${KEEPER_START}（探到并填好：${filled.length > 0 ? filled.join("、") : "无"}；playwright/clean_browser 用通用命令）`,
  );
  return { ok: true, missing: cfg._missing };
}

function stepCheckEnv() {
  const out = spawnSync(process.execPath, [join(REPO_ROOT, "build", "tools", "check-env.mjs"), "--json"], {
    encoding: "utf8",
    timeout: 60_000,
  });
  let summary = "check-env 没给出结果";
  let green = 0;
  let total = 0;
  try {
    const j = JSON.parse(out.stdout.slice(out.stdout.indexOf("{")));
    const items = Array.isArray(j.results) ? j.results : [];
    total = items.length;
    green = items.filter((x) => x.green === true).length;
    const bad = items.filter((x) => x.green !== true).map((x) => x.name ?? "?");
    summary = `${green}/${total} 绿${bad.length > 0 ? `，红：${bad.join("、")}` : ""}`;
  } catch {
    summary = `check-env 输出解析不了（exit=${out.status}）`;
  }
  // 服务没起是正常状态：装的时候六绿不是必要条件，起服务后才会绿。
  report("六组件探测", total > 0 && green === total, summary, green < total);
}

function printNext(missing) {
  console.log("");
  console.log("下一步：");
  console.log("  1) 起服务：  powershell -File build/tools/dot-up.ps1   （六组件探红的服务它会自己拉）");
  console.log("  2) 看门狗：  powershell -File build/tools/keeper-install.ps1   （注册计划任务，要管理员；默认 dry-run，加 -Execute 才真注册）");
  if (missing.length > 0) {
    console.log("  3) 手动补 keeper-start.json 里留空的项（setup 探不到的机器特定路径）：");
    for (const m of missing) console.log(`     - ${m}`);
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log(args.check ? "── Charlie 安装检查（只读）──" : "── Charlie 一键初始化 ──");
  let ok = preflight();
  if (ok) ok = stepDotConfig(args.practiceRoot) && ok;
  if (ok) ok = stepAllbotConfig(args) && ok;
  let missing = [];
  if (ok) {
    const ks = stepKeeperStart();
    ok = ks.ok && ok;
    missing = ks.missing;
  }
  stepCheckEnv();
  console.log("");
  if (args.check) {
    console.log(ok ? GREEN("检查全过：可以起服务。") : RED("有红项：按上面提示补齐后重跑。"));
  } else {
    console.log(ok ? GREEN("初始化完成。") : RED("有红项：初始化没走完，按上面提示补齐后重跑。"));
  }
  printNext(missing);
  process.exit(ok ? 0 : 1);
}

// 只在直接执行时跑 main；被测试 import 时只拿导出的纯函数。
const invokedDirectly = (() => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return true;
  }
})();
if (invokedDirectly) main();
