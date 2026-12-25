/**
 * src/agenda/dedupe.ts —— 建日程前的来源查重（第 1 期阶段 B / 阶段 C 恢复）。
 *
 * 主防线是 SourceEventStore + 提案状态；这一层是兜底：
 * 飞书创建成功但响应丢失时，按 description 里的双标记
 * `charlie:source=<id>` + `charlie:proposal=<id>` 查日历，避免同轮重试造成重复日程。
 * 兼容：历史事件里写的是旧标记 `alldot:source=<id>` / `alldot:proposal=<id>`，
 * 新写只用 charlie:，查重（createDescription / findExistingEvent / sourceOnlyHint）
 * 同时认新旧两种，旧标记常量见 legacySourceMarker / legacyProposalMarker。
 *
 * 阶段 C：查重窗口覆盖提案时间前后 7 天，分页拉全；任何一页失败、has_more
 * 但无 page_token、token 不前进、超页数上限或结果被截断都视为查询失败，
 * 调用方必须暂停转人工，不能当作「没查到」直接 create。
 */

export interface CalendarEventLike {
  summary?: unknown;
  description?: unknown;
  [key: string]: unknown;
}

export interface FeishuEventsLike {
  run(req: {
    taskId: string;
    action: "events";
    params: Record<string, unknown>;
    toolCallId?: string;
  }): Promise<{
    ok: boolean;
    code?: string;
    text?: string;
    data?: unknown;
  }>;
}

export interface DedupeWindow {
  /** 提案开始时间（带偏移 ISO 或秒级时间戳均可）。 */
  start?: string | number;
  /** 提案结束时间；没有时用开始时间。 */
  end?: string | number;
  /** 默认 7 天，前后各扩一次。 */
  days?: number;
}

export interface DedupeFetchOptions {
  hand: FeishuEventsLike;
  taskId: string;
  calendarId: string;
  toolCallId: string;
  window: DedupeWindow;
  pageSize?: number;
  /** 默认 100 页，与忙闲查询一致。 */
  maxPages?: number;
}

export type DedupeFetchResult =
  | { ok: true; events: CalendarEventLike[] }
  | { ok: false; reason: string };

export function sourceMarker(sourceEventId: string): string {
  return `charlie:source=${sourceEventId}`;
}

export function proposalMarker(proposalId: string): string {
  return `charlie:proposal=${proposalId}`;
}

/** 旧标记：改名前已写进历史日历事件的 `alldot:source=`，只读兼容，不再新写。 */
export function legacySourceMarker(sourceEventId: string): string {
  return `alldot:source=${sourceEventId}`;
}

/** 旧标记：改名前已写进历史日历事件的 `alldot:proposal=`，只读兼容，不再新写。 */
export function legacyProposalMarker(proposalId: string): string {
  return `alldot:proposal=${proposalId}`;
}

/** create description 必须同时带双标记，顺序固定，便于分页查重与人工核对。 */
export function createDescription(base: string | undefined, sourceId: string, proposalId: string): string {
  const clean = (base ?? "").replace(/\s+$/, "");
  const withoutOldMarks = clean
    .split("\n")
    .filter((line) => !startsWithAny(line, ALL_MARKER_PREFIXES))
    .join("\n")
    .replace(/\s+$/, "");
  return [withoutOldMarks, sourceMarker(sourceId), proposalMarker(proposalId)].filter(Boolean).join("\n");
}

/** 全部标记前缀（新 charlie: + 旧 alldot:）；旧前缀只用于识别历史日历事件。 */
const ALL_MARKER_PREFIXES = [sourceMarker(""), proposalMarker(""), legacySourceMarker(""), legacyProposalMarker("")];
/** proposal 标记前缀（新 + 旧）。 */
const PROPOSAL_MARKER_PREFIXES = [proposalMarker(""), legacyProposalMarker("")];

function startsWithAny(text: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => text.startsWith(prefix));
}

function includesAny(text: string, marks: readonly string[]): boolean {
  return marks.some((mark) => text.includes(mark));
}

function timestampOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return null;
}

/** 提案时间前后各扩 days 天；时间非法返回 null，调用方禁止 create。 */
export function dedupeWindowSeconds(window: DedupeWindow): { timeMin: number; timeMax: number } | null {
  const start = timestampOf(window.start);
  if (start === null) return null;
  const end = timestampOf(window.end) ?? start;
  const span = Math.max(0, Math.max(7, Math.floor(window.days ?? 7)) * 24 * 3600);
  return { timeMin: start - span, timeMax: end + span };
}

