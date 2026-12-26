// 确定性 A 股行情简报（不花模型 token）。
// 数据源：东财 push2 ulist 为主（带每只指数的涨跌家数、昨收 f18、行情时间 f124），新浪 hq.sinajs.cn 兜底（只有点位/涨跌幅/昨收/日期时间）。
// 涨跌家数口径：两市 = 上证指数（1.000001）成分 + 深证成指（0.399001）成分 的 f104/f105/f106 求和；
//   创业板指（0.399006）成分是深市子集，不计入，避免重复。
// 发送：走桥 v2 的 notice 出口（复用 market-digest.mjs 的 sendViaBridge）。
// --push 默认只在有值得报的变化时推：状态写到 ~/.allbot/dot/state/market-brief.json
//   （可用 --state <path> 或 MARKET_BRIEF_STATE_PATH 覆盖）。
// 变化阈值（见 evaluateChange）：
//   - 首次运行（无状态）推；
//   - 三大指数任一涨跌幅符号翻转，或涨跌幅绝对值变化 ≥ 0.5 个百分点；
//   - 两市上涨/下跌家数比（up/(up+down)）跨过 0.5（多空翻转）或较上次变化 ≥ 0.2。
// 状态只在上一次「推送成功」时更新，比较基准是上次推出去的内容；持续缓慢漂移累积到阈值才推。
// 用法：node build/tools/market-brief.mjs [--push] [--force] [--state <path>]
// 请求超时：单次 8 秒、失败重试 1 次、整体约 20 秒上限。
//
// —— 切片模式（2026-12-26 新增，任务2 v6） ——
// 用法：node build/tools/market-brief.mjs --slice=09:35|10:30|14:30|15:05 [--push|--dry-run]
//   默认 --dry-run：不调桥，只走评估并把 outbox 行写成 dry_run；注册脚本默认 dry-run，主会话/用户决定何时 --push。
// 时区固定 Asia/Shanghai（UTC+8，不依赖系统时区），时间戳状态存 UTC ISO。
// 状态目录：~/.allbot/dot/state/market-brief/（可用 MARKET_BRIEF_STATE_DIR 或 --state-dir 覆盖）：
//   runs.jsonl（started/done/failed 与结构化 skip 行）、state.json（当日基准/上次成功推送/档位，按交易日隔离）、
//   outbox.json（事件行，主键=事件号）、health-alerts.jsonl / health-state.json（日历缺失告警，与健康检查共用）。
// 两段式运行：claim 先原子追加 started:<交易日|切片>（TTL 5 分钟；已有新鲜 started 跳过；过期 started 由本次执行补写 failed），
//   单切片硬超时 4 分钟（各阶段前检查剩余时间，取数本身有 20 秒上限），结束写 done（outcome=ok|skip|push，带 reason）或 failed。
// 日历：build/tools/trading-days-2026.json（2026 上交所休市安排，见文件 note）。周末不运行；
//   工作日 holidays→静默 done(skip,holiday)；工作日两表都没有→done(skip,calendar_missing) + 发一条「日历缺失待人工确认」告警
//   （当日不重复：key=health:<日期>:calendar:missing），不建基准、不评估、不推。
// 数据新鲜度：快照必须带源时间戳（东财 f124 秒级；新浪第 30/31 字段日期时间）且距当前 ≤2 分钟
//   （15:05 收盘允许 15:00 起 ≤10 分钟）；三大指数齐全；两市涨跌家数 up/down/flat 三项齐全（flat 不可推导）。
//   否则写 done(skip,stale|incomplete) 并记结构化 skip 行（type=skip），不建基准、不评估、不推、不更新 seen。
// 切片规则：
//   09:35 建当日基准（含昨收 prevClose），不推；stale/incomplete 没建成记 skip；晚于 09:40 无状态运行也只建基准不推。
//   10:30 / 14:30 对比上次成功推送快照（无则 09:35 基准）；无基准 skip(no_baseline)，不得用昨收补。
//     相对基准最大 |Δpct| ≥0.5pp 普通（档位 1）、≥1.0pp 重大（档位 2）；0.3≤|Δ|<0.5 不推、不复位、基准不变；
//     |Δ|<0.3 复位档位=0、记 recovered_suppressed、基准=当前快照。
//     档位和基准只在发送结果 sent 后更新；uncertain 不更新，下片可能重复报一次（事件号含 5 分钟桶，不同片不同号）。
//   15:05 独立收盘汇总（type=close），数据新鲜齐全必推一条（含相对昨收和相对上次成功推送变化），结束后档位复位 0。
// 事件号=交易日|类型(change|close)|档位|5分钟桶（桶=切片时刻 floor 到 5 分钟）；outbox 主键=事件号；outbox key=notice:market:<事件号>
//   （网关 outbox 对带 key 的 notice 做持久 store 去重，同 key 不重推）。
// 发送状态机：先原子写 pending → 调桥前原子改 sending（带 attemptAt）→ HTTP 2xx 且 accepted=sent；
//   4xx（除 429）=permanent_failed 不重试；连接拒绝/5xx/429=回 pending 在 TTL 内重试（单次运行最多 3 次尝试）；
//   读超时或发送中崩溃=uncertain 不重试；重启时 pending 在 TTL 内重试、sending→uncertain。
//   TTL：盘中到下一调度切片开始（10:30→14:30，14:30→15:05），收盘到 15:45；到期 expired 不补发。
//   每日最多 10:30、14:30 各 1 条 + 15:05 收盘 1 条 = 3 条；冷却/日上限 6/2h 不启用（切片本身已限频）。

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { readNotifyChatId, sendViaBridge } from "./market-digest.mjs";
import { createBridgeRequester } from "./feishu-message-pipeline.mjs";

export const INDICES = [
  { code: "sh000001", emCode: "000001", name: "上证" },
  { code: "sz399001", emCode: "399001", name: "深证成指" },
  { code: "sz399006", emCode: "399006", name: "创业板指" },
];

// 两市涨跌家数只用沪市 + 深市主板/深成指成分，创业板不计（子集）。
const BREADTH_CODES = new Set(["sh000001", "sz399001"]);

export const EM_URL =
  "https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=f2,f3,f4,f12,f14,f104,f105,f106,f18,f124&secids=1.000001,0.399001,0.399006";
export const SINA_URL = "https://hq.sinajs.cn/list=sh000001,sz399001,sz399006";

