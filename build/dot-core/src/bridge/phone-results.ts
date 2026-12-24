/**
 * src/bridge/phone-results.ts —— 手机语音任务结果（从账本按 endpoint_id 拉取）。
 *
 * 语音入口建的任务把 { channel: "phone", endpoint_id, ... } 写进 tasks.source_ref；
 * 任务终态后，手机端在会话存活期间轮询 GET /bridge/v2/phone/results 拿到结果并播报，
 * 播报完成后 POST /bridge/v2/phone/results/ack。ack 在账本写一条
 * `phone_result_delivered` 事件（带 endpoint_id），同一任务对同一端点只投一次。
 *
 * 只读终态任务（done / failed）和 worker_conclusion；不存原文音频/token；
 * 这是给手机端的拉取式结果通道，不改变现有飞书推送路径。
 */

import {
  appendEvent,
  getTask,
  queryEvents,
  type LedgerDb,
  type TaskRow,
} from "../ledger/index.ts";
import { lastConclusion } from "./push.ts";

export const PHONE_RESULT_DELIVERED_EVENT = "phone_result_delivered";
export const PHONE_RESULT_ID_PREFIX = "result:";

const PHONE_RESULT_TEXT_MAX_CHARS = 1500;
const PHONE_RESULT_DEFAULT_LIMIT = 10;
const PHONE_RESULT_MAX_LIMIT = 50;
const PHONE_RESULT_SCAN_LIMIT = 300;

export interface PhoneResultEvent {
  id: string;
  task_id: string;
  kind: "result";
  state: string;
  text: string;
  created_at: string;
}

function parseSourceRef(raw: string | null): Record<string, unknown> | null {
  if (raw === null || raw.trim() === "") return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function refString(ref: Record<string, unknown> | null, key: string): string {
  if (ref === null) return "";
  const value = ref[key];
  return typeof value === "string" ? value.trim() : "";
}

function isPhoneTaskFor(task: TaskRow, endpointId: string): boolean {
  if (task.state !== "done" && task.state !== "failed") return false;
  const ref = parseSourceRef(task.source_ref);
  return refString(ref, "channel") === "phone" && refString(ref, "endpoint_id") === endpointId;
}

function alreadyDelivered(db: LedgerDb, taskId: string, endpointId: string): boolean {
  for (const row of queryEvents(db, { type: PHONE_RESULT_DELIVERED_EVENT, taskId, limit: 50 })) {
    try {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      if (payload["endpoint_id"] === endpointId) return true;
    } catch {
      // 坏事件跳过，不能挡住其余投递记录
    }
  }
  return false;
}

function phoneResultText(db: LedgerDb, task: TaskRow): string {
  const conclusion = lastConclusion(db, task.id).replace(/```[\s\S]*?```/g, " ").trim();
  if (conclusion !== "") return conclusion.slice(0, PHONE_RESULT_TEXT_MAX_CHARS);
  const head = task.state === "done" ? `做完了：${task.intent}` : `没做成：${task.intent}`;
  const reason = (task.state_reason ?? "").trim();
  const text = reason === "" ? head : `${head}。原因：${reason}`;
  return text.slice(0, PHONE_RESULT_TEXT_MAX_CHARS);
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return PHONE_RESULT_DEFAULT_LIMIT;
  return Math.min(PHONE_RESULT_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

/** 该端点未确认的终态任务结果，按创建时间升序。 */
export function listPhoneResults(
  db: LedgerDb,
  endpointId: string,
  limit?: number,
): PhoneResultEvent[] {
  const endpoint = endpointId.trim();
  if (endpoint === "") return [];
  const cap = clampLimit(limit);
  // 只筛 phone 来源的终态任务：不按全部终态任务截断，手机长期没拉也不会被别的任务挤掉。
  const tasks = db
    .prepare(
      `SELECT * FROM tasks
       WHERE state IN ('done', 'failed') AND source_ref LIKE ?
       ORDER BY updated_at DESC LIMIT ?`,
    )
    .all('%"channel":"phone"%', PHONE_RESULT_SCAN_LIMIT) as unknown as TaskRow[];
  const events: PhoneResultEvent[] = [];
  for (const task of tasks) {
    if (events.length >= cap) break;
    if (!isPhoneTaskFor(task, endpoint) || alreadyDelivered(db, task.id, endpoint)) continue;
    events.push({
      id: `${PHONE_RESULT_ID_PREFIX}${task.id}`,
      task_id: task.id,
      kind: "result",
      state: task.state,
      text: phoneResultText(db, task),
      created_at: task.updated_at,
    });
  }
  events.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  return events;
}

/** 幂等确认：同端点同任务只写一条交付事件；返回本次实际确认的事件数。 */
export function ackPhoneResults(
  db: LedgerDb,
  endpointId: string,
  ids: readonly string[],
): number {
  const endpoint = endpointId.trim();
  if (endpoint === "") return 0;
  let acked = 0;
  const seen = new Set<string>();
  for (const rawId of ids) {
    if (acked >= PHONE_RESULT_MAX_LIMIT) break;
    const id = rawId.trim();
    if (!id.startsWith(PHONE_RESULT_ID_PREFIX) || seen.has(id)) continue;
    seen.add(id);
    const taskId = id.slice(PHONE_RESULT_ID_PREFIX.length);
    const task = getTask(db, taskId);
    if (task === null || !isPhoneTaskFor(task, endpoint)) continue;
    if (alreadyDelivered(db, taskId, endpoint)) {
      acked += 1;
      continue;
    }
    appendEvent(db, {
      type: PHONE_RESULT_DELIVERED_EVENT,
      task_id: taskId,
      payload: { endpoint_id: endpoint, via: "phone-results" },
    });
    acked += 1;
  }
  return acked;
}
