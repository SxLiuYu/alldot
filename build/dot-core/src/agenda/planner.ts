/**
 * src/agenda/planner.ts —— 议程规划（第 1 期阶段 B）。
 *
 * 纯代码决定要不要建、什么时候建。模型只负责提取，飞书写入仍走现有手和审批。
 * 本模块不直接调网络：忙闲查询由注入的 listBusy 提供，方便测试。
 */

import type { Matter } from "./matter-extractor.ts";
import { validateIsoStrict } from "./date-parser.ts";
import { sourceMarker } from "./dedupe.ts";

export type ProposalAction = "create" | "confirm_time" | "ignore" | "already_scheduled";

export interface ScheduleProposal {
  id: string;
  sourceEventId: string;
  matterId: string;
  action: ProposalAction;
  calendarId?: string;
  summary?: string;
  description?: string;
  start?: string;
  end?: string;
  alternatives?: Array<{ start: string; end: string }>;
  reason: string;
}

export interface BusyItem {
  summary: string;
  start: string;
  end: string;
  status?: string;
}

export interface PlannerConfig {
  calendarId: string;
  timezone: string;
  defaultDurationMinutes: number;
  workingHours: [string, string];
  ignoreCategories: string[];
  autoCreate: false;
  /**
   * 轻微重叠的处理偏好。默认 keep_and_note：保留原时间、在审批卡写明重叠分钟数，
   * 让人决定，不偷偷改期（原方案要求）。
   */
  minorOverlapPolicy?: "keep_and_note" | "offer_alternatives";
  /** 重叠不超过这个分钟数算「轻微」。默认 15。 */
  minorOverlapMinutes?: number;
  /** 每来源最多提取次数（含重试），默认 2；超了保持待处理不消耗。 */
  maxExtractionsPerSource?: number;
  /** 每日 agenda 模型调用上限，默认 50。 */
  maxDailyExtractions?: number;
  /** 失败重试指数退避基数毫秒，默认 60000。 */
  retryBaseDelayMs?: number;
  /** 单次提取模型调用超时毫秒，默认 180000。 */
  extractionTimeoutMs?: number;
  /** 原始正文 artifact 保留天数；0=不自动删除，默认 7。 */
  rawBodyRetentionDays?: number;
  /** 提取结果 artifact 保留天数；0=不自动删除，默认 30。 */
  extractionRetentionDays?: number;
  /** 来源终态结算后是否仍保留原始正文，默认 false。 */
  keepRawBodyAfterSettle?: boolean;
}

export interface PlannerDeps {
  config: PlannerConfig;
  /** 注入的忙闲查询；返回 [start,end) 内的事件。 */
  listBusy?: (calendarId: string, start: string, end: string) => Promise<BusyItem[]>;
  now?: () => number;
}

export interface PlanInput {
  sourceEventId: string;
  matter: Matter;
  matterId: string;
  /** 已有提案：审批回来后复用，不重新提取。 */
  previous?: ScheduleProposal;
}

function durationMs(matter: Matter, fallback: number): number {
  if (matter.durationMinutes !== undefined && matter.durationMinutes > 0) return matter.durationMinutes * 60_000;
  const start = matter.start === undefined ? NaN : Date.parse(matter.start);
  const end = matter.end === undefined ? NaN : Date.parse(matter.end);
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) return end - start;
  return fallback * 60_000;
}

function minutesOfDay(iso: string, timezone: string): number {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
}

