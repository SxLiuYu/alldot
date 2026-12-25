#!/usr/bin/env node
/**
 * charlie.mjs —— Agent 一等入口（只读诊断 CLI）
 *
 *   node build/tools/charlie.mjs status [--json] [--timeout-ms N]
 *   node build/tools/charlie.mjs doctor [--json] [--timeout-ms N]
 *   node build/tools/charlie.mjs help
 *
 * 只读：不启停服务、不写文件、不调用有副作用的接口；网络探测只连 127.0.0.1:8799。
 * 输出：默认人读纯文本，--json 机器可读；所有文本经脱敏，不打印 token / API key /
 * webhook / chatId / 请求体。退出码：doctor 0=无严重问题，1=有严重问题；status 0=桥可达。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, platform, release, arch, version as osVersion } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HOME = homedir();
const DOT_DIR = join(HOME, ".allbot", "dot");
const BRIDGE_PORT = Number(process.env.CHARLIE_BRIDGE_PORT ?? 8799);
const BRIDGE_BASE = `http://127.0.0.1:${BRIDGE_PORT}`;

const PORTS = [
  { port: BRIDGE_PORT, name: "dot-bridge" },
  { port: 18789, name: "allbot 网关" },
  { port: 3065, name: "模型池" },
  { port: 8000, name: "Windows-MCP" },
  { port: 8931, name: "Playwright MCP" },
  { port: 8932, name: "干净浏览器" },
  { port: 8933, name: "微信手" },
];

const SCHEDULED_TASKS = ["dot-keeper", "dot-daily-report", "dot-weekly-brief"];

const FILES = [
  { key: "allbotConfig", label: "~/.allbot/allbot.json", path: join(HOME, ".allbot", "allbot.json") },
  { key: "dotConfig", label: "~/.allbot/dot/config.json", path: join(DOT_DIR, "config.json") },
  { key: "bridgeToken", label: "~/.allbot/dot/bridge-token（不输出内容）", path: join(DOT_DIR, "bridge-token") },
  { key: "models", label: "~/.allbot/dot/models.json", path: join(DOT_DIR, "models.json") },
  { key: "keeperStart", label: "~/.allbot/dot/keeper-start.json", path: join(DOT_DIR, "keeper-start.json") },
  { key: "ledger", label: "~/.allbot/dot/ledger/dot.db", path: join(DOT_DIR, "ledger", "dot.db") },
  { key: "heartbeat", label: "~/.allbot/dot/state/dot-core.heartbeat", path: join(DOT_DIR, "state", "dot-core.heartbeat") },
  { key: "emailConfig", label: "~/.allbot/dot/email.json（可选）", path: join(DOT_DIR, "email.json") },
  { key: "localVoice", label: "build/tools/local-voice.py", path: join(REPO_ROOT, "build", "tools", "local-voice.py") },
  { key: "zcodeBundled", label: "build/runtime/zcode/zcode.cjs（可选）", path: join(REPO_ROOT, "build", "runtime", "zcode", "zcode.cjs") },
];

const HELP = `Charlie —— Agent 一等入口（只读诊断）

用法：
  node build/tools/charlie.mjs status [--json] [--timeout-ms N]
  node build/tools/charlie.mjs doctor [--json] [--timeout-ms N]
  node build/tools/charlie.mjs help

说明：
  status  精简状态：桥 8799、网关、模型三档、手机接入模式、语音。
  doctor  分节诊断：环境 / 端口 PID / keeper 计划任务 / 配置与 token 存在性 /
          手机语音远程接入 / 可选依赖与体检项 / 最近失败任务。
  --json  机器可读输出；默认人读纯文本。输出已脱敏，只读，不改运行状态。
退出码：0 正常；1 桥不可达或有严重问题；2 参数错误。
`;

/** 脱敏：任何自由文本进输出前都过这一层；不打印凭据、URL、chatId 或长十六进制串。 */
export function sanitize(input, limit = 160) {
  let s = String(input ?? "").replace(/\r?\n/g, " ");
  s = s.split(HOME).join("<用户目录>");
  s = s.replace(/[A-Za-z]:\\[^\s"'<>|\\]+(?:\\[^\s"'<>|]+)*/g, "<路径>");
  s = s.replace(/https?:\/\/\S+/gi, "<URL>");
  s = s.replace(/\bBearer\s+\S+/gi, "Bearer <已脱敏>");
  s = s.replace(/\b(sk|pk|nm_llm)[-_][A-Za-z0-9_-]{6,}/gi, "<KEY>");
  s = s.replace(
    /\b(api[_-]?key|token|secret|password|authorization|webhook|chat[_-]?id|access[_-]?token|cookie)\b\s*[:=]\s*[^\s,;}\]]+/gi,
    "$1=<已脱敏>",
  );
  s = s.replace(/\b[0-9a-f]{24,}\b/gi, "<HEX>");
  s = s.replace(/\s+/g, " ").trim();
  if (s.length > limit) s = `${s.slice(0, limit)}…`;
  return s;
}