export const DEFAULT_TIMEOUT_MS = 8_000;
export const DEFAULT_DEADLINE_MS = 20_000;
export const PCT_DELTA_THRESHOLD = 0.5;
export const BREADTH_RATIO_DELTA = 0.2;
export const BREADTH_MAJORITY = 0.5;

// —— 切片模式常量（固定 Asia/Shanghai，UTC+8 无夏令时） ——
export const SHANGHAI_OFFSET_MS = 8 * 60 * 60_000;
export const SLICES = ["09:35", "10:30", "14:30", "15:05"];
export const SNAPSHOT_MAX_AGE_MS = 2 * 60_000;
export const CLOSE_SNAPSHOT_MAX_AGE_MS = 10 * 60_000;
export const CLAIM_TTL_MS = 5 * 60_000;
export const HARD_TIMEOUT_MS = 4 * 60_000;
export const DEFAULT_CALENDAR_PATH = join(import.meta.dirname, "trading-days-2026.json");
export const DEFAULT_RETRY_DELAYS_MS = [500, 1500];

function toNum(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim().replace(/,/g, "");
  if (s === "" || s === "-") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function signedPct(pct) {
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
}

async function withRetry(fn, { attempts = 2, deadline, clock }) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    if (clock().getTime() >= deadline) break;
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("请求超时");
}

function signalFor(timeoutMs, deadline, clock) {
  const remaining = Math.max(100, deadline - clock().getTime());
  return AbortSignal.timeout(Math.min(timeoutMs, remaining));
}

async function fetchEastmoney({ fetchImpl, timeoutMs, deadline, clock }) {
  const res = await fetchImpl(EM_URL, {
    headers: { Referer: "https://quote.eastmoney.com/" },
    signal: signalFor(timeoutMs, deadline, clock),
  });
  if (!res.ok) throw new Error(`东财 HTTP ${res.status}`);
  const body = await res.json();
  const diff = body?.data?.diff;
  if (!Array.isArray(diff) || diff.length === 0) throw new Error("东财返回空数据");
  const byCode = new Map(diff.map((d) => [String(d.f12), d]));

  const indices = INDICES.map((ind) => {
    const d = byCode.get(ind.emCode);
    const last = toNum(d?.f2);
    const pct = toNum(d?.f3);
    const prevClose = toNum(d?.f18);
    if (!d || last === null || pct === null) {
      return { code: ind.code, name: ind.name, last: null, pct: null, prevClose };
    }
    return { code: ind.code, name: ind.name, last, pct, prevClose };
  });
  if (indices.every((i) => i.last === null)) throw new Error("东财没取到指数点位");

  // 东财 f124：行情更新时间（Unix 秒级）。没有有效值就留 null，切片模式会判 stale。
  let quoteMs = null;
  for (const d of diff) {
    const sec = toNum(d?.f124);
    if (sec !== null && sec > 1_000_000_000) {
      const ms = sec * 1000;
      if (quoteMs === null || ms > quoteMs) quoteMs = ms;
    }
  }
  const quoteAt = quoteMs === null ? null : new Date(quoteMs).toISOString();

  let up = 0;
  let down = 0;
  let flat = 0;
  let breadthOk = true;
  for (const ind of INDICES) {
    if (!BREADTH_CODES.has(ind.code)) continue;
    const d = byCode.get(ind.emCode);
    const u = toNum(d?.f104);
    const dn = toNum(d?.f105);
    const f = toNum(d?.f106);
    if (u === null || dn === null || f === null) {
      breadthOk = false;
      break;
    }
    up += u;
    down += dn;
    flat += f;
  }
  const breadth = breadthOk && up + down > 0 ? { up, down, flat } : null;
  return { indices, breadth, quoteAt };
}

async function fetchSina({ fetchImpl, timeoutMs, deadline, clock }) {
  const res = await fetchImpl(SINA_URL, {
    headers: { Referer: "https://finance.sina.com.cn" },
    signal: signalFor(timeoutMs, deadline, clock),
  });
  if (!res.ok) throw new Error(`新浪 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const text = new TextDecoder("gbk").decode(buf);
  let quoteMs = null;
  const indices = INDICES.map((ind) => {
    const m = new RegExp(`hq_str_${ind.code}="([^"]*)"`).exec(text);
    if (m === null) return { code: ind.code, name: ind.name, last: null, pct: null, prevClose: null };
    const f = m[1].split(",");
    // 新浪字段：0 名称 1 今开 2 昨收 3 最新 … 30 日期 31 时间
    const last = toNum(f[3]);
    const prev = toNum(f[2]);
    if (f[30] && f[31] && /^\d{4}-\d{2}-\d{2}$/.test(f[30]) && /^\d{2}:\d{2}:\d{2}$/.test(f[31])) {
      const ms = Date.parse(`${f[30]}T${f[31]}+08:00`);
      if (Number.isFinite(ms) && (quoteMs === null || ms > quoteMs)) quoteMs = ms;
    }
    if (last === null || prev === null || !(last > 0) || !(prev > 0)) {
      return { code: ind.code, name: ind.name, last: null, pct: null, prevClose: prev };
    }
    return { code: ind.code, name: ind.name, last, pct: ((last - prev) / prev) * 100, prevClose: prev };
  });
  if (indices.every((i) => i.last === null)) throw new Error("新浪没取到指数点位");
  return { indices, breadth: null, quoteAt: quoteMs === null ? null : new Date(quoteMs).toISOString() };
}

/** 取当前行情快照。东财优先，失败降级新浪（无涨跌家数）；两者都失败抛错。 */
export async function fetchMarket({
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deadlineMs = DEFAULT_DEADLINE_MS,
  clock = () => new Date(),
} = {}) {
  const deadline = clock().getTime() + deadlineMs;
  let emErr;
  try {
    const em = await withRetry(() => fetchEastmoney({ fetchImpl, timeoutMs, deadline, clock }), {
      deadline,
      clock,
    });
    return { at: clock().toISOString(), source: "eastmoney", ...em };
  } catch (err) {
    emErr = err;
  }
  try {
    const sina = await withRetry(() => fetchSina({ fetchImpl, timeoutMs, deadline, clock }), {
      deadline,
      clock,
    });
    return { at: clock().toISOString(), source: "sina", ...sina };
  } catch (err) {
    const msg = (e) => (e instanceof Error ? e.message : String(e));
    throw new Error(`行情数据没取到：东财（${msg(emErr)}）；新浪（${msg(err)}）`);
  }
}

