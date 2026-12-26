// 行情切片独立健康检查（2026-12-26 新增，任务2 v6）。
// 只读 market-brief 留下的 runs.jsonl / health-state.json，不 import 行情执行模块（market-brief.mjs），
// 自己只写 health-alerts.jsonl / health-state.json（与 market-brief 同一状态目录）。
//
// 用法：
//   node build/tools/market-health-check.mjs --slice-check=09:35|10:30|14:30|15:05
//   node build/tools/market-health-check.mjs --boot
//   可选：--dry-run（不调桥，只写 health-alerts.jsonl）、--state-dir <path>、--calendar <path>
// 时区固定 Asia/Shanghai（UTC+8，不依赖系统时区）；默认状态目录 ~/.allbot/dot/state/market-brief/
//   （可用 MARKET_BRIEF_STATE_DIR 或 --state-dir 覆盖）。
// 规则：
//   - 周末不查（不改 last-health-confirmed-at、不告警）。
//   - 工作日节假日（日历 holidays）静默通过，更新时间。
//   - 工作日两表都没有（日历缺失）单独发至多一条「日历缺失待人工确认」（key=health:<日期>:calendar:missing），
//     不与缺片告警混；重复触发只记 dedup_hit。
//   - 交易日切片检查：该切片有 done（outcome=ok|skip|push 都算）→ 不缺片；跳过类 done(skip) 不算缺片；
//     无 done 但有 5 分钟内的 started → 视为进行中不算缺片；started 超 5 分钟无 done 或 failed 无 done 或没有任何记录 → 缺片。
//     缺片告警 key=health:<日期>:<切片>:missing，category=missing_slice。
//   - --boot：读 health-state.json 的 last-health-confirmed-at，枚举该时间到现在所有交易日 × 4 切片，
//     只统计「切片时刻 + 5 分钟」已过的（排除未到点与区间前已确认的）；缺片汇总成一条告警（总数 + 前 10 条），
//     key=health:<日期>:catchup:missing，category=catchup_missing；区间内无交易日不告警但仍更新时间。
//     last-health-confirmed-at 缺失/非法时不做补查、只更新时间（无法确定区间）。
//   - 告警流程：先写 health-alerts.jsonl（时间、category、明细、送达状态先记 pending/dry_run），再尝试 outbox
//     （notice 带 key=health:<日期>:<切片>:<类别>，网关 outbox 按 key 持久去重）；随后把送达状态回写该行。
//   - 任一模式检查完成（周末除外）都更新 last-health-confirmed-at = 当前时间。
// 残余风险：计划任务全被禁用或整日关机时本脚本不会运行；只能在下次开机/登录的 --boot 里一次性发现缺失。

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { readNotifyChatId } from "./market-digest.mjs";
import { createBridgeRequester } from "./feishu-message-pipeline.mjs";

export const SHANGHAI_OFFSET_MS = 8 * 60 * 60_000;
export const SLICES = ["09:35", "10:30", "14:30", "15:05"];
export const CLAIM_STALE_MS = 5 * 60_000;
export const DEFAULT_CALENDAR_PATH = join(import.meta.dirname, "trading-days-2026.json");

export function shanghaiParts(date) {
  const shifted = new Date(date.getTime() + SHANGHAI_OFFSET_MS);
  const iso = shifted.toISOString();
  return { date: iso.slice(0, 10), hhmm: iso.slice(11, 16), weekday: shifted.getUTCDay(), at: date.toISOString() };
}

export function shanghaiWallToUtcMs(dateStr, hhmm) {
  const hhmmss = hhmm.length === 5 ? `${hhmm}:00` : hhmm;
  return Date.parse(`${dateStr}T${hhmmss}+08:00`);
}

export function weekdayOfDate(dateStr) {
  return new Date(shanghaiWallToUtcMs(dateStr, "00:00") + SHANGHAI_OFFSET_MS).getUTCDay();
}

export function resolveStateDir({ homeDir = homedir(), env = process.env, override = "" } = {}) {
  if (override) return override;
  if (env.MARKET_BRIEF_STATE_DIR) return env.MARKET_BRIEF_STATE_DIR;
  return join(homeDir, ".allbot", "dot", "state", "market-brief");
}

