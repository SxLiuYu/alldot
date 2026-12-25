// 确定性 A 股行情简报（不花模型 token）。
// 数据源：东财 push2 ulist 为主（带每只指数的涨跌家数），新浪 hq.sinajs.cn 兜底（只有点位/涨跌幅）。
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

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { readNotifyChatId, sendViaBridge } from "./market-digest.mjs";

export const INDICES = [
  { code: "sh000001", emCode: "000001", name: "上证" },
  { code: "sz399001", emCode: "399001", name: "深证成指" },
  { code: "sz399006", emCode: "399006", name: "创业板指" },
];

// 两市涨跌家数只用沪市 + 深市主板/深成指成分，创业板不计（子集）。
const BREADTH_CODES = new Set(["sh000001", "sz399001"]);

export const EM_URL =
  "https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=f2,f3,f4,f12,f14,f104,f105,f106&secids=1.000001,0.399001,0.399006";
export const SINA_URL = "https://hq.sinajs.cn/list=sh000001,sz399001,sz399006";

export const DEFAULT_TIMEOUT_MS = 8_000;
export const DEFAULT_DEADLINE_MS = 20_000;
export const PCT_DELTA_THRESHOLD = 0.5;
export const BREADTH_RATIO_DELTA = 0.2;
export const BREADTH_MAJORITY = 0.5;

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
    if (!d || last === null || pct === null) {
      return { code: ind.code, name: ind.name, last: null, pct: null };
    }
    return { code: ind.code, name: ind.name, last, pct };
  });
  if (indices.every((i) => i.last === null)) throw new Error("东财没取到指数点位");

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
  return { indices, breadth };
}

async function fetchSina({ fetchImpl, timeoutMs, deadline, clock }) {
  const res = await fetchImpl(SINA_URL, {
    headers: { Referer: "https://finance.sina.com.cn" },
    signal: signalFor(timeoutMs, deadline, clock),
  });
  if (!res.ok) throw new Error(`新浪 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const text = new TextDecoder("gbk").decode(buf);
  const indices = INDICES.map((ind) => {
    const m = new RegExp(`hq_str_${ind.code}="([^"]*)"`).exec(text);
    if (m === null) return { code: ind.code, name: ind.name, last: null, pct: null };
    const f = m[1].split(",");
    // 新浪字段：0 名称 1 今开 2 昨收 3 最新 …
    const last = toNum(f[3]);
    const prev = toNum(f[2]);
    if (last === null || prev === null || !(last > 0) || !(prev > 0)) {
      return { code: ind.code, name: ind.name, last: null, pct: null };
    }
    return { code: ind.code, name: ind.name, last, pct: ((last - prev) / prev) * 100 };
  });
  if (indices.every((i) => i.last === null)) throw new Error("新浪没取到指数点位");
  return { indices, breadth: null };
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

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const args = process.argv.slice(2);
  const stateFlag = args.indexOf("--state");
  await main({
    push: args.includes("--push"),
    force: args.includes("--force"),
    statePath: stateFlag >= 0 ? (args[stateFlag + 1] ?? "") : "",
  }).catch((err) => {
    console.error(`行情简报失败：${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
