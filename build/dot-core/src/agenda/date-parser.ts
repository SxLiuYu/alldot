/**
 * src/agenda/date-parser.ts —— 相对日期解析（第 1 期阶段 A）。
 *
 * 目标：把邮件/网页里的“明天下午两点”“下周三上午十点”解析成带时区的 ISO 时间。
 * 保守原则：信息不足就返回 needsConfirmation，不猜分钟、不猜时区。
 */

export interface ParsedTime {
  ok: true;
  start: string;
  end?: string;
  /** 解析用的时区（IANA）。 */
  timezone: string;
}

export interface UnconfirmedTime {
  ok: false;
  reason: string;
}

export type TimeParseResult = ParsedTime | UnconfirmedTime;

const WEEKDAYS: Record<string, number> = {
  "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "日": 0, "天": 0,
};

function zonedParts(now: Date, timezone: string): { year: number; month: number; day: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const weekdayMap: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 0 };
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    weekday: weekdayMap[parts.weekday ?? "Mon"] ?? 1,
  };
}

/** IANA 时区在该时刻的 UTC 偏移分钟。用 Intl 算，避免引入 tz 库。 */
function offsetMinutes(date: Date, timezone: string): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = Object.fromEntries(dtf.formatToParts(date).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(
    Number(p.year), Number(p.month) - 1, Number(p.day),
    Number(p.hour), Number(p.minute), Number(p.second),
  );
  return Math.round((asUtc - date.getTime()) / 60000);
}

/** 把本地日历时间按 IANA 时区转成带偏移的 ISO。非法日期返回 null。 */
function toIso(year: number, month: number, day: number, hour: number, minute: number, timezone: string): string | null {
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day
  ) return null;
  const offset = offsetMinutes(probe, timezone);
  const local = Date.UTC(year, month - 1, day, hour, minute) - offset * 60000;
  return new Date(local).toISOString();
}

const CN_DIGITS: Record<string, number> = {
  "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
  "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10, "十一": 11, "十二": 12,
};

/** 解析“14:00”“下午两点”“上午10点半”“十点”，返回 [小时, 分钟]。 */
function parseClock(text: string): { hour: number; minute: number } | null {
  const t = text.trim();
  let m = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (m) {
    const h = Number(m[1]); const min = Number(m[2]);
    return h <= 23 && min <= 59 ? { hour: h, minute: min } : null;
  }
  m = /^(\d{1,2})[点时](\d{1,2})?分?$/.exec(t);
  if (m) {
    const h = Number(m[1]); const min = m[2] === undefined ? 0 : Number(m[2]);
    return h <= 23 && min <= 59 ? { hour: h, minute: min } : null;
  }
  m = /^(\d{1,2})半$/.exec(t);
  if (m) {
    const h = Number(m[1]);
    return h <= 23 ? { hour: h, minute: 30 } : null;
  }
  // 中文数字：两点 / 十点半 / 十一点十五分
  m = /^([零〇一二两三四五六七八九十]+)(?:点|时)(?:([零〇一二两三四五六七八九十]+)分?)?半?$/.exec(t);
  if (m) {
    const h = CN_DIGITS[m[1]!];
    if (h === undefined) return null;
    let min = 0;
    if (m[2] !== undefined) {
      min = CN_DIGITS[m[2]!] ?? Number(m[2]);
      if (!Number.isFinite(min)) return null;
    } else if (t.endsWith("半")) min = 30;
    return h <= 23 && min <= 59 ? { hour: h, minute: min } : null;
  }
  return null;
}

function parsePeriod(text: string): "am" | "pm" | null {
  if (/上午|早上|早晨/.test(text)) return "am";
  if (/下午|晚上|傍晚/.test(text)) return "pm";
  return null;
}

function applyPeriod(clock: { hour: number; minute: number }, period: "am" | "pm" | null): { hour: number; minute: number } | null {
  if (period === null) return clock;
  let h = clock.hour;
  if (period === "pm" && h < 12) h += 12;
  if (period === "am" && h === 12) h = 0;
  return h <= 23 ? { hour: h, minute: clock.minute } : null;
}