export function loadCalendar({ calendarPath = DEFAULT_CALENDAR_PATH, readFile = readFileSync } = {}) {
  try {
    const raw = JSON.parse(readFile(calendarPath, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    return {
      year: typeof raw.year === "number" ? raw.year : null,
      holidays: new Set(Array.isArray(raw.holidays) ? raw.holidays : []),
      tradingDays: new Set(Array.isArray(raw.tradingDays) ? raw.tradingDays : []),
      note: typeof raw.note === "string" ? raw.note : "",
    };
  } catch {
    return null;
  }
}

export function normalizeCalendar(calendar) {
  if (calendar === null || calendar === undefined) return null;
  if (calendar instanceof Set) return calendar;
  if (Array.isArray(calendar)) return new Set(calendar);
  if (typeof calendar !== "object") return null;
  const toSet = (v) => (v instanceof Set ? v : Array.isArray(v) ? new Set(v) : new Set());
  return {
    year: typeof calendar.year === "number" ? calendar.year : null,
    holidays: toSet(calendar.holidays),
    tradingDays: toSet(calendar.tradingDays),
    note: typeof calendar.note === "string" ? calendar.note : "",
  };
}

export function classifyDay(dateStr, weekday, calendar) {
  if (weekday === 0 || weekday === 6) return "weekend";
  const cal = normalizeCalendar(calendar);
  if (cal === null) return "calendar_missing";
  if (cal.holidays.has(dateStr)) return "holiday";
  if (cal.tradingDays.has(dateStr)) return "trading";
  if (cal.year !== null && cal.year !== Number(dateStr.slice(0, 4))) return "calendar_missing";
  return "calendar_missing";
}

function readJsonlFile(readFile, path) {
  let raw = "";
  try {
    raw = readFile(path, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      const row = JSON.parse(line);
      if (row !== null && typeof row === "object") out.push(row);
    } catch {
      /* 跳过坏行 */
    }
  }
  return out;
}

function appendJsonl(path, row) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(row)}\n`, "utf8");
}

export function atomicWriteJson(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

export function loadHealthState(statePath, readFile = readFileSync) {
  try {
    const raw = JSON.parse(readFile(statePath, "utf8"));
    if (raw && typeof raw === "object") {
      return {
        "last-health-confirmed-at": typeof raw["last-health-confirmed-at"] === "string" ? raw["last-health-confirmed-at"] : "",
        alertKeys: raw.alertKeys && typeof raw.alertKeys === "object" ? raw.alertKeys : {},
      };
    }
  } catch {
    /* 文件不存在/坏 JSON 当空 */
  }
  return { "last-health-confirmed-at": "", alertKeys: {} };
}

function saveHealthState(statePath, state) {
  atomicWriteJson(statePath, state);
}

export function updateHealthAlertDelivery(alertPath, key, generatedAt, delivery, deliveryDetail = "") {
  const rows = readJsonlFile(readFileSync, alertPath);
  let changed = false;
  for (const row of rows) {
    if (row.key === key && row.generatedAt === generatedAt) {
      row.delivery = delivery;
      if (deliveryDetail !== "") row.deliveryDetail = deliveryDetail;
      changed = true;
    }
  }
  if (!changed) return;
  const tmp = `${alertPath}.${process.pid}.${Date.now()}.tmp`;
  mkdirSync(dirname(alertPath), { recursive: true });
  writeFileSync(tmp, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  renameSync(tmp, alertPath);
}

function classifySendError(err) {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  if (/timeout|aborted|abort/i.test(msg)) return { outcome: "uncertain", detail: `读超时/中断：${msg.slice(0, 160)}` };
  return { outcome: "retryable", detail: `发送异常：${msg.slice(0, 160)}` };
}

function classifyBridgeResponse(res) {
  const status = Number(res?.status ?? 0);
  const body = res?.body ?? {};
  const detail = `HTTP ${status} ${JSON.stringify(body).slice(0, 160)}`;
  if (status >= 200 && status < 300) {
    if (body?.accepted === true) return { outcome: "sent", detail: `HTTP ${status}` };
    return { outcome: "permanent", detail: `HTTP ${status} 未返回 accepted` };
  }
  if (status === 429) return { outcome: "retryable", detail };
  if (status >= 400 && status < 500) return { outcome: "permanent", detail };
  const msg = String(body?.message ?? "");
  if (/timeout|aborted|abort/i.test(msg)) return { outcome: "uncertain", detail: `${detail}（读超时）` };
  return { outcome: "retryable", detail };
}

export function buildBridgeSender({ homeDir = homedir(), readFile = readFileSync, fetchImpl = fetch, env = process.env } = {}) {
  const requester = createBridgeRequester({ homeDir, readFile, fetchImpl, env, timeoutMs: 10_000, api: "v2" });
  return async function sendEvent(event) {
    let res;
    try {
      res = await requester("outbox/events", { method: "POST", body: event });
    } catch (err) {
      return classifySendError(err);
    }
    return classifyBridgeResponse(res);
  };
}

/**
 * 判定某交易日某切片的完成状态。
 * 有 done（任意 outcome）→ 不缺片（跳过类 done(skip) 也不算缺片）；
 * 无 done 时：最近 started 在 5 分钟内且其后无 failed → 进行中；否则缺片。
 */
export function sliceStatus(records, date, slice, nowMs) {
  const rel = records.filter((r) => r.date === date && r.slice === slice);
  const done = rel.find((r) => r.type === "done");
  if (done) return { done: true, outcome: done.outcome ?? "", reason: done.reason ?? "", missing: false };
  let lastStarted = null;
  let lastFailedAt = null;
  for (const r of rel) {
    if (r.type === "started") {
      lastStarted = r;
      lastFailedAt = null;
    } else if (r.type === "failed") {
      lastFailedAt = r.at ?? "";
    }
  }
  if (lastStarted && !lastFailedAt) {
    const startedMs = Date.parse(lastStarted.at);
    const age = nowMs - startedMs;
    if (Number.isFinite(startedMs) && age <= CLAIM_STALE_MS) {
      return { done: false, inProgress: true, missing: false, startedAt: lastStarted.at };
    }
    return { done: false, missing: true, reason: `started 超 5 分钟无 done（${lastStarted.at}）` };
  }
  if (lastFailedAt) return { done: false, missing: true, reason: `failed 无 done（${lastFailedAt}）` };
  return { done: false, missing: true, reason: "无运行记录" };
}

async function emitAlert(ctx, { category, date, slice, key, text, detail }) {
  const { alertPath, healthState, nowIso, push, sender, resolveChatId, log } = ctx;
  const existingRows = readJsonlFile(readFileSync, alertPath);
  const already = Boolean(healthState.alertKeys[key]) || existingRows.some((r) => r.key === key);
  if (already) {
    appendJsonl(alertPath, {
      generatedAt: nowIso,
      category,
      date,
      slice: slice ?? null,
      key,
      detail,
      delivery: "dedup_hit",
    });
    log(`告警重复触发，dedup_hit：${key}`);
    return { key, dedup: true, delivery: "dedup_hit" };
  }
  const row = {
    generatedAt: nowIso,
    category,
    date,
    slice: slice ?? null,
    key,
    detail,
    delivery: push ? "pending" : "dry_run",
  };
  appendJsonl(alertPath, row);
  healthState.alertKeys[key] = nowIso;
  saveHealthState(ctx.healthStatePath, healthState);
  if (!push) return { key, dedup: false, delivery: "dry_run" };
  let res;
  try {
    const chatId = resolveChatId();
    res = await sender({ kind: "notice", chatId, text, key });
  } catch (err) {
    res = classifySendError(err);
  }
  const delivery =
    res?.outcome === "sent"
      ? "sent"
      : res?.outcome === "permanent"
        ? "failed"
        : res?.outcome === "uncertain"
          ? "uncertain"
          : "pending";
  updateHealthAlertDelivery(alertPath, key, nowIso, delivery, res?.detail ?? "");
  return { key, dedup: false, delivery };
}

/**
 * 健康检查入口。mode: "slice"（需传 slice）或 "boot"。
 * push=false 为 dry-run（不调桥，只写 health-alerts.jsonl）。
 */
export async function runHealthCheck({
  mode = "slice",
  slice = "",
  clock = () => new Date(),
  stateDir = "",
  homeDir = homedir(),
  env = process.env,
  readFile = readFileSync,
  calendar,
  calendarPath = "",
  sendImpl = null,
  fetchImpl = fetch,
  push = true,
  log = console.log,
} = {}) {
  if (mode !== "slice" && mode !== "boot") throw new Error(`未知模式：${String(mode)}`);
  if (mode === "slice" && !SLICES.includes(slice)) {
    throw new Error(`未知切片：${String(slice)}（允许 ${SLICES.join("/")}）`);
  }
  const now = clock();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const parts = shanghaiParts(now);
  const today = parts.date;

  if (mode === "slice" && (parts.weekday === 0 || parts.weekday === 6)) {
    log(`周末不查：${today}`);
    return { mode, checked: false, reason: "weekend" };
  }

  const dir = resolveStateDir({ homeDir, env, override: stateDir });
  const runsPath = join(dir, "runs.jsonl");
  const healthStatePath = join(dir, "health-state.json");
  const alertPath = join(dir, "health-alerts.jsonl");
  const cal =
    calendar !== undefined
      ? calendar
      : loadCalendar({ calendarPath: calendarPath || env.MARKET_BRIEF_CALENDAR_PATH || DEFAULT_CALENDAR_PATH, readFile });
  const records = readJsonlFile(readFileFrom(readFile), runsPath);
  const healthState = loadHealthState(healthStatePath, readFileFrom(readFile));
  const sender = sendImpl ?? buildBridgeSender({ homeDir, readFile, fetchImpl, env });
  const resolveChatId = () => {
    const chatId = readNotifyChatId({ homeDir, readFile });
    if (chatId === "") {
      throw new Error("没配 notify.feishu_app_chat_id：在 ~/.allbot/dot/config.json 的 notify.feishu_app_chat_id 里填会话 id");
    }
    return chatId;
  };
  const ctx = { alertPath, healthState, healthStatePath, nowIso, push, sender, resolveChatId, log };
  const finish = (extra) => {
    healthState["last-health-confirmed-at"] = nowIso;
    saveHealthState(healthStatePath, healthState);
    return { mode, checked: true, at: nowIso, ...extra };
  };

  if (mode === "slice") {
    const dayClass = classifyDay(today, parts.weekday, cal);
    if (dayClass === "holiday") {
      log(`${today} 休市日，健康检查静默通过`);
      return finish({ alert: false, reason: "holiday" });
    }
    if (dayClass === "calendar_missing") {
      const key = `health:${today}:calendar:missing`;
      const text = `【日历缺失待人工确认】${today} 是工作日但不在交易日历/节假日表中，行情切片状态无法判断，请人工确认日历。`;
      const alert = await emitAlert(ctx, {
        category: "calendar_missing",
        date: today,
        slice,
        key,
        text,
        detail: "工作日不在交易日历/节假日表中，待人工确认",
      });
      log(`${today} 日历缺失，已发/去重日历缺失告警`);
      return finish({ alert: true, reason: "calendar_missing", alertResult: alert });
    }
    const status = sliceStatus(records, today, slice, nowMs);
    if (!status.missing) {
      log(`${today} ${slice} 正常（${status.done ? `done=${status.outcome || "ok"}` : "进行中"}）`);
      return finish({ alert: false, done: status.done, inProgress: Boolean(status.inProgress) });
    }
    const key = `health:${today}:${slice}:missing`;
    const text = `【行情切片缺失】${today} ${slice} 未完成：${status.reason}`;
    const alert = await emitAlert(ctx, {
      category: "missing_slice",
      date: today,
      slice,
      key,
      text,
      detail: status.reason,
    });
    log(`${today} ${slice} 缺片：${status.reason}`);
    return finish({ alert: true, reason: "missing_slice", missing: status.reason, alertResult: alert });
  }

  // —— --boot：补查上次确认以来漏掉的切片 ——
  const lastRaw = healthState["last-health-confirmed-at"];
  const lastMs = Date.parse(lastRaw);
  const missing = [];
  const calendarMissing = [];
  if (Number.isFinite(lastMs)) {
    const lastParts = shanghaiParts(new Date(lastMs));
    const startMs = shanghaiWallToUtcMs(lastParts.date, "00:00");
    const endMs = shanghaiWallToUtcMs(today, "00:00");
    for (let ms = startMs; ms <= endMs; ms += 86_400_000) {
      const dateStr = new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
      const weekday = weekdayOfDate(dateStr);
      const dayClass = classifyDay(dateStr, weekday, cal);
      if (dayClass === "calendar_missing") {
        calendarMissing.push(dateStr);
        continue;
      }
      if (dayClass !== "trading") continue;
      for (const sliceName of SLICES) {
        const dueMs = shanghaiWallToUtcMs(dateStr, sliceName) + CLAIM_STALE_MS;
        if (dueMs <= lastMs) continue;
        if (dueMs > nowMs) continue;
        const status = sliceStatus(records, dateStr, sliceName, nowMs);
        if (status.missing) missing.push({ date: dateStr, slice: sliceName, reason: status.reason });
      }
    }
  } else {
    log("health-state 没有有效的 last-health-confirmed-at，跳过补查只更新时间");
  }

  const alerts = [];
  if (calendarMissing.length > 0) {
    const key = `health:${today}:calendar:missing`;
    const head = calendarMissing.slice(0, 10).join("、");
    const more = calendarMissing.length > 10 ? ` 等 ${calendarMissing.length} 天` : "";
    const text = `【日历缺失待人工确认】${head}${more} 是工作日但不在交易日历/节假日表中，行情切片状态无法判断，请人工确认日历。`;
    const alert = await emitAlert(ctx, {
      category: "calendar_missing",
      date: today,
      slice: null,
      key,
      text,
      detail: `日历缺失 ${calendarMissing.length} 天：${head}${more}`,
    });
    alerts.push(alert);
  }
  if (missing.length > 0) {
    const key = `health:${today}:catchup:missing`;
    const lines = missing.slice(0, 10).map((m) => `${m.date} ${m.slice}（${m.reason}）`);
    const tail = missing.length > 10 ? `\n…其余 ${missing.length - 10} 条略` : "";
    const text = `【行情切片补查】自 ${lastRaw} 以来缺失 ${missing.length} 个切片：\n${lines.join("\n")}${tail}`;
    const alert = await emitAlert(ctx, {
      category: "catchup_missing",
      date: today,
      slice: null,
      key,
      text,
      detail: `总数 ${missing.length}；前 10 条：${lines.join("；")}${tail.replace(/\n/g, " ")}`,
    });
    alerts.push(alert);
    log(`补查缺失 ${missing.length} 个切片`);
  } else if (calendarMissing.length === 0) {
    log(`补查区间 ${lastRaw || "(空)"} → ${nowIso}：无缺失切片`);
  }
  return finish({
    alert: alerts.length > 0,
    missingCount: missing.length,
    calendarMissingCount: calendarMissing.length,
    alerts,
  });
}

function readFileFrom(readFile) {
  return typeof readFile === "function" ? readFile : readFileSync;
}

function parseArgs(argv) {
  const out = { mode: "slice", slice: "", stateDir: "", calendarPath: "", push: true };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--boot") out.mode = "boot";
    else if (a === "--dry-run") out.push = false;
    else if (a.startsWith("--slice-check=")) {
      out.mode = "slice";
      out.slice = a.slice("--slice-check=".length);
    } else if (a === "--slice-check") {
      out.mode = "slice";
      out.slice = String(argv[i + 1] ?? "");
      i += 1;
    } else if (a === "--state-dir") {
      out.stateDir = String(argv[i + 1] ?? "");
      i += 1;
    } else if (a.startsWith("--state-dir=")) out.stateDir = a.slice("--state-dir=".length);
    else if (a === "--calendar") {
      out.calendarPath = String(argv[i + 1] ?? "");
      i += 1;
    } else if (a.startsWith("--calendar=")) out.calendarPath = a.slice("--calendar=".length);
  }
  return out;
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const args = parseArgs(process.argv.slice(2));
  const hasExplicitMode = process.argv.includes("--boot") || process.argv.some((a) => a.startsWith("--slice-check"));
  if (!hasExplicitMode) {
    console.error("用法：node market-health-check.mjs --slice-check=<09:35|10:30|14:30|15:05> | --boot [--dry-run]");
    process.exitCode = 2;
  } else {
    await runHealthCheck({
      mode: args.mode,
      slice: args.slice,
      stateDir: args.stateDir,
      calendarPath: args.calendarPath,
      push: args.push,
    }).catch((err) => {
      console.error(`健康检查失败：${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  }
}
