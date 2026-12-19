/**
 * src/proactive/time-window.ts —— 触发器的时段约束（Asia/Shanghai）。
 *
 * 2026-12-19 优化项 1：交易时段行情监控每 30 分钟建任务、盘前外围行情锚点在 21:15，
 * 非交易时段也照样建任务调模型（25 小时 51 个任务、87 万 token，结论全是
 * 「【不推送】非交易时段」）。这里给触发器 condition 加纯确定性判断的 timeWindow：
 * 不在窗口内直接跳过，不建任务、不消耗模型。
 *
 * 约定：
 * - 一律按北京时间（Asia/Shanghai，UTC+8，无夏令时）判断；
 * - days 是 ISO 星期：1=周一 … 7=周日，缺省 = 每天；
 * - 窗口是半开区间 [start, end)：含 start、不含 end；
 * - end <= start 表示跨午夜到次日 end；跨出来的次日凌晨按窗口开始日算星期；
 * - 缺省（undefined/null）= 不限制，旧触发器行为不变；
 * - 写了但配置无效按不通过处理，并返回原因（宁可不跑也不白烧 token）。
 */

/** 北京时间相对 UTC 的偏移分钟数（中国无夏令时）。 */
export const SHANGHAI_OFFSET_MINUTES = 8 * 60;

export interface TimeWindowRange {
  /** 起始 HH:MM（北京时间，含）。 */
  start: string;
  /** 结束 HH:MM（北京时间，不含）；end <= start 表示跨午夜。 */
  end: string;
}

export interface TimeWindowInput {
  /** 允许的星期（1=周一 … 7=周日）；缺省 = 每天。 */
  days?: number[];
  /** 单段窗口简写（与 windows 二选一）。 */
  start?: string;
  end?: string;
  /** 多段窗口（如交易时段上午 09:30-11:30 + 下午 13:00-15:00）。 */
  windows?: TimeWindowRange[];
}

export interface NormalizedTimeWindow {
  /** null = 每天。 */
  days: number[] | null;
  windows: Array<{ startMin: number; endMin: number }>;
}

export type ParseTimeWindowResult =
  | { ok: true; window: NormalizedTimeWindow }
  | { ok: false; error: string };

function parseHHMM(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const m = /^(\d{2}):(\d{2})$/.exec(raw.trim());
  if (m === null) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}

/** 解析并校验 timeWindow；无效配置返回原因，不抛错。 */
export function parseTimeWindow(raw: unknown): ParseTimeWindowResult {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "timeWindow 要是对象" };
  }
  const obj = raw as Record<string, unknown>;

  let days: number[] | null = null;
  if (obj.days !== undefined) {
    if (!Array.isArray(obj.days) || obj.days.length === 0) {
      return { ok: false, error: "days 要是非空数组（1=周一 … 7=周日）" };
    }
    const set = new Set<number>();
    for (const d of obj.days) {
      if (typeof d !== "number" || !Number.isInteger(d) || d < 1 || d > 7) {
        return { ok: false, error: `days 含非法星期：${String(d)}（只认 1-7）` };
      }
      set.add(d);
    }
    days = [...set].sort((a, b) => a - b);
  }

  const ranges: Array<{ start: unknown; end: unknown }> = [];
  if (obj.windows !== undefined) {
    if (!Array.isArray(obj.windows) || obj.windows.length === 0) {
      return { ok: false, error: "windows 要是非空数组" };
    }
    for (const w of obj.windows) {
      if (w === null || typeof w !== "object" || Array.isArray(w)) {
        return { ok: false, error: "windows 每项要是 {start,end}" };
      }
      const r = w as Record<string, unknown>;
      ranges.push({ start: r.start, end: r.end });
    }
  }
  if (obj.start !== undefined || obj.end !== undefined) {
    if (obj.windows !== undefined) {
      return { ok: false, error: "windows 与 start/end 不能同时写" };
    }
    ranges.push({ start: obj.start, end: obj.end });
  }
  if (ranges.length === 0) {
    return { ok: false, error: "缺少时间窗口（给 start/end 或 windows）" };
  }

  const windows: Array<{ startMin: number; endMin: number }> = [];
  for (const r of ranges) {
    const s = parseHHMM(r.start);
    const e = parseHHMM(r.end);
    if (s === null || e === null) {
      return { ok: false, error: `时间格式要 HH:MM（00:00-23:59）：${String(r.start)}-${String(r.end)}` };
    }
    if (s === e) {
      return { ok: false, error: `窗口起止相同（${r.start}）：全天不写 timeWindow 即可` };
    }
    windows.push({ startMin: s, endMin: e });
  }
  return { ok: true, window: { days, windows } };
}

function shanghaiParts(at: Date): { day: number; minute: number } {
  const d = new Date(at.getTime() + SHANGHAI_OFFSET_MINUTES * 60_000);
  const jsDay = d.getUTCDay(); // 0=周日 … 6=周六
  return {
    day: jsDay === 0 ? 7 : jsDay,
    minute: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

function dayAllowed(days: number[] | null, day: number): boolean {
  return days === null || days.includes(day);
}

function previousDay(day: number): number {
  return day === 1 ? 7 : day - 1;
}

function formatMinute(totalMin: number): string {
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** 纯判断：at 时刻是否在已归一化的窗口内。 */
export function isWithinTimeWindow(window: NormalizedTimeWindow, at: Date): boolean {
  const { day, minute } = shanghaiParts(at);
  for (const w of window.windows) {
    if (w.startMin < w.endMin) {
      // 当天 [start, end)
      if (minute >= w.startMin && minute < w.endMin && dayAllowed(window.days, day)) return true;
    } else {
      // 跨午夜：当天 [start, 24:00) 或次日 [00:00, end)
      if (minute >= w.startMin) {
        if (dayAllowed(window.days, day)) return true;
      } else if (minute < w.endMin) {
        if (dayAllowed(window.days, previousDay(day))) return true;
      }
    }
  }
  return false;
}

export type TimeWindowCheck = { allowed: true } | { allowed: false; reason: string };

/**
 * 调度判定入口：缺省不限；配置无效不放行；窗口外给出带北京时间的原因。
 */
export function checkTimeWindow(raw: unknown, at: Date): TimeWindowCheck {
  if (raw === undefined || raw === null) return { allowed: true };
  const parsed = parseTimeWindow(raw);
  if (!parsed.ok) return { allowed: false, reason: `timeWindow 配置无效（${parsed.error}）` };
  if (isWithinTimeWindow(parsed.window, at)) return { allowed: true };
  const { day, minute } = shanghaiParts(at);
  return {
    allowed: false,
    reason: `不在时段窗口（Asia/Shanghai 周${day} ${formatMinute(minute)}）`,
  };
}
