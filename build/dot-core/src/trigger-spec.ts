/**
 * src/trigger-spec.ts —— 主动触发器条件的纯解析器（无状态、无 I/O），供 proactive 监控与 trigger-admin 共用。
 */

export interface StockRule {
  symbol: string;
  above?: number;
  below?: number;
  changePctAbs?: number;
}

function optionalNumberOf(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function parseStockRule(item: unknown): StockRule | null {
  if (item === null || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  const symbol = typeof rec["symbol"] === "string" ? rec["symbol"].trim().toLowerCase() : "";
  if (!/^(?:sh|sz|bj)\d{6}$/.test(symbol)) return null;
  const above = optionalNumberOf(rec["above"]);
  const below = optionalNumberOf(rec["below"]);
  const changePctAbs = optionalNumberOf(rec["changePctAbs"]);
  if (above === undefined && below === undefined && changePctAbs === undefined) return null;
  const rule: StockRule = { symbol };
  if (above !== undefined) rule.above = above;
  if (below !== undefined) rule.below = below;
  if (changePctAbs !== undefined) rule.changePctAbs = changePctAbs;
  return rule;
}

export function parseStockRules(raw: unknown): StockRule[] {
  if (!Array.isArray(raw)) return [];
  const out: StockRule[] = [];
  for (const item of raw) {
    const rule = parseStockRule(item);
    if (rule !== null) out.push(rule);
  }
  return out;
}


/** 解析每天固定时刻（HH:MM，24 小时制）；非法项丢弃，去重。 */
export function parseDailyTimes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(typeof item === "string" ? item.trim() : "");
    if (m === null) continue;
    const hhmm = `${m[1]}:${m[2]}`;
    if (!out.includes(hhmm)) out.push(hhmm);
  }
  return out;
}


function localDateTimeMs(m: RegExpExecArray): number | null {
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const s = m[6] === undefined ? 0 : Number(m[6]);
  const dt = new Date(y, mo - 1, d, h, mi, s, 0);
  if (!Number.isFinite(dt.getTime())) return null;
  const sameDate = dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
  const sameTime = dt.getHours() === h && dt.getMinutes() === mi;
  return sameDate && sameTime ? dt.getTime() : null;
}

/** 解析一次性触发时刻：本地「YYYY-MM-DD HH:MM[:SS]」或带时区 ISO；非法/溢出（如 2 月 31 日）返回 null。 */
export function parseOnceAt(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text === "") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (m !== null) return localDateTimeMs(m);
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}