/**
 * 通过 feishu 手的 events 动作分页拉全。任何异常都返回 ok:false，
 * 让调用方暂停转人工；绝不把查询失败当成空结果。
 */
export async function fetchEventsForDedupe(opts: DedupeFetchOptions): Promise<DedupeFetchResult> {
  const range = dedupeWindowSeconds(opts.window);
  if (range === null) return { ok: false, reason: "查重时间窗非法（提案时间缺失或不可解析）" };
  const maxPages = Math.max(1, Math.floor(opts.maxPages ?? 100));
  const events: CalendarEventLike[] = [];
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    let run: Awaited<ReturnType<FeishuEventsLike["run"]>>;
    try {
      run = await opts.hand.run({
        taskId: opts.taskId,
        action: "events",
        params: {
          calendar_id: opts.calendarId,
          time_min: range.timeMin,
          time_max: range.timeMax,
          page_size: opts.pageSize ?? 100,
          ...(pageToken === undefined ? {} : { page_token: pageToken }),
        },
        toolCallId: `${opts.toolCallId}:page:${page}`,
      });
    } catch (err) {
      return { ok: false, reason: `查重分页查询抛错：${(err as Error).message}` };
    }
    if (!run.ok) {
      return { ok: false, reason: `查重分页查询失败：${run.code ?? run.text ?? "unknown"}` };
    }
    const data = run.data !== null && typeof run.data === "object" ? (run.data as Record<string, unknown>) : {};
    const items = Array.isArray(data["items"]) ? data["items"] : [];
    for (const item of items) {
      if (item === null || typeof item !== "object") continue;
      events.push(item as CalendarEventLike);
    }
    const next = typeof data["page_token"] === "string" && data["page_token"] !== ""
      ? data["page_token"] as string
      : null;
    if (data["has_more"] === true) {
      if (next === null) return { ok: false, reason: "查重结果被截断：has_more=true 但没有 page_token" };
      if (next === pageToken || seenTokens.has(next)) return { ok: false, reason: "查重分页 token 不前进，结果不可信" };
      seenTokens.add(next);
      pageToken = next;
      continue;
    }
    // 任一非空 page_token 都说明还没读完，即使上游没写 has_more。
    if (next !== null) {
      if (next === pageToken || seenTokens.has(next)) return { ok: false, reason: "查重分页 token 不前进，结果不可信" };
      seenTokens.add(next);
      pageToken = next;
      continue;
    }
    return { ok: true, events };
  }
  return { ok: false, reason: `查重分页超过 ${maxPages} 页上限，结果被截断` };
}

/**
 * 恢复路径只认 proposal 标记（配合完整双标记创建保证唯一）；
 * 旧 source-only 仅返回 null（调用方最多人工提示），绝不自动 scheduled。
 */
export function findExistingEvent(
  events: CalendarEventLike[],
  sourceEventId: string,
  proposalId?: string,
): CalendarEventLike | null {
  const descriptionOf = (event: CalendarEventLike): string =>
    typeof event["description"] === "string" ? event["description"] : "";
  if (proposalId === undefined || proposalId === "") return null;
  const marks = [proposalMarker(proposalId), legacyProposalMarker(proposalId)];
  return events.find((e) => includesAny(descriptionOf(e), marks)) ?? null;
}

/**
 * 恢复路径只认 proposal 标记（创建时必带完整双标记）；
 * source-only 只作人工提示，不能当命中。
 */
export function findExistingEventByMarks(
  events: CalendarEventLike[],
  sourceId: string,
  proposalId: string,
): CalendarEventLike | null {
  return findExistingEvent(events, sourceId, proposalId);
}

/** 旧 source-only 事件的提示信息（不参与自动调度）。 */
export function sourceOnlyHint(events: CalendarEventLike[], sourceId: string): string | null {
  const sourceMarks = [sourceMarker(sourceId), legacySourceMarker(sourceId)];
  const hit = events.find((e) => {
    const description = typeof e["description"] === "string" ? e["description"] : "";
    return includesAny(description, sourceMarks) && !includesAny(description, PROPOSAL_MARKER_PREFIXES);
  });
  return hit === undefined ? null : `发现旧来源标记日程 ${eventIdOf(hit) || "(缺 event_id)"}，需人工确认`;
}

export function eventIdOf(event: CalendarEventLike | null): string {
  if (event === null) return "";
  const value = event["event_id"];
  return typeof value === "string" && value !== "" ? value : "";
}
