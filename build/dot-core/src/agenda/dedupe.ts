/**
 * src/agenda/dedupe.ts —— 建日程前的来源查重（第 1 期阶段 B）。
 *
 * 主防线是 SourceEventStore + 提案状态；这一层是兜底：
 * 飞书创建成功但响应丢失时，按 description 里的 alldot:source=<id> 标记查日历，
 * 避免同轮重试造成重复日程。
 */

export function sourceMarker(sourceEventId: string): string {
  return `alldot:source=${sourceEventId}`;
}

export interface CalendarEventLike {
  summary?: unknown;
  description?: unknown;
  [key: string]: unknown;
}

/** 在飞书 events 结果里找目标来源标记。命中即认为已建过。 */
export function findExistingEvent(events: CalendarEventLike[], sourceEventId: string): CalendarEventLike | null {
  const marker = sourceMarker(sourceEventId);
  return events.find((e) => typeof e["description"] === "string" && e["description"].includes(marker)) ?? null;
}