function composeNotable(indices, breadth) {
  const valid = indices.filter((i) => i.pct !== null && i.last !== null);
  const parts = [];
  if (valid.length >= 2) {
    const best = valid.reduce((a, b) => (b.pct > a.pct ? b : a));
    const worst = valid.reduce((a, b) => (b.pct < a.pct ? b : a));
    const spread = best.pct - worst.pct;
    if (spread >= PCT_DELTA_THRESHOLD) {
      if (best.pct > 0 && worst.pct < 0) {
        parts.push(`${best.name}涨 ${signedPct(best.pct)}、${worst.name}跌 ${signedPct(worst.pct)}，指数分化`);
      } else if (worst.pct <= 0) {
        parts.push(worst.pct < 0 ? `${worst.name}跌幅最深` : `${best.name}涨幅最大`);
      } else {
        parts.push(`${best.name}涨幅最大，${worst.name}相对偏弱`);
      }
    }
    const sh = valid.find((i) => i.code === "sh000001");
    const sz = valid.find((i) => i.code === "sz399001");
    if (sh && sz) {
      if (sz.pct <= sh.pct - 0.3) parts.push("深市弱于沪市");
      else if (sz.pct >= sh.pct + 0.3) parts.push("深市强于沪市");
    }
  }
  if (breadth && breadth.up + breadth.down > 0) {
    const upRatio = breadth.up / (breadth.up + breadth.down);
    if (upRatio >= 0.65) parts.push("个股普涨");
    else if (upRatio <= 0.35) parts.push("个股普跌");
    else if (upRatio > 0.5) parts.push("涨多跌少");
    else if (upRatio < 0.5) parts.push("跌多涨少");
  }
  if (parts.length === 0) return "指数波动不大，没有明显分化。";
  return `${parts.join("，")}。`;
}

/** 拼两三句中文行情简报。缺失数据写明没取到，不编造。 */
export function composeBrief(snapshot) {
  const indices = snapshot?.indices ?? [];
  const parts = indices.map((i) =>
    i.last !== null && i.pct !== null
      ? `${i.name} ${i.last.toFixed(2)} ${signedPct(i.pct)}`
      : `${i.name} 没取到`,
  );
  const s1 = `${parts.join("，")}。`;
  const b = snapshot?.breadth;
  const s2 =
    b && b.up + b.down + b.flat > 0 && b.up + b.down > 0
      ? `两市上涨 ${b.up} 家、下跌 ${b.down} 家、平盘 ${b.flat} 家。`
      : "两市涨跌家数没取到。";
  const s3 = composeNotable(indices, b);
  return `${s1}\n${s2}\n${s3}`;
}

function snapshotToState(snapshot) {
  const indices = {};
  for (const i of snapshot.indices ?? []) {
    if (i.pct !== null && i.last !== null) indices[i.code] = { last: i.last, pct: i.pct };
  }
  return {
    updatedAt: snapshot.at ?? new Date().toISOString(),
    source: snapshot.source ?? "",
    indices,
    breadth: snapshot.breadth ?? null,
  };
}

/** 对比上次推送状态，判断值不值得推。纯函数，便于测试。 */
export function evaluateChange(prev, snapshot) {
  if (!prev || typeof prev !== "object" || !prev.indices) {
    return { shouldPush: true, reason: "首次运行" };
  }
  for (const ind of snapshot.indices ?? []) {
    if (ind.pct === null) continue;
    const old = prev.indices[ind.code]?.pct;
    if (typeof old !== "number" || !Number.isFinite(old)) continue;
    if (Math.sign(old) !== Math.sign(ind.pct)) {
      return { shouldPush: true, reason: `${ind.name}涨跌方向翻转（${old.toFixed(2)}% → ${ind.pct.toFixed(2)}%）` };
    }
    if (Math.abs(ind.pct - old) >= PCT_DELTA_THRESHOLD) {
      return { shouldPush: true, reason: `${ind.name}涨跌幅变化 ${Math.abs(ind.pct - old).toFixed(2)} 个百分点` };
    }
  }
  const cur = snapshot.breadth;
  const old = prev.breadth;
  if (cur && old && cur.up + cur.down > 0 && old.up + old.down > 0) {
    const curRatio = cur.up / (cur.up + cur.down);
    const oldRatio = old.up / (old.up + old.down);
    if ((oldRatio - BREADTH_MAJORITY) * (curRatio - BREADTH_MAJORITY) < 0) {
      return { shouldPush: true, reason: "两市多空翻转" };
    }
    if (Math.abs(curRatio - oldRatio) >= BREADTH_RATIO_DELTA) {
      return {
        shouldPush: true,
        reason: `两市涨跌家数比例明显变化（${oldRatio.toFixed(2)} → ${curRatio.toFixed(2)}）`,
      };
    }
  }
  return { shouldPush: false, reason: "无显著变化" };
}

export function resolveStatePath({ homeDir = homedir(), env = process.env, override = "" } = {}) {
  if (override) return override;
  if (env.MARKET_BRIEF_STATE_PATH) return env.MARKET_BRIEF_STATE_PATH;
  return join(homeDir, ".allbot", "dot", "state", "market-brief.json");
}

export function loadState(statePath) {
  try {
    return JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    return null;
  }
}

