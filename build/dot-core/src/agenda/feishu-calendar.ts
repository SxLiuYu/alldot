/**
 * src/agenda/feishu-calendar.ts —— 飞书忙闲适配（第 1 期阶段 B）。
 *
 * 走现有 feishu 手的 events 动作（只读、1 档、已经有 scope 报错提示），
 * 不另开 HTTP 通道。events 支持 page_token/page_size 分页：这里按时间窗分段，
 * 每段内再循环 page_token 拉全，直到 has_more=false；同时过滤 cancelled/declined。
 */

import type { BusyItem } from "./planner.ts";

export interface FeishuRunResult {
  ok: boolean;
  code?: string;
  text?: string;
  data?: unknown;
  /** 飞书手壳返回的审批单 ID；请示卡阶段用来回填 agenda proposal。 */
  approvalId?: string | null;
}

export interface FeishuHandLike {
  run(req: {
    taskId: string;
    action: string;
    params: Record<string, unknown>;
    toolCallId?: string;
    forceManualApproval?: boolean;
    approval_detail?: {
      fields?: Array<{ label: string; value: string }>;
      question?: string;
      detail?: string;
    };
  }): Promise<FeishuRunResult>;
}

/** 把 ISO 时间转飞书手要的秒级时间戳。非法返回 null。 */
export function toSeconds(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function timestampOf(value: unknown): number | null {
  if (typeof value === "object" && value !== null) {
    const t = (value as { timestamp?: unknown }).timestamp;
    if (typeof t === "string" && /^-?\d+$/.test(t)) return Number(t);
    if (typeof t === "number" && Number.isFinite(t)) return Math.floor(t);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value);
  return null;
}

function isoOf(value: unknown): string | null {
  const sec = timestampOf(value);
  if (sec !== null) return new Date(sec * 1000).toISOString();
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return null;
}

export interface BusyFetchOptions {
  hand: FeishuHandLike;
  taskId: string;
  calendarId: string;
  /** 每段最大分钟数；默认 30 天，控制单次返回条数。 */
  windowMinutes?: number;
  /** 每页条数，透传 feishu 手；默认 50。 */
  pageSize?: number;
}

/**
 * 查忙闲。events 一页最多 100 条，按窗口分段；每段内循环 page_token 拉到 has_more=false。
 * 任何一段失败就抛错，让 planner 出 confirm_time，不假装无冲突。
 */
export async function listBusy(
  startIso: string,
  endIso: string,
  opts: BusyFetchOptions,
): Promise<BusyItem[]> {
  const start = toSeconds(startIso);
  const end = toSeconds(endIso);
  if (start === null || end === null || end <= start) throw new Error("忙闲查询时间窗非法");
  const windowSec = Math.max(60, Math.floor((opts.windowMinutes ?? 30 * 24 * 60) * 60));
  const out: BusyItem[] = [];
  const seen = new Set<string>();

  for (let from = start; from < end; from += windowSec) {
    const to = Math.min(from + windowSec, end);
    let pageToken: string | undefined;
    const seenTokens = new Set<string>();
    // 单页防护：飞书不会给无限页，加上限避免异常分页造成死循环。
    const maxPages = 100;
    for (let page = 0; page < maxPages; page++) {
      const run = await opts.hand.run({
        taskId: opts.taskId,
        action: "events",
        params: {
          calendar_id: opts.calendarId,
          time_min: from,
          time_max: to,
          page_size: opts.pageSize ?? 100,
          ...(pageToken === undefined ? {} : { page_token: pageToken }),
        },
      });
      if (!run.ok) {
        const detail = typeof run.code === "string" && run.code !== "" ? run.code : "unknown";
        throw new Error(`飞书忙闲查询失败：${detail}`);
      }
      const data = run.data !== null && typeof run.data === "object"
        ? (run.data as Record<string, unknown>)
        : {};
      const items = Array.isArray(data["items"]) ? data["items"] : [];
      for (const raw of items) {
        if (raw === null || typeof raw !== "object") continue;
        const e = raw as Record<string, unknown>;
        const status = typeof e["status"] === "string" ? e["status"] : undefined;
        if (status === "cancelled" || status === "declined") continue;
        const s = isoOf(e["start_time"]);
        const t = isoOf(e["end_time"]);
        if (s === null || t === null) continue;
        const key = `${String(e["event_id"] ?? "")}:${s}:${t}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ summary: String(e["summary"] ?? "(无标题)"), start: s, end: t, status });
      }
      const next = typeof data["page_token"] === "string" && data["page_token"] !== ""
        ? data["page_token"] as string
        : null;
      if (data["has_more"] === true && next === null) {
        throw new Error("飞书忙闲查询失败：has_more=true 但没有 page_token");
      }
      const tokenAdvances = next !== null && next !== pageToken && !seenTokens.has(next);
      if (next !== null) {
        if (!tokenAdvances) throw new Error("飞书忙闲查询失败：分页 token 不前进");
      } else if (data["has_more"] === true) {
        throw new Error("飞书忙闲查询失败：分页结果被截断");
      }
      if (page === maxPages - 1 && (data["has_more"] === true || next !== null)) {
        throw new Error(`飞书忙闲查询失败：分页超过 ${maxPages} 页上限`);
      }
      if (next !== null) {
        seenTokens.add(next);
        pageToken = next;
      } else {
        break;
      }
    }
  }
  return out;
}
