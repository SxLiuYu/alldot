/**
 * src/bridge/message-tasks.ts —— 统一消息入口的短号查任务、取消候选与状态摘要（读账本，不调模型）。
 */

import {
  listTasks,
  type LedgerDb,
  type TaskRow,
} from "../ledger/index.ts";
import { briefIntent } from "./message-format.ts";
import { shortTaskId } from "./push.ts";

export interface ShortTaskRow {
  id: string;
  state: string;
  intent: string;
  parent_id: string | null;
}

export function findTaskByShort(
  db: LedgerDb,
  short: string,
): { ok: true; taskId: string; row: ShortTaskRow; isChild: boolean } | { ok: false; message: string } {
  const rows =
    (db
      .prepare("SELECT id, state, intent, parent_id FROM tasks WHERE id LIKE ?")
      .all(`task_${String(short ?? "").toLowerCase()}%`) as unknown as ShortTaskRow[]) || [];
  const mark = (r: ShortTaskRow): string => {
    const child = r.parent_id !== null && r.parent_id !== undefined && String(r.parent_id) !== "";
    return `#${String(r.id).slice(5, 13)} ${String(r.state)}${child ? "（子任务）" : ""} ${briefIntent(r.intent)}`;
  };
  if (rows.length === 0) return { ok: false, message: `没找到 #${short}` };
  if (rows.length > 1) {
    return { ok: false, message: `#${short} 撞号，有这些：\n${rows.map((r) => `· ${mark(r)}`).join("\n")}` };
  }
  const row = rows[0]!;
  return {
    ok: true,
    taskId: String(row.id),
    row,
    isChild: row.parent_id !== null && row.parent_id !== undefined && String(row.parent_id) !== "",
  };
}

export function listCancelCandidates(rows: ShortTaskRow[]): string {
  const list = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.parent_id === null)
    .filter((r) => ["queued", "running", "awaiting_approval", "paused"].includes(String(r.state)))
    .slice(0, 10)
    .map((r) => `· #${String(r.id).slice(5, 13)} ${String(r.state)} ${briefIntent(r.intent)}`)
    .join("\n");
  return list === "" ? "现在没有能叫停的任务。" : `要停哪一个？回「取消 #短号」：\n${list}`;
}

export function statusText(db: LedgerDb): string {
  const root = (t: TaskRow): boolean => t.parent_id === null || t.parent_id === undefined || t.parent_id === "";
  const running = listTasks(db, { state: ["running", "queued"], limit: 10 }).filter(root);
  const waiting = listTasks(db, { state: ["awaiting_approval", "paused"], limit: 10 }).filter(root);
  const short = (t: TaskRow): string => `· ${String(t.intent).replace(/\s+/g, " ").slice(0, 40)}（${shortTaskId(t.id)}）`;
  const parts: string[] = [];
  if (running.length > 0) parts.push(`正在办 ${running.length} 件：\n${running.map(short).join("\n")}`);
  if (waiting.length > 0) parts.push(`等你点头 ${waiting.length} 件：\n${waiting.map(short).join("\n")}`);
  if (parts.length === 0) parts.push("现在手上没有正在办的事，也没有等你点头的。");
  return parts.join("\n——\n");
}