export function saveState(statePath, snapshot) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify(snapshotToState(snapshot), null, 2)}\n`, "utf8");
}

// ======================= 切片模式：时间 / 日历 / 状态 / 发送 =======================

/** 上海时区墙上时间（不依赖系统时区）。返回日期、HH:MM、星期与 UTC ISO。 */
export function shanghaiParts(date) {
  const shifted = new Date(date.getTime() + SHANGHAI_OFFSET_MS);
  const iso = shifted.toISOString();
  return {
    date: iso.slice(0, 10),
    hhmm: iso.slice(11, 16),
    weekday: shifted.getUTCDay(),
    at: date.toISOString(),
  };
}

/** 上海墙上日期+时间转 UTC epoch ms。 */
export function shanghaiWallToUtcMs(dateStr, hhmm) {
  const hhmmss = hhmm.length === 5 ? `${hhmm}:00` : hhmm;
  return Date.parse(`${dateStr}T${hhmmss}+08:00`);
}

export function tradeDateOf(date) {
  return shanghaiParts(date).date;
}

export function sliceBucket(slice) {
  const [h, m] = slice.split(":").map(Number);
  const floored = Math.floor(m / 5) * 5;
  return `${String(h).padStart(2, "0")}${String(floored).padStart(2, "0")}`;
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
    const holidays = Array.isArray(raw.holidays) ? raw.holidays : [];
    const tradingDays = Array.isArray(raw.tradingDays) ? raw.tradingDays : [];
    return {
      year: typeof raw.year === "number" ? raw.year : null,
      holidays: new Set(holidays),
      tradingDays: new Set(tradingDays),
      note: typeof raw.note === "string" ? raw.note : "",
    };
  } catch {
    return null;
  }
}

/** 把注入的日历对象（数组或 Set）归一成 Set 形态。 */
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

/** 判定某天：weekend / holiday / trading / calendar_missing（安全优先：认不出就当缺失告警）。 */
export function classifyDay(dateStr, weekday, calendar) {
  if (weekday === 0 || weekday === 6) return "weekend";
  const cal = normalizeCalendar(calendar);
  if (cal === null) return "calendar_missing";
  if (cal.holidays.has(dateStr)) return "holiday";
  if (cal.tradingDays.has(dateStr)) return "trading";
  if (cal.year !== null && cal.year !== Number(dateStr.slice(0, 4))) return "calendar_missing";
  return "calendar_missing";
}

function readJsonFile(readFile, path, fallback) {
  try {
    const raw = readFile(path, "utf8");
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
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

/** 在 runs.jsonl 里找当前未闭合的 started（同交易日同切片最后一条 started 后没有 done/failed）。 */
export function findOpenStarted(records, date, slice) {
  let open = null;
  for (const r of records) {
    if (r.date !== date || r.slice !== slice) continue;
    if (r.type === "started") open = r;
    else if (r.type === "done" || r.type === "failed") open = null;
  }
  return open;
}

/** 汇总快照为可落盘的形态（含每只指数昨收）。 */
export function snapshotSummary(snapshot) {
  const indices = {};
  for (const i of snapshot.indices ?? []) {
    if (i.pct === null || i.last === null) continue;
    const one = { last: i.last, pct: i.pct };
    if (typeof i.prevClose === "number") one.prevClose = i.prevClose;
    indices[i.code] = one;
  }
  return {
    at: snapshot.at ?? "",
    quoteAt: snapshot.quoteAt ?? null,
    source: snapshot.source ?? "",
    indices,
    breadth: snapshot.breadth ?? null,
  };
}

/** 快照新鲜度与完整性判定（纯函数）。 */
export function assessSnapshot(snapshot, { nowMs, slice, date }) {
  const quoteMs = snapshot?.quoteAt ? Date.parse(snapshot.quoteAt) : NaN;
  const closeSlice = slice === "15:05";
  const maxAge = closeSlice ? CLOSE_SNAPSHOT_MAX_AGE_MS : SNAPSHOT_MAX_AGE_MS;
  let stale = "";
  if (!Number.isFinite(quoteMs)) {
    stale = "快照缺源时间戳";
  } else {
    const age = nowMs - quoteMs;
    if (age > maxAge) stale = `源时间戳超龄 ${Math.round(age / 1000)}s（上限 ${maxAge / 1000}s）`;
    else if (age < -60_000) stale = "源时间戳晚于当前超过 60s";
    else if (closeSlice && quoteMs < shanghaiWallToUtcMs(date, "15:00")) stale = "收盘切片快照早于 15:00";
  }
  if (stale !== "") return { ok: false, reason: "stale", detail: stale };

  const indices = Array.isArray(snapshot?.indices) ? snapshot.indices : [];
  for (const ind of INDICES) {
    const got = indices.find((i) => i.code === ind.code);
    if (!got || got.last === null || typeof got.pct !== "number" || !Number.isFinite(got.pct)) {
      return { ok: false, reason: "incomplete", detail: `指数缺失 ${ind.name}(${ind.code})` };
    }
  }
  const b = snapshot?.breadth;
  const num = (v) => typeof v === "number" && Number.isFinite(v);
  if (!b || !num(b.up) || !num(b.down) || !num(b.flat)) {
    return { ok: false, reason: "incomplete", detail: "两市涨跌家数 up/down/flat 不齐" };
  }
  if (b.up + b.down <= 0) return { ok: false, reason: "incomplete", detail: "两市涨跌家数全为 0" };
  return { ok: true };
}

/** 切片阈值判定（纯函数）：相对基准最大 |Δpct|。 */
export function evaluateSlice({ base, snapshot }) {
  let delta = 0;
  let detail = "";
  for (const ind of snapshot.indices ?? []) {
    if (typeof ind.pct !== "number" || !Number.isFinite(ind.pct)) continue;
    const old = base?.indices?.[ind.code]?.pct;
    if (typeof old !== "number" || !Number.isFinite(old)) continue;
    const d = Math.abs(ind.pct - old);
    if (d >= delta) {
      delta = d;
      detail = `${ind.name} ${old.toFixed(2)}% → ${ind.pct.toFixed(2)}%`;
    }
  }
  if (delta + 1e-9 >= 1.0) return { action: "push", tier: 2, delta, detail };
  if (delta + 1e-9 >= 0.5) return { action: "push", tier: 1, delta, detail };
  if (delta < 0.3 - 1e-9) return { action: "recover", tier: 0, delta, detail };
  return { action: "none", tier: null, delta, detail };
}

export function expiresAtFor(dateStr, slice) {
  const idx = SLICES.indexOf(slice);
  if (idx >= 0 && idx < SLICES.length - 1) {
    return new Date(shanghaiWallToUtcMs(dateStr, SLICES[idx + 1])).toISOString();
  }
  return new Date(shanghaiWallToUtcMs(dateStr, "15:45")).toISOString();
}

export function composeSlicePush({ date, slice, type, tier, snapshot, base, baseLabel, evaluation }) {
  if (type === "close") {
    const parts = (snapshot.indices ?? []).map((i) => {
      if (i.last === null || i.pct === null) return `${i.name} 没取到`;
      const prev = typeof i.prevClose === "number" ? `（较昨收 ${i.prevClose.toFixed(2)}）` : "（较昨收）";
      return `${i.name} ${i.last.toFixed(2)} ${signedPct(i.pct)}${prev}`;
    });
    const b = snapshot.breadth;
    const s2 =
      b && b.up + b.down + b.flat > 0
        ? `两市上涨 ${b.up} 家、下跌 ${b.down} 家、平盘 ${b.flat} 家。`
        : "两市涨跌家数没取到。";
    const s3 = composeNotable(snapshot.indices ?? [], b);
    let cmp = "较上次成功推送：今日此前无成功推送。";
    if (base && base.indices) {
      const diffs = [];
      for (const ind of INDICES) {
        const cur = (snapshot.indices ?? []).find((i) => i.code === ind.code);
        const old = base.indices?.[ind.code]?.pct;
        if (cur && typeof cur.pct === "number" && typeof old === "number") {
          const d = cur.pct - old;
          diffs.push(`${ind.name} ${d >= 0 ? "+" : ""}${d.toFixed(2)}pp`);
        }
      }
      if (diffs.length > 0) cmp = `较${baseLabel}：${diffs.join("、")}。`;
    }
    return [`【收盘汇总 ${date}】`, `${parts.join("，")}。`, s2, s3, cmp].join("\n");
  }
  const header = tier >= 2 ? `【盘中重大异动 ${slice}】` : `【盘中异动 ${slice}】`;
  const body = composeBrief(snapshot);
  if (evaluation && evaluation.detail) {
    return `${header}\n${body}\n较${baseLabel}最大变化 ${evaluation.delta.toFixed(2)}pp：${evaluation.detail}`;
  }
  return `${header}\n${body}`;
}

export function loadSliceState(statePath, date, readFile = readFileSync) {
  const raw = readJsonFile(readFile, statePath, null);
  if (!raw || raw.date !== date) {
    return { date, baseline: null, lastPushed: null, tier: 0, updatedAt: null };
  }
  return {
    date,
    baseline: raw.baseline && typeof raw.baseline === "object" ? raw.baseline : null,
    lastPushed: raw.lastPushed && typeof raw.lastPushed === "object" ? raw.lastPushed : null,
    tier: typeof raw.tier === "number" ? raw.tier : 0,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
  };
}

export function loadOutbox(outboxPath, readFile = readFileSync) {
  const raw = readJsonFile(readFile, outboxPath, null);
  const events = raw && raw.events && typeof raw.events === "object" ? raw.events : {};
  return { events, updatedAt: raw?.updatedAt ?? null };
}

function saveOutbox(outboxPath, outbox, nowIso) {
  outbox.updatedAt = nowIso;
  atomicWriteJson(outboxPath, outbox);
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

/** 默认发送器：走桥 v2 /outbox/events，返回 {outcome, detail}。 */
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

/** health-alerts.jsonl 追加一条告警（先写再尝试发送）；deliverAlert 见下。 */
export function appendHealthAlert(alertPath, row) {
  appendJsonl(alertPath, row);
}

/** 把 health-alerts.jsonl 里匹配 key+generatedAt 的告警行更新送达状态（小文件原子重写）。 */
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
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  renameSync(tmp, alertPath);
}

function loadHealthStateFile(healthStatePath, readFile = readFileSync) {
  const raw = readJsonFile(readFile, healthStatePath, null);
  return {
    "last-health-confirmed-at": typeof raw?.["last-health-confirmed-at"] === "string" ? raw["last-health-confirmed-at"] : "",
    alertKeys: raw?.alertKeys && typeof raw.alertKeys === "object" ? raw.alertKeys : {},
  };
}

/** 日历缺失告警：当日不重复（health-state.json.alertKeys + health-alerts.jsonl 双查），先写告警再尝试 outbox。 */
async function emitCalendarMissingAlert(ctx, { date, slice }) {
  const { dir, nowIso, push, sendEvent, resolveChatId, alertPath, healthStatePath } = ctx;
  const key = `health:${date}:calendar:missing`;
  const existing = readJsonlFile(readFileSync, alertPath);
  if (existing.some((r) => r.key === key)) {
    ctx.log(`日历缺失告警当日已发，dedup_hit：${key}`);
    return { key, dedup: true };
  }
  const healthState = loadHealthStateFile(healthStatePath);
  if (healthState.alertKeys[key]) {
    ctx.log(`日历缺失告警当日已发，dedup_hit：${key}`);
    return { key, dedup: true };
  }
  const text = `【日历缺失待人工确认】${date}（切片 ${slice}）是工作日但不在交易日历/节假日表中，行情简报不运行，请人工确认日历。`;
  const row = {
    generatedAt: nowIso,
    category: "calendar_missing",
    date,
    slice,
    key,
    detail: "工作日不在交易日历/节假日表中，待人工确认",
    delivery: push ? "pending" : "dry_run",
  };
  appendHealthAlert(alertPath, row);
  healthState.alertKeys[key] = nowIso;
  healthState["last-health-confirmed-at"] = healthState["last-health-confirmed-at"] || nowIso;
  atomicWriteJson(healthStatePath, healthState);
  if (!push) return { key, dedup: false, delivery: "dry_run" };
  let res;
  try {
    const chatId = resolveChatId();
    res = await sendEvent({ kind: "notice", chatId, text, key });
  } catch (err) {
    res = classifySendError(err);
  }
  const delivery =
    res.outcome === "sent" ? "sent" : res.outcome === "permanent" ? "failed" : res.outcome === "uncertain" ? "uncertain" : "pending";
  updateHealthAlertDelivery(alertPath, key, nowIso, delivery, res.detail ?? "");
  return { key, dedup: false, delivery };
}

/** 发送一次 outbox 事件行：带重试（retryable 最多 3 次尝试，TTL 内回 pending）。 */
async function sendRowWithRetries(ctx, row) {
  const { outbox, outboxPath, clock, sleep, retryDelaysMs, sender, resolveChatId, log } = ctx;
  const attempts = Math.max(1, (retryDelaysMs?.length ?? 0) + 1);
  let lastDetail = "";
  for (let i = 0; i < attempts; i += 1) {
    if (i > 0) await sleep(retryDelaysMs[i - 1] ?? 0);
    const now = clock();
    if (now.getTime() >= Date.parse(row.expiresAt)) {
      row.status = "expired";
      row.detail = "TTL 到期，不补发";
      saveOutbox(outboxPath, outbox, now.toISOString());
      return { status: "expired", row };
    }
    row.status = "sending";
    row.attemptAt = now.toISOString();
    row.attempts = (row.attempts ?? 0) + 1;
    saveOutbox(outboxPath, outbox, now.toISOString());
    let payload;
    try {
      payload = { kind: "notice", chatId: resolveChatId(), text: row.text, key: row.key };
    } catch (err) {
      row.status = "permanent_failed";
      row.detail = err instanceof Error ? err.message : String(err);
      saveOutbox(outboxPath, outbox, clock().toISOString());
      return { status: "permanent_failed", row };
    }
    let res;
    try {
      res = await sender(payload);
    } catch (err) {
      res = classifySendError(err);
    }
    if (res.outcome === "sent") {
      row.status = "sent";
      row.sentAt = clock().toISOString();
      row.detail = res.detail ?? "";
      saveOutbox(outboxPath, outbox, row.sentAt);
      log(`[slice] 已发送 ${row.eventId}`);
      return { status: "sent", row };
    }
    if (res.outcome === "permanent") {
      row.status = "permanent_failed";
      row.detail = res.detail ?? "";
      saveOutbox(outboxPath, outbox, clock().toISOString());
      return { status: "permanent_failed", row };
    }
    if (res.outcome === "uncertain") {
      row.status = "uncertain";
      row.detail = res.detail ?? "";
      saveOutbox(outboxPath, outbox, clock().toISOString());
      return { status: "uncertain", row };
    }
    lastDetail = res.detail ?? "";
  }
  row.status = "pending";
  row.detail = lastDetail;
  saveOutbox(outboxPath, outbox, clock().toISOString());
  return { status: "pending", row };
}

function applySentState(state, row) {
  const summary = row.snapshot;
  if (!summary) return;
  state.baseline = summary;
  state.lastPushed = summary;
  state.tier = row.type === "close" ? 0 : typeof row.tier === "number" ? row.tier : 0;
  state.updatedAt = row.sentAt ?? state.updatedAt;
}

/** 处理 outbox 里未完成的行：sending→uncertain，过期→expired，pending 在 TTL 内重试。 */
async function settleOutbox(ctx, state) {
  const { outbox, outboxPath, clock, push } = ctx;
  let stateTouched = false;
  for (const row of Object.values(outbox.events)) {
    if (row.status === "sending") {
      row.status = "uncertain";
      row.detail = "上次发送中崩溃，不重试";
      saveOutbox(outboxPath, outbox, clock().toISOString());
      continue;
    }
    if (row.status !== "pending") continue;
    const now = clock();
    if (now.getTime() >= Date.parse(row.expiresAt)) {
      row.status = "expired";
      row.detail = "TTL 到期，不补发";
      saveOutbox(outboxPath, outbox, now.toISOString());
      continue;
    }
    if (!push) continue;
    const res = await sendRowWithRetries(ctx, row);
    if (res.status === "sent") {
      applySentState(state, row);
      stateTouched = true;
    }
  }
  return stateTouched;
}

/** 事件落 outbox 并发送（或 dry_run）：主键=事件号；每日每切片最多 1 条。 */
async function dispatchEvent(ctx, { eventId, date, slice, type, tier, text, snapshot, expiresAt }) {
  const { outbox, outboxPath, clock, push, sender, log } = ctx;
  const key = `notice:market:${eventId}`;
  const nowIso = clock().toISOString();
  let row = outbox.events[eventId];
  if (row) {
    if (row.status === "sent") return { status: "already_sent", row };
    if (row.status === "uncertain") return { status: "already_uncertain", row };
    if (row.status === "permanent_failed") return { status: "permanent_failed", row };
    if (row.status === "expired") return { status: "already_expired", row };
    if (row.status === "pending") {
      // push 模式下 settleOutbox 已在本轮尝试过；dry-run 不改真实 pending 行
      return { status: push ? "pending" : "pending_exists", row };
    }
    if (row.status === "sending") {
      row.status = "uncertain";
      row.detail = "发送中崩溃，不重试";
      saveOutbox(outboxPath, outbox, nowIso);
      return { status: "already_uncertain", row };
    }
    if (row.status === "dry_run") {
      if (!push) return { status: "dry_run", row };
      row.status = "pending";
      row.text = text;
      row.snapshot = snapshot;
      row.tier = tier;
      saveOutbox(outboxPath, outbox, nowIso);
    }
  } else {
    const sibling = Object.values(outbox.events).find(
      (r) =>
        r.date === date &&
        r.slice === slice &&
        r.type === type &&
        ["pending", "sending", "sent", "uncertain", "dry_run"].includes(r.status) &&
        (push ? r.status !== "dry_run" : true),
    );
    if (sibling) {
      if (sibling.status === "sent") return { status: "already_sent", row: sibling };
      if (sibling.status === "uncertain") return { status: "already_uncertain", row: sibling };
      if (sibling.status === "pending" || sibling.status === "sending") return { status: "pending", row: sibling };
      if (sibling.status === "dry_run") return { status: "dry_run", row: sibling };
    }
    row = {
      eventId,
      key,
      date,
      slice,
      type,
      tier,
      status: "pending",
      createdAt: nowIso,
      expiresAt,
      attempts: 0,
      attemptAt: null,
      sentAt: null,
      text,
      snapshot,
      detail: "",
    };
    outbox.events[eventId] = row;
    saveOutbox(outboxPath, outbox, nowIso);
  }
  if (!push) {
    row.status = "dry_run";
    row.detail = "dry_run 未调桥";
    saveOutbox(outboxPath, outbox, clock().toISOString());
    log(`[slice] dry_run 命中事件 ${eventId}，未调桥`);
    return { status: "dry_run", row };
  }
  const res = await sendRowWithRetries(ctx, row);
  return { status: res.status, row };
}

/**
 * 切片执行入口。slice ∈ 09:35/10:30/14:30/15:05；push=false 为 dry-run（默认不调桥）。
 * 返回 { ran, date, slice, done, outcome, reason, ... }；失败写 failed 并返回 failed:true。
 */
export async function runSlice({
  slice,
  push = false,
  fetchImpl = fetch,
  homeDir = homedir(),
  readFile = readFileSync,
  env = process.env,
  clock = () => new Date(),
  stateDir = "",
  calendar,
  calendarPath = "",
  sendImpl = null,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deadlineMs = DEFAULT_DEADLINE_MS,
  log = console.log,
} = {}) {
  if (!SLICES.includes(slice)) throw new Error(`未知切片：${String(slice)}（允许 ${SLICES.join("/")}）`);
  const now = clock();
  const nowMs = now.getTime();
  const parts = shanghaiParts(now);
  const date = parts.date;
  if (parts.weekday === 0 || parts.weekday === 6) {
    log(`周末不运行：${date} ${slice}`);
    return { ran: false, date, slice, reason: "weekend" };
  }

  const dir = resolveStateDir({ homeDir, env, override: stateDir });
  const runsPath = join(dir, "runs.jsonl");
  const statePath = join(dir, "state.json");
  const outboxPath = join(dir, "outbox.json");
  const alertPath = join(dir, "health-alerts.jsonl");
  const healthStatePath = join(dir, "health-state.json");
  const cal =
    calendar !== undefined
      ? calendar
      : loadCalendar({ calendarPath: calendarPath || env.MARKET_BRIEF_CALENDAR_PATH || DEFAULT_CALENDAR_PATH, readFile });

  // —— 两段式 claim ——
  const records = readJsonlFile(readFile, runsPath);
  const open = findOpenStarted(records, date, slice);
  if (open && nowMs - Date.parse(open.at) < CLAIM_TTL_MS) {
    log(`切片 ${date} ${slice} 已有新鲜 started（${open.at}），本次跳过`);
    return { ran: false, date, slice, reason: "claim_fresh", startedAt: open.at };
  }
  if (open) {
    appendJsonl(runsPath, {
      type: "failed",
      date,
      slice,
      at: now.toISOString(),
      reason: "claim_expired",
      claimedAt: open.at,
      detail: "上次 started 超过 5 分钟无 done，本次补写 failed",
    });
  }
  appendJsonl(runsPath, { type: "started", date, slice, at: now.toISOString(), pid: process.pid });
  const startedMs = nowMs;
  const doneRecord = (outcome, reason, extra = {}) => {
    const row = { type: "done", date, slice, at: clock().toISOString(), outcome, reason, ...extra };
    appendJsonl(runsPath, row);
    return row;
  };
  const failRecord = (reason, extra = {}) => {
    const row = { type: "failed", date, slice, at: clock().toISOString(), reason, ...extra };
    appendJsonl(runsPath, row);
    return row;
  };

  const sender = sendImpl ?? buildBridgeSender({ homeDir, readFile, fetchImpl, env });
  const resolveChatId = () => {
    const chatId = readNotifyChatId({ homeDir, readFile });
    if (chatId === "") {
      throw new Error("没配 notify.feishu_app_chat_id：在 ~/.allbot/dot/config.json 的 notify.feishu_app_chat_id 里填会话 id");
    }
    return chatId;
  };
  const outbox = loadOutbox(outboxPath, readFile);
  const state = loadSliceState(statePath, date, readFile);
  const ctx = {
    dir,
    runsPath,
    statePath,
    outboxPath,
    alertPath,
    healthStatePath,
    outbox,
    state,
    push,
    clock,
    sleep,
    retryDelaysMs,
    sender,
    sendEvent: sender,
    resolveChatId,
    log,
    nowIso: now.toISOString(),
  };

  try {
    const dayClass = classifyDay(date, parts.weekday, cal);
    if (dayClass === "holiday") {
      doneRecord("skip", "holiday");
      log(`${date} 休市日，跳过`);
      return { ran: true, date, slice, outcome: "skip", reason: "holiday" };
    }
    if (dayClass === "calendar_missing") {
      doneRecord("skip", "calendar_missing");
      const alert = await emitCalendarMissingAlert(ctx, { date, slice });
      log(`${date} 不在交易日历/节假日表，已记 skip 与日历缺失告警`);
      return { ran: true, date, slice, outcome: "skip", reason: "calendar_missing", alert };
    }

    const remaining = () => HARD_TIMEOUT_MS - (clock().getTime() - startedMs);
    if (remaining() <= 0) {
      failRecord("hard_timeout", { detail: "切片开始前已超 4 分钟预算" });
      return { ran: true, date, slice, failed: true, reason: "hard_timeout" };
    }

    const snapshot = await fetchMarket({
      fetchImpl,
      timeoutMs,
      deadlineMs: Math.min(deadlineMs, Math.max(1_000, remaining())),
      clock,
    });
    if (remaining() <= 0) {
      failRecord("hard_timeout", { detail: "取数后已超 4 分钟预算" });
      return { ran: true, date, slice, failed: true, reason: "hard_timeout" };
    }
    const verdict = assessSnapshot(snapshot, { nowMs: clock().getTime(), slice, date });
    if (!verdict.ok) {
      appendJsonl(runsPath, {
        type: "skip",
        date,
        slice,
        at: clock().toISOString(),
        reason: verdict.reason,
        detail: verdict.detail,
        source: snapshot.source ?? "",
        quoteAt: snapshot.quoteAt ?? null,
        snapshotAt: snapshot.at ?? null,
      });
      doneRecord("skip", verdict.reason, { detail: verdict.detail });
      log(`数据不可用（${verdict.reason}：${verdict.detail}），不建基准/不评估/不推`);
      return { ran: true, date, slice, outcome: "skip", reason: verdict.reason, detail: verdict.detail };
    }

    // 先把历史 pending/sending 行结算/重试（只在 push 模式真正发送）
    const pendingTouched = await settleOutbox(ctx, state);
    if (pendingTouched) {
      state.updatedAt = clock().toISOString();
      atomicWriteJson(statePath, state);
    }

    const summary = snapshotSummary(snapshot);
    const nowIso = clock().toISOString();

    if (slice === "09:35") {
      if (state.baseline) {
        doneRecord("ok", "baseline_exists");
        return { ran: true, date, slice, outcome: "ok", reason: "baseline_exists" };
      }
      state.baseline = summary;
      state.lastPushed = null;
      state.tier = 0;
      state.updatedAt = nowIso;
      atomicWriteJson(statePath, state);
      doneRecord("ok", "baseline");
      log(`[slice] 09:35 已建当日基准（不推）`);
      return { ran: true, date, slice, outcome: "ok", reason: "baseline" };
    }

    if (slice === "10:30" || slice === "14:30") {
      if (!state.baseline) {
        doneRecord("skip", "no_baseline");
        log(`${slice} 无当日基准，skip（不得用昨收补）`);
        return { ran: true, date, slice, outcome: "skip", reason: "no_baseline" };
      }
      const base = state.lastPushed ?? state.baseline;
      const baseLabel = state.lastPushed ? "上次成功推送" : "09:35 基准";
      const evaluation = evaluateSlice({ base, snapshot });
      if (evaluation.action === "recover") {
        state.tier = 0;
        state.baseline = summary;
        state.updatedAt = nowIso;
        atomicWriteJson(statePath, state);
        appendJsonl(runsPath, {
          type: "skip",
          date,
          slice,
          at: nowIso,
          reason: "recovered_suppressed",
          detail: evaluation.detail,
          delta: Number(evaluation.delta.toFixed(4)),
        });
        doneRecord("ok", "recovered_suppressed", { delta: Number(evaluation.delta.toFixed(4)) });
        log(`[slice] ${slice} 变化 <0.3pp（${evaluation.delta.toFixed(2)}pp），复位档位并更新基准`);
        return { ran: true, date, slice, outcome: "ok", reason: "recovered_suppressed", delta: evaluation.delta };
      }
      if (evaluation.action === "none") {
        doneRecord("ok", "below_threshold", { delta: Number(evaluation.delta.toFixed(4)) });
        log(`[slice] ${slice} 变化 ${evaluation.delta.toFixed(2)}pp 在 0.3~0.5 之间，不推不复位`);
        return { ran: true, date, slice, outcome: "ok", reason: "below_threshold", delta: evaluation.delta };
      }
      const tier = evaluation.tier;
      const bucket = sliceBucket(slice);
      const eventId = `${date}|change|${tier}|${bucket}`;
      const text = composeSlicePush({ date, slice, type: "change", tier, snapshot, base, baseLabel, evaluation });
      const res = await dispatchEvent(ctx, {
        eventId,
        date,
        slice,
        type: "change",
        tier,
        text,
        snapshot: summary,
        expiresAt: expiresAtFor(date, slice),
      });
      return finishDispatch({ res, state, statePath, doneRecord, ctx, date, slice, tier, summary, eventId, outcomeOnSent: "push" });
    }

    if (slice === "15:05") {
      const base = state.lastPushed ?? state.baseline;
      const baseLabel = state.lastPushed ? "上次成功推送" : "09:35 基准";
      const bucket = sliceBucket(slice);
      const eventId = `${date}|close|0|${bucket}`;
      const text = composeSlicePush({ date, slice, type: "close", tier: 0, snapshot, base, baseLabel });
      const res = await dispatchEvent(ctx, {
        eventId,
        date,
        slice,
        type: "close",
        tier: 0,
        text,
        snapshot: summary,
        expiresAt: expiresAtFor(date, slice),
      });
      const result = finishDispatch({
        res,
        state,
        statePath,
        doneRecord,
        ctx,
        date,
        slice,
        tier: 0,
        summary,
        eventId,
        outcomeOnSent: "push",
      });
      // 收盘切片结束后档位复位 0（无论送达结果，今日不再有盘中切片）
      state.tier = 0;
      state.updatedAt = clock().toISOString();
      atomicWriteJson(statePath, state);
      return result;
    }

    throw new Error(`未处理的切片：${slice}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failRecord("exception", { detail: msg.slice(0, 300) });
    log(`[slice] ${date} ${slice} 失败：${msg}`);
    return { ran: true, date, slice, failed: true, reason: "exception", error: msg };
  }
}