function addDays(year: number, month: number, day: number, delta: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/**
 * 解析时间表达。nowMs 与 timezone 必须由调用方显式传，不读进程本地时区。
 * 只处理明确的相对日和明确时刻；日期或时间缺一项就返回 needsConfirmation。
 */
export function parseRelativeTime(text: string, nowMs: number, timezone: string = "Asia/Shanghai"): TimeParseResult {
  const raw = text.trim();
  if (raw === "") return { ok: false, reason: "empty" };

  // 绝对日期：2026-12-03 14:00 / 2026年12月3日下午两点
  let m = /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?\s*(上午|下午|早上|晚上|傍晚)?\s*(\d{1,2}(?::\d{2}|[点时]\d{0,2}分?|半)?)$/.exec(raw);
  if (m) {
    const period = parsePeriod(m[4] ?? "");
    const clock = parseClock(m[5]!);
    if (clock === null) return { ok: false, reason: "bad_clock" };
    const applied = applyPeriod(clock, period);
    if (applied === null) return { ok: false, reason: "bad_clock" };
    const iso = toIso(Number(m[1]), Number(m[2]), Number(m[3]), applied.hour, applied.minute, timezone);
    if (iso === null) return { ok: false, reason: "bad_date" };
    return { ok: true, start: iso, timezone };
  }

  const parts = zonedParts(new Date(nowMs), timezone);

  // 今天/明天/后天 + 时刻
  let dayDelta: number | null = null;
  if (/^今天/.test(raw)) dayDelta = 0;
  else if (/^明天/.test(raw)) dayDelta = 1;
  else if (/^后天/.test(raw)) dayDelta = 2;

  // 下周三 / 周三 / 本周五
  let weekday: number | null = null;
  let weekDelta = 0;
  m = /^(下|本|这)?周([一二三四五六日天])/.exec(raw);
  if (m) {
    weekday = WEEKDAYS[m[2]!]!;
    weekDelta = m[1] === "下" ? 1 : 0;
  }

  if (dayDelta === null && weekday === null) return { ok: false, reason: "no_date" };

  const rest = raw.replace(/^(今天|明天|后天|(?:下|本|这)?周[一二三四五六日天])/, "").trim();
  if (rest === "") return { ok: false, reason: "no_time" };

  m = /^(上午|下午|早上|晚上|傍晚)?\s*(\d{1,2}(?::\d{2}|[点时]\d{0,2}分?|半)?|[零〇一二两三四五六七八九十]+(?:点|时)[零〇一二两三四五六七八九十]*分?半?)$/.exec(rest);
  if (!m) return { ok: false, reason: "bad_time" };
  const period = parsePeriod(m[1] ?? "");
  const clock = parseClock(m[2]!);
  if (clock === null) return { ok: false, reason: "bad_clock" };
  const applied = applyPeriod(clock, period);
  if (applied === null) return { ok: false, reason: "bad_clock" };

  let target: { year: number; month: number; day: number };
  if (dayDelta !== null) {
    target = addDays(parts.year, parts.month, parts.day, dayDelta);
  } else {
    const delta = (weekday! - parts.weekday + 7) % 7 + weekDelta * 7;
    target = addDays(parts.year, parts.month, parts.day, delta);
  }

  const iso = toIso(target.year, target.month, target.day, applied.hour, applied.minute, timezone);
  if (iso === null) return { ok: false, reason: "bad_date" };
  return { ok: true, start: iso, timezone };
}

/**
 * 严格校验模型直接给出的 ISO 时间（收尾方案 4.2）。
 * 只接受带 Z 或明确偏移（+08:00）的时间；逐段比较拒绝 2026-02-30 这类自动滚动；
 * 纯日期（无时间部分）返回 needsConfirmation，交给全天事件分支，不按 UTC 零点猜。
 */
export function validateIsoStrict(value: string): TimeParseResult {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(value.trim());
  if (m === null) return { ok: false, reason: "不是合法 ISO 时间" };
  const [, yy, mm, dd, hh, min, ss, zone] = m;
  const year = Number(yy);
  const month = Number(mm);
  const day = Number(dd);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return { ok: false, reason: `非法日期 ${value}` };
  }
  if (hh !== undefined) {
    const h = Number(hh);
    const minute = Number(min ?? 0);
    const second = Number(ss ?? 0);
    if (h > 23 || minute > 59 || second > 59) return { ok: false, reason: `非法时间 ${value}` };
  }
  if (zone === undefined || zone === "") {
    return { ok: false, reason: "时间缺时区（Z 或 +08:00），需确认" };
  }
  if (hh === undefined) {
    return { ok: false, reason: "只有日期没有时间，需按全天事件处理" };
  }
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) return { ok: false, reason: `无法解析时间 ${value}` };
  return { ok: true, start: new Date(ms).toISOString(), timezone: zone };
}

/** 判断文本里是否含时间线索。没有线索时 MatterExtractor 不必调解析器。 */
export function hasTimeClue(text: string): boolean {
  return /今天|明天|后天|下周|本周|这周|周[一二三四五六日天]|\d{4}[-/年]|(?:上午|下午|早上|晚上|傍晚)?\d{1,2}[点时:]\d{1,2}/.test(text);
}