/** 提案启动：只做纯校验和冲突判断，不写飞书。 */
export async function plan(
  input: PlanInput,
  deps: PlannerDeps,
): Promise<ScheduleProposal> {
  const base = {
    id: `spp_${input.sourceEventId}_${input.matterId}`,
    sourceEventId: input.sourceEventId,
    matterId: input.matterId,
  };
  const matter = input.matter;
  const config = deps.config;

  if (input.previous !== undefined) {
    if (input.previous.action === "already_scheduled") {
      return { ...input.previous, reason: "同一来源已成功建过日程，不再出审批" };
    }
    return input.previous;
  }

  if (config.ignoreCategories.includes(matter.category)) {
    return { ...base, action: "ignore", reason: `类别 ${matter.category} 按配置忽略` };
  }

  if (matter.needsUserConfirmation.length > 0 || matter.start === undefined) {
    return {
      ...base,
      action: "confirm_time",
      reason: matter.needsUserConfirmation.length > 0
        ? `需确认：${matter.needsUserConfirmation.slice(0, 3).join("；")}`
        : "没有明确时间，出提案前先问用户",
    };
  }

  const checked = validateIsoStrict(matter.start);
  if (!checked.ok) {
    return { ...base, action: "confirm_time", reason: `时间格式不合法：${checked.reason}` };
  }
  const startMs = Date.parse(checked.start);
  if (!Number.isFinite(startMs)) {
    return { ...base, action: "confirm_time", reason: "开始时间不是合法 ISO" };
  }
  const now = deps.now?.() ?? Date.now();
  if (startMs < now) {
    return { ...base, action: "confirm_time", reason: "开始时间已过去，不建历史日程" };
  }
  const mins = minutesOfDay(matter.start, config.timezone);
  const [workStart, workEnd] = config.workingHours.map((t) => {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
  }) as [number, number];
  if (mins < workStart || mins >= workEnd) {
    return {
      ...base,
      action: "confirm_time",
      reason: `时间 ${config.workingHours[0]}–${config.workingHours[1]} 之外，按配置不自动出草稿`,
    };
  }

  const dur = durationMs(matter, config.defaultDurationMinutes);
  if (dur > 8 * 3600_000) {
    return { ...base, action: "confirm_time", reason: "时长超过 8 小时，需人工确认" };
  }
  const start = new Date(startMs).toISOString();
  const end = new Date(startMs + dur).toISOString();

  let busy: BusyItem[] = [];
  if (deps.listBusy !== undefined) {
    try {
      busy = await deps.listBusy(config.calendarId, start, end);
    } catch (err) {
      return { ...base, action: "confirm_time", reason: `忙闲查询失败：${(err as Error).message}` };
    }
  }
  // 按重叠分钟数分档：完全冲突改备选；轻微重叠按偏好处理，默认保留原时间并写明。
  const conflicts = busy.filter((b) => {
    if (b.status === "cancelled" || b.status === "declined") return false;
    const s = Date.parse(b.start);
    const e = Date.parse(b.end);
    return Number.isFinite(s) && Number.isFinite(e) && s < startMs + dur && e > startMs;
  });
  const overlaps = conflicts.map((b) => {
    const s = Math.max(startMs, Date.parse(b.start));
    const e = Math.min(startMs + dur, Date.parse(b.end));
    return { item: b, minutes: Math.max(0, Math.round((e - s) / 60_000)) };
  }).filter((o) => o.minutes > 0);
  const minorThreshold = config.minorOverlapMinutes ?? 15;
  const policy = config.minorOverlapPolicy ?? "keep_and_note";
  const isMinor = overlaps.length > 0 && overlaps.every((o) => o.minutes <= minorThreshold);
  const conflictText = overlaps.map((o) => `与「${o.item.summary}」重叠 ${o.minutes} 分钟`).join("、");
  const reasonText = `冲突：${conflictText}`;

  const description = [
    `来源事件：${input.sourceEventId}`,
    `原文依据：${matter.evidence.slice(0, 3).join(" | ") || "无"}`,
    ...(overlaps.length > 0 ? [`冲突：${conflictText}`] : []),
    sourceMarker(input.sourceEventId),
  ].join("\n");

  if (overlaps.length === 0) {
    return {
      ...base,
      action: "create",
      calendarId: config.calendarId,
      summary: matter.title,
      description,
      start,
      end,
      reason: "时间合法且无冲突",
    };
  }

  // 轻微重叠且偏好保留：原时间不动，审批卡写明重叠，让人决定。
  if (isMinor && policy === "keep_and_note") {
    return {
      ...base,
      action: "create",
      calendarId: config.calendarId,
      summary: matter.title,
      description,
      start,
      end,
      reason: `${reasonText}；轻微重叠，保留原时间由人决定，不偷偷改期`,
    };
  }

  // 完全冲突（或偏好要备选）：给两个备选时间段，两个都在忙闲里核过。
  const alternatives = [
    {
      start: new Date(startMs + dur).toISOString(),
      end: new Date(startMs + 2 * dur).toISOString(),
    },
    {
      start: new Date(startMs + 12 * 3600_000).toISOString(),
      end: new Date(startMs + 12 * 3600_000 + dur).toISOString(),
    },
  ].filter((slot) => !conflicts.some((b) => {
    const s = Date.parse(b.start);
    const e = Date.parse(b.end);
    return s < Date.parse(slot.end) && e > Date.parse(slot.start);
  }));

  return {
    ...base,
    action: "create",
    calendarId: config.calendarId,
    summary: matter.title,
    description,
    start,
    end,
    alternatives,
    reason: `${reasonText}；不覆盖，按备选时间处理`,
  };
}
