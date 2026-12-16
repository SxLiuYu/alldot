/**
 * src/hands/data-age.ts —— 本地缓存读结果的数据时间标记。
 *
 * 解密快照 / wxdb 缓存这类读结果统一附两个结构化字段：
 *   - data_as_of：数据时间（ISO 字符串），拿不到就是 null；
 *   - stale：是否可能不是最新（源库更新、缓存太旧、或没有时间来源都算）。
 * 同时生成一句中文提示拼进 summary，让模型直接看到「这是旧数据」，不用去翻 artifact。
 *
 * 时间口径：传入的数字是毫秒时间戳（文件的 mtimeMs 或 Date.now()），
 * 字符串按 Date.parse 解释；过期阈值默认 15 分钟，调用方可覆盖。
 */

/** 缓存超过这么久没刷新就当旧数据（15 分钟）。 */
export const DEFAULT_STALE_AFTER_MS = 15 * 60_000;

export interface DataAgeFields {
  data_as_of: string | null;
  stale: boolean;
}

export interface DataAgeInfo extends DataAgeFields {
  /** 直接拼给模型看的提示语。 */
  note: string;
}

export interface DataAgeOptions {
  /** 数据时间；毫秒时间戳、可解析的时间字符串，或 null（没有时间来源）。 */
  asOf?: number | string | null;
  /** 调用方已经知道源库更新等外部信号时直接给 true。 */
  stale?: boolean;
  /** 缓存年龄阈值，默认 DEFAULT_STALE_AFTER_MS。 */
  staleAfterMs?: number;
  /** 注入当前时间，测试用。 */
  now?: number;
  /** 提示语括号里的来源名，默认「本地缓存」。 */
  source?: string;
}

function msOf(asOf: number | string | null | undefined): number | null {
  if (typeof asOf === "number") {
    return Number.isFinite(asOf) && asOf > 0 ? asOf : null;
  }
  if (typeof asOf === "string" && asOf.trim() !== "") {
    const ms = Date.parse(asOf);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

function validDate(ms: number): Date | null {
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d : null;
}

/** 本地时刻，跟 wecom.fmtTime / 微信 MCP 的中文正文同一个口径。 */
function displayTime(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 算数据时间与 stale，并生成中文提示；拿不到时间就如实 null + stale=true。 */
export function dataAge(opts: DataAgeOptions = {}): DataAgeInfo {
  const ms = msOf(opts.asOf);
  const date = ms === null ? null : validDate(ms);
  const now = opts.now ?? Date.now();
  const threshold = opts.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const stale =
    opts.stale === true ||
    ms === null ||
    date === null ||
    now - ms > threshold;
  const source = opts.source ?? "本地缓存";
  const time = date === null ? "拿不到" : displayTime(date);
  const note = `数据时间：${time}（${source}）${stale ? "，可能不是最新" : ""}`;
  return {
    data_as_of: date === null ? null : date.toISOString(),
    stale,
    note,
  };
}

/** 把数据时间同时写进给模型看的正文和可断言的 data 字段。 */
export function withDataAge<T extends Record<string, unknown>>(
  result: { summary: string; data: T },
  age: DataAgeInfo,
): { summary: string; data: Record<string, unknown> & DataAgeFields } {
  return {
    summary: `${result.summary}\n${age.note}`,
    data: { ...result.data, data_as_of: age.data_as_of, stale: age.stale },
  };
}