function finishDispatch({ res, state, statePath, doneRecord, ctx, date, slice, tier, summary, eventId, outcomeOnSent }) {
  const tradeDate = date;
  const slot = slice;
  if (res.status === "sent") {
    state.baseline = summary;
    state.lastPushed = summary;
    state.tier = tier;
    state.updatedAt = ctx.clock().toISOString();
    atomicWriteJson(statePath, state);
    doneRecord(outcomeOnSent, "sent", { eventId });
    return { ran: true, date: tradeDate, slice: slot, outcome: outcomeOnSent, reason: "sent", eventId, status: res.status };
  }
  if (res.status === "dry_run") {
    doneRecord("skip", "dry_run", { eventId });
    return { ran: true, date: tradeDate, slice: slot, outcome: "skip", reason: "dry_run", eventId, status: res.status };
  }
  if (res.status === "pending") {
    doneRecord("skip", "pending_retry", { eventId });
    return { ran: true, date: tradeDate, slice: slot, outcome: "skip", reason: "pending_retry", eventId, status: res.status };
  }
  if (res.status === "uncertain") {
    // uncertain 不更新基准/档位；下片可能重复报一次（事件号不同）
    doneRecord("ok", "uncertain", { eventId });
    return { ran: true, date: tradeDate, slice: slot, outcome: "ok", reason: "uncertain", eventId, status: res.status };
  }
  if (res.status === "permanent_failed") {
    doneRecord("skip", "permanent_failed", { eventId });
    return { ran: true, date: tradeDate, slice: slot, outcome: "skip", reason: "permanent_failed", eventId, status: res.status };
  }
  if (res.status === "expired") {
    doneRecord("skip", "expired", { eventId });
    return { ran: true, date: tradeDate, slice: slot, outcome: "skip", reason: "expired", eventId, status: res.status };
  }
  doneRecord("skip", res.status, { eventId });
  return { ran: true, date: tradeDate, slice: slot, outcome: "skip", reason: res.status, eventId, status: res.status };
}