export function parseArgs(argv) {
  const o = { command: "help", json: false, timeoutMs: 3000 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") o.json = true;
    else if (a === "--timeout-ms") {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v < 100) throw new Error("--timeout-ms 需要 >=100 的数字");
      o.timeoutMs = v;
    } else if (a === "-h" || a === "--help") o.command = "help";
    else if (!o.command || o.command === "help") {
      if (a === "status" || a === "doctor" || a === "help") o.command = a;
      else throw new Error(`未知子命令：${sanitize(a, 40)}`);
    } else throw new Error(`未知参数：${sanitize(a, 40)}`);
  }
  return o;
}

function readToken() {
  try {
    return readFileSync(join(DOT_DIR, "bridge-token"), "utf8").trim();
  } catch {
    return null;
  }
}

async function httpGetJson(path, token, timeoutMs) {
  const headers = token ? { "x-dot-bridge-token": token } : {};
  try {
    const res = await fetch(`${BRIDGE_BASE}${path}`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 按不可解析处理 */ }
    return { status: res.status, ok: res.ok, json };
  } catch (err) {
    return { status: 0, ok: false, json: null, error: sanitize(err?.message ?? err, 100) };
  }
}

function portPids() {
  let out = "";
  try {
    out = execFileSync("netstat", ["-ano"], { encoding: "utf8", timeout: 8000 });
  } catch {
    return new Map();
  }
  const map = new Map();
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line);
    if (m) map.set(Number(m[2]), { addr: m[1], pid: Number(m[3]) });
  }
  return map;
}

function scheduledTasks() {
  return SCHEDULED_TASKS.map((name) => {
    try {
      const out = execFileSync("schtasks.exe", ["/Query", "/TN", name, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        timeout: 8000,
      });
      const first = out.trim().split(/\r?\n/)[0] ?? "";
      const cols = first.split('","');
      return { name, registered: cols.length >= 2, nextRun: sanitize(cols[1]?.replace(/^"|"$/g, ""), 40) };
    } catch {
      return { name, registered: false, nextRun: null };
    }
  });
}

function fileState(f) {
  try {
    const st = statSync(f.path);
    return { key: f.key, label: f.label, exists: true, size: st.size, mtime: st.mtime.toISOString() };
  } catch {
    return { key: f.key, label: f.label, exists: false, size: null, mtime: null };
  }
}

function safeJson(fn) {
  try { return fn(); } catch { return null; }
}

function configSummary() {
  const cfg = safeJson(() => JSON.parse(readFileSync(join(DOT_DIR, "config.json"), "utf8"))) ?? {};
  return {
    mobileAccessMode: cfg.mobile_access?.mode ?? "loopback（默认）",
    phoneEnabled: cfg.phone?.enabled ?? null,
    xiaozhiLanConfigured: Boolean(cfg.xiaozhi?.lan_base_url),
    notifyEnabled: cfg.notify?.enabled ?? null,
    proactiveEnabled: cfg.proactive?.enabled ?? null,
    autoApproveMaxTier: cfg.approvals?.auto_approve_max_tier ?? null,
    voiceEnabledInConfig: cfg.voice?.enabled ?? null,
  };
}

function keeperStartMissing() {
  const cfg = safeJson(() => JSON.parse(readFileSync(join(DOT_DIR, "keeper-start.json"), "utf8")));
  if (!cfg) return null;
  const missing = Array.isArray(cfg._missing) ? cfg._missing.map((x) => sanitize(x, 80)) : [];
  return { missingCount: missing.length, missing: missing.slice(0, 8) };
}

