#!/usr/bin/env node
/**
 * keeper.ps1 的 Node 便携判定实现：供非 Windows 开发/验收环境使用。
 * 输入仍是同一份 -PlanFile，输出仍是同一份 -JsonOut/keep.json 契约；
 * 不执行启停动作、不删备份、不写账本 events。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

function argsOf(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("-") && !["-Execute", "-DryRun", "-NoState", "-NoLedger", "-Remove", "-install"].includes(arg)) {
      out[arg] = argv[i + 1];
      i += 1;
    } else out[arg] = true;
  }
  return out;
}

const args = argsOf(process.argv.slice(2));
if (args["-install"]) {
  if (args["-Remove"]) {
    console.log('schtasks /Delete /TN "dot-keeper" /F');
    console.log("未执行（dry-run）；去掉 -Remove 并显式 -Execute 才会注册/删除。");
  } else {
    console.log("计划任务名：dot-keeper");
    console.log("触发：登录后每 5 分钟巡检一次");
    console.log("失败最多重启 3 次");
    console.log("未执行（dry-run）；显式 -Execute 才会注册。");
    console.log("提醒：停用原来的 AllBot Gateway 自启任务，避免两个入口同时拉起。");
  }
  process.exit(0);
}

const planPath = args["-PlanFile"];
const statePath = args["-StateFile"] || join(process.cwd(), "keep.json");
const backupDir = args["-BackupDir"] || join(process.cwd(), "backups");
const jsonOut = args["-JsonOut"] || join(process.cwd(), "keeper.json");
const ledgerPath = args["-LedgerDbPath"] || null;
const noLedger = !!args["-NoLedger"];
const noState = !!args["-NoState"];
const dryRun = !!args["-DryRun"] || !args["-Execute"];
const execute = !dryRun && !!args["-Execute"];

let plan = {};
if (planPath) {
  try {
    plan = JSON.parse(readFileSync(planPath, "utf8"));
  } catch (error) {
    console.error(`plan 文件坏掉：${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}

const now = new Date(typeof plan.now === "string" ? plan.now : Date.now());
const nowIso = Number.isNaN(now.getTime()) ? new Date().toISOString() : now.toISOString();
const probes = plan.probes || {};
const startables = plan.startables || {};
const rows = [];
const actions = [];

function row(id, state, detail, action = "") {
  rows.push({ id, state, detail, action });
}
function titledRow(id, title, state, detail, action = "") {
  void title;
  rows.push({ id, state, detail, action });
}
function action(id, kind, cmd, why, allowed = true, suppressedReason = "") {
  actions.push({ id, kind, cmd, why, allowed, suppressedReason });
}
function bool(value, fallback = false) { return typeof value === "boolean" ? value : fallback; }
function number(value, fallback = 0) { const n = Number(value); return Number.isFinite(n) ? n : fallback; }
function recent(values) {
  return (Array.isArray(values) ? values : []).filter((value) => {
    const at = Date.parse(String(value));
    return Number.isFinite(at) && now.getTime() - at <= 3600_000 && at <= now.getTime();
  });
}

const pool = probes.modelPool || {};
if (bool(pool.ok)) row("modelPool", "green", `GET /v1/models HTTP ${number(pool.status, 200)}`);
else row("modelPool", "red", `GET /v1/models 失败：${pool.error || "未知"}`, "重开桌面上的 Agent2API 程序，或重启电脑");

const gateway = probes.gateway || {};
const gatewayStarts = recent(plan.gatewayStarts);
const gatewayStops = recent(plan.gatewayStops);
const lastStop = gatewayStops.map((x) => Date.parse(x)).sort((a, b) => b - a)[0] || null;
const justStopped = lastStop !== null && now.getTime() - lastStop < 10 * 60_000;
const gatewayProcessCount = number(probes.gatewayProcess?.count, -1);
const gatewayAlreadyRunning = gatewayProcessCount >= 1;
let startSuppressed = "";
if (gatewayStarts.length >= 5) startSuppressed = `一小时内已起 ${gatewayStarts.length} 次，每小时最多 5 次`;
else if (justStopped) startSuppressed = `${Math.round((now.getTime() - lastStop) / 60_000)} 分钟前刚因 dot-core 未加载停过网关，先别起（避免起停循环）`;
else if (gatewayAlreadyRunning) startSuppressed = `已有 ${gatewayProcessCount} 个网关进程在跑但 /api/status 还没通（冷启动要 140-170 秒）：不再起第二个，避免两个网关抢账本卡死；超过 10 分钟还不通就人工看日志`;
const gatewayCmd = String(startables.gatewayPath || "");
if (bool(gateway.ok)) row("gateway", "green", `GET /api/status HTTP ${number(gateway.status, 200)}`);
else {
  const detail = `GET /api/status 失败：${gateway.error || "未知"}`;
  if (!bool(startables.gatewayCmd)) row("gateway", "red", `${detail}；找不到 gateway.cmd：${gatewayCmd}`, "装 allbot 网关或修 keepalive.gateway_cmd", true);
  else if (startSuppressed) {
    row("gateway", "red", `${detail}；${startSuppressed}`, "人工看一眼网关日志", true);
    action("start_gateway", "process_start", gatewayCmd, "网关没起", false, startSuppressed);
  } else {
    row("gateway", "red", detail, "起 gateway.cmd", true);
    action("start_gateway", "process_start", gatewayCmd, "网关没起，按退避拉起");
  }
}

const core = probes.dotCore || {};
if (!bool(core.known)) row("dotCore", "yellow", `没法判断：${core.detail || "没有心跳/状态信号"}`, "dot-core 交付心跳后这一行才能变成红/绿");
else if (bool(core.loaded)) row("dotCore", "green", String(core.detail || "已加载"));
else {
  row("dotCore", "red", `未加载：${core.detail || "心跳过期"}。钩子不在，exec 就是裸奔`, "停 18789 网关（fail-closed）");
  const stopCmd = 'schtasks /End /TN "AllBot Gateway"；并按 18789 监听 PID 兜底 Stop-Process';
  if (gatewayStops.length >= 3) action("stop_gateway", "process_stop", stopCmd, "dot-core 未加载，fail-closed 停网关", false, `一小时内已停 ${gatewayStops.length} 次，最多 3 次`);
  else action("stop_gateway", "process_stop", stopCmd, "dot-core 未加载，fail-closed 停网关");
}

const bridge = probes.bridge || {};
if (bool(bridge.ok)) row("bridge", "green", "GET /health 通");
else if (!bool(startables.bridgeCmd)) row("bridge", "yellow", `没装：找不到 ${startables.bridgePath || "dot-bridge"}`, "先做 dot-bridge（B.6）");
else {
  row("bridge", "red", `GET /health 失败：${bridge.error || "未知"}`, "起 dot-bridge（node build/dot-bridge/index.mjs）", true);
  action("start_stack", "process_start", 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "build/tools/dot-up.ps1" -SkipGateway', "dot-bridge 没起");
}

const windows = probes.windowsMcp || {};
if (bool(windows.ok)) row("windowsMcp", "green", String(windows.detail || "initialize HTTP 200"));
else row("windowsMcp", "red", String(windows.detail || windows.error || "未连接"), "检查 Windows-MCP");
const playwright = probes.playwright || {};
if (bool(playwright.ok)) row("playwright", "green", String(playwright.detail || "TCP 8931 通"));
else row("playwright", "red", String(playwright.detail || playwright.error || "未连接"), "检查 Playwright MCP");

const gate = probes.gateVerify || {};
if (bool(gate.ran)) {
  if (bool(gate.ok)) row("gateVerify", "green", String(gate.detail || "本轮通过"));
  else row("gateVerify", "red", String(gate.detail || "本轮失败"), "机器人现在有手，先别让它干活");
} else if (plan.gateVerifyLastRunAt) {
  if (bool(plan.gateVerifyLastOk)) row("gateVerify", "green", `上一轮（${plan.gateVerifyLastRunAt}）通过；${plan.gateVerifyLastDetail || ""}`);
  else row("gateVerify", "red", `上一轮（${plan.gateVerifyLastRunAt}）没过：${plan.gateVerifyLastDetail || ""}`, "机器人现在有手，先别让它干活");
} else row("gateVerify", "yellow", `还没跑过；${gate.detail || ""}`);

const dsbot = probes.dsbot || {};
if (bool(dsbot.running)) row("dsbot", "green", String(dsbot.detail || "在跑"));
else row("dsbot", "yellow", `没在跑；${dsbot.detail || ""}。脸没开，审批没人点`, "你自己打开 ds-bot（keeper 不代拉）");

// 磁盘阈值：与 keeper.ps1 同口径——默认 5120/2048/800 MB，
// 若 ~/.allbot/dot/config.json 的 keepalive.disk.*_gb 配了，就乘 1024 覆盖。
// 2026-11-30 parity 实测：便携实现原先硬编码 800，PowerShell 读配置得 819.2，漂移。
let diskWarnMb = 5120;
let diskRedMb = 2048;
let diskPauseMb = 800;
const configPath = args["-ConfigPath"] || join(homedir(), ".allbot", "dot", "config.json");
if (existsSync(configPath)) {
  try {
    const cfg = JSON.parse(readFileSync(configPath, "utf8"));
    const diskCfg = cfg?.keepalive?.disk ?? {};
    if (typeof diskCfg.warn_gb === "number") diskWarnMb = diskCfg.warn_gb * 1024;
    if (typeof diskCfg.red_gb === "number") diskRedMb = diskCfg.red_gb * 1024;
    if (typeof diskCfg.pause_gb === "number") diskPauseMb = diskCfg.pause_gb * 1024;
  } catch {
    // 配置坏掉就用默认值，和 PowerShell 的 try/catch 行为一致。
  }
}

const disk = plan.disk || {};
let freeMb = disk.freeMb === null || disk.freeMb === undefined ? null : number(disk.freeMb, null);
const ledgerFreeMb = disk.ledgerFreeMb === undefined ? null : number(disk.ledgerFreeMb, null);
const allbotFreeMb = disk.allbotFreeMb === undefined ? null : number(disk.allbotFreeMb, null);
if (freeMb === null) for (const candidate of [ledgerFreeMb, allbotFreeMb]) if (candidate !== null && (freeMb === null || candidate < freeMb)) freeMb = candidate;
let diskState = "yellow";
let pauseAdmission = false;
let diskDetail = "";
let diskAction = "";
if (freeMb === null) {
  diskDetail = `读不到剩余空间${disk.detail ? `：${disk.detail}` : ""}`;
  diskAction = "人工看一眼磁盘";
} else {
  const fmt = (n) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10));
  diskDetail = `剩 ${freeMb} MB`;
  if (freeMb < diskPauseMb) {
    diskState = "red"; pauseAdmission = true;
    diskDetail += `；低于 ${fmt(diskPauseMb)} MB：请求 dot-core 停接新任务（admission=paused_disk）`;
    diskAction = "清盘，或把账本挪到别的盘";
  } else if (freeMb < diskRedMb) {
    diskState = "red"; diskDetail += `；低于 ${fmt(diskRedMb)} MB`; diskAction = "清盘，或把账本挪到别的盘";
  } else if (freeMb < diskWarnMb) {
    diskState = "yellow"; diskDetail += `；低于 ${fmt(diskWarnMb)} MB`; diskAction = "留意磁盘";
  } else diskState = "green";
}
titledRow("disk", "磁盘剩余", diskState, diskDetail, diskAction);

const backups = plan.backups || {};
const count = number(backups.count, 0);
const totalMb = number(backups.totalMb, 0);
const todayPresent = bool(backups.todayPresent);
let keep = 14;
let note = "";
const avg = count > 0 ? totalMb / count : 0;
if (totalMb > 5120) { keep = Math.min(keep, 7); note = "备份总占用超上限，建议份数从 14 减到 7"; }
if (count > 0 && avg * keep > 5120 && keep > 3) { keep = 3; note = "减到 7 份仍超上限，建议减到 3 份"; }
let manual = false;
if (count > 0 && avg * keep > 5120) { manual = true; note = "减到 3 份仍超上限：标红，建议手动清（不硬删）"; }
const willDelete = Math.max(0, count - keep);
let backupDetail = `${count} 份 / ${totalMb} MB；保留 ${keep} 份；${todayPresent ? "今天已备份" : "今天还没备份"}`;
if (note) backupDetail += `；${note}`;
titledRow("backups", "账本备份", manual ? "red" : todayPresent ? "green" : "yellow", backupDetail, manual ? "手动清备份目录（keeper 不删）" : "");
if (!todayPresent) {
  const day = nowIso.slice(0, 10).replace(/-/g, "");
  action("backup_now", "ledger_backup", `node keeper-ledger.mjs backup --db ${ledgerPath || "<ledger>"} --out ${join(backupDir, `dot-${day}.db`)}`, "今天还没备份");
}

const balanceCfg = probes.balance || {};
const balance = {};
const levels = [];
for (const tier of ["cheap", "balanced", "strong"]) {
  const entry = balanceCfg[tier] || {};
  const level = bool(balanceCfg.enabled) ? String(entry.level || "unknown") : "unknown";
  const note = bool(balanceCfg.enabled) ? String(entry.note || "") : "探针没开";
  balance[tier] = { level, note };
  levels.push(level);
}
let balanceState = "green";
if (levels.includes("red")) balanceState = "red";
else if (levels.includes("yellow")) balanceState = "yellow";
else if (levels.every((level) => level === "unknown")) balanceState = "yellow";
titledRow("balance", "模型账户探针", balanceState, `三档：${levels.map((level, i) => `${["cheap", "balanced", "strong"][i]}=${level}`).join("、")}${bool(balanceCfg.enabled) ? "" : "（探针没开，一律 unknown，不编数）"}`, balanceState === "red" ? "重开 Agent2API 或换这一档的密钥（详见 keep.json 的 note）" : "");

// 11b) 部署后的重启请求（keeper.ps1:973-984 的同构实现，顺序与文案逐字一致）
const reload = plan.reloadRequest || {};
const reloadPresent = bool(reload.present, false);
const reloadAge = number(reload.ageSeconds, -1);
const reloadPatch = String(reload.patchId || "");
// PowerShell 的 [math]::Round 是银行家舍入（.5 取偶），对齐它才能逐字 parity。
const roundHalfEven = (value) => {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
};
if (!reloadPresent) titledRow("reloadRequest", "部署后重启", "green", "没有待重启的部署");
else if (reloadAge < 60) titledRow("reloadRequest", "部署后重启", "yellow", `刚写好 ${roundHalfEven(reloadAge)} 秒，等一分钟再重启（别和部署动作抢）`);
else {
  titledRow("reloadRequest", "部署后重启", "yellow", `部署 ${reloadPatch} 已完成，等重启网关生效`, "重启网关（冷启动约 150 秒）");
  action("apply_reload_request", "process_restart", gatewayCmd, "部署需要重启网关才生效");
}

const keeperTask = plan.keeperTask || {};
if (bool(keeperTask.exists) && bool(keeperTask.enabled)) titledRow("keeperTask", "dot-keeper 计划任务", "green", "任务在、没被禁");
else if (bool(keeperTask.exists)) titledRow("keeperTask", "dot-keeper 计划任务", "red", "任务被禁用了：看门狗自己不会跑", "重新启用：schtasks /Change /TN \"dot-keeper\" /ENABLE");
else titledRow("keeperTask", "dot-keeper 计划任务", "red", "任务不在了：看门狗自己被删了", "重装：keeper-install.ps1 -Execute");

let ledgerInfo = { read: false, recoveryReport: null, eventCount: 0, chainOk: null, error: "" };
if (noLedger) titledRow("ledger", "账本通道", "yellow", "本轮跳过账本检查（-NoLedger）");
else if (!ledgerPath || !existsSync(ledgerPath)) titledRow("ledger", "账本通道", "yellow", `账本读不了：账本或助手不在：${ledgerPath || "<未给路径>"}`);
else {
  const helper = resolve("build/tools/keeper-ledger.mjs");
  const result = spawnSync(process.execPath, ["--no-warnings", helper, "report", "--db", ledgerPath], { encoding: "utf8", timeout: 30_000 });
  try {
    const parsed = JSON.parse(String(result.stdout || "").trim().split(/\r?\n/).pop());
    ledgerInfo = {
      read: !!parsed.ok,
      recoveryReport: parsed.latestRecoveryReport || null,
      eventCount: Number(parsed.eventCount || 0),
      chainOk: parsed.chain?.ok ?? null,
      error: parsed.error || "",
    };
  } catch (error) { ledgerInfo.error = `账本助手输出不是 JSON：${error.message}`; }
  if (!ledgerInfo.read) titledRow("ledger", "账本通道", "yellow", `账本读不了：${ledgerInfo.error}`);
  else if (ledgerInfo.chainOk === false) titledRow("ledger", "账本通道", "red", "events 哈希链断了（账本被改过或写坏）");
  else titledRow("ledger", "账本通道", "green", `events ${ledgerInfo.eventCount} 条，哈希链对得上；恢复报告：${ledgerInfo.recoveryReport ? "有" : "还没有"}`);
}

let overall = "green";
for (const item of rows) {
  if (item.state === "red") { overall = "red"; break; }
  if (item.state === "yellow") overall = "yellow";
}

const result = {
  schema: 1,
  generatedAt: nowIso,
  dryRun,
  execute,
  planFile: planPath || null,
  overall,
  rows,
  actions,
  executed: [],
  disk: { freeMb, ledgerFreeMb, allbotFreeMb, state: diskState, detail: diskDetail, pauseAdmission },
  backups: { count, totalMb, keep, willDelete, todayPresent, manual, note },
  balance,
  recommendations: { backupPrune: { keep, willDelete, manual, note, executor: "dot-core/src/maintenance" } },
  ledger: ledgerInfo,
  skipped: [],
};

mkdirSync(dirname(jsonOut), { recursive: true });
writeFileSync(jsonOut, `${JSON.stringify(result, null, 2)}\n`);

if (!noState) {
  mkdirSync(dirname(statePath), { recursive: true });
  const components = rows.map((item) => ({ name: item.id, state: item.state, detail: item.detail }));
  const keepState = {
    schema: 1,
    updatedAt: nowIso,
    probedAt: nowIso,
    dryRun,
    overall,
    line: `盘剩 ${freeMb === null ? "未知" : `${freeMb} MB`}／备份 ${totalMb} MB／账户探针：${levels.join("·")}`,
    disk: result.disk,
    admission: null,
    backups: { bytes: Math.round(totalMb * 1024 * 1024), count, keep, willDelete, todayPresent, manual, note },
    artifacts: { bytes: null, note: "在账本库里，由 dot-core maintenance 量" },
    snapshots: { bytes: null, note: "" },
    balance,
    components,
    gatewayStarts,
    gatewayStops,
    gateVerifyLastRunAt: plan.gateVerifyLastRunAt || null,
    gateVerifyLastOk: plan.gateVerifyLastOk ?? null,
    gateVerifyLastDetail: plan.gateVerifyLastDetail || "",
    recommendations: result.recommendations,
    rows: rows.map(({ id, state, detail }) => ({ id, state, detail })),
    reportPath: join(dirname(statePath), "keeper-report.json"),
    queuePath: join(dirname(statePath), "keeper-report-queue.jsonl"),
  };
  writeFileSync(statePath, `${JSON.stringify(keepState, null, 2)}\n`);
  const report = { schema: 1, kind: "keeper_patrol", generatedAt: nowIso, dryRun, overall, rows, executed: [], recovery: { latestInLedger: ledgerInfo.recoveryReport, ledgerRead: ledgerInfo.read, ledgerError: ledgerInfo.error } };
  const reportPath = join(dirname(statePath), "keeper-report.json");
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  appendFileSync(join(dirname(statePath), "keeper-report-queue.jsonl"), `${JSON.stringify(report)}\n`);
}

console.log(`keeper portable: overall=${overall} rows=${rows.length} actions=${actions.length} dryRun=${dryRun}`);