/** 原有全量模式（行为不变：默认只打印，--push 才走 evaluateChange + 桥）。 */
export async function main({
  push = false,
  force = false,
  fetchImpl = fetch,
  homeDir = homedir(),
  readFile = readFileSync,
  env = process.env,
  clock = () => new Date(),
  statePath = "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deadlineMs = DEFAULT_DEADLINE_MS,
  log = console.log,
} = {}) {
  const snapshot = await fetchMarket({ fetchImpl, timeoutMs, deadlineMs, clock });
  const text = composeBrief(snapshot);
  log(text);
  if (!push) return { text, pushed: false, snapshot };

  const path = resolveStatePath({ homeDir, env, override: statePath });
  const prev = loadState(path);
  const change = force ? { shouldPush: true, reason: "--force" } : evaluateChange(prev, snapshot);
  if (!change.shouldPush) {
    log("无显著变化，不推送");
    return { text, pushed: false, snapshot };
  }
  await sendViaBridge(text, { homeDir, readFile, fetchImpl, env });
  saveState(path, snapshot);
  log(`[pushed via bridge v2] ${change.reason}`);
  return { text, pushed: true, snapshot, reason: change.reason };
}

function parseArgs(argv) {
  const out = { push: false, force: false, dryRun: false, statePath: "", slice: "", stateDir: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--push") out.push = true;
    else if (a === "--force") out.force = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a.startsWith("--slice=")) out.slice = a.slice("--slice=".length);
    else if (a === "--slice") {
      out.slice = String(argv[i + 1] ?? "");
      i += 1;
    } else if (a === "--state") {
      out.statePath = String(argv[i + 1] ?? "");
      i += 1;
    } else if (a === "--state-dir") {
      out.stateDir = String(argv[i + 1] ?? "");
      i += 1;
    } else if (a.startsWith("--state-dir=")) out.stateDir = a.slice("--state-dir=".length);
  }
  return out;
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const args = parseArgs(process.argv.slice(2));
  const run = args.slice
    ? runSlice({
        slice: args.slice,
        push: args.push && !args.dryRun,
        stateDir: args.stateDir,
      })
    : main({
        push: args.push,
        force: args.force,
        statePath: args.statePath,
      });
  await run
    .then((res) => {
      if (res && res.failed) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(`行情简报失败：${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