async function recentFailedTasks(limit = 5) {
  const dbPath = join(DOT_DIR, "ledger", "dot.db");
  if (!existsSync(dbPath)) return { available: false, reason: "账本文件不存在", failedCount: 0, items: [] };
  let DatabaseSync;
  try {
    // node:sqlite 在 Node 24 仍是实验模块；只压掉这一条 stderr 警告，保持纯文本输出干净。
    const origWarn = process.emitWarning;
    process.emitWarning = (warning, ...rest) => {
      const name = warning?.name ?? (typeof rest[0] === "string" ? rest[0] : null);
      if (name === "ExperimentalWarning" && /SQLite/i.test(String(warning?.message ?? warning))) return;
      return origWarn.call(process, warning, ...rest);
    };
    try { ({ DatabaseSync } = await import("node:sqlite")); } finally { process.emitWarning = origWarn; }
  } catch (err) {
    return { available: false, reason: sanitize(err?.message ?? err, 80), failedCount: 0, items: [] };
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const total = db.prepare("SELECT COUNT(*) n FROM tasks WHERE state = 'failed'").get().n;
    const rows = db.prepare(
      "SELECT id, updated_at, state_reason, substr(intent, 1, 90) intent FROM tasks WHERE state = 'failed' ORDER BY updated_at DESC LIMIT ?",
    ).all(limit);
    return {
      available: true,
      reason: null,
      failedCount: total,
      items: rows.map((r) => ({
        id: sanitize(r.id, 40),
        updatedAt: sanitize(r.updated_at, 30),
        reason: sanitize(r.state_reason, 120),
        intent: sanitize(r.intent, 90),
      })),
    };
  } catch (err) {
    return { available: false, reason: sanitize(err?.message ?? err, 80), failedCount: 0, items: [] };
  } finally {
    try { db?.close(); } catch { /* 忽略 */ }
  }
}

async function collect(timeoutMs) {
  const token = readToken();
  const [health, doctor, models, bridgeStatus] = await Promise.all([
    httpGetJson("/health", token, timeoutMs),
    httpGetJson("/api/doctor", token, timeoutMs),
    httpGetJson("/bridge/v2/models", token, timeoutMs),
    httpGetJson("/bridge/v2/health", token, timeoutMs),
  ]);
  const reachable = health.status === 200 && health.json?.ok === true;
  const h = reachable ? health.json : {};
  const d = doctor.json?.ok === true ? doctor.json : null;
  const m = models.json?.ok === true ? models.json : null;
  const s = bridgeStatus.json?.ok === true ? bridgeStatus.json : null;

  const net = portPids();
  const ports = PORTS.map((p) => ({
    name: p.name,
    port: p.port,
    listening: net.has(p.port),
    pid: net.get(p.port)?.pid ?? null,
    addr: net.get(p.port)?.addr ?? null,
  }));

  const bridge = {
    reachable,
    httpStatus: health.status,
    error: reachable ? null : health.error ?? (health.status ? `HTTP ${health.status}` : "连接失败"),
    name: h.name ?? null,
    version: h.version ?? null,
    uptimeS: h.uptime_s ?? null,
    tokenConfigured: h.token?.configured ?? null,
    brainOnline: h.brain?.online ?? null,
    brainMode: h.brain?.mode ?? null,
    configError: h.config_error ? sanitize(h.config_error, 160) : null,
    admissionAllowed: h.admission?.allowed ?? null,
    accessMode: h.access?.mode ?? null,
    accessDescription: h.access?.description ? sanitize(h.access.description, 120) : null,
    approvalForwardEnabled: h.approval_forward?.enabled ?? null,
    voice: h.voice
      ? {
          enabled: h.voice.enabled ?? null,
          tts: h.voice.tts ?? null,
          asr: h.voice.asr ?? null,
          keyPresent: h.voice.key_present ?? null,
          reason: h.voice.reason ? sanitize(h.voice.reason, 120) : null,
        }
      : null,
    openTasks: s?.open_tasks ?? null,
    openApprovals: s?.open_approvals ?? null,
  };

  const doctorChecks = d
    ? {
        overall: d.overall ?? null,
        blocked: d.blocked === true,
        updatedAt: d.updatedAt ?? null,
        items: (Array.isArray(d.items) ? d.items : []).map((x) => ({
          id: sanitize(x.id, 40),
          state: x.state ?? null,
          blocks: x.blocks === true,
          detail: sanitize(x.detail, 140),
        })),
      }
    : null;

  const files = FILES.map(fileState);
  const cfg = configSummary();
  const keeper = { tasks: scheduledTasks(), keeperStart: keeperStartMissing() };
  const ledger = await recentFailedTasks();

  const severe = [];
  const warnings = [];
  if (!reachable) severe.push(`桥 ${BRIDGE_PORT} 不可达（${bridge.error}）`);
  if (bridge.tokenConfigured === false) severe.push("桥 token 未配置");
  if (bridge.configError) severe.push(`桥配置错误：${bridge.configError}`);
  if (bridge.brainOnline === false) severe.push("大脑在线状态为 false");
  if (bridge.admissionAllowed === false) severe.push("桥准入拒绝（admission.allowed=false）");
  if (doctorChecks?.blocked) severe.push("桥体检报告 blocked=true");
  for (const it of doctorChecks?.items ?? []) {
    if (it.blocks && it.state === "red") severe.push(`体检项 ${it.id} 红灯`);
    else if (it.state === "red" || it.state === "yellow") warnings.push(`${it.id}=${it.state}`);
  }
  if (m && Array.isArray(m.invalid_tiers) && m.invalid_tiers.length > 0) warnings.push(`模型档位无效：${m.invalid_tiers.join(",")}`);
  if (!ledger.available) warnings.push(`最近失败任务跳过：${ledger.reason}`);

  return {
    generatedAt: new Date().toISOString(),
    ok: severe.length === 0,
    severe,
    warnings,
    environment: {
      node: process.version,
      os: `${platform()} ${arch()} ${release()}`,
      osVersion: osVersion(),
    },
    ports,
    bridge,
    models: m
      ? {
          tiers: m.tiers ?? null,
          availableCount: Array.isArray(m.available_models) ? m.available_models.length : null,
          providersCount: Array.isArray(m.providers) ? m.providers.length : null,
          invalidTiers: m.invalid_tiers ?? [],
        }
      : null,
    configSummary: cfg,
    keeper,
    files,
    doctorChecks,
    optionalDeps: {
      localVoiceScript: files.some((f) => f.key === "localVoice" && f.exists),
      bundledZcode: files.some((f) => f.key === "zcodeBundled" && f.exists),
      zcodeEnvConfigured: Boolean(process.env.ZCODE_CJS || process.env.ZCODE_EXE),
      emailConfig: files.some((f) => f.key === "emailConfig" && f.exists),
    },
    ledger,
  };
}

