/**
 * src/agenda/picker.ts —— 阶段 C：列表页选中的目标日历以批准单为准。
 *
 * 卡片列的是日历列表页返回的 calendar_id；真正建日程必须复用同一个值。
 * 只认 approval.args.params 里显式给出的 calendar_id；缺值/空值一律失败，
 * 禁止飞书手在背后回退到 primary（那会变成「卡片查 A，实际写 B」）。
 */

export interface PickedCalendar {
  calendarId: string;
  approvalId: string | null;
}

function parseJson(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

/**
 * 从审批单里取建日程的目标日历。args 可能是字符串或对象；
 * detail_json 里兼容记录 {action, params:{calendar_id}} 的形状。
 */
export function pickedCalendarOf(approval: {
  id?: string;
  args?: unknown;
  detail_json?: unknown;
} | null | undefined): PickedCalendar | null {
  if (approval === null || approval === undefined) return null;
  const args = parseJson(approval.args) ?? (approval.args !== null && typeof approval.args === "object" && !Array.isArray(approval.args)
    ? approval.args as Record<string, unknown>
    : null);
  const detail = parseJson(approval.detail_json);
  const params = args?.["params"] ?? detail?.["params"];
  const bag = params !== null && typeof params === "object" && !Array.isArray(params)
    ? params as Record<string, unknown>
    : args ?? {};
  const value = bag["calendar_id"] ?? bag["calendarId"];
  const calendarId = typeof value === "string" ? value.trim() : "";
  if (calendarId === "") return null;
  return { calendarId, approvalId: typeof approval.id === "string" ? approval.id : null };
}