function uptimeText(sec) {
  if (!Number.isFinite(sec)) return "未知";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h}h${m}m` : `${m}m`;
}

function printStatus(r) {
  const b = r.bridge;
  const gw = r.ports.find((p) => p.port === 18789);
  console.log("Charlie status（只读）");
  console.log(`桥 ${BRIDGE_PORT}：${b.reachable ? "在线" : "不可达"}（HTTP ${b.httpStatus}${b.reachable ? `，${b.name ?? "dot-bridge"} ${b.version ?? ""}，运行 ${uptimeText(b.uptimeS)}` : `，${b.error}`}）`);
  console.log(`网关 18789：${gw?.listening ? `LISTENING PID ${gw.pid}` : "未监听"}；大脑在线：${b.brainOnline === null ? "未知" : b.brainOnline}`);
  if (r.models?.tiers) {
    const t = r.models.tiers;
    console.log(`模型三档：cheap=${t.cheap ?? "-"} / balanced=${t.balanced ?? "-"} / strong=${t.strong ?? "-"}（可选 ${r.models.availableCount ?? 0}）`);
  } else console.log("模型三档：读不到（桥可达时由 /bridge/v2/models 提供）");
  console.log(`手机接入：${b.accessMode ?? r.configSummary.mobileAccessMode}${b.accessDescription ? `（${b.accessDescription}）` : ""}；开放任务 ${b.openTasks ?? "-"} / 待批 ${b.openApprovals ?? "-"}`);
  console.log(`语音：${b.voice ? `enabled=${b.voice.enabled} tts=${b.voice.tts} asr=${b.voice.asr} key_present=${b.voice.keyPresent}` : "读不到"}`);
  if (b.configError) console.log(`配置错误：${b.configError}`);
}

function printDoctor(r) {
  console.log("Charlie doctor（只读，输出已脱敏）");
  console.log("[1] 运行环境");
  console.log(`  Node: ${r.environment.node}  系统: ${r.environment.os} (${r.environment.osVersion})`);
  console.log(`  探测时间: ${r.generatedAt}`);

  console.log("[2] 端口与进程（netstat LISTENING）");
  for (const p of r.ports) {
    console.log(`  ${String(p.port).padEnd(6)} ${p.name.padEnd(16)} ${p.listening ? `PID ${p.pid} (${p.addr})` : "未监听"}`);
  }
  const b = r.bridge;
  console.log(`  桥 ${BRIDGE_PORT}：${b.reachable ? `HTTP ${b.httpStatus} ${b.name ?? ""} ${b.version ?? ""} 运行 ${uptimeText(b.uptimeS)}` : `不可达（${b.error}）`}`);
  console.log(`  大脑 online=${b.brainOnline ?? "未知"} mode=${b.brainMode ?? "未知"}；配置错误=${b.configError ?? "无"}；准入=${b.admissionAllowed ?? "未知"}；审批转发=${b.approvalForwardEnabled ?? "未知"}`);

  console.log("[3] keeper 与计划任务");
  for (const t of r.keeper.tasks) {
    console.log(`  ${t.name}: ${t.registered ? `已注册（下次 ${t.nextRun ?? "未知"}）` : "未注册/查不到"}`);
  }
  const ks = r.keeper.keeperStart;
  console.log(`  keeper-start.json: ${ks ? `存在，_missing ${ks.missingCount} 项${ks.missing.length > 0 ? `（${ks.missing.join("、")}）` : ""}` : "缺失或无法解析"}`);

  console.log("[4] 配置与 token 文件（只查存在性，不输出内容）");
  for (const f of r.files) console.log(`  ${f.label}: ${f.exists ? "存在" : "缺失"}`);

  console.log("[5] 手机 / 语音 / 远程接入摘要");
  const c = r.configSummary;
  console.log(`  手机接入: ${b.accessMode ?? c.mobileAccessMode}${b.accessDescription ? `（${b.accessDescription}）` : ""}`);
  console.log(`  语音: ${b.voice ? `enabled=${b.voice.enabled} tts=${b.voice.tts} asr=${b.voice.asr} key_present=${b.voice.keyPresent}${b.voice.reason ? ` 原因=${b.voice.reason}` : ""}` : "读不到"}`);
  console.log(`  配置摘要: phone.enabled=${c.phoneEnabled} xiaozhi.lan_base_url=${c.xiaozhiLanConfigured ? "已配置" : "未配置"} notify.enabled=${c.notifyEnabled} proactive.enabled=${c.proactiveEnabled}`);
  console.log(`  模型三档: ${r.models?.tiers ? `cheap/balanced/strong=${r.models.tiers.cheap}/${r.models.tiers.balanced}/${r.models.tiers.strong}（可选 ${r.models.availableCount}，无效 ${r.models.invalidTiers.length}）` : "读不到"}`);

  console.log("[6] 可选依赖与桥体检项（只读）");
  const od = r.optionalDeps;
  console.log(`  本地文件: local-voice.py=${od.localVoiceScript ? "有" : "无"} 内嵌 zcode.cjs=${od.bundledZcode ? "有" : "无"} ZCODE 环境变量=${od.zcodeEnvConfigured ? "已配置" : "未配置"} email.json=${od.emailConfig ? "有" : "无"}`);
  const dc = r.doctorChecks;
  if (dc) {
    console.log(`  桥体检总体: ${dc.overall ?? "未知"}（blocked=${dc.blocked}，${dc.items.length} 项）`);
    for (const it of dc.items) console.log(`  [${it.state}] ${it.id}${it.blocks ? "（挡派单）" : ""}：${it.detail}`);
  } else console.log("  桥体检项：读不到（/api/doctor 不可用）");

  console.log("[7] 最近失败任务（账本只读）");
  const l = r.ledger;
  if (!l.available) console.log(`  跳过：${l.reason}`);
  else {
    console.log(`  账本存在；失败任务 ${l.failedCount} 条，列最近 ${l.items.length} 条：`);
    for (const it of l.items) console.log(`  ${it.id} ${it.updatedAt} ${it.reason || "-"} | ${it.intent || "-"}`);
  }

  console.log(r.ok
    ? `结论：无严重问题${r.warnings.length > 0 ? `（${r.warnings.length} 条警告：${r.warnings.slice(0, 6).join("、")}）` : ""}`
    : `结论：发现 ${r.severe.length} 项严重问题：${r.severe.join("；")}`);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n${HELP}`);
    process.exitCode = 2;
    return;
  }
  if (opts.command === "help") {
    process.stdout.write(HELP);
    return;
  }
  const r = await collect(opts.timeoutMs);
  const out = opts.command === "doctor" ? r : {
    command: "status",
    generatedAt: r.generatedAt,
    ok: r.ok,
    bridge: r.bridge,
    models: r.models,
    configSummary: r.configSummary,
    severe: r.severe,
  };
  if (opts.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  else if (opts.command === "doctor") printDoctor(r);
  else printStatus(r);
  process.exitCode = r.ok ? 0 : 1;
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === (await import("node:url")).pathToFileURL(process.argv[1]).href;
if (invokedDirectly) await main();
